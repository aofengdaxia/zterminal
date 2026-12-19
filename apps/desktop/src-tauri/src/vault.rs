//! The desktop stores its saved credentials in a private directory.
//! The key is local to this installation. A process with access to the whole
//! directory can decrypt it. Never expose file names or key material over IPC.
type Result<T> = std::result::Result<T, &'static str>;
use ring::rand::{SecureRandom, SystemRandom};
use rustix::{
    fs::{self, AtFlags, Mode, OFlags, RenameFlags},
    io::Errno,
    process::geteuid,
};
use std::{
    fs::{DirBuilder, File},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::Path,
};
use zeroize::Zeroizing;

pub(super) const DIRECTORY: &str = "credentials";
pub(super) const KEY: &str = "master.key";
const IO: &str = "storage_unavailable";
const UNSAFE: &str = "storage_permissions";
const BAD_KEY: &str = "local_key_invalid";

fn directory(fd: File, forbidden: u32) -> Result<File> {
    let meta = fd.metadata().map_err(|_| IO)?;
    if !meta.is_dir() || meta.uid() != geteuid().as_raw() || meta.mode() & forbidden != 0 {
        return Err(UNSAFE);
    }
    Ok(fd)
}

fn file(dir: &File, name: &str, flags: OFlags) -> Result<Option<File>> {
    let flags = flags | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let fd = match fs::openat(dir, name, flags, Mode::RUSR | Mode::WUSR) {
        Ok(fd) => File::from(fd),
        Err(Errno::NOENT) if !flags.contains(OFlags::CREATE) => return Ok(None),
        Err(Errno::LOOP) => return Err(UNSAFE),
        Err(_) => return Err(IO),
    };
    let meta = fd.metadata().map_err(|_| IO)?;
    if !meta.is_file()
        || meta.uid() != geteuid().as_raw()
        || meta.nlink() != 1
        || meta.mode() & 0o7777 != 0o600
    {
        return Err(UNSAFE);
    }
    Ok(Some(fd))
}

pub(super) struct Vault {
    dir: File,
    lock: File,
}

impl Drop for Vault {
    fn drop(&mut self) {
        // A concurrent PTY spawn can inherit the descriptor briefly before exec.
        let _ = self.lock.unlock();
    }
}

pub(super) fn prepare_base(base: &Path) -> Result<()> {
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(base)
        .map_err(|_| IO)
}

impl Vault {
    pub(super) fn open(base: &Path) -> Result<Self> {
        Self::open_directory(base, DIRECTORY)
    }

    pub(crate) fn open_directory(base: &Path, name: &str) -> Result<Self> {
        prepare_base(base)?;
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let parent = directory(
            fs::open(base, flags, Mode::empty())
                .map_err(|_| UNSAFE)?
                .into(),
            0o022,
        )?;
        match fs::mkdirat(&parent, name, Mode::RWXU) {
            Ok(()) | Err(Errno::EXIST) => (),
            Err(_) => return Err(IO),
        }
        // Pin all reads, temporary files and renames to this checked directory.
        let dir = directory(
            fs::openat(&parent, name, flags, Mode::empty())
                .map_err(|_| UNSAFE)?
                .into(),
            0o077,
        )?;
        let lock = file(&dir, "vault.lock", OFlags::RDWR | OFlags::CREATE)?.ok_or(IO)?;
        if name == "history-v1" {
            lock.lock().map_err(|_| IO)?;
        } else {
            lock.try_lock().map_err(|_| "login_busy")?;
        }
        Ok(Self { dir, lock })
    }

    pub(super) fn read(&self, name: &str) -> Result<Option<File>> {
        file(&self.dir, name, OFlags::RDONLY)
    }

    // The history key is shared across partitions. A missing file for the
    // current login does not mean it is safe to create a new key.
    pub(crate) fn empty_except_lock(&self) -> Result<bool> {
        for entry in fs::Dir::read_from(&self.dir).map_err(|_| IO)? {
            let entry = entry.map_err(|_| IO)?;
            if !matches!(entry.file_name().to_bytes(), b"." | b".." | b"vault.lock") {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(crate) fn remove(&self, name: &str) -> Result<()> {
        match fs::unlinkat(&self.dir, name, AtFlags::empty()) {
            Ok(()) | Err(Errno::NOENT) => Ok(()),
            Err(_) => Err(IO),
        }
    }

    // The caller holds the catalog lock and has checked BOTH encrypted files.
    // An absent or invalid key must never strand existing data under a new key.
    pub(super) fn master(&self, empty: bool) -> Result<Zeroizing<[u8; 32]>> {
        let mut key = Zeroizing::new([0; 32]);
        if let Some(mut input) = self.read(KEY)? {
            if input.metadata().map_err(|_| IO)?.len() != 32 {
                return Err(BAD_KEY);
            }
            input.read_exact(&mut *key).map_err(|_| BAD_KEY)?;
        } else {
            if !empty {
                return Err("local_key_missing");
            }
            SystemRandom::new().fill(&mut *key).map_err(|_| IO)?;
            self.publish(KEY, &*key, RenameFlags::NOREPLACE)?;
        }
        Ok(key)
    }

    pub(super) fn replace(&self, name: &str, encrypted: &[u8]) -> Result<()> {
        self.publish(name, encrypted, RenameFlags::empty())
    }

    fn publish(&self, name: &str, bytes: &[u8], flags: RenameFlags) -> Result<()> {
        let mut salt = [0; 16];
        SystemRandom::new().fill(&mut salt).map_err(|_| IO)?;
        let tmp = format!(".write-{:032x}", u128::from_be_bytes(salt));
        let mut out = file(
            &self.dir,
            &tmp,
            OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY,
        )?
        .ok_or(IO)?;
        let result = out
            .write_all(bytes)
            .and_then(|_| out.sync_all())
            .map_err(|_| IO)
            .and_then(|_| {
                fs::renameat_with(&self.dir, &tmp, &self.dir, name, flags).map_err(|_| IO)
            });
        if result.is_err() {
            let _ = fs::unlinkat(&self.dir, &tmp, AtFlags::empty());
        }
        result?;
        match fs::fsync(&self.dir) {
            Ok(()) | Err(Errno::INVAL | Errno::NOTSUP) => Ok(()),
            Err(_) => Err(IO),
        }
    }
}

#[cfg(test)]
#[test]
fn private_root_is_created_before_webkit_without_changing_existing_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().join("new").join("app-data");
    prepare_base(&base).unwrap();
    let mode = || base.metadata().unwrap().mode() & 0o777;
    assert_eq!(mode(), 0o700);
    std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o777)).unwrap();
    prepare_base(&base).unwrap();
    assert_eq!(mode(), 0o777);
    assert!(matches!(Vault::open(&base), Err(UNSAFE)));
}
