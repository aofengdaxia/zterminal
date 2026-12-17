//! One atomic, authenticated snapshot per desktop UID. Only the service account
//! can access the directory or its Secret Service session. No file-based key fallback.
mod archive;
use super::{
    Failure,
    vault::{Master, Vault},
};
use ring::{
    aead::{Aad, CHACHA20_POLY1305, LessSafeKey, Nonce, UnboundKey},
    rand::{SecureRandom, SystemRandom},
};
use secret_service::{EncryptionType, SecretService};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    env,
    fs::{self, File},
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;
use zterminal_protocol::owner::SavedHost;

const HEADER: &[u8; 4] = b"ZTO1";
const LIMIT: usize = 8 * 1024 * 1024;

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Catalog {
    #[serde(default)]
    archive: archive::Index,
    #[serde(default)]
    pub tasks: zterminal_core::tasks::Ledger,
    pub hosts: BTreeMap<String, SavedHost>,
    pub vault: Vault,
}

pub struct Storage {
    path: PathBuf,
    owner: String,
}
pub struct Snapshot {
    pub data: Catalog,
    key: Option<Master>,
}

fn private(meta: &fs::Metadata) -> bool {
    meta.uid() == rustix::process::geteuid().as_raw() && meta.mode() & 0o077 == 0
}

fn random(bytes: &mut [u8]) -> Result<(), Failure> {
    SystemRandom::new()
        .fill(bytes)
        .map_err(|_| Failure::StorageUnavailable)
}

async fn master(owner: &str, create: bool) -> Result<Master, Failure> {
    let unavailable = |_| Failure::KeyringUnavailable;
    let service = SecretService::connect(EncryptionType::Dh)
        .await
        .map_err(unavailable)?;
    let collection = service
        .get_default_collection()
        .await
        .map_err(unavailable)?;
    if collection.is_locked().await.map_err(unavailable)? {
        return Err(Failure::CredentialLocked);
    }
    let attrs = HashMap::from([
        ("application", "io.github.aofengdaxia.zterminal"),
        ("purpose", "owner-v1"),
        ("desktop-uid", owner),
    ]);
    let items = collection
        .search_items(attrs.clone())
        .await
        .map_err(unavailable)?;
    let mut key = Master::default();
    match items.as_slice() {
        [item] => {
            if item.is_locked().await.map_err(unavailable)? {
                return Err(Failure::CredentialLocked);
            }
            let secret = Zeroizing::new(item.get_secret().await.map_err(unavailable)?);
            if secret.len() != key.len() {
                return Err(Failure::MasterKeyMissing);
            }
            key.copy_from_slice(&secret);
        }
        [] if create => {
            random(key.as_mut())?;
            collection
                .create_item(
                    "zterminal · SSH",
                    attrs,
                    key.as_ref(),
                    false,
                    "application/octet-stream",
                )
                .await
                .map_err(unavailable)?;
        }
        _ => return Err(Failure::MasterKeyMissing),
    }
    Ok(key)
}

fn cipher(key: &Master) -> Result<LessSafeKey, Failure> {
    UnboundKey::new(&CHACHA20_POLY1305, key.as_ref())
        .map(LessSafeKey::new)
        .map_err(|_| Failure::StorageUnavailable)
}

impl Storage {
    pub fn for_user(uid: u32) -> std::io::Result<Self> {
        let dir = env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| env::home_dir().map(|p| p.join(".local/share")))
            .filter(|p| p.is_absolute())
            .ok_or(std::io::ErrorKind::InvalidInput)?
            .join("zterminal");
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        let meta = fs::symlink_metadata(&dir)?;
        if !meta.is_dir() || !private(&meta) {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        Ok(Self {
            path: dir.join(format!("hosts-{uid}.zt")),
            owner: uid.to_string(),
        })
    }

    fn aad(&self) -> Aad<String> {
        Aad::from(format!("zterminal-catalog-v1:{}", self.owner))
    }

    pub async fn load(&self, create: bool) -> Result<Snapshot, Failure> {
        let exists = match fs::symlink_metadata(&self.path) {
            Ok(meta) if meta.is_file() && private(&meta) && meta.len() <= LIMIT as u64 => true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            _ => return Err(Failure::StorageUnavailable),
        };
        if !exists && !create {
            return Ok(Snapshot {
                data: Catalog::default(),
                key: None,
            });
        }
        // Re-fetch per operation. A locked, missing or ambiguous key must never
        // cause an existing catalog to be recreated.
        let key = master(&self.owner, !exists).await?;
        let mut data = if exists {
            self.read(&key)?
        } else {
            Catalog::default()
        };
        data.vault.unlock(key.clone());
        Ok(Snapshot {
            data,
            key: Some(key),
        })
    }

    fn read(&self, key: &Master) -> Result<Catalog, Failure> {
        let mut data =
            Zeroizing::new(fs::read(&self.path).map_err(|_| Failure::StorageUnavailable)?);
        if data.len() < 32 || !data.starts_with(HEADER) {
            return Err(Failure::StorageCorrupt);
        }
        let nonce =
            Nonce::try_assume_unique_for_key(&data[4..16]).map_err(|_| Failure::StorageCorrupt)?;
        let plain = cipher(key)?
            .open_in_place(nonce, self.aad(), &mut data[16..])
            .map_err(|_| Failure::StorageCorrupt)?;
        serde_json::from_slice(plain).map_err(|_| Failure::StorageCorrupt)
    }

    fn commit(&self, snapshot: &Snapshot) -> Result<(), Failure> {
        let mut bytes = Zeroizing::new(
            serde_json::to_vec(&snapshot.data).map_err(|_| Failure::StorageUnavailable)?,
        );
        if bytes.len() > LIMIT - 32 {
            return Err(Failure::CapacityReached);
        }
        let mut nonce = [0; 12];
        random(&mut nonce)?;
        let tag = cipher(snapshot.key.as_ref().ok_or(Failure::CredentialLocked)?)?
            .seal_in_place_separate_tag(Nonce::assume_unique_for_key(nonce), self.aad(), &mut bytes)
            .map_err(|_| Failure::StorageUnavailable)?;
        let dir = self.path.parent().ok_or(Failure::StorageUnavailable)?;
        replace(dir, &self.path, &[HEADER, &nonce, &bytes, tag.as_ref()])
            .map_err(|_| Failure::StorageUnavailable)
    }
}

fn replace(dir: &Path, path: &Path, parts: &[&[u8]]) -> std::io::Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    for part in parts {
        file.write_all(part)?
    }
    file.as_file().sync_all()?;
    file.persist(path)?;
    File::open(dir)?.sync_all()
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_requires_matching_owner_and_key_and_rejects_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let mut storage = Storage {
            path: dir.path().join("hosts.zt"),
            owner: "12002".into(),
        };
        let mut key = Master::default();
        random(key.as_mut()).unwrap();
        let mut data = Catalog::default();
        assert!(data.vault.unlock(key.clone()));
        let mut snapshot = Snapshot {
            data,
            key: Some(key.clone()),
        };
        storage.save(&mut snapshot).unwrap();
        let mut original = fs::read(&storage.path).unwrap();
        assert!(storage.read(&key).is_ok());
        assert!(matches!(
            storage.read(&Master::default()),
            Err(Failure::StorageCorrupt)
        ));
        storage.owner = "12003".into();
        assert!(matches!(storage.read(&key), Err(Failure::StorageCorrupt)));
        storage.owner = "12002".into();
        snapshot.key = None;
        assert!(matches!(
            storage.save(&mut snapshot),
            Err(Failure::CredentialLocked)
        ));
        assert!(fs::read(&storage.path).unwrap() == original);
        original[16] ^= 1;
        fs::write(&storage.path, original).unwrap();
        assert!(matches!(storage.read(&key), Err(Failure::StorageCorrupt)));
    }
}
