//! A Windows service uses its own profile, never the desktop's vault. The
//! binding includes all three SIDs, so reassignment cannot inherit old grants.
use super::{Catalog, Failure, Master, Snapshot, Storage, random};
use std::{
    fs::File,
    io::{self, Read, Write},
    path::Path,
};
use zterminal_platform::{security, windows as disk};

const KEY: &str = "master.key";
const DB: &str = "hosts.zt";

pub(super) struct Guard {
    parent: File,
    dir: File,
    _lock: File,
}

pub(super) fn private_file(path: &Path) -> io::Result<File> {
    let f = disk::open(path, false, false)?;
    security::verify_private(&f)?;
    Ok(f)
}

impl Storage {
    pub fn headless(binding: &str) -> io::Result<Self> {
        let home = std::env::home_dir().ok_or(io::ErrorKind::NotFound)?;
        Self::in_home(&home, binding)
    }

    fn in_home(home: &Path, binding: &str) -> io::Result<Self> {
        let parent_path = disk::checked(home)?.join(".zterminal-headless");
        let parent = security::create_private(&parent_path, false)?;
        let owner: String = ring::digest::digest(&ring::digest::SHA256, binding.as_bytes())
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let path = parent_path.join(&owner);
        if !path.try_exists()? {
            // Stage the key and authenticated empty catalog together. MoveFile
            // never replaces a competing installation or a broken directory.
            let temp = tempfile::Builder::new()
                .prefix(".setup-")
                .tempdir_in(&parent_path)?;
            let stage = security::private_dir(temp.path())?;
            let mut key = Master::default();
            random(key.as_mut()).map_err(|_| io::ErrorKind::Other)?;
            let mut file = disk::open(&temp.path().join(KEY), true, true)?;
            security::verify_private(&file)?;
            file.write_all(&*key)?;
            file.sync_all()?;
            drop(file);
            Self {
                path: temp.path().join(DB),
                owner: owner.clone(),
                standalone: None,
            }
            .commit(&Snapshot {
                data: Catalog::default(),
                key: Some(key),
            })
            .map_err(|_| io::ErrorKind::Other)?;
            drop(stage);
            disk::publish(temp.path(), &path)?;
        }
        let dir = security::private_dir(&path)?;
        let slot = path.join("service.lock");
        let lock = match disk::open(&slot, true, true) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => disk::open(&slot, true, false)?,
            Err(e) => return Err(e),
        };
        security::verify_private(&lock)?;
        lock.try_lock()?;
        let store = Self {
            path: path.join(DB),
            owner,
            standalone: Some(Guard {
                parent,
                dir,
                _lock: lock,
            }),
        };
        store
            .standalone_key()
            .map_err(|_| io::ErrorKind::PermissionDenied)?;
        Ok(store)
    }

    pub(super) fn standalone_key(&self) -> Result<Master, Failure> {
        let guard = self
            .standalone
            .as_ref()
            .ok_or(Failure::StorageUnavailable)?;
        let checked = || -> io::Result<()> {
            let dir = self.path.parent().ok_or(io::ErrorKind::NotFound)?;
            security::verify_private(&guard.parent)?;
            security::verify_private(&guard.dir)?;
            if disk::identity(dir)? != disk::file_id(&guard.dir)?
                || disk::identity(dir.parent().ok_or(io::ErrorKind::NotFound)?)?
                    != disk::file_id(&guard.parent)?
            {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            private_file(&self.path)?;
            Ok(())
        };
        checked().map_err(|_| Failure::StorageUnavailable)?;
        let mut key = Master::default();
        let mut file =
            private_file(&self.path.with_file_name(KEY)).map_err(|_| Failure::MasterKeyMissing)?;
        if file
            .metadata()
            .map_err(|_| Failure::MasterKeyMissing)?
            .len()
            != key.len() as u64
        {
            return Err(Failure::MasterKeyMissing);
        }
        file.read_exact(&mut *key)
            .map_err(|_| Failure::MasterKeyMissing)?;
        Ok(key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[tokio::test]
    async fn windows_headless_pins_identity_restores_and_fails_closed_on_missing_key() {
        let tmp = tempfile::tempdir().unwrap();
        let open = |binding| Storage::in_home(tmp.path(), binding);
        let store = open("identity-a").unwrap();
        assert!(open("identity-a").is_err());
        let mut snapshot = store.load(false).await.unwrap();
        snapshot.data.tasks.audit.denied(10, 2, "access_denied");
        store.save(&mut snapshot).unwrap();
        let bytes = fs::read(&store.path).unwrap();
        assert!(!bytes.windows(13).any(|w| w == b"access_denied"));
        let other = open("identity-b").unwrap();
        assert_ne!(store.path, other.path);
        assert_ne!(
            store.standalone_key().unwrap().as_ref(),
            other.standalone_key().unwrap().as_ref()
        );
        drop(store);
        let restored = open("identity-a").unwrap();
        assert!(restored.load(false).await.is_ok());
        fs::remove_file(restored.path.with_file_name(KEY)).unwrap();
        assert!(restored.load(true).await.is_err());
        assert!(restored.save(&mut snapshot).is_err());
        assert_eq!(bytes, fs::read(&restored.path).unwrap());
        drop(restored);
        assert!(open("identity-a").is_err());
    }
}
