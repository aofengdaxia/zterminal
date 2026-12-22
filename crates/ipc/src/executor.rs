//! A local, OS-identity-checked broker terminates the assistant connection. The
//! remote end is a forced SSH command under a dedicated unprivileged account.
//! Both ends decode and re-encode every message. No socket forwarding.
use crate::{
    framing::{Stream, receive, send},
    invalid_frame,
};
use std::{env, io, path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    time::timeout,
};
use zeroize::Zeroizing;
use zterminal_protocol::{
    executor::{Call, Operation, Response, VERSION},
    tasks::{CHUNK, MAX_UPLOAD, Reply, Request},
};

#[derive(Clone)]
pub(crate) struct Route {
    pub name: String,
    #[cfg(unix)]
    pub uid: u32,
    #[cfg(windows)]
    pub sid: String,
    #[cfg(unix)]
    path: PathBuf,
}

impl Route {
    pub fn selected() -> bool {
        [
            "ZTERMINAL_EXECUTOR",
            "ZTERMINAL_BRIDGE_UID",
            "ZTERMINAL_BRIDGE_SID",
            "ZTERMINAL_BRIDGE_SOCKET",
        ]
        .iter()
        .any(|k| env::var_os(k).is_some())
    }

    pub fn configured() -> io::Result<Option<Self>> {
        if !Self::selected() {
            return Ok(None);
        }
        let name = env::var("ZTERMINAL_EXECUTOR").map_err(|_| invalid_frame())?;
        let path = PathBuf::from(env::var_os("ZTERMINAL_BRIDGE_SOCKET").ok_or_else(invalid_frame)?);
        #[cfg(windows)]
        {
            let sid = env::var("ZTERMINAL_BRIDGE_SID").map_err(|_| invalid_frame())?;
            if env::var_os("ZTERMINAL_BRIDGE_UID").is_some()
                || path != crate::pipe::path(&sid, &name, false)?
                || zterminal_platform::security::current_sid()? == sid
            {
                return Err(invalid_frame());
            }
            Ok(Some(Self { name, sid }))
        }
        #[cfg(unix)]
        {
            let uid = env::var("ZTERMINAL_BRIDGE_UID")
                .ok()
                .and_then(|v| v.parse().ok())
                .ok_or_else(invalid_frame)?;
            if env::var_os("ZTERMINAL_BRIDGE_SID").is_some()
                || !zterminal_protocol::executor::valid_name(&name)
                || !path.is_absolute()
            {
                return Err(invalid_frame());
            }
            Ok(Some(Self { name, uid, path }))
        }
    }

    pub async fn start(&self, request: &Request) -> io::Result<Stream> {
        let call = Call::new(&self.name, request).ok_or_else(invalid_frame)?;
        #[cfg(windows)]
        let mut stream = crate::pipe::connect(&self.sid, &self.name, false).await?;
        #[cfg(unix)]
        let mut stream = Stream::connect(&self.path).await?;
        #[cfg(unix)]
        if !crate::framing::trusted(&stream, self.uid) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        send(&mut stream, &call).await?;
        Ok(stream)
    }
}

const IDLE: Duration = Duration::from_secs(20);
pub async fn read_call(stream: &mut (impl AsyncRead + Unpin), name: &str) -> io::Result<Call> {
    let call: Call = timeout(IDLE, receive(stream)).await??;
    if !call.valid(name) {
        return Err(invalid_frame());
    }
    Ok(call)
}

pub async fn reject(stream: &mut Stream, code: &'static str) {
    let _ = timeout(IDLE, send(stream, &Reply::Error { code: code.into() })).await;
}

// Peer on the far side of this hop. Exactly one of the two links is
// the versioned SSH protocol. Local operations stay kernel-authenticated.
#[derive(Clone, Copy)]
enum Hop<'a> {
    Bridge(&'a str),
    #[cfg(any(target_os = "linux", windows))]
    Receiver(&'a str),
}
impl Hop<'_> {
    async fn read(self, s: &mut (impl AsyncRead + Unpin)) -> io::Result<Reply> {
        match self {
            Hop::Bridge(name) => {
                let r: Response = timeout(IDLE, receive(s)).await??;
                if r.version != VERSION || name != r.executor {
                    return Err(invalid_frame());
                }
                Ok(r.reply)
            }
            #[cfg(any(target_os = "linux", windows))]
            Hop::Receiver(_) => timeout(IDLE, receive(s)).await?,
        }
    }
    async fn write(self, s: &mut (impl AsyncWrite + Unpin), reply: Reply) -> io::Result<()> {
        match self {
            Hop::Bridge(_) => send(s, &reply).await?,
            #[cfg(any(target_os = "linux", windows))]
            Hop::Receiver(name) => {
                send(
                    s,
                    &Response {
                        version: VERSION,
                        executor: name.into(),
                        reply,
                    },
                )
                .await?
            }
        }
        s.flush().await
    }
}

async fn body(
    from: &mut (impl AsyncRead + Unpin),
    to: &mut (impl AsyncWrite + Unpin),
    mut left: usize,
) -> io::Result<()> {
    let mut buffer = Zeroizing::new(vec![0; CHUNK]);
    while left > 0 {
        let n = left.min(CHUNK);
        timeout(IDLE, from.read_exact(&mut buffer[..n])).await??;
        timeout(IDLE, to.write_all(&buffer[..n])).await??;
        left -= n;
    }
    timeout(IDLE, to.flush()).await?
}

async fn exchange(
    hop: Hop<'_>,
    caller: &mut (impl AsyncRead + AsyncWrite + Unpin),
    service: &mut (impl AsyncRead + AsyncWrite + Unpin),
    upload: Option<usize>,
    fetch: bool,
) -> io::Result<()> {
    let mut reply = hop.read(service).await?;
    if let Reply::Error { .. } = reply {
        return hop.write(caller, reply).await;
    }
    if let Some(bytes) = upload {
        if !matches!(reply, Reply::Ready {}) {
            return Err(invalid_frame());
        }
        hop.write(caller, reply).await?;
        body(caller, service, bytes).await?;
        reply = hop.read(service).await?;
    } else if fetch {
        let Reply::File { bytes, ref sha256 } = reply else {
            return Err(invalid_frame());
        };
        if bytes > MAX_UPLOAD
            || sha256.len() != 64
            || !sha256.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(invalid_frame());
        }
        hop.write(caller, reply).await?;
        body(service, caller, bytes).await?;
        // Pass the receipt only after the original client has verified and
        // synced the entire file. A disconnect cannot acknowledge a claim.
        if timeout(IDLE, caller.read_u8()).await?? != 1 {
            return Err(invalid_frame());
        }
        service.write_u8(1).await?;
        service.flush().await?;
        reply = hop.read(service).await?;
    }
    if matches!(reply, Reply::Ready {} | Reply::File { .. }) {
        return Err(invalid_frame());
    }
    hop.write(caller, reply).await
}

/// Read-only connection test for a paired native client.
pub async fn visible_hosts(
    remote: &mut (impl AsyncRead + AsyncWrite + Unpin),
    name: &str,
) -> Result<Vec<zterminal_protocol::VisibleHost>, &'static str> {
    let call = Call::new(name, &Request::List {}).ok_or("invalid_pair")?;
    let query = async {
        send(remote, &call).await?;
        remote.flush().await?;
        Hop::Bridge(name).read(remote).await
    };
    match timeout(IDLE, query)
        .await
        .map_err(|_| "executor_timeout")?
        .map_err(|_| "executor_rejected")?
    {
        Reply::Hosts { hosts } => Ok(hosts),
        Reply::Error { code } if code == "credential_locked" => Err("credential_locked"),
        Reply::Error { code } if code == "executor_service_unavailable" => {
            Err("executor_service_unavailable")
        }
        _ => Err("executor_rejected"),
    }
}

pub async fn forward(
    caller: &mut Stream,
    remote: &mut (impl AsyncRead + AsyncWrite + Unpin),
    call: &Call,
) -> io::Result<()> {
    send(remote, call).await?;
    remote.flush().await?;
    exchange(
        Hop::Bridge(&call.executor),
        caller,
        remote,
        call.operation.upload_size(),
        matches!(call.operation, Operation::Fetch { .. }),
    )
    .await
}

#[cfg(any(target_os = "linux", windows))]
pub async fn receive_job(
    caller: &mut (impl AsyncRead + AsyncWrite + Unpin),
    name: &str,
    #[cfg(unix)] service: u32,
    #[cfg(windows)] service: String,
) -> io::Result<()> {
    let call = read_call(caller, name).await?;
    let upload = call.operation.upload_size();
    let fetch = matches!(call.operation, Operation::Fetch { .. });
    let request = call.operation.request();
    let hop = Hop::Receiver(name);
    let Ok(mut service) = crate::tasks::executor_stream(service, &request).await else {
        return hop
            .write(
                caller,
                Reply::Error {
                    code: "executor_service_unavailable".into(),
                },
            )
            .await;
    };
    exchange(hop, caller, &mut service, upload, fetch).await
}
