//! Dedicated owner-service protocol. Never accepted by public or assistant IPC.
//! Credential bytes are carried separately and have no JSON representation.
use crate::tasks::{Grant, Rule};
use serde::{Deserialize, Serialize};

pub const MAX_SECRET: usize = 16384;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Method {
    Ed25519,
    Password,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub alias: String,
    pub address: String,
    pub port: u16,
    pub login: String,
    pub environment: String,
    pub method: Method,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SavedHost {
    pub id: String,
    pub profile: Profile,
    pub fingerprint: String,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum OwnerRequest {
    List,
    Grants {},
    Grant {
        uid: u32,
        host_id: String,
        scope: String,
        ttl_seconds: u64,
        timeout_seconds: u64,
        rule: Rule,
    },
    Revoke {
        grant_id: String,
    },
    Inspect {
        id: Option<String>,
        profile: Profile,
    },
    Confirm {
        token: String,
        fingerprint: String,
        length: usize,
    },
    Test {
        id: String,
    },
    Delete {
        id: String,
    },
}

impl OwnerRequest {
    pub fn secret_length(&self) -> Option<usize> {
        match self {
            Self::Confirm { length, .. } => (1..=MAX_SECRET).contains(length).then_some(*length),
            _ => Some(0),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum OwnerReply {
    Grants { grants: Vec<Grant> },
    Granted { grant: Grant },
    Revoked,
    Hosts { hosts: Vec<SavedHost> },
    Challenge { token: String, host: SavedHost },
    Saved { id: String },
    Verified,
    Deleted,
    Error { code: String },
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn owner_messages_do_not_accept_plaintext_or_assistant_fields() {
        for request in [
            r#"{"op":"confirm","token":"t","fingerprint":"f","length":1,"password":"x"}"#,
            r#"{"op":"test","id":"h1","principal":"owner"}"#,
            r#"{"op":"test","id":"h1","address":"other"}"#,
            r#"{"op":"sign"}"#,
        ] {
            assert!(serde_json::from_str::<OwnerRequest>(request).is_err())
        }
        assert!(
            serde_json::from_str::<crate::Request>(
                r#"{"protocol_version":1,"operation":"inspect"}"#
            )
            .is_err()
        );
        for length in [0, MAX_SECRET + 1] {
            assert_eq!(
                OwnerRequest::Confirm {
                    token: String::new(),
                    fingerprint: String::new(),
                    length
                }
                .secret_length(),
                None
            )
        }
    }
}
