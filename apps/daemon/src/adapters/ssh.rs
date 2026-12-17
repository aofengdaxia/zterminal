//! Each job owns a fresh authenticated connection. Owner login tests open no channels.
use super::{Failure, vault::Credential};
use russh::{
    client::{self, AuthResult},
    keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate, ssh_key::Fingerprint},
};
use std::{
    net::{IpAddr, Shutdown, TcpStream},
    sync::{Arc, OnceLock},
};
use zterminal_core::TrustedHost;

pub fn parse_pin(text: &str) -> Option<[u8; 32]> {
    match text.parse::<Fingerprint>().ok()? {
        Fingerprint::Sha256(bytes) => Some(bytes),
        _ => None,
    }
}

struct Pinned {
    expected: Option<[u8; 32]>,
    observed: Arc<OnceLock<Fingerprint>>,
}

impl client::Handler for Pinned {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        value: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = value else {
            return Ok(false);
        };
        let fingerprint = key.fingerprint(HashAlg::Sha256);
        if self
            .expected
            .is_some_and(|pin| fingerprint != Fingerprint::Sha256(pin))
        {
            return Ok(false);
        }
        Ok(self.observed.set(fingerprint).is_ok())
    }
}

// russh drives the connection in a background task. Cancellation of the outer
// future on lock, expiry, timeout or revocation must close the actual TCP stream.
struct CloseOnDrop(TcpStream);
impl Drop for CloseOnDrop {
    fn drop(&mut self) {
        let _ = self.0.shutdown(Shutdown::Both);
    }
}

fn loopback(address: &str) -> Result<IpAddr, Failure> {
    address
        .parse::<IpAddr>()
        .ok()
        .filter(IpAddr::is_loopback)
        .ok_or(Failure::TargetNotAllowed)
}

pub async fn verify(
    target: &TrustedHost,
    release: impl FnOnce() -> Result<Credential, Failure>,
) -> Result<(), Failure> {
    loopback(&target.host.address)?;
    verify_owner(target, release).await
}

struct Connection {
    session: client::Handle<Pinned>,
    fingerprint: String,
    _guard: CloseOnDrop,
}

async fn handshake(
    address: &str,
    port: u16,
    expected: Option<[u8; 32]>,
) -> Result<Connection, Failure> {
    let socket = tokio::net::TcpStream::connect((address, port))
        .await
        .and_then(|s| s.into_std())
        .map_err(|_| Failure::ConnectionFailed)?;
    let _guard = CloseOnDrop(socket.try_clone().map_err(|_| Failure::ConnectionFailed)?);
    let stream = tokio::net::TcpStream::from_std(socket).map_err(|_| Failure::ConnectionFailed)?;
    let observed = Arc::new(OnceLock::new());
    let handler = Pinned {
        expected,
        observed: observed.clone(),
    };
    // A healthy command can be silent for its entire run. Callers cap login
    // and total operation time independently of packet activity.
    let config = client::Config::default();
    let session = client::connect_stream(Arc::new(config), stream, handler)
        .await
        .map_err(|e| match e {
            russh::Error::UnknownKey => Failure::HostKeyChanged,
            _ => Failure::HandshakeFailed,
        })?;
    let fingerprint = observed.get().ok_or(Failure::HostKeyUnknown)?.to_string();
    Ok(Connection {
        session,
        fingerprint,
        _guard,
    })
}

/// The untrusted connection is dropped here. It cannot be used for authentication.
pub async fn inspect(address: &str, port: u16) -> Result<String, Failure> {
    Ok(handshake(address, port, None).await?.fingerprint)
}

pub async fn verify_owner(
    target: &TrustedHost,
    release: impl FnOnce() -> Result<Credential, Failure>,
) -> Result<(), Failure> {
    let connection = authenticate(target, release).await?;
    let _ = connection
        .session
        .disconnect(russh::Disconnect::ByApplication, "", "")
        .await;
    Ok(())
}

async fn authenticate(
    target: &TrustedHost,
    release: impl FnOnce() -> Result<Credential, Failure>,
) -> Result<Connection, Failure> {
    let mut connection = handshake(
        &target.host.address,
        target.host.port,
        Some(target.fingerprint),
    )
    .await?;
    let session = &mut connection.session;
    // The authenticated handshake has completed. Only now recheck the grant,
    // decrypt the one credential and submit a single authentication method.
    let user = target.host.login.as_str();
    let result = match release()? {
        Credential::Key(key) => {
            session
                .authenticate_publickey(user, PrivateKeyWithHashAlg::new(key, None))
                .await
        }
        Credential::Password(secret) => {
            let password = std::str::from_utf8(&secret).map_err(|_| Failure::InvalidCredential)?;
            session.authenticate_password(user, password).await
        }
    }
    .map_err(|_| Failure::ConnectionFailed)?;
    match result {
        AuthResult::Success => Ok(connection),
        AuthResult::Failure {
            partial_success: true,
            ..
        } => Err(Failure::VerificationRequired),
        AuthResult::Failure { .. } => Err(Failure::AuthenticationFailed),
    }
}

pub mod jobs;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pilot_only_accepts_numeric_loopback_endpoints() {
        for address in [
            "localhost",
            "orders.invalid",
            "192.0.2.1",
            "::ffff:192.0.2.1",
            "0.0.0.0",
            "::",
        ] {
            assert!(matches!(loopback(address), Err(Failure::TargetNotAllowed)));
        }
        assert!(loopback("127.0.0.1").is_ok());
        assert!(loopback("::1").is_ok());
    }
}
