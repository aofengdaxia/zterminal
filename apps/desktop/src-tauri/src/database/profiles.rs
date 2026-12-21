//! Only Profile (never Record) is exposed to the renderer.
use super::{Engine, Error, Result};
use crate::vault::Vault;
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use std::{io::Read, path::Path};
use zeroize::{Zeroize, Zeroizing};

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tunnel {
    pub host_id: String,
    pub revision: String,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Environment {
    Development,
    Test,
    Production,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<Environment>,
    pub name: String,
    pub engine: Engine,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub user: String,
    pub tls: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub custom_ca: bool,
    pub tunnel: Option<Tunnel>,
}

pub fn valid_label(s: &str) -> bool {
    !s.trim().is_empty()
        && s.len() <= 255
        && !s
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}

impl Profile {
    pub fn validate(&self) -> Result<()> {
        if !valid_label(&self.name)
            || !valid_label(&self.host)
            || self.port == 0
            || !valid_label(&self.user)
            || !valid_label(&self.database)
            || self.database.contains('=')
            || self.database.starts_with('-')
            || self.database.contains("://")
            || !self
                .host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-_:".contains(&b))
            || self.host.starts_with('-')
            || (self.custom_ca && !self.tls)
            || (self.tunnel.is_some() && (self.tls || !cfg!(target_os = "macos")))
        {
            return Err("请检查名称、地址、端口、数据库、账号及隧道设置。".into());
        }
        Ok(())
    }
    pub fn display(&self) -> String {
        format!(
            "{}{} · {} · {}@{}:{} / {}",
            match self.environment {
                Some(Environment::Production) => "【生产】",
                Some(Environment::Test) => "【测试】",
                Some(Environment::Development) => "【开发】",
                None => "",
            },
            self.name,
            if self.engine.pg() {
                "PostgreSQL"
            } else {
                "MySQL"
            },
            self.user,
            if self.host.contains(':') {
                format!("[{}]", self.host)
            } else {
                self.host.clone()
            },
            self.port,
            self.database
        )
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Saved {
    pub id: String,
    pub profile: Profile,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Record {
    pub saved: Saved,
    #[serde(flatten)]
    pub credentials: Credentials,
}

// Only the encrypted store and native database clients see these fields.
// Flattening preserves the existing password field in connections.v1.
#[derive(Serialize, Deserialize, Clone)]
pub struct Credentials {
    pub password: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ca_pem: Option<String>,
}
impl Credentials {
    pub fn check(&self, profile: &Profile) -> Result<()> {
        if profile.custom_ca != self.ca_pem.is_some() || (profile.custom_ca && !profile.tls) {
            return Err("连接的 CA 配置不完整，请重新选择证书。".into());
        }
        Ok(())
    }
}
impl Drop for Credentials {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

const FILE: &str = "connections.v1";
const CONTEXT: &[u8] = b"zterminal/database/connections/v1";
const INVALID: &str = "数据库连接配置或本地密钥不可用，原文件已保留。";
fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new().fill(&mut bytes).map_err(|_| INVALID)?;
    Ok(bytes)
}
pub fn id() -> Result<String> {
    Ok(format!("{:032x}", u128::from_be_bytes(random()?)))
}

pub struct Store {
    vault: Vault,
    key: aead::LessSafeKey,
    pub records: Vec<Record>,
}

impl Store {
    pub fn load(base: &Path) -> Result<Self> {
        let vault = Vault::open(base).map_err(|_| INVALID)?;
        let existing = vault.read(FILE).map_err(|_| INVALID)?;
        let master = vault.master(existing.is_none()).map_err(|_| INVALID)?;
        let key = aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, &*master).map_err(|_| INVALID)?,
        );
        let mut records = Vec::new();
        if let Some(f) = existing {
            let mut data = Zeroizing::new(Vec::new());
            f.take(1024 * 1024 + 1)
                .read_to_end(&mut data)
                .map_err(|_| INVALID)?;
            if data.len() < 28 || data.len() > 1024 * 1024 {
                return Err(INVALID.into());
            }
            let (nonce, body) = data.split_at_mut(12);
            let plain = key
                .open_in_place(
                    aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| INVALID)?,
                    aead::Aad::from(CONTEXT),
                    body,
                )
                .map_err(|_| INVALID)?;
            records = serde_json::from_slice(plain).map_err(|_| INVALID)?;
        }
        Ok(Self {
            vault,
            key,
            records,
        })
    }
    pub fn get(&self, id: &str) -> Result<&Record> {
        self.records
            .iter()
            .find(|r| r.saved.id == id)
            .ok_or_else(|| Error::from("该连接已被删除，请刷新。"))
    }
    // A fresh id prevents a stale editor from overwriting a later revision.
    pub fn remember(&mut self, record: &Record, replace: Option<&str>) -> Result<()> {
        if let Some(id) = replace {
            let prev = self
                .records
                .iter_mut()
                .find(|item| item.saved.id == id)
                .ok_or("原连接已更改或移除，请刷新连接列表。")?;
            *prev = record.clone();
        } else {
            self.records.push(record.clone());
        }
        self.persist()
    }
    pub fn persist(&self) -> Result<()> {
        let mut bytes = Zeroizing::new(serde_json::to_vec(&self.records).map_err(|_| INVALID)?);
        if self.records.len() > 128 || bytes.len() + 28 > 1024 * 1024 {
            return Err("保存的连接过多。".into());
        }
        let nonce = random::<12>()?;
        self.key
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(CONTEXT),
                &mut *bytes,
            )
            .map_err(|_| INVALID)?;
        let mut encrypted = nonce.to_vec();
        encrypted.extend_from_slice(&bytes);
        self.vault
            .replace(FILE, &encrypted)
            .map_err(|_| INVALID.into())
    }
}
