use serde::{Serialize, de::DeserializeOwned};
use std::io;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[cfg(windows)]
pub(crate) use crate::pipe::Stream;
#[cfg(unix)]
pub(crate) use tokio::net::UnixStream as Stream;
const LIMIT: usize = 64 * 1024;
#[cfg(unix)]
pub(crate) fn separate_uid(uid: u32) -> io::Result<u32> {
    let me = rustix::process::geteuid().as_raw();
    if me == 0 || uid == 0 || me == uid || uid == u32::MAX {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(uid)
}

#[cfg(unix)]
pub(crate) fn trusted(stream: &Stream, expected: u32) -> bool {
    stream.peer_cred().is_ok_and(|peer| peer.uid() == expected)
}

pub(crate) async fn send<T: Serialize>(
    stream: &mut (impl tokio::io::AsyncWrite + Unpin),
    value: &T,
) -> io::Result<()> {
    let data = serde_json::to_vec(value).map_err(|_| crate::invalid_frame())?;
    if data.len() > LIMIT {
        return Err(crate::invalid_frame());
    }
    stream.write_u32(data.len() as u32).await?;
    stream.write_all(&data).await
}
pub(crate) async fn receive<T: DeserializeOwned>(
    stream: &mut (impl tokio::io::AsyncRead + Unpin),
) -> io::Result<T> {
    let len = stream.read_u32().await? as usize;
    if !(1..=LIMIT).contains(&len) {
        return Err(crate::invalid_frame());
    }
    let mut data = vec![0; len];
    stream.read_exact(&mut data).await?;
    serde_json::from_slice(&data).map_err(|_| crate::invalid_frame())
}
