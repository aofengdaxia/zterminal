//! Full-duplex Linux owner connection. Each half has one reader/writer for its
//! entire lifetime. Dropping either unfinished pump always closes the session.
use crate::owner::{self, OwnerClient, trusted};
use serde::{Serialize, de::DeserializeOwned};
use std::{io, marker::PhantomData, time::Duration};
use tokio::{
    net::{
        UnixListener, UnixStream,
        unix::{OwnedReadHalf, OwnedWriteHalf},
    },
    task::JoinSet,
    time::timeout,
};
use zterminal_protocol::terminal::{Event, Input, Open};

fn name(uid: u32) -> String {
    format!("\0zterminal-terminal-v1-{uid}")
}

pub struct Reader<T>(OwnedReadHalf, PhantomData<T>);
pub struct Writer<T>(OwnedWriteHalf, PhantomData<T>);

impl<T: DeserializeOwned> Reader<T> {
    pub async fn read(&mut self) -> io::Result<T> {
        owner::receive(&mut self.0).await
    }
}
impl<T: Serialize> Writer<T> {
    pub async fn write(&mut self, value: &T) -> io::Result<()> {
        owner::send(&mut self.0, value).await
    }
}

fn split<R, W>(stream: UnixStream) -> (Reader<R>, Writer<W>) {
    let (reader, writer) = stream.into_split();
    (Reader(reader, PhantomData), Writer(writer, PhantomData))
}

impl OwnerClient {
    pub async fn terminal(&self, open: &Open) -> io::Result<(Reader<Event>, Writer<Input>)> {
        let mut stream = UnixStream::connect(name(self.0)).await?;
        if !trusted(&stream, self.0) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        owner::send(&mut stream, open).await?;
        Ok(split(stream))
    }
}

pub async fn serve<F: Future<Output = ()> + Send + 'static>(
    uid: u32,
    handle: impl Fn(Open, Reader<Input>, Writer<Event>) -> F + Clone + Send + 'static,
) -> io::Result<()> {
    let owner = owner::separate_uid(uid)?;
    let listener = UnixListener::bind(name(rustix::process::geteuid().as_raw()))?;
    let mut sessions = JoinSet::new();
    loop {
        let (mut stream, _) = listener.accept().await?;
        while sessions.try_join_next().is_some() {}
        if !trusted(&stream, owner) || sessions.len() >= 16 {
            continue;
        }
        let start = handle.clone();
        sessions.spawn(async move {
            let Ok(Ok(open)) =
                timeout(Duration::from_secs(5), owner::receive::<Open>(&mut stream)).await
            else {
                return;
            };
            if !open.size.valid() {
                return;
            }
            let (reader, writer) = split(stream);
            start(open, reader, writer).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn simultaneous_binary_traffic_and_close() {
        let (a, b) = UnixStream::pair().unwrap();
        let (mut events, mut input) = split::<Event, Input>(a);
        let (mut keys, mut output) = split::<Input, Event>(b);
        let bytes = vec![255; zterminal_protocol::terminal::CHUNK];
        let sender = async {
            input
                .write(&Input::Data {
                    bytes: bytes.clone(),
                })
                .await
                .unwrap();
            let Event::Data { bytes: got } = events.read().await.unwrap() else {
                panic!()
            };
            assert_eq!(got, bytes);
            drop(input);
        };
        let receiver = async {
            output
                .write(&Event::Data {
                    bytes: bytes.clone(),
                })
                .await
                .unwrap();
            assert!(keys.read().await.unwrap().valid());
            assert!(keys.read().await.is_err());
        };
        tokio::join!(sender, receiver);
    }
}
