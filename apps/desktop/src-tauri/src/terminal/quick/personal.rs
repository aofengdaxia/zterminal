//! Personal desktop grants. The worker runs under the local account, not
//! the isolated service identity. It never services public or managed IPC.
mod remote;
#[cfg(test)]
mod tests;

use super::{Host, Result, store, store::Book};
use crate::executor::registration::personal::registered;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::{self, Read, Write},
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use zterminal_bridge::{LocalId, principal};
use zterminal_protocol::{
    desktop::{MAX_INPUT, MAX_OUTPUT, Operation, Request, VERSION, WORKER},
    terminal::Target,
};

const DENIED: &str = "desktop_access_denied";
const CHANGED: &str = "desktop_access_changed";
const INVALID: &str = "invalid_mcp_request";

#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Scope {
    exec: bool,
    upload: bool,
    download: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Grant {
    target: Target,
    scope: Scope,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Event {
    id: String,
    alias: String,
    client: String,
    action: String,
    time: u64,
    state: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Policy {
    owner: LocalId,
    revision: String,
    clients: Vec<String>,
    grants: Vec<Grant>,
    events: Vec<Event>,
}

// Empty display names are saved as the address by the host editor. Avoid
// exposing that automatic fallback as an alias in discovery responses.
fn assistant_alias(host: &Host) -> String {
    let profile = &host.profile;
    if profile.alias.eq_ignore_ascii_case(&profile.address) {
        format!("主机-{}", host.revision.chars().take(8).collect::<String>())
    } else {
        profile.alias.clone()
    }
}

fn trusted(host: &Host) -> bool {
    zterminal_ssh::parse_pin(&host.fingerprint).is_some()
}

impl Scope {
    fn allows(&self, operation: &Operation) -> bool {
        match operation {
            Operation::Connect { .. } | Operation::Check { .. } => true,
            Operation::Exec { .. } => self.exec,
            Operation::Upload { .. } => self.upload,
            Operation::Download { .. } => self.download,
            _ => false,
        }
    }
    fn label(&self) -> String {
        let mut verbs = vec!["连接与巡检"];
        if self.exec {
            verbs.push("执行远程命令");
        }
        if self.upload {
            verbs.push("上传");
        }
        if self.download {
            verbs.push("下载");
        }
        verbs.join("、")
    }
}

impl Policy {
    fn read(book: &Book) -> Result<Self> {
        let owner = principal()?;
        let data = book.assistant()?.unwrap_or_else(|| Self {
            owner: owner.to_owned(),
            revision: String::new(),
            clients: vec![],
            grants: vec![],
            events: vec![],
        });
        if data.owner != owner {
            return Err(DENIED);
        }
        Ok(data)
    }
    fn check_revision(&self, revision: &str) -> Result<()> {
        if self.revision != revision {
            return Err(CHANGED);
        }
        Ok(())
    }
    fn grant(&self, host: &Host) -> Option<&Grant> {
        self.grants.iter().find(|g| {
            g.target.host_id == host.id && g.target.revision == host.revision && trusted(host)
        })
    }
    fn persist(&mut self, book: &Book) -> Result<()> {
        self.revision = store::id()?;
        book.save_assistant(self)
    }
}

// This projection is for the packaged settings page only. The tool receives
// neither addresses, logins, pins nor the list of unapproved servers.
pub(crate) fn settings(window: &tauri::WebviewWindow) -> Result<Value> {
    let book = store::open(window)?;
    let policy = Policy::read(&book)?;
    let hosts: Vec<_> = book
        .hosts()
        .iter()
        .map(|h| {
            json!({
                "host_id":h.id,"revision":h.revision,"alias":h.profile.alias,"assistant_alias":assistant_alias(h),"trusted":trusted(h),
                "scope":policy.grant(h).map(|g|&g.scope),
            })
        })
        .collect();
    Ok(
        json!({"hosts":hosts,"revision":policy.revision,"enabled":policy.clients,
        "events":policy.events.iter().rev().take(20).collect::<Vec<_>>()}),
    )
}

fn review(book: &Book, grants: &[Grant]) -> Result<String> {
    if grants.len() > 128 {
        return Err(INVALID);
    }
    let mut names = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for grant in grants {
        let host = &book.record(&grant.target)?.host;
        if !trusted(host) || !seen.insert(&host.id) {
            return Err(CHANGED);
        }
        host.profile.endpoint()?;
        let label = assistant_alias(host);
        let alias = &host.profile.alias;
        let display = if &label == alias {
            label
        } else {
            format!("{alias}（助手可见 {label}）")
        };
        names.push(format!("{display}　{}", grant.scope.label()));
    }
    if names.is_empty() {
        names.push("未开放任何主机。".into());
    }
    if grants.iter().any(|g| g.scope.exec) {
        names
            .push("远程命令拥有该 SSH 用户的完整命令权限，可以读取、修改或删除服务器数据。".into());
    }
    if grants.iter().any(|g| g.scope.upload || g.scope.download) {
        names.push("文件通过主目录的 zt-out 发出、zt-in 收取，不会覆盖同名文件。".into());
    }
    Ok(names.join("\n"))
}

pub(crate) fn preview(
    window: &tauri::WebviewWindow,
    revision: &str,
    grants: &[Grant],
) -> Result<String> {
    let book = store::open(window)?;
    Policy::read(&book)?.check_revision(revision)?;
    review(&book, grants)
}

// Prepare the selected private directories only after the native prompt and
// before the first IDE edit, so a permissions error leaves its config alone.
pub(crate) fn prepare_files(grants: &[Grant]) -> Result<()> {
    for upload in [true, false] {
        if grants.iter().any(|g| {
            if upload {
                g.scope.upload
            } else {
                g.scope.download
            }
        }) {
            let home = std::env::home_dir().ok_or("unsafe_folder")?;
            zterminal_ipc::tasks::exchange_directory(&home, upload).map_err(|_| "unsafe_folder")?;
        }
    }
    Ok(())
}

pub(crate) fn enable(
    window: &tauri::WebviewWindow,
    revision: &str,
    clients: Vec<String>,
    grants: Vec<Grant>,
) -> Result<()> {
    let book = store::open(window)?;
    let mut policy = Policy::read(&book)?;
    policy.check_revision(revision)?;
    if clients.is_empty() {
        return Err(INVALID);
    }
    review(&book, &grants)?;
    policy.clients = clients;
    policy.grants = grants;
    policy.persist(&book)
}

pub(crate) fn revoke(
    window: &tauri::WebviewWindow,
    revision: &str,
    client: Option<&str>,
) -> Result<()> {
    let book = store::open(window)?;
    let mut policy = Policy::read(&book)?;
    policy.check_revision(revision)?;
    policy.clients.retain(|c| client.is_some_and(|id| c != id));
    if policy.clients.is_empty() {
        policy.grants.clear();
    }
    policy.persist(&book)
}

fn summary(book: &Book, policy: &Policy, client: &str, list: bool) -> Value {
    let active = policy.clients.iter().any(|id| id == client);
    let mut scopes = Scope::default();
    let mut hosts = Vec::new();
    if active {
        for h in book.hosts() {
            if let Some(g) = policy.grant(&h) {
                scopes.exec |= g.scope.exec;
                scopes.upload |= g.scope.upload;
                scopes.download |= g.scope.download;
                // Opaque handles go stale even when the alias stays the same.
                hosts.push(json!({"id":h.revision,"alias":assistant_alias(&h),"permissions":{
                    "connect":true,"check":true,"exec":g.scope.exec,"upload":g.scope.upload,"download":g.scope.download
                }}));
            }
        }
    }
    if list {
        json!({"hosts":hosts})
    } else {
        status(active, hosts.len(), scopes)
    }
}

fn status(registered: bool, count: usize, scopes: Scope) -> Value {
    json!({"desktop_mcp":VERSION,"mode":"personal","enabled":registered,"ready":count>0,
        "target_checked":false,"hosts":count,"exec":scopes.exec,"upload":scopes.upload,"download":scopes.download})
}

struct Authorized<'a> {
    base: &'a Path,
    client: &'a str,
    revision: String,
    host: Host,
    operation: &'a Operation,
}

fn authorize(book: &Book, policy: &Policy, client: &str, op: &Operation) -> Result<Host> {
    if !policy.clients.iter().any(|id| id == client) {
        return Err(DENIED);
    }
    let id = op.target().ok_or(INVALID)?;
    let grant = policy
        .grants
        .iter()
        .find(|g| g.target.revision == id && g.scope.allows(op))
        .ok_or(DENIED)?;
    let host = &book.record(&grant.target).map_err(|_| CHANGED)?.host;
    if !trusted(host) {
        return Err(CHANGED);
    }
    Ok(host.clone())
}

// Concurrent IDE startups and short audit writes can briefly own the vault.
// Retry only that local lock, never an operation that may have reached SSH.
fn worker_book(base: &Path) -> Result<Book> {
    let file = base.join(crate::vault::DIRECTORY).join(store::ACCESS_FILE);
    if !file.try_exists().map_err(|_| "storage_unavailable")? {
        return Err(DENIED);
    }
    for attempt in 0..=12 {
        match Book::load(base) {
            Err("login_busy") if attempt < 12 => std::thread::sleep(Duration::from_millis(20)),
            result => return result,
        }
    }
    Err("login_busy")
}

impl Authorized<'_> {
    fn check(&self) -> Result<Book> {
        if !registered(self.client) {
            return Err(DENIED);
        }
        let book = worker_book(self.base)?;
        let policy = Policy::read(&book)?;
        policy.check_revision(&self.revision)?;
        let current = authorize(&book, &policy, self.client, self.operation)?;
        if current.id != self.host.id || current.fingerprint != self.host.fingerprint {
            return Err(CHANGED);
        }
        Ok(book)
    }
    fn begin(&self) -> Result<String> {
        let id = store::id()?;
        let book = self.check()?;
        let mut policy = Policy::read(&book)?;
        let action = match self.operation {
            Operation::Check { .. } => "check",
            Operation::Connect { .. } => "connect",
            Operation::Exec { .. } => "exec",
            Operation::Upload { .. } => "upload",
            Operation::Download { .. } => "download",
            _ => return Err(INVALID),
        };
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "clock_error")?
            .as_secs();
        if policy.events.len() >= 100 {
            policy.events.remove(0);
        }
        policy.events.push(Event {
            id: id.clone(),
            alias: self.host.profile.alias.clone(),
            client: self.client.to_owned(),
            action: action.into(),
            state: "unknown".into(),
            time,
        });
        book.save_assistant(&policy)?;
        Ok(id)
    }
    fn complete(&self, id: &str, result: &Result<Value>) -> Result<()> {
        let book = worker_book(self.base)?;
        let mut policy = Policy::read(&book)?;
        if let Some(event) = policy.events.iter_mut().find(|e| e.id == id) {
            event.state = match result {
                Ok(v) if v["exit_code"].as_u64().is_none_or(|n| n == 0) => "ok",
                Err("outcome_unknown" | "publication_unknown" | "cleanup_unknown") => "unknown",
                _ => "failed",
            }
            .into();
            book.save_assistant(&policy)?;
        }
        Ok(())
    }
}

async fn dispatch(request: &Request) -> Result<Value> {
    let op = &request.operation;
    if request.version != VERSION {
        return Err(INVALID);
    }
    let client = request.client.as_str();
    let is_status = matches!(op, Operation::Status {});
    if !registered(client) {
        return if is_status {
            Ok(status(false, 0, Scope::default()))
        } else {
            Err(DENIED)
        };
    }
    let config: Value =
        serde_json::from_str(include_str!("../../../tauri.conf.json")).map_err(|_| INVALID)?;
    let base = dirs::data_local_dir()
        .ok_or("storage_unavailable")?
        .join(config["identifier"].as_str().ok_or(INVALID)?);
    let grant = {
        let book = match worker_book(&base) {
            Err(DENIED) if is_status => return Ok(status(false, 0, Scope::default())),
            result => result?,
        };
        let policy = Policy::read(&book)?;
        if is_status || matches!(op, Operation::List {}) {
            return Ok(summary(&book, &policy, client, !is_status));
        }
        let host = authorize(&book, &policy, client, op)?;
        Authorized {
            base: &base,
            client,
            revision: policy.revision,
            host,
            operation: op,
        }
    };
    let id = grant.begin()?;
    let result = tokio::time::timeout(Duration::from_secs(160), remote::execute(&grant))
        .await
        .unwrap_or(Err("outcome_unknown"));
    grant
        .complete(&id, &result)
        .map_err(|_| "outcome_unknown")?;
    if result.is_ok() && grant.check().is_err() {
        return Err("outcome_unknown");
    }
    result
}

/// Run before Tauri initialization. Only the private, redirected pipes are
/// used. No listener, window, local PTY, shell interpreter or IDE is launched.
pub(crate) fn run_if_requested() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(WORKER)) {
        return;
    }
    let mut run = || -> Result<Value> {
        if args.next().is_some() || tauri::is_dev() {
            return Err(INVALID);
        }
        let mut bytes = zeroize::Zeroizing::new(Vec::new());
        io::stdin()
            .lock()
            .take(MAX_INPUT + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| INVALID)?;
        if bytes.len() as u64 > MAX_INPUT {
            return Err(INVALID);
        }
        let request: Request = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| "worker_unavailable")?;
        rt.block_on(dispatch(&request))
    };
    let reply = match run() {
        Ok(result) => json!({"v":VERSION,"result":result}),
        Err(error) => json!({"v":VERSION,"error":error}),
    };
    let out = serde_json::to_vec(&reply).unwrap_or_default();
    let ok = out.len() as u64 <= MAX_OUTPUT && io::stdout().lock().write_all(&out).is_ok();
    std::process::exit(if ok { 0 } else { 1 })
}
