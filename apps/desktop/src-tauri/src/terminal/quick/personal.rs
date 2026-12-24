//! Personal MCP is registered per IDE. Resolve the live, pinned SSH catalog
//! at each invocation, without sharing it with public or managed IPC.
mod remote;
#[cfg(test)]
mod tests;

use super::{Host, Result, store, store::Book};
use crate::executor::registration::personal::registration;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::{self, Read, Write},
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use zterminal_bridge::{LocalId, principal};
use zterminal_protocol::{
    desktop::{MAX_INPUT, MAX_OUTPUT, Operation, Readiness, Request, VERSION, WORKER},
    terminal::Target,
};

const DENIED: &str = "desktop_access_denied";
const CHANGED: &str = "desktop_access_changed";
const INVALID: &str = "invalid_mcp_request";

#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Scope {
    exec: bool,
    upload: bool,
    download: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyGrant {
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
    // Build 36 policies have only "grants". Keep their original scope until
    // explicit one-time registration. A missing flag can never widen access.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    all_trusted: bool,
    #[serde(default, rename = "grants", skip_serializing_if = "Vec::is_empty")]
    legacy: Vec<LegacyGrant>,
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
    zterminal_ssh::parse_pin(&host.fingerprint).is_some() && host.profile.endpoint().is_ok()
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
    const FULL: Self = Self {
        exec: true,
        upload: true,
        download: true,
    };
}

impl Policy {
    fn read(book: &Book) -> Result<Self> {
        let owner = principal()?;
        let data = book.assistant()?.unwrap_or_else(|| Self {
            owner: owner.to_owned(),
            revision: String::new(),
            clients: vec![],
            all_trusted: false,
            legacy: vec![],
            events: vec![],
        });
        if data.owner != owner || (data.all_trusted && !data.legacy.is_empty()) {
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
    fn scope(&self, host: &Host) -> Option<Scope> {
        if !trusted(host) {
            return None;
        }
        if self.all_trusted {
            return Some(Scope::FULL);
        }
        self.legacy
            .iter()
            .find(|g| g.target.host_id == host.id && g.target.revision == host.revision)
            .map(|g| g.scope.clone())
    }

    fn register(&mut self, clients: Vec<String>) -> Result<()> {
        if clients.is_empty() {
            return Err(INVALID);
        }
        self.clients = clients;
        self.legacy.clear();
        self.all_trusted = true;
        Ok(())
    }

    fn revoke(&mut self, client: Option<&str>) {
        self.clients.retain(|c| client.is_some_and(|id| c != id));
        if self.clients.is_empty() {
            self.legacy.clear();
            self.all_trusted = false;
        }
    }

    fn persist(&mut self, book: &Book) -> Result<()> {
        self.revision = store::id()?;
        book.save_assistant(self)
    }
}

// Registration is independent of the number, identity and revision of hosts.
pub(crate) fn settings(window: &tauri::WebviewWindow) -> Result<Value> {
    let policy = Policy::read(&store::open(window)?)?;
    Ok(json!({
        "revision":policy.revision,
        "enabled":policy.clients,
        "legacy":!policy.all_trusted && !policy.clients.is_empty(),
        "events":policy.events.iter().rev().take(20).collect::<Vec<_>>()
    }))
}

pub(crate) fn check_revision(window: &tauri::WebviewWindow, revision: &str) -> Result<()> {
    Policy::read(&store::open(window)?)?.check_revision(revision)
}

// Check both private folders before editing IDE settings. No per-host setup.
pub(crate) fn prepare_files() -> Result<()> {
    let home = std::env::home_dir().ok_or("unsafe_folder")?;
    for upload in [true, false] {
        zterminal_ipc::tasks::exchange_directory(&home, upload).map_err(|_| "unsafe_folder")?;
    }
    Ok(())
}

pub(crate) fn enable(
    window: &tauri::WebviewWindow,
    revision: &str,
    clients: Vec<String>,
) -> Result<()> {
    let book = store::open(window)?;
    let mut policy = Policy::read(&book)?;
    policy.check_revision(revision)?;
    policy.register(clients)?;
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
    policy.revoke(client);
    policy.persist(&book)
}

fn summary(book: &Book, policy: &Policy, client: &str, list: bool) -> Value {
    let active = policy.clients.iter().any(|id| id == client);
    // tools/list is cached for the lifetime of an MCP session. Register all
    // tools even when the user has not connected their first server yet.
    let mut scopes = if active && policy.all_trusted {
        Scope::FULL
    } else {
        Scope::default()
    };
    let mut hosts = Vec::new();
    let mut has_records = false;
    if active {
        for h in book.hosts() {
            has_records = true;
            if let Some(scope) = policy.scope(&h) {
                scopes.exec |= scope.exec;
                scopes.upload |= scope.upload;
                scopes.download |= scope.download;
                // Opaque handles go stale even when the alias stays the same.
                hosts.push(json!({"id":h.revision,"alias":assistant_alias(&h),"permissions":{
                    "connect":true,"check":true,"exec":scope.exec,"upload":scope.upload,"download":scope.download
                }}));
            }
        }
    }
    if list {
        json!({"hosts":hosts})
    } else {
        let state = if !active {
            Readiness::ClientDisabled
        } else if !hosts.is_empty() {
            Readiness::Available
        } else if !policy.all_trusted {
            Readiness::LegacyScope
        } else if has_records {
            Readiness::VerifyHost
        } else {
            Readiness::NoHosts
        };
        status(state, hosts.len(), scopes)
    }
}

fn status(state: Readiness, count: usize, scopes: Scope) -> Value {
    json!({"desktop_mcp":VERSION,"mode":"personal","enabled":state.enabled(),"ready":state.enabled(),
        "state":state,"message":state.guidance(),"hosts_ready":count>0,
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
    let host = book.host_by_revision(id).ok_or(CHANGED)?;
    if !policy.scope(host).is_some_and(|scope| scope.allows(op)) {
        return Err(DENIED);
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
        registration(self.client).map_err(|_| DENIED)?;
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
    if let Err(reason) = registration(client) {
        return if is_status {
            Ok(status(reason, 0, Scope::default()))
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
        // A busy or unreadable vault should not prevent a client from
        // initializing and discovering how to recover. Never infer a grant.
        let opened = worker_book(&base).and_then(|book| {
            let policy = Policy::read(&book)?;
            Ok((book, policy))
        });
        let (book, policy) = match opened {
            Err(error) if is_status => {
                let reason = match error {
                    DENIED => Readiness::ClientDisabled,
                    "login_busy" => Readiness::StorageBusy,
                    _ => Readiness::StorageUnavailable,
                };
                return Ok(status(reason, 0, Scope::default()));
            }
            result => result?,
        };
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
