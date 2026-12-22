//! Private, one-request pipe between the bundled MCP adapter and the native
//! desktop executable. Never accepted on a public, managed or paired channel.
use serde::{Deserialize, Serialize};

pub const CLIENT_ENV: &str = "ZTERMINAL_DESKTOP_CLIENT";
pub const WORKER: &str = "--zterminal-personal-request";
pub const VERSION: u8 = 1;
pub const MAX_INPUT: u64 = 64 * 1024;
pub const MAX_OUTPUT: u64 = 256 * 1024;
pub const MAX_COMMAND: usize = 8192;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub version: u8,
    pub client: String,
    pub operation: Operation,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Status {},
    List {},
    Connect {
        host_id: String,
    },
    Check {
        host_id: String,
        check: String,
    },
    Exec {
        host_id: String,
        command: String,
    },
    Upload {
        host_id: String,
        file: String,
        directory: String,
    },
    Download {
        host_id: String,
        path: String,
    },
}

impl Operation {
    pub fn target(&self) -> Option<&str> {
        match self {
            Self::Status {} | Self::List {} => None,
            Self::Connect { host_id }
            | Self::Check { host_id, .. }
            | Self::Exec { host_id, .. }
            | Self::Upload { host_id, .. }
            | Self::Download { host_id, .. } => Some(host_id),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn personal_requests_cannot_supply_connection_or_identity_overrides() {
        let request =
            json!({"client":"codex","version":1,"operation":{"op":"connect","host_id":"demo"}});
        assert!(from_value::<Request>(request.clone()).is_ok());
        for field in [
            "uid", "sid", "home", "username", "address", "key", "password", "pin", "command",
            "revision",
        ] {
            let mut attack = request.clone();
            attack["operation"][field] = json!("override");
            assert!(from_value::<Request>(attack).is_err());
            let mut attack = request.clone();
            attack[field] = json!("override");
            assert!(from_value::<Request>(attack).is_err());
        }
    }
}
