//! Foreground, single-file SFTP for the macOS desktop. File handles and
//! contents never leave Rust. Use a trusted directory on each side.
pub mod local;
pub mod operations;
use super::{Result, store};
use ring::digest::{Context, Digest, SHA256};
use russh_sftp::{
    client::{SftpSession, error::Error},
    protocol::{FileAttributes, OpenFlags, StatusCode},
};
use std::{
    fs,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroizing;
use zterminal_ssh::files::{component, valid};

const MAX: u64 = 1024 * 1024 * 1024;
const IO: &str = "file_unavailable";
const UNSAFE: &str = "unsafe_source";
const EXISTS: &str = "destination_exists";
const SIZE: &str = "size_mismatch";

#[derive(Clone, serde::Serialize)]
pub struct Progress {
    pub phase: &'static str,
    pub bytes: u64,
    pub total: u64,
}
type Report<'a> = dyn Fn(Progress) -> Result<()> + Send + Sync + 'a;

pub fn validate(path: &str, bytes: Option<u64>) -> Result<()> {
    if path == "/" || !valid(path) || bytes.is_some_and(|n| n > MAX || !path[1..].contains('/')) {
        return Err(UNSAFE);
    }
    Ok(())
}

async fn copy(
    reader: &mut (impl AsyncRead + Unpin),
    writer: &mut (impl AsyncWrite + Unpin),
    total: u64,
    phase: &'static str,
    report: &Report<'_>,
) -> Result<Digest> {
    let mut buf = Zeroizing::new(vec![0u8; 64 * 1024]);
    let mut digest = Context::new(&SHA256);
    let mut bytes = 0;
    report(Progress {
        phase,
        bytes,
        total,
    })?;
    while bytes < total {
        let n = (total - bytes).min(buf.len() as u64) as usize;
        reader.read_exact(&mut buf[..n]).await.map_err(|_| IO)?;
        writer.write_all(&buf[..n]).await.map_err(|_| IO)?;
        digest.update(&buf[..n]);
        bytes += n as u64;
        if bytes.is_multiple_of(512 * 1024) || bytes == total {
            writer.flush().await.map_err(|_| IO)?;
            report(Progress {
                phase,
                bytes,
                total,
            })?;
        }
    }
    if reader.read(&mut buf[..1]).await.map_err(|_| IO)? != 0 {
        return Err(SIZE);
    }
    Ok(digest.finish())
}

async fn absent(sftp: &SftpSession, path: &str) -> Result<()> {
    match sftp.symlink_metadata(path).await {
        Ok(_) => Err(EXISTS),
        Err(Error::Status(s)) if s.status_code == StatusCode::NoSuchFile => Ok(()),
        Err(_) => Err(IO),
    }
}

async fn source(
    sftp: &SftpSession,
    path: &str,
    total: u64,
) -> Result<russh_sftp::client::fs::File> {
    let attrs = sftp.symlink_metadata(path).await.map_err(|_| IO)?;
    if !attrs.is_regular()
        || sftp.canonicalize(path).await.map_err(|_| IO)?.as_bytes() != path.as_bytes()
    {
        return Err(UNSAFE);
    }
    if attrs.size != Some(total) {
        return Err(SIZE);
    }
    sftp.open(path).await.map_err(|_| IO)
}

async fn verify(
    sftp: &SftpSession,
    path: &str,
    total: u64,
    digest: Digest,
    report: &Report<'_>,
) -> Result<()> {
    let mut remote = source(sftp, path, total).await?;
    let readback = copy(
        &mut remote,
        &mut tokio::io::sink(),
        total,
        "verifying",
        report,
    )
    .await?;
    remote.close().await.map_err(|_| IO)?;
    if digest.as_ref() != readback.as_ref() {
        return Err("digest_mismatch");
    }
    Ok(())
}

pub async fn upload(sftp: &SftpSession, dir: &str, path: &Path, report: &Report<'_>) -> Result<()> {
    validate(dir, None)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| component(n))
        .ok_or("invalid_local_file")?;
    let dest = format!("{dir}/{name}");
    let stage = format!("{dir}/.zterminal-{}.part", store::id()?);
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| "invalid_local_file")?;
    let attr = file.metadata().map_err(|_| IO)?;
    if !attr.is_file() || attr.len() > MAX {
        return Err("invalid_local_file");
    }
    let mut file = tokio::fs::File::from_std(file);
    if !valid(&dest)
        || !valid(&stage)
        || sftp.canonicalize(dir).await.map_err(|_| IO)?.as_bytes() != dir.as_bytes()
        || !sftp.symlink_metadata(dir).await.map_err(|_| IO)?.is_dir()
    {
        return Err("invalid_destination");
    }
    absent(sftp, &dest).await?;
    let mut remote = sftp
        .open_with_flags_and_attributes(
            stage.as_str(),
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
            FileAttributes {
                permissions: Some(0o600),
                ..Default::default()
            },
        )
        .await
        .map_err(|_| IO)?;
    let result = async {
        let total = attr.len();
        let digest = copy(&mut file, &mut remote, total, "writing", report).await?;
        remote.close().await.map_err(|_| IO)?;
        verify(sftp, &stage, total, digest, report).await?;
        absent(sftp, &dest).await?;
        report(Progress {
            phase: "publishing",
            bytes: total,
            total,
        })?;
        // Standard SFTP v3 rename rejects an existing target. Never use posix-rename.
        sftp.rename(stage.as_str(), dest.as_str())
            .await
            .map_err(|_| "publication_unknown")
    }
    .await;
    if result.is_err() {
        let _ = sftp.remove_file(stage.as_str()).await;
    }
    result
}

pub async fn download(
    sftp: &SftpSession,
    path: &str,
    total: u64,
    dir: &Path,
    report: &Report<'_>,
) -> Result<()> {
    validate(path, Some(total))?;
    let name = path.rsplit('/').next().ok_or(UNSAFE)?;
    let dest = dir.join(name);
    if !fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir() && m.permissions().mode() & 0o022 == 0) {
        return Err("unsafe_folder");
    }
    if dest.symlink_metadata().is_ok() {
        return Err(EXISTS);
    }
    let mut remote = source(sftp, path, total).await?;
    let tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| IO)?;
    let mut file = tokio::fs::File::from_std(tmp.reopen().map_err(|_| IO)?);
    let digest = copy(&mut remote, &mut file, total, "reading", report).await?;
    remote.close().await.map_err(|_| IO)?;
    file.sync_all().await.map_err(|_| IO)?;
    drop(file);
    verify(sftp, path, total, digest, report).await?;
    report(Progress {
        phase: "publishing",
        bytes: total,
        total,
    })?;
    tmp.persist_noclobber(dest).map_err(|err| {
        if err.error.kind() == std::io::ErrorKind::AlreadyExists {
            EXISTS
        } else {
            IO
        }
    })?;
    Ok(())
}
