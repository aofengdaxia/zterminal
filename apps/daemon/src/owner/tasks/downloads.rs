//! Verified files live only in this process. The caller supplies an ID, never
//! a service-side path. A failed transfer can be retried until expiry.
use super::{Manager, Shared};
use crate::adapters::{Failure, spool::Spool};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    sync::{Mutex, watch},
    time::{Instant, sleep_until},
};
use zterminal_core::tasks::Ledger;
use zterminal_ipc::tasks::Incoming;
use zterminal_protocol::{
    audit::Event,
    tasks::{Grant, Output, Reply, State},
};

struct Staged {
    grant_id: String,
    verified: bool,
    expires: Instant,
    spool: Arc<Mutex<Spool>>,
    lifetime: watch::Sender<()>,
}

#[derive(Default)]
pub(super) struct Cache(HashMap<String, Staged>);

impl Cache {
    pub fn available(&self, id: &str) -> bool {
        self.0
            .get(id)
            .is_some_and(|entry| entry.verified && entry.expires > Instant::now())
    }

    // The caller has already committed a resume with the same grant and
    // original task ID. Never take a completed file out of the fetch queue.
    pub fn partial(&mut self, id: &str, grant: &Grant) -> Option<Spool> {
        let entry = self.0.get(id)?;
        if entry.verified || entry.grant_id != grant.id || entry.expires <= Instant::now() {
            return None;
        }
        Arc::try_unwrap(self.0.remove(id)?.spool)
            .ok()
            .map(Mutex::into_inner)
    }

    pub fn discard(&mut self, id: &str) {
        self.0.remove(id);
    }

    pub fn prune(&mut self, ledger: &Ledger, now: u64) {
        self.0.retain(|_, d| {
            d.expires > Instant::now() && ledger.grants(now).any(|g| g.id == d.grant_id)
        });
    }
}

pub(super) fn cache(
    service: &Shared,
    manager: &mut Manager,
    id: &str,
    grant: &Grant,
    body: Spool,
    now: u64,
) {
    let id = id.to_owned();
    let expires =
        Instant::now() + Duration::from_secs(grant.expires_at.saturating_sub(now).min(900));
    let (lifetime, mut closed) = watch::channel(());
    manager.active.downloads.0.insert(
        id.clone(),
        Staged {
            grant_id: grant.id.clone(),
            verified: !body.sha256.is_empty(),
            expires,
            spool: Arc::new(Mutex::new(body)),
            lifetime,
        },
    );
    let weak = Arc::downgrade(service);
    tokio::spawn(async move {
        tokio::select! {
            _=closed.changed()=>{},
            _=sleep_until(expires)=>{
                if let Some(manager)=weak.upgrade(){
                    let mut manager=manager.lock().await;
                    let cache=&mut manager.active.downloads.0;
                    if cache.get(&id).is_some_and(|d| d.expires==expires) {
                        cache.remove(&id);
                    }
                }
            }
        }
    });
}

pub(super) async fn fetch(
    service: &Shared,
    uid: u32,
    id: &str,
    stream: &mut Incoming,
) -> Result<Reply, String> {
    let (mut file, mut revoked, expires) = {
        let manager = service.lock().await;
        let (mut snapshot, now) = manager.snapshot().await?;
        let ledger = &mut snapshot.data.tasks;
        let task = ledger.get(uid, id, false, now).ok_or("access_denied")?;
        if task.state != State::Succeeded || !matches!(task.result, Some(Output::Download { .. })) {
            return Err("download_not_ready".into());
        }
        let grant = ledger.grant_for(uid, id, now)?;
        let staged = manager
            .active
            .downloads
            .0
            .get(id)
            .filter(|d| d.verified && d.grant_id == grant.id && d.expires > Instant::now())
            .ok_or("download_unavailable")?;
        let file = staged.spool.clone().try_lock_owned().map_err(|_| "busy")?;
        ledger
            .audit
            .task(now, Event::FetchStarted, uid, &grant.id, &task);
        manager.storage.save(&mut snapshot).map_err(Failure::code)?;
        (file, staged.lifetime.subscribe(), staged.expires)
    };
    let send = async {
        file.rewind().await?;
        stream.file(file.len, file.sha256.clone()).await?;
        while let Some(block) = file.next().await? {
            stream.write_chunk(&block).await?;
        }
        // The receiver checks the digest and syncs its anonymous file before ACK.
        let mut receipt = [0u8];
        stream.read_chunk(&mut receipt).await?;
        Ok::<_, std::io::Error>(receipt == [1])
    };
    tokio::select! {
        biased;
        _=revoked.changed()=>return Err("access_denied".into()),
        _=sleep_until(expires)=>return Err("download_unavailable".into()),
        result=send=>if !result.unwrap_or(false){return Err("transfer_interrupted".into());},
    }
    let mut manager = service.lock().await;
    let (mut snapshot, now) = manager.snapshot().await?;
    let ledger = &mut snapshot.data.tasks;
    let grant = ledger.grant_for(uid, id, now)?;
    let task = ledger.get(uid, id, false, now).ok_or("access_denied")?;
    ledger
        .audit
        .task(now, Event::Delivered, uid, &grant.id, &task);
    manager.storage.save(&mut snapshot).map_err(Failure::code)?;
    manager.active.downloads.0.remove(id);
    Ok(Reply::Task { task })
}
