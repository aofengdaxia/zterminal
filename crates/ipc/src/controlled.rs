//! Linux discovery lab. An external supervisor creates a connected pair for each
//! client. The runtime directory, a claimed name and a copied environment confer no rights.
use crate::{DEADLINE, read, write};
use rustix::process::{self, DumpableBehavior};
use serde::{Serialize, de::DeserializeOwned};
use std::{env, io, os::unix::net::UnixStream as Socket};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::UnixStream,
    time::timeout,
};

fn refused() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "invalid supervised channel",
    )
}

/// Call once in main before creating threads, async runtimes or opening other descriptors.
pub fn inherited(count: usize) -> io::Result<Vec<Socket>> {
    // Up to 32 discovery clients, control, a secret input and a verification stream.
    if !(1..=35).contains(&count)
        || env::var("LISTEN_FDS").ok() != Some(count.to_string())
        || env::var_os("LISTEN_FDS_FIRST_FD").is_some()
    {
        return Err(refused());
    }
    let mut fds = listenfd::ListenFd::from_env();
    if fds.len() != count {
        return Err(refused());
    }
    process::set_dumpable_behavior(DumpableBehavior::NotDumpable)?;
    (0..count)
        .map(|i| {
            let socket: Socket = fds
                .take_custom(i, libc::AF_UNIX, libc::SOCK_STREAM, "Unix stream")?
                .ok_or_else(refused)?;
            let peer = rustix::net::sockopt::socket_peercred(&socket)?;
            if !socket.local_addr()?.is_unnamed()
                || !socket.peer_addr()?.is_unnamed()
                || Some(peer.pid) != process::getppid()
                || peer.uid != process::geteuid()
            {
                return Err(refused());
            }
            socket.set_nonblocking(true)?;
            Ok(socket)
        })
        .collect()
}

/// Idle channels may wait for the next call. Partial frames and blocked replies have a deadline.
pub async fn serve_channel<T: DeserializeOwned, R: Serialize>(
    socket: Socket,
    mut handle: impl FnMut(T) -> R,
) -> io::Result<()> {
    serve_async(socket, |request| std::future::ready(Ok(handle(request)))).await
}

/// The same framing and deadline for trusted handlers which may wait on I/O.
pub async fn serve_async<T: DeserializeOwned, R: Serialize, F: Future<Output = io::Result<R>>>(
    socket: Socket,
    mut handle: impl FnMut(T) -> F,
) -> io::Result<()> {
    let mut stream = BufReader::new(UnixStream::from_std(socket)?);
    while !stream.fill_buf().await?.is_empty() {
        timeout(DEADLINE, async {
            let request = read(&mut stream).await?;
            write(stream.get_mut(), &handle(request).await?).await
        })
        .await??;
    }
    Ok(())
}
