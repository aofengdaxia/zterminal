//! Public, versioned local messages. Keep this crate free of transports and credentials.
use semver::Version;
use serde::{Deserialize, Serialize};
pub mod audit;
pub mod desktop;
pub mod executor;
pub mod owner;
pub mod runbook;
pub mod tasks;
pub mod terminal;

pub const PROTOCOL_VERSION: u16 = 1;

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub protocol_version: u16,
    pub operation: Operation,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    Status,
    ListHosts,
}

/// Public projections only. Connection parameters and credential references never cross IPC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Upload,
    Download,
    RunCheck,
    ReadLogs,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Permission {
    pub action: Action,
    /// A logical identifier for an authorized directory, fixed check or log source.
    pub scope: String,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VisibleHost {
    pub id: String,
    pub alias: String,
    pub environment: String,
    pub permissions: Vec<Permission>,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HostList {
    pub hosts: Vec<VisibleHost>,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Status {
    pub protocol_version: u16,
    pub service_version: Version,
}

impl std::fmt::Display for Status {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "zterminald {} · IPC v{}",
            self.service_version, self.protocol_version
        )
    }
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Response {
    Status(Status),
    Hosts(Vec<VisibleHost>),
    Denied,
    TooLarge,
    UnsupportedVersion,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_shape_is_explicit_and_rejects_extra_fields() {
        let request = Request {
            protocol_version: 1,
            operation: Operation::Status,
        };
        assert_eq!(
            serde_json::to_string(&request).unwrap(),
            r#"{"protocol_version":1,"operation":"status"}"#
        );
        for json in [
            r#"{"protocol_version":1,"operation":"exec"}"#,
            r#"{"protocol_version":1,"operation":"status","command":"echo"}"#,
            r#"{"protocol_version":1,"operation":"list_hosts","principal":"admin"}"#,
            r#"{"protocol_version":1,"operation":"list_hosts","permissions":[]}"#,
            r#"{"protocol_version":1,"operation":"set_grant"}"#,
        ] {
            assert!(serde_json::from_str::<Request>(json).is_err());
        }
    }

    #[test]
    fn list_is_read_only_and_has_no_identity_parameter() {
        let request = Request {
            protocol_version: 1,
            operation: Operation::ListHosts,
        };
        assert_eq!(
            serde_json::to_string(&request).unwrap(),
            r#"{"protocol_version":1,"operation":"list_hosts"}"#
        );
        let empty = Response::Hosts(vec![]);
        assert_eq!(serde_json::to_string(&empty).unwrap(), r#"{"hosts":[]}"#);
        assert_ne!(empty, Response::Denied);
        assert!(serde_json::from_str::<HostList>(r#"{"hosts":[],"credentials":"x"}"#).is_err());
    }
}
