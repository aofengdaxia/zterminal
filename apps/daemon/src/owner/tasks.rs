//! All state transitions and their audit entries share the owner's encrypted
//! snapshot. Neither local stream reads nor remote work hold the writer lock.
mod downloads;
use super::{Manager, random_id, target};
use crate::adapters::{
    Failure, epoch_seconds, spool::Spool, ssh::jobs, storage::Snapshot, vault::Vault,
};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex, oneshot, watch};
use zterminal_core::{
    TrustedHost,
    output::Transcript,
    tasks::{
        Admission, Ledger,
        TaskFailure::{Cancelled, Unknown},
    },
};
use zterminal_ipc::tasks::Incoming;
use zterminal_protocol::{
    VisibleHost,
    audit::Event,
    runbook::{Access, Target},
    tasks::{Grant, Output, OutputPage, Progress, Reply, Request, Rule, State, Summary, Task},
};

type Shared = Arc<Mutex<Manager>>;

struct Worker {
    lines: watch::Receiver<Transcript>,
    grant: String,
    _lifetime: oneshot::Sender<()>,
    cancel: watch::Sender<bool>,
    progress: watch::Receiver<Option<Progress>>,
}

#[derive(Default)]
pub(super) struct Active {
    workers: HashMap<String, Worker>,
    downloads: downloads::Cache,
}

impl Active {
    pub fn cancel_revoked(&mut self, ledger: &Ledger) {
        let now = epoch_seconds().unwrap_or(u64::MAX);
        self.downloads.prune(ledger, now);
        // Dropping the sender cancels both the handshake and any active channel.
        self.workers
            .retain(|_, w| ledger.grants(now).any(|g| g.id == w.grant));
    }

    pub(super) fn summaries(&self, ledger: &Ledger, now: u64, owner: u32) -> Vec<Summary> {
        let mut entries = ledger.summaries(now);
        for summary in &mut entries {
            summary.desktop = summary.uid == owner;
            summary.download_available = self.downloads.available(&summary.id);
            if let Some(worker) = self.workers.get(&summary.id) {
                summary.progress = *worker.progress.borrow();
            }
        }
        entries
    }

    pub(super) fn output(
        &self,
        ledger: &Ledger,
        uid: u32,
        id: &str,
        after: u64,
        now: u64,
    ) -> Result<OutputPage, &'static str> {
        let live = self.workers.get(id).map(|w| w.lines.borrow());
        ledger.output(uid, id, after, now, live.as_deref())
    }

    pub(super) fn stop(&self, id: &str) -> Result<(), Failure> {
        let worker = self.workers.get(id).ok_or(Failure::NotFound)?;
        worker.cancel.send_replace(true);
        Ok(())
    }

    fn reply(&self, ledger: &Ledger, uid: u32, now: u64, mut task: Task) -> Reply {
        if let Some(worker) = self.workers.get(&task.id) {
            task.progress = *worker.progress.borrow();
        }
        if let Some(delivery) = ledger.delivery(uid, &task, now) {
            Reply::Delivery {
                delivery: Box::new(delivery),
            }
        } else {
            Reply::Task { task }
        }
    }
}

impl Manager {
    pub(super) fn recover(&self, snapshot: &mut Snapshot, now: u64) -> Result<(), Failure> {
        let compacted = snapshot.data.tasks.compact(now);
        if snapshot
            .data
            .tasks
            .recover(|id| self.active.workers.contains_key(id), now)
            || compacted
        {
            self.storage.save(snapshot)?;
        }
        Ok(())
    }

    async fn snapshot(&self) -> Result<(Snapshot, u64), String> {
        let mut s = self.storage.load(false).await.map_err(Failure::code)?;
        let now = epoch_seconds().map_err(Failure::code)?;
        self.recover(&mut s, now).map_err(Failure::code)?;
        Ok((s, now))
    }

    async fn publish(&self, id: &str, progress: Progress) -> bool {
        let Ok((mut s, now)) = self.snapshot().await else {
            return false;
        };
        s.data.tasks.publishing(id, progress, now) && self.storage.save(&mut s).is_ok()
    }
}

struct Work {
    id: String,
    grant: Grant,
    target: TrustedHost,
    vault: Vault,
    control: jobs::Control,
    revoked: oneshot::Receiver<()>,
}

pub(super) async fn handle(service: Shared, uid: u32, request: Request, mut stream: Incoming) {
    let reply = match dispatch(&service, uid, request, &mut stream).await {
        Ok(reply) => reply,
        Err(code) => {
            // Do not persist supplied fields, transport errors, or a rejected file.
            if let Some(reason) = [
                "access_denied",
                "invalid_request",
                "file_not_approved",
                "request_conflict",
                "not_resumable",
                "outcome_uncertain",
                "plan_changed",
                "step_not_ready",
                "review_required",
                "review_expired",
                "review_rejected",
            ]
            .into_iter()
            .find(|s| *s == code)
            {
                let manager = service.lock().await;
                if let Ok((mut snapshot, now)) = manager.snapshot().await {
                    snapshot.data.tasks.audit.denied(now, uid, reason);
                    let _ = manager.storage.save(&mut snapshot);
                }
            }
            eprintln!("task caller={uid} rejected={code}");
            Reply::Error { code }
        }
    };
    let _ = stream.reply(&reply).await;
}

// Check the sender and size before taking disk space. The digest and original
// grant ID must still match under a fresh lock once the entire stream arrives.
fn preflight(
    ledger: &Ledger,
    uid: u32,
    request: &Request,
    step: Option<&zterminal_protocol::runbook::RunStep>,
    now: u64,
) -> Result<Grant, &'static str> {
    match request {
        Request::Upload { job, bytes }
        | Request::Stream { job, bytes }
        | Request::Deliver { job, bytes, .. } => {
            let grant = ledger
                .grants(now)
                .find(|g| {
                    g.uid == uid
                        && g.host_id == job.host_id
                        && g.scope == job.scope
                        && matches!(g.rule, Rule::Upload { .. })
                })
                .ok_or("access_denied")?;
            let Rule::Upload { sha256, .. } = &grant.rule else {
                unreachable!()
            };
            if let Some(step) = step {
                ledger.authorize_step(uid, step, Some((*bytes, sha256)), now)?;
            } else {
                ledger.authorize(uid, job, Some((*bytes, sha256)), now)?;
            }
            Ok(grant.clone())
        }
        Request::Resume { task_id, bytes } => {
            let grant = ledger.resumable(uid, task_id, now)?;
            if !matches!(grant.rule, Rule::Upload { bytes: n, .. } if n == *bytes) {
                return Err("file_not_approved");
            }
            Ok(grant)
        }
        _ => Err("invalid_request"),
    }
}

async fn dispatch(
    service: &Shared,
    uid: u32,
    request: Request,
    stream: &mut Incoming,
) -> Result<Reply, String> {
    if matches!(request, Request::Status {}) {
        return Ok(Reply::Status {
            status: zterminal_core::status(),
        });
    }
    if let Request::Fetch { task_id } = &request {
        return downloads::fetch(service, uid, task_id, stream).await;
    }
    // Preview and inspect are read-only. Resolve a versioned step into an
    // existing fixed operation before accepting bytes; re-check it at commit.
    let (request, run_step) = match request {
        Request::RunStep { step } => {
            let (snapshot, now) = service.lock().await.snapshot().await?;
            (
                snapshot.data.tasks.step_request(uid, &step, now)?,
                Some(step),
            )
        }
        r => (r, None),
    };
    let download = matches!(request, Request::Download { .. });
    let logs = matches!(request, Request::ReadLogs { .. });
    let plan = match &request {
        Request::Deliver {
            job, check_scope, ..
        } => Some((job, Some(check_scope.as_str()))),
        Request::Upload { job, .. } | Request::Stream { job, .. } => Some((job, None)),
        _ => None,
    };
    let mut follow = None;
    let mut body = None;
    let mut original = None;
    if matches!(
        request,
        Request::Stream { .. }
            | Request::Upload { .. }
            | Request::Resume { .. }
            | Request::Deliver { .. }
    ) {
        let grant = {
            let (s, now) = service.lock().await.snapshot().await?;
            let grant = preflight(&s.data.tasks, uid, &request, run_step.as_ref(), now)?;
            if let Some((job, scope)) = plan {
                follow = s.data.tasks.follow_grant(uid, job, scope, now)?;
            }
            grant
        };
        let spool = Spool::new(request.body_len().ok_or("invalid_request")?)?;
        if !matches!(request, Request::Upload { .. }) {
            stream.ready().await.map_err(|_| "transfer_interrupted")?;
        }
        body = Some(spool.receive(stream).await?);
        original = Some(grant.id);
    }

    let mut manager = service.lock().await;
    let (mut snapshot, now) = manager.snapshot().await?;
    let data = &mut snapshot.data;
    let ledger = &mut data.tasks;
    if original.is_some_and(|id| !ledger.grants(now).any(|g| g.id == id && g.uid == uid)) {
        return Err("access_denied".into());
    }
    if let Some((job, scope)) = plan
        && ledger.follow_grant(uid, job, scope, now)? != follow
    {
        return Err("access_denied".into());
    }
    let mut resume = false;
    let mut cleanup = false;
    let (task, grant) = match request {
        Request::Status {} | Request::Fetch { .. } | Request::RunStep { .. } => unreachable!(),
        Request::Inspect {} => {
            let hosts = data
                .hosts
                .values()
                .filter_map(|host| {
                    let permissions = ledger.scopes(uid, &host.id, now);
                    (!permissions.is_empty()).then(|| Target {
                        id: host.id.clone(),
                        alias: host.profile.alias.clone(),
                        environment: host.profile.environment.clone(),
                        permissions,
                    })
                })
                .collect();
            return Ok(Reply::Access {
                access: Access {
                    status: zterminal_core::status(),
                    observed_at: now,
                    hosts,
                },
            });
        }
        Request::Preview { book } => {
            return Ok(Reply::Plan {
                plan: ledger.preview(uid, &book, now)?,
            });
        }
        Request::RequestReview { book, plan_id } => {
            let plan = ledger.request_review(
                uid,
                &book,
                &plan_id,
                random_id().map_err(Failure::code)?,
                now,
            )?;
            manager.storage.save(&mut snapshot).map_err(Failure::code)?;
            return Ok(Reply::Plan { plan });
        }
        Request::Output { task_id, after } => {
            return Ok(Reply::Output {
                page: manager.active.output(ledger, uid, &task_id, after, now)?,
            });
        }
        Request::List {} => {
            let hosts = data
                .hosts
                .values()
                .filter_map(|host| {
                    let permissions = ledger.visible(uid, &host.id, now);
                    (!permissions.is_empty()).then(|| VisibleHost {
                        id: host.id.clone(),
                        alias: host.profile.alias.clone(),
                        environment: host.profile.environment.clone(),
                        permissions,
                    })
                })
                .collect();
            return Ok(Reply::Hosts { hosts });
        }
        Request::Get { task_id } => {
            return Ok(manager.active.reply(
                ledger,
                uid,
                now,
                ledger
                    .get(uid, &task_id, false, now)
                    .ok_or("access_denied")?,
            ));
        }
        Request::Lookup { request_id } => {
            return Ok(manager.active.reply(
                ledger,
                uid,
                now,
                ledger
                    .get(uid, &request_id, true, now)
                    .ok_or("access_denied")?,
            ));
        }
        Request::Cancel { task_id } => {
            let parent = ledger
                .get(uid, &task_id, false, now)
                .ok_or("access_denied")?;
            let task_id = if parent.state == State::Succeeded {
                let Some(check) = ledger.delivery(uid, &parent, now).and_then(|d| d.check) else {
                    return Ok(manager.active.reply(ledger, uid, now, parent));
                };
                check.id
            } else {
                task_id
            };
            let grant = ledger.grant_for(uid, &task_id, now)?;
            let task = ledger.cancel(uid, &task_id, now)?;
            let reply = manager.active.reply(
                ledger,
                uid,
                now,
                if parent.id == task.id {
                    task.clone()
                } else {
                    parent
                },
            );
            if task.action == zterminal_protocol::Action::Download && task.state == State::Cancelled
            {
                manager.storage.save(&mut snapshot).map_err(Failure::code)?;
                manager.active.downloads.discard(&task_id);
                return Ok(reply);
            }
            if task.state != State::Cancelling {
                return Ok(reply);
            }
            if let Some(worker) = manager.active.workers.get(&task_id) {
                manager.storage.save(&mut snapshot).map_err(Failure::code)?;
                worker.cancel.send_replace(true);
                return Ok(reply);
            }
            // An interrupted transfer needs a new, authenticated cleanup session.
            cleanup = true;
            (task, grant)
        }
        Request::ResumeDownload { task_id } => {
            let grant = ledger.resumable(uid, &task_id, now)?;
            if !matches!(grant.rule, Rule::Download { .. }) {
                return Err("not_resumable".into());
            }
            resume = true;
            (ledger.resume(uid, &task_id, now)?, grant)
        }
        Request::Resume { task_id, .. } => {
            let grant = ledger.resumable(uid, &task_id, now)?;
            if !matches!((&grant.rule, &body), (Rule::Upload { sha256, .. }, Some(b)) if sha256 == &b.sha256)
            {
                return Err("file_not_approved".into());
            }
            resume = true;
            (ledger.resume(uid, &task_id, now)?, grant)
        }
        Request::ReadLogs { job }
        | Request::Download { job }
        | Request::Check { job }
        | Request::Deliver { job, .. }
        | Request::Stream { job, .. }
        | Request::Upload { job, .. } => {
            let file = body.as_ref().map(|b| (b.len, b.sha256.as_str()));
            let admission = if let Some(step) = &run_step {
                ledger.authorize_step(uid, step, file, now)?
            } else if logs {
                ledger.read_logs(uid, &job, now)?
            } else if download {
                ledger.download(uid, &job, now)?
            } else {
                ledger.authorize(uid, &job, file, now)?
            };
            match admission {
                Admission::Existing(task) => {
                    let grant = ledger.grant_for(uid, &task.id, now)?;
                    ledger
                        .audit
                        .task(now, Event::Duplicate, uid, &grant.id, &task);
                    let reply = manager.active.reply(ledger, uid, now, task);
                    manager.storage.save(&mut snapshot).map_err(Failure::code)?;
                    return Ok(reply);
                }
                Admission::New(grant) => {
                    let id = random_id().map_err(Failure::code)?;
                    (ledger.begin(&grant, id, job.request_id, now), grant)
                }
            }
        }
    };
    if manager.active.workers.len() >= 4 {
        return Err("busy".into());
    }
    if let Some(step) = run_step {
        ledger.bind_step(&task, &step)?;
    }
    if let Some(check) = follow {
        ledger.bind_check(&task, check);
    }
    let reply = manager.active.reply(ledger, uid, now, task.clone());
    let host = data.hosts.get(&grant.host_id).ok_or("access_denied")?;
    let target = target(host).map_err(Failure::code)?;
    data.vault.ready(&grant.host_id).map_err(Failure::code)?;
    manager.storage.save(&mut snapshot).map_err(Failure::code)?;
    if resume && matches!(grant.rule, Rule::Download { .. }) {
        body = manager.active.downloads.partial(&task.id, &grant);
    }
    let work = manager.active.track(
        task,
        grant,
        target,
        snapshot.data.vault,
        (body, resume, cleanup),
    );
    tokio::spawn(run(service.clone(), work));
    Ok(reply)
}

impl Active {
    fn track(
        &mut self,
        task: Task,
        grant: Grant,
        target: TrustedHost,
        vault: Vault,
        transfer: (Option<Spool>, bool, bool),
    ) -> Work {
        let (body, resume, cleanup) = transfer;
        let id = task.id;
        let (lifetime, revoked) = oneshot::channel();
        let (cancel, stop) = watch::channel(cleanup);
        let (progress, updates) = watch::channel(task.progress);
        let (lines, transcript) = watch::channel(Transcript::default());
        self.workers.insert(
            id.clone(),
            Worker {
                lines: transcript,
                grant: grant.id.clone(),
                _lifetime: lifetime,
                cancel,
                progress: updates,
            },
        );
        let control = jobs::Control {
            lines,
            body,
            resume,
            stop,
            progress,
        };
        Work {
            id,
            grant,
            target,
            vault,
            control,
            revoked,
        }
    }
}

async fn run(service: Shared, mut work: Work) {
    while let Some(next) = step(&service, work).await {
        work = next;
    }
}

async fn step(service: &Shared, work: Work) -> Option<Work> {
    let Work {
        id,
        grant,
        target,
        vault,
        mut control,
        revoked,
    } = work;
    let start = Instant::now();
    let until_expiry = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|now| Duration::from_secs(grant.expires_at).checked_sub(now))
        .unwrap_or_default();
    let progress = control.progress.subscribe();
    let publish = async |p| service.lock().await.publish(&id, p).await;
    let mut result = tokio::select! {
        biased;
        _ = revoked => Err(Unknown("authorization_changed")),
        _ = tokio::time::sleep(until_expiry) => Err(Unknown("authorization_expired")),
        _ = tokio::time::sleep(Duration::from_secs(grant.timeout_seconds)) => Err(Unknown("timeout")),
        outcome = jobs::execute(target, vault, &grant, &id, &mut control, publish) => outcome,
    };
    let elapsed = start.elapsed().as_millis() as u64;
    let mut manager = service.lock().await;
    manager.active.workers.remove(&id);
    let saved = async {
        let mut snapshot = manager.storage.load(false).await?;
        let ledger = &mut snapshot.data.tasks;
        let now = epoch_seconds()?;
        let download = matches!(result, Ok(Output::Download { .. }));
        if matches!(grant.rule, Rule::Download { .. } | Rule::ReadLogs { .. })
            && *control.stop.borrow()
        {
            result = Err(Cancelled);
        }
        let interrupted = matches!(grant.rule, Rule::Download { .. })
            && matches!(
                result,
                Err(zterminal_core::tasks::TaskFailure::Interrupted(_) | Unknown("timeout"))
            )
            && control
                .body
                .as_ref()
                .and_then(Spool::prefix)
                .is_some_and(|n| n > 0);
        let staged = (interrupted || download && result.is_ok())
            && ledger.grant_for(grant.uid, &id, now).is_ok();
        ledger.save_output(&id, control.lines.borrow().clone());
        ledger.finish(&id, result, elapsed, *progress.borrow(), now);
        // Commit the upload outcome and the independent check admission
        // together. If the save fails, no check is executed.
        let next = if matches!(grant.rule, Rule::Upload { .. }) {
            let target = snapshot
                .data
                .hosts
                .get(&grant.host_id)
                .and_then(|h| super::target(h).ok());
            target.and_then(|t| {
                let (task, check) = ledger.start_check(&id, random_id().ok()?, now)?;
                Some((task, check, t))
            })
        } else {
            None
        };
        manager.storage.save(&mut snapshot)?;
        if staged && let Some(body) = control.body.take() {
            downloads::cache(service, &mut manager, &id, &grant, body, now);
        }
        Ok::<_, Failure>(next.map(|(task, check, target)| {
            manager.active.track(
                task,
                check,
                target,
                snapshot.data.vault,
                (None, false, false),
            )
        }))
    }
    .await;
    eprintln!(
        "task caller={} id={id} elapsed_ms={elapsed} result_saved={}",
        grant.uid,
        saved.is_ok()
    );
    saved.ok().flatten()
}
