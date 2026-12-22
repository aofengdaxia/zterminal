//! Local or paired executor task RPC. Stream bodies only after the authenticated service accepts
//! the header. Paths stay in the calling account, never in the service.
mod download;
pub mod runbook;
use crate::executor::Route;
#[cfg(unix)]
use crate::framing::separate_uid;
use crate::framing::{Stream, receive};
#[cfg(any(target_os = "linux", windows))]
use crate::{
    framing::send,
    service::{Channel, Endpoint},
};
use std::{
    env,
    fs::File,
    io,
    path::{Path, PathBuf},
    time::Duration,
};
#[cfg(unix)]
use std::{fs::OpenOptions, os::unix::fs::OpenOptionsExt};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};
use zeroize::Zeroizing;
#[cfg(windows)]
use zterminal_platform::{security, windows as disk, windows_component};
use zterminal_protocol::tasks::{CHUNK, MAX_UPLOAD, Reply, Request, Submission};

const DEADLINE: Duration = Duration::from_secs(20);
const STREAM_LIMIT: Duration = Duration::from_secs(600);

/// Private, per-account exchange folders for the managed and desktop adapters.
/// No user-supplied directory is accepted on either MCP channel.
pub fn exchange_directory(home: &Path, upload: bool) -> io::Result<PathBuf> {
    if !home.is_absolute() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(windows)]
    let folder = |name: &str| -> io::Result<PathBuf> {
        let dir = disk::checked(home)?.join(name);
        security::create_private(&dir, false)?;
        Ok(dir)
    };
    #[cfg(unix)]
    let folder = |name: &str| -> io::Result<PathBuf> {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        let uid = rustix::process::geteuid().as_raw();
        let meta = home.symlink_metadata()?;
        if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o022 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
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

    folder(if upload { "zt-out" } else { "zt-in" })
}

/// The caller must use this same handle for all reads.
pub fn local_file(path: &Path) -> io::Result<(File, usize)> {
    #[cfg(windows)]
    let file = disk::open(path, false, false)?;
    #[cfg(unix)]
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
    #[cfg(any(target_os = "linux", windows))]
    desktop: bool,
    route: Option<Route>,
    #[cfg(any(target_os = "linux", windows))]
    local: Option<Endpoint>,
    #[cfg(unix)]
    private_upload: bool,
    directory: Option<PathBuf>,
    downloads: Option<PathBuf>,
}

#[cfg(any(target_os = "linux", windows))]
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
            #[cfg(unix)]
            local: Some(self.0),
            #[cfg(windows)]
            local: Some(self.0.clone()),
            #[cfg(unix)]
            private_upload: false,
            directory: None,
            downloads: None,
        }
    }
}
impl Client {
    pub fn configured() -> io::Result<Option<Self>> {
        let route = Route::configured()?;
        let uid = env::var_os("ZTERMINAL_TASK_UID");
        let sid = env::var_os("ZTERMINAL_TASK_SID");
        if (route.is_some() && (uid.is_some() || sid.is_some()))
            || (uid.is_some() && !cfg!(target_os = "linux"))
            || (sid.is_some() && !cfg!(windows))
            || env::var_os("ZTERMINAL_CHANNEL").is_some()
                && (uid.is_some() || sid.is_some() || route.is_some())
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        if uid.is_none() && sid.is_none() && route.is_none() {
            return Ok(None);
        }
        #[cfg(unix)]
        if let Some(r) = &route {
            separate_uid(r.uid)?;
        }
        #[cfg(target_os = "linux")]
        let local = uid
            .map(|s| {
                Endpoint::new(
                    s.to_str()
                        .and_then(|v| v.parse().ok())
                        .ok_or(io::ErrorKind::InvalidInput)?,
                )
            })
            .transpose()?;
        #[cfg(windows)]
        let local = sid
            .map(|s| {
                Endpoint::new(
                    s.into_string().map_err(|_| io::ErrorKind::InvalidInput)?,
                    security::current_sid()?,
                    true,
                )
            })
            .transpose()?;
        let directory = env::var_os("ZTERMINAL_UPLOAD_DIR").map(PathBuf::from);
        if directory.as_ref().is_some_and(|path| !path.is_absolute()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let downloads = env::var_os("ZTERMINAL_DOWNLOAD_DIR").map(PathBuf::from);
        if downloads.as_ref().is_some_and(|p| !p.is_absolute()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(Some(Self {
            #[cfg(any(target_os = "linux", windows))]
            desktop: false,
            #[cfg(unix)]
            private_upload: route.is_some(),
            route,
            downloads,
            #[cfg(any(target_os = "linux", windows))]
            local,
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
        env::var_os("ZTERMINAL_TASK_UID").is_some()
            || env::var_os("ZTERMINAL_TASK_SID").is_some()
            || Route::selected()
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
        #[cfg(any(target_os = "linux", windows))]
        if self.desktop {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        if self.directory.is_some()
            || self.downloads.is_some()
            || !home.is_absolute()
            || !matches!(mode, "upload" | "download" | "both")
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        if mode != "download" {
            self.directory = Some(exchange_directory(home, true)?);
            #[cfg(unix)]
            {
                self.private_upload = true;
            }
        }
        if mode != "upload" {
            self.downloads = Some(exchange_directory(home, false)?);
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
        let (file, bytes) = self.upload_source(file)?;
        self.rpc(request(bytes), Some((file, bytes))).await
    }

    fn upload_source(&self, file: &str) -> Result<(File, usize), String> {
        let directory = self.directory.as_ref().ok_or("upload_directory_required")?;
        if matches!(file, "" | "." | "..")
            || file.contains('/')
            || file.chars().any(char::is_control)
        {
            return Err("invalid_local_file".into());
        }
        #[cfg(windows)]
        let (file, bytes) = {
            if !windows_component(file) {
                return Err("invalid_local_file".into());
            }
            // A file selected and reviewed by the owner may live outside
            // the assistant inbox. Only the distinct desktop endpoint can
            // construct this client. Still enforce regular local files.
            if self.desktop {
                return local_file(&directory.join(file)).map_err(|_| "invalid_local_file".into());
            }
            let _parent = security::private_dir(directory)
                .map_err(|_| "private_upload_directory_required")?;
            let f = disk::open(&directory.join(file), false, false)
                .map_err(|_| "invalid_local_file")?;
            security::verify_private(&f).map_err(|_| "invalid_local_file")?;
            checked_file(f).map_err(|_| "invalid_local_file")?
        };
        #[cfg(unix)]
        let (file, bytes) = if self.private_upload {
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
        Ok((file, bytes))
    }

    pub async fn call(&self, request: Request) -> Result<Reply, String> {
        if matches!(
            request,
            Request::Upload { .. }
                | Request::RunStep {
                    step: zterminal_protocol::runbook::RunStep { bytes: Some(_), .. }
                }
                | Request::Stream { .. }
                | Request::Deliver { .. }
                | Request::Resume { .. }
                | Request::Fetch { .. }
        ) {
            return Err("invalid_request".into());
        }
        self.rpc(request, None).await
    }

    async fn start(&self, request: &Request) -> Result<Stream, String> {
        timeout(DEADLINE, async {
            if let Some(route) = &self.route {
                return route.start(request).await;
            }
            #[cfg(target_os = "macos")]
            return Err(io::ErrorKind::PermissionDenied.into());
            #[cfg(any(target_os = "linux", windows))]
            {
                let channel = if self.desktop {
                    Channel::Files
                } else {
                    Channel::Tasks
                };
                let mut stream = self
                    .local
                    .as_ref()
                    .ok_or(io::ErrorKind::PermissionDenied)?
                    .connect(channel)
                    .await?;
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

#[cfg(any(target_os = "linux", windows))]
pub(crate) async fn executor_stream(
    #[cfg(unix)] uid: u32,
    #[cfg(windows)] sid: String,
    request: &Request,
) -> Result<Stream, String> {
    #[cfg(unix)]
    let endpoint = Endpoint::new(uid);
    #[cfg(windows)]
    let endpoint = security::current_sid().and_then(|caller| Endpoint::new(sid, caller, true));
    Client {
        desktop: false,
        route: None,
        #[cfg(unix)]
        private_upload: false,
        local: Some(endpoint.map_err(|_| "access_denied")?),
        directory: None,
        downloads: None,
    }
    .start(request)
    .await
}

async fn read_reply(stream: &mut Stream) -> Result<Reply, String> {
    match timeout(DEADLINE, receive::<Reply>(stream))
        .await
        .map_err(|_| "service_timeout")?
        .map_err(|_| "service_unavailable")?
    {
        Reply::Error { code } => Err(code),
        r => Ok(r),
    }
}

#[cfg(any(target_os = "linux", windows))]
mod server;
#[cfg(any(target_os = "linux", windows))]
pub use server::{Incoming, serve};
