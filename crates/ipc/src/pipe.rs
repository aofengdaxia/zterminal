//! Paired Windows clients. Both ends verify the other account before the
//! first application frame. The task and control pipes have distinct ACLs.
use interprocess::os::windows::{
    named_pipe::{self as pipe, PipeListenerOptions, pipe_mode::Bytes},
    security_descriptor::SecurityDescriptor,
};
use std::{
    fs::OpenOptions,
    io,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsHandle, OwnedHandle},
    },
    path::PathBuf,
    time::Duration,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use widestring::U16CString;
use zterminal_platform::security::{current_sid, is_account_sid, thread_sid, verify_owner};
use zterminal_protocol::executor::valid_name;

pub type Stream = pipe::tokio::DuplexPipeStream<Bytes>;
pub type Listener = pipe::tokio::PipeListener<Bytes, Bytes>;
// SYNCHRONIZE | READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_WRITE_DATA |
// FILE_READ_DATA. Deliberately omit FILE_CREATE_PIPE_INSTANCE, which is
// included in GENERIC_WRITE on pipes.
const CLIENT: u32 = 0x0012_0083;
const HELLO: u8 = 1;
fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

pub fn path(broker: &str, name: &str, control: bool) -> io::Result<PathBuf> {
    if !is_account_sid(broker) || !valid_name(name) {
        return Err(denied());
    }
    let role = if control { "control" } else { "tasks" };
    Ok(format!(r"\\.\pipe\zterminal-v1-{broker}-{role}-{name}").into())
}

/// Interprocess creates the first instance exclusively, rejects remote
/// clients, and keeps the same security descriptor for every new instance.
pub fn listen(name: &str, assistant: Option<&str>) -> io::Result<Listener> {
    let broker = current_sid()?;
    let name = path(&broker, name, assistant.is_none())?;
    listen_at(name, assistant)
}

pub(crate) fn listen_at(path: PathBuf, assistant: Option<&str>) -> io::Result<Listener> {
    let broker = current_sid()?;
    let mut acl = format!("O:{broker}D:P(A;;GA;;;{broker})");
    if let Some(user) = assistant {
        if !is_account_sid(user) || user == broker {
            return Err(denied());
        }
        acl.push_str(&format!("(A;;0x{CLIENT:08x};;;{user})"));
    }
    let wide = U16CString::from_str(acl).map_err(|_| denied())?;
    let sd = SecurityDescriptor::deserialize(&wide)?;
    PipeListenerOptions::new()
        .path(path.as_os_str())
        .accept_remote(false)
        .security_descriptor(Some(sd))
        .input_buffer_size_hint(65536)
        .output_buffer_size_hint(65536)
        .create_tokio_duplex::<Bytes>()
}

pub async fn connect(broker: &str, name: &str, control: bool) -> io::Result<Stream> {
    let path = path(broker, name, control)?;
    connect_at(path, broker, control).await
}

pub(crate) async fn connect_at(path: PathBuf, broker: &str, control: bool) -> io::Result<Stream> {
    if (broker == current_sid()?) != control {
        return Err(denied());
    }
    let mut tries = 0;
    let file = loop {
        match OpenOptions::new()
            .access_mode(CLIENT)
            .custom_flags(0x4000_0000) // FILE_FLAG_OVERLAPPED
            .security_qos_flags(0x0001_0000) // SECURITY_IDENTIFICATION only
            .open(&path)
        {
            Ok(file) => break file,
            Err(e) if e.raw_os_error() == Some(231) && tries < 20 => {
                // ERROR_PIPE_BUSY. No bytes have been sent, so retry is safe.
                tries += 1;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(e) => return Err(e),
        }
    };
    // A process squatting on a predictable name cannot impersonate a broker.
    verify_owner(&file, broker)?;
    let mut stream = Stream::try_from(OwnedHandle::from(file)).map_err(|_| denied())?;
    stream.write_u8(HELLO).await?;
    Ok(stream)
}

fn identify(stream: &Stream) -> io::Result<String> {
    // Work only on a duplicate of this connected instance. Never read or
    // write through this synchronous wrapper. The guard reverts the identity
    // before any application data is parsed or any .await can yield.
    let handle = stream.as_handle().try_clone_to_owned()?;
    let duplicate = pipe::DuplexPipeStream::<Bytes>::try_from(handle).map_err(|_| denied())?;
    let _guard = duplicate.impersonate_client()?;
    thread_sid()
}

pub async fn authenticate(stream: &mut Stream, expected: &str) -> io::Result<()> {
    if !is_account_sid(expected)
        || stream.read_u8().await? != HELLO
        || identify(stream)? != expected
    {
        return Err(denied());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn local_token_owner_and_distinct_channels() {
        let me = current_sid().unwrap();
        let other = "S-1-5-21-1-2-3-4444";
        let name = format!("ptest{}", std::process::id());
        assert!(listen(&name, Some(&me)).is_err());
        assert!(path(&me, "..", false).is_err());
        assert!(path("BA", &name, true).is_err());
        assert!(connect(&me, &name, false).await.is_err());
        assert!(connect(other, &name, true).await.is_err());
        let control = listen(&name, None).unwrap();
        let _tasks = listen(&name, Some(other)).unwrap();
        let mut client = connect(&me, &name, true).await.unwrap();
        let mut server = control.accept().await.unwrap();
        authenticate(&mut server, &me).await.unwrap();
        assert!(thread_sid().is_err());
        server.write_u8(13).await.unwrap();
        assert_eq!(client.read_u8().await.unwrap(), 13);
        let _client = connect(&me, &name, true).await.unwrap();
        let mut server = control.accept().await.unwrap();
        assert!(authenticate(&mut server, other).await.is_err());
    }
}
