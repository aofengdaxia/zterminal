//! Config files can contain API tokens. Keep reads here, never send the file or
//! parser errors over IPC, and don't leave a second plaintext config as backup.
use super::{Action, Client, Entry, State};
use ring::rand::{SecureRandom, SystemRandom};
use rustix::{
    fs::{self, AtFlags, Mode, OFlags, RenameFlags},
    io::Errno,
};
use std::{
    fs::File,
    io::{Read, Write},
    os::unix::fs::MetadataExt,
    path::Path,
};
use zeroize::Zeroizing;
use zterminal_bridge::uid;

const MAX: u64 = 2 * 1024 * 1024;
const DIR: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const PRIVATE: Mode = Mode::RUSR.union(Mode::WUSR);
type Result<T> = std::result::Result<T, State>;

fn owned(dir: File) -> Result<File> {
    let meta = dir.metadata().map_err(|_| State::Unsafe)?;
    if !meta.is_dir() || meta.uid() != uid() || meta.mode() & 0o022 != 0 {
        return Err(State::Unsafe);
    }
    Ok(dir)
}

// Walk only the fixed profile path chosen by the native catalog. Pin each
// directory and do not follow a symlink, even for an intermediate component.
fn open_parent(home: &Path, relative: &str, create: bool) -> Result<Option<File>> {
    let mut dir = owned(
        fs::open(home, DIR, Mode::empty())
            .map_err(|_| State::Unsafe)?
            .into(),
    )?;
    for part in relative.split('/').filter(|s| !s.is_empty()) {
        if matches!(part, "." | "..") {
            return Err(State::Unsafe);
        }
        let child = match fs::openat(&dir, part, DIR, Mode::empty()) {
            Ok(f) => f,
            Err(Errno::NOENT) if !create => return Ok(None),
            Err(Errno::NOENT) => {
                fs::mkdirat(&dir, part, Mode::RWXU).map_err(|_| State::Failed)?;
                fs::openat(&dir, part, DIR, Mode::empty()).map_err(|_| State::Unsafe)?
            }
            Err(_) => return Err(State::Unsafe),
        };
        dir = owned(child.into())?;
    }
    Ok(Some(dir))
}

struct Snapshot {
    file: Option<File>,
    data: Zeroizing<String>,
}

fn read(dir: &File, name: &str) -> Result<Snapshot> {
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
    let file: File = match fs::openat(dir, name, flags, Mode::empty()) {
        Err(Errno::NOENT) => {
            return Ok(Snapshot {
                file: None,
                data: Zeroizing::default(),
            });
        }
        Err(_) => return Err(State::Unsafe),
        Ok(f) => f.into(),
    };
    let meta = file.metadata().map_err(|_| State::Unsafe)?;
    if !meta.is_file() || meta.nlink() != 1 || meta.uid() != uid() || meta.mode() & 0o7222 != 0o200
    {
        return Err(State::Unsafe);
    }
    if meta.len() > MAX {
        return Err(State::Large);
    }
    let mut data = Zeroizing::new(String::new());
    (&file)
        .take(MAX + 1)
        .read_to_string(&mut data)
        .map_err(|_| State::Invalid)?;
    if data.len() as u64 > MAX {
        return Err(State::Large);
    }
    Ok(Snapshot {
        file: Some(file),
        data,
    })
}

fn publish(dir: &File, name: &str, before: &Snapshot, body: &str) -> Result<()> {
    if body.len() as u64 > MAX {
        return Err(State::Large);
    }
    let mut salt = [0; 16];
    SystemRandom::new()
        .fill(&mut salt)
        .map_err(|_| State::Failed)?;
    let temp = format!(".zterminal-{:032x}.tmp", u128::from_be_bytes(salt));
    let flags = OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::WRONLY;
    let mut file: File = fs::openat(dir, &temp, flags, PRIVATE)
        .map_err(|_| State::Failed)?
        .into();
    let result = (|| {
        file.write_all(body.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| State::Failed)?;
        let flags = if let Some(old) = &before.file {
            let current = read(dir, name)?;
            let inode = |file: &File| {
                file.metadata()
                    .map(|m| (m.dev(), m.ino()))
                    .map_err(|_| State::Changed)
            };
            if inode(old)? != inode(current.file.as_ref().ok_or(State::Changed)?)?
                || before.data != current.data
            {
                return Err(State::Changed);
            }
            RenameFlags::empty()
        } else {
            RenameFlags::NOREPLACE
        };
        fs::renameat_with(dir, &temp, dir, name, flags).map_err(|e| {
            if e == Errno::EXIST {
                State::Changed
            } else {
                State::Failed
            }
        })
    })();
    if result.is_err() {
        let _ = fs::unlinkat(dir, &temp, AtFlags::empty());
    }
    result?;
    match fs::fsync(dir) {
        Ok(()) | Err(Errno::INVAL | Errno::NOTSUP) => Ok(()),
        Err(_) => Err(State::Failed),
    }
}

// A concurrent PTY launch can briefly inherit the open file description
// between fork and exec. Explicitly release our lock on every return path,
// including an idempotent install, even if a duplicate descriptor lives on.
struct ConfigLock<'a>(&'a File);

impl<'a> ConfigLock<'a> {
    fn acquire(file: &'a File) -> Result<Self> {
        file.try_lock().map_err(|_| State::Changed)?;
        Ok(Self(file))
    }
}

impl Drop for ConfigLock<'_> {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

pub(super) fn process(
    home: &Path,
    client: &Client,
    entry: &Entry,
    action: Action,
) -> Result<State> {
    let (parent, name) = client.path.rsplit_once('/').unwrap_or(("", &client.path));
    let Some(dir) = open_parent(home, parent, action == Action::Install)? else {
        return Ok(State::Available);
    };
    let before = read(&dir, name)?;
    let _lock = before
        .file
        .as_ref()
        .filter(|_| action != Action::Scan)
        .map(ConfigLock::acquire)
        .transpose()?;
    let (state, data) = entry.edit(client.format, &before.data, action)?;
    if let Some(text) = data {
        let text = Zeroizing::new(text);
        let expected = if action == Action::Install {
            State::Registered
        } else {
            State::Available
        };
        if entry.edit(client.format, &text, Action::Scan)?.0 != expected {
            return Err(State::Invalid);
        }
        publish(&dir, name, &before, &text)?;
    }
    Ok(state)
}

#[test]
fn config_lock_is_released_even_with_an_inherited_descriptor() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config");
    let first = File::create_new(&path).unwrap();
    let second = File::open(&path).unwrap();
    let locked = ConfigLock::acquire(&first).unwrap();
    let inherited = first.try_clone().unwrap();
    assert!(matches!(ConfigLock::acquire(&second), Err(State::Changed)));
    drop(locked);
    drop(first);
    let _next = ConfigLock::acquire(&second).unwrap();
    drop(inherited);
}

#[test]
fn stale_write_and_late_creation_never_replace_the_other_writer() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = File::open(tmp.path()).unwrap();
    let path = tmp.path().join("mcp.json");
    for first in [None, Some("{}")] {
        if let Some(data) = first {
            std::fs::write(&path, data).unwrap();
        }
        let old = read(&dir, "mcp.json").unwrap();
        std::fs::write(&path, "new contents").unwrap();
        assert_eq!(publish(&dir, "mcp.json", &old, "{}"), Err(State::Changed));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new contents");
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 1);
    }
}
