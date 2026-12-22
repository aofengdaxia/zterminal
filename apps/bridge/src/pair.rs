//! Pair keys are issued by the separate local broker account and accepted
//! by one restricted SSH login. No key input, SSH agent or desktop store.
use super::{LocalId, Result, principal};
#[cfg(unix)]
use crate::uid;
#[cfg(unix)]
use std::{
    fs::{DirBuilder, File, OpenOptions},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
};
#[cfg(windows)]
use zterminal_platform::{security, windows as disk, windows_component};

use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use russh::keys::{Algorithm, PrivateKey};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use zeroize::Zeroizing;
use zterminal_protocol::executor::valid_name;

const INVALID: &str = "invalid_pair";
const STORAGE: &str = "private_storage_required";

/// Preserve the numeric representation in existing Linux pair records.
/// The service identifier pins the receiver's local IPC endpoint.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum ServiceIdentity {
    Linux(u32),
    Windows(String),
}

impl ServiceIdentity {
    pub fn valid(&self) -> bool {
        match self {
            Self::Linux(uid) => !matches!(*uid, 0 | u32::MAX),
            Self::Windows(sid) => zterminal_platform::is_account_sid(sid),
        }
    }
}

impl std::fmt::Display for ServiceIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Linux(uid) => write!(f, "UID {uid}"),
            Self::Windows(sid) => write!(f, "SID {sid}"),
        }
    }
}

impl std::str::FromStr for ServiceIdentity {
    type Err = &'static str;
    fn from_str(s: &str) -> Result<Self> {
        let id = match s.parse::<u32>() {
            Ok(uid) if uid.to_string() == s => Self::Linux(uid),
            _ => Self::Windows(s.to_string()),
        };
        id.valid().then_some(id).ok_or(INVALID)
    }
}

#[cfg_attr(feature = "cli", derive(clap::Args))]
#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// A stable, non-secret identifier for this execution machine.
    #[cfg_attr(feature = "cli", arg(long))]
    pub name: String,
    #[cfg_attr(feature = "cli", arg(long))]
    pub address: String,
    #[cfg_attr(feature = "cli", arg(long, default_value_t = 22))]
    pub port: u16,
    /// A dedicated unprivileged login on the execution machine.
    #[cfg_attr(feature = "cli", arg(long))]
    pub login: String,
    /// SHA256 fingerprint verified out-of-band by the operator.
    #[cfg_attr(feature = "cli", arg(long))]
    pub pin: String,
    /// The only local OS user permitted to submit through this pair.
    #[cfg_attr(feature = "cli", arg(long))]
    #[cfg_attr(windows, serde(rename = "assistant_sid"))]
    #[cfg_attr(all(windows, feature = "cli"), arg(long = "assistant-account"))]
    pub assistant_uid: LocalId,
    /// UID (Linux) or SID (Windows) of zterminald on the execution machine.
    #[cfg_attr(feature = "cli", arg(long="service", visible_aliases=["service-uid","service-sid"],value_name="UID_OR_SID"))]
    pub service_uid: ServiceIdentity,
}

pub struct Pair {
    pub(crate) config: Config,
    pub(crate) key: Arc<PrivateKey>,
}

fn validate(config: &Config) -> Result<()> {
    if !valid_name(&config.name)
        || config.port == 0
        || config.address.is_empty()
        || config.address.len() > 253
        || config
            .address
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
        || !valid_name(&config.login)
        || config.login == "root"
        || zterminal_ssh::parse_pin(&config.pin).is_none()
        || config.assistant_uid == principal()?
        || !config.service_uid.valid()
    {
        return Err(INVALID);
    }
    #[cfg(unix)]
    if matches!(config.assistant_uid, 0 | u32::MAX) {
        return Err(INVALID);
    }
    #[cfg(windows)]
    if !security::is_account_sid(&config.assistant_uid) || !windows_component(&config.name) {
        return Err(INVALID);
    }
    Ok(())
}

#[cfg(windows)]
fn owned_dir(path: &Path, mask: u32) -> Result<()> {
    if mask == 0o022 {
        disk::checked(path).map_err(|_| STORAGE)?;
        if !path.is_dir() {
            return Err(STORAGE);
        }
    } else {
        security::private_dir(path).map_err(|_| STORAGE)?;
    }
    Ok(())
}

#[cfg(unix)]
pub fn owned_dir(path: &Path, mask: u32) -> Result<()> {
    let m = path.symlink_metadata().map_err(|_| STORAGE)?;
    if !path.is_absolute() || !m.is_dir() || m.uid() != uid() || m.mode() & mask != 0 {
        return Err(STORAGE);
    }
    Ok(())
}

#[cfg(windows)]
fn directory(home: &Path, name: &str, create: bool) -> Result<PathBuf> {
    if !valid_name(name) || !windows_component(name) {
        return Err(INVALID);
    }
    let root = disk::checked(home)
        .map_err(|_| STORAGE)?
        .join(".zterminal-bridge");
    let dir = root.join(name);
    if create {
        let _guard = security::create_private(&root, false).map_err(|_| STORAGE)?;
        security::create_private(&dir, true).map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => "pair_already_exists",
            _ => STORAGE,
        })?;
    } else {
        let _guard = security::private_dir(&root).map_err(|_| STORAGE)?;
        security::private_dir(&dir).map_err(|_| STORAGE)?;
    }
    Ok(dir)
}

#[cfg(unix)]
fn directory(home: &Path, name: &str, create: bool) -> Result<PathBuf> {
    if !valid_name(name) {
        return Err(INVALID);
    }
    owned_dir(home, 0o022)?;
    let root = home.join(".zterminal-bridge");
    if create {
        match DirBuilder::new().mode(0o700).create(&root) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            _ => return Err(STORAGE),
        }
    }
    owned_dir(&root, 0o077)?;
    let dir = root.join(name);
    if create {
        DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => "pair_already_exists",
                _ => STORAGE,
            })?;
    }
    owned_dir(&dir, 0o077)?;
    Ok(dir)
}
fn save(dir: &Path, name: &str, data: &[u8]) -> Result<()> {
    #[cfg(windows)]
    let mut f = {
        let f = disk::open(&dir.join(name), true, true).map_err(|_| STORAGE)?;
        security::verify_private(&f).map_err(|_| STORAGE)?;
        f
    };
    #[cfg(unix)]
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(dir.join(name))
        .map_err(|_| STORAGE)?;
    f.write_all(data)
        .and_then(|_| f.sync_all())
        .map_err(|_| STORAGE)
}
fn load(dir: &Path, name: &str) -> Result<Zeroizing<Vec<u8>>> {
    #[cfg(windows)]
    let f = {
        let f = disk::open(&dir.join(name), false, false).map_err(|_| STORAGE)?;
        security::verify_private(&f).map_err(|_| STORAGE)?;
        f
    };
    #[cfg(unix)]
    let f = OpenOptions::new()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(dir.join(name))
        .map_err(|_| STORAGE)?;
    #[cfg(unix)]
    let m = f.metadata().map_err(|_| STORAGE)?;
    #[cfg(unix)]
    if !m.is_file() || m.nlink() != 1 || m.uid() != uid() || m.mode() & 0o7777 != 0o600 {
        return Err(STORAGE);
    }
    let mut data = Zeroizing::new(vec![]);
    f.take(8193).read_to_end(&mut data).map_err(|_| STORAGE)?;
    if data.len() > 8192 {
        return Err(STORAGE);
    }
    Ok(data)
}

fn cipher(key: &[u8]) -> Result<aead::LessSafeKey> {
    aead::UnboundKey::new(&aead::AES_256_GCM, key)
        .map(aead::LessSafeKey::new)
        .map_err(|_| INVALID)
}

impl Pair {
    /// Never trust directory entries as pairing data. Call open for each
    /// selected name so a damaged record cannot be silently overwritten.
    pub fn names(home: &Path) -> Result<Vec<String>> {
        owned_dir(home, 0o022)?;
        let root = home.join(".zterminal-bridge");
        if !root.try_exists().map_err(|_| STORAGE)? {
            return Ok(vec![]);
        }
        owned_dir(&root, 0o077)?;
        let mut names = Vec::new();
        for entry in std::fs::read_dir(root).map_err(|_| STORAGE)? {
            let entry = entry.map_err(|_| STORAGE)?;
            if let Ok(name) = entry.file_name().into_string()
                && valid_name(&name)
                && entry.file_type().is_ok_and(|t| t.is_dir())
            {
                names.push(name);
            }
        }
        names.sort();
        Ok(names)
    }

    /// Move the sealed record aside; this cannot revoke the remote key.
    pub fn archive(&self, home: &Path) -> Result<()> {
        let dir = directory(home, &self.config.name, false)?;
        if Self::open(home, &self.config.name)?.authorized_key()? != self.authorized_key()? {
            return Err(INVALID);
        }
        let hidden = dir.with_file_name(format!(".disabled-{:032x}", rand::random::<u128>()));
        #[cfg(windows)]
        return disk::publish(&dir, &hidden).map_err(|_| STORAGE);
        #[cfg(unix)]
        rustix::fs::renameat_with(
            rustix::fs::CWD,
            &dir,
            rustix::fs::CWD,
            &hidden,
            rustix::fs::RenameFlags::NOREPLACE,
        )
        .map_err(|_| STORAGE)
    }

    #[cfg(windows)]
    pub(crate) fn lock_listener(&self, home: &Path) -> Result<std::fs::File> {
        let root = directory(home, &self.config.name, false)?;
        let path = root.join("listener.lock");
        let lock = match disk::open(&path, true, true) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                disk::open(&path, true, false).map_err(|_| STORAGE)?
            }
            _ => return Err(STORAGE),
        };
        security::verify_private(&lock).map_err(|_| STORAGE)?;
        lock.try_lock().map_err(|_| "bridge_socket_unavailable")?;
        if Self::open(home, &self.config.name)?.revision() != self.revision() {
            return Err("pair_changed");
        }
        Ok(lock)
    }

    pub fn revision(&self) -> String {
        self.key
            .public_key()
            .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
            .to_string()
    }
    pub fn config(&self) -> &Config {
        &self.config
    }

    pub fn create(home: &Path, config: Config) -> Result<Self> {
        validate(&config)?;
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).map_err(|_| INVALID)?;
        let mut secret = Zeroizing::new([0u8; 32]);
        let rng = SystemRandom::new();
        rng.fill(secret.as_mut()).map_err(|_| INVALID)?;
        let mut nonce = [0u8; 12];
        rng.fill(&mut nonce).map_err(|_| INVALID)?;
        let json = serde_json::to_vec(&config).map_err(|_| INVALID)?;
        let mut sealed = key.to_bytes().map_err(|_| INVALID)?;
        cipher(secret.as_ref())?
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(json.as_slice()),
                &mut *sealed,
            )
            .map_err(|_| INVALID)?;
        let dir = directory(home, &config.name, true)?;
        save(&dir, "master.key", secret.as_ref())?;
        save(
            &dir,
            "pair.v1",
            &[nonce.as_slice(), sealed.as_slice()].concat(),
        )?;
        save(&dir, "profile.json", &json)?;
        #[cfg(unix)]
        File::open(&dir)
            .and_then(|f| f.sync_all())
            .map_err(|_| STORAGE)?;
        Ok(Self {
            config,
            key: Arc::new(key),
        })
    }

    pub fn open(home: &Path, name: &str) -> Result<Self> {
        let dir = directory(home, name, false)?;
        let json = load(&dir, "profile.json")?;
        let config: Config = serde_json::from_slice(&json).map_err(|_| INVALID)?;
        validate(&config)?;
        if config.name != name {
            return Err(INVALID);
        }
        let secret = load(&dir, "master.key")?;
        let mut sealed = load(&dir, "pair.v1")?;
        let (nonce, data) = sealed.split_at_mut_checked(12).ok_or(INVALID)?;
        let key = cipher(&secret)?
            .open_in_place(
                aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| INVALID)?,
                aead::Aad::from(json.as_slice()),
                data,
            )
            .map_err(|_| INVALID)?;
        Ok(Self {
            config,
            key: Arc::new(PrivateKey::from_bytes(key).map_err(|_| INVALID)?),
        })
    }

    pub fn authorized_key(&self) -> Result<String> {
        let key = self.key.public_key().to_openssh().map_err(|_| INVALID)?;
        // Both paths must be installed and controlled by the administrator.
        // Do not resolve the program via the SSH login's PATH or working directory.
        let name = &self.config.name;
        if !valid_name(name) || !self.config.service_uid.valid() {
            return Err(INVALID);
        }
        let command = match &self.config.service_uid {
            ServiceIdentity::Linux(uid) => {
                format!("/usr/local/bin/zterminal-bridge receive --name {name} --service-uid {uid}")
            }
            ServiceIdentity::Windows(sid) => format!(
                "C:/ProgramData/zterminal/bin/zterminal-bridge.exe receive --name {name} --service-sid {sid}"
            ),
        };
        Ok(format!("restrict,command=\"{command}\" {key}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn restricted_receiver_selects_the_remote_os_and_refuses_ambiguous_accounts() {
        for invalid in [
            "0",
            "00017",
            "4294967295",
            "SYSTEM",
            "S-1-5-18",
            "S-1-5-21-1-2-3-4 & echo",
            "S-1-5-21-1-2-3-4\"",
            "S-1-5-21-01-2-3-4",
        ] {
            assert!(invalid.parse::<ServiceIdentity>().is_err());
        }
        let legacy: ServiceIdentity = serde_json::from_str("12001").unwrap();
        assert_eq!(serde_json::to_string(&legacy).unwrap(), "12001");
        assert!(legacy.valid());
        let sid = "S-1-5-21-1-2-3-1040";
        let service = sid.parse::<ServiceIdentity>().unwrap();
        assert!(service.valid());
        assert_eq!(
            serde_json::to_string(&service).unwrap(),
            format!("\"{sid}\"")
        );
    }
    #[test]
    fn sealed_pair_is_bound_to_configuration_and_never_replaced() {
        let d = tempfile::tempdir().unwrap();
        let config = || Config {
            name: "lab".into(),
            address: "executor.invalid".into(),
            port: 22,
            login: "assistant".into(),
            #[cfg(unix)]
            assistant_uid: uid() + 1,
            #[cfg(windows)]
            assistant_uid: "S-1-5-21-123-456-789-1001".into(),
            service_uid: ServiceIdentity::Linux(42),
            pin: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
        };
        let public = Pair::create(d.path(), config())
            .unwrap()
            .authorized_key()
            .unwrap();
        assert!(public.starts_with("restrict,command=\"/usr/local/bin/zterminal-bridge receive --name lab --service-uid 42\" ssh-ed25519 "));
        let mut windows_pair = Pair::open(d.path(), "lab").unwrap();
        windows_pair.config.service_uid = "S-1-5-21-1-2-3-1040".parse().unwrap();
        assert!(windows_pair.authorized_key().unwrap().starts_with(
            "restrict,command=\"C:/ProgramData/zterminal/bin/zterminal-bridge.exe receive --name lab --service-sid S-1-5-21-1-2-3-1040\" ssh-ed25519 "));
        windows_pair.config.service_uid = ServiceIdentity::Windows("bad".into());
        assert!(windows_pair.authorized_key().is_err());
        assert_eq!(Pair::names(d.path()).unwrap(), ["lab"]);
        assert!(Pair::create(d.path(), config()).is_err());
        assert_eq!(
            Pair::open(d.path(), "lab")
                .unwrap()
                .authorized_key()
                .unwrap(),
            public
        );
        let original = Pair::open(d.path(), "lab").unwrap();
        #[cfg(windows)]
        {
            let _lock = original.lock_listener(d.path()).unwrap();
            assert!(original.lock_listener(d.path()).is_err());
        }
        original.archive(d.path()).unwrap();
        assert!(Pair::names(d.path()).unwrap().is_empty());
        assert!(Pair::open(d.path(), "lab").is_err());
        let replacement = Pair::create(d.path(), config()).unwrap();
        assert_ne!(original.revision(), replacement.revision());
        assert!(original.archive(d.path()).is_err());
        assert_eq!(Pair::names(d.path()).unwrap(), ["lab"]);
        let dir = d.path().join(".zterminal-bridge/lab");
        let mut edited = config();
        edited.port = 2222;
        fs::write(
            dir.join("profile.json"),
            serde_json::to_vec(&edited).unwrap(),
        )
        .unwrap();
        assert!(Pair::open(d.path(), "lab").is_err());
        fs::remove_file(dir.join("master.key")).unwrap();
        assert!(Pair::open(d.path(), "lab").is_err());
        assert!(Pair::create(d.path(), config()).is_err());
        assert!(!dir.join("master.key").exists());
    }
}
