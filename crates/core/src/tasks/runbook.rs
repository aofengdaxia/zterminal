//! Versioned headless manuals reference only grants already approved by the
//! owner. A preview is a consistency check, never an execution capability.
use super::{Admission, Ledger, Output, State};
use sha2::{Digest, Sha256};
use zterminal_protocol::{
    Action,
    runbook::{Book, Item, Plan, PlanState, Receipt, RunStep, Scope},
    tasks::{Request, Submission, Task},
};

const CONFLICT: &str = "request_conflict";
const INVALID: &str = "invalid_request";
type Result<T> = std::result::Result<T, &'static str>;

fn verified(task: &Task) -> bool {
    matches!(
        (task.action, &task.result),
        (Action::RunCheck, Some(Output::Check { exit_code: 0, .. }))
            | (Action::ReadLogs, Some(Output::Logs { .. }))
            | (Action::Upload, Some(Output::Upload { .. }))
            | (Action::Download, Some(Output::Download { .. }))
    )
}

fn receipt(task: &Task) -> Result<Receipt> {
    if task.state == State::Succeeded && !verified(task) {
        return Err("outcome_uncertain");
    }
    let (bytes, sha256) = match &task.result {
        Some(Output::Upload { bytes, sha256 } | Output::Download { bytes, sha256 }) => {
            (Some(*bytes), Some(sha256.clone()))
        }
        _ => (None, None),
    };
    Ok(Receipt {
        task_id: task.id.clone(),
        state: task.state,
        exit_code: task.exit_code(),
        error: task.error.clone(),
        elapsed_ms: task.elapsed_ms,
        bytes,
        sha256,
    })
}

impl Ledger {
    pub fn scopes(&self, uid: u32, host: &str, now: u64) -> Vec<Scope> {
        self.grants(now)
            .filter(|g| g.uid == uid && g.host_id == host)
            .map(|g| Scope {
                action: g.rule.action(),
                scope: g.scope.clone(),
                expires_at: g.expires_at,
                review_required: g.review_required,
                timeout_seconds: g.timeout_seconds,
            })
            .collect()
    }

    pub fn preview(&self, uid: u32, book: &Book, now: u64) -> Result<Plan> {
        if !book.valid() {
            return Err(INVALID);
        }
        let mut digest = Sha256::new();
        digest.update(b"zterminal-runbook-v1\0");
        if book.preflight {
            digest.update(b"preflight-42\0");
        }
        digest.update(uid.to_be_bytes());
        digest.update(book.version.to_be_bytes());
        // Identifier grammar excludes NUL. Bind the ordered grant IDs, which
        // also pin the approved program, log source or exact file + digest.
        for value in [&book.host_id, &book.run_id] {
            digest.update(value.as_bytes());
            digest.update([0]);
        }
        let mut expires_at = u64::MAX;
        let mut grants = Vec::with_capacity(book.steps.len());
        for step in &book.steps {
            let g = self
                .grants(now)
                .find(|g| {
                    g.uid == uid
                        && g.host_id == book.host_id
                        && g.scope == step.scope
                        && g.rule.action() == step.action
                })
                .ok_or("access_denied")?;
            expires_at = expires_at.min(g.expires_at);
            digest.update(g.id.as_bytes());
            digest.update([0]);
            grants.push(g);
        }
        let plan_id: String = digest
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let review = if grants.iter().any(|g| g.review_required) {
            Some(self.review_state(uid, book, &plan_id, &mut expires_at, now)?)
        } else {
            None
        };
        let mut steps = Vec::with_capacity(book.steps.len());
        let mut next = None;
        let mut state = Some(State::Succeeded);
        let mut satisfied = false;
        for (index, grant) in grants.into_iter().enumerate() {
            let number = (index + 1) as u8;
            let request_id = book.request_id(number);
            if self.retired.contains(&(uid, request_id.clone())) {
                return Err(CONFLICT);
            }
            let record = self
                .records
                .iter()
                .find(|r| r.uid == uid && r.task.request_id == request_id);
            let receipt = if let Some(r) = record {
                if r.plan_id.as_deref() != Some(&plan_id)
                    || r.grant_id != grant.id
                    || r.task.host_id != book.host_id
                    || r.task.action != grant.rule.action()
                    || r.task.scope != grant.scope
                    || state != Some(State::Succeeded)
                {
                    return Err(CONFLICT);
                }
                let result = receipt(&r.task)?;
                if index == 0
                    && book.preflight
                    && result.state == State::Failed
                    && result.exit_code == Some(42)
                    && result.error.as_deref() == Some("nonzero_exit")
                {
                    satisfied = true;
                }
                state = Some(result.state);
                Some(result)
            } else {
                if state == Some(State::Succeeded) {
                    next = Some(number);
                    state = None;
                }
                None
            };
            steps.push(Item {
                skipped: index > 0 && satisfied,
                number,
                request_id,
                action: grant.rule.action(),
                scope: grant.scope.clone(),
                receipt,
            });
        }
        Ok(Plan {
            preflight: book.preflight,
            run_id: book.run_id.clone(),
            host_id: book.host_id.clone(),
            version: book.version,
            plan_id,
            steps,
            review,
            expires_at,
            next,
            state: if satisfied {
                Some(PlanState::AlreadySatisfied)
            } else {
                state.map(PlanState::Task)
            },
        })
    }

    /// Run under the same lock as admission. File submissions are checked
    /// once before spooling and a second time after receiving the entire body.
    pub fn step_request(&self, uid: u32, step: &RunStep, now: u64) -> Result<Request> {
        if !step.valid() {
            return Err(INVALID);
        }
        let plan = self.preview(uid, &step.book, now)?;
        if step.plan_id != plan.plan_id {
            return Err("plan_changed");
        }
        if let Some(state) = plan.review {
            state.permitted()?;
        }
        if plan.next != Some(step.number) {
            return Err("step_not_ready");
        }
        let item = &plan.steps[usize::from(step.number) - 1];
        let job = Submission {
            request_id: item.request_id.clone(),
            host_id: plan.host_id,
            scope: item.scope.clone(),
        };
        Ok(match item.action {
            Action::RunCheck => Request::Check { job },
            Action::ReadLogs => Request::ReadLogs { job },
            Action::Download => Request::Download { job },
            Action::Upload => Request::Stream {
                job,
                bytes: step.bytes.ok_or(INVALID)?,
            },
        })
    }

    /// Reconstruct the exact job from the authorized step. Never allow a caller
    /// to pair an approved step with a different ordinary task submission.
    pub fn authorize_step(
        &self,
        uid: u32,
        step: &RunStep,
        file: Option<(usize, &str)>,
        now: u64,
    ) -> Result<Admission> {
        let (job, action) = match self.step_request(uid, step, now)? {
            Request::Check { job } => (job, Action::RunCheck),
            Request::Download { job } => (job, Action::Download),
            Request::ReadLogs { job } => (job, Action::ReadLogs),
            Request::Stream { job, bytes } if file.is_some_and(|(n, _)| n == bytes) => {
                (job, Action::Upload)
            }
            _ => return Err(INVALID),
        };
        if file.is_some() != (action == Action::Upload) {
            return Err(INVALID);
        }
        self.authorize_as(uid, &job, action, file, now, true)
    }

    pub fn bind_step(&mut self, task: &Task, step: &RunStep) -> Result<()> {
        let record = self
            .records
            .iter_mut()
            .find(|r| r.task.id == task.id)
            .ok_or(CONFLICT)?;
        if record.plan_id.is_some() || record.task.request_id != step.book.request_id(step.number) {
            return Err(CONFLICT);
        }
        record.plan_id = Some(step.plan_id.clone());
        record.review_id = self
            .reviews
            .iter()
            .find(|r| r.uid == record.uid && r.plan_id == step.plan_id)
            .map(|r| r.id.clone());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tasks::TaskFailure;
    use zterminal_protocol::{
        runbook::Step,
        tasks::{Grant, Rule},
    };

    fn grant(id: &str) -> Grant {
        Grant {
            id: id.into(),
            scope: id.into(),
            host_id: "host".into(),
            uid: 41,
            rule: Rule::Check {
                args: Vec::new(),
                cwd: None,
                program: "/opt/verify".into(),
            },
            review_required: false,
            timeout_seconds: 15,
            expires_at: 90,
        }
    }
    fn setup() -> (Ledger, RunStep) {
        let mut ledger = Ledger::default();
        for id in ["first", "second"] {
            ledger.approve(grant(id), 0).unwrap();
        }
        let book = Book {
            preflight: false,
            run_id: "trial".into(),
            version: 1,
            host_id: "host".into(),
            steps: ["first", "second"]
                .map(|s| Step {
                    action: Action::RunCheck,
                    scope: s.into(),
                })
                .into(),
        };
        let plan = ledger.preview(41, &book, 1).unwrap();
        assert_eq!(plan.next, Some(1));
        let step = RunStep {
            book,
            plan_id: plan.plan_id,
            number: 1,
            bytes: None,
        };
        (ledger, step)
    }
    fn start(ledger: &mut Ledger, step: &RunStep) {
        let Request::Check { job } = ledger.step_request(41, step, 1).unwrap() else {
            panic!()
        };
        let task = ledger.begin(
            &grant(&job.scope),
            format!("task{}", step.number),
            job.request_id,
            1,
        );
        ledger.bind_step(&task, step).unwrap();
    }
    fn check(exit_code: u32) -> Output {
        Output::Check {
            stdout: "private output".into(),
            stderr: String::new(),
            exit_code,
            truncated: false,
        }
    }
    #[test]
    fn guarded_steps_require_one_exact_owner_decision_across_restarts() {
        use zterminal_protocol::runbook::ReviewState::*;
        let (mut ledger, step) = setup();
        ledger.grants[0].review_required = true;
        let job = Submission {
            request_id: step.book.request_id(1),
            host_id: "host".into(),
            scope: "first".into(),
        };
        assert!(matches!(
            ledger.authorize(41, &job, None, 1),
            Err("review_required")
        ));
        assert!(ledger.follow_grant(41, &job, Some("first"), 1).is_err());
        assert!(ledger.authorize_step(41, &step, None, 1).is_err());
        let plan = ledger.preview(41, &step.book, 1).unwrap();
        assert_eq!(plan.review, Some(Required));
        assert!(
            ledger
                .request_review(42, &step.book, &plan.plan_id, "r1".into(), 1)
                .is_err()
        );
        assert!(
            ledger
                .request_review(41, &step.book, "wrong", "r1".into(), 1)
                .is_err()
        );
        for id in ["r1", "r2"] {
            let pending = ledger
                .request_review(41, &step.book, &plan.plan_id, id.into(), 2)
                .unwrap();
            assert_eq!(pending.review, Some(Pending));
            assert_eq!(pending.expires_at, 90);
            assert!(ledger.authorize_step(41, &step, None, 3).is_err());
        }
        let rows = ledger.pending_reviews(3);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "r1");
        assert!(ledger.decide_review("r2", &step.plan_id, true, 3).is_err());
        assert!(ledger.decide_review("r1", "wrong", true, 3).is_err());
        let mut recovered: Ledger =
            serde_json::from_slice(&serde_json::to_vec(&ledger).unwrap()).unwrap();
        recovered
            .decide_review("r1", &step.plan_id, true, 4)
            .unwrap();
        assert!(recovered.pending_reviews(4).is_empty());
        assert!(
            recovered
                .decide_review("r1", &step.plan_id, true, 4)
                .is_err()
        );
        assert!(
            recovered
                .decide_review("r1", &step.plan_id, false, 4)
                .is_err()
        );
        assert!(recovered.authorize(41, &job, None, 4).is_err());
        let mut changed = step.clone();
        changed.book.steps.swap(0, 1);
        assert!(recovered.authorize_step(41, &changed, None, 4).is_err());
        let Ok(Admission::New(g)) = recovered.authorize_step(41, &step, None, 5) else {
            panic!()
        };
        let task = recovered.begin(&g, "first-task".into(), job.request_id, 5);
        recovered.bind_step(&task, &step).unwrap();
        assert!(recovered.authorize_step(41, &step, None, 6).is_err());
        assert!(recovered.revoke("first", 6));
        assert!(recovered.authorize_step(41, &step, None, 7).is_err());
        assert_eq!(
            ledger.decide_review("r1", &step.plan_id, true, 90),
            Err("review_unavailable")
        );
        ledger.decide_review("r1", &step.plan_id, false, 4).unwrap();
        assert_eq!(
            ledger
                .request_review(41, &step.book, &step.plan_id, "r2".into(), 7)
                .unwrap()
                .review,
            Some(Rejected)
        );
        assert!(ledger.authorize_step(41, &step, None, 8).is_err());
    }

    #[test]
    fn a_review_limits_time_and_denies_stale_resumes_and_rebound_scopes() {
        use zterminal_protocol::runbook::ReviewState;
        let (mut ledger, mut step) = setup();
        step.book.steps.truncate(1);
        step.book.steps[0].action = Action::Download;
        let mut guarded = grant("first");
        guarded.rule = Rule::Download {
            source: "/test/file".into(),
            bytes: 8,
            sha256: "a".repeat(64),
        };
        guarded.review_required = true;
        guarded.expires_at = 3000;
        ledger.grants[0] = guarded.clone();
        step.plan_id = ledger.preview(41, &step.book, 2).unwrap().plan_id;
        let requested = ledger
            .request_review(41, &step.book, &step.plan_id, "approval".into(), 3)
            .unwrap();
        assert_eq!(requested.expires_at, 903);
        ledger
            .decide_review("approval", &step.plan_id, true, 4)
            .unwrap();
        let Ok(Admission::New(g)) = ledger.authorize_step(41, &step, None, 5) else {
            panic!()
        };
        let task = ledger.begin(&g, "dl".into(), step.book.request_id(1), 5);
        ledger.bind_step(&task, &step).unwrap();
        ledger.finish(
            "dl",
            Err(TaskFailure::Interrupted("interrupted")),
            5,
            Some(zterminal_protocol::tasks::Progress::new(8)),
            6,
        );
        assert!(ledger.resumable(41, "dl", 7).is_ok());
        assert!(ledger.resumable(41, "dl", 903).is_err());
        assert_eq!(
            ledger.preview(41, &step.book, 903).unwrap().review,
            Some(ReviewState::Expired)
        );
        ledger.revoke("first", 904);
        guarded.id = "replacement".into();
        ledger.approve(guarded, 905).unwrap();
        assert!(ledger.authorize_step(41, &step, None, 906).is_err());
    }

    #[test]
    fn ordered_restart_safe_and_no_output_in_preview() {
        let (mut ledger, mut step) = setup();
        assert!(ledger.preview(42, &step.book, 1).is_err());
        assert!(ledger.preview(41, &step.book, 90).is_err());
        step.number = 2;
        assert!(ledger.step_request(41, &step, 1).is_err());
        step.number = 1;
        start(&mut ledger, &step);
        assert!(ledger.step_request(41, &step, 1).is_err());
        assert_eq!(
            ledger.preview(41, &step.book, 1).unwrap().state,
            Some(PlanState::Task(State::Running))
        );
        step.number = 2;
        assert!(ledger.step_request(41, &step, 1).is_err());
        ledger.finish("task1", Ok(check(0)), 23, None, 2);
        let mut ledger: Ledger =
            serde_json::from_slice(&serde_json::to_vec(&ledger).unwrap()).unwrap();
        let mut altered = step.book.clone();
        altered.version += 1;
        assert_eq!(ledger.preview(41, &altered, 2).unwrap_err(), CONFLICT);
        start(&mut ledger, &step);
        ledger.finish("task2", Ok(check(0)), 17, None, 3);
        let result = ledger.preview(41, &step.book, 3).unwrap();
        assert_eq!(result.state, Some(PlanState::Task(State::Succeeded)));
        assert_eq!(result.next, None);
        assert!(
            !serde_json::to_string(&result)
                .unwrap()
                .contains("private output")
        );
    }
    #[test]
    fn preflight_never_advances_on_a_nonzero_exit_or_an_unconfirmed_result() {
        for (preflight, code, expected) in [
            (true, 42, Some(PlanState::AlreadySatisfied)),
            (false, 42, Some(PlanState::Task(State::Failed))),
            (true, 7, Some(PlanState::Task(State::Failed))),
            (true, 0, None),
        ] {
            let (mut ledger, mut step) = setup();
            if preflight {
                step.book.preflight = true;
                assert!(matches!(
                    ledger.step_request(41, &step, 1),
                    Err("plan_changed")
                ));
                step.plan_id = ledger.preview(41, &step.book, 1).unwrap().plan_id;
            }
            start(&mut ledger, &step);
            ledger.finish("task1", Ok(check(code)), 1, None, 2);
            let plan = ledger.preview(41, &step.book, 3).unwrap();
            let json = serde_json::to_string(&plan).unwrap();
            let recovered: Plan = serde_json::from_str(&json).unwrap();
            assert_eq!(recovered.state, expected);
            assert_eq!(plan.steps[1].skipped, preflight && code == 42);
            assert_eq!(
                plan.steps[0].receipt.as_ref().unwrap().exit_code,
                Some(code)
            );
            step.number = 2;
            assert_eq!(ledger.step_request(41, &step, 3).is_ok(), code == 0);
        }
    }

    #[test]
    fn changed_approval_nonzero_cancel_and_unknown_stop_the_plan() {
        let (mut ledger, step) = setup();
        ledger.revoke("second", 2);
        assert!(ledger.step_request(41, &step, 2).is_err());
        ledger
            .approve(
                Grant {
                    id: "new".into(),
                    ..grant("second")
                },
                2,
            )
            .unwrap();
        assert!(matches!(
            ledger.step_request(41, &step, 2),
            Err("plan_changed")
        ));
        for outcome in [
            Ok(check(3)),
            Err(TaskFailure::Cancelled),
            Err(TaskFailure::Unknown("disconnected")),
        ] {
            let (mut ledger, mut step) = setup();
            start(&mut ledger, &step);
            ledger.finish("task1", outcome, 5, None, 2);
            step.number = 2;
            assert_eq!(ledger.preview(41, &step.book, 2).unwrap().next, None);
            assert!(ledger.step_request(41, &step, 2).is_err());
        }
    }
}
