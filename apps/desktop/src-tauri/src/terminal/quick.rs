//! Shared personal host catalog. Only public profile data crosses IPC. The
//! credentials, trust decisions and SSH transport stay on the native side.
pub mod bridge;
mod compat;
mod files;
pub mod model;
pub(crate) mod native;
pub(crate) mod password;
pub(crate) mod personal;
mod store;
#[cfg(all(test, any(target_os = "linux", windows)))]
mod tests;
use crate::vault;
#[cfg(all(test, any(target_os = "linux", windows)))]
pub(crate) use tests::database_tunnel_for_test;

use russh::{
    client::AuthResult,
    keys::{
        Certificate, PrivateKey, PrivateKeyWithHashAlg, decode_secret_key,
        ssh_key::{LineEnding, certificate::CertType},
    },
};
use serde::{Deserialize, Serialize};
use std::{net::IpAddr, sync::Arc, time::Duration};
use tokio::time::timeout;
use zeroize::Zeroize;
use zterminal_protocol::{
    owner::MAX_SECRET,
    terminal::{ConnectStage, Target},
};
use zterminal_ssh::{Connection, Error, connect, inspect, parse_pin};

const NETWORK_LIMIT: Duration = Duration::from_secs(15);
const INVALID: &str = "invalid_credential";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Method {
    Password,
    Key,
    Certificate,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    alias: String,
    address: String,
    port: u16,
    login: String,
    method: Method,
    environment: String,
}

pub(super) fn history_scope(window: &tauri::WebviewWindow, target: &Target) -> Result<String> {
    let book = store::open(window)?;
    let host = &book.record(target)?.host;
    if host.fingerprint.is_empty() {
        return Err("not_trusted");
    }
    let p = &host.profile;
    Ok(super::history::scope_fields(
        &host.id,
        &p.login,
        &p.address,
        p.port,
        &host.fingerprint,
    ))
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Host {
    id: String,
    revision: String,
    profile: Profile,
    fingerprint: String,
}

impl Profile {
    fn same_identity(&self, other: &Self) -> bool {
        self.address == other.address
            && self.port == other.port
            && self.login == other.login
            && self.method == other.method
    }
    fn endpoint(&self) -> Result<(String, u16)> {
        let label = |s: &str| {
            !s.is_empty()
                && s.trim() == s
                && s.len() <= 96
                && !s.chars().any(|c| {
                    c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                })
        };
        if !label(&self.alias)
            || !label(&self.environment)
            || self.port == 0
            || !(1..=64).contains(&self.login.len())
            || !self
                .login
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        {
            return Err("invalid_profile");
        }
        let address = if let Ok(ip) = self.address.parse::<IpAddr>() {
            ip.to_string()
        } else {
            let name = self.address.strip_suffix('.').unwrap_or(&self.address);
            if self.address.len() > 253
                || name.split('.').any(|part| {
                    !(1..=63).contains(&part.len())
                        || part.starts_with('-')
                        || part.ends_with('-')
                        || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
            {
                return Err("invalid_profile");
            }
            name.to_ascii_lowercase()
        };
        Ok((address, self.port))
    }
    fn description(&self) -> String {
        format!(
            "{}\n{}@{}  ·  端口 {}",
            self.alias, self.login, self.address, self.port
        )
    }
}

// Serialized only inside the authenticated catalog, never as a command response.
#[derive(Serialize, Deserialize)]
struct Secret {
    value: String,
    certificate: Option<String>,
}
impl Drop for Secret {
    fn drop(&mut self) {
        self.value.zeroize();
        self.certificate.zeroize();
    }
}
impl Secret {
    fn password(value: String) -> Result<Self> {
        let input = zeroize::Zeroizing::new(value);
        let secret = Self {
            value: input.trim().to_owned(),
            certificate: None,
        };
        if secret.value.is_empty()
            || secret.value.len() > MAX_SECRET
            || secret.value.contains(['\r', '\n', '\0'])
        {
            return Err(INVALID);
        }
        Ok(secret)
    }
    fn key(key: &PrivateKey, certificate: Option<String>) -> Result<Self> {
        if let Some(raw) = &certificate {
            let cert = Certificate::from_openssh(raw.trim()).map_err(|_| "invalid_certificate")?;
            if cert.cert_type() != CertType::User
                || cert.public_key() != key.public_key().key_data()
            {
                return Err("invalid_certificate");
            }
        }
        let value = key
            .to_openssh(LineEnding::LF)
            .map_err(|_| INVALID)?
            .to_string();
        Ok(Self { value, certificate })
    }
    async fn authenticate(&self, profile: &Profile, connection: &mut Connection) -> Result<()> {
        let user = profile.login.as_str();
        if profile.method == Method::Password {
            return connection.password(user, &self.value).await;
        }
        let session = &mut connection.session;
        let key = decode_secret_key(&self.value, None).map_err(|_| INVALID)?;
        let hash = if key.algorithm().is_rsa() {
            session
                .best_supported_rsa_hash()
                .await
                .map_err(|_| "connection_failed")?
                .flatten()
        } else {
            None
        };
        let key = PrivateKeyWithHashAlg::new(Arc::new(key), hash);
        let result = match (&self.certificate, profile.method) {
            (Some(raw), Method::Certificate) => {
                let cert =
                    Certificate::from_openssh(raw.trim()).map_err(|_| "invalid_certificate")?;
                session.authenticate_openssh_cert(user, key, cert).await
            }
            (None, Method::Key) => session.authenticate_publickey(user, key).await,
            _ => return Err(INVALID),
        }
        .map_err(|_| "connection_failed")?;
        match result {
            AuthResult::Success => Ok(()),
            AuthResult::Failure {
                partial_success: true,
                ..
            } => Err("verification_required"),
            _ => Err("authentication_failed"),
        }
    }
}

fn code(error: Error) -> &'static str {
    match error {
        Error::HostKeyUnknown => "host_key_unknown",
        Error::HostKeyChanged => "host_key_changed",
        Error::AddressUnresolved => "address_unresolved",
        Error::ConnectionRefused => "connection_refused",
        Error::NetworkUnreachable => "network_unreachable",
        Error::TimedOut => "ssh_timeout",
        Error::AlgorithmMismatch => "algorithm_mismatch",
        Error::ConnectionFailed => "connection_failed",
        Error::HandshakeFailed => "handshake_failed",
        Error::HandshakeClosed => "handshake_closed",
        Error::HandshakeReset => "handshake_reset",
        Error::InvalidBanner => "invalid_banner",
        Error::KeyExchangeFailed => "key_exchange_failed",
        Error::InvalidSignature => "invalid_signature",
        Error::InvalidHostKey => "invalid_host_key",
        Error::ProtocolError => "ssh_protocol",
    }
}

// Keep the trust, catalog revision checks and deadlines in one place. An
// implementation receives credentials only after its handshake verifies the pin.
trait Transport: Sized {
    async fn inspect(profile: &Profile) -> Result<String>;
    async fn connect(profile: &Profile, pin: [u8; 32]) -> Result<Self>;
    async fn authenticate(&mut self, profile: &Profile, secret: &Secret) -> Result<()>;
}

impl Transport for Connection {
    async fn inspect(p: &Profile) -> Result<String> {
        inspect(&p.address, p.port).await.map_err(code)
    }
    async fn connect(p: &Profile, pin: [u8; 32]) -> Result<Self> {
        connect(&p.address, p.port, pin).await.map_err(code)
    }
    async fn authenticate(&mut self, profile: &Profile, secret: &Secret) -> Result<()> {
        secret.authenticate(profile, self).await
    }
}

async fn login<F: Future<Output = Result<()>>>(
    load: impl Fn() -> Result<store::Book>,
    target: &Target,
    progress: impl Fn(ConnectStage),
    confirm: impl FnOnce(Profile, String) -> F,
) -> Result<Connection> {
    login_with(load, target, progress, confirm).await
}

/// Obtain trust before authentication. Never trust a pin supplied by the UI.
/// Release the file lock across prompts, then re-check revision and endpoint
/// before using any credential. Both SSH and SFTP enter through here.
async fn login_with<C: Transport, F: Future<Output = Result<()>>>(
    load: impl Fn() -> Result<store::Book>,
    target: &Target,
    progress: impl Fn(ConnectStage),
    confirm: impl FnOnce(Profile, String) -> F,
) -> Result<C> {
    let host = load()?.record(target)?.host.clone();
    let p = &host.profile;
    let first = host.fingerprint.is_empty();
    let fingerprint = if first {
        progress(ConnectStage::CheckingHost);
        timeout(NETWORK_LIMIT, C::inspect(p))
            .await
            .map_err(|_| "ssh_timeout")??
    } else {
        host.fingerprint
    };
    if first {
        progress(ConnectStage::Confirming);
        confirm(p.clone(), fingerprint.clone()).await?;
    }
    let pin = parse_pin(&fingerprint).ok_or("host_key_unknown")?;
    progress(ConnectStage::Connecting);
    if first {
        load()?.trust(target, &fingerprint)?;
    }
    let mut connection = timeout(NETWORK_LIMIT, C::connect(p, pin))
        .await
        .map_err(|_| "ssh_timeout")??;
    let saved = load()?.take(target)?;
    if saved.host.fingerprint != fingerprint || !saved.host.profile.same_identity(p) {
        return Err("authorization_changed");
    }
    progress(ConnectStage::Authenticating);
    timeout(NETWORK_LIMIT, connection.authenticate(p, &saved.secret))
        .await
        .map_err(|_| "authentication_timeout")??;
    load()?.record(target)?;
    Ok(connection)
}

/// Bind an ephemeral loopback port for SQLx and the official backup clients.
/// Dropping the session aborts the listener and its outstanding channels.
async fn forward_database(
    connection: Connection,
    host: String,
    port: u16,
) -> Result<(u16, tokio::task::JoinHandle<()>)> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| "tunnel")?;
    let local = listener.local_addr().map_err(|_| "tunnel")?.port();
    let task = tokio::spawn(async move {
        // Capture the entire Connection. Moving just its public session field
        // would drop the socket guard here, before the first SQL connection.
        let transport = connection;
        let mut channels = tokio::task::JoinSet::new();
        while let Ok((mut stream, peer)) = listener.accept().await {
            while channels.try_join_next().is_some() {}
            if channels.len() >= 6 {
                continue;
            }
            let Ok(Ok(channel)) = timeout(
                NETWORK_LIMIT,
                transport.session.channel_open_direct_tcpip(
                    host.clone(),
                    port.into(),
                    "127.0.0.1",
                    peer.port().into(),
                ),
            )
            .await
            else {
                continue;
            };
            channels.spawn(async move {
                let mut tunnel = channel.into_stream();
                let _ = tokio::io::copy_bidirectional(&mut stream, &mut tunnel).await;
            });
        }
    });
    Ok((local, task))
}
