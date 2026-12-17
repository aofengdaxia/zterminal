//! Linux task RPC. The kernel binds each connection to its UID. A caller
//! cannot pass a path to a privileged process or select a different principal.
use crate::owner::{receive, send, separate_uid, trusted};
use std::{
    env,
    fs::OpenOptions,
    io::{self, Read},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    task::JoinSet,
    time::timeout,
};
use zeroize::Zeroizing;
use zterminal_protocol::tasks::{MAX_UPLOAD, Reply, Request, Submission};

const DEADLINE: Duration = Duration::from_secs(20);
type Body = Zeroizing<Vec<u8>>;

fn name(uid: u32) -> String {
    format!("\0zterminal-tasks-v1-{uid}")
}

/// Read as the current user, never as the service. Do not follow a final
/// symlink, wait for a FIFO, or read beyond the negotiated transport bound.
pub fn local_file(path: &Path) -> io::Result<Body> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX_UPLOAD as u64 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut data = Body::new(Vec::with_capacity(MAX_UPLOAD + 1));
    file.take(MAX_UPLOAD as u64 + 1).read_to_end(&mut data)?;
    if data.len() as u64 != meta.len() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(data)
}

#[derive(Clone)]
pub struct Client {
    uid: u32,
    directory: Option<PathBuf>,
}

impl Client {
    pub fn configured() -> io::Result<Option<Self>> {
        let Some(setting) = env::var_os("ZTERMINAL_TASK_UID") else {
            return Ok(None);
        };
        if env::var_os("ZTERMINAL_CHANNEL").is_some() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let uid = setting
            .to_str()
            .and_then(|s| s.parse().ok())
            .ok_or(io::ErrorKind::InvalidInput)?;
        let directory = env::var_os("ZTERMINAL_UPLOAD_DIR").map(PathBuf::from);
        if directory.as_ref().is_some_and(|path| !path.is_absolute()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(Some(Self {
            uid: separate_uid(uid)?,
            directory,
        }))
    }

    pub fn uploads_enabled(&self) -> bool {
        self.directory.is_some()
    }

    pub async fn upload(&self, job: Submission, file: &str) -> Result<Reply, String> {
        let directory = self.directory.as_ref().ok_or("upload_directory_required")?;
        if matches!(file, "" | "." | "..")
            || file.contains('/')
            || file.chars().any(char::is_control)
        {
            return Err("invalid_local_file".into());
        }
        let bytes = local_file(&directory.join(file)).map_err(|_| "invalid_local_file")?;
        self.rpc(
            Request::Upload {
                job,
                bytes: bytes.len(),
            },
            &bytes,
        )
        .await
    }

    pub async fn call(&self, request: Request) -> Result<Reply, String> {
        if matches!(request, Request::Upload { .. }) {
            return Err("invalid_request".into());
        }
        self.rpc(request, &[]).await
    }

    async fn rpc(&self, request: Request, bytes: &[u8]) -> Result<Reply, String> {
        let result = timeout(DEADLINE, async {
            let mut stream = UnixStream::connect(name(self.uid)).await?;
            if !trusted(&stream, self.uid) {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            send(&mut stream, &request).await?;
            stream.write_all(bytes).await?;
            receive::<Reply>(&mut stream).await
        })
        .await
        .map_err(|_| "service_timeout")?
        .map_err(|_| "service_unavailable")?;
        match result {
            Reply::Error { code } => Err(code),
            r => Ok(r),
        }
    }
}

pub async fn serve<F>(
    owner_uid: u32,
    handle: impl Fn(u32, Request, Body) -> F + Clone + Send + Sync + 'static,
) -> io::Result<()>
where
    F: Future<Output = Reply> + Send + 'static,
{
    separate_uid(owner_uid)?;
    let listener = UnixListener::bind(name(rustix::process::geteuid().as_raw()))?;
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = clients.join_next(), if !clients.is_empty()=>{}
            incoming = listener.accept(), if clients.len()<16 =>{
                let (mut stream,_)=incoming?;
                let Ok(credentials)=stream.peer_cred() else{continue};
                let uid=credentials.uid();
                if uid==owner_uid || separate_uid(uid).is_err(){continue}
                let handler=handle.clone();
                clients.spawn(async move{
                    let _=timeout(DEADLINE,async{
                        let request:Request=receive(&mut stream).await?;
                        let length=request.body_len().ok_or_else(crate::invalid_frame)?;
                        let mut bytes=Body::new(vec![0;length]);
                        stream.read_exact(&mut bytes).await?;
                        let reply=handler(uid,request,bytes).await;
                        send(&mut stream,&reply).await
                    }).await;
                });
            }
        }
    }
}
