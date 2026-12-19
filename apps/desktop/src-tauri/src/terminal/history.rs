//! Local, owner-only history. No daemon, network or assistant access.
//! A separate local key protects the data files, not a compromised desktop account.
use super::{Sessions, packaged};
use ring::{
    aead, digest,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    os::{
        fd::AsRawFd,
        unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, State, WebviewWindow};
use zeroize::Zeroizing;
use zterminal_protocol::owner::SavedHost;

type Result<T> = std::result::Result<T, &'static str>;
const UNAVAILABLE: &str = "history_unavailable";
const LIMIT: usize = 300;

pub(super) struct Recording {
    scope: String,
    session: String,
    enabled: bool,
}

impl Recording {
    pub(super) fn new(scope: String, session: String, remote: bool) -> Self {
        // Only confirmed, opt-in remote shells have a tag at all.
        Self {
            scope,
            session,
            enabled: remote,
        }
    }

    fn identity(&self) -> Option<(String, String)> {
        self.enabled
            .then(|| (self.scope.clone(), self.session.clone()))
    }
}

async fn enable_local(window: &WebviewWindow, sessions: &Sessions, id: u32) -> Result<()> {
    use gtk::{ButtonsType, DialogFlags, MessageDialog, MessageType, ResponseType, prelude::*};
    let pending = sessions
        .with(id, |s| {
            s.recording
                .as_ref()
                .filter(|r| !r.enabled && r.scope == scope(None))
                .map(|r| r.session.clone())
        })?
        .ok_or(UNAVAILABLE)?;
    crate::owner::native_dialog(window.clone(), |parent| {
        let dialog = MessageDialog::new(
            Some(parent), DialogFlags::MODAL | DialogFlags::DESTROY_WITH_PARENT,
            MessageType::Question, ButtonsType::OkCancel,
            "为当前本地 Bash 会话启用历史？此后将加密保存筛选过的命令、目录、时间和退出码，最多保留 300 条。",
        );
        dialog.set_default_response(ResponseType::Cancel);
        let accepted = dialog.run() == ResponseType::Ok;
        dialog.close();
        accepted.then_some(()).ok_or("cancelled")
    }).await?;
    packaged(window)?;
    let mut live = sessions.live.lock().map_err(|_| UNAVAILABLE)?;
    let recording = live
        .get_mut(&id)
        .and_then(|s| s.recording.as_mut())
        .filter(|r| r.session == pending && r.scope == scope(None))
        .ok_or(UNAVAILABLE)?;
    recording.enabled = true;
    Ok(())
}

pub(super) fn random<const N: usize>() -> Result<[u8; N]> {
    let mut buf = [0; N];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| UNAVAILABLE)?;
    Ok(buf)
}

pub(super) fn scope(host: Option<&SavedHost>) -> String {
    let mut hash = digest::Context::new(&digest::SHA256);
    if let Some(h) = host {
        let p = &h.profile;
        for field in [
            "ssh",
            &h.id,
            &p.login,
            &p.address,
            &p.port.to_string(),
            &h.fingerprint,
        ] {
            hash.update(&(field.len() as u64).to_be_bytes());
            hash.update(field.as_bytes());
        }
    } else {
        hash.update(b"local");
    }
    hash.finish()
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    EnableLocal {
        id: u32,
    },
    List {
        host: Option<SavedHost>,
    },
    Clear {
        host: Option<SavedHost>,
    },
    Record {
        id: u32,
        command: String,
        cwd: String,
        code: u8,
    },
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    session: String,
    time: u64,
    command: String,
    cwd: String,
    code: u8,
}

fn plain(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    value.len() <= 512
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || " /._~-".contains(c))
        && !value.split([' ', '/']).any(|s| s.len() > 40)
        && ![
            "secret",
            "passwd",
            "password",
            "credential",
            "key",
            "token",
            "auth",
            ".env",
            ".ssh",
            ".aws",
            ".pem",
            "cookie",
            "private",
            "bearer",
            "sk-",
            "ghp_",
        ]
        .iter()
        .any(|s| lower.contains(s))
}

// Positive list. In particular, unknown programs, positional values to echo,
// arbitrary environment assignments, URLs and authentication switches never
// become reusable commands. Never persist the unfiltered source line.
fn project(line: &str) -> String {
    let mut words = line.split_whitespace();
    let Some(program) = words.next() else {
        return "…".into();
    };
    let allowed = match program {
        "pwd" | "whoami" | "id" | "uptime" | "date" | "hostname" | "true" | "false" | "clear"
        | "history" | "top" | "exit" | "reset" => words.next().is_none(),
        "ls" | "cd" | "du" | "cat" | "tail" | "head" | "less" | "stat" | "wc" => words.all(|a| {
            matches!(
                a,
                "-a" | "-l"
                    | "-h"
                    | "-lh"
                    | "-la"
                    | "-al"
                    | "-lah"
                    | "-alh"
                    | "-sh"
                    | "-f"
                    | "-n"
                    | "-r"
                    | "-t"
                    | "--"
                    | "-ltr"
            ) || a.starts_with('/')
                || a.starts_with("./")
                || a.starts_with("~/")
                || matches!(a, "." | ".." | "~")
        }),
        "uname" | "df" | "free" | "ps" | "ip" | "stty" | "ss" | "lsblk" | "sleep" => {
            words.all(|a| {
                matches!(
                    a,
                    "-a" | "-h"
                        | "-r"
                        | "-m"
                        | "-ef"
                        | "aux"
                        | "addr"
                        | "a"
                        | "size"
                        | "-tulpn"
                        | "-lntp"
                        | "-f"
                ) || (a.len() <= 5 && a.bytes().all(|c| c.is_ascii_digit()))
            })
        }
        "docker" | "git" | "systemctl" | "kubectl" => words.all(|a| {
            matches!(
                a,
                "compose"
                    | "ps"
                    | "images"
                    | "version"
                    | "status"
                    | "log"
                    | "diff"
                    | "branch"
                    | "get"
                    | "pods"
                    | "nodes"
                    | "--version"
                    | "--oneline"
                    | "-a"
                    | "-s"
                    | "--no-pager"
                    | "list-units"
            )
        }),
        "echo" | "printf" | "export" | "curl" | "ssh" | "scp" | "mysql" | "psql" | "sudo"
        | "vim" | "vi" | "read" | "python" | "java" | "bash" | "env" | "tmux" | "grep" => false,
        _ => return "…".into(),
    };
    if allowed && plain(line) {
        line.to_owned()
    } else {
        format!("{program} …")
    }
}

impl Entry {
    fn valid(&self) -> bool {
        self.session.len() == 32
            && self.session.bytes().all(|b| b.is_ascii_hexdigit())
            && (1..=8_640_000_000_000_000).contains(&self.time)
            && (self.cwd == "…" || (self.cwd.starts_with('/') && plain(&self.cwd)))
            && self.command == project(&self.command)
    }
}

enum Operation {
    List,
    Clear,
    Record(Entry),
}

fn atomic(dir: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| UNAVAILABLE)?;
    tmp.write_all(bytes)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|_| UNAVAILABLE)?;
    tmp.persist(dir.join(name)).map_err(|_| UNAVAILABLE)?;
    Ok(())
}

fn read(path: &Path, max: u64) -> Result<Option<Vec<u8>>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        _ => return Err(UNAVAILABLE),
    };
    let meta = file.metadata().map_err(|_| UNAVAILABLE)?;
    if !meta.is_file()
        || meta.nlink() != 1
        || meta.uid() != rustix::process::geteuid().as_raw()
        || meta.mode() & 0o077 != 0
        || meta.len() > max
    {
        return Err(UNAVAILABLE);
    }
    let mut bytes = vec![];
    file.take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| UNAVAILABLE)?;
    if bytes.len() as u64 > max {
        return Err(UNAVAILABLE);
    }
    Ok(Some(bytes))
}

fn store(base: &Path, scope: &str, op: Operation) -> Result<Vec<Entry>> {
    // Separate file per login. Serialize read-modify-write across panes and processes.
    let dir = base.join("history-v1");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(|_| UNAVAILABLE)?;
    let lock = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(&dir)
        .map_err(|_| UNAVAILABLE)?;
    let meta = lock.metadata().map_err(|_| UNAVAILABLE)?;
    if !meta.is_dir()
        || meta.mode() & 0o077 != 0
        || meta.uid() != rustix::process::geteuid().as_raw()
    {
        return Err(UNAVAILABLE);
    }
    lock.lock().map_err(|_| UNAVAILABLE)?;
    // Pin subsequent opens and atomic renames to the checked directory even
    // when another process replaces a path component of the data directory.
    let dir = std::path::PathBuf::from(format!("/proc/self/fd/{}", lock.as_raw_fd()));
    let path = dir.join(scope);
    if matches!(op, Operation::Clear) {
        match fs::remove_file(path) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            _ => return Err(UNAVAILABLE),
        }
        return Ok(vec![]);
    }
    let data = read(&path, 512 * 1024)?;
    if data.is_none() && matches!(op, Operation::List) {
        return Ok(vec![]);
    }
    let key = match read(&dir.join("key"), 32)? {
        Some(bytes) => Zeroizing::new(bytes),
        None if data.is_none() => {
            let bytes = Zeroizing::new(random::<32>()?.to_vec());
            atomic(&dir, "key", &bytes)?;
            bytes
        }
        _ => return Err(UNAVAILABLE),
    };
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, &key).map_err(|_| UNAVAILABLE)?,
    );
    let aad = aead::Aad::from(scope.as_bytes());
    let mut rows: Vec<Entry> = if let Some(mut bytes) = data {
        let (nonce, ciphertext) = bytes.split_at_mut_checked(12).ok_or(UNAVAILABLE)?;
        let nonce = aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| UNAVAILABLE)?;
        let content = key
            .open_in_place(nonce, aad, ciphertext)
            .map_err(|_| UNAVAILABLE)?;
        serde_json::from_slice(content).map_err(|_| UNAVAILABLE)?
    } else {
        vec![]
    };
    if rows.len() > LIMIT || rows.iter().any(|r| !r.valid()) {
        return Err(UNAVAILABLE);
    }
    if let Operation::Record(entry) = op {
        if !entry.valid() {
            return Err(UNAVAILABLE);
        }
        rows.insert(0, entry);
        rows.truncate(LIMIT);
        let mut json = serde_json::to_vec(&rows).map_err(|_| UNAVAILABLE)?;
        let nonce = random::<12>()?;
        key.seal_in_place_append_tag(aead::Nonce::assume_unique_for_key(nonce), aad, &mut json)
            .map_err(|_| UNAVAILABLE)?;
        atomic(&dir, scope, &[nonce.as_slice(), &json].concat())?;
        rows.truncate(1);
    }
    Ok(rows)
}

#[tauri::command]
pub async fn terminal_history(
    window: WebviewWindow,
    state: State<'_, Sessions>,
    action: Action,
) -> Result<Vec<Entry>> {
    packaged(&window)?;
    let (scope, operation) = match action {
        Action::EnableLocal { id } => {
            enable_local(&window, &state, id).await?;
            return Ok(vec![]);
        }
        Action::List { host } => (scope(host.as_ref()), Operation::List),
        Action::Clear { host } => (scope(host.as_ref()), Operation::Clear),
        Action::Record {
            id,
            command,
            cwd,
            code,
        } => {
            let (scope, session) = state
                .with(id, |s| s.recording.as_ref().and_then(Recording::identity))?
                .ok_or(UNAVAILABLE)?;
            if command.is_empty()
                || command.starts_with(char::is_whitespace)
                || command.chars().any(char::is_control)
            {
                return Ok(vec![]);
            }
            (
                scope,
                Operation::Record(Entry {
                    time: SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map_err(|_| UNAVAILABLE)?
                        .as_millis() as u64,
                    session,
                    command: project(&command),
                    code,
                    cwd: if cwd.starts_with('/') && plain(&cwd) {
                        cwd
                    } else {
                        "…".into()
                    },
                }),
            )
        }
    };
    let base = window
        .path()
        .app_local_data_dir()
        .map_err(|_| UNAVAILABLE)?;
    tauri::async_runtime::spawn_blocking(move || store(&base, &scope, operation))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_highlighting_does_not_enable_recording() {
        let local = Recording::new(scope(None), "local-tag".into(), false);
        assert!(local.identity().is_none());
        let remote = Recording::new("ssh".into(), "ssh-tag".into(), true);
        assert_eq!(remote.identity(), Some(("ssh".into(), "ssh-tag".into())));
    }

    #[test]
    fn sensitive_and_unknown_values_are_never_reusable() {
        for line in [
            "echo hello",
            "sudo -S something",
            "export NAME=value",
            "curl -H something",
            "mysql -pSomething",
            "psql postgres://host",
            "ls ~/.ssh",
            "cat /tmp/auth.pem",
            "ls /tmp/a;pwd",
            "ls -l\npwd",
            "pwd\u{1b}[2J",
            "git -c a=b",
            "docker login",
            "cat /tmp/api_TOKEN",
            "cd /tmp/\u{202e}",
            "unknown",
        ] {
            let projected = project(line);
            assert!(projected.ends_with("…"));
            assert_eq!(project(&projected), projected);
        }
        for line in [
            "pwd",
            "ls -la",
            "uname -a",
            "git status",
            "cd /tmp/配置",
            "docker compose ps",
        ] {
            assert_eq!(project(line), line);
        }
    }

    #[test]
    fn login_and_host_key_partition_history_even_when_aliases_match() {
        use zterminal_protocol::owner::{Method, Profile};
        let mut host = SavedHost {
            id: "stable".to_owned(),
            revision: "v1".to_owned(),
            fingerprint: "pin".to_owned(),
            profile: Profile {
                alias: "test".to_owned(),
                address: "host".to_owned(),
                port: 22,
                login: "ops".to_owned(),
                environment: "test".to_owned(),
                method: Method::Password,
            },
        };
        let key = scope(Some(&host));
        assert_ne!(key, scope(None));
        host.revision = "v2".to_owned();
        host.profile.alias = "renamed".to_owned();
        assert_eq!(key, scope(Some(&host)));
        host.profile.login = "other".to_owned();
        assert_ne!(key, scope(Some(&host)));
        host.profile.login = "ops".to_owned();
        host.fingerprint = "different".to_owned();
        assert_ne!(key, scope(Some(&host)));
    }

    #[test]
    fn authenticated_files_are_bound_to_login_and_clear_is_scoped() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let row = || {
            Operation::Record(Entry {
                time: 123,
                session: "a".repeat(32),
                command: "uname -a".to_string(),
                cwd: "/working-dir".into(),
                code: 7,
            })
        };
        for key in ["one", "two"] {
            store(base, key, row()).unwrap();
            assert_eq!(store(base, key, Operation::List).unwrap()[0].code, 7);
        }
        let dir = base.join("history-v1");
        let data = fs::read(dir.join("one")).unwrap();
        assert!(!String::from_utf8_lossy(&data).contains("uname"));
        fs::write(dir.join("two"), &data).unwrap();
        assert!(store(base, "two", Operation::List).is_err());
        assert!(store(base, "two", row()).is_err());
        store(base, "two", Operation::Clear).unwrap();
        assert!(store(base, "two", Operation::List).unwrap().is_empty());
        assert_eq!(store(base, "one", Operation::List).unwrap().len(), 1);
        std::os::unix::fs::symlink(dir.join("one"), dir.join("two")).unwrap();
        assert!(store(base, "two", Operation::List).is_err());
        fs::rename(&dir, base.join("original")).unwrap();
        std::os::unix::fs::symlink(base.join("original"), &dir).unwrap();
        assert!(store(base, "one", Operation::List).is_err());
    }
}
