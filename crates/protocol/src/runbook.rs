//! An ordered list of references to existing grants. No commands, arguments,
//! paths, identities, file contents or authority are part of a runbook.
use crate::{Action, Status, tasks::State};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Step {
    pub action: Action,
    pub scope: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Book {
    /// The first approved check uses the fixed guard convention. Only 0
    /// continues. A verified exit 42 means there is no work left to do.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub preflight: bool,
    pub run_id: String,
    pub version: u32,
    pub host_id: String,
    pub steps: Vec<Step>,
}

impl Book {
    pub fn valid(&self) -> bool {
        let identifier = |s: &str| {
            (1..=64).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
        };
        self.version > 0
            && self.run_id.len() <= 48
            && identifier(&self.run_id)
            && identifier(&self.host_id)
            && (1..=32).contains(&self.steps.len())
            && (!self.preflight
                || (self.steps.len() >= 2 && self.steps[0].action == Action::RunCheck))
            && self.steps.iter().all(|step| identifier(&step.scope))
    }
    pub fn request_id(&self, number: u8) -> String {
        format!("rb-{}-{number:02}", self.run_id)
    }
}

/// Step numbers are one-based on the wire, in the CLI and on the desktop.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunStep {
    pub book: Book,
    pub plan_id: String,
    pub number: u8,
    pub bytes: Option<usize>,
}
impl RunStep {
    pub fn valid(&self) -> bool {
        self.book.valid()
            && self.plan_id.len() == 64
            && self
                .plan_id
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            && self.number > 0
            && self
                .book
                .steps
                .get(usize::from(self.number) - 1)
                .is_some_and(|s| {
                    (s.action == Action::Upload) == self.bytes.is_some()
                        && self.bytes.is_none_or(|n| n <= crate::tasks::MAX_UPLOAD)
                })
    }
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Scope {
    pub action: Action,
    pub scope: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub review_required: bool,
    pub expires_at: u64,
    pub timeout_seconds: u64,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub id: String,
    pub alias: String,
    pub environment: String,
    pub permissions: Vec<Scope>,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Access {
    pub status: Status,
    pub observed_at: u64,
    pub hosts: Vec<Target>,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    pub task_id: String,
    pub state: State,
    pub exit_code: Option<u32>,
    pub elapsed_ms: Option<u64>,
    pub error: Option<String>,
    pub bytes: Option<usize>,
    pub sha256: Option<String>,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Item {
    pub number: u8,
    pub request_id: String,
    pub action: Action,
    pub scope: String,
    pub receipt: Option<Receipt>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub skipped: bool,
}

#[derive(Clone, Copy, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ReviewState {
    Required,
    Pending,
    Approved,
    Rejected,
    Expired,
}

impl ReviewState {
    pub fn permitted(self) -> Result<(), &'static str> {
        match self {
            Self::Approved => Ok(()),
            Self::Required => Err("review_required"),
            Self::Pending => Err("review_pending"),
            Self::Rejected => Err("review_rejected"),
            Self::Expired => Err("review_expired"),
        }
    }
}

/// Only the owner channel receives the caller's identity and the single-use
/// decision handle. The task channel only sees a state and deadline.
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Review {
    pub id: String,
    pub uid: u32,
    pub book: Book,
    pub plan_id: String,
    pub expires_at: u64,
    pub state: ReviewState,
}

/// A terminal outcome specific to the manual. A task receipt always keeps
/// the actual state, exit status and error supplied by the task engine.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PlanState {
    AlreadySatisfied,
    #[serde(untagged)]
    Task(State),
}

impl PlanState {
    pub fn active(self) -> bool {
        matches!(self,Self::Task(s) if s.active())
    }
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub preflight: bool,
    pub run_id: String,
    pub version: u32,
    pub host_id: String,
    pub plan_id: String,
    pub expires_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<ReviewState>,
    pub steps: Vec<Item>,
    /// A missing state with a next step means it is ready to submit. A running
    /// or unsuccessful step blocks subsequent steps until verified.
    pub state: Option<PlanState>,
    pub next: Option<u8>,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn steps_cannot_supply_paths_commands_identity_or_unbounded_input() {
        for text in [
            r#"{"action":"run_check","scope":"ok","command":"echo test"}"#,
            r#"{"action":"upload","scope":"ok","file":"file.txt"}"#,
            r#"{"action":"read_logs","scope":"ok","uid":123}"#,
            r#"{"action":"shell","scope":"ok"}"#,
        ] {
            assert!(serde_json::from_str::<Step>(text).is_err());
        }
        let mut job = RunStep {
            book: Book {
                preflight: false,
                run_id: "job".into(),
                version: 1,
                host_id: "h".into(),
                steps: vec![Step {
                    action: Action::Upload,
                    scope: "release".into(),
                }],
            },
            plan_id: "1".repeat(64),
            number: 1,
            bytes: Some(0),
        };
        assert!(job.valid());
        job.book.preflight = true;
        assert!(!job.valid());
        job.book.preflight = false;
        job.bytes = None;
        assert!(!job.valid());
        job.bytes = Some(crate::tasks::MAX_UPLOAD + 1);
        assert!(!job.valid());
        job.bytes = Some(12);
        job.number = 0;
        assert!(!job.valid());
        job.number = 2;
        assert!(!job.valid());
        job.number = 1;
        job.book.steps.resize(33, job.book.steps[0].clone());
        assert!(!job.valid());
    }
}
