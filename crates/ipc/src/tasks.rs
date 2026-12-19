//! Linux task RPC. Stream bodies only after the authenticated service accepts
//! the header. Paths stay in the calling account, never in the service.
mod download;
use crate::owner::{receive, send, separate_uid, trusted};
use std::{
    env,
    fs::{File, OpenOptions},
    io,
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
use zterminal_protocol::tasks::{CHUNK, MAX_UPLOAD, Reply, Request, Submission};

const DEADLINE: Duration = Duration::from_secs(20);
const STREAM_LIMIT: Duration = Duration::from_secs(600);

fn name(uid: u32, desktop: bool) -> String {
    if desktop {
        format!("\0zterminal-files-v1-{uid}")
    } else {
        format!("\0zterminal-tasks-v1-{uid}")
    }
}

/// The caller must use this same handle for all reads.
pub fn local_file(path: &Path) -> io::Result<(File, usize)> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX_UPLOAD as u64 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok((file, meta.len() as usize))
}

/// Compute an approval using the same file restrictions in the CLI and
/// native desktop picker. Neither the local path nor its contents enter IPC.
pub fn review_file(path: &Path) -> io::Result<(usize, String)> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let (mut input, bytes) = local_file(path)?;
    let mut hash = Sha256::new();
    let mut buffer = Zeroizing::new(vec![0; CHUNK]);
    let mut remaining = bytes;
    while remaining != 0 {
        let count = remaining.min(buffer.len());
        input.read_exact(&mut buffer[..count])?;
        hash.update(&buffer[..count]);
        remaining -= count;
    }
    if input.read(&mut buffer[..1])? != 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let digest = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    Ok((bytes, digest))
}

#[derive(Clone)]
pub struct Client {
    desktop: bool,
    uid: u32,
    directory: Option<PathBuf>,
    downloads: Option<PathBuf>,
}

impl crate::owner::OwnerClient {
    /// The native picker selects a local directory. The service gets only the
    /// reviewed rule and the file stream, never this path.
    pub fn files(&self, directory: &Path) -> Client {
        Client {
            directory: Some(directory.into()),
            downloads: Some(directory.into()),
            ..self.file_tasks()
        }
    }

    pub fn file_tasks(&self) -> Client {
        Client {
            desktop: true,
            uid: self.0,
            directory: None,
            downloads: None,
        }
    }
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
        let downloads = env::var_os("ZTERMINAL_DOWNLOAD_DIR").map(PathBuf::from);
        if downloads.as_ref().is_some_and(|p| !p.is_absolute()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(Some(Self {
            desktop: false,
            downloads,
            uid: separate_uid(uid)?,
            directory,
        }))
    }

    pub fn uploads_enabled(&self) -> bool {
        self.directory.is_some()
    }

    pub async fn upload(&self, job: Submission, file: &str) -> Result<Reply, String> {
        self.transfer(file, |bytes| Request::Stream { job, bytes })
            .await
    }
    pub async fn resume(&self, task_id: String, file: &str) -> Result<Reply, String> {
        self.transfer(file, |bytes| Request::Resume { task_id, bytes })
            .await
    }

    async fn transfer(
        &self,
        file: &str,
        request: impl FnOnce(usize) -> Request,
    ) -> Result<Reply, String> {
        let directory = self.directory.as_ref().ok_or("upload_directory_required")?;
        if matches!(file, "" | "." | "..")
            || file.contains('/')
            || file.chars().any(char::is_control)
        {
            return Err("invalid_local_file".into());
        }
        let (file, bytes) = local_file(&directory.join(file)).map_err(|_| "invalid_local_file")?;
        self.rpc(request(bytes), Some((file, bytes))).await
    }

    pub async fn call(&self, request: Request) -> Result<Reply, String> {
        if matches!(
            request,
            Request::Upload { .. }
                | Request::Stream { .. }
                | Request::Resume { .. }
                | Request::Fetch { .. }
        ) {
            return Err("invalid_request".into());
        }
        self.rpc(request, None).await
    }

    async fn start(&self, request: &Request) -> Result<UnixStream, String> {
        timeout(DEADLINE, async {
            let mut stream = UnixStream::connect(name(self.uid, self.desktop)).await?;
            if !trusted(&stream, self.uid) {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            send(&mut stream, request).await?;
            Ok::<_, io::Error>(stream)
        })
        .await
        .map_err(|_| "service_timeout")?
        .map_err(|_| "service_unavailable".into())
    }

    async fn rpc(&self, request: Request, body: Option<(File, usize)>) -> Result<Reply, String> {
        let mut stream = self.start(&request).await?;
        if let Some((file, bytes)) = body {
            match read_reply(&mut stream).await? {
                Reply::Ready {} => {}
                _ => return Err("incompatible_protocol".into()),
            }
            timeout(STREAM_LIMIT, async {
                let mut file = tokio::fs::File::from_std(file);
                let mut remaining = bytes;
                let mut buf = Zeroizing::new(vec![0; CHUNK]);
                while remaining > 0 {
                    let n = remaining.min(CHUNK);
                    file.read_exact(&mut buf[..n])
                        .await
                        .map_err(|_| "invalid_local_file")?;
                    timeout(DEADLINE, stream.write_all(&buf[..n]))
                        .await
                        .map_err(|_| "service_timeout")?
                        .map_err(|_| "transfer_interrupted")?;
                    remaining -= n;
                }
                Ok::<_, String>(())
            })
            .await
            .map_err(|_| "service_timeout")??;
        }
        read_reply(&mut stream).await
    }
}

async fn read_reply(stream: &mut UnixStream) -> Result<Reply, String> {
    match timeout(DEADLINE, receive::<Reply>(stream))
        .await
        .map_err(|_| "service_timeout")?
        .map_err(|_| "service_unavailable")?
    {
        Reply::Error { code } => Err(code),
        r => Ok(r),
    }
}

pub struct Incoming(UnixStream);
impl Incoming {
    pub async fn file(&mut self, bytes: usize, sha256: String) -> io::Result<()> {
        timeout(DEADLINE, send(&mut self.0, &Reply::File { bytes, sha256 })).await?
    }
    pub async fn write_chunk(&mut self, data: &[u8]) -> io::Result<()> {
        timeout(DEADLINE, self.0.write_all(data)).await?
    }
    pub async fn ready(&mut self) -> io::Result<()> {
        send(&mut self.0, &Reply::Ready {}).await
    }
    pub async fn read_chunk(&mut self, buf: &mut [u8]) -> io::Result<()> {
        timeout(DEADLINE, self.0.read_exact(buf)).await??;
        Ok(())
    }
    pub async fn reply(mut self, reply: &Reply) -> io::Result<()> {
        timeout(DEADLINE, send(&mut self.0, reply)).await?
    }
}

pub async fn serve<F>(
    owner_uid: u32,
    handle: impl Fn(u32, Request, Incoming) -> F + Clone + Send + Sync + 'static,
) -> io::Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    separate_uid(owner_uid)?;
    tokio::select! {
        result=serve_on(owner_uid,false,handle.clone())=>result,
        result=serve_on(owner_uid,true,handle)=>result,
    }
}

fn desktop_request(request: &Request) -> bool {
    match request {
        Request::Stream { job, .. } | Request::Download { job } => job.request_id == job.scope,
        Request::Get { .. }
        | Request::Fetch { .. }
        | Request::Resume { .. }
        | Request::Cancel { .. } => true,
        _ => false,
    }
}

async fn serve_on<F>(
    owner_uid: u32,
    desktop: bool,
    handle: impl Fn(u32, Request, Incoming) -> F + Clone + Send + Sync + 'static,
) -> io::Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    let listener = UnixListener::bind(name(rustix::process::geteuid().as_raw(), desktop))?;
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = clients.join_next(), if !clients.is_empty()=>{}
            incoming=listener.accept(), if clients.len()<16=>{
                let (mut stream,_)=incoming?;
                let Ok(credentials)=stream.peer_cred() else{continue};
                let uid=credentials.uid();
                if (uid==owner_uid)!=desktop || separate_uid(uid).is_err(){continue;}
                let handler=handle.clone();
                clients.spawn(async move{
                    let Ok(Ok(request))=timeout(DEADLINE,receive::<Request>(&mut stream)).await else{return};
                    if request.body_len().is_none() || (desktop && !desktop_request(&request)){return;}
                    let _=timeout(STREAM_LIMIT,handler(uid,request,Incoming(stream))).await;
                });
            }
        }
    }
}
