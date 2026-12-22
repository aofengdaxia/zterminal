//! Private, per-user LocalAppData. A separate random key per vault protects
//! its authenticated documents. Never regenerate a key over existing data.
//! Processes running as this same user can read the directory, just as on Unix.
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;
use zterminal_platform::{security, windows as disk};

type Result<T> = std::result::Result<T, &'static str>;
pub(super) const DIRECTORY: &str = "credentials";
pub(super) const KEY: &str = "master.key";
const IO: &str = "storage_unavailable";
const UNSAFE: &str = "storage_permissions";
const BAD_KEY: &str = "local_key_invalid";

pub(super) fn prepare_base(base: &Path) -> Result<()> {
    disk::make_dir(base).map(|_| ()).map_err(|_| UNSAFE)
}
pub(super) struct Vault {
    root: PathBuf,
    identity: (u64, u64),
    _lock: File,
    _parent: File,
}

fn valid(name: &str) -> Result<()> {
    if !zterminal_platform::windows_component(name) {
        return Err(UNSAFE);
    }
    Ok(())
}

impl Vault {
    pub(super) fn open(base: &Path) -> Result<Self> {
        Self::open_directory(base, DIRECTORY)
    }
    pub(crate) fn open_directory(base: &Path, name: &str) -> Result<Self> {
        valid(name)?;
        let base = disk::make_dir(base).map_err(|_| UNSAFE)?;
        let root = base.join(name);
        let parent = security::create_private(&root, false).map_err(|_| UNSAFE)?;
        let identity = disk::identity(&root).map_err(|_| UNSAFE)?;
        let path = root.join("vault.lock");
        let lock = match disk::open(&path, true, true) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                disk::open(&path, true, false).map_err(|_| UNSAFE)?
            }
            Err(_) => return Err(UNSAFE),
        };
        if name == "history-v1" {
            lock.lock().map_err(|_| IO)?
        } else {
            lock.try_lock().map_err(|_| "login_busy")?
        }
        Ok(Self {
            root,
            identity,
            _lock: lock,
            _parent: parent,
        })
    }

    fn path(&self, name: &str) -> Result<PathBuf> {
        valid(name)?;
        if disk::identity(&self.root).ok() != Some(self.identity) {
            return Err(UNSAFE);
        }
        Ok(self.root.join(name))
    }

    pub(super) fn read(&self, name: &str) -> Result<Option<File>> {
        match disk::open(&self.path(name)?, false, false) {
            Ok(f) => {
                security::verify_private(&f).map_err(|_| UNSAFE)?;
                Ok(Some(f))
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(UNSAFE),
        }
    }

    pub(crate) fn empty_except_lock(&self) -> Result<bool> {
        self.path("vault.lock")?;
        for item in fs::read_dir(&self.root).map_err(|_| IO)? {
            if item.map_err(|_| IO)?.file_name() != "vault.lock" {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(crate) fn remove(&self, name: &str) -> Result<()> {
        if self.read(name)?.is_some() {
            fs::remove_file(self.path(name)?).map_err(|_| IO)?;
        }
        Ok(())
    }

    pub(super) fn master(&self, empty: bool) -> Result<Zeroizing<[u8; 32]>> {
        let mut key = Zeroizing::new([0; 32]);
        if let Some(mut input) = self.read(KEY)? {
            if input.metadata().map_err(|_| IO)?.len() != 32 {
                return Err(BAD_KEY);
            }
            input.read_exact(&mut *key).map_err(|_| BAD_KEY)?;
        } else {
            if !empty || !self.empty_except_lock()? {
                return Err("local_key_missing");
            }
            SystemRandom::new().fill(&mut *key).map_err(|_| IO)?;
            self.publish(KEY, &*key, false)?;
        }
        Ok(key)
    }

    pub(super) fn replace(&self, name: &str, encrypted: &[u8]) -> Result<()> {
        let exists = self.read(name)?.is_some();
        self.publish(name, encrypted, exists)
    }

    fn publish(&self, name: &str, bytes: &[u8], replace: bool) -> Result<()> {
        let path = self.path(name)?;
        let mut temp = tempfile::NamedTempFile::new_in(&self.root).map_err(|_| IO)?;
        security::verify_private(temp.as_file()).map_err(|_| UNSAFE)?;
        temp.write_all(bytes)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| IO)?;
        self.path(name)?;
        if replace {
            temp.persist(path).map_err(|_| IO)?;
        } else {
            temp.persist_noclobber(path).map_err(|_| IO)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuses_key_loss_lock_collision_and_multiple_links() {
        let base = tempfile::tempdir().unwrap();
        let v = Vault::open(base.path()).unwrap();
        assert!(matches!(Vault::open(base.path()), Err("login_busy")));
        let first = v.master(true).unwrap();
        assert_eq!(*first, *v.master(false).unwrap());
        v.replace("catalog", b"one").unwrap();
        v.replace("catalog", b"two").unwrap();
        let file = v.path("catalog").unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"two");
        v.remove(KEY).unwrap();
        assert!(matches!(v.master(true), Err("local_key_missing")));
        assert!(v.read("../invalid").is_err());
        fs::hard_link(&file, base.path().join("other")).unwrap();
        assert!(v.read("catalog").is_err());
    }
}
