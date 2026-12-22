//! These operations never open a network share or follow a junction. Use the
//! original file handle to verify a file on resume rather than trusting its name.
use super::windows_component;
use std::{
    fs::{self, File, OpenOptions},
    io,
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf, Prefix},
};
use winsafe::co;

fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

fn check(path: &Path, create: bool) -> io::Result<()> {
    let mut parts = path.components();
    let Some(Component::Prefix(d)) = parts.next() else {
        return Err(denied());
    };
    let Prefix::Disk(letter) = d.kind() else {
        return Err(denied());
    };
    if parts.next() != Some(Component::RootDir) {
        return Err(denied());
    }
    let root = format!("{}:\\", char::from(letter));
    if !matches!(
        winsafe::GetDriveType(Some(&root)),
        co::DRIVE::FIXED | co::DRIVE::REMOVABLE
    ) {
        return Err(denied());
    }
    let mut prefix = PathBuf::from(root);
    for part in parts {
        let Component::Normal(name) = part else {
            return Err(denied());
        };
        if !name.to_str().is_some_and(windows_component) {
            return Err(denied());
        }
        prefix.push(name);
        match prefix.symlink_metadata() {
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
            Ok(m) if m.file_attributes() & co::FILE_ATTRIBUTE::REPARSE_POINT.raw() == 0 => (),
            _ => return Err(denied()),
        }
    }
    Ok(())
}

pub fn checked(path: &Path) -> io::Result<PathBuf> {
    check(path, false)?;
    let actual = path.canonicalize()?;
    let raw = actual.to_str().ok_or_else(denied)?;
    let result = PathBuf::from(raw.strip_prefix(r"\\?\").unwrap_or(raw));
    check(&result, false)?;
    Ok(result)
}

pub fn make_dir(path: &Path) -> io::Result<PathBuf> {
    check(path, true)?;
    fs::create_dir_all(path)?;
    let dir = checked(path)?;
    if !dir.is_dir() {
        return Err(denied());
    }
    Ok(dir)
}

pub fn file_id(file: &File) -> io::Result<(u64, u64)> {
    let info = winapi_util::file::information(file)?;
    if info.file_attributes() as u32 & co::FILE_ATTRIBUTE::REPARSE_POINT.raw() != 0
        || (!file.metadata()?.is_dir() && info.number_of_links() != 1)
    {
        return Err(denied());
    }
    Ok((info.volume_serial_number(), info.file_index()))
}

pub fn identity(path: &Path) -> io::Result<(u64, u64)> {
    let path = checked(path)?;
    let handle = OpenOptions::new()
        .access_mode(0)
        .custom_flags((co::FILE_FLAG::OPEN_REPARSE_POINT | co::FILE_FLAG::BACKUP_SEMANTICS).raw())
        .open(path)?;
    file_id(&handle)
}

/// A writer may be opened by
/// our own transfer checkpoint reader but cannot be deleted until publication.
pub fn open(path: &Path, write: bool, new: bool) -> io::Result<File> {
    check(path, new)?;
    let file = OpenOptions::new()
        .read(true)
        .write(write)
        .create_new(new)
        .share_mode((co::FILE_SHARE::READ | co::FILE_SHARE::WRITE).raw())
        .custom_flags(co::FILE_FLAG::OPEN_REPARSE_POINT.raw())
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(denied());
    }
    file_id(&file)?;
    Ok(file)
}

/// MoveFileW fails on collision. Both names must be siblings so this call
/// cannot fall back to a cross-volume copy and delete.
pub fn publish(from: &Path, to: &Path) -> io::Result<()> {
    if from.parent() != to.parent()
        || !to
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(windows_component)
    {
        return Err(denied());
    }
    check(from, false)?;
    winsafe::MoveFile(
        from.to_str().ok_or_else(denied)?,
        to.to_str().ok_or_else(denied)?,
    )
    .map_err(|e| io::Error::from_raw_os_error(e.raw() as i32))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn same_directory_no_clobber_and_identity() {
        let t = tempfile::tempdir().unwrap();
        let from = t.path().join("input");
        let to = t.path().join("output");
        let f = open(&from, true, true).unwrap();
        let id = file_id(&f).unwrap();
        drop(f);
        fs::write(&to, "original").unwrap();
        assert!(publish(&from, &to).is_err());
        assert_eq!(fs::read(&to).unwrap(), b"original");
        fs::remove_file(&to).unwrap();
        publish(&from, &to).unwrap();
        assert_eq!(identity(&to).unwrap(), id);
        fs::hard_link(&to, &from).unwrap();
        assert!(open(&to, false, false).is_err());
        assert!(identity(&from).is_err());
    }
}
