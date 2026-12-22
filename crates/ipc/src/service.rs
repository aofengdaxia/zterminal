//! Four disjoint channels. Authorize the actual OS peer before reading a
//! request. No application message carries the caller's identity.
use crate::framing::Stream;
use std::io;
#[cfg(windows)]
use zterminal_platform::security::{current_sid, is_account_sid};

#[derive(Clone, Copy)]
pub(crate) enum Channel {
    Admin,
    Terminal,
    Files,
    Tasks,
}
impl Channel {
    fn label(self) -> &'static str {
        match self {
            Self::Admin => "owner",
            Self::Terminal => "terminal",
            Self::Files => "files",
            Self::Tasks => "tasks",
        }
    }
    #[cfg(unix)]
    fn path(self, service: u32) -> String {
        format!("\0zterminal-{}-v1-{service}", self.label())
    }
    #[cfg(windows)]
    fn path(self, service: &str, assistant: &str) -> std::path::PathBuf {
        // Distinct from paired pipes, and bound to the assistant displayed
        // during native confirmation. Both SIDs were canonicalized at setup.
        format!(
            r"\\.\pipe\zterminal-service-v1-{service}-{}-{assistant}",
            self.label()
        )
        .into()
    }
}

fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

// Windows uses exactly one owner and one assistant per encrypted catalog.
// These stable role IDs index that catalog only. They are never credentials.
// Changing either account selects a different, independently sealed vault.
#[cfg(windows)]
pub const OWNER: u32 = 1;
#[cfg(windows)]
pub const ASSISTANT: u32 = 2;

#[derive(Clone)]
#[cfg_attr(unix, derive(Copy))]
pub(crate) struct Endpoint {
    #[cfg(unix)]
    uid: u32,
    #[cfg(windows)]
    sid: String,
    #[cfg(windows)]
    pub(crate) assistant: String,
}
impl Endpoint {
    #[cfg(unix)]
    pub(crate) fn new(uid: u32) -> io::Result<Self> {
        Ok(Self {
            uid: crate::framing::separate_uid(uid)?,
        })
    }

    #[cfg(windows)]
    pub(crate) fn new(sid: String, assistant: String, tasks: bool) -> io::Result<Self> {
        let caller = current_sid()?;
        if !is_account_sid(&sid)
            || !is_account_sid(&assistant)
            || sid == assistant
            || sid == caller
            || (caller == assistant) != tasks
        {
            return Err(denied());
        }
        Ok(Self { sid, assistant })
    }

    pub(crate) fn owner() -> io::Result<Self> {
        #[cfg(unix)]
        {
            Self::new(
                std::env::var("ZTERMINAL_AUTH_UID")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .ok_or(io::ErrorKind::NotFound)?,
            )
        }
        #[cfg(windows)]
        {
            let setting = |name| std::env::var(name).map_err(|_| io::ErrorKind::NotFound);
            Self::new(
                setting("ZTERMINAL_AUTH_SID")?,
                setting("ZTERMINAL_ASSISTANT_SID")?,
                false,
            )
        }
    }

    pub(crate) fn is_assistant(&self, uid: u32) -> bool {
        #[cfg(unix)]
        {
            uid != self.uid && crate::framing::separate_uid(uid).is_ok()
        }
        #[cfg(windows)]
        {
            uid == ASSISTANT
        }
    }

    pub(crate) async fn connect(&self, channel: Channel) -> io::Result<Stream> {
        #[cfg(unix)]
        {
            let stream = Stream::connect(channel.path(self.uid)).await?;
            if !crate::framing::trusted(&stream, self.uid) {
                return Err(denied());
            }
            Ok(stream)
        }
        #[cfg(windows)]
        {
            if (self.assistant == current_sid()?) != matches!(channel, Channel::Tasks) {
                return Err(denied());
            }
            crate::pipe::connect_at(channel.path(&self.sid, &self.assistant), &self.sid, false)
                .await
        }
    }
}

pub struct Service {
    #[cfg(unix)]
    owner: u32,
    #[cfg(windows)]
    owner: String,
    #[cfg(windows)]
    assistant: String,
    #[cfg(windows)]
    service: String,
    #[cfg(windows)]
    lock_root: std::path::PathBuf,
}
impl Service {
    #[cfg(unix)]
    pub fn new(owner: u32) -> io::Result<Self> {
        Ok(Self {
            owner: crate::framing::separate_uid(owner)?,
        })
    }
    #[cfg(windows)]
    pub fn new(owner: String, assistant: String) -> io::Result<Self> {
        let service = current_sid()?;
        if !is_account_sid(&owner)
            || !is_account_sid(&assistant)
            || owner == assistant
            || owner == service
            || assistant == service
        {
            return Err(denied());
        }
        Ok(Self {
            owner,
            assistant,
            service,
            lock_root: std::env::home_dir()
                .ok_or_else(denied)?
                .join(".zterminal-headless"),
        })
    }
    pub fn owner_id(&self) -> u32 {
        #[cfg(unix)]
        {
            self.owner
        }
        #[cfg(windows)]
        {
            OWNER
        }
    }

    #[cfg(windows)]
    pub fn catalog_binding(&self) -> String {
        format!(
            "service={};owner={};assistant={}",
            self.service, self.owner, self.assistant
        )
    }

    pub(crate) fn bind(&self, channel: Channel) -> io::Result<Listener> {
        #[cfg(unix)]
        {
            let uid = rustix::process::geteuid().as_raw();
            Ok(Listener {
                socket: tokio::net::UnixListener::bind(channel.path(uid))?,
                owner: self.owner,
                tasks: matches!(channel, Channel::Tasks),
            })
        }
        #[cfg(windows)]
        {
            let expected = if matches!(channel, Channel::Tasks) {
                &self.assistant
            } else {
                &self.owner
            };
            let path = channel.path(&self.service, &self.assistant);
            // One service per OS account, including during reassignment.
            // Do not rely on every Windows implementation enforcing
            // FILE_FLAG_FIRST_PIPE_INSTANCE for the same principal.
            use zterminal_platform::{security, windows as disk};
            let parent = security::create_private(&self.lock_root, false)?;
            let slot = self.lock_root.join(format!("{}.lock", channel.label()));
            let lock = match disk::open(&slot, true, true) {
                Ok(file) => file,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    disk::open(&slot, true, false)?
                }
                Err(e) => return Err(e),
            };
            security::verify_private(&lock)?;
            lock.try_lock()?;
            Ok(Listener {
                socket: crate::pipe::listen_at(path, Some(expected))?,
                _lock: (lock, parent),
                expected: expected.clone(),
                tasks: matches!(channel, Channel::Tasks),
            })
        }
    }
}

pub(crate) struct Listener {
    #[cfg(unix)]
    socket: tokio::net::UnixListener,
    #[cfg(unix)]
    owner: u32,
    #[cfg(windows)]
    socket: crate::pipe::Listener,
    #[cfg(windows)]
    _lock: (std::fs::File, std::fs::File),
    #[cfg(windows)]
    expected: String,
    tasks: bool,
}
impl Listener {
    pub(crate) async fn accept(&self) -> io::Result<Option<(Stream, u32)>> {
        #[cfg(unix)]
        {
            let (stream, _) = self.socket.accept().await?;
            let Ok(peer) = stream.peer_cred() else {
                return Ok(None);
            };
            let uid = peer.uid();
            if (uid == self.owner) == self.tasks || crate::framing::separate_uid(uid).is_err() {
                return Ok(None);
            }
            Ok(Some((stream, uid)))
        }
        #[cfg(windows)]
        {
            let mut stream = self.socket.accept().await?;
            let auth = crate::pipe::authenticate(&mut stream, &self.expected);
            if !matches!(
                tokio::time::timeout(std::time::Duration::from_secs(3), auth).await,
                Ok(Ok(()))
            ) {
                return Ok(None);
            }
            Ok(Some((stream, if self.tasks { ASSISTANT } else { OWNER })))
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[tokio::test]
    async fn roles_and_channels_are_disjoint_and_bound_to_the_catalog() {
        let me = current_sid().unwrap();
        let other = "S-1-5-21-6-7-8-921".to_owned();
        let agent = "S-1-5-21-6-7-8-922".to_owned();
        assert!(Service::new(me.clone(), agent.clone()).is_err());
        assert!(Service::new(other.clone(), me.clone()).is_err());
        assert!(Service::new(other.clone(), other.clone()).is_err());
        assert!(Service::new(other.clone(), "BA".into()).is_err());
        let temp = tempfile::tempdir().unwrap();
        let mut server = Service::new(other.clone(), agent.clone()).unwrap();
        server.lock_root = temp.path().join("private");
        let mut different = Service::new(agent.clone(), other.clone()).unwrap();
        different.lock_root = server.lock_root.clone();
        assert_ne!(server.catalog_binding(), different.catalog_binding());
        let _admin = server.bind(Channel::Admin).unwrap();
        let _tasks = server.bind(Channel::Tasks).unwrap();
        let _files = server.bind(Channel::Files).unwrap();
        let _terminal = server.bind(Channel::Terminal).unwrap();
        assert!(server.bind(Channel::Admin).is_err());
        assert!(different.bind(Channel::Tasks).is_err());
        drop(_admin);
        let _restarted = server.bind(Channel::Admin).unwrap();
        assert!(Endpoint::new(other.clone(), me.clone(), false).is_err());
        assert!(Endpoint::new(me.clone(), agent.clone(), true).is_err());
        let task = Endpoint::new(other, me, true).unwrap();
        assert!(task.connect(Channel::Admin).await.is_err());
        assert!(task.connect(Channel::Files).await.is_err());
        assert!(task.connect(Channel::Terminal).await.is_err());
    }
}
