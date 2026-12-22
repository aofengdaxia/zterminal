//! Only server-issued identifiers and fixed event/result codes are retained.
//! The owner can page through audit records after an assistant grant is revoked.
use crate::{Action, tasks::State};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Event {
    Granted,
    Revoked,
    Expired,
    HostChanged,
    HostDeleted,
    Submitted,
    Duplicate,
    Denied,
    CancelRequested,
    OwnerCancelRequested,
    FetchStarted,
    Delivered,
    Resumed,
    Finished,
    Recovered,
    PublishStarted,
    ReviewRequested,
    ReviewApproved,
    ReviewRejected,
    ReviewExpired,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Entry {
    pub sequence: u64,
    pub timestamp: u64,
    pub event: Event,
    pub uid: u32,
    pub host_id: Option<String>,
    pub grant_id: Option<String>,
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_id: Option<String>,
    pub action: Option<Action>,
    pub state: Option<State>,
    pub exit_code: Option<u32>,
    pub bytes: Option<usize>,
    pub elapsed_ms: Option<u64>,
    pub reason: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Query {
    pub archive: bool,
    pub after: u64,
    /// When set, scan backwards from this exclusive upper bound.
    pub before: Option<u64>,
    pub limit: Option<usize>,
    pub uid: Option<u32>,
    pub host_id: Option<String>,
    pub task_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct Page {
    pub entries: Vec<Entry>,
    pub next: u64,
    pub has_more: bool,
    pub oldest: Option<u64>,
}
