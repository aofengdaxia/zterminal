//! A separate v1 transport for scoped, non-interactive tasks. Only the owner
//! RPC accepts rules. Task clients cannot choose a UID, command or remote path.
use crate::{Action, VisibleHost};
use serde::{Deserialize, Serialize};

pub const MAX_UPLOAD: usize = 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Rule {
    Check {
        program: String,
    },
    Upload {
        destination: String,
        bytes: usize,
        sha256: String,
    },
}

impl Rule {
    pub fn action(&self) -> Action {
        match self {
            Self::Check { .. } => Action::RunCheck,
            Self::Upload { .. } => Action::Upload,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Grant {
    pub id: String,
    pub uid: u32,
    pub host_id: String,
    pub scope: String,
    pub expires_at: u64,
    pub timeout_seconds: u64,
    pub rule: Rule,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Submission {
    pub request_id: String,
    pub host_id: String,
    pub scope: String,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Status {},
    List {},
    Check { job: Submission },
    Upload { job: Submission, bytes: usize },
    Get { task_id: String },
    Lookup { request_id: String },
}
impl Request {
    pub fn body_len(&self) -> Option<usize> {
        match self {
            Self::Upload { bytes, .. } => (*bytes <= MAX_UPLOAD).then_some(*bytes),
            _ => Some(0),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Running,
    Succeeded,
    Failed,
    Unknown,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Output {
    Check {
        stdout: String,
        stderr: String,
        exit_code: u32,
        truncated: bool,
    },
    Upload {
        bytes: usize,
        sha256: String,
    },
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Task {
    pub id: String,
    pub request_id: String,
    pub host_id: String,
    pub scope: String,
    pub action: Action,
    pub created_at: u64,
    pub state: State,
    pub elapsed_ms: Option<u64>,
    pub result: Option<Output>,
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Reply {
    Status { status: crate::Status },
    Hosts { hosts: Vec<VisibleHost> },
    Task { task: Task },
    Error { code: String },
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_command_identity_path_and_unbounded_body() {
        for request in [
            r#"{"op":"list","uid":12003}"#,
            r#"{"op":"get","task_id":"x","uid":42}"#,
            r#"{"op":"check","job":{"host_id":"h","scope":"s","request_id":"n","command":"id"}}"#,
            r#"{"op":"upload","job":{"host_id":"h","scope":"s","request_id":"n"},"bytes":1,"path":"/tmp/a"}"#,
            r#"{"op":"grant"}"#,
        ] {
            assert!(serde_json::from_str::<Request>(request).is_err());
        }
        let upload = Request::Upload {
            job: Submission {
                host_id: "h".into(),
                scope: "s".into(),
                request_id: "n".into(),
            },
            bytes: MAX_UPLOAD + 1,
        };
        assert_eq!(upload.body_len(), None);
    }
}
