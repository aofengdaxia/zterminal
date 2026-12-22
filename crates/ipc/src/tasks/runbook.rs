//! The runner is client-side. An executor accepts one pre-authorized action
//! at a time, binding it to a durable plan. Closing the client never schedules
//! the next step. Reopening with the same input first reads the ledger.
use super::Client;
use serde::Deserialize;
use std::time::Duration;
use tokio::time::{Instant, sleep};
use zterminal_protocol::{
    Action, PROTOCOL_VERSION,
    runbook::{Access, Book, Plan, PlanState, RunStep, Step},
    tasks::{Reply, Request, State},
};

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "tool-schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct Operation {
    /// One of run_check, read_logs, upload or download. Download only stages a file.
    #[cfg_attr(feature = "tool-schema", schemars(with = "String"))]
    pub action: Action,
    /// Exact approved scope identifier from zterminal_inspect.
    pub scope: String,
    /// Upload only. A single local basename in the configured outgoing folder.
    pub file: Option<String>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "tool-schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct Manual {
    /// Opt in only for a first run_check designed for this contract. Exit
    /// 0 proceeds, 42 skips all other steps, every other nonzero exit fails.
    #[serde(default)]
    pub preflight: bool,
    /// A stable identifier chosen once for this run. Reuse it for recovery.
    pub run_id: String,
    /// Positive revision of the reviewed manual.
    pub version: u32,
    pub host_id: String,
    /// Between 1 and 32 ordered references to approved operations.
    pub steps: Vec<Operation>,
}

impl Manual {
    fn book(&self) -> Result<Book, String> {
        let mut steps = Vec::new();
        if self.steps.len() > 32 {
            return Err("invalid_runbook".into());
        }
        for s in &self.steps {
            if s.file.as_deref().is_some_and(|file| {
                s.action != Action::Upload
                    || matches!(file, "" | "." | "..")
                    || file.len() > 255
                    || file.contains(['/', '\\', ':'])
                    || file.chars().any(char::is_control)
            }) {
                return Err("invalid_local_file".into());
            }
            steps.push(Step {
                action: s.action,
                scope: s.scope.clone(),
            });
        }
        let book = Book {
            preflight: self.preflight,
            run_id: self.run_id.clone(),
            host_id: self.host_id.clone(),
            version: self.version,
            steps,
        };
        book.valid()
            .then_some(book)
            .ok_or_else(|| "invalid_runbook".into())
    }
}

// The service reports grants. The caller also knows which of its file
// channels exist. Never infer target connectivity or permission to execute
// without approval from either of these facts.
fn inspection(access: &Access, upload: bool, download: bool) -> serde_json::Value {
    let mut result = serde_json::json!(access);
    result["upload_enabled"] = upload.into();
    result["download_enabled"] = download.into();
    let mut any = false;
    for (action, name, enabled) in [
        (Action::RunCheck, "run_check", true),
        (Action::ReadLogs, "read_logs", true),
        (Action::Upload, "upload", upload),
        (Action::Download, "download", download),
    ] {
        let mut scopes = 0;
        let mut review = 0;
        for scope in access.hosts.iter().flat_map(|h| &h.permissions) {
            if scope.action == action && scope.expires_at > access.observed_at {
                scopes += 1;
                if scope.review_required {
                    review += 1;
                }
            }
        }
        let blocked = if scopes == 0 {
            Some("no_active_grant")
        } else if !enabled {
            Some("file_channel_disabled")
        } else {
            None
        };
        any |= blocked.is_none();
        result["readiness"][name] = serde_json::json!({
            "active_scopes": scopes,
            "approval_scopes": review,
            "ready": blocked.is_none(),
            "blocked_reason": blocked,
        });
    }
    result["ready"] = any.into();
    result["target_checked"] = false.into();
    result
}

impl Client {
    /// Does not open an SSH session to the managed targets, send file data or
    /// query the desktop's credentials, history or manual store.
    pub async fn inspect(&self) -> Result<serde_json::Value, String> {
        let Reply::Access { access } = self.call(Request::Inspect {}).await? else {
            return Err("incompatible_protocol".into());
        };
        if access.status.protocol_version != PROTOCOL_VERSION {
            return Err("incompatible_protocol".into());
        }
        Ok(self.identify(inspection(
            &access,
            self.uploads_enabled(),
            self.downloads_enabled(),
        )))
    }

    async fn preview(&self, book: &Book) -> Result<Plan, String> {
        let Reply::Plan { plan } = self.call(Request::Preview { book: book.clone() }).await? else {
            return Err("incompatible_protocol".into());
        };
        if plan.preflight != book.preflight
            || plan.host_id != book.host_id
            || plan.run_id != book.run_id
            || plan.version != book.version
            || plan.steps.len() != book.steps.len()
            || plan
                .steps
                .iter()
                .zip(&book.steps)
                .enumerate()
                .any(|(index, (item, step))| {
                    item.number as usize != index + 1
                        || item.scope != step.scope
                        || item.action != step.action
                        || item.request_id != book.request_id(item.number)
                })
            || plan
                .next
                .is_some_and(|n| n == 0 || n as usize > book.steps.len() || plan.state.is_some())
        {
            return Err("incompatible_protocol".into());
        }
        Ok(plan)
    }

    /// Ask for a decision. This never sends file data or starts a task.
    pub async fn request_review(&self, input: &Manual, plan_id: &str) -> Result<Plan, String> {
        let plan = self.runbook(input, None, Duration::ZERO).await?;
        if plan.plan_id != plan_id {
            return Err("plan_changed".into());
        }
        let book = input.book()?;
        let Reply::Plan { plan } = self
            .call(Request::RequestReview {
                book: book.clone(),
                plan_id: plan_id.into(),
            })
            .await?
        else {
            return Err("incompatible_protocol".into());
        };
        if plan.plan_id != plan_id
            || plan.host_id != book.host_id
            || plan.run_id != book.run_id
            || plan.review.is_none()
        {
            return Err("incompatible_protocol".into());
        }
        Ok(plan)
    }

    /// None means read-only preview or recovery. Only use an explicit plan ID
    /// returned by a previous preview. No retries of failed or unknown steps.
    pub async fn runbook(
        &self,
        input: &Manual,
        approved: Option<&str>,
        wait: Duration,
    ) -> Result<Plan, String> {
        let book = input.book()?;
        if book
            .steps
            .iter()
            .any(|step| step.action == Action::Download)
            && !self.downloads_enabled()
        {
            return Err("download_directory_required".into());
        }
        if book.steps.iter().any(|step| step.action == Action::Upload) && !self.uploads_enabled() {
            return Err("upload_directory_required".into());
        }
        let mut plan = self.preview(&book).await?;
        let Some(approved) = approved else {
            return Ok(plan);
        };
        if plan.plan_id != approved {
            return Err("plan_changed".into());
        }
        if plan.state.is_some_and(|s| !s.active()) {
            return Ok(plan);
        }
        // Avoid earlier changes when a later upload source is missing. The
        // executor independently verifies the exact approved bytes on receipt.
        for (item, op) in plan.steps.iter().zip(&input.steps) {
            if !item.skipped && item.receipt.is_none() && op.action == Action::Upload {
                self.upload_source(op.file.as_deref().ok_or("upload_source_required")?)?;
            }
        }
        let deadline = Instant::now() + wait.min(Duration::from_secs(3600));
        loop {
            if plan.plan_id != approved {
                return Err("plan_changed".into());
            }
            if let Some(number) = plan.next {
                if let Some(state) = plan.review {
                    state.permitted()?;
                }
                let mut step = RunStep {
                    book: book.clone(),
                    plan_id: plan.plan_id.clone(),
                    number,
                    bytes: None,
                };
                let op = &input.steps[usize::from(number) - 1];
                let reply = if op.action == Action::Upload {
                    self.transfer(
                        op.file.as_deref().ok_or("upload_source_required")?,
                        |bytes| {
                            step.bytes = Some(bytes);
                            Request::RunStep { step }
                        },
                    )
                    .await?
                } else {
                    self.call(Request::RunStep { step }).await?
                };
                if !matches!(reply,Reply::Task{task} if task.request_id==book.request_id(number) &&
                    task.host_id==book.host_id && task.scope==op.scope && task.action==op.action)
                {
                    return Err("incompatible_protocol".into());
                }
                plan = self.preview(&book).await?;
                if plan.plan_id != approved || plan.steps[usize::from(number) - 1].receipt.is_none()
                {
                    return Err("outcome_uncertain".into());
                }
            } else if plan.state == Some(PlanState::Task(State::Running))
                && Instant::now() < deadline
            {
                sleep(Duration::from_millis(if self.executor().is_some() {
                    900
                } else {
                    250
                }))
                .await;
                plan = self.preview(&book).await?;
            } else {
                return Ok(plan);
            }
            if Instant::now() >= deadline {
                return Ok(plan);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn readiness_requires_a_live_grant_and_matching_channel() {
        let mut access: Access = serde_json::from_value(serde_json::json!({
            "status": {"protocol_version": PROTOCOL_VERSION, "service_version": "0.1.0"},
            "observed_at": 100, "hosts": [{"id":"h", "alias": "lab", "environment": "test",
                "permissions": [
                    {"action":"upload", "scope":"conf", "review_required":true, "expires_at":101, "timeout_seconds":2},
                    {"action":"download", "scope":"log", "expires_at":100, "timeout_seconds":2}
                ]}]
        })).unwrap();
        let off = inspection(&access, false, true);
        assert_eq!(off["ready"], false);
        assert_eq!(
            off["readiness"]["upload"]["blocked_reason"],
            "file_channel_disabled"
        );
        assert_eq!(
            off["readiness"]["download"]["blocked_reason"],
            "no_active_grant"
        );
        let on = inspection(&access, true, false);
        assert_eq!(on["ready"], true);
        assert_eq!(on["readiness"]["upload"]["approval_scopes"], 1);
        assert_eq!(on["target_checked"], false);
        access.hosts[0].permissions[0].action = Action::Download;
        assert_eq!(inspection(&access, true, false)["ready"], false);
        assert_eq!(inspection(&access, false, true)["ready"], true);
        access.hosts[0].permissions[0].action = Action::ReadLogs;
        assert_eq!(inspection(&access, false, false)["ready"], true);
        access.hosts[0].permissions.clear();
        assert_eq!(inspection(&access, true, true)["ready"], false);
    }

    #[test]
    fn local_names_never_enter_executor_messages() {
        let mut manual:Manual=serde_json::from_str(r#"{"host_id":"h","run_id":"unit","version":1,"steps":[{"action":"upload","scope":"release","file":"private-name.zip"}]}"#).unwrap();
        let book = manual.book().unwrap();
        assert!(
            !serde_json::to_string(&book)
                .unwrap()
                .contains("private-name")
        );
        for name in ["", "..", "../app", r"sub\app", "app:config", "cmd\n"] {
            manual.steps[0].file = Some(name.to_owned());
            assert!(manual.book().is_err());
        }
        manual.steps[0].file = Some("app".into());
        manual.steps[0].action = Action::RunCheck;
        assert!(manual.book().is_err());
    }
}
