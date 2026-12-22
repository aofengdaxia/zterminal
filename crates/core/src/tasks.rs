//! Persistent, per-UID request identity and policy. No file contents, credentials,
//! transport or caller-defined command arguments belong here.
mod command;
use crate::{output::Transcript, valid_id};
pub use command::approved_command;
use serde::{Deserialize, Serialize};
use zterminal_protocol::{
    Action, Permission,
    audit::Event,
    tasks::{
        Delivery, Grant, MAX_UPLOAD, Output, OutputPage, Phase, Progress, Rule, State, Submission,
        Summary, Task,
    },
};

mod reviews;
mod runbook;

const MAX_GRANTS: usize = 32;
const MAX_RECORDS: usize = 96;
const MAX_REQUEST_IDS: usize = 8192;

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ledger {
    #[serde(default)]
    pub audit: crate::audit::Journal,
    grants: Vec<Grant>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    reviews: Vec<zterminal_protocol::runbook::Review>,
    records: Vec<Record>,
    #[serde(default)]
    retired: std::collections::BTreeSet<(u32, String)>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    review_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plan_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    follow: Option<Follow>,
    #[serde(default)]
    output: Transcript,
    uid: u32,
    grant_id: String,
    task: Task,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Follow {
    grant: String,
    task: Option<String>,
}

pub enum Admission {
    Existing(Task),
    New(Grant),
}

pub enum TaskFailure {
    Cancelled,
    Interrupted(&'static str),
    Failed(&'static str),
    Unknown(&'static str),
}

fn authorized_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 512
        && !path.chars().any(char::is_control)
        && path[1..]
            .split('/')
            .all(|part| !matches!(part, "" | "." | "..") && part.len() <= 255)
}

fn allowed_rule(rule: &Rule) -> bool {
    match rule {
        Rule::ReadLogs { source, max_lines } => {
            (1..=100).contains(max_lines)
                && authorized_path(source)
                && source.matches('/').count() >= 2
                && source.ends_with(".log")
                && !source.split('/').any(|part| part.starts_with('.'))
        }
        Rule::Check { .. } => approved_command(rule).is_some(),
        Rule::Download {
            source: destination,
            bytes,
            sha256,
        }
        | Rule::Upload {
            destination,
            bytes,
            sha256,
        } => {
            authorized_path(destination)
                && !destination
                    .rsplit('/')
                    .next()
                    .is_some_and(|name| name.starts_with(".zterminal-") && name.ends_with(".part"))
                && destination.matches('/').count() >= 2
                && *bytes <= MAX_UPLOAD
                && sha256.len() == 64
                && sha256
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        }
    }
}

impl Ledger {
    /// Discard output that can no longer be queried, retaining just enough
    /// identity to reject old attempts after a new approval.
    pub fn compact(&mut self, now: u64) -> bool {
        let pruned = self.audit.prune(now) | self.expire_reviews(now);
        self.withdraw(now, Event::Expired, |g| g.expires_at <= now) || pruned
    }

    fn withdraw(&mut self, now: u64, event: Event, expired: impl Fn(&Grant) -> bool) -> bool {
        let mut changed = false;
        for grant in self.grants.extract_if(.., |g| expired(g)) {
            changed = true;
            for row in self.reviews.extract_if(.., |r| {
                r.uid == grant.uid
                    && r.book.host_id == grant.host_id
                    && r.book
                        .steps
                        .iter()
                        .any(|s| s.scope == grant.scope && s.action == grant.rule.action())
            }) {
                if row.state == zterminal_protocol::runbook::ReviewState::Pending {
                    self.audit.review(now, Event::ReviewExpired, &row);
                }
            }
            for record in self.records.extract_if(.., |r| r.grant_id == grant.id) {
                let mut task = record.task;
                self.retired.insert((record.uid, task.request_id.clone()));
                // Closing SSH does not confirm termination. Preserve the link
                // to the task before discarding its caller-visible record.
                if task.state.active() || task.state == State::Interrupted {
                    if task.state.active() {
                        task.state = State::Unknown;
                    }
                    task.error = Some(
                        if event == Event::Expired {
                            "authorization_expired"
                        } else {
                            "authorization_changed"
                        }
                        .into(),
                    );
                    self.audit.task(now, event, record.uid, &grant.id, &task);
                }
            }
            self.audit.grant(now, event, &grant);
        }
        changed
    }

    pub fn grants(&self, now: u64) -> impl Iterator<Item = &Grant> {
        self.grants.iter().filter(move |g| g.expires_at > now)
    }

    pub fn visible(&self, uid: u32, host_id: &str, now: u64) -> Vec<Permission> {
        self.grants(now)
            .filter(|g| g.uid == uid && g.host_id == host_id)
            .map(|g| Permission {
                action: g.rule.action(),
                scope: g.scope.clone(),
            })
            .collect()
    }

    pub fn approve(&mut self, grant: Grant, now: u64) -> Result<(), &'static str> {
        let max_timeout = match grant.rule {
            Rule::Upload { .. } | Rule::Download { .. } => 3600,
            Rule::Check { .. } | Rule::ReadLogs { .. } => 300,
        };
        if !valid_id(&grant.id)
            || !valid_id(&grant.host_id)
            || !valid_id(&grant.scope)
            || matches!(grant.uid, 0 | u32::MAX)
            || !allowed_rule(&grant.rule)
            || !(1..=86400).contains(&grant.expires_at.saturating_sub(now))
            || !(1..=max_timeout).contains(&grant.timeout_seconds)
        {
            return Err("invalid_grant");
        }
        self.compact(now);
        if self.grants.iter().any(|g| {
            g.id == grant.id
                || (g.uid == grant.uid
                    && g.host_id == grant.host_id
                    && g.scope == grant.scope
                    && g.rule.action() == grant.rule.action())
        }) {
            return Err("grant_exists");
        }
        if self.grants.len() >= MAX_GRANTS {
            return Err("capacity_reached");
        }
        self.audit.grant(now, Event::Granted, &grant);
        self.grants.push(grant);
        Ok(())
    }

    pub fn revoke(&mut self, id: &str, now: u64) -> bool {
        self.withdraw(now, Event::Revoked, |g| g.id == id)
    }

    pub fn invalidate_host(&mut self, host_id: &str, deleted: bool, now: u64) {
        let event = if deleted {
            Event::HostDeleted
        } else {
            Event::HostChanged
        };
        self.withdraw(now, event, |g| g.host_id == host_id);
    }

    /// Reapproval never resurrects a previous grant, even if its scope is reused.
    pub fn authorize(
        &self,
        uid: u32,
        job: &Submission,
        file: Option<(usize, &str)>,
        now: u64,
    ) -> Result<Admission, &'static str> {
        self.authorize_as(
            uid,
            job,
            if file.is_some() {
                Action::Upload
            } else {
                Action::RunCheck
            },
            file,
            now,
            false,
        )
    }

    pub fn read_logs(
        &self,
        uid: u32,
        job: &Submission,
        now: u64,
    ) -> Result<Admission, &'static str> {
        self.authorize_as(uid, job, Action::ReadLogs, None, now, false)
    }

    pub fn download(
        &self,
        uid: u32,
        job: &Submission,
        now: u64,
    ) -> Result<Admission, &'static str> {
        self.authorize_as(uid, job, Action::Download, None, now, false)
    }

    fn authorize_as(
        &self,
        uid: u32,
        job: &Submission,
        action: Action,
        file: Option<(usize, &str)>,
        now: u64,
        reviewed_step: bool,
    ) -> Result<Admission, &'static str> {
        if !valid_id(&job.request_id) || !valid_id(&job.scope) || !valid_id(&job.host_id) {
            return Err("invalid_request");
        }
        let grant = self
            .grants(now)
            .find(|g| {
                g.uid == uid
                    && g.host_id == job.host_id
                    && g.scope == job.scope
                    && g.rule.action() == action
            })
            .ok_or("access_denied")?;
        if grant.review_required && !reviewed_step {
            return Err("review_required");
        }
        let existing = self
            .records
            .iter()
            .find(|r| r.uid == uid && r.task.request_id == job.request_id);
        if self.retired.contains(&(uid, job.request_id.clone()))
            || existing.is_some_and(|r| r.grant_id != grant.id)
        {
            return Err("request_conflict");
        }
        if let (Rule::Upload { bytes, sha256, .. }, Some((len, hash))) = (&grant.rule, file)
            && (*bytes != len || hash != sha256)
        {
            return Err(if existing.is_some() {
                "request_conflict"
            } else {
                "file_not_approved"
            });
        }
        if let Some(record) = existing {
            return Ok(Admission::Existing(record.task.clone()));
        }
        if !self.has_room(1, now) {
            return Err("capacity_reached");
        }
        Ok(Admission::New(grant.clone()))
    }

    // A pending delivery reserves its check slot, including during a
    // resumable interruption. Unrelated submissions cannot consume it.
    fn has_room(&self, needed: usize, now: u64) -> bool {
        let reserved =
            self.records
                .iter()
                .filter(|r| {
                    r.follow.as_ref().is_some_and(|f| {
                        f.task.is_none() && self.grants(now).any(|g| g.id == f.grant)
                    }) && matches!(r.task.state, State::Running | State::Interrupted)
                })
                .count();
        let total = self.records.len() + reserved + needed;
        total <= MAX_RECORDS && total + self.retired.len() <= MAX_REQUEST_IDS
    }

    pub fn begin(&mut self, grant: &Grant, id: String, request_id: String, now: u64) -> Task {
        let task = Task {
            id,
            request_id,
            host_id: grant.host_id.clone(),
            scope: grant.scope.clone(),
            action: grant.rule.action(),
            created_at: now,
            state: State::Running,
            result: None,
            error: None,
            elapsed_ms: None,
            progress: match grant.rule {
                Rule::Upload { bytes, .. } | Rule::Download { bytes, .. } => {
                    Some(Progress::new(bytes))
                }
                _ => None,
            },
        };
        self.audit
            .task(now, Event::Submitted, grant.uid, &grant.id, &task);
        self.records.push(Record {
            review_id: None,
            plan_id: None,
            follow: None,
            output: Transcript::default(),
            uid: grant.uid,
            grant_id: grant.id.clone(),
            task: task.clone(),
        });
        task
    }

    /// Check this before accepting bytes and again at admission. An ordinary
    /// upload cannot be upgraded to a delivery by reusing its request id.
    pub fn follow_grant(
        &self,
        uid: u32,
        job: &Submission,
        scope: Option<&str>,
        now: u64,
    ) -> Result<Option<String>, &'static str> {
        let requested = if let Some(scope) = scope {
            if !valid_id(scope) {
                return Err("invalid_request");
            }
            Some(
                self.grants(now)
                    .find(|g| {
                        g.uid == uid
                            && g.host_id == job.host_id
                            && g.scope == scope
                            && !g.review_required
                            && matches!(g.rule, Rule::Check { .. })
                    })
                    .ok_or("access_denied")?
                    .id
                    .clone(),
            )
        } else {
            None
        };
        if let Some(old) = self
            .records
            .iter()
            .find(|r| r.uid == uid && r.task.request_id == job.request_id)
        {
            if old.follow.as_ref().map(|f| &f.grant) != requested.as_ref() {
                return Err("request_conflict");
            }
        } else if requested.is_some() && !self.has_room(2, now) {
            return Err("capacity_reached");
        }
        Ok(requested)
    }

    pub fn bind_check(&mut self, upload: &Task, grant: String) {
        if let Some(r) = self.records.iter_mut().find(|r| {
            r.task.id == upload.id && r.task.action == Action::Upload && r.follow.is_none()
        }) {
            r.follow = Some(Follow { grant, task: None });
        }
    }

    /// Called only by a finishing upload worker. Never on lookup, restart,
    /// duplicate submission or after an uncertain publish.
    pub fn start_check(&mut self, upload: &str, id: String, now: u64) -> Option<(Task, Grant)> {
        let parent = self.records.iter().find(|r| r.task.id == upload)?;
        let follow = parent.follow.as_ref()?;
        if parent.task.state != State::Succeeded
            || follow.task.is_some()
            || !matches!(parent.task.result, Some(Output::Upload { .. }))
            || self.records.len() >= MAX_RECORDS
            || self.records.len() + self.retired.len() >= MAX_REQUEST_IDS
        {
            return None;
        }
        self.grant_for(parent.uid, upload, now).ok()?;
        let check = self
            .grants(now)
            .find(|g| {
                g.id == follow.grant
                    && !g.review_required
                    && g.uid == parent.uid
                    && g.host_id == parent.task.host_id
                    && matches!(g.rule, Rule::Check { .. })
            })?
            .clone();
        let follow = self
            .records
            .iter_mut()
            .find(|r| r.task.id == upload)?
            .follow
            .as_mut()?;
        follow.task = Some(id.clone());
        // '@' cannot occur in a caller-supplied request id.
        let task = self.begin(&check, id, format!("@{upload}"), now);
        Some((task, check))
    }

    pub fn delivery(&self, uid: u32, upload: &Task, now: u64) -> Option<Delivery> {
        self.grant_for(uid, &upload.id, now).ok()?;
        let parent = self
            .records
            .iter()
            .find(|r| r.uid == uid && r.task.id == upload.id)?;
        let follow = parent.follow.as_ref()?;
        let check = follow
            .task
            .as_ref()
            .and_then(|id| self.get(uid, id, false, now));
        let (state, error) = if upload.state != State::Succeeded {
            (upload.state, upload.error.clone())
        } else if let Some(task) = &check {
            (task.state, task.error.clone())
        } else if follow.task.is_some() {
            (State::Unknown, Some("check_access_lost".into()))
        } else {
            (State::Failed, Some("check_not_started".into()))
        };
        Some(Delivery {
            id: upload.id.clone(),
            request_id: upload.request_id.clone(),
            state,
            upload: upload.clone(),
            check,
            error,
        })
    }

    pub fn get(&self, uid: u32, id: &str, by_request: bool, now: u64) -> Option<Task> {
        let record = self.records.iter().find(|r| {
            r.uid == uid
                && if by_request {
                    r.task.request_id == id
                } else {
                    r.task.id == id
                }
        })?;
        self.grants(now)
            .any(|g| g.id == record.grant_id && g.uid == uid)
            .then(|| record.task.clone())
    }

    pub fn summaries(&self, now: u64) -> Vec<Summary> {
        self.records
            .iter()
            .rev()
            .filter(|r| {
                self.grants(now)
                    .any(|g| g.id == r.grant_id && g.uid == r.uid)
            })
            .map(|r| {
                let t = &r.task;
                Summary {
                    desktop: false,
                    download_available: false,
                    id: t.id.clone(),
                    host_id: t.host_id.clone(),
                    uid: r.uid,
                    scope: t.scope.clone(),
                    action: t.action,
                    created_at: t.created_at,
                    state: t.state,
                    progress: t.progress,
                    elapsed_ms: t.elapsed_ms,
                    error: t.error.clone(),
                    exit_code: t.exit_code(),
                }
            })
            .collect()
    }

    pub fn owner_of(&self, id: &str, now: u64) -> Option<u32> {
        let record = self.records.iter().find(|r| r.task.id == id)?;
        self.grants(now)
            .find(|g| g.id == record.grant_id && g.uid == record.uid)
            .map(|g| g.uid)
    }

    pub fn output(
        &self,
        uid: u32,
        id: &str,
        after: u64,
        now: u64,
        live: Option<&Transcript>,
    ) -> Result<OutputPage, &'static str> {
        self.grant_for(uid, id, now)?;
        let record = self
            .records
            .iter()
            .find(|r| r.uid == uid && r.task.id == id)
            .ok_or("access_denied")?;
        if record.task.action == Action::ReadLogs {
            // Store a single filtered snapshot. No partial output before successful completion.
            let mut transcript = Transcript::default();
            if let Some(Output::Logs { lines, .. }) = &record.task.result {
                for line in lines {
                    transcript.push(
                        zterminal_protocol::tasks::Stream::Stdout,
                        format!("{line}\n"),
                    );
                }
            }
            return Ok(transcript.page(&record.task, after));
        }
        if record.task.action != Action::RunCheck {
            return Err("not_a_check");
        }
        Ok(live.unwrap_or(&record.output).page(&record.task, after))
    }

    pub fn save_output(&mut self, id: &str, output: Transcript) {
        if let Some(record) = self
            .records
            .iter_mut()
            .find(|r| r.task.id == id && r.task.action == Action::RunCheck)
        {
            record.output = output;
        }
    }

    pub fn grant_for(&self, uid: u32, id: &str, now: u64) -> Result<Grant, &'static str> {
        let record = self
            .records
            .iter()
            .find(|r| r.uid == uid && r.task.id == id)
            .ok_or("access_denied")?;
        self.grants(now)
            .find(|g| g.uid == uid && g.id == record.grant_id)
            .cloned()
            .ok_or("access_denied")
    }

    pub fn resumable(&self, uid: u32, id: &str, now: u64) -> Result<Grant, &'static str> {
        let grant = self.grant_for(uid, id, now)?;
        let task = self.get(uid, id, false, now).ok_or("access_denied")?;
        if !matches!(task.action, Action::Upload | Action::Download)
            || task.state != State::Interrupted
            || !task
                .progress
                .is_some_and(|p| !matches!(p.phase, Phase::Cleaning | Phase::Publishing))
        {
            return Err("not_resumable");
        }
        self.check_resumed_review(uid, id, now)?;
        Ok(grant)
    }

    pub fn resume(&mut self, uid: u32, id: &str, now: u64) -> Result<Task, &'static str> {
        let grant = self.resumable(uid, id, now)?;
        let (Rule::Upload { bytes, .. } | Rule::Download { bytes, .. }) = grant.rule else {
            return Err("not_resumable");
        };
        let record = self
            .records
            .iter_mut()
            .find(|r| r.task.id == id && r.uid == uid)
            .ok_or("access_denied")?;
        let task = &mut record.task;
        task.state = State::Running;
        task.progress = Some(Progress::new(bytes));
        task.elapsed_ms = None;
        task.error = None;
        self.audit.task(now, Event::Resumed, uid, &grant.id, task);
        Ok(task.clone())
    }

    /// Only the writer holding the durable ledger lock may cross this boundary.
    pub fn publishing(&mut self, id: &str, progress: Progress, now: u64) -> bool {
        let Some(record) = self.records.iter_mut().find(|r| r.task.id == id) else {
            return false;
        };
        if record.task.state != State::Running
            || !self
                .grants
                .iter()
                .any(|g| g.id == record.grant_id && g.expires_at > now)
            || progress.phase != Phase::Publishing
            || progress.verified_bytes != progress.total_bytes
            || progress.transferred_bytes != progress.total_bytes
            || !record.task.progress.is_some_and(|p| {
                p.phase != Phase::Publishing && p.total_bytes == progress.total_bytes
            })
        {
            return false;
        }
        record.task.progress = Some(progress);
        self.audit.task(
            now,
            Event::PublishStarted,
            record.uid,
            &record.grant_id,
            &record.task,
        );
        true
    }

    pub fn cancel(&mut self, uid: u32, id: &str, now: u64) -> Result<Task, &'static str> {
        self.request_stop(uid, id, now, Event::CancelRequested)
    }

    pub fn owner_stop(&mut self, id: &str, now: u64) -> Result<Task, &'static str> {
        let uid = self.owner_of(id, now).ok_or("access_denied")?;
        let task = self.get(uid, id, false, now).ok_or("access_denied")?;
        if !task.state.active() {
            return Err("task_not_running");
        }
        self.request_stop(uid, id, now, Event::OwnerCancelRequested)
    }

    fn request_stop(
        &mut self,
        uid: u32,
        id: &str,
        now: u64,
        event: Event,
    ) -> Result<Task, &'static str> {
        let grant = self.grant_for(uid, id, now)?;
        let record = self
            .records
            .iter_mut()
            .find(|r| r.task.id == id && r.uid == uid)
            .ok_or("access_denied")?;
        let task = &mut record.task;
        if task.state == State::Unknown
            || task.progress.is_some_and(|p| p.phase == Phase::Publishing)
        {
            return Err("outcome_uncertain");
        }
        if task.state == State::Interrupted && task.action == Action::Download {
            // No remote mutation or running worker is left. The owner of
            // the cache drops the private partial after saving this state.
            self.audit.task(now, event, uid, &grant.id, task);
            task.state = State::Cancelled;
            task.error = None;
            if let Some(p) = &mut task.progress {
                p.phase = Phase::Complete;
            }
            self.audit.task(now, Event::Finished, uid, &grant.id, task);
        } else if matches!(task.state, State::Running | State::Interrupted) {
            task.state = State::Cancelling;
            task.error = None;
            if let Some(p) = &mut task.progress {
                p.phase = Phase::Cleaning;
            }
            self.audit.task(now, event, uid, &grant.id, task);
        }
        Ok(task.clone())
    }

    pub fn finish(
        &mut self,
        id: &str,
        result: Result<Output, TaskFailure>,
        elapsed_ms: u64,
        progress: Option<Progress>,
        now: u64,
    ) {
        let Some(record) = self
            .records
            .iter_mut()
            .find(|r| r.task.id == id && r.task.state.active())
        else {
            return;
        };
        let task = &mut record.task;
        task.elapsed_ms = Some(elapsed_ms);
        task.progress = progress;
        match result {
            Ok(out) => {
                task.state = if matches!(out, Output::Check { exit_code, .. } if exit_code != 0) {
                    task.error = Some("nonzero_exit".into());
                    State::Failed
                } else {
                    if let Some(p) = &mut task.progress {
                        p.phase = Phase::Complete;
                    }
                    State::Succeeded
                };
                task.result = Some(out);
            }
            Err(TaskFailure::Cancelled) => {
                task.state = State::Cancelled;
                if let Some(p) = &mut task.progress {
                    p.phase = Phase::Complete;
                }
            }
            Err(TaskFailure::Interrupted(reason)) => {
                if task.state == State::Cancelling
                    && let Some(p) = &mut task.progress
                {
                    p.phase = Phase::Cleaning;
                }
                task.error = Some(reason.into());
                task.state = State::Interrupted;
            }
            Err(TaskFailure::Failed(reason)) => {
                task.error = Some(reason.into());
                task.state = State::Failed;
            }
            Err(TaskFailure::Unknown(reason)) => {
                task.error = Some(reason.into());
                task.state = if task.action == Action::Download && reason == "timeout" {
                    State::Interrupted
                } else if matches!(task.action, Action::Download | Action::ReadLogs) {
                    State::Failed
                } else if let Some(p) = &mut task.progress
                    && p.phase != Phase::Publishing
                {
                    if task.state == State::Cancelling {
                        p.phase = Phase::Cleaning;
                    }
                    State::Interrupted
                } else {
                    State::Unknown
                };
            }
        }
        self.audit
            .task(now, Event::Finished, record.uid, &record.grant_id, task);
    }

    /// Only pre-publication transfers can be resumed. Never start work on recovery.
    pub fn recover(&mut self, active: impl Fn(&str) -> bool, now: u64) -> bool {
        let mut changed = false;
        for record in &mut self.records {
            if record.task.state.active() && !active(&record.task.id) {
                record.task.state =
                    if matches!(record.task.action, Action::Download | Action::ReadLogs) {
                        if record.task.state == State::Cancelling {
                            State::Cancelled
                        } else if record.task.action == Action::Download {
                            State::Interrupted
                        } else {
                            State::Failed
                        }
                    } else if record
                        .task
                        .progress
                        .is_some_and(|p| p.phase != Phase::Publishing)
                    {
                        State::Interrupted
                    } else {
                        State::Unknown
                    };
                record.task.error = Some("worker_lost".into());
                self.audit.task(
                    now,
                    Event::Recovered,
                    record.uid,
                    &record.grant_id,
                    &record.task,
                );
                changed = true;
            }
        }
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn grant() -> Grant {
        Grant {
            id: "g".into(),
            uid: 33,
            host_id: "host".into(),
            scope: "test".into(),
            expires_at: 60,
            review_required: false,
            timeout_seconds: 5,
            rule: Rule::Check {
                args: Vec::new(),
                cwd: None,
                program: "/opt/check".into(),
            },
        }
    }
    fn submission() -> Submission {
        Submission {
            host_id: "host".into(),
            scope: "test".into(),
            request_id: "r".into(),
        }
    }

    fn transfer() -> (Ledger, Progress) {
        let mut ledger = Ledger::default();
        let g = Grant {
            rule: Rule::Upload {
                destination: "/test/file".into(),
                bytes: 11,
                sha256: "a".repeat(64),
            },
            ..grant()
        };
        ledger.approve(g.clone(), 1).unwrap();
        ledger.begin(&g, "task".into(), "request".into(), 2);
        let mut complete = Progress::new(11);
        complete.transferred_bytes = 11;
        complete.verified_bytes = 11;
        complete.phase = Phase::Publishing;
        (ledger, complete)
    }

    #[test]
    fn downloads_need_an_explicit_same_caller_resume_and_can_be_discarded() {
        let mut ledger = Ledger::default();
        let g = Grant {
            rule: Rule::Download {
                source: "/test/file".into(),
                bytes: 11,
                sha256: "a".repeat(64),
            },
            ..grant()
        };
        ledger.approve(g.clone(), 1).unwrap();
        ledger.begin(&g, "task".into(), "request".into(), 2);
        assert!(ledger.recover(|_| false, 3));
        assert_eq!(
            ledger.get(33, "task", false, 3).unwrap().state,
            State::Interrupted
        );
        assert!(ledger.resume(99, "task", 4).is_err());
        assert!(ledger.resume(33, "task", 60).is_err());
        assert!(ledger.resume(33, "task", 4).is_ok());
        assert!(ledger.resume(33, "task", 4).is_err());
        let mut p = Progress::new(11);
        p.transferred_bytes = 9;
        ledger.finish("task", Err(TaskFailure::Unknown("timeout")), 20, Some(p), 5);
        let task = ledger.resume(33, "task", 6).unwrap();
        assert_eq!(task.progress.unwrap().transferred_bytes, 0);
        assert_eq!(task.request_id, "request");
        ledger.finish(
            "task",
            Err(TaskFailure::Interrupted("download_interrupted")),
            10,
            Some(p),
            7,
        );
        assert!(ledger.cancel(99, "task", 8).is_err());
        assert_eq!(
            ledger.cancel(33, "task", 8).unwrap().state,
            State::Cancelled
        );
        assert!(ledger.resume(33, "task", 9).is_err());
        assert!(!ledger.recover(|_| false, 10));
    }

    fn pending() -> (Ledger, Progress) {
        let (mut ledger, progress) = transfer();
        ledger
            .approve(
                Grant {
                    id: "verify".into(),
                    scope: "check".into(),
                    ..grant()
                },
                2,
            )
            .unwrap();
        let upload = ledger.get(33, "task", false, 2).unwrap();
        let job = Submission {
            request_id: "request".into(),
            ..submission()
        };
        assert_eq!(
            ledger.follow_grant(33, &job, Some("check"), 2),
            Err("request_conflict")
        );
        assert_eq!(
            ledger.follow_grant(34, &job, Some("check"), 2),
            Err("access_denied")
        );
        ledger.bind_check(&upload, "verify".into());
        assert_eq!(
            ledger.follow_grant(33, &job, None, 2),
            Err("request_conflict")
        );
        assert_eq!(
            ledger.follow_grant(33, &job, Some("check"), 2),
            Ok(Some("verify".into()))
        );
        assert!(ledger.start_check("task", "premature".into(), 2).is_none());
        (ledger, progress)
    }

    fn complete(ledger: &mut Ledger, progress: Progress) -> Task {
        assert!(ledger.publishing("task", progress, 4));
        ledger.finish(
            "task",
            Ok(Output::Upload {
                bytes: 11,
                sha256: "a".repeat(64),
            }),
            5,
            Some(progress),
            5,
        );
        ledger.get(33, "task", false, 5).unwrap()
    }

    #[test]
    fn delivery_survives_restart_and_never_repeats_an_uncertain_check() {
        let (mut ledger, progress) = pending();
        let upload = complete(&mut ledger, progress);
        let (check, _) = ledger.start_check("task", "child".into(), 5).unwrap();
        assert!(!valid_id(&check.request_id));
        assert!(ledger.delivery(34, &upload, 5).is_none());
        assert!(ledger.delivery(33, &upload, 60).is_none());
        assert_eq!(
            ledger.delivery(33, &upload, 5).unwrap().state,
            State::Running
        );
        let mut restored: Ledger =
            serde_json::from_slice(&serde_json::to_vec(&ledger).unwrap()).unwrap();
        assert!(restored.recover(|_| false, 6));
        let status = restored.delivery(33, &upload, 7).unwrap();
        assert_eq!(status.state, State::Unknown);
        assert_eq!(status.check.unwrap().id, "child");
        assert!(restored.start_check("task", "again".into(), 7).is_none());
        assert!(restored.revoke("verify", 7));
        let status = restored.delivery(33, &upload, 8).unwrap();
        assert!(status.check.is_none());
        assert_eq!(status.error.as_deref(), Some("check_access_lost"));
    }

    #[test]
    fn delivery_needs_original_permission_and_confirmed_publication() {
        let (mut ledger, progress) = pending();
        assert!(ledger.revoke("verify", 3));
        ledger
            .approve(
                Grant {
                    id: "different".into(),
                    scope: "check".into(),
                    ..grant()
                },
                3,
            )
            .unwrap();
        let upload = complete(&mut ledger, progress);
        assert!(ledger.start_check("task", "child".into(), 5).is_none());
        assert_eq!(
            ledger.delivery(33, &upload, 5).unwrap().error.as_deref(),
            Some("check_not_started")
        );
        for error in [
            TaskFailure::Cancelled,
            TaskFailure::Unknown("lost"),
            TaskFailure::Failed("write"),
        ] {
            let (mut ledger, progress) = pending();
            ledger.finish("task", Err(error), 5, Some(progress), 5);
            assert!(ledger.start_check("task", "child".into(), 5).is_none());
        }
    }

    #[test]
    fn delivery_keeps_space_for_the_check_when_almost_full() {
        let (mut ledger, progress) = pending();
        let grant = ledger.grants(3).next().unwrap().clone();
        for n in 1..MAX_RECORDS - 1 {
            assert!(ledger.has_room(1, 3));
            ledger.begin(&grant, n.to_string(), n.to_string(), 3);
        }
        assert!(!ledger.has_room(1, 3));
        complete(&mut ledger, progress);
        assert!(ledger.start_check("task", "child".into(), 5).is_some());
        assert_eq!(ledger.records.len(), MAX_RECORDS);
    }

    #[test]
    fn expired_authorization_removes_access_but_keeps_a_task_audit_event() {
        let (mut ledger, _) = transfer();
        assert!(ledger.compact(60));
        assert!(!ledger.compact(61));
        assert!(ledger.get(33, "task", false, 61).is_none());
        let page = ledger.audit.page(
            &zterminal_protocol::audit::Query {
                task_id: Some("task".into()),
                ..Default::default()
            },
            61,
        );
        let event = page.entries.last().unwrap();
        assert_eq!(event.event, Event::Expired);
        assert_eq!(event.state, Some(State::Unknown));
        assert_eq!(event.reason.as_deref(), Some("authorization_expired"));
    }

    #[test]
    fn cancel_wins_before_publish_and_only_cleanup_can_retry() {
        let (mut ledger, complete) = transfer();
        assert!(ledger.cancel(44, "task", 3).is_err());
        assert!(ledger.cancel(33, "task", 60).is_err());
        assert_eq!(
            ledger.cancel(33, "task", 3).unwrap().state,
            State::Cancelling
        );
        assert!(!ledger.publishing("task", complete, 3));
        assert!(ledger.recover(|_| false, 4));
        assert!(!ledger.recover(|_| false, 5));
        assert!(ledger.resumable(33, "task", 5).is_err());
        assert_eq!(
            ledger.cancel(33, "task", 5).unwrap().state,
            State::Cancelling
        );
        ledger.finish(
            "task",
            Err(TaskFailure::Cancelled),
            17,
            Some(Progress::new(11)),
            6,
        );
        assert_eq!(
            ledger.cancel(33, "task", 7).unwrap().state,
            State::Cancelled
        );
        assert!(ledger.resume(33, "task", 7).is_err());
    }

    #[test]
    fn recovery_after_publish_never_allows_automatic_or_explicit_replay() {
        let (mut ledger, complete) = transfer();
        assert!(!ledger.publishing(
            "task",
            Progress {
                verified_bytes: 10,
                ..complete
            },
            3
        ));
        assert!(!ledger.publishing("task", complete, 60));
        assert!(ledger.publishing("task", complete, 3));
        assert!(!ledger.publishing("task", complete, 3));
        assert!(ledger.cancel(33, "task", 3).is_err());
        assert!(ledger.recover(|_| false, 4));
        assert_eq!(
            ledger.get(33, "task", false, 5).unwrap().state,
            State::Unknown
        );
        assert!(ledger.resume(33, "task", 5).is_err());
        assert!(ledger.cancel(33, "task", 5).is_err());
    }

    #[test]
    fn only_the_original_caller_can_resume_and_only_once_per_interruption() {
        let (mut ledger, _) = transfer();
        ledger.finish(
            "task",
            Err(TaskFailure::Unknown("timeout")),
            30000,
            Some(Progress::new(11)),
            3,
        );
        assert_eq!(
            ledger.get(33, "request", true, 4).unwrap().state,
            State::Interrupted
        );
        assert!(ledger.resume(34, "task", 4).is_err());
        assert!(ledger.resume(33, "task", 60).is_err());
        let task = ledger.resume(33, "task", 4).unwrap();
        assert_eq!(task.request_id, "request");
        assert_eq!(task.state, State::Running);
        assert!(ledger.resume(33, "task", 4).is_err());
        assert!(ledger.revoke("g", 5));
        assert!(ledger.resume(33, "task", 6).is_err());
        assert!(ledger.cancel(33, "task", 6).is_err());
        assert!(ledger.get(33, "task", false, 6).is_none());
        let journal = ledger.audit.page(&Default::default(), 6);
        assert_eq!(journal.entries.last().unwrap().event, Event::Revoked);
    }
    #[test]
    fn logs_have_an_independent_grant_and_no_unbounded_or_hidden_sources() {
        for (path, limit) in [
            ("/srv/app.log", 0),
            ("/srv/app.log", 101),
            ("/srv/.ssh/key.log", 1),
            ("/srv/../app.log", 1),
            ("/etc/passwd", 1),
            ("/app.log", 1),
        ] {
            assert!(!allowed_rule(&Rule::ReadLogs {
                source: path.into(),
                max_lines: limit
            }));
        }
        let mut ledger = Ledger::default();
        let g = Grant {
            rule: Rule::ReadLogs {
                source: "/srv/app.log".into(),
                max_lines: 100,
            },
            ..grant()
        };
        let job = submission();
        ledger.approve(g.clone(), 1).unwrap();
        assert!(ledger.read_logs(g.uid, &job, 2).is_ok());
        assert!(ledger.read_logs(g.uid + 1, &job, 2).is_err());
        assert!(ledger.download(g.uid, &job, 2).is_err());
        assert!(ledger.authorize(g.uid, &job, None, 2).is_err());
        assert!(ledger.read_logs(g.uid, &job, g.expires_at).is_err());
    }

    #[test]
    fn paths_exclude_shell_syntax_and_traversal() {
        for program in [
            "echo",
            "//bin/a",
            "/bin/a b",
            "/bin/a;id",
            "/bin/../a",
            "/bin/a\n",
            "/bin/$(id)",
        ] {
            let mut g = grant();
            g.rule = Rule::Check {
                args: Vec::new(),
                cwd: None,
                program: program.into(),
            };
            assert!(Ledger::default().approve(g, 1).is_err());
        }
        for path in [
            "/logs/.zterminal-reserved.part",
            "/logs/../test",
            "/logs/./test",
            "/logs/",
            "/logs//file",
            "/file",
        ] {
            assert!(!allowed_rule(&Rule::Upload {
                destination: path.into(),
                bytes: 10,
                sha256: "a".repeat(64)
            }));
        }
    }
    #[test]
    fn deduplication_survives_restart_and_regrant_does_not_revive_old_access() {
        let mut ledger = Ledger::default();
        ledger.approve(grant(), 1).unwrap();
        let request = submission();
        let Ok(Admission::New(g)) = ledger.authorize(33, &request, None, 2) else {
            panic!()
        };
        ledger.begin(&g, "a".into(), request.request_id.clone(), 2);
        assert!(ledger.get(34, "a", false, 3).is_none());
        assert!(ledger.get(33, "a", false, 60).is_none());
        ledger.recover(|_| false, 3);
        let Ok(Admission::Existing(task)) = ledger.authorize(33, &request, None, 3) else {
            panic!()
        };
        assert_eq!(task.state, State::Unknown);
        assert!(ledger.revoke("g", 3));
        assert!(ledger.records.is_empty());
        assert_eq!(ledger.retired.len(), 1);
        ledger
            .approve(
                Grant {
                    id: "new".into(),
                    ..grant()
                },
                4,
            )
            .unwrap();
        assert!(ledger.get(33, "r", true, 5).is_none());
        assert!(matches!(
            ledger.authorize(33, &request, None, 5),
            Err("request_conflict")
        ));
    }
    #[test]
    fn only_the_exact_approved_file_matches_and_host_changes_revoke() {
        let mut ledger = Ledger::default();
        let hash = "a".repeat(64);
        let g = Grant {
            rule: Rule::Upload {
                destination: "/tmp/中文 test".into(),
                bytes: 4,
                sha256: hash.clone(),
            },
            ..grant()
        };
        ledger.approve(g, 1).unwrap();
        let request = submission();
        assert!(matches!(
            ledger.authorize(33, &request, Some((3, &hash)), 2),
            Err("file_not_approved")
        ));
        assert!(ledger.authorize(33, &request, None, 2).is_err());
        assert!(ledger.authorize(33, &request, Some((4, &hash)), 2).is_ok());
        ledger.invalidate_host("host", false, 2);
        assert!(ledger.authorize(33, &request, Some((4, &hash)), 2).is_err());
    }
}
