//! Local Linux or paired executor task RPC. Stream bodies only after the authenticated service accepts
//! the header. Paths stay in the calling account, never in the service.
mod download;
use crate::executor::Route;
use crate::framing::{receive, separate_uid};
#[cfg(target_os = "linux")]
use crate::framing::{send, trusted};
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
    net::UnixStream,
    time::timeout,
};
use zeroize::Zeroizing;
use zterminal_protocol::tasks::{CHUNK, MAX_UPLOAD, Reply, Request, Submission};

const DEADLINE: Duration = Duration::from_secs(20);
const STREAM_LIMIT: Duration = Duration::from_secs(600);

#[cfg(target_os = "linux")]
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
    checked_file(file)
}

fn checked_file(file: File) -> io::Result<(File, usize)> {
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
    #[cfg(target_os = "linux")]
    desktop: bool,
    route: Option<Route>,
    #[cfg(target_os = "linux")]
    uid: u32,
    directory: Option<PathBuf>,
    downloads: Option<PathBuf>,
}

#[cfg(target_os = "linux")]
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
            route: None,
            uid: self.0,
            directory: None,
            downloads: None,
        }
    }
}
impl Client {
    pub fn configured() -> io::Result<Option<Self>> {
        let route = Route::configured()?;
        let local = env::var_os("ZTERMINAL_TASK_UID");
        let uid = match (&route, local) {
            (Some(r), None) => r.uid,
            (None, None) => return Ok(None),
            (None, Some(setting)) if cfg!(target_os = "linux") => setting
                .to_str()
                .and_then(|s| s.parse().ok())
                .ok_or(io::ErrorKind::InvalidInput)?,
            _ => return Err(io::ErrorKind::InvalidInput.into()),
        };
        if env::var_os("ZTERMINAL_CHANNEL").is_some() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let directory = env::var_os("ZTERMINAL_UPLOAD_DIR").map(PathBuf::from);
        if directory.as_ref().is_some_and(|path| !path.is_absolute()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let downloads = env::var_os("ZTERMINAL_DOWNLOAD_DIR").map(PathBuf::from);
        if downloads.as_ref().is_some_and(|p| !p.is_absolute()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        separate_uid(uid)?;
        Ok(Some(Self {
            #[cfg(target_os = "linux")]
            desktop: false,
            route,
            downloads,
            #[cfg(target_os = "linux")]
            uid,
            directory,
        }))
    }

    pub fn executor(&self) -> Option<&str> {
        self.route.as_ref().map(|r| r.name.as_str())
    }

    pub fn identify(&self, mut result: serde_json::Value) -> serde_json::Value {
        if let Some(name) = self.executor() {
            result["executor"] = name.into();
        }
        result
    }

    pub fn selected() -> bool {
        env::var_os("ZTERMINAL_TASK_UID").is_some() || Route::selected()
    }

    pub async fn deliver(
        &self,
        job: Submission,
        check_scope: String,
        file: &str,
    ) -> Result<Reply, String> {
        self.transfer(file, |bytes| Request::Deliver {
            job,
            check_scope,
            bytes,
        })
        .await
    }

    /// Opt-in MCP defaults are resolved by the assistant, never by the
    /// pairing desktop. The operator cannot configure arbitrary client paths.
    pub fn use_inbox(&mut self, home: &Path, mode: &str) -> io::Result<()> {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        if self.route.is_none()
            || self.directory.is_some()
            || self.downloads.is_some()
            || !home.is_absolute()
            || !matches!(mode, "upload" | "download" | "both")
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let uid = rustix::process::geteuid().as_raw();
        let meta = home.symlink_metadata()?;
        if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o022 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let folder = |name: &str| -> io::Result<PathBuf> {
            let dir = home.join(name);
            match std::fs::DirBuilder::new().mode(0o700).create(&dir) {
                Ok(()) => (),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                Err(e) => return Err(e),
            }
            let meta = dir.symlink_metadata()?;
            if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o077 != 0 {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            Ok(dir)
        };
        if mode != "download" {
            self.directory = Some(folder("zt-out")?);
        }
        if mode != "upload" {
            self.downloads = Some(folder("zt-in")?);
        }
        Ok(())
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
        let (file, bytes) = if self.route.is_some() {
            use rustix::fs::{Mode, OFlags, openat};
            use std::os::unix::fs::MetadataExt;
            // Check the directory and open the basename relative to the same
            // descriptor, including if a parent is renamed concurrently.
            let parent = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(directory)
                .map_err(|_| "private_upload_directory_required")?;
            let meta = parent
                .metadata()
                .map_err(|_| "private_upload_directory_required")?;
            if meta.mode() & 0o077 != 0 || meta.uid() != rustix::process::geteuid().as_raw() {
                return Err("private_upload_directory_required".into());
            }
            let fd = openat(
                &parent,
                file,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                Mode::empty(),
            )
            .map_err(|_| "invalid_local_file")?;
            checked_file(fd.into())
        } else {
            local_file(&directory.join(file))
        }
        .map_err(|_| "invalid_local_file")?;
        self.rpc(request(bytes), Some((file, bytes))).await
    }

    pub async fn call(&self, request: Request) -> Result<Reply, String> {
        if matches!(
            request,
            Request::Upload { .. }
                | Request::Stream { .. }
                | Request::Deliver { .. }
                | Request::Resume { .. }
                | Request::Fetch { .. }
        ) {
            return Err("invalid_request".into());
        }
        self.rpc(request, None).await
    }

    async fn start(&self, request: &Request) -> Result<UnixStream, String> {
        timeout(DEADLINE, async {
            if let Some(route) = &self.route {
                return route.start(request).await;
            }
            #[cfg(not(target_os = "linux"))]
            return Err(io::ErrorKind::PermissionDenied.into());
            #[cfg(target_os = "linux")]
            {
                let mut stream = UnixStream::connect(name(self.uid, self.desktop)).await?;
                if !trusted(&stream, self.uid) {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                send(&mut stream, request).await?;
                Ok::<_, io::Error>(stream)
            }
        })
        .await
        .map_err(|_| "service_timeout")?
        .map_err(|_| {
            if self.route.is_some() {
                "bridge_unavailable"
            } else {
                "service_unavailable"
            }
            .into()
        })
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

#[cfg(target_os = "linux")]
pub(crate) async fn executor_stream(uid: u32, request: &Request) -> Result<UnixStream, String> {
    Client {
        desktop: false,
        route: None,
        uid: separate_uid(uid).map_err(|_| "access_denied")?,
        directory: None,
        downloads: None,
    }
    .start(request)
    .await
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

#[cfg(target_os = "linux")]
mod server;
#[cfg(target_os = "linux")]
pub use server::{Incoming, serve};
