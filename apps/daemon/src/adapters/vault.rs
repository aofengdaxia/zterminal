//! Per-target credential encryption. Only sealed records may be serialized.
//! No path, export operation, generic signature operation or agent socket.
use ring::{
    aead::{Aad, CHACHA20_POLY1305, LessSafeKey, Nonce, UnboundKey},
    digest::{self, SHA256},
    rand::{SecureRandom, SystemRandom},
};
use russh::keys::{Algorithm, PrivateKey};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc};
use zeroize::Zeroizing;
use zterminal_core::TrustedHost;

use super::Failure;

pub type Master = Zeroizing<[u8; 32]>;
pub type Bytes = Zeroizing<Vec<u8>>;

pub use zterminal_protocol::owner::Method;

pub enum Credential {
    Key(Arc<PrivateKey>),
    Password(Bytes),
}

impl Credential {
    fn parse(method: Method, bytes: Bytes) -> Result<Self, Failure> {
        match method {
            Method::Ed25519 => {
                let key =
                    PrivateKey::from_openssh(&bytes).map_err(|_| Failure::InvalidCredential)?;
                if key.algorithm() != Algorithm::Ed25519 || key.is_encrypted() {
                    return Err(Failure::InvalidCredential);
                }
                Ok(Self::Key(Arc::new(key)))
            }
            Method::Password => {
                if bytes.is_empty() || bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
                    return Err(Failure::InvalidCredential);
                }
                Ok(Self::Password(bytes))
            }
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    method: Method,
    nonce: [u8; 12],
    ciphertext: Vec<u8>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Vault {
    #[serde(skip)]
    master: Option<Master>,
    #[serde(skip)]
    verifier: Option<digest::Digest>,
    records: BTreeMap<String, Sealed>,
}

// Alias is deliberately excluded. Host labels are validated to exclude NUL.
fn binding(target: &TrustedHost, method: Method) -> Aad<Vec<u8>> {
    let h = &target.host;
    let mut bytes = format!(
        "zt-ssh-v1\0{}\0{}\0{}\0{}\0{}\0",
        h.id, h.address, h.port, h.login, h.environment
    )
    .into_bytes();
    bytes.extend_from_slice(&target.fingerprint);
    bytes.push(match method {
        Method::Ed25519 => 1,
        Method::Password => 2,
    });
    Aad::from(bytes)
}

impl Vault {
    /// The key source supplies 32 random bytes, never a human password.
    pub fn unlock(&mut self, master: Master) -> bool {
        self.lock();
        let verifier = digest::digest(&SHA256, master.as_ref());
        if self
            .verifier
            .is_some_and(|known| known.as_ref() != verifier.as_ref())
        {
            return false;
        }
        self.verifier = Some(verifier);
        self.master = Some(master);
        true
    }

    pub fn lock(&mut self) {
        self.master = None;
    }

    pub fn forget(&mut self, id: &str) {
        self.records.remove(id);
    }

    fn key(&self) -> Result<LessSafeKey, Failure> {
        let master = self.master.as_ref().ok_or(Failure::CredentialLocked)?;
        UnboundKey::new(&CHACHA20_POLY1305, master.as_ref())
            .map(LessSafeKey::new)
            .map_err(|_| Failure::InvalidCredential)
    }

    pub fn ready(&self, id: &str) -> Result<(), Failure> {
        if self.master.is_none() {
            return Err(Failure::CredentialLocked);
        }
        if !self.records.contains_key(id) {
            return Err(Failure::CredentialMissing);
        }
        Ok(())
    }

    pub fn store(
        &mut self,
        target: &TrustedHost,
        method: Method,
        mut bytes: Bytes,
    ) -> Result<(), Failure> {
        let key = self.key()?;
        // Reject malformed replacements without losing the previous working record.
        Credential::parse(method, bytes.clone())?;
        let mut nonce = [0; 12];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| Failure::InvalidCredential)?;
        let tag = key
            .seal_in_place_separate_tag(
                Nonce::assume_unique_for_key(nonce),
                binding(target, method),
                &mut bytes,
            )
            .map_err(|_| Failure::InvalidCredential)?;
        bytes.extend_from_slice(tag.as_ref());
        self.records.insert(
            target.host.id.clone(),
            Sealed {
                method,
                nonce,
                ciphertext: std::mem::take(&mut bytes),
            },
        );
        Ok(())
    }

    /// Called only after the SSH library has verified the host and completed KEX.
    pub fn open(&self, target: &TrustedHost) -> Result<Credential, Failure> {
        let key = self.key()?;
        let record = self
            .records
            .get(&target.host.id)
            .ok_or(Failure::CredentialMissing)?;
        let mut bytes = Zeroizing::new(record.ciphertext.clone());
        let length = key
            .open_in_place(
                Nonce::assume_unique_for_key(record.nonce),
                binding(target, record.method),
                &mut bytes,
            )
            .map_err(|_| Failure::InvalidCredential)?
            .len();
        bytes.truncate(length);
        Credential::parse(record.method, bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zterminal_core::Host;

    #[test]
    fn sealed_record_is_bound_to_the_endpoint_and_detects_tampering() {
        let mut target = TrustedHost {
            host: Host {
                id: "demo".into(),
                alias: "dev".into(),
                environment: "test".into(),
                address: "127.0.0.1".into(),
                port: 2222,
                login: "tester".into(),
            },
            fingerprint: [1; 32],
        };
        let mut vault = Vault::default();
        let mut master = Master::default();
        SystemRandom::new().fill(master.as_mut()).unwrap();
        assert!(vault.unlock(master.clone()));
        let sample = Zeroizing::new(b"simulated-value".to_vec());
        vault
            .store(&target, Method::Password, sample.clone())
            .unwrap();
        assert!(
            !vault.records["demo"]
                .ciphertext
                .windows(sample.len())
                .any(|s| s == sample.as_slice())
        );
        vault.lock();
        assert!(matches!(
            vault.open(&target),
            Err(Failure::CredentialLocked)
        ));
        assert!(!vault.unlock(Master::default()));
        assert!(vault.unlock(master));
        target.host.alias = "renamed".into();
        assert!(matches!(vault.open(&target),Ok(Credential::Password(secret)) if secret==sample));
        target.host.port += 1;
        assert!(matches!(
            vault.open(&target),
            Err(Failure::InvalidCredential)
        ));
        target.host.port -= 1;
        target.fingerprint = [2; 32];
        assert!(vault.open(&target).is_err());
        target.fingerprint = [1; 32];
        vault.records.get_mut("demo").unwrap().ciphertext[0] ^= 1;
        assert!(vault.open(&target).is_err());
    }
}
