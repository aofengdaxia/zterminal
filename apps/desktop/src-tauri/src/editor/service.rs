//! Three operations on a known service: locate, check and reload + observe.
//! Commands come only from this module. No shell text, path or process ID
//! from a user, file, model or prompt is interpolated into a command.
use super::{Document, Result, Source, check_path, random};
#[cfg(target_os = "macos")]
use crate::terminal::quick::bridge;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::WebviewWindow;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zterminal_protocol::terminal::Target;
#[cfg(any(target_os = "macos", test))]
use zterminal_ssh::Connection;

const SCRIPT: &str = include_str!("service.sh");
const FAILED: &str = "service_inspection";
const STALE: &str = "service_changed";
const UNKNOWN: &str = "service_unconfirmed";
const SIZE: usize = 64 * 1024;
const TTL: Duration = Duration::from_secs(120);

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Nginx,
    Fpm,
}
impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Nginx => "nginx",
            Self::Fpm => "fpm",
        }
    }
    fn test(self) -> &'static str {
        match self {
            Self::Nginx => "nginx -t · nginx -T",
            Self::Fpm => "php-fpm -t · php-fpm -i",
        }
    }
    fn command(self) -> &'static str {
        match self {
            Self::Nginx => "向已核对的 Nginx 主进程发送 HUP 信号",
            Self::Fpm => "systemctl reload（已识别的 PHP-FPM 服务）",
        }
    }
}
enum Runner {
    Local,
    #[cfg(any(target_os = "macos", test))]
    Remote(Box<Connection>),
}
impl Runner {
    async fn connect(_window: &WebviewWindow, target: Option<&Target>) -> Result<Self> {
        if let Some(_target) = target {
            #[cfg(target_os = "macos")]
            return Ok(Self::Remote(Box::new(
                bridge::service_connection(_window, _target).await?,
            )));
            #[cfg(not(target_os = "macos"))]
            return Err("owner_disabled");
        }
        Ok(Self::Local)
    }
    async fn run(&self, kind: Kind, approved: Option<&Report>) -> Result<Vec<u8>> {
        let mut args = vec![kind.name().to_owned()];
        if let Some(report) = approved {
            // Only typed, previously inspected values enter the fixed command.
            if !report.eligible()
                || report.digest.len() != 64
                || !report.digest.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(STALE);
            }
            args.extend([
                "reload".into(),
                report.master.to_string(),
                report.digest.clone(),
            ]);
        } else {
            args.push("inspect".into());
        }
        let failure = if approved.is_some() { UNKNOWN } else { FAILED };
        let operation = async {
            let mut buf = Vec::new();
            let status = match self {
                Self::Local => {
                    let mut child = tokio::process::Command::new("/bin/sh")
                        .args(["-s", "--"])
                        .args(&args)
                        .current_dir("/")
                        .env_clear()
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::null())
                        .kill_on_drop(true)
                        .spawn()
                        .map_err(|_| failure)?;
                    child
                        .stdin
                        .take()
                        .ok_or(failure)?
                        .write_all(SCRIPT.as_bytes())
                        .await
                        .map_err(|_| failure)?;
                    child
                        .stdout
                        .take()
                        .ok_or(failure)?
                        .take(SIZE as u64 + 1)
                        .read_to_end(&mut buf)
                        .await
                        .map_err(|_| failure)?;
                    if buf.len() > SIZE {
                        return Err(failure);
                    }
                    child
                        .wait()
                        .await
                        .map_err(|_| failure)?
                        .code()
                        .ok_or(failure)? as u32
                }
                #[cfg(any(target_os = "macos", test))]
                Self::Remote(connection) => {
                    use russh::ChannelMsg;
                    let mut channel = connection
                        .session
                        .channel_open_session()
                        .await
                        .map_err(|_| failure)?;
                    let command = format!("/bin/sh -s -- {}", args.join(" "));
                    channel.exec(true, command).await.map_err(|_| failure)?;
                    channel.data(SCRIPT.as_bytes()).await.map_err(|_| failure)?;
                    channel.eof().await.map_err(|_| failure)?;
                    let mut status = None;
                    while let Some(frame) = channel.wait().await {
                        match frame {
                            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                            ChannelMsg::Data { data } => {
                                if buf.len() + data.len() > SIZE {
                                    return Err(failure);
                                }
                                buf.extend_from_slice(&data);
                            }
                            ChannelMsg::Failure => return Err(failure),
                            ChannelMsg::Close => break,
                            _ => {}
                        }
                    }
                    status.ok_or(failure)?
                }
            };
            match status {
                0 => Ok(buf),
                40 => Err("service_missing"),
                41 => Err("service_invalid"),
                44 => Err(STALE),
                _ => Err(failure),
            }
        };
        tokio::time::timeout(Duration::from_secs(12), operation)
            .await
            .map_err(|_| failure)?
    }
    async fn inspect(&self, kind: Kind) -> Result<Report> {
        Report::parse(&self.run(kind, None).await?)
    }
    async fn observe(&self, kind: Kind, old: &Report) -> Result<()> {
        for ms in [350, 700, 1400] {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            let new = self.inspect(kind).await.map_err(|_| UNKNOWN)?;
            if !old.same(&new) {
                return Err(UNKNOWN);
            }
            if new.workers.iter().any(|pid| !old.workers.contains(pid)) {
                return Ok(());
            }
        }
        Err(UNKNOWN)
    }
}

#[derive(PartialEq)]
struct Report {
    digest: String,
    files: Vec<String>,
    master: u32,
    workers: Vec<u32>,
}
impl Report {
    fn parse(data: &[u8]) -> Result<Self> {
        let mut digest = None;
        let mut master = None;
        let mut files = vec![];
        let mut workers = vec![];
        for line in std::str::from_utf8(data).map_err(|_| FAILED)?.lines() {
            let (label, item) = line.split_once(' ').ok_or(FAILED)?;
            match label {
                "hash"
                    if digest.is_none()
                        && item.len() == 64
                        && item.bytes().all(|c| c.is_ascii_hexdigit()) =>
                {
                    digest = Some(item.to_owned())
                }
                "master" if master.is_none() => master = Some(item.parse().map_err(|_| FAILED)?),
                "worker" => workers.push(item.parse().map_err(|_| FAILED)?),
                "file" => {
                    if check_path(Path::new(item)).is_ok() && !files.iter().any(|v| v == item) {
                        files.push(item.to_owned());
                    }
                }
                _ => return Err(FAILED),
            }
        }
        if files.is_empty() {
            return Err("service_no_files");
        }
        let mut report = Self {
            digest: digest.ok_or(FAILED)?,
            files,
            master: master.ok_or(FAILED)?,
            workers,
        };
        report.workers.sort_unstable();
        Ok(report)
    }
    fn same(&self, next: &Self) -> bool {
        self.files == next.files && self.master == next.master && self.digest == next.digest
    }
    fn eligible(&self) -> bool {
        self.master > 1 && !self.workers.is_empty()
    }
}
pub(super) struct Review {
    id: String,
    when: Instant,
    kind: Kind,
    report: Report,
}
impl Review {
    fn check(&self, token: &str, fresh: &Report) -> Result<()> {
        if self.id != token
            || self.when.elapsed() > TTL
            || !self.report.eligible()
            || &self.report != fresh
        {
            return Err(STALE);
        }
        Ok(())
    }
}
fn token() -> Result<String> {
    Ok(format!("{:032x}", u128::from_le_bytes(random()?)))
}

#[cfg(any(test, target_os = "macos"))]
pub(super) fn same_host(left: Option<&Target>, right: Option<&Target>) -> bool {
    matches!((left, right), (None, None))
        || matches!((left,right),(Some(a),Some(b)) if a.host_id==b.host_id && a.revision==b.revision)
}
fn identity(target: Option<&Target>) -> Option<(String, String)> {
    target.map(|t| (t.host_id.clone(), t.revision.clone()))
}
fn label(_window: &WebviewWindow, target: Option<&Target>) -> Result<String> {
    if let Some(_t) = target {
        #[cfg(target_os = "macos")]
        return bridge::service_label(_window, _t);
        #[cfg(target_os = "linux")]
        return Err("owner_disabled");
    }
    Ok("本机".to_owned())
}
struct Choice {
    target: Option<(String, String)>,
    kind: Kind,
    path: String,
    created: Instant,
}
#[derive(Default)]
pub(super) struct Registry(Mutex<HashMap<String, Choice>>);
impl Registry {
    pub(super) fn clear(&self) {
        if let Ok(mut map) = self.0.lock() {
            map.clear();
        }
    }
    pub(super) async fn discover(
        &self,
        w: &WebviewWindow,
        target: Option<&Target>,
        kind: Kind,
    ) -> Result<Value> {
        let name = label(w, target)?;
        crate::executor::confirm(w,"定位服务配置？",format!("{name}\n{}\n将检查系统默认配置和进程，仅在可信主机上进行。不会重载服务或发送给模型。",kind.test()),"检查并定位").await?;
        let report = Runner::connect(w, target).await?.inspect(kind).await?;
        crate::packaged(w)?;
        label(w, target)?;
        let mut files = vec![];
        let mut map = self.0.lock().map_err(|_| FAILED)?;
        let destination = identity(target);
        map.retain(|_, choice| {
            choice.created.elapsed() < Duration::from_secs(600)
                && (choice.kind != kind || choice.target != destination)
        });
        if map.len() + report.files.len().min(64) > 384 {
            return Err("service_limit");
        }
        for path in report.files.iter().take(64) {
            let ticket = token()?;
            let name = check_path(Path::new(path))?;
            let display = if target.is_some() {
                path.as_str()
            } else {
                name
            };
            files.push(json!({"ticket":ticket,"name":name,"location":display}));
            map.insert(
                ticket,
                Choice {
                    target: destination.clone(),
                    kind,
                    path: path.clone(),
                    created: Instant::now(),
                },
            );
        }
        Ok(json!({"files":files,"running":report.eligible(),"truncated":report.files.len()>64}))
    }
    pub(super) fn take(&self, ticket: &str, target: Option<&Target>) -> Result<String> {
        let row = self
            .0
            .lock()
            .map_err(|_| FAILED)?
            .remove(ticket)
            .ok_or(STALE)?;
        if row.created.elapsed() >= Duration::from_secs(600) || identity(target) != row.target {
            return Err(STALE);
        }
        Ok(row.path)
    }
}

impl Source {
    pub(super) fn endpoint(&self) -> (Option<&Target>, &Path) {
        match self {
            Self::Local(path) => (None, path),
            #[cfg(target_os = "macos")]
            Self::Remote(target, path) => (Some(target), Path::new(path)),
        }
    }
    fn listed(&self, report: &Report) -> bool {
        let (target, path) = self.endpoint();
        report.files.iter().any(|s| {
            Path::new(s) == path
                || (target.is_none() && Path::new(s).canonicalize().is_ok_and(|p| p == path))
        })
    }
}
impl Document {
    async fn unchanged(&self, w: &WebviewWindow) -> Result<()> {
        if self.source.read(w).await? != self.current {
            return Err(super::CONFLICT);
        }
        Ok(())
    }
    pub(super) async fn check_service(&mut self, w: &WebviewWindow, kind: Kind) -> Result<Value> {
        self.review = None;
        let (target, _) = self.source.endpoint();
        let report = Runner::connect(w, target).await?.inspect(kind).await?;
        self.unchanged(w).await?;
        if !self.source.listed(&report) {
            return Err("service_unrelated");
        }
        let mut reply = json!({"ready":false,"count":report.files.len()});
        if report.eligible() {
            let id = token()?;
            reply["ticket"] = json!(id);
            reply["ready"] = json!(true);
            self.review = Some(Review {
                id,
                kind,
                when: Instant::now(),
                report,
            });
        }
        Ok(reply)
    }
    pub(super) async fn reload_service(
        &mut self,
        w: &WebviewWindow,
        ticket: &str,
        live: impl Fn() -> Result<()>,
    ) -> Result<Value> {
        let review = self.review.take().ok_or(STALE)?;
        let (target, path) = self.source.endpoint();
        let kind = review.kind;
        review.check(ticket, &review.report)?;
        let endpoint = label(w, target)?;
        crate::executor::confirm(w,"重载服务并检查工作进程？",format!("{endpoint}\n{}\n{}\n会重新检查配置和服务身份。重载影响此服务的所有配置，失败不会自动重试。",path.display(),kind.command()),"确认重载").await?;
        live()?;
        let runner = Runner::connect(w, target).await?;
        let fresh = runner.inspect(kind).await?;
        self.unchanged(w).await?;
        review.check(ticket, &fresh)?;
        self.source.authorized(w)?;
        live()?;
        runner.run(kind, Some(&fresh)).await?;
        runner.observe(kind, &fresh).await?;
        self.unchanged(w).await.map_err(|_| UNKNOWN)?;
        Ok(json!({"verified":true}))
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) async fn openssh_trial(connection: Connection) {
    // Real HTTP requests in the same disposable network namespace. Only the
    // uploaded body length changes the status returned by this fixture.
    async fn probe_limit() -> u16 {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap()
            .post("http://127.0.0.1:18227/")
            .body(vec![b'a'; 1536 * 1024])
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    }
    let runner = Runner::Remote(Box::new(connection));
    let original = runner.inspect(Kind::Nginx).await.unwrap();
    assert!(original.eligible());
    assert!(original.files.iter().any(|s| s == "/etc/nginx/site.conf"));
    let fpm = runner.inspect(Kind::Fpm).await.unwrap();
    assert!(fpm.files.iter().any(|s| s.ends_with("/php.ini")));
    assert!(!fpm.eligible());
    assert!(matches!(
        runner.run(Kind::Fpm, Some(&fpm)).await,
        Err(STALE)
    ));
    let Runner::Remote(ref link) = runner else {
        unreachable!()
    };
    let channel = link.session.channel_open_session().await.unwrap();
    channel.request_subsystem(true, "sftp").await.unwrap();
    let sftp = russh_sftp::client::SftpSession::new(channel.into_stream())
        .await
        .unwrap();
    let script = "/home/sshtrial/check.sh";
    assert_eq!(check_path(Path::new(script)).unwrap(), "check.sh");
    let before = super::remote::read(&sftp, script).await.unwrap();
    let edited = before
        .encode(&(before.text().unwrap() + "# reviewed\n"))
        .unwrap();
    let after = super::remote::publish(&sftp, script, &before, &edited, || Ok(()))
        .await
        .unwrap();
    assert_eq!(after.mode, 0o750);
    assert_eq!(after.raw, edited);
    let path = "/etc/nginx/site.conf";
    let old = super::remote::read(&sftp, path).await.unwrap();
    let invalid = super::remote::publish(&sftp, path, &old, b"unknown_directive 10m;\n", || Ok(()))
        .await
        .unwrap();
    assert!(matches!(
        runner.inspect(Kind::Nginx).await,
        Err("service_invalid")
    ));
    let saved =
        super::remote::publish(&sftp, path, &invalid, b"client_max_body_size 2m;\n", || {
            Ok(())
        })
        .await
        .unwrap();
    let checked = runner.inspect(Kind::Nginx).await.unwrap();
    assert!(!checked.same(&original));
    assert!(matches!(
        runner.run(Kind::Nginx, Some(&original)).await,
        Err(STALE)
    ));
    assert_eq!(probe_limit().await, 413);
    runner.run(Kind::Nginx, Some(&checked)).await.unwrap();
    runner.observe(Kind::Nginx, &checked).await.unwrap();
    assert_eq!(probe_limit().await, 200);
    super::remote::publish(&sftp, path, &saved, &old.raw, || Ok(()))
        .await
        .unwrap();
    let restored = runner.inspect(Kind::Nginx).await.unwrap();
    assert!(original.same(&restored));
    runner.run(Kind::Nginx, Some(&restored)).await.unwrap();
    runner.observe(Kind::Nginx, &restored).await.unwrap();
    assert_eq!(probe_limit().await, 413);
}

#[cfg(test)]
mod tests {
    use super::*;
    fn report(hash: char, worker: u32) -> Report {
        Report::parse(
            format!(
                "hash {}\nfile /etc/nginx/nginx.conf\nmaster 32\nworker {worker}\n",
                hash.to_string().repeat(64)
            )
            .as_bytes(),
        )
        .unwrap()
    }
    #[test]
    fn approval_expires_and_is_bound_to_config_master_and_workers() {
        let mut check = Review {
            id: "a".into(),
            when: Instant::now(),
            kind: Kind::Nginx,
            report: report('a', 42),
        };
        assert!(check.check("a", &report('a', 42)).is_ok());
        assert!(check.check("b", &report('a', 42)).is_err());
        assert!(check.check("a", &report('b', 42)).is_err());
        assert!(check.check("a", &report('a', 43)).is_err());
        check.when = Instant::now() - TTL;
        assert!(check.check("a", &report('a', 42)).is_err());
        assert!(Report::parse(b"file /tmp/a.ini\nmaster 1\n").is_err());
        assert!(Report::parse(b"master 1\nmaster 2\n").is_err());
    }
    #[test]
    fn discovered_paths_are_single_use_and_bound_to_the_saved_revision() {
        let choices = Registry::default();
        let old = Target {
            host_id: "host".into(),
            revision: "v1".into(),
        };
        choices.0.lock().unwrap().insert(
            "link".to_owned(),
            Choice {
                target: identity(Some(&old)),
                kind: Kind::Nginx,
                created: Instant::now(),
                path: "/etc/php.ini".into(),
            },
        );
        let new = Target {
            host_id: "host".into(),
            revision: "v2".into(),
        };
        assert!(!same_host(Some(&old), Some(&new)));
        assert!(!same_host(Some(&old), None));
        assert!(choices.take("link", Some(&new)).is_err());
        assert!(choices.take("link", Some(&old)).is_err());
    }
}
