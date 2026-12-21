//! Unix stores authenticated version rings. Windows keeps versions in the
//! open document only, so closing the tab drops all previous text.
//! Build 26 stored a single plaintext payload inside this AEAD envelope.
#[cfg(unix)]
use super::random;
use super::{LIMIT, Result};
#[cfg(unix)]
use crate::vault::Vault;
#[cfg(unix)]
use ring::aead;
use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};
#[cfg(unix)]
use std::{io::Read, path::Path};

const BAD: &str = "editor_backup";
const EMPTY: &str = "editor_no_backup";
const KEEP: usize = 8;
// The old payload was valid UTF-8, including the possible BOM.
#[cfg(unix)]
const HEADER: &[u8] = b"\xffZT27";
#[cfg(unix)]
const MAX: u64 = (LIMIT + 32) * KEEP as u64 + 64;

#[derive(Serialize)]
pub(super) struct Version {
    id: String,
    at: u64,
    bytes: usize,
    #[serde(skip)]
    body: Vec<u8>,
}

impl Version {
    fn new(at: u64, body: &[u8]) -> Self {
        let digest = ring::digest::digest(&ring::digest::SHA256, body);
        let id = digest
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        Self {
            id: format!("{at}-{id}"),
            at,
            bytes: body.len(),
            body: body.to_vec(),
        }
    }
}
pub(super) fn remember(items: &mut Vec<Version>, bytes: &[u8]) -> Result<bool> {
    if bytes.len() as u64 > LIMIT {
        return Err(BAD);
    }
    if items.first().is_some_and(|v| v.body == bytes) {
        return Ok(false);
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| BAD)?
        .as_millis() as u64;
    items.insert(0, Version::new(now, bytes));
    items.truncate(KEEP);
    Ok(true)
}

pub(super) fn selected<'a>(items: &'a [Version], version: Option<&str>) -> Result<&'a [u8]> {
    items
        .iter()
        .find(|v| version.is_none_or(|s| s == v.id))
        .map(|v| v.body.as_slice())
        .ok_or(EMPTY)
}

#[cfg(unix)]
fn unpack(bytes: &[u8]) -> Result<Vec<Version>> {
    let Some(mut data) = bytes.strip_prefix(HEADER) else {
        if bytes.len() as u64 > LIMIT {
            return Err(BAD);
        }
        return Ok(vec![Version::new(0, bytes)]);
    };
    let mut items = Vec::new();
    while !data.is_empty() {
        if items.len() >= KEEP {
            return Err(BAD);
        }
        let (header, rest) = data.split_at_checked(12).ok_or(BAD)?;
        let at = u64::from_be_bytes(header[..8].try_into().map_err(|_| BAD)?);
        let len = u32::from_be_bytes(header[8..].try_into().map_err(|_| BAD)?) as usize;
        if len as u64 > LIMIT {
            return Err(BAD);
        }
        let (body, tail) = rest.split_at_checked(len).ok_or(BAD)?;
        items.push(Version::new(at, body));
        data = tail;
    }
    if items.is_empty() {
        return Err(BAD);
    }
    Ok(items)
}

#[cfg(unix)]
pub(super) fn versions(base: &Path, id: &str, save: Option<&[u8]>) -> Result<Vec<Version>> {
    let vault = Vault::open_directory(base, "editor-v1")?;
    let existing = vault.read(id)?;
    if save.is_none() && existing.is_none() {
        return Err(EMPTY);
    }
    let master = vault.master(existing.is_none() && vault.empty_except_lock()?)?;
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, master.as_ref()).map_err(|_| BAD)?,
    );
    let mut items = if let Some(file) = existing {
        let mut buf = Vec::new();
        file.take(MAX + 1).read_to_end(&mut buf).map_err(|_| BAD)?;
        if buf.len() as u64 > MAX {
            return Err(BAD);
        }
        let (nonce, body) = buf.split_at_mut_checked(12).ok_or(BAD)?;
        let nonce = aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| BAD)?;
        unpack(
            key.open_in_place(nonce, aead::Aad::from(id.as_bytes()), body)
                .map_err(|_| BAD)?,
        )?
    } else {
        vec![]
    };
    if let Some(bytes) = save
        && remember(&mut items, bytes)?
    {
        let mut payload = HEADER.to_vec();
        for item in &items {
            payload.extend_from_slice(&item.at.to_be_bytes());
            payload.extend_from_slice(&(item.bytes as u32).to_be_bytes());
            payload.extend_from_slice(&item.body);
        }
        let nonce = random::<12>()?;
        key.seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(id.as_bytes()),
            &mut payload,
        )
        .map_err(|_| BAD)?;
        vault.replace(id, &[&nonce[..], &payload].concat())?;
    }
    Ok(items)
}
#[cfg(unix)]
pub(super) fn previous(base: &Path, id: &str, version: Option<&str>) -> Result<Vec<u8>> {
    Ok(selected(&versions(base, id, None)?, version)?.to_vec())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn bounded_versions_resist_replay_to_another_file_and_keep_legacy_text() {
        assert_eq!(unpack(b"legacy").unwrap()[0].at, 0);
        assert!(unpack(b"\xffZT27bad").is_err());
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().join("private");
        let old = versions(&base, "one", Some(b"old")).unwrap().remove(0);
        for n in 0..3 {
            versions(&base, "one", Some(format!("unpublished {n}").as_bytes())).unwrap();
        }
        assert_eq!(previous(&base, "one", Some(&old.id)).unwrap(), b"old");
        assert_eq!(previous(&base, "one", None).unwrap(), b"unpublished 2");
        assert_eq!(
            versions(&base, "one", Some(b"unpublished 2"))
                .unwrap()
                .len(),
            4
        );
        for n in 3..12 {
            versions(&base, "one", Some(format!("unpublished {n}").as_bytes())).unwrap();
        }
        assert_eq!(versions(&base, "one", None).unwrap().len(), KEEP);
        assert!(previous(&base, "one", Some(&old.id)).is_err());
        let path = base.join("editor-v1/one");
        assert!(
            !fs::read(&path)
                .unwrap()
                .windows(11)
                .any(|w| w == b"unpublished")
        );
        fs::copy(&path, path.with_file_name("two")).unwrap();
        assert!(previous(&base, "two", None).is_err());
        fs::write(&path, b"bad").unwrap();
        assert!(versions(&base, "one", Some(b"new")).is_err());
        fs::remove_file(path.with_file_name("master.key")).unwrap();
        assert!(versions(&base, "one", Some(b"new")).is_err());
    }
}
