//! Publish a verified download without replacement in the caller's private
//! directory. Linux uses an anonymous file, macOS and Windows a private temporary name.
use super::*;
#[cfg(target_os = "linux")]
use rustix::fs::{AtFlags, CWD, linkat};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(target_os = "linux")]
use std::os::unix::io::AsRawFd;
use zterminal_protocol::tasks::{Output, State};

struct Target {
    parent: File,
    #[cfg(any(target_os = "macos", windows))]
    stage: tempfile::TempPath,
}

#[cfg(windows)]
fn target(dir: &Path, name: &str) -> io::Result<(Target, tokio::fs::File)> {
    if !windows_component(name) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let parent = security::private_dir(dir)?;
    match dir.join(name).symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
        Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
    }
    let (file, stage) = tempfile::NamedTempFile::new_in(dir)?.into_parts();
    security::verify_private(&file)?;
    Ok((Target { parent, stage }, tokio::fs::File::from_std(file)))
}

#[cfg(unix)]
fn target(dir: &Path, name: &str) -> io::Result<(Target, tokio::fs::File)> {
    if matches!(name, "" | "." | "..")
        || name.len() > 255
        || name.contains('/')
        || name.chars().any(char::is_control)
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let parent = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)?;
    let meta = parent.metadata()?;
    if meta.uid() != rustix::process::geteuid().as_raw() || meta.mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    #[cfg(target_os = "macos")]
    let path = dir.to_path_buf();
    #[cfg(target_os = "linux")]
    let path = PathBuf::from(format!("/proc/self/fd/{}", parent.as_raw_fd()));
    match std::fs::symlink_metadata(path.join(name)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
        Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
    }
    #[cfg(target_os = "macos")]
    {
        if dir.canonicalize()? != dir {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let (file, stage) = tempfile::NamedTempFile::new_in(dir)?.into_parts();
        Ok((Target { parent, stage }, tokio::fs::File::from_std(file)))
    }
    #[cfg(target_os = "linux")]
    {
        let file = OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_TMPFILE)
            .mode(0o600)
            .open(path)?;
        Ok((Target { parent }, tokio::fs::File::from_std(file)))
    }
}

impl Client {
    pub fn downloads_enabled(&self) -> bool {
        self.downloads.is_some()
    }

    pub async fn fetch(&self, task_id: String, name: &str) -> Result<Reply, String> {
        let dir = self
            .downloads
            .as_ref()
            .ok_or("download_directory_required")?;
        let (target, mut dest) = target(dir, name).map_err(|e| match e.kind() {
            io::ErrorKind::AlreadyExists => "destination_exists",
            io::ErrorKind::InvalidInput => "invalid_local_file",
            _ => "download_directory_unavailable",
        })?;
        let mut stream = self
            .start(&Request::Fetch {
                task_id: task_id.clone(),
            })
            .await?;
        let Reply::File { bytes, sha256 } = read_reply(&mut stream).await? else {
            return Err("incompatible_protocol".into());
        };
        if bytes > MAX_UPLOAD || sha256.len() != 64 {
            return Err("invalid_download".into());
        }
        let mut digest = Sha256::new();
        let mut buffer = Zeroizing::new(vec![0u8; CHUNK]);
        let mut remaining = bytes;
        while remaining > 0 {
            let count = remaining.min(CHUNK);
            let data = &mut buffer[..count];
            timeout(DEADLINE, stream.read_exact(data))
                .await
                .map_err(|_| "service_timeout")?
                .map_err(|_| "transfer_interrupted")?;
            digest.update(&*data);
            dest.write_all(data).await.map_err(|_| "write_failed")?;
            remaining -= count;
        }
        let actual: String = digest
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if actual != sha256 {
            return Err("digest_mismatch".into());
        }
        dest.flush().await.map_err(|_| "write_failed")?;
        dest.sync_all().await.map_err(|_| "write_failed")?;
        stream
            .write_u8(1)
            .await
            .map_err(|_| "transfer_interrupted")?;
        let reply = read_reply(&mut stream).await?;
        if !matches!(&reply,Reply::Task{task} if task.id==task_id && task.state==State::Succeeded
            && matches!(&task.result,Some(Output::Download{bytes:len,sha256:hash}) if *len==bytes&&*hash==sha256))
        {
            return Err("invalid_download".into());
        }
        // Never replace a competing name that arrived after target().
        #[cfg(windows)]
        {
            let file = dest.into_std().await;
            let id = disk::file_id(&file).map_err(|_| "publish_failed")?;
            if disk::identity(&target.stage).ok() != Some(id)
                || disk::identity(dir).ok()
                    != Some(disk::file_id(&target.parent).map_err(|_| "publish_failed")?)
            {
                return Err("publish_failed".into());
            }
            drop(file);
            disk::publish(&target.stage, &dir.join(name)).map_err(|e| match e.kind() {
                io::ErrorKind::AlreadyExists => "destination_exists",
                _ => "publish_failed",
            })?;
        }
        #[cfg(target_os = "macos")]
        {
            let meta = dest.metadata().await.map_err(|_| "publish_failed")?;
            let current = target
                .stage
                .symlink_metadata()
                .map_err(|_| "publish_failed")?;
            if meta.dev() != current.dev() || meta.ino() != current.ino() || current.nlink() != 1 {
                return Err("publish_failed".into());
            }
            let file = target.stage.file_name().ok_or("publish_failed")?;
            rustix::fs::renameat_with(
                &target.parent,
                file,
                &target.parent,
                name,
                rustix::fs::RenameFlags::NOREPLACE,
            )
            .map_err(|e| {
                if e == rustix::io::Errno::EXIST {
                    "destination_exists"
                } else {
                    "publish_failed"
                }
            })?;
        }
        #[cfg(target_os = "linux")]
        {
            let temp = format!("/proc/self/fd/{}", dest.as_raw_fd());
            linkat(CWD, temp, &target.parent, name, AtFlags::SYMLINK_FOLLOW).map_err(|e| {
                if e == rustix::io::Errno::EXIST {
                    "destination_exists"
                } else {
                    "publish_failed"
                }
            })?;
        }
        #[cfg(unix)]
        target
            .parent
            .sync_all()
            .map_err(|_| "publish_unconfirmed")?;
        Ok(reply)
    }
}
