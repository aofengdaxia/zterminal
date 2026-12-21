use super::{BLOCKED, CONFLICT, IO, LIMIT, Result, Snapshot, UNKNOWN, check_path};
use std::{
    fs::{OpenOptions, Permissions},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

pub(super) fn resolve(path: &Path, private: &Path) -> Result<PathBuf> {
    check_path(path)?;
    if path.symlink_metadata().map_err(|_| IO)?.is_symlink() {
        return Err(BLOCKED);
    }
    // /etc and /tmp are themselves aliases on macOS.
    let resolved = path.canonicalize().map_err(|_| IO)?;
    check_path(&resolved)?;
    if resolved.starts_with(private)
        || private
            .canonicalize()
            .is_ok_and(|p| resolved.starts_with(p))
    {
        return Err(BLOCKED);
    }
    Ok(resolved)
}

pub(super) fn read(path: &Path) -> Result<Snapshot> {
    if path.canonicalize().map_err(|_| IO)? != path {
        return Err(BLOCKED);
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| IO)?;
    let meta = file.metadata().map_err(|_| IO)?;
    if !meta.is_file() || meta.nlink() != 1 || meta.mode() & 0o7000 != 0 {
        return Err(BLOCKED);
    }
    let mut data = Vec::new();
    file.take(LIMIT + 1)
        .read_to_end(&mut data)
        .map_err(|_| IO)?;
    Snapshot::new(
        data,
        meta.uid(),
        meta.gid(),
        meta.mode(),
        (meta.dev(), meta.ino(), meta.mtime(), meta.mtime_nsec()),
    )
}

pub(super) fn publish(path: &Path, before: &Snapshot, data: &[u8]) -> Result<Snapshot> {
    if before.uid != rustix::process::geteuid().as_raw() || before.mode & 0o200 == 0 {
        return Err("editor_permissions");
    }
    let dir = path.parent().ok_or(BLOCKED)?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".zt-edit-")
        .tempfile_in(dir)
        .map_err(|_| IO)?;
    tmp.write_all(data).map_err(|_| IO)?;
    let meta = tmp.as_file().metadata().map_err(|_| IO)?;
    if meta.gid() != before.gid {
        rustix::fs::fchown(
            tmp.as_file(),
            None,
            Some(rustix::process::Gid::from_raw(before.gid)),
        )
        .map_err(|_| "editor_permissions")?;
    }
    tmp.as_file()
        .set_permissions(Permissions::from_mode(before.mode))
        .map_err(|_| IO)?;
    tmp.as_file().sync_all().map_err(|_| IO)?;
    if &read(path)? != before {
        return Err(CONFLICT);
    }
    tmp.persist(path).map_err(|_| IO)?;
    let after = read(path).map_err(|_| UNKNOWN)?;
    before.verify(after, data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};
    #[test]
    fn editing_shell_sources_preserves_execute_bits_without_running_them() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("检查.sh");
        let marker = root.join("ran");
        let body = format!("#!/bin/sh\ntouch '{}'\n", marker.display());
        for mode in [0o750, 0o600] {
            fs::write(&path, &body).unwrap();
            fs::set_permissions(&path, Permissions::from_mode(mode)).unwrap();
            let resolved = resolve(&path, &root.join("private")).unwrap();
            let before = read(&resolved).unwrap();
            let text = before.text().unwrap() + "# 说明\n";
            let after = publish(&resolved, &before, &before.encode(&text).unwrap()).unwrap();
            assert_eq!(after.text().unwrap(), text);
            assert_eq!(after.mode, mode);
            assert!(!marker.exists());
        }
    }

    #[test]
    fn preserves_mode_bom_crlf_and_rejects_changed_or_linked_source() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("php.ini");
        fs::write(&path, "\u{feff}a=1\r\n").unwrap();
        fs::set_permissions(&path, Permissions::from_mode(0o640)).unwrap();
        let original = read(&path).unwrap();
        assert_eq!(original.text().unwrap(), "a=1\n");
        let edit = original.encode("a=22\n").unwrap();
        let next = publish(&path, &original, &edit).unwrap();
        assert_eq!(next.mode, 0o640);
        assert_eq!(fs::read_to_string(&path).unwrap(), "\u{feff}a=22\r\n");
        fs::write(&path, "a=33\n").unwrap();
        assert!(matches!(publish(&path, &next, &edit), Err(CONFLICT)));
        assert_eq!(fs::read_to_string(&path).unwrap(), "a=33\n");
        let link = path.with_file_name("other.ini");
        symlink(&path, &link).unwrap();
        assert!(resolve(&link, dir.path()).is_err());
        assert!(read(&link).is_err());
        fs::hard_link(&path, path.with_file_name("copy")).unwrap();
        assert!(read(&path).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
    }
}
