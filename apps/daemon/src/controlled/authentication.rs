//! State shared with discovery, plus two supervisor-only streams. Credential
//! bytes never pass through the control protocol or the public IPC decoder.
use super::Provision;
use crate::adapters::{
    Failure, ssh,
    vault::{Bytes, Master, Vault},
};
use serde::{Deserialize, Serialize};
use std::{
    io,
    os::unix::net::UnixStream,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{io::AsyncReadExt, sync::watch};
use zterminal_core::{AccessError, Inventory};
use zterminal_protocol::Permission;

#[derive(Default)]
pub(super) struct State {
    pub inventory: Inventory,
    vault: Vault,
    changed: watch::Sender<()>,
}

pub(super) struct Controller {
    state: Arc<Mutex<State>>,
    secrets: Option<tokio::sync::Mutex<tokio::net::UnixStream>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Verify {
    host_id: String,
    permission: Permission,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Outcome {
    Authenticated,
    Rejected(Failure),
}

fn now() -> Result<Duration, Failure> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Failure::AccessDenied)
}

impl Controller {
    pub fn new(state: Arc<Mutex<State>>, secrets: Option<UnixStream>) -> io::Result<Self> {
        let secrets = secrets
            .map(tokio::net::UnixStream::from_std)
            .transpose()?
            .map(tokio::sync::Mutex::new);
        Ok(Self { state, secrets })
    }

    pub async fn apply(&self, change: Provision) -> io::Result<bool> {
        // Read the entire bounded payload first. EOF, a bad length or a partial
        // transfer invalidates this instance instead of desynchronizing secrets.
        let mut master = Master::default();
        let mut payload = Bytes::default();
        if let Some(pipe) = &self.secrets {
            match &change {
                Provision::Unlock => {
                    pipe.lock().await.read_exact(master.as_mut()).await?;
                }
                Provision::Store { length, .. } => {
                    if !(1..=16384).contains(length) {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    payload.resize(*length, 0);
                    pipe.lock().await.read_exact(&mut payload).await?;
                }
                _ => {}
            }
        }
        let mut state = self.state.lock().map_err(|_| io::ErrorKind::Other)?;
        let State {
            inventory,
            vault,
            changed,
        } = &mut *state;
        let ok = match change {
            Provision::PutHost { host } => {
                let id = host.id.clone();
                let inserted = inventory.put(host);
                if inserted && inventory.trusted_host(&id).is_none() {
                    vault.forget(&id)
                }
                inserted
            }
            Provision::SetGrant {
                principal,
                host_id,
                permissions,
                expires_at,
            } => inventory.set_grant(&host_id, principal, permissions, expires_at),
            _ if self.secrets.is_none() => false,
            Provision::PinHost {
                host_id,
                fingerprint,
            } => {
                let Some(pin) = ssh::parse_pin(&fingerprint) else {
                    return Ok(false);
                };
                if inventory
                    .trusted_host(&host_id)
                    .is_some_and(|old| old.fingerprint != pin)
                {
                    vault.forget(&host_id);
                }
                inventory.pin(&host_id, pin)
            }
            Provision::Lock => {
                vault.lock();
                true
            }
            Provision::Unlock => vault.unlock(master),
            Provision::Store {
                host_id, method, ..
            } => inventory
                .trusted_host(&host_id)
                .is_some_and(|target| vault.store(&target, method, payload).is_ok()),
        };
        // A conservative fence for the single in-flight pilot connection.
        // This also covers locking, a failed unlock and revoke-then-restore.
        changed.send_replace(());
        Ok(ok)
    }

    pub async fn verify(&self, principal: &str, request: Verify) -> io::Result<Outcome> {
        let host = request.host_id.as_str();
        match self.authenticate(principal, &request).await {
            Ok(()) => {
                eprintln!("ssh_verify caller={principal} host={host} result=authenticated");
                Ok(Outcome::Authenticated)
            }
            Err(reason) => {
                // Never echo unrecognized request labels into the audit stream.
                let host = if matches!(reason, Failure::AccessDenied) {
                    "redacted"
                } else {
                    host
                };
                eprintln!("ssh_verify caller={principal} host={host} result={reason:?}");
                Ok(Outcome::Rejected(reason))
            }
        }
    }

    async fn authenticate(&self, principal: &str, request: &Verify) -> Result<(), Failure> {
        let (target, expires_at, mut changed) = {
            let state = self.state.lock().map_err(|_| Failure::AccessDenied)?;
            let (target, expires_at) = state
                .inventory
                .authorize(
                    &request.host_id,
                    principal,
                    &request.permission,
                    now()?.as_secs(),
                )
                .map_err(|e| match e {
                    AccessError::Denied => Failure::AccessDenied,
                    AccessError::Untrusted => Failure::HostKeyUnknown,
                })?;
            state.vault.ready(&request.host_id)?;
            (target, expires_at, state.changed.subscribe())
        };
        let until_expiry = Duration::from_secs(expires_at)
            .checked_sub(now()?)
            .ok_or(Failure::AccessDenied)?;
        let release = || {
            let state = self.state.lock().map_err(|_| Failure::AccessDenied)?;
            state
                .inventory
                .authorize(
                    &request.host_id,
                    principal,
                    &request.permission,
                    now()?.as_secs(),
                )
                .map_err(|_| Failure::AccessDenied)?;
            state.vault.open(&target)
        };
        tokio::select! {
            biased;
            _=changed.changed()=>Err(Failure::AuthorizationChanged),
            _=tokio::time::sleep(until_expiry)=>Err(Failure::AccessDenied),
            _=tokio::time::sleep(Duration::from_secs(2))=>Err(Failure::Timeout),
            result=ssh::verify(&target,release)=>result,
        }
    }
}
