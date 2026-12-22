//! Each job owns a fresh authenticated connection. Owner login tests open no channels.
use super::{Failure, vault::Credential};
use russh::{client::AuthResult, keys::PrivateKeyWithHashAlg};
#[cfg(any(unix, test))]
use std::net::IpAddr;
use zterminal_core::TrustedHost;
use zterminal_ssh::Connection;
pub use zterminal_ssh::parse_pin;

impl From<zterminal_ssh::Error> for Failure {
    fn from(error: zterminal_ssh::Error) -> Self {
        use zterminal_ssh::Error;
        match error {
            // Preserve the existing private service and headless error vocabulary.
            Error::ConnectionFailed
            | Error::ConnectionRefused
            | Error::AddressUnresolved
            | Error::NetworkUnreachable => Self::ConnectionFailed,
            Error::TimedOut => Self::Timeout,
            Error::HandshakeFailed
            | Error::HandshakeClosed
            | Error::HandshakeReset
            | Error::InvalidBanner
            | Error::KeyExchangeFailed
            | Error::InvalidSignature
            | Error::InvalidHostKey
            | Error::ProtocolError
            | Error::AlgorithmMismatch => Self::HandshakeFailed,
            Error::HostKeyChanged => Self::HostKeyChanged,
            Error::HostKeyUnknown => Self::HostKeyUnknown,
        }
    }
}

pub async fn inspect(address: &str, port: u16) -> Result<String, Failure> {
    Ok(zterminal_ssh::inspect(address, port).await?)
}

#[cfg(any(unix, test))]
fn loopback(address: &str) -> Result<IpAddr, Failure> {
    address
        .parse::<IpAddr>()
        .ok()
        .filter(IpAddr::is_loopback)
        .ok_or(Failure::TargetNotAllowed)
}

#[cfg(unix)]
pub async fn verify(
    target: &TrustedHost,
    release: impl FnOnce() -> Result<Credential, Failure>,
) -> Result<(), Failure> {
    loopback(&target.host.address)?;
    verify_owner(target, release).await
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
    let mut connection =
        zterminal_ssh::connect(&target.host.address, target.host.port, target.fingerprint).await?;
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

pub mod files;
pub mod jobs;
pub mod terminal;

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
