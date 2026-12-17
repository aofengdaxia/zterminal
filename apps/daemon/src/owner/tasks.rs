//! Mutations share the owner's encrypted store and writer lock. The lock is
//! released during remote work. One worker is created only after durable admission.
use super::{Manager, random_id, target};
use crate::adapters::{
    Failure, epoch_seconds,
    ssh::jobs,
    vault::{Bytes, Vault},
};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex, oneshot};
use zterminal_core::{
    TrustedHost,
    tasks::{Admission, Ledger, TaskFailure::Unknown},
};
use zterminal_protocol::{
    VisibleHost,
    tasks::{Grant, Reply, Request},
};

type Shared = Arc<Mutex<Manager>>;

#[derive(Default)]
pub(super) struct Active(HashMap<String, (String, oneshot::Sender<()>)>);

impl Active {
    pub fn cancel_revoked(&mut self, ledger: &Ledger) {
        let now = epoch_seconds().unwrap_or(u64::MAX);
        // Dropping the sender cancels both the handshake and any active channel.
        self.0
            .retain(|_, (grant, _)| ledger.grants(now).any(|g| &g.id == grant));
    }
}

struct Work {
    id: String,
    grant: Grant,
    target: TrustedHost,
    vault: Vault,
    body: Bytes,
    revoked: oneshot::Receiver<()>,
}

pub(super) async fn handle(service: Shared, uid: u32, request: Request, body: Bytes) -> Reply {
    match dispatch(service, uid, request, body).await {
        Ok(reply) => reply,
        Err(code) => {
            eprintln!("task caller={uid} rejected={code}");
            Reply::Error { code }
        }
    }
}

async fn dispatch(
    service: Shared,
    uid: u32,
    request: Request,
    body: Bytes,
) -> Result<Reply, String> {
    if matches!(request, Request::Status {}) {
        return Ok(Reply::Status {
            status: zterminal_core::status(),
        });
    }
    let mut manager = service.lock().await;
    let mut snapshot = manager.storage.load(false).await.map_err(Failure::code)?;
    let now = epoch_seconds().map_err(Failure::code)?;
    let data = &mut snapshot.data;
    let ledger = &mut data.tasks;
    ledger.compact(now);
    ledger.recover(|id| manager.active.0.contains_key(id));
    let (job, is_upload) = match request {
        Request::Status {} => unreachable!(),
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
            return Ok(Reply::Task {
                task: ledger
                    .get(uid, &task_id, false, now)
                    .ok_or("access_denied")?,
            });
        }
        Request::Lookup { request_id } => {
            return Ok(Reply::Task {
                task: ledger
                    .get(uid, &request_id, true, now)
                    .ok_or("access_denied")?,
            });
        }
        Request::Check { job } => (job, false),
        Request::Upload { job, .. } => (job, true),
    };
    let hash = is_upload.then(|| jobs::sha256(&body));
    let grant = match ledger.authorize(uid, &job, hash.as_deref().map(|h| (body.len(), h)), now)? {
        Admission::Existing(task) => return Ok(Reply::Task { task }),
        Admission::New(grant) => grant,
    };
    if manager.active.0.len() >= 4 {
        return Err("busy".into());
    }
    let host = data.hosts.get(&job.host_id).ok_or("access_denied")?;
    let target = target(host).map_err(Failure::code)?;
    data.vault.ready(&job.host_id).map_err(Failure::code)?;
    let id = random_id().map_err(Failure::code)?;
    let task = ledger.begin(&grant, id.clone(), job.request_id, now);
    manager.storage.save(&snapshot).map_err(Failure::code)?;
    let (cancel, revoked) = oneshot::channel();
    manager
        .active
        .0
        .insert(id.clone(), (grant.id.clone(), cancel));
    eprintln!(
        "task caller={uid} id={id} action={:?} state=running",
        task.action
    );
    let work = Work {
        id,
        grant,
        target,
        vault: snapshot.data.vault,
        body,
        revoked,
    };
    tokio::spawn(run(service.clone(), work));
    Ok(Reply::Task { task })
}

async fn run(service: Shared, work: Work) {
    let Work {
        id,
        grant,
        target,
        vault,
        body,
        revoked,
    } = work;
    let start = Instant::now();
    let until_expiry = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|now| Duration::from_secs(grant.expires_at).checked_sub(now))
        .unwrap_or_default();
    let result = tokio::select! {
        biased;
        _=revoked=>Err(Unknown("authorization_changed")),
        _=tokio::time::sleep(until_expiry)=>Err(Unknown("authorization_expired")),
        _=tokio::time::sleep(Duration::from_secs(grant.timeout_seconds))=>Err(Unknown("timeout")),
        outcome=jobs::execute(target,vault,&grant,&id,body)=>outcome,
    };
    let elapsed = start.elapsed().as_millis() as u64;
    let mut manager = service.lock().await;
    manager.active.0.remove(&id);
    // Never write the old snapshot over a concurrent edit, revocation or another result.
    let saved = async {
        let mut snapshot = manager.storage.load(false).await?;
        snapshot.data.tasks.finish(&id, result, elapsed);
        manager.storage.save(&snapshot)
    }
    .await;
    eprintln!(
        "task caller={} id={id} elapsed_ms={elapsed} result_saved={}",
        grant.uid,
        saved.is_ok()
    );
}
