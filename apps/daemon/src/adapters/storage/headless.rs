//! Explicit standalone vault for a dedicated service account on Linux.
//! Never open the legacy Secret Service catalog with a different key source.
//! The containing filesystem is part of the service's trust boundary.
use super::{Catalog, Failure, Master, Snapshot, Storage, private, random};
use rustix::fs::{CWD, Mode, OFlags, RenameFlags, openat, renameat_with};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::Path,
};

const KEY: &str = "master.key";
const DB: &str = "hosts.zt";

fn open_dir(path: &Path) -> io::Result<File> {
    let file = File::from(openat(
        CWD,
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?);
    if !private(&file.metadata()?) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(file)
}

fn file_key(dir: &File) -> Result<Master, Failure> {
    let missing = |_| Failure::MasterKeyMissing;
    let mut key = Master::default();
    let mut file = File::from(
        openat(
            dir,
            KEY,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )
        .map_err(|_| Failure::MasterKeyMissing)?,
    );
    let stat = file.metadata().map_err(missing)?;
    if !stat.is_file() || !private(&stat) || stat.nlink() != 1 || stat.len() != key.len() as u64 {
        return Err(Failure::MasterKeyMissing);
    }
    file.read_exact(&mut *key).map_err(missing)?;
    Ok(key)
}

impl Storage {
    pub fn headless(uid: u32) -> io::Result<Self> {
        let home = std::env::home_dir().ok_or(io::ErrorKind::NotFound)?;
        Self::in_home(&home, uid)
    }

    fn in_home(home: &Path, uid: u32) -> io::Result<Self> {
        let meta = home.symlink_metadata()?;
        if !home.is_absolute()
            || !meta.is_dir()
            || home.canonicalize()? != home
            || meta.uid() != rustix::process::geteuid().as_raw()
            || meta.mode() & 0o022 != 0
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let root = home.join(".zterminal-headless");
        match fs::DirBuilder::new().mode(0o700).create(&root) {
            Ok(()) => File::open(home)?.sync_all()?,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e),
        }
        let parent = open_dir(&root)?;
        let dir = root.join(uid.to_string());
        if !dir.try_exists()? {
            // Install an authenticated empty catalog and key together. Even
            // the very first interruption cannot trigger a replacement key.
            let temp = tempfile::Builder::new()
                .prefix(".setup-")
                .permissions(fs::Permissions::from_mode(0o700))
                .tempdir_in(&root)?;
            let mut key = Master::default();
            random(key.as_mut()).map_err(|_| io::ErrorKind::Other)?;
            let mut new = File::options()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(temp.path().join(KEY))?;
            new.write_all(key.as_ref())?;
            new.sync_all()?;
            let store = Self {
                path: temp.path().join(DB),
                owner: uid.to_string(),
                standalone: None,
            };
            store
                .commit(&Snapshot {
                    data: Catalog::default(),
                    key: Some(key),
                })
                .map_err(|_| io::ErrorKind::Other)?;
            renameat_with(CWD, temp.path(), CWD, &dir, RenameFlags::NOREPLACE)?;
            parent.sync_all()?;
        }
        let directory = open_dir(&dir)?;
        directory.try_lock()?;
        let store = Self {
            path: dir.join(DB),
            owner: uid.to_string(),
            standalone: Some(directory),
        };
        store
            .standalone_key()
            .map_err(|_| io::ErrorKind::PermissionDenied)?;
        Ok(store)
    }

    pub(super) fn standalone_key(&self) -> Result<Master, Failure> {
        let checked = || -> io::Result<()> {
            let dir = self.path.parent().ok_or(io::ErrorKind::NotFound)?;
            open_dir(dir.parent().ok_or(io::ErrorKind::NotFound)?)?;
            let meta = open_dir(dir)?.metadata()?;
            let original = self
                .standalone
                .as_ref()
                .ok_or(io::ErrorKind::NotFound)?
                .metadata()?;
            let catalog = self.path.symlink_metadata()?;
            if (meta.dev(), meta.ino()) != (original.dev(), original.ino())
                || !catalog.is_file()
                || !private(&catalog)
                || catalog.nlink() != 1
            {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            Ok(())
        };
        checked().map_err(|_| Failure::StorageUnavailable)?;
        file_key(
            self.standalone
                .as_ref()
                .ok_or(Failure::StorageUnavailable)?,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    #[tokio::test]
    async fn standalone_never_regenerates_a_key_or_falls_back_on_missing_data() {
        let home = tempfile::tempdir().unwrap();
        let open = || Storage::in_home(home.path(), 42);
        let store = open().unwrap();
        let key = store.path.with_file_name(KEY);
        let saved = fs::read(&store.path).unwrap();
        let old = fs::read(&key).unwrap();
        assert_eq!(old.len(), 32);
        assert_eq!(key.metadata().unwrap().mode() & 0o777, 0o600);
        assert!(open().is_err());
        let mut data = store.load(false).await.unwrap();
        fs::write(&key, [0; 32]).unwrap();
        assert!(matches!(
            store.load(true).await,
            Err(Failure::StorageCorrupt)
        ));
        assert!(store.save(&mut data).is_err());
        fs::remove_file(&key).unwrap();
        assert!(matches!(
            store.load(true).await,
            Err(Failure::MasterKeyMissing)
        ));
        assert_eq!(fs::read(&store.path).unwrap(), saved);
        assert!(!key.exists());
        drop(store);
        assert!(open().is_err());
        fs::write(&key, &old).unwrap();
        fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).unwrap();
        let dir = key.parent().unwrap();
        let extra = dir.join("duplicate");
        fs::hard_link(&key, &extra).unwrap();
        assert!(open().is_err());
        fs::remove_file(extra).unwrap();
        let store = open().unwrap();
        let mut data = store.load(false).await.unwrap();
        store.save(&mut data).unwrap();
        fs::remove_file(&store.path).unwrap();
        assert!(store.load(true).await.is_err());
        assert!(!store.path.exists());
        drop(store);
        assert!(open().is_err());
    }

    #[test]
    fn unsafe_directory_permissions_and_links_fail_closed() {
        let home = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let path = home.path().join(".zterminal-headless");
        symlink(other.path(), &path).unwrap();
        assert!(Storage::in_home(home.path(), 55).is_err());
        assert_eq!(other.path().read_dir().unwrap().count(), 0);
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(Storage::in_home(home.path(), 55).is_err());
        assert_eq!(path.metadata().unwrap().mode() & 0o777, 0o755);
    }
}
