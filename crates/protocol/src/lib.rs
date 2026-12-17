//! Public, versioned local messages. Keep this crate free of transports and credentials.
use semver::Version;
use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u16 = 1;

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub protocol_version: u16,
    pub operation: Operation,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    Status,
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

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Response {
    Status(Status),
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
        ] {
            assert!(serde_json::from_str::<Request>(json).is_err());
        }
    }
}
