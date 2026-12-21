//! User-opened documents are separate from transfers and headless operations.
//! The webview receives only a short-lived handle, display name and checked text.
#[cfg(any(target_os = "macos", all(unix, test)))]
pub(crate) mod assistant;
mod backup;
#[cfg(unix)]
mod service;
#[cfg(all(test, target_os = "linux"))]
pub(crate) use service::openssh_trial;
#[cfg_attr(windows, path = "windows.rs")]
mod local;
#[cfg(any(target_os = "macos", all(unix, test)))]
mod remote;

#[cfg(target_os = "macos")]
use crate::terminal::quick::bridge;
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{Manager, State, WebviewWindow};
#[cfg(unix)]
use zterminal_protocol::terminal::Target;

type Result<T> = std::result::Result<T, &'static str>;
const LIMIT: u64 = 256 * 1024;
const EXTENSIONS: &[&str] = &[
    "sh",
    "ini",
    "conf",
    "config",
    "properties",
    "toml",
    "yaml",
    "yml",
    "json",
    "md",
    "markdown",
    "htm",
    "html",
    "txt",
];
const BLOCKED: &str = "editor_blocked";
const IO: &str = "editor_io";
const CONFLICT: &str = "editor_conflict";
const UNKNOWN: &str = "editor_unconfirmed";

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0u8; N];
    SystemRandom::new().fill(&mut bytes).map_err(|_| IO)?;
    Ok(bytes)
}

fn odd(c: char) -> bool {
    (c.is_control() && !matches!(c, '\n' | '\t'))
        || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
}

fn check_path(path: &Path) -> Result<&str> {
    let raw = path.to_str().ok_or(BLOCKED)?;
    let name = path.file_name().and_then(|s| s.to_str()).ok_or(BLOCKED)?;
    let kind = path.extension().and_then(|s| s.to_str()).ok_or(BLOCKED)?;
    if !path.is_absolute()
        || raw.len() > 4096
        || raw.chars().any(|c| c.is_control() || odd(c))
        || !EXTENSIONS.contains(&kind.to_ascii_lowercase().as_str())
        || path
            .components()
            .any(|p| matches!(p, Component::ParentDir | Component::CurDir))
        || path.iter().any(|p| {
            let part = p.to_string_lossy().to_ascii_lowercase();
            matches!(
                part.as_str(),
                ".ssh"
                    | ".aws"
                    | ".gnupg"
                    | ".kube"
                    | ".docker"
                    | "keychains"
                    | ".configstore"
                    | "io.github.aofengdaxia.zterminal"
                    | "auth.json"
                    | "master.key"
                    | ".netrc"
                    | "id_rsa"
                    | "id_ed25519"
                    | "id_ecdsa"
            ) || [
                ".env",
                "credential",
                "secret",
                "password",
                "private_key",
                "access_token",
                "apikey",
            ]
            .iter()
            .any(|s| part.contains(s))
        })
    {
        return Err(BLOCKED);
    }
    Ok(name)
}

// Reject credential containers and assignments even if disguised as a document.
// Reject mixed newlines rather than silently normalizing an untouched region.
fn decode(data: &[u8]) -> Result<String> {
    if data.len() as u64 > LIMIT {
        return Err("editor_size");
    }
    let raw = std::str::from_utf8(data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(data))
        .map_err(|_| "editor_encoding")?;
    let text = raw.replace("\r\n", "\n");
    if text.chars().any(odd)
        || (raw.contains("\r\n") && raw.matches("\r\n").count() != text.matches('\n').count())
    {
        return Err("editor_encoding");
    }
    if text.lines().any(suspect) {
        return Err("editor_sensitive");
    }
    Ok(text)
}

fn suspect(line: &str) -> bool {
    let s = line.to_lowercase();
    if [
        "-----begin ",
        "-----end ",
        "openssh-key-v1",
        "bearer ",
        "ssh-ed25519 ",
        "ssh-rsa ",
        "ghp_",
        "github_pat_",
        "sk-proj-",
        "xoxb-",
    ]
    .iter()
    .any(|item| s.contains(item))
    {
        return true;
    }
    if line
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|word| word.starts_with("AKIA") && word.len() == 20)
        || s.split("://").skip(1).any(|url| {
            url.split(['/', ' ', '"'])
                .next()
                .is_some_and(|s| s.contains('@'))
        })
    {
        return true;
    }
    let compact = s.replace(['-', '_', '"', '\'', ' ', '\t'], "");
    [
        "password",
        "passwd",
        "pwd",
        "passphrase",
        "token",
        "authorization",
        "apikey",
        "secret",
        "accesskey",
        "privatekey",
        "authkey",
        "authstring",
        "defaultpw",
        "cookie",
        "密码",
        "密钥",
        "口令",
        "令牌",
    ]
    .iter()
    .any(|key| {
        compact.match_indices(key).any(|(at, k)| {
            let rest = &compact[at + k.len()..];
            rest.starts_with(['=', ':'])
                && !matches!(rest[1..].trim_end_matches([',', ';']), "" | "null")
        })
    }) || s.split_whitespace().next().is_some_and(|first| {
        matches!(
            first,
            "password"
                | "passwd"
                | "requirepass"
                | "masterauth"
                | "auth_token"
                | "api_key"
                | "authorization"
                | "token"
                | "secret"
        )
    })
}

#[derive(PartialEq)]
struct Snapshot {
    raw: Vec<u8>,
    uid: u32,
    gid: u32,
    mode: u32,
    stamp: (u64, u64, i64, i64),
}
impl Snapshot {
    fn new(
        raw: Vec<u8>,
        uid: u32,
        gid: u32,
        mode: u32,
        stamp: (u64, u64, i64, i64),
    ) -> Result<Self> {
        if raw.len() as u64 > LIMIT {
            return Err("editor_size");
        }
        Ok(Self {
            raw,
            uid,
            gid,
            mode: mode & 0o777,
            stamp,
        })
    }
    fn text(&self) -> Result<String> {
        decode(&self.raw)
    }
    fn crlf(&self) -> bool {
        self.raw.contains(&b'\r')
    }
    fn encode(&self, text: &str) -> Result<Vec<u8>> {
        let mut raw = Vec::new();
        if self.raw.starts_with(b"\xef\xbb\xbf") {
            raw.extend_from_slice(b"\xef\xbb\xbf");
        }
        if self.crlf() {
            raw.extend_from_slice(text.replace('\n', "\r\n").as_bytes());
        } else {
            raw.extend_from_slice(text.as_bytes());
        }
        if decode(&raw)? != text {
            return Err("editor_encoding");
        }
        Ok(raw)
    }
    fn verify(&self, new: Snapshot, data: &[u8]) -> Result<Snapshot> {
        if new.raw != data || new.mode != self.mode || new.uid != self.uid || new.gid != self.gid {
            return Err(UNKNOWN);
        }
        Ok(new)
    }
}

enum Source {
    Local(PathBuf),
    #[cfg(target_os = "macos")]
    Remote(Target, String),
}
impl Source {
    fn identity(&self) -> Result<(String, &str)> {
        let (scope, path) = match self {
            Self::Local(p) => ("local".to_owned(), p.as_path()),
            #[cfg(target_os = "macos")]
            Self::Remote(target, p) => (
                format!("ssh:{}:{}", target.host_id, target.revision),
                Path::new(p),
            ),
        };
        let name = check_path(path)?;
        let mut hash = digest::Context::new(&digest::SHA256);
        hash.update(scope.as_bytes());
        hash.update(&[0]);
        hash.update(path.as_os_str().as_encoded_bytes());
        let key = hash
            .finish()
            .as_ref()
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect();
        Ok((key, name))
    }
    fn authorized(&self, _window: &WebviewWindow) -> Result<()> {
        match self {
            Self::Local(_) => Ok(()),
            #[cfg(target_os = "macos")]
            Self::Remote(target, _) => bridge::database_target_current(_window, target),
        }
    }
    async fn read(&self, _window: &WebviewWindow) -> Result<Snapshot> {
        match self {
            Self::Local(path) => local::read(path),
            #[cfg(target_os = "macos")]
            Self::Remote(target, path) => {
                let (_connection, session) = bridge::document_connection(_window, target).await?;
                let snapshot = remote::read(&session, path).await?;
                self.authorized(_window)?;
                Ok(snapshot)
            }
        }
    }
}

struct Document {
    source: Source,
    key: String,
    current: Snapshot,
    #[cfg(unix)]
    review: Option<service::Review>,
    #[cfg(windows)]
    versions: Vec<backup::Version>,
}
impl Document {
    fn display(&self, id: &str) -> Result<Value> {
        let (_, name) = self.source.identity()?;
        Ok(json!({"id":id,"name":name,"text":self.current.text()?,"crlf":self.current.crlf()}))
    }
    async fn save(
        &mut self,
        _base: &Path,
        text: &str,
        check: impl Fn() -> Result<()>,
        _window: &WebviewWindow,
    ) -> Result<()> {
        let data = self.current.encode(text)?;
        let backup = |actual: Snapshot| -> Result<()> {
            check()?;
            if actual != self.current {
                return Err(CONFLICT);
            }
            #[cfg(unix)]
            backup::versions(_base, &self.key, Some(&self.current.raw))?;
            Ok(())
        };
        self.current = match &self.source {
            Source::Local(path) => {
                backup(local::read(path)?)?;
                #[cfg(windows)]
                backup::remember(&mut self.versions, &self.current.raw)?;
                local::publish(path, &self.current, &data)?
            }
            #[cfg(target_os = "macos")]
            Source::Remote(target, path) => {
                let (_connection, session) = bridge::document_connection(_window, target).await?;
                backup(remote::read(&session, path).await?)?;
                remote::publish(&session, path, &self.current, &data, || {
                    check()?;
                    self.source.authorized(_window)
                })
                .await?
            }
        };
        Ok(())
    }
}

type Shared = Arc<tokio::sync::Mutex<Document>>;
#[derive(Default)]
pub struct Documents(
    Mutex<HashMap<String, (String, Shared)>>,
    #[cfg(unix)] service::Registry,
);
impl Documents {
    pub fn clear(&self) {
        #[cfg(unix)]
        self.1.clear();
        if let Ok(mut docs) = self.0.lock() {
            docs.clear();
        }
    }
    fn get(&self, id: &str) -> Result<Shared> {
        self.0
            .lock()
            .map_err(|_| IO)?
            .get(id)
            .map(|(_, handle)| handle.clone())
            .ok_or("editor_closed")
    }
    async fn open(&self, window: &WebviewWindow, source: Source) -> Result<Value> {
        let (key, _) = source.identity()?;
        let current = source.read(window).await?;
        self.register(window, source, key, current)
    }
    fn register(
        &self,
        window: &WebviewWindow,
        source: Source,
        key: String,
        current: Snapshot,
    ) -> Result<Value> {
        let doc = Document {
            source,
            key,
            current,
            #[cfg(unix)]
            review: None,
            #[cfg(windows)]
            versions: Vec::new(),
        };
        let id = format!("{:032x}", u128::from_le_bytes(random()?));
        let reply = doc.display(&id)?;
        crate::packaged(window)?;
        let mut docs = self.0.lock().map_err(|_| IO)?;
        // Reopening the same file must focus its existing draft. Do not allow
        // two independent saves to race on the same file in this window.
        if let Some((existing, _)) = docs.iter().find(|(_, (key, _))| key == &doc.key) {
            return doc.display(existing);
        }
        if docs.len() >= 24 {
            return Err("editor_limit");
        }
        docs.insert(
            id,
            (doc.key.clone(), Arc::new(tokio::sync::Mutex::new(doc))),
        );
        Ok(reply)
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Pick {},
    #[cfg(unix)]
    Path {
        path: String,
    },
    #[cfg(target_os = "macos")]
    Shell {
        session: u32,
        directory: u64,
        target: Option<Target>,
        path: String,
    },
    #[cfg(target_os = "macos")]
    Local {
        session: String,
        token: String,
    },
    #[cfg(target_os = "macos")]
    Remote {
        target: Target,
        path: String,
    },
    Reload {
        id: String,
    },
    Previous {
        id: String,
        version: Option<String>,
    },
    Versions {
        id: String,
    },
    #[cfg(unix)]
    Discover {
        target: Option<Target>,
        service: service::Kind,
    },
    #[cfg(unix)]
    Found {
        target: Option<Target>,
        ticket: String,
    },
    #[cfg(unix)]
    Check {
        id: String,
        service: service::Kind,
    },
    #[cfg(unix)]
    ReloadService {
        id: String,
        ticket: String,
    },
    Save {
        id: String,
        text: String,
    },
    #[cfg(target_os = "macos")]
    Linked {
        question: String,
        parts: Vec<Part>,
    },
    #[cfg(target_os = "macos")]
    Ask {
        id: String,
        question: String,
        excerpt: String,
        edit: bool,
    },
    Close {
        id: String,
    },
}

#[cfg(target_os = "macos")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Part {
    id: String,
    excerpt: String,
}

#[cfg(target_os = "macos")]
async fn linked(
    window: &WebviewWindow,
    state: &Documents,
    question: &str,
    parts: &[Part],
) -> Result<Value> {
    if !(2..=4).contains(&parts.len()) {
        return Err(BLOCKED);
    }
    let mut held = Vec::new();
    for part in parts {
        let item = state.get(&part.id)?;
        let doc = item.clone().try_lock_owned().map_err(|_| "editor_busy")?;
        held.push((item, doc));
    }
    let mut snippets = Vec::new();
    let first = held[0].1.source.endpoint().0;
    let current = || {
        crate::packaged(window)?;
        for ((handle, doc), part) in held.iter().zip(parts) {
            if !Arc::ptr_eq(handle, &state.get(&part.id)?)
                || !service::same_host(first, doc.source.endpoint().0)
            {
                return Err("editor_closed");
            }
            doc.source.authorized(window)?;
        }
        Ok(())
    };
    current()?;
    for ((_, doc), part) in held.iter().zip(parts) {
        let (_, name) = doc.source.identity()?;
        snippets.push((
            name.rsplit('.').next().ok_or(BLOCKED)?,
            part.excerpt.as_str(),
        ));
    }
    let input = assistant::linked_input(question, &snippets)?;
    let answer = crate::terminal::quick::model::bridge::document_answer(
        window,
        assistant::LINKED,
        &input,
        current,
    )
    .await?;
    assistant::linked_response(&answer, &snippets)
}

#[cfg(unix)]
async fn confirm_local(window: &WebviewWindow, path: &Path) -> Result<()> {
    check_path(path)?;
    crate::executor::confirm(
        window,
        "打开终端中的本机文件？",
        format!("{}\n仅打开此文件。保存前可以检查修改。", path.display()),
        "打开",
    )
    .await
}

#[tauri::command]
pub async fn document(
    window: WebviewWindow,
    state: State<'_, Documents>,
    request: Request,
) -> Result<Value> {
    crate::packaged(&window)?;
    let base = window.path().app_data_dir().map_err(|_| IO)?;
    let path = match request {
        #[cfg(target_os = "macos")]
        Request::Linked { question, parts } => {
            return linked(&window, &state, &question, &parts).await;
        }
        Request::Pick {} => {
            #[cfg(target_os = "macos")]
            let file = crate::terminal::quick::native::choose(
                &window,
                "打开脚本、配置文件或文档".into(),
                "打开",
                false,
                false,
            )
            .await?;
            #[cfg(target_os = "linux")]
            let file = crate::owner::files::choose_file(window.clone(), None, true).await?;
            #[cfg(windows)]
            let file = local::pick(window.clone()).await?;
            file
        }
        #[cfg(unix)]
        Request::Discover { target, service } => {
            return state.1.discover(&window, target.as_ref(), service).await;
        }
        #[cfg(unix)]
        Request::Found { target, ticket } => {
            let path = state.1.take(&ticket, target.as_ref())?;
            if let Some(_target) = target {
                #[cfg(target_os = "macos")]
                return state.open(&window, Source::Remote(_target, path)).await;
                #[cfg(target_os = "linux")]
                return Err(BLOCKED);
            }
            crate::executor::confirm(&window, "打开定位到的本机配置？", path.clone(), "打开")
                .await?;
            PathBuf::from(path)
        }
        #[cfg(target_os = "macos")]
        Request::Shell {
            session,
            directory,
            target,
            path,
        } => {
            let resolved = window
                .state::<crate::terminal::Sessions>()
                .document_path(session, target.as_ref(), directory, &path)
                .ok_or("editor_directory")?;
            if let Some(target) = target {
                let path = resolved.to_str().ok_or(BLOCKED)?;
                if !zterminal_ssh::files::valid(path) {
                    return Err(BLOCKED);
                }
                let mut reply = state
                    .open(&window, Source::Remote(target, path.to_owned()))
                    .await?;
                reply["location"] = json!(path);
                return Ok(reply);
            }
            confirm_local(&window, &resolved).await?;
            resolved
        }
        #[cfg(unix)]
        Request::Path { path } => {
            let path = if let Some(relative) = path.strip_prefix("~/") {
                if relative
                    .split('/')
                    .any(|part| matches!(part, "" | "." | ".."))
                {
                    return Err(BLOCKED);
                }
                window.path().home_dir().map_err(|_| IO)?.join(relative)
            } else {
                PathBuf::from(path)
            };
            confirm_local(&window, &path).await?;
            path
        }
        #[cfg(target_os = "macos")]
        Request::Local { session, token } => window
            .state::<bridge::Files>()
            .document_path(&session, &token)?,
        #[cfg(target_os = "macos")]
        Request::Remote { target, path } => {
            if let Some(relative) = path.strip_prefix("~/") {
                if !zterminal_ssh::files::valid(&path[1..]) || relative.is_empty() {
                    return Err(BLOCKED);
                }
                // Resolve a remote login directory only on this host's authenticated SFTP connection.
                let (_connection, sftp) = bridge::document_connection(&window, &target).await?;
                let home = sftp.canonicalize(".").await.map_err(|_| IO)?;
                let path = format!("{}/{relative}", home.trim_end_matches('/'));
                let source = Source::Remote(target, path.clone());
                let (key, _) = source.identity()?;
                let current = remote::read(&sftp, &path).await?;
                source.authorized(&window)?;
                let mut reply = state.register(&window, source, key, current)?;
                reply["location"] = json!(path);
                return Ok(reply);
            }
            if !zterminal_ssh::files::valid(&path) {
                return Err(BLOCKED);
            }
            return state.open(&window, Source::Remote(target, path)).await;
        }
        Request::Close { id } => {
            state.0.lock().map_err(|_| IO)?.remove(&id);
            return Ok(Value::Null);
        }
        other => {
            let id = match &other {
                Request::Save { id, .. }
                | Request::Previous { id, .. }
                | Request::Versions { id }
                | Request::Reload { id } => id,
                #[cfg(unix)]
                Request::Check { id, .. } | Request::ReloadService { id, .. } => id,
                #[cfg(target_os = "macos")]
                Request::Ask { id, .. } => id,
                _ => return Err(BLOCKED),
            };
            let handle = state.get(id)?;
            let mut doc = handle.try_lock().map_err(|_| "editor_busy")?;
            let check = || {
                crate::packaged(&window)?;
                if !Arc::ptr_eq(&state.get(id)?, &handle) {
                    return Err("editor_closed");
                }
                Ok(())
            };
            doc.source.authorized(&window)?;
            let result = match &other {
                Request::Previous { version, .. } => {
                    #[cfg(unix)]
                    let data = &backup::previous(&base, &doc.key, version.as_deref())?;
                    #[cfg(windows)]
                    let data = backup::selected(&doc.versions, version.as_deref())?;
                    json!({"text":decode(data)?})
                }
                #[cfg(windows)]
                Request::Versions { .. } => json!(doc.versions),
                #[cfg(unix)]
                Request::Versions { .. } => json!(backup::versions(&base, &doc.key, None)?),
                #[cfg(unix)]
                Request::Check { service, .. } => doc.check_service(&window, *service).await?,
                #[cfg(unix)]
                Request::ReloadService { ticket, .. } => {
                    doc.reload_service(&window, ticket, check).await?
                }
                Request::Reload { .. } => {
                    let latest = doc.source.read(&window).await?;
                    latest.text()?;
                    #[cfg(unix)]
                    {
                        doc.review = None;
                    }
                    doc.current = latest;
                    doc.display(id)?
                }
                Request::Save { text, .. } => {
                    #[cfg(unix)]
                    {
                        doc.review = None;
                    }
                    doc.save(&base, text, check, &window).await?;
                    Value::Null
                }
                #[cfg(target_os = "macos")]
                Request::Ask {
                    question,
                    excerpt,
                    edit,
                    ..
                } => {
                    let (_, name) = doc.source.identity()?;
                    let kind = name.rsplit('.').next().ok_or(BLOCKED)?;
                    let input = assistant::input(kind, question, excerpt, *edit)?;
                    let answer = crate::terminal::quick::model::bridge::document_answer(
                        &window,
                        assistant::INSTRUCTION,
                        &input,
                        || {
                            check()?;
                            doc.source.authorized(&window)
                        },
                    )
                    .await?;
                    assistant::response(&answer, excerpt, *edit)?
                }
                _ => return Err(BLOCKED),
            };
            check()?;
            doc.source.authorized(&window)?;
            return Ok(result);
        }
    };
    state
        .open(&window, Source::Local(local::resolve(&path, &base)?))
        .await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[test]
    fn only_supported_bounded_documents_enter_view() {
        for name in [
            "php.ini",
            "nginx.conf",
            "README.md",
            "help.HTML",
            "app.toml",
            "data.json",
            "stack.yml",
            "deploy.sh",
            "检查.SH",
        ] {
            assert!(check_path(&Path::new("/opt/app").join(name)).is_ok());
        }
        for bad in [
            "/x/.ssh/a.ini",
            "/x/credentials.json",
            "/x/../a.ini",
            "/x/.env.conf",
            "/x/a.pem",
            "/x/a.sh.bak",
            "/x/.ssh/deploy.sh",
            "/x/credentials.sh",
            "a.md",
            "/x/.aws/config.ini",
        ] {
            assert!(check_path(Path::new(bad)).is_err());
        }
        for bad in [
            "abc\0",
            "a\r\nb\n",
            "-----BEGIN PRIVATE KEY-----",
            "[db]\npassword = example",
            "{\"apiKey\":\"sample\"}",
            "secret: example",
            "export API_TOKEN='example'",
            "https://user:pass@site",
        ] {
            assert!(decode(bad.as_bytes()).is_err());
        }
        assert!(decode(&vec![42; LIMIT as usize + 1]).is_err());
        assert!(decode(&[255]).is_err());
        assert!(
            serde_json::from_value::<Request>(
                json!({"op":"save","id":"1","path":"/etc/test.conf","text":"a"})
            )
            .is_err()
        );
    }
}
