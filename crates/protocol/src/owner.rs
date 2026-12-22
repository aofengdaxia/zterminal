//! Dedicated owner-service protocol. Never accepted by public or assistant IPC.
//! Credential bytes are carried separately and have no JSON representation.
use crate::{
    tasks::{Grant, Rule},
    terminal::Target,
};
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
    /// Regenerated on every save, including credential-only changes.
    /// Legacy encrypted catalogs predate this field.
    #[serde(default)]
    pub revision: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    Directory,
    File,
    Link,
    Other,
}

/// Sort directories before other entries, then by exact UTF-8 name.
/// The cursor is only a lower bound, never a path or an authorization.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DirectoryCursor {
    pub file: bool,
    pub name: String,
}

#[derive(Serialize, Deserialize)]
pub struct DirectoryEntry {
    pub name: String,
    pub kind: EntryKind,
    pub bytes: Option<u64>,
    pub modified: Option<u32>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum OwnerRequest {
    Directory {
        target: Target,
        path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after: Option<DirectoryCursor>,
    },
    PrepareTransfer {
        target: Target,
        rule: Rule,
    },
    TransferRule {
        task_id: String,
    },
    Archive {},
    Tasks {},
    TaskOutput {
        task_id: String,
        after: u64,
    },
    StopTask {
        task_id: String,
    },
    Audit {
        query: crate::audit::Query,
    },
    List,
    Grants {},
    Reviews {},
    Decide {
        id: String,
        plan_id: String,
        approve: bool,
    },
    Grant {
        uid: u32,
        host_id: String,
        /// Bind an interactive approval to the exact host shown for review.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        if_revision: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        review_required: bool,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        if_revision: Option<String>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        if_revision: Option<String>,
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
    Reviews {
        reviews: Vec<crate::runbook::Review>,
    },
    Decided,
    Directory {
        path: String,
        entries: Vec<DirectoryEntry>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        next: Option<DirectoryCursor>,
        truncated: bool,
    },
    Archived {
        through: u64,
        segments: usize,
    },
    Tasks {
        tasks: Vec<crate::tasks::Summary>,
        aliases: std::collections::BTreeMap<String, String>,
    },
    TaskOutput {
        page: crate::tasks::OutputPage,
    },
    StopRequested,
    Audit {
        page: crate::audit::Page,
    },
    Grants {
        grants: Vec<Grant>,
    },
    Granted {
        grant: Grant,
    },
    Revoked,
    Hosts {
        hosts: Vec<SavedHost>,
    },
    Challenge {
        token: String,
        host: SavedHost,
        /// Display the permissions that will be invalidated before collecting a credential.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        affected: Vec<String>,
    },
    Saved {
        id: String,
    },
    Verified,
    Deleted,
    Error {
        code: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_hosts_and_noninteractive_grants_remain_readable() {
        let old = r#"{"id":"lab","profile":{"alias":"test","address":"test.invalid","port":22,"login":"demo","environment":"test","method":"ed25519"},"fingerprint":"pin"}"#;
        assert_eq!(serde_json::from_str::<SavedHost>(old).unwrap().revision, "");
        let request = r#"{"op":"grant","uid":12003,"host_id":"lab","scope":"check","ttl_seconds":60,"timeout_seconds":30,"rule":{"kind":"check","program":"/usr/local/check"}}"#;
        assert!(matches!(
            serde_json::from_str::<OwnerRequest>(request),
            Ok(OwnerRequest::Grant {
                if_revision: None,
                ..
            })
        ));
        let guarded = request.replace("\"uid\"", "\"if_revision\":\"r1\",\"uid\"");
        assert!(
            matches!(serde_json::from_str::<OwnerRequest>(&guarded), Ok(OwnerRequest::Grant{if_revision: Some(r), ..}) if r == "r1")
        );
    }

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
