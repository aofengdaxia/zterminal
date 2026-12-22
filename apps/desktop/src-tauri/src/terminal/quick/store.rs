//! Only the public Host projection is ever returned to a WebView. The app
//! stores an authenticated, atomically replaced catalog under Application Support.
use super::{Host, Profile, Secret, vault::Vault};
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use std::{fs::File, io::Read, path::Path};
use zeroize::Zeroizing;
use zterminal_protocol::terminal::Target;

const MAX: u64 = 8 * 1024 * 1024;
const CONTEXT: &[u8] = b"zterminal/macos/hosts/v1";
pub(super) const ACCESS_FILE: &str = "assistant.v1";
const ACCESS_CONTEXT: &[u8] = b"zterminal/desktop/assistant/v1";
const MODEL_CONTEXT: &[u8] = b"zterminal/macos/model/v1";
pub(super) const MODEL_FILE: &str = "model.v1";
pub(super) const HOST_FILE: &str = "hosts.v1";
const CORRUPT: &str = "storage_corrupt";
const IO: &str = "storage_unavailable";
type Result<T> = std::result::Result<T, &'static str>;

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new().fill(&mut bytes).map_err(|_| IO)?;
    Ok(bytes)
}

pub fn id() -> Result<String> {
    Ok(format!("{:032x}", u128::from_be_bytes(random()?)))
}

#[derive(Serialize, Deserialize)]
pub struct Record {
    pub host: Host,
    pub secret: Secret,
}

// Only report the presence of the old application's encrypted files. Never
// open, modify or try to decrypt them with the new installation's local key.
pub(super) fn legacy(base: &Path, name: &str) -> bool {
    if base
        .join(super::vault::DIRECTORY)
        .join(name)
        .try_exists()
        .unwrap_or(true)
    {
        return false;
    }
    let old = base.join("ssh");
    old.symlink_metadata().is_ok_and(|m| m.is_dir())
        && old.join(name).symlink_metadata().is_ok_and(|m| m.is_file())
}

fn decrypt<T: serde::de::DeserializeOwned>(
    key: &aead::LessSafeKey,
    context: &[u8],
    f: File,
) -> Result<T> {
    let mut bytes = Zeroizing::new(Vec::new());
    f.take(MAX + 1).read_to_end(&mut bytes).map_err(|_| IO)?;
    if bytes.len() < 28 || bytes.len() as u64 > MAX {
        return Err(CORRUPT);
    }
    let (nonce, body) = bytes.split_at_mut(12);
    let data = key
        .open_in_place(
            aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| CORRUPT)?,
            aead::Aad::from(context),
            body,
        )
        .map_err(|_| CORRUPT)?;
    serde_json::from_slice(data).map_err(|_| CORRUPT)
}

pub struct Book {
    vault: Vault,
    key: aead::LessSafeKey,
    records: Vec<Record>,
}

impl Book {
    pub fn load(base: &Path) -> Result<Self> {
        let vault = Vault::open(base)?;
        let catalog = vault.read(HOST_FILE)?;
        let model = vault.read(MODEL_FILE)?;
        let master = vault
            .master(catalog.is_none() && model.is_none() && vault.read(ACCESS_FILE)?.is_none())?;
        let key = aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, &*master).map_err(|_| CORRUPT)?,
        );
        // If only a model exists, authenticate it before creating a catalog
        // with a valid-length but incorrect key.
        if catalog.is_none()
            && let Some(file) = model
        {
            decrypt::<serde::de::IgnoredAny>(&key, MODEL_CONTEXT, file)?;
        }
        let records = catalog
            .map(|f| decrypt(&key, CONTEXT, f))
            .transpose()?
            .unwrap_or_default();
        Ok(Self {
            vault,
            key,
            records,
        })
    }

    pub(super) fn assistant(&self) -> Result<Option<super::personal::Policy>> {
        self.vault
            .read(ACCESS_FILE)?
            .map(|f| decrypt(&self.key, ACCESS_CONTEXT, f))
            .transpose()
    }

    pub(super) fn save_assistant(&self, policy: &super::personal::Policy) -> Result<()> {
        self.seal(ACCESS_FILE, ACCESS_CONTEXT, policy)
    }

    fn persist(&self) -> Result<()> {
        self.seal(HOST_FILE, CONTEXT, &self.records)
    }

    pub(super) fn model<T: serde::de::DeserializeOwned>(&self) -> Result<Option<T>> {
        self.vault
            .read(MODEL_FILE)?
            .map(|f| decrypt(&self.key, MODEL_CONTEXT, f))
            .transpose()
    }

    pub(super) fn save_model(&self, value: &impl Serialize) -> Result<()> {
        self.model::<serde::de::IgnoredAny>()?;
        self.seal(MODEL_FILE, MODEL_CONTEXT, value)
    }

    fn seal(&self, file: &str, context: &[u8], value: &impl Serialize) -> Result<()> {
        let mut bytes = Zeroizing::new(serde_json::to_vec(value).map_err(|_| IO)?);
        if bytes.len() as u64 + 28 > MAX {
            return Err("capacity_reached");
        }
        let nonce = random::<12>()?;
        self.key
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(context),
                &mut *bytes,
            )
            .map_err(|_| IO)?;
        let mut encrypted = nonce.to_vec();
        encrypted.extend_from_slice(&bytes);
        self.vault.replace(file, &encrypted)
    }

    pub fn hosts(&self) -> Vec<Host> {
        self.records.iter().map(|r| r.host.clone()).collect()
    }
    pub(super) fn host_by_revision(&self, revision: &str) -> Option<&Host> {
        self.records
            .iter()
            .map(|r| &r.host)
            .find(|h| h.revision == revision)
    }
    pub fn record(&self, target: &Target) -> Result<&Record> {
        let record = self
            .records
            .iter()
            .find(|r| r.host.id == target.host_id)
            .ok_or("not_found")?;
        if record.host.revision != target.revision {
            return Err("authorization_changed");
        }
        Ok(record)
    }
    pub fn take(mut self, target: &Target) -> Result<Record> {
        self.record(target)?;
        let index = self
            .records
            .iter()
            .position(|r| r.host.id == target.host_id)
            .ok_or("not_found")?;
        Ok(self.records.swap_remove(index))
    }
    pub fn save(
        &mut self,
        old: Option<&Target>,
        profile: Profile,
        secret: Option<Secret>,
    ) -> Result<Host> {
        let endpoint = profile.endpoint()?;
        if self.records.iter().any(|r| {
            old.is_none_or(|t| t.host_id != r.host.id)
                && r.host.profile.alias.eq_ignore_ascii_case(&profile.alias)
        }) {
            return Err("duplicate_alias");
        }
        let mut fingerprint = String::new();
        let host_id = if let Some(t) = old {
            let prior = &self.record(t)?.host;
            if secret.is_none() && (!profile.same_identity(&prior.profile)) {
                return Err("invalid_credential");
            }
            prior.id.clone()
        } else {
            if self.records.len() >= 128 {
                return Err("capacity_reached");
            }
            // Linux's existing service hosts use 32 hex characters. Give
            // personal hosts a disjoint namespace. Never fall back from a
            // missing/revoked service identity to the personal catalog.
            #[cfg(any(target_os = "linux", windows))]
            let id = format!("personal-{}", id()?);
            #[cfg(not(any(target_os = "linux", windows)))]
            let id = id()?;
            id
        };
        for entry in &self.records {
            if entry.host.profile.endpoint()? == endpoint && !entry.host.fingerprint.is_empty() {
                fingerprint.clone_from(&entry.host.fingerprint);
            }
        }
        let host = Host {
            id: host_id,
            profile,
            revision: id()?,
            fingerprint,
        };
        if let Some(record) = self.records.iter_mut().find(|r| r.host.id == host.id) {
            record.host = host.clone();
            if let Some(secret) = secret {
                record.secret = secret
            }
        } else {
            self.records.push(Record {
                host: host.clone(),
                secret: secret.ok_or("invalid_credential")?,
            });
        }
        self.persist()?;
        Ok(host)
    }
    pub fn delete(&mut self, target: &Target) -> Result<()> {
        self.record(target)?;
        self.records.retain(|r| r.host.id != target.host_id);
        self.persist()
    }
    // A server key identifies an endpoint, independently of the login name.
    pub fn trust(&mut self, target: &Target, pin: &str) -> Result<()> {
        let endpoint = self.record(target)?.host.profile.endpoint()?;
        if zterminal_ssh::parse_pin(pin).is_none() {
            return Err("host_key_unknown");
        }
        for r in &mut self.records {
            if r.host.profile.endpoint()? == endpoint {
                if !r.host.fingerprint.is_empty() && r.host.fingerprint != pin {
                    return Err("host_key_changed");
                }
                r.host.fingerprint = pin.to_owned();
            }
        }
        self.persist()
    }
}

pub(super) fn base(window: &tauri::WebviewWindow) -> Result<std::path::PathBuf> {
    use tauri::Manager;
    crate::packaged(window)?;
    window.path().app_local_data_dir().map_err(|_| IO)
}

pub fn open(window: &tauri::WebviewWindow) -> Result<Book> {
    Book::load(&base(window)?)
}
