//! One atomic, authenticated snapshot per service identity. Legacy Linux
//! Secret Service and explicit standalone storage never fall back to each other.
mod archive;
#[cfg_attr(windows, path = "storage/windows.rs")]
mod headless;
use super::{
    Failure,
    vault::{Master, Vault},
};
use ring::{
    aead::{Aad, CHACHA20_POLY1305, LessSafeKey, Nonce, UnboundKey},
    rand::{SecureRandom, SystemRandom},
};
#[cfg(unix)]
use secret_service::{EncryptionType, SecretService};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
};
#[cfg(unix)]
use std::{
    collections::HashMap,
    env,
    fs::File,
    os::unix::fs::{DirBuilderExt, MetadataExt},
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
    #[cfg(unix)]
    standalone: Option<File>,
    #[cfg(windows)]
    standalone: Option<headless::Guard>,
    path: PathBuf,
    owner: String,
}
pub struct Snapshot {
    pub data: Catalog,
    key: Option<Master>,
}

#[cfg(unix)]
fn private(meta: &fs::Metadata) -> bool {
    meta.uid() == rustix::process::geteuid().as_raw() && meta.mode() & 0o077 == 0
}

fn random(bytes: &mut [u8]) -> Result<(), Failure> {
    SystemRandom::new()
        .fill(bytes)
        .map_err(|_| Failure::StorageUnavailable)
}

#[cfg(unix)]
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
    #[cfg(unix)]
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
            standalone: None,
            path: dir.join(format!("hosts-{uid}.zt")),
            owner: uid.to_string(),
        })
    }

    fn aad(&self) -> Aad<String> {
        Aad::from(format!("zterminal-catalog-v1:{}", self.owner))
    }

    pub async fn load(&self, create: bool) -> Result<Snapshot, Failure> {
        let exists = match fs::symlink_metadata(&self.path) {
            Ok(meta) if meta.is_file() && meta.len() <= LIMIT as u64 => {
                #[cfg(unix)]
                if !private(&meta) {
                    return Err(Failure::StorageUnavailable);
                }
                true
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            _ => return Err(Failure::StorageUnavailable),
        };
        if self.standalone.is_some() && !exists {
            return Err(Failure::StorageUnavailable);
        }
        if !exists && !create {
            return Ok(Snapshot {
                data: Catalog::default(),
                key: None,
            });
        }
        // Re-fetch per operation. A locked, missing or ambiguous key must never
        // cause an existing catalog to be recreated.
        let key = if self.standalone.is_some() {
            self.standalone_key()?
        } else {
            #[cfg(unix)]
            {
                master(&self.owner, !exists).await?
            }
            #[cfg(windows)]
            {
                return Err(Failure::StorageUnavailable);
            }
        };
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
        let mut data = read_bytes(&self.path, LIMIT as u64)?;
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
        if self.standalone.is_some() && snapshot.key.as_ref() != Some(&self.standalone_key()?) {
            return Err(Failure::MasterKeyMissing);
        }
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

fn read_bytes(path: &Path, limit: u64) -> Result<Zeroizing<Vec<u8>>, Failure> {
    use std::io::Read;
    #[cfg(windows)]
    let file = headless::private_file(path).map_err(|_| Failure::StorageCorrupt)?;
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        let file = File::options()
            .read(true)
            .custom_flags(
                (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
            )
            .open(path)
            .map_err(|_| Failure::StorageCorrupt)?;
        if !private(&file.metadata().map_err(|_| Failure::StorageCorrupt)?) {
            return Err(Failure::StorageCorrupt);
        }
        file
    };
    let meta = file.metadata().map_err(|_| Failure::StorageCorrupt)?;
    if !meta.is_file() || meta.len() > limit {
        return Err(Failure::StorageCorrupt);
    }
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Failure::StorageUnavailable)?;
    if bytes.len() as u64 != meta.len() {
        return Err(Failure::StorageCorrupt);
    }
    Ok(bytes)
}

fn replace(dir: &Path, path: &Path, parts: &[&[u8]]) -> std::io::Result<()> {
    #[cfg(windows)]
    let _parent = zterminal_platform::security::private_dir(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    #[cfg(windows)]
    zterminal_platform::security::verify_private(file.as_file())?;
    for part in parts {
        file.write_all(part)?
    }
    file.as_file().sync_all()?;
    file.persist(path)?;
    #[cfg(unix)]
    {
        File::open(dir)?.sync_all()
    }
    #[cfg(windows)]
    {
        headless::private_file(path).map(|_| ())
    }
}

#[cfg(test)]
fn fixture_path(dir: &Path) -> PathBuf {
    #[cfg(windows)]
    let dir = {
        let sub = dir.join("catalog");
        zterminal_platform::security::create_private(&sub, true).unwrap();
        sub
    };
    dir.join("hosts.zt")
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_requires_matching_owner_and_key_and_rejects_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let mut storage = Storage {
            standalone: None,
            path: super::fixture_path(dir.path()),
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
