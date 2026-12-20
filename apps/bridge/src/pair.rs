//! Pair keys are issued by the separate local broker account and accepted
//! by one restricted SSH login. No key input, SSH agent or desktop store.
use super::bridge::{Result, uid};

use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use russh::keys::{Algorithm, PrivateKey};
use std::{
    fs::{DirBuilder, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Arc,
};
use zeroize::Zeroizing;
use zterminal_protocol::executor::valid_name;

const INVALID: &str = "invalid_pair";
const STORAGE: &str = "private_storage_required";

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
    pub assistant_uid: u32,
    /// UID of zterminald on the Linux execution machine.
    #[cfg_attr(feature = "cli", arg(long))]
    pub service_uid: u32,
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
        || config.assistant_uid == uid()
        || [config.assistant_uid, config.service_uid]
            .iter()
            .any(|&n| n == 0 || n == u32::MAX)
    {
        return Err(INVALID);
    }
    Ok(())
}

pub fn owned_dir(path: &Path, mask: u32) -> Result<()> {
    let m = path.symlink_metadata().map_err(|_| STORAGE)?;
    if !path.is_absolute() || !m.is_dir() || m.uid() != uid() || m.mode() & mask != 0 {
        return Err(STORAGE);
    }
    Ok(())
}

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
    let f = OpenOptions::new()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(dir.join(name))
        .map_err(|_| STORAGE)?;
    let m = f.metadata().map_err(|_| STORAGE)?;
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
        rustix::fs::renameat_with(
            rustix::fs::CWD,
            &dir,
            rustix::fs::CWD,
            &hidden,
            rustix::fs::RenameFlags::NOREPLACE,
        )
        .map_err(|_| STORAGE)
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
        Ok(format!(
            "restrict,command=\"/usr/local/bin/zterminal-bridge receive --name {} --service-uid {}\" {}",
            self.config.name, self.config.service_uid, key
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn sealed_pair_is_bound_to_configuration_and_never_replaced() {
        let d = tempfile::tempdir().unwrap();
        let config = || Config {
            name: "lab".into(),
            address: "executor.invalid".into(),
            port: 22,
            login: "assistant".into(),
            assistant_uid: uid() + 1,
            service_uid: 42,
            pin: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
        };
        let public = Pair::create(d.path(), config())
            .unwrap()
            .authorized_key()
            .unwrap();
        assert!(public.starts_with("restrict,command=\"/usr/local/bin/zterminal-bridge receive --name lab --service-uid 42\" ssh-ed25519 "));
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
