//! Independent SFTP sessions. Never type into a live shell. We require
//! posix-rename, since removing the destination before a v3 rename loses data.
use super::{BLOCKED, CONFLICT, IO, LIMIT, Result, Snapshot, UNKNOWN, random};
use russh_sftp::{
    client::SftpSession,
    protocol::{FileAttributes, OpenFlags},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub(super) async fn read(sftp: &SftpSession, path: &str) -> Result<Snapshot> {
    if !zterminal_ssh::files::valid(path) || !path[1..].contains('/') {
        return Err(BLOCKED);
    }
    let meta = sftp.symlink_metadata(path).await.map_err(|_| IO)?;
    if !meta.is_regular()
        || meta.permissions.is_none_or(|m| m & 0o7000 != 0)
        || sftp.canonicalize(path).await.map_err(|_| IO)?.as_bytes() != path.as_bytes()
    {
        return Err(BLOCKED);
    }
    if meta.size.is_none_or(|s| s > LIMIT) {
        return Err("editor_size");
    }
    let mut file = sftp.open(path).await.map_err(|_| IO)?;
    let opened = file.metadata().await.map_err(|_| IO)?;
    let mut data = Vec::new();
    (&mut file)
        .take(LIMIT + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|_| IO)?;
    file.close().await.map_err(|_| IO)?;
    if meta.size != Some(data.len() as u64)
        || opened.mtime != meta.mtime
        || !opened.is_regular()
        || opened.permissions != meta.permissions
        || opened.uid != meta.uid
        || opened.gid != meta.gid
    {
        return Err(CONFLICT);
    }
    Snapshot::new(
        data,
        meta.uid.ok_or(IO)?,
        meta.gid.ok_or(IO)?,
        meta.permissions.ok_or(IO)?,
        (0, 0, meta.mtime.ok_or(IO)?.into(), 0),
    )
}

pub(super) async fn publish(
    sftp: &SftpSession,
    path: &str,
    before: &Snapshot,
    data: &[u8],
    authorized: impl Fn() -> Result<()>,
) -> Result<Snapshot> {
    authorized()?;
    let (dir, _) = path.rsplit_once('/').ok_or(BLOCKED)?;
    let stage = format!("{dir}/.zt-edit-{:032x}", u128::from_le_bytes(random()?));
    let mut file = sftp
        .open_with_flags_and_attributes(
            stage.as_str(),
            OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE,
            FileAttributes {
                permissions: Some(0o600),
                ..Default::default()
            },
        )
        .await
        .map_err(|_| "editor_permissions")?;
    let result = async {
        let created = file.metadata().await.map_err(|_| IO)?;
        if created.uid != Some(before.uid) || before.mode & 0o200 == 0 {
            return Err("editor_permissions");
        }
        file.write_all(data).await.map_err(|_| IO)?;
        file.flush().await.map_err(|_| IO)?;
        if created.gid != Some(before.gid) {
            file.set_metadata(FileAttributes {
                uid: Some(before.uid),
                gid: Some(before.gid),
                ..Default::default()
            })
            .await
            .map_err(|_| "editor_permissions")?;
        }
        file.set_metadata(FileAttributes {
            permissions: Some(before.mode),
            ..Default::default()
        })
        .await
        .map_err(|_| "editor_permissions")?;
        file.sync_all().await.map_err(|_| IO)?;
        file.close().await.map_err(|_| IO)?;
        before
            .verify(read(sftp, &stage).await?, data)
            .map_err(|_| IO)?;
        if &read(sftp, path).await? != before {
            return Err(CONFLICT);
        }
        authorized()?;
        if !sftp
            .posix_rename(stage.as_str(), path)
            .await
            .map_err(|_| UNKNOWN)?
        {
            return Err("editor_rename");
        }
        before.verify(read(sftp, path).await.map_err(|_| UNKNOWN)?, data)
    }
    .await;
    if result.is_err() && !matches!(result, Err(UNKNOWN)) && sftp.remove_file(stage).await.is_err()
    {
        return Err("editor_cleanup");
    }
    result
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::{
        fs,
        os::{
            fd::OwnedFd,
            unix::{
                fs::{PermissionsExt, symlink},
                net::UnixStream,
            },
        },
        path::Path,
        process::Command,
    };

    #[tokio::test]
    async fn openssh_atomic_save_detects_revocation_links_and_changes() {
        let bin = Path::new("/usr/lib/openssh/sftp-server");
        if !bin.exists() {
            eprintln!("OpenSSH SFTP server not installed");
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let path = root.join("生产 站点.conf");
        fs::write(&path, "server {\n}\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let name = path.to_str().unwrap();
        let (client, server) = UnixStream::pair().unwrap();
        let mut child = Command::new(bin)
            .current_dir(&root)
            .env_clear()
            .stdin(OwnedFd::from(server.try_clone().unwrap()))
            .stdout(OwnedFd::from(server))
            .spawn()
            .unwrap();
        let shutdown = client.try_clone().unwrap();
        client.set_nonblocking(true).unwrap();
        let sftp = SftpSession::new(tokio::net::UnixStream::from_std(client).unwrap())
            .await
            .unwrap();
        // A terminal ~/ link is relative to the authenticated SFTP login,
        // even when the editor process has a different working directory.
        let home = sftp.canonicalize(".").await.unwrap();
        assert_eq!(Path::new(&home), root);
        let from_home = format!("{home}/生产 站点.conf");
        assert_eq!(from_home, name);
        let before = read(&sftp, &from_home).await.unwrap();
        let data = b"server {\n  listen 8080;\n}\n";
        let after = publish(&sftp, name, &before, data, || Ok(()))
            .await
            .unwrap();
        assert_eq!(fs::read(&path).unwrap(), data);
        assert_eq!(after.mode, 0o640);
        let checks = std::cell::Cell::new(0);
        assert!(matches!(
            publish(&sftp, name, &after, b"new", || {
                checks.set(checks.get() + 1);
                if checks.get() == 1 {
                    Ok(())
                } else {
                    Err("revoked")
                }
            })
            .await,
            Err("revoked")
        ));
        assert_eq!(fs::read(&path).unwrap(), data);
        fs::write(&path, "edited outside").unwrap();
        assert!(matches!(
            publish(&sftp, name, &after, b"new", || Ok(())).await,
            Err(CONFLICT)
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), "edited outside");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        let link = root.join("link.conf");
        symlink(&path, &link).unwrap();
        assert!(matches!(
            read(&sftp, link.to_str().unwrap()).await,
            Err(BLOCKED)
        ));
        let script = root.join("脚本.sh");
        let script_name = script.to_str().unwrap();
        fs::write(&script, "#!/bin/sh\ntouch ./ran\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o750)).unwrap();
        let before = read(&sftp, script_name).await.unwrap();
        let text = before.text().unwrap() + "# edited\n";
        let data = before.encode(&text).unwrap();
        let after = publish(&sftp, script_name, &before, &data, || Ok(()))
            .await
            .unwrap();
        assert_eq!(after.mode, 0o750);
        assert_eq!(fs::read_to_string(script).unwrap(), text);
        assert!(!root.join("ran").exists());
        sftp.close().await.unwrap();
        drop(sftp);
        shutdown.shutdown(std::net::Shutdown::Both).unwrap();
        child.wait().unwrap();
    }
}
