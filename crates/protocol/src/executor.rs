//! One typed operation per forced SSH command. Intentionally independent of
//! local socket selection, caller identities, admin requests and legacy upload.
use crate::tasks::{MAX_UPLOAD, Reply, Request, Submission};
use serde::{Deserialize, Serialize};

pub const VERSION: u16 = 1;
pub const SSH_COMMAND: &str = "zterminal-task-v1";

pub fn valid_name(name: &str) -> bool {
    (1..=48).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Call {
    pub version: u16,
    pub executor: String,
    pub operation: Operation,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Response {
    pub version: u16,
    pub executor: String,
    pub reply: Reply,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Status {},
    List {},
    Check {
        job: Submission,
    },
    Logs {
        job: Submission,
    },
    Upload {
        job: Submission,
        bytes: usize,
    },
    Deliver {
        job: Submission,
        check_scope: String,
        bytes: usize,
    },
    Resume {
        task_id: String,
        bytes: usize,
    },
    Download {
        job: Submission,
    },
    Fetch {
        task_id: String,
    },
    Get {
        task_id: String,
    },
    Lookup {
        request_id: String,
    },
    Cancel {
        task_id: String,
    },
    Output {
        task_id: String,
        after: u64,
    },
}

impl Call {
    pub fn new(name: &str, request: &Request) -> Option<Self> {
        use Operation::*;
        let operation = match request {
            Request::Status {} => Status {},
            Request::List {} => List {},
            Request::Check { job } => Check { job: job.clone() },
            Request::ReadLogs { job } => Logs { job: job.clone() },
            Request::Download { job } => Download { job: job.clone() },
            Request::Stream { job, bytes } => Upload {
                job: job.clone(),
                bytes: *bytes,
            },
            Request::Deliver {
                job,
                check_scope,
                bytes,
            } => Deliver {
                job: job.clone(),
                check_scope: check_scope.clone(),
                bytes: *bytes,
            },
            Request::Resume { task_id, bytes } => Resume {
                task_id: task_id.clone(),
                bytes: *bytes,
            },
            Request::Get { task_id } => Get {
                task_id: task_id.clone(),
            },
            Request::Lookup { request_id } => Lookup {
                request_id: request_id.clone(),
            },
            Request::Cancel { task_id } => Cancel {
                task_id: task_id.clone(),
            },
            Request::Output { task_id, after } => Output {
                task_id: task_id.clone(),
                after: *after,
            },
            Request::Fetch { task_id } => Fetch {
                task_id: task_id.clone(),
            },
            Request::Upload { .. } => return None,
        };
        let call = Self {
            version: VERSION,
            executor: name.into(),
            operation,
        };
        call.valid(name).then_some(call)
    }
    pub fn valid(&self, name: &str) -> bool {
        self.version == VERSION
            && valid_name(name)
            && self.executor == name
            && self.operation.upload_size().is_none_or(|n| n <= MAX_UPLOAD)
    }
}
impl Operation {
    pub fn upload_size(&self) -> Option<usize> {
        match self {
            Self::Upload { bytes, .. }
            | Self::Deliver { bytes, .. }
            | Self::Resume { bytes, .. } => Some(*bytes),
            _ => None,
        }
    }
    pub fn request(self) -> Request {
        match self {
            Self::Status {} => Request::Status {},
            Self::List {} => Request::List {},
            Self::Check { job } => Request::Check { job },
            Self::Logs { job } => Request::ReadLogs { job },
            Self::Download { job } => Request::Download { job },
            Self::Upload { job, bytes } => Request::Stream { job, bytes },
            Self::Deliver {
                job,
                check_scope,
                bytes,
            } => Request::Deliver {
                job,
                check_scope,
                bytes,
            },
            Self::Resume { task_id, bytes } => Request::Resume { task_id, bytes },
            Self::Get { task_id } => Request::Get { task_id },
            Self::Lookup { request_id } => Request::Lookup { request_id },
            Self::Cancel { task_id } => Request::Cancel { task_id },
            Self::Output { task_id, after } => Request::Output { task_id, after },
            Self::Fetch { task_id } => Request::Fetch { task_id },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pair_and_protocol_are_bound_and_admin_channels_are_absent() {
        let mut call = Call::new("ops-a", &Request::List {}).unwrap();
        assert!(call.valid("ops-a"));
        assert!(!call.valid("ops-b"));
        call.version += 1;
        assert!(!call.valid("ops-a"));
        for name in ["", "..", "../a", "a\nb", "a,b", "a\""] {
            assert!(!valid_name(name));
        }
        for bad in [
            r#"{"action":"grant"}"#,
            r#"{"action":"list","uid":12003}"#,
            r#"{"action":"shell"}"#,
            r#"{"action":"fetch","task_id":"x","file":"x"}"#,
            r#"{"action":"check","job":{"host_id":"h","scope":"s","request_id":"x","command":"x"}}"#,
        ] {
            assert!(serde_json::from_str::<Operation>(bad).is_err());
        }
        assert!(
            Call::new(
                "lab",
                &Request::Resume {
                    task_id: "job".into(),
                    bytes: MAX_UPLOAD + 1
                }
            )
            .is_none()
        );
    }
}
