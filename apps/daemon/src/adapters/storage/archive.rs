//! An immutable segment is synced before its reference is committed to the
//! encrypted catalog. An interrupted save cannot expose a half-written archive.
use super::{Failure, Master, Snapshot, Storage, cipher, private, random, replace};
use crate::adapters::epoch_seconds;
use ring::aead::{Aad, Nonce};
use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf};
use zeroize::Zeroizing;
use zterminal_core::audit::Journal;
use zterminal_protocol::{
    audit::{Entry, Page, Query},
    owner::OwnerReply,
};

const YEAR: u64 = 365 * 86400;
const MAX_SEGMENTS: usize = 128;
const BATCH: usize = 256;
const MAX_FILE: u64 = 256 * 1024;

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Index {
    through: u64,
    segments: Vec<Segment>,
}

#[derive(Serialize, Deserialize)]
struct Segment {
    nonce: [u8; 12],
    first: u64,
    last: u64,
    newest: u64,
}

impl Storage {
    fn segment_path(&self, segment: &Segment) -> PathBuf {
        let id: String = segment.nonce.iter().map(|b| format!("{b:02x}")).collect();
        self.path
            .with_file_name(format!("audit-{}-{id}.zta", self.owner))
    }

    fn segment_aad(&self, segment: &Segment) -> Aad<String> {
        Aad::from(format!(
            "zterminal-archive-v1:{}:{}:{}",
            self.owner, segment.first, segment.last
        ))
    }

    fn write_segment(&self, entries: &[Entry], key: &Master) -> Result<Segment, Failure> {
        let mut nonce = [0; 12];
        random(&mut nonce)?;
        let segment = Segment {
            nonce,
            first: entries[0].sequence,
            last: entries[entries.len() - 1].sequence,
            newest: entries
                .iter()
                .map(|e| e.timestamp)
                .max()
                .unwrap_or_default(),
        };
        let path = self.segment_path(&segment);
        let mut data =
            Zeroizing::new(serde_json::to_vec(entries).map_err(|_| Failure::StorageUnavailable)?);
        cipher(key)?
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                self.segment_aad(&segment),
                &mut *data,
            )
            .map_err(|_| Failure::StorageUnavailable)?;
        if data.len() as u64 > MAX_FILE {
            return Err(Failure::CapacityReached);
        }
        let parent = path.parent().ok_or(Failure::StorageUnavailable)?;
        replace(parent, &path, &[&data]).map_err(|_| Failure::StorageUnavailable)?;
        Ok(segment)
    }

    fn read_segment(&self, segment: &Segment, key: &Master) -> Result<Vec<Entry>, Failure> {
        let path = self.segment_path(segment);
        let meta = fs::symlink_metadata(&path).map_err(|_| Failure::StorageCorrupt)?;
        if !meta.is_file() || !private(&meta) || meta.len() > MAX_FILE {
            return Err(Failure::StorageCorrupt);
        }
        let mut bytes = Zeroizing::new(fs::read(path).map_err(|_| Failure::StorageUnavailable)?);
        let plain = cipher(key)?
            .open_in_place(
                Nonce::assume_unique_for_key(segment.nonce),
                self.segment_aad(segment),
                &mut bytes,
            )
            .map_err(|_| Failure::StorageCorrupt)?;
        serde_json::from_slice(plain).map_err(|_| Failure::StorageCorrupt)
    }

    pub fn audit_page(
        &self,
        snapshot: &Snapshot,
        query: &Query,
        now: u64,
    ) -> Result<Page, Failure> {
        if !query.archive {
            return Ok(snapshot.data.tasks.audit.page(query, now));
        }
        let index = &snapshot.data.archive;
        let mut entries = Vec::new();
        for segment in &index.segments {
            if now.saturating_sub(segment.newest) >= YEAR {
                continue;
            }
            let key = snapshot.key.as_ref().ok_or(Failure::CredentialLocked)?;
            entries.extend(
                self.read_segment(segment, key)?
                    .into_iter()
                    .filter(|e| now.saturating_sub(e.timestamp) < YEAR),
            );
        }
        Ok(Journal::select(entries.iter(), query, index.through))
    }

    pub fn archive(&self, snapshot: &mut Snapshot, now: u64) -> Result<OwnerReply, Failure> {
        if snapshot.key.is_some() {
            self.save_at(snapshot, now, true)?;
        }
        let index = &snapshot.data.archive;
        Ok(OwnerReply::Archived {
            through: index.through,
            segments: index.segments.len(),
        })
    }

    pub fn save(&self, snapshot: &mut Snapshot) -> Result<(), Failure> {
        self.save_at(snapshot, epoch_seconds()?, false)
    }

    fn save_at(&self, snapshot: &mut Snapshot, now: u64, force: bool) -> Result<(), Failure> {
        let key = snapshot.key.as_ref().ok_or(Failure::CredentialLocked)?;
        let index = &mut snapshot.data.archive;
        let incoming = snapshot.data.tasks.audit.for_archive(index.through, force);
        let mut remove = Vec::new();
        let mut pending = Vec::new();
        if !incoming.is_empty() {
            // Repack a short previous segment on explicit small flushes.
            if let Some(last) = index.segments.last()
                && last.last - last.first + 1 < BATCH as u64
                && now.saturating_sub(last.newest) < YEAR
            {
                pending = self.read_segment(last, key)?;
                remove.push(self.segment_path(last));
                index.segments.pop();
            }
            index.through = incoming.last().unwrap().sequence;
            pending.extend(incoming);
            pending.retain(|e| now.saturating_sub(e.timestamp) < YEAR);
            for chunk in pending.chunks(BATCH) {
                index.segments.push(self.write_segment(chunk, key)?);
            }
        }
        index.segments.retain(|s| {
            if now.saturating_sub(s.newest) < YEAR {
                return true;
            }
            remove.push(self.segment_path(s));
            false
        });
        let n = index.segments.len().saturating_sub(MAX_SEGMENTS);
        remove.extend(index.segments.drain(..n).map(|s| self.segment_path(&s)));
        self.commit(snapshot)?;
        for path in remove {
            if fs::remove_file(path).is_err() {
                eprintln!("audit segment cleanup pending");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::storage::Catalog;

    #[test]
    fn quiet_journal_is_archived_before_pruning_then_expires() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage {
            path: dir.path().join("hosts.zt"),
            owner: "test".into(),
        };
        let mut key = Master::default();
        random(&mut *key).unwrap();
        let mut snapshot = Snapshot {
            data: Catalog::default(),
            key: Some(key.clone()),
        };
        snapshot.data.tasks.audit.denied(1, 33, "access_denied");
        storage.save_at(&mut snapshot, 1, false).unwrap();
        assert_eq!(snapshot.data.archive.through, 0);
        snapshot.data = storage.read(&key).unwrap();
        let later = 31 * 86400;
        assert!(snapshot.data.tasks.audit.prune(later));
        storage.save_at(&mut snapshot, later, false).unwrap();
        snapshot.data = storage.read(&key).unwrap();
        let path = storage.segment_path(&snapshot.data.archive.segments[0]);
        let query = Query {
            archive: true,
            ..Default::default()
        };
        let page = storage.audit_page(&snapshot, &query, later).unwrap();
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.next, 1);
        storage.save_at(&mut snapshot, YEAR + 1, false).unwrap();
        assert!(!path.exists());
        snapshot.data = storage.read(&key).unwrap();
        assert!(snapshot.data.archive.segments.is_empty());
        assert_eq!(snapshot.data.archive.through, 1);
    }

    #[test]
    fn rotation_pagination_retention_and_tamper_detection() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage {
            path: dir.path().join("hosts.zt"),
            owner: "test".into(),
        };
        let mut key = Master::default();
        random(&mut *key).unwrap();
        let mut snapshot = Snapshot {
            data: Catalog::default(),
            key: Some(key.clone()),
        };
        for _ in 0..257 {
            snapshot.data.tasks.audit.denied(10, 33, "policy_denied");
        }
        storage.save_at(&mut snapshot, 10, false).unwrap();
        let query = Query {
            archive: true,
            after: 256,
            ..Default::default()
        };
        snapshot.data = storage.read(&key).unwrap();
        snapshot.data.tasks.audit.denied(11, 34, "access_denied");
        storage.archive(&mut snapshot, 11).unwrap();
        storage.archive(&mut snapshot, 11).unwrap();
        assert_eq!(snapshot.data.archive.segments.len(), 2);
        assert_eq!(
            storage
                .audit_page(&snapshot, &query, 12)
                .unwrap()
                .entries
                .len(),
            2
        );
        assert_eq!(
            storage
                .audit_page(&snapshot, &query, YEAR + 10)
                .unwrap()
                .entries
                .len(),
            1
        );
        let path = storage.segment_path(&snapshot.data.archive.segments[1]);
        let mut bytes = fs::read(&path).unwrap();
        assert!(!bytes.windows(13).any(|w| w == b"access_denied"));
        bytes[0] ^= 1;
        fs::write(path, bytes).unwrap();
        assert!(matches!(
            storage.audit_page(&snapshot, &query, 12),
            Err(Failure::StorageCorrupt)
        ));
    }
}
