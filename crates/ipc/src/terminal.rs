//! Full-duplex owner connection. Each half has one reader/writer for its
//! entire lifetime. Dropping either unfinished pump always closes the session.
use crate::{
    framing::Stream,
    owner::{self, OwnerClient},
    service::{Channel, Service},
};
use serde::{Serialize, de::DeserializeOwned};
use std::{io, marker::PhantomData, time::Duration};
#[cfg(unix)]
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::{task::JoinSet, time::timeout};
#[cfg(windows)]
type OwnedReadHalf = tokio::io::ReadHalf<Stream>;
#[cfg(windows)]
type OwnedWriteHalf = tokio::io::WriteHalf<Stream>;
use zterminal_protocol::terminal::{Event, Input, Open};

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

fn split<R, W>(stream: Stream) -> (Reader<R>, Writer<W>) {
    #[cfg(unix)]
    let (reader, writer) = stream.into_split();
    #[cfg(windows)]
    let (reader, writer) = tokio::io::split(stream);
    (Reader(reader, PhantomData), Writer(writer, PhantomData))
}

impl OwnerClient {
    pub async fn terminal(&self, open: &Open) -> io::Result<(Reader<Event>, Writer<Input>)> {
        let mut stream = self.0.connect(Channel::Terminal).await?;
        owner::send(&mut stream, open).await?;
        Ok(split(stream))
    }
}

pub async fn serve<F: Future<Output = ()> + Send + 'static>(
    service: &Service,
    handle: impl Fn(Open, Reader<Input>, Writer<Event>) -> F + Clone + Send + 'static,
) -> io::Result<()> {
    let listener = service.bind(Channel::Terminal)?;
    let mut sessions = JoinSet::new();
    loop {
        let Some((mut stream, _)) = listener.accept().await? else {
            continue;
        };
        while sessions.try_join_next().is_some() {}
        if sessions.len() >= 16 {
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[tokio::test]
    async fn simultaneous_binary_traffic_and_close() {
        let (a, b) = Stream::pair().unwrap();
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
