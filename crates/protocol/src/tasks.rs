//! A separate v1 transport for scoped, non-interactive tasks. Only the owner
//! RPC accepts rules. Task clients cannot choose a UID, command or remote path.
use crate::{
    Action, VisibleHost,
    runbook::{Access, Book, Plan, RunStep},
};
use serde::{Deserialize, Serialize};

pub const MAX_UPLOAD: usize = 1024 * 1024 * 1024;
pub const CHUNK: usize = 128 * 1024;

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Rule {
    ReadLogs {
        source: String,
        max_lines: u16,
    },
    Download {
        source: String,
        bytes: usize,
        sha256: String,
    },
    Check {
        program: String,
        // Frozen by the owner, never part of a task submission.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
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
            Self::ReadLogs { .. } => Action::ReadLogs,
            Self::Check { .. } => Action::RunCheck,
            Self::Upload { .. } => Action::Upload,
            Self::Download { .. } => Action::Download,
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
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub review_required: bool,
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
    Inspect {},
    Preview {
        book: Book,
    },
    RequestReview {
        book: Book,
        plan_id: String,
    },
    RunStep {
        step: RunStep,
    },
    ReadLogs {
        job: Submission,
    },
    Download {
        job: Submission,
    },
    Fetch {
        task_id: String,
    },
    Output {
        task_id: String,
        after: u64,
    },
    Status {},
    List {},
    Check {
        job: Submission,
    },
    Upload {
        job: Submission,
        bytes: usize,
    },
    Stream {
        job: Submission,
        bytes: usize,
    },
    Deliver {
        job: Submission,
        check_scope: String,
        bytes: usize,
    },
    ResumeDownload {
        task_id: String,
    },
    Resume {
        task_id: String,
        bytes: usize,
    },
    Cancel {
        task_id: String,
    },
    Get {
        task_id: String,
    },
    Lookup {
        request_id: String,
    },
}
impl Request {
    pub fn body_len(&self) -> Option<usize> {
        match self {
            Self::RunStep { step } => step.valid().then_some(step.bytes.unwrap_or_default()),
            Self::Upload { bytes, .. } => (*bytes <= 1024 * 1024).then_some(*bytes),
            Self::Stream { bytes, .. }
            | Self::Deliver { bytes, .. }
            | Self::Resume { bytes, .. } => (*bytes <= MAX_UPLOAD).then_some(*bytes),
            _ => Some(0),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Running,
    Cancelling,
    Cancelled,
    Interrupted,
    Succeeded,
    Failed,
    Unknown,
}

impl State {
    pub fn active(self) -> bool {
        matches!(self, Self::Running | Self::Cancelling)
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Reading,
    Connecting,
    Comparing,
    Writing,
    Verifying,
    Publishing,
    Cleaning,
    Complete,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct Progress {
    pub total_bytes: usize,
    pub transferred_bytes: usize,
    pub resumed_from: usize,
    pub verified_bytes: usize,
    pub phase: Phase,
}
impl Progress {
    pub fn new(total_bytes: usize) -> Self {
        Self {
            total_bytes,
            transferred_bytes: 0,
            resumed_from: 0,
            verified_bytes: 0,
            phase: Phase::Connecting,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Output {
    Logs {
        lines: Vec<String>,
        truncated: bool,
    },
    Download {
        bytes: usize,
        sha256: String,
    },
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<Progress>,
    pub result: Option<Output>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stream {
    Stdout,
    Stderr,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Line {
    pub sequence: u64,
    pub stream: Stream,
    pub text: String,
}

#[derive(Serialize, Deserialize)]
pub struct OutputPage {
    pub task_id: String,
    pub state: State,
    pub lines: Vec<Line>,
    pub next: u64,
    pub has_more: bool,
    pub lost: bool,
    pub exit_code: Option<u32>,
}

/// Safe projection for the owner task list. Output is paged separately.
#[derive(Serialize, Deserialize)]
pub struct Summary {
    pub id: String,
    #[serde(default)]
    pub desktop: bool,
    #[serde(default)]
    pub download_available: bool,
    pub uid: u32,
    pub host_id: String,
    pub scope: String,
    pub action: Action,
    pub created_at: u64,
    pub state: State,
    pub progress: Option<Progress>,
    pub elapsed_ms: Option<u64>,
    pub error: Option<String>,
    pub exit_code: Option<u32>,
}

impl Task {
    pub fn exit_code(&self) -> Option<u32> {
        match self.result.as_ref() {
            Some(Output::Check { exit_code, .. }) => Some(*exit_code),
            _ => None,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Reply {
    Access { access: Access },
    Plan { plan: Plan },
    Delivery { delivery: Box<Delivery> },
    File { bytes: usize, sha256: String },
    Output { page: OutputPage },
    Ready {},
    Status { status: crate::Status },
    Hosts { hosts: Vec<VisibleHost> },
    Task { task: Task },
    Error { code: String },
}

/// The upload ID remains the stable lookup and cancellation handle, even
/// after the check has started. The two steps retain independent results.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Delivery {
    pub id: String,
    pub request_id: String,
    pub state: State,
    pub upload: Task,
    pub check: Option<Task>,
    pub error: Option<String>,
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
            r#"{"op":"read_logs","job":{"host_id":"h","scope":"s","request_id":"n","path":"/etc/other"}}"#,
            r#"{"op":"read_logs","job":{"host_id":"h","scope":"s","request_id":"n"},"max_lines":200}"#,
            r#"{"op":"cancel","task_id":"t","uid":42}"#,
            r#"{"op":"resume","task_id":"t","bytes":42,"offset":9}"#,
            r#"{"op":"audit","query":{}}"#,
            r#"{"op":"fetch","task_id":"t","path":"secret"}"#,
            r#"{"op":"output","task_id":"t","after":0,"uid":42}"#,
            r#"{"op":"download","job":{"host_id":"h","scope":"s","request_id":"r"},"source":"/tmp/data"}"#,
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

    #[test]
    fn v1_legacy_and_negotiated_upload_lengths_are_bounded() {
        let job = Submission {
            host_id: "h".into(),
            scope: "s".into(),
            request_id: "r".into(),
        };
        assert_eq!(
            Request::Upload {
                job: job.clone(),
                bytes: 1024 * 1024 + 1
            }
            .body_len(),
            None
        );
        assert_eq!(
            Request::Stream {
                job: job.clone(),
                bytes: MAX_UPLOAD
            }
            .body_len(),
            Some(MAX_UPLOAD)
        );
        assert_eq!(
            Request::Stream {
                job,
                bytes: MAX_UPLOAD + 1
            }
            .body_len(),
            None
        );
        assert_eq!(
            Request::Resume {
                task_id: "t".into(),
                bytes: MAX_UPLOAD + 1
            }
            .body_len(),
            None
        );
        let legacy:Task=serde_json::from_str(r#"{"id":"t","request_id":"r","host_id":"h","scope":"s","action":"upload","created_at":1,"state":"running","elapsed_ms":null,"result":null,"error":null}"#).unwrap();
        assert!(legacy.progress.is_none());
    }
}
