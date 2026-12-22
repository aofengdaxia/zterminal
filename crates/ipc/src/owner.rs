//! Owner-only RPC. Authenticate the kernel peer before any payload.
pub(crate) use crate::framing::{receive, send};
use crate::service::{Channel, Endpoint, Service};
use std::{io, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};
use zeroize::Zeroizing;
use zterminal_protocol::owner::{OwnerReply, OwnerRequest};

/// Only native owner interfaces can select a key. Refuse devices, links,
/// keys owned by another account and keys accessible to other users.
pub fn read_owner_key(path: &std::path::Path) -> io::Result<Zeroizing<Vec<u8>>> {
    use std::io::Read;
    use zterminal_protocol::owner::MAX_SECRET;
    let invalid = || io::Error::from(io::ErrorKind::PermissionDenied);
    if !path.is_absolute() {
        return Err(invalid());
    }
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let m = file.metadata()?;
        if !m.is_file()
            || m.nlink() != 1
            || m.uid() != rustix::process::geteuid().as_raw()
            || m.mode() & 0o077 != 0
        {
            return Err(invalid());
        }
        file
    };
    #[cfg(windows)]
    let file = {
        let file = zterminal_platform::windows::open(path, false, false)?;
        zterminal_platform::security::verify_private(&file)?;
        file
    };
    if file.metadata()?.len() > MAX_SECRET as u64 {
        return Err(invalid());
    }
    let mut bytes = Zeroizing::new(Vec::with_capacity(MAX_SECRET + 1));
    file.take(MAX_SECRET as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_SECRET || !bytes.starts_with(b"-----BEGIN OPENSSH PRIVATE KEY-----") {
        return Err(invalid());
    }
    Ok(bytes)
}

const DEADLINE: Duration = Duration::from_secs(18);

#[derive(Clone)]
#[cfg_attr(unix, derive(Copy))]
pub struct OwnerClient(pub(crate) Endpoint);
impl OwnerClient {
    /// Service identity is a trusted installation setting, never supplied by the WebView.
    pub fn configured() -> io::Result<Self> {
        Endpoint::owner().map(Self)
    }

    /// Native owner applications may pin the service in a private local
    /// profile. The account comes from a trusted OS prompt, never WebView IPC.
    #[cfg(unix)]
    pub fn pinned(service: u32) -> io::Result<Self> {
        Endpoint::new(service).map(Self)
    }

    #[cfg(windows)]
    pub fn pinned(service: String, assistant: String) -> io::Result<Self> {
        Endpoint::new(service, assistant, false).map(Self)
    }

    #[cfg(windows)]
    pub fn assistant_sid(&self) -> &str {
        &self.0.assistant
    }

    pub fn is_assistant_uid(&self, uid: u32) -> bool {
        self.0.is_assistant(uid)
    }

    pub async fn call(&self, request: OwnerRequest, secret: &[u8]) -> io::Result<OwnerReply> {
        if request.secret_length() != Some(secret.len()) {
            return Err(crate::invalid_frame());
        }
        timeout(DEADLINE, async {
            let mut stream = self.0.connect(Channel::Admin).await?;
            send(&mut stream, &request).await?;
            stream.write_all(secret).await?;
            receive(&mut stream).await
        })
        .await?
    }
}

pub async fn serve(
    service: &Service,
    mut handle: impl AsyncFnMut(OwnerRequest, Zeroizing<Vec<u8>>) -> OwnerReply,
) -> io::Result<()> {
    let listener = service.bind(Channel::Admin)?;
    loop {
        let Some((mut stream, _)) = listener.accept().await? else {
            continue;
        };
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

impl OwnerClient {
    /// Build the review text only from a fresh owner-channel snapshot.
    /// The server compares the plan digest again while saving the decision.
    pub fn review_details(
        &self,
        host: &zterminal_protocol::owner::SavedHost,
        grants: &[zterminal_protocol::tasks::Grant],
        row: &zterminal_protocol::runbook::Review,
    ) -> Result<String, &'static str> {
        use zterminal_protocol::tasks::Rule;
        if row.book.host_id != host.id || !self.is_assistant_uid(row.uid) || !row.book.valid() {
            return Err("authorization_changed");
        }
        let profile = &host.profile;
        #[cfg(unix)]
        let caller = format!("UID {}", row.uid);
        #[cfg(windows)]
        let caller = format!("SID {}", self.assistant_sid());
        let until = row.expires_at.saturating_sub(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|_| "confirmation_expired")?
                .as_secs(),
        );
        if until == 0 {
            return Err("confirmation_expired");
        }
        let mut details = format!(
            "受管主机  {:?} · {:?}\n{:?}@{:?} · 端口 {}\n{}\n助手  {caller}\n手册  {:?} · 版本 {} · 仅限本次执行\n计划 ID  {}\n{} 秒内有效。按顺序执行，失败停止。批准本身不会执行。\n",
            profile.alias,
            profile.environment,
            profile.login,
            profile.address,
            profile.port,
            host.fingerprint,
            row.book.run_id,
            row.book.version,
            row.plan_id,
            until
        );
        if row.book.preflight {
            details.push_str("\n前置检查已启用。首步退出码 0 时继续，42 时跳过后续步骤，其他非零码停止并报错。\n");
        }
        for (i, op) in row.book.steps.iter().enumerate() {
            let g = grants
                .iter()
                .find(|g| {
                    g.uid == row.uid
                        && g.host_id == host.id
                        && g.scope == op.scope
                        && g.rule.action() == op.action
                })
                .ok_or("authorization_changed")?;
            let step = match &g.rule {
                Rule::Check { program, args, cwd } => format!(
                    "执行 {program:?}\n参数 {args:?} · 目录 {:?}",
                    cwd.as_deref().unwrap_or("默认登录目录")
                ),
                Rule::Upload {
                    destination,
                    bytes,
                    sha256,
                } => format!("上传到 {destination:?} · 不覆盖\n{bytes} 字节 · SHA-256 {sha256}"),
                Rule::Download {
                    source,
                    bytes,
                    sha256,
                } => format!("下载自 {source:?}\n{bytes} 字节 · SHA-256 {sha256}"),
                Rule::ReadLogs { source, max_lines } => {
                    format!("读取 {source:?} 末尾最多 {max_lines} 行")
                }
            };
            details.push_str(&format!(
                "\n{}. {:?} · 超时 {} 秒\n{step}\n",
                i + 1,
                g.scope,
                g.timeout_seconds
            ));
        }
        Ok(details)
    }
}
