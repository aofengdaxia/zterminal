//! Linux owner-only RPC. Both ends check the kernel UID before any payload.
//! A separate abstract socket avoids exposing an administrative path in service.sock.
pub(crate) use crate::framing::{receive, send, separate_uid, trusted};
use std::{io, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    time::timeout,
};
use zeroize::Zeroizing;
use zterminal_protocol::owner::{OwnerReply, OwnerRequest};

const DEADLINE: Duration = Duration::from_secs(18);

fn name(uid: u32) -> String {
    format!("\0zterminal-owner-v1-{uid}")
}
#[derive(Clone, Copy)]
pub struct OwnerClient(pub(crate) u32);
impl OwnerClient {
    /// The service UID is a trusted installation setting, never supplied by the WebView.
    pub fn configured() -> io::Result<Self> {
        let uid = std::env::var("ZTERMINAL_AUTH_UID")
            .ok()
            .and_then(|s| s.parse().ok())
            .ok_or(io::ErrorKind::NotFound)?;
        Ok(Self(separate_uid(uid)?))
    }

    /// For the owner account picker. The daemon independently enforces this.
    pub fn is_assistant_uid(&self, uid: u32) -> bool {
        uid != self.0 && separate_uid(uid).is_ok()
    }

    pub async fn call(&self, request: OwnerRequest, secret: &[u8]) -> io::Result<OwnerReply> {
        if request.secret_length() != Some(secret.len()) {
            return Err(crate::invalid_frame());
        }
        timeout(DEADLINE, async {
            let mut stream = UnixStream::connect(name(self.0)).await?;
            if !trusted(&stream, self.0) {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            send(&mut stream, &request).await?;
            stream.write_all(secret).await?;
            receive(&mut stream).await
        })
        .await?
    }
}

pub async fn serve(
    owner: u32,
    mut handle: impl AsyncFnMut(OwnerRequest, Zeroizing<Vec<u8>>) -> OwnerReply,
) -> io::Result<()> {
    let owner = separate_uid(owner)?;
    let listener = UnixListener::bind(name(rustix::process::geteuid().as_raw()))?;
    loop {
        let (mut stream, _) = listener.accept().await?;
        if !trusted(&stream, owner) {
            continue;
        }
        // Serialize mutations and approval consumption. A bad frame only drops its connection.
        let _ = timeout(DEADLINE, async {
            let request: OwnerRequest = receive(&mut stream).await?;
            let mut secret = Zeroizing::new(vec![
                0;
                request
                    .secret_length()
                    .ok_or_else(crate::invalid_frame)?
            ]);
            stream.read_exact(&mut secret).await?;
            let reply = handle(request, secret).await;
            send(&mut stream, &reply).await
        })
        .await;
    }
}
