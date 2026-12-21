//! Only the native picker may introduce a Windows path. Keep it in Rust
//! and revalidate the local drive and file identity on every read/save.
use super::{BLOCKED, CONFLICT, IO, LIMIT, Result, Snapshot, UNKNOWN, check_path};
use std::{
    fs::OpenOptions,
    io::{Read, Write},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf, Prefix},
};
use winsafe::co;

pub(super) async fn pick(window: tauri::WebviewWindow) -> Result<PathBuf> {
    tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_parent(&window)
            .set_title("打开脚本、配置文件或文档")
            .add_filter("可编辑的文件", super::EXTENSIONS)
            .add_filter("Shell 脚本", &["sh"])
            .pick_file()
    })
    .await
    .map_err(|_| IO)?
    .ok_or("cancelled")
}

fn check_local(path: &Path) -> Result<()> {
    check_path(path)?;
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return Err(BLOCKED);
    };
    let Prefix::Disk(drive) = prefix.kind() else {
        return Err(BLOCKED);
    };
    let root = format!("{}:\\", char::from(drive));
    if !matches!(
        winsafe::GetDriveType(Some(&root)),
        co::DRIVE::FIXED | co::DRIVE::REMOVABLE
    ) {
        return Err(BLOCKED);
    }
    // Never follow a junction, symlink, cloud placeholder or alternate stream.
    let mut here = PathBuf::from(root);
    for component in path.components().skip(2) {
        let Component::Normal(part) = component else {
            return Err(BLOCKED);
        };
        let part = part.to_str().ok_or(BLOCKED)?;
        if part.contains(':') || part.ends_with(['.', ' ']) {
            return Err(BLOCKED);
        }
        here.push(part);
        let attrs = here.symlink_metadata().map_err(|_| IO)?.file_attributes();
        if attrs & co::FILE_ATTRIBUTE::REPARSE_POINT.raw() != 0 {
            return Err(BLOCKED);
        }
    }
    Ok(())
}

pub(super) fn resolve(path: &Path, private: &Path) -> Result<PathBuf> {
    check_local(path)?;
    let canonical = path.canonicalize().map_err(|_| IO)?;
    let raw = canonical.to_str().ok_or(BLOCKED)?;
    let resolved = Path::new(raw.strip_prefix(r"\\?\").unwrap_or(raw));
    check_local(resolved)?;
    if resolved.starts_with(private)
        || private
            .canonicalize()
            .is_ok_and(|dir| canonical.starts_with(dir))
    {
        return Err(BLOCKED);
    }
    Ok(resolved.to_path_buf())
}

pub(super) fn read(path: &Path) -> Result<Snapshot> {
    check_local(path)?;
    let file = OpenOptions::new()
        .read(true)
        .share_mode(co::FILE_SHARE::READ.raw())
        .custom_flags(co::FILE_FLAG::OPEN_REPARSE_POINT.raw())
        .open(path)
        .map_err(|_| IO)?;
    let info = winapi_util::file::information(&file).map_err(|_| IO)?;
    let attrs = info.file_attributes() as u32;
    let blocked =
        co::FILE_ATTRIBUTE::REPARSE_POINT | co::FILE_ATTRIBUTE::SYSTEM | co::FILE_ATTRIBUTE::HIDDEN;
    if !file.metadata().map_err(|_| IO)?.is_file()
        || info.number_of_links() != 1
        || attrs & blocked.raw() != 0
    {
        return Err(BLOCKED);
    }
    let mut raw = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut raw).map_err(|_| IO)?;
    Snapshot::new(
        raw,
        0,
        0,
        if attrs & co::FILE_ATTRIBUTE::READONLY.raw() == 0 {
            0o600
        } else {
            0o400
        },
        (
            info.volume_serial_number(),
            info.file_index(),
            info.last_write_time().unwrap_or_default() as i64,
            attrs as i64,
        ),
    )
}

pub(super) fn publish(path: &Path, before: &Snapshot, data: &[u8]) -> Result<Snapshot> {
    if before.mode & 0o200 == 0 {
        return Err(BLOCKED);
    }
    check_local(path)?;
    let mut file = tempfile::Builder::new()
        .prefix(".zterminal-")
        .tempfile_in(path.parent().ok_or(BLOCKED)?)
        .map_err(|_| IO)?;
    file.write_all(data)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| IO)?;
    let mut staged = file.into_temp_path();
    let replacement = staged.to_str().ok_or(BLOCKED)?;
    winsafe::SetFileAttributes(replacement, co::FILE_ATTRIBUTE::NORMAL).map_err(|_| IO)?;
    if read(path)? != *before {
        return Err(CONFLICT);
    }
    // ReplaceFile preserves destination ACLs. Do not ignore merge or ACL
    // failures, overwrite the original in place, or retry an uncertain write.
    winsafe::ReplaceFile(
        path.to_str().ok_or(BLOCKED)?,
        replacement,
        None,
        co::REPLACEFILE::default(),
    )
    .map_err(|_| UNKNOWN)?;
    staged.disable_cleanup(true);
    before.verify(read(path).map_err(|_| UNKNOWN)?, data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::editor::{Request, backup};
    use std::fs;

    #[test]
    fn safely_edits_local_scripts_without_running_them() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("检查 app.SH");
        let flag = dir.path().join("executed");
        let raw = format!("\u{feff}#!/bin/sh\r\ntouch '{}'\r\n", flag.display());
        fs::write(&script, &raw).unwrap();
        let path = resolve(&script, &dir.path().join("private")).unwrap();
        let original = read(&path).unwrap();
        let text = original.text().unwrap() + "echo ready\n";
        let changed = original.encode(&text).unwrap();
        let saved = publish(&path, &original, &changed).unwrap();
        assert_eq!(saved.text().unwrap(), text);
        assert_eq!(
            fs::read(&script).unwrap(),
            (raw + "echo ready\r\n").as_bytes()
        );
        assert!(!flag.exists());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        fs::write(&script, "other edit").unwrap();
        assert!(matches!(publish(&path, &saved, &changed), Err(CONFLICT)));
        assert_eq!(fs::read_to_string(&script).unwrap(), "other edit");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn refuses_raw_paths_streams_links_and_protected_files() {
        assert!(serde_json::from_str::<Request>(r#"{"op":"pick"}"#).is_ok());
        assert!(serde_json::from_str::<Request>(r#"{"op":"path","path":"C:/script.sh"}"#).is_err());
        assert!(serde_json::from_str::<Request>(r#"{"op":"pick","path":"C:/script.sh"}"#).is_err());
        let dir = tempfile::tempdir().unwrap();
        for name in [
            r"\\host\share\file.sh",
            r"\\?\C:\file.sh",
            "file.sh",
            r"C:\file.txt:stream.sh",
            r"C:\app\.ssh\file.sh",
            r"C:\credentials.sh",
        ] {
            assert_eq!(check_local(Path::new(name)), Err(BLOCKED));
        }
        let path = dir.path().join("demo.sh");
        fs::write(&path, "echo hello").unwrap();
        assert!(matches!(resolve(&path, dir.path()), Err(BLOCKED)));
        let link = dir.path().join("also.sh");
        fs::hard_link(&path, &link).unwrap();
        assert!(matches!(read(&path), Err(BLOCKED)));
        fs::remove_file(&link).unwrap();
        let mut permissions = path.metadata().unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions).unwrap();
        let before = read(&path).unwrap();
        assert!(matches!(publish(&path, &before, b"ignored"), Err(BLOCKED)));
        winsafe::SetFileAttributes(path.to_str().unwrap(), co::FILE_ATTRIBUTE::NORMAL).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"echo hello");
    }

    #[test]
    fn keeps_only_eight_versions_in_tab_without_sending_bodies_in_the_list() {
        let mut versions = Vec::new();
        for i in 0..12 {
            let data = format!("echo {i}");
            assert!(backup::remember(&mut versions, data.as_bytes()).unwrap());
            assert!(!backup::remember(&mut versions, data.as_bytes()).unwrap());
        }
        let list = serde_json::to_value(&versions).unwrap();
        assert_eq!(versions.len(), 8);
        assert!(!list.to_string().contains("echo"));
        assert_eq!(backup::selected(&versions, None).unwrap(), b"echo 11");
        assert_eq!(
            backup::selected(&versions, list[7]["id"].as_str()).unwrap(),
            b"echo 4"
        );
        assert!(backup::selected(&versions, Some("bogus")).is_err());
    }
}
