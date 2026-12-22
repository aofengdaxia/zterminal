//! Validate local file handles independently of SFTP's POSIX path grammar.
use std::{
    fs::{File, Metadata},
    io,
    path::{Path, PathBuf},
};

pub fn read_file(path: &Path) -> io::Result<File> {
    open(path, false, false)
}

pub fn open(path: &Path, write: bool, new: bool) -> io::Result<File> {
    #[cfg(windows)]
    {
        zterminal_platform::windows::open(path, write, new)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        File::options()
            .read(true)
            .write(write)
            .create_new(new)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
    }
}

pub fn checked_path(path: &Path) -> Result<PathBuf, &'static str> {
    #[cfg(windows)]
    let result = zterminal_platform::windows::checked(path);
    #[cfg(unix)]
    let result = path.canonicalize();
    result.map_err(|_| "invalid_local_file")
}

pub fn component(name: &str) -> bool {
    zterminal_ssh::files::component(name)
        && (!cfg!(windows) || zterminal_platform::windows_component(name))
}

pub fn directory(meta: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.is_dir() && meta.mode() & 0o022 == 0
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.is_dir()
            && meta.file_attributes() & winsafe::co::FILE_ATTRIBUTE::REPARSE_POINT.raw() == 0
    }
}

pub fn identity(_path: &Path, _meta: &Metadata) -> Result<(u64, u64), &'static str> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok((_meta.dev(), _meta.ino()))
    }
    #[cfg(windows)]
    {
        zterminal_platform::windows::identity(_path).map_err(|_| "unsafe_source")
    }
}

pub fn id(file: &File) -> Result<(u64, u64), &'static str> {
    #[cfg(unix)]
    {
        identity(
            Path::new(""),
            &file.metadata().map_err(|_| "entry_changed")?,
        )
    }
    #[cfg(windows)]
    {
        zterminal_platform::windows::file_id(file).map_err(|_| "entry_changed")
    }
}

pub fn private_file(file: &File) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        file.metadata()
            .is_ok_and(|m| m.is_file() && m.nlink() == 1 && m.mode() & 0o077 == 0)
    }
    #[cfg(windows)]
    {
        file.metadata().is_ok_and(|m| m.is_file()) && id(file).is_ok()
    }
}

pub fn publish(from: &Path, to: &Path) -> Result<(), &'static str> {
    #[cfg(unix)]
    let result = {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE).map_err(io::Error::from)
    };
    #[cfg(windows)]
    let result = zterminal_platform::windows::publish(from, to);
    result.map_err(|e| {
        if e.kind() == io::ErrorKind::AlreadyExists {
            "destination_exists"
        } else {
            "file_unavailable"
        }
    })
}
