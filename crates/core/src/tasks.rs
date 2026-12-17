//! Persistent, per-UID request identity and policy. No file contents, credentials,
//! transport or generic command arguments belong here.
use crate::valid_id;
use serde::{Deserialize, Serialize};
use zterminal_protocol::{
    Action, Permission,
    tasks::{Grant, MAX_UPLOAD, Output, Rule, State, Submission, Task},
};

const MAX_GRANTS: usize = 32;
const MAX_RECORDS: usize = 96;
const MAX_REQUEST_IDS: usize = 8192;

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ledger {
    grants: Vec<Grant>,
    records: Vec<Record>,
    #[serde(default)]
    retired: std::collections::BTreeSet<(u32, String)>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    uid: u32,
    grant_id: String,
    task: Task,
}

pub enum Admission {
    Existing(Task),
    New(Grant),
}

pub enum TaskFailure {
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
        // SSH exec uses the remote login shell. Restrict the entire command
        // to one literal executable name, with no shell syntax or arguments.
        Rule::Check { program } => {
            authorized_path(program)
                && program
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"/_.-".contains(&b))
        }
        Rule::Upload {
            destination,
            bytes,
            sha256,
        } => {
            authorized_path(destination)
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
    pub fn compact(&mut self, now: u64) {
        self.grants.retain(|g| g.expires_at > now);
        self.records.retain(|record| {
            if self.grants.iter().any(|g| g.id == record.grant_id) {
                return true;
            }
            self.retired
                .insert((record.uid, record.task.request_id.clone()));
            false
        });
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
        if !valid_id(&grant.id)
            || !valid_id(&grant.host_id)
            || !valid_id(&grant.scope)
            || matches!(grant.uid, 0 | u32::MAX)
            || !allowed_rule(&grant.rule)
            || !(1..=86400).contains(&grant.expires_at.saturating_sub(now))
            || !(1..=300).contains(&grant.timeout_seconds)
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
        self.grants.push(grant);
        Ok(())
    }

    pub fn revoke(&mut self, id: &str) -> bool {
        let before = self.grants.len();
        self.grants.retain(|g| g.id != id);
        self.compact(0);
        self.grants.len() != before
    }

    pub fn invalidate_host(&mut self, host_id: &str) {
        self.grants.retain(|g| g.host_id != host_id);
        self.compact(0);
    }

    /// Reapproval never resurrects a previous grant, even if its scope is reused.
    pub fn authorize(
        &self,
        uid: u32,
        job: &Submission,
        file: Option<(usize, &str)>,
        now: u64,
    ) -> Result<Admission, &'static str> {
        if !valid_id(&job.request_id) || !valid_id(&job.scope) || !valid_id(&job.host_id) {
            return Err("invalid_request");
        }
        let action = if file.is_some() {
            Action::Upload
        } else {
            Action::RunCheck
        };
        let grant = self
            .grants(now)
            .find(|g| {
                g.uid == uid
                    && g.host_id == job.host_id
                    && g.scope == job.scope
                    && g.rule.action() == action
            })
            .ok_or("access_denied")?;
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
        if self.records.len() >= MAX_RECORDS
            || self.records.len() + self.retired.len() >= MAX_REQUEST_IDS
        {
            return Err("capacity_reached");
        }
        Ok(Admission::New(grant.clone()))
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
        };
        self.records.push(Record {
            uid: grant.uid,
            grant_id: grant.id.clone(),
            task: task.clone(),
        });
        task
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

    pub fn finish(&mut self, id: &str, result: Result<Output, TaskFailure>, elapsed_ms: u64) {
        let Some(record) = self
            .records
            .iter_mut()
            .find(|r| r.task.id == id && r.task.state == State::Running)
        else {
            return;
        };
        let task = &mut record.task;
        task.elapsed_ms = Some(elapsed_ms);
        match result {
            Ok(out) => {
                task.state = if matches!(out,Output::Check{exit_code,..} if exit_code!=0) {
                    task.error = Some("nonzero_exit".into());
                    State::Failed
                } else {
                    State::Succeeded
                };
                task.result = Some(out);
            }
            Err(TaskFailure::Failed(reason)) => {
                task.error = Some(reason.into());
                task.state = State::Failed;
            }
            Err(TaskFailure::Unknown(reason)) => {
                task.error = Some(reason.into());
                task.state = State::Unknown;
            }
        }
    }

    /// Running records without a worker survive a restart as unknown. Do not
    /// launch another worker, even if the original reply never reached the client.
    pub fn recover(&mut self, active: impl Fn(&str) -> bool) {
        for record in &mut self.records {
            if record.task.state == State::Running && !active(&record.task.id) {
                record.task.state = State::Unknown;
                record.task.error = Some("worker_lost".into());
            }
        }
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
            timeout_seconds: 5,
            rule: Rule::Check {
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
                program: program.into(),
            };
            assert!(Ledger::default().approve(g, 1).is_err());
        }
        for path in [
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
        ledger.recover(|_| false);
        let Ok(Admission::Existing(task)) = ledger.authorize(33, &request, None, 3) else {
            panic!()
        };
        assert_eq!(task.state, State::Unknown);
        assert!(ledger.revoke("g"));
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
        ledger.invalidate_host("host");
        assert!(ledger.authorize(33, &request, Some((4, &hash)), 2).is_err());
    }
}
