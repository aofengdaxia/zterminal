//! Single-request local RPC. The scaffold exposes only non-sensitive service status.
mod endpoint;

use interprocess::local_socket::{
    ListenerOptions,
    tokio::{Stream, prelude::*},
};
use serde::{Serialize, de::DeserializeOwned};
use std::{io, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    task::JoinSet,
    time::timeout,
};
use zterminal_protocol::{Operation, PROTOCOL_VERSION, Request, Response, Status};

const MAX_FRAME: usize = 4096;
const DEADLINE: Duration = Duration::from_secs(3);
const MAX_CLIENTS: usize = 32;

fn invalid_frame() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid local protocol frame")
}

async fn read<T: DeserializeOwned>(stream: impl AsyncRead + Unpin) -> io::Result<T> {
    let mut frame = Vec::new();
    BufReader::new(stream.take(MAX_FRAME as u64))
        .read_until(b'\n', &mut frame)
        .await?;
    if frame.last() != Some(&b'\n') {
        return Err(invalid_frame());
    }
    serde_json::from_slice(&frame).map_err(|_| invalid_frame())
}

async fn write(stream: &mut (impl AsyncWrite + Unpin), value: &impl Serialize) -> io::Result<()> {
    let mut frame = serde_json::to_vec(value).map_err(|_| invalid_frame())?;
    frame.push(b'\n');
    if frame.len() > MAX_FRAME {
        return Err(invalid_frame());
    }
    stream.write_all(&frame).await?;
    stream.flush().await
}

pub async fn status() -> io::Result<Status> {
    timeout(DEADLINE, async {
        let mut stream = Stream::connect(endpoint::name(false)?).await?;
        let request = Request {
            protocol_version: PROTOCOL_VERSION,
            operation: Operation::Status,
        };
        write(&mut stream, &request).await?;
        match read(&mut stream).await? {
            Response::Status(info) if info.protocol_version == PROTOCOL_VERSION => Ok(info),
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "incompatible IPC version",
            )),
        }
    })
    .await?
}

pub async fn serve(handle: fn(Request) -> Response) -> io::Result<()> {
    let listener = ListenerOptions::new()
        .name(endpoint::name(true)?)
        .create_tokio()?;
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = clients.join_next(), if !clients.is_empty() => {}
            incoming = listener.accept(), if clients.len() < MAX_CLIENTS => {
                let mut stream = incoming?;
                clients.spawn(async move {
                    // A bad or idle client loses its connection, never the listener.
                    let _ = timeout(DEADLINE, async {
                        let req = read(&mut stream).await?;
                        write(&mut stream, &handle(req)).await
                    }).await;
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reject_oversized_and_unterminated_frames() {
        let mut data = br#"{"protocol_version":1,"operation":"status"}"#.to_vec();
        assert!(read::<Request>(&data[..]).await.is_err());
        data.resize(MAX_FRAME, b' ');
        data.push(b'\n');
        assert!(read::<Request>(&data[..]).await.is_err());
    }
}
