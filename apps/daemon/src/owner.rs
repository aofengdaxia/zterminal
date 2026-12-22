//! Separate service. Owner and task channels have disjoint protocols and OS identities.
mod tasks;
mod terminal;
use crate::adapters::epoch_seconds;
use crate::adapters::{
    Failure, ssh,
    storage::{Catalog, Storage},
    vault::Bytes,
};
use ring::rand::{SecureRandom, SystemRandom};
#[cfg(unix)]
use rustix::process::{self, DumpableBehavior};
use std::sync::Arc;
use std::{
    io,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use tokio::time::timeout;
use zterminal_core::{Host, Inventory, TrustedHost};
use zterminal_protocol::owner::{OwnerReply, OwnerRequest, Profile, SavedHost};

const MAX_HOSTS: usize = 48;
const APPROVAL_TTL: Duration = Duration::from_secs(300);

struct Approval {
    token: String,
    host: SavedHost,
    grants: Vec<String>,
    created: Instant,
}

impl Approval {
    fn consume(
        pending: &mut Option<Self>,
        token: &str,
        fingerprint: &str,
    ) -> Result<Self, Failure> {
        pending
            .take()
            .filter(|p| {
                p.token == token
                    && p.host.fingerprint == fingerprint
                    && p.created.elapsed() < APPROVAL_TTL
            })
            .ok_or(Failure::ConfirmationExpired)
    }
}

struct Manager {
    storage: Storage,
    pending: Option<Approval>,
    active: tasks::Active,
    sessions: std::collections::HashMap<String, tokio::sync::watch::Sender<()>>,
}

#[tokio::main(flavor = "current_thread")]
pub async fn run(identity: zterminal_ipc::service::Service, standalone: bool) -> io::Result<()> {
    #[cfg(unix)]
    process::set_dumpable_behavior(DumpableBehavior::NotDumpable)?;
    let owner = identity.owner_id();
    let storage = if standalone {
        #[cfg(unix)]
        let store = Storage::headless(owner)?;
        #[cfg(windows)]
        let store = Storage::headless(&identity.catalog_binding())?;
        store
            .load(false)
            .await
            .map_err(|_| io::Error::other("headless storage unavailable"))?;
        store
    } else {
        #[cfg(unix)]
        {
            Storage::for_user(owner)?
        }
        #[cfg(windows)]
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
    };
    let manager = Arc::new(Mutex::new(Manager {
        storage,
        pending: None,
        active: tasks::Active::default(),
        sessions: Default::default(),
    }));
    let streams = manager.clone();
    let service = manager.clone();
    tokio::select! {
        result = zterminal_ipc::owner::serve(&identity, async |request, secret| {
            Manager::handle(&manager,owner,request,secret).await
        }) => result,
        result = zterminal_ipc::tasks::serve(&identity, move |uid, request, body| {
            tasks::handle(service.clone(),uid,request,body)
        }) => result,
        result = zterminal_ipc::terminal::serve(&identity, move |open, input, output| {
            terminal::handle(streams.clone(),open,input,output)
        }) => result,
        result = crate::shutdown() => result,
    }
}

fn random_id() -> Result<String, Failure> {
    let mut bytes = [0; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| Failure::StorageUnavailable)?;
    Ok(format!("{:032x}", u128::from_be_bytes(bytes)))
}

fn host(id: &str, profile: &Profile) -> Host {
    Host {
        id: id.into(),
        alias: profile.alias.clone(),
        address: profile.address.clone(),
        port: profile.port,
        login: profile.login.clone(),
        environment: profile.environment.clone(),
    }
}

pub(crate) fn target(entry: &SavedHost) -> Result<TrustedHost, Failure> {
    Ok(TrustedHost {
        host: host(&entry.id, &entry.profile),
        fingerprint: ssh::parse_pin(&entry.fingerprint).ok_or(Failure::StorageCorrupt)?,
    })
}

fn matching_host<'a>(
    data: &'a Catalog,
    requested: &zterminal_protocol::terminal::Target,
) -> Result<&'a SavedHost, Failure> {
    let entry = data
        .hosts
        .get(&requested.host_id)
        .ok_or(Failure::NotFound)?;
    if requested.revision != entry.revision {
        return Err(Failure::AuthorizationChanged);
    }
    Ok(entry)
}

fn validate(data: &Catalog, id: &str, profile: &Profile) -> Result<(), Failure> {
    if !Inventory::default().put(host(id, profile))
        || profile.address.starts_with('-')
        || profile.alias.trim() != profile.alias
        || profile.environment.trim() != profile.environment
    {
        return Err(Failure::InvalidProfile);
    }
    if data
        .hosts
        .values()
        .any(|h| h.id != id && h.profile.alias.eq_ignore_ascii_case(&profile.alias))
    {
        return Err(Failure::DuplicateAlias);
    }
    if !data.hosts.contains_key(id) && data.hosts.len() >= MAX_HOSTS {
        return Err(Failure::CapacityReached);
    }
    Ok(())
}

// A second login or a renamed host must not silently replace an already
// trusted server key. Compare at the service boundary before issuing approval.
fn check_identity(data: &Catalog, profile: &Profile, fingerprint: &str) -> Result<(), Failure> {
    let canonical = |name: &str| {
        name.parse::<std::net::IpAddr>()
            .map(|ip| ip.to_string())
            .unwrap_or_else(|_| name.trim_end_matches('.').to_ascii_lowercase())
    };
    let address = canonical(&profile.address);
    if data.hosts.values().any(|h| {
        h.profile.port == profile.port
            && canonical(&h.profile.address) == address
            && h.fingerprint != fingerprint
    }) {
        return Err(Failure::HostKeyChanged);
    }
    Ok(())
}

impl Manager {
    async fn handle(
        manager: &Mutex<Self>,
        owner: u32,
        request: OwnerRequest,
        secret: Bytes,
    ) -> OwnerReply {
        let operation = match &request {
            OwnerRequest::PrepareTransfer { .. } => "prepare_transfer",
            OwnerRequest::TransferRule { .. } => "transfer_rule",
            OwnerRequest::Directory { .. } => "directory",
            OwnerRequest::Tasks {} => "tasks",
            OwnerRequest::TaskOutput { .. } => "task_output",
            OwnerRequest::StopTask { .. } => "stop_task",
            OwnerRequest::Archive {} => "archive",
            OwnerRequest::List => "list",
            OwnerRequest::Audit { .. } => "audit",
            OwnerRequest::Inspect { .. } => "inspect",
            OwnerRequest::Confirm { .. } => "confirm",
            OwnerRequest::Delete { .. } => "delete",
            OwnerRequest::Test { .. } => "test",
            OwnerRequest::Grants { .. } => "grants",
            OwnerRequest::Reviews { .. } => "reviews",
            OwnerRequest::Decide { .. } => "decide",
            OwnerRequest::Grant { .. } => "grant",
            OwnerRequest::Revoke { .. } => "revoke",
        };
        let reply = timeout(Duration::from_secs(14), async {
            if let OwnerRequest::Directory {
                target,
                path,
                after,
            } = request
            {
                // A slow SFTP listing must not block task publication or cancellation.
                let (host, vault, mut changed) =
                    manager.lock().await.session_target(&target).await?;
                return tokio::select! {
                    biased;
                    _=changed.changed()=>Err(Failure::AuthorizationChanged),
                    reply=ssh::files::directory(host,vault,path,after)=>reply,
                };
            }
            manager.lock().await.execute(owner, request, secret).await
        })
        .await
        .unwrap_or(Err(Failure::Timeout));
        match reply {
            Ok(value) => {
                eprintln!("owner uid={owner} operation={operation} result=ok");
                value
            }
            Err(reason) => {
                eprintln!("owner uid={owner} operation={operation} result={reason:?}");
                OwnerReply::Error {
                    code: reason.code(),
                }
            }
        }
    }

    async fn execute(
        &mut self,
        owner: u32,
        request: OwnerRequest,
        secret: Bytes,
    ) -> Result<OwnerReply, Failure> {
        use OwnerRequest::*;
        if let Confirm {
            token, fingerprint, ..
        } = request
        {
            // A single use, bounded approval. No caller-controlled connection fields here.
            let approved = Approval::consume(&mut self.pending, &token, &fingerprint)?;
            let saved = approved.host;
            let mut snapshot = self.storage.load(true).await?;
            if snapshot
                .data
                .tasks
                .grants(epoch_seconds()?)
                .any(|g| g.host_id == saved.id && !approved.grants.contains(&g.id))
            {
                return Err(Failure::AuthorizationChanged);
            }
            validate(&snapshot.data, &saved.id, &saved.profile)?;
            check_identity(&snapshot.data, &saved.profile, &saved.fingerprint)?;
            let target = target(&saved)?;
            let vault = &mut snapshot.data.vault;
            vault.store(&target, saved.profile.method, secret)?;
            ssh::verify_owner(&target, || vault.open(&target)).await?;
            let id = saved.id.clone();
            snapshot
                .data
                .tasks
                .invalidate_host(&id, false, epoch_seconds()?);
            snapshot.data.hosts.insert(id.clone(), saved);
            self.storage.save(&mut snapshot)?;
            self.active.cancel_revoked(&snapshot.data.tasks);
            self.sessions.remove(&id);
            return Ok(OwnerReply::Saved { id });
        }
        let mut snapshot = self.storage.load(false).await?;
        self.recover(&mut snapshot, epoch_seconds()?)?;
        let now = epoch_seconds()?;
        let data = &mut snapshot.data;
        match request {
            Directory { .. } => unreachable!("dispatched before taking the catalog lock"),
            PrepareTransfer {
                target: requested,
                rule,
            } => {
                use zterminal_protocol::tasks::{Grant, Rule};
                let host = matching_host(data, &requested)?;
                let direction = match rule {
                    Rule::Upload { .. } => "upload",
                    Rule::Download { .. } => "download",
                    _ => return Err(Failure::InvalidGrant),
                };
                // One immutable destination and one server-generated request ID.
                // The assistant socket rejects this UID. No reusable assistant grant.
                let id = random_id()?;
                let grant = Grant {
                    id: id.clone(),
                    uid: owner,
                    host_id: host.id.clone(),
                    scope: format!("{direction}-{id}"),
                    expires_at: now.checked_add(3600).ok_or(Failure::InvalidGrant)?,
                    review_required: false,
                    timeout_seconds: 600,
                    rule,
                };
                data.tasks.approve(grant.clone(), now).map_err(|e| {
                    if e == "capacity_reached" {
                        Failure::CapacityReached
                    } else {
                        Failure::InvalidGrant
                    }
                })?;
                self.storage.save(&mut snapshot)?;
                Ok(OwnerReply::Granted { grant })
            }
            TransferRule { task_id } => {
                let grant = data
                    .tasks
                    .grant_for(owner, &task_id, now)
                    .map_err(|_| Failure::AccessDenied)?;
                Ok(OwnerReply::Granted { grant })
            }
            Tasks {} => Ok(OwnerReply::Tasks {
                tasks: self.active.summaries(&data.tasks, now, owner),
                aliases: data
                    .hosts
                    .values()
                    .map(|h| (h.id.clone(), h.profile.alias.clone()))
                    .collect(),
            }),
            TaskOutput { task_id, after } => {
                let uid = data
                    .tasks
                    .owner_of(&task_id, now)
                    .ok_or(Failure::NotFound)?;
                let page = self
                    .active
                    .output(&data.tasks, uid, &task_id, after, now)
                    .map_err(|_| Failure::AccessDenied)?;
                Ok(OwnerReply::TaskOutput { page })
            }
            StopTask { task_id } => {
                data.tasks
                    .owner_stop(&task_id, now)
                    .map_err(|_| Failure::AccessDenied)?;
                self.storage.save(&mut snapshot)?;
                self.active.stop(&task_id)?;
                Ok(OwnerReply::StopRequested)
            }
            Archive {} => self.storage.archive(&mut snapshot, now),
            Audit { query } => Ok(OwnerReply::Audit {
                page: self.storage.audit_page(&snapshot, &query, now)?,
            }),
            Reviews {} => Ok(OwnerReply::Reviews {
                reviews: data.tasks.pending_reviews(now),
            }),
            Decide {
                id,
                plan_id,
                approve,
            } => {
                data.tasks
                    .decide_review(&id, &plan_id, approve, now)
                    .map_err(|_| Failure::ConfirmationExpired)?;
                self.storage.save(&mut snapshot)?;
                Ok(OwnerReply::Decided)
            }
            Grants {} => Ok(OwnerReply::Grants {
                grants: data
                    .tasks
                    .grants(crate::adapters::epoch_seconds()?)
                    .filter(|grant| grant.uid != owner)
                    .cloned()
                    .collect(),
            }),
            Grant {
                uid,
                host_id,
                if_revision,
                scope,
                ttl_seconds,
                timeout_seconds,
                review_required,
                rule,
            } => {
                // The owner lock covers revision validation and the durable grant.
                let host = data.hosts.get(&host_id).ok_or(Failure::NotFound)?;
                if if_revision.is_some_and(|expected| expected != host.revision) {
                    return Err(Failure::AuthorizationChanged);
                }
                #[cfg(unix)]
                let denied = uid == owner || uid == process::geteuid().as_raw();
                #[cfg(windows)]
                let denied = uid != zterminal_ipc::service::ASSISTANT;
                if denied {
                    return Err(Failure::InvalidGrant);
                }
                let now = crate::adapters::epoch_seconds()?;
                let grant = zterminal_protocol::tasks::Grant {
                    id: random_id()?,
                    uid,
                    host_id,
                    scope,
                    expires_at: now.checked_add(ttl_seconds).ok_or(Failure::InvalidGrant)?,
                    timeout_seconds,
                    review_required,
                    rule,
                };
                data.tasks
                    .approve(grant.clone(), now)
                    .map_err(|e| match e {
                        "grant_exists" => Failure::GrantExists,
                        "capacity_reached" => Failure::CapacityReached,
                        _ => Failure::InvalidGrant,
                    })?;
                self.storage.save(&mut snapshot)?;
                Ok(OwnerReply::Granted { grant })
            }
            Revoke { grant_id } => {
                if !data.tasks.revoke(&grant_id, epoch_seconds()?) {
                    return Err(Failure::NotFound);
                }
                self.storage.save(&mut snapshot)?;
                self.active.cancel_revoked(&snapshot.data.tasks);
                Ok(OwnerReply::Revoked)
            }
            List => Ok(OwnerReply::Hosts {
                hosts: std::mem::take(&mut data.hosts).into_values().collect(),
            }),
            Inspect {
                id,
                profile,
                if_revision,
            } => {
                self.pending = None;
                if let Some(expected) = if_revision
                    && id
                        .as_ref()
                        .and_then(|id| data.hosts.get(id))
                        .is_none_or(|h| h.revision != expected)
                {
                    return Err(Failure::AuthorizationChanged);
                }
                let id = match id {
                    Some(id) if data.hosts.contains_key(&id) => id,
                    Some(_) => return Err(Failure::NotFound),
                    None => random_id()?,
                };
                validate(data, &id, &profile)?;
                let fingerprint = ssh::inspect(&profile.address, profile.port).await?;
                check_identity(data, &profile, &fingerprint)?;
                let host = SavedHost {
                    id,
                    profile,
                    fingerprint,
                    revision: random_id()?,
                };
                let token = random_id()?;
                let (grants, affected) = data
                    .tasks
                    .grants(now)
                    .filter(|g| g.host_id == host.id)
                    .map(|g| (g.id.clone(), g.scope.clone()))
                    .unzip();
                self.pending = Some(Approval {
                    token: token.clone(),
                    host: host.clone(),
                    grants,
                    created: Instant::now(),
                });
                Ok(OwnerReply::Challenge {
                    token,
                    host,
                    affected,
                })
            }
            Test { id } => {
                let entry = data.hosts.get(&id).ok_or(Failure::NotFound)?;
                let target = target(entry)?;
                ssh::verify_owner(&target, || data.vault.open(&target)).await?;
                Ok(OwnerReply::Verified)
            }
            Delete { id, if_revision } => {
                self.pending = None;
                if let Some(expected) = if_revision
                    && data.hosts.get(&id).is_none_or(|h| h.revision != expected)
                {
                    return Err(Failure::AuthorizationChanged);
                }
                data.hosts.remove(&id).ok_or(Failure::NotFound)?;
                data.vault.forget(&id);
                data.tasks.invalidate_host(&id, true, epoch_seconds()?);
                self.storage.save(&mut snapshot)?;
                self.active.cancel_revoked(&snapshot.data.tasks);
                self.sessions.remove(&id);
                Ok(OwnerReply::Deleted)
            }
            Confirm { .. } => unreachable!(),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use zterminal_protocol::owner::Method;

    fn example() -> SavedHost {
        SavedHost {
            id: "one".into(),
            profile: Profile {
                alias: "orders".into(),
                address: "orders.invalid".into(),
                port: 22,
                login: "demo".into(),
                environment: "测试".into(),
                method: Method::Ed25519,
            },
            fingerprint: "pin".into(),
            revision: "example".into(),
        }
    }

    #[test]
    fn approval_is_bound_to_token_and_pin_and_consumed_even_on_failure() {
        for (token, pin, age, success) in [
            ("nonce", "pin", Duration::ZERO, true),
            ("other", "pin", Duration::ZERO, false),
            ("nonce", "changed", Duration::ZERO, false),
            ("nonce", "pin", APPROVAL_TTL, false),
        ] {
            let mut pending = Some(Approval {
                token: "nonce".into(),
                host: example(),
                grants: vec![],
                created: Instant::now() - age,
            });
            assert_eq!(Approval::consume(&mut pending, token, pin).is_ok(), success);
            assert!(matches!(
                Approval::consume(&mut pending, "nonce", "pin"),
                Err(Failure::ConfirmationExpired)
            ));
        }
    }

    #[test]
    fn saved_server_key_is_bound_to_address_and_port_for_other_logins() {
        let mut data = Catalog::default();
        let entry = example();
        let mut p = entry.profile.clone();
        data.hosts.insert(entry.id.clone(), entry);
        p.login = "another".into();
        p.address = "ORDERS.invalid.".into();
        assert!(check_identity(&data, &p, "pin").is_ok());
        assert!(matches!(
            check_identity(&data, &p, "changed"),
            Err(Failure::HostKeyChanged)
        ));
        p.port = 2222;
        assert!(check_identity(&data, &p, "changed").is_ok());
    }

    #[test]
    fn editing_preserves_identity_and_cannot_duplicate_another_hosts_name() {
        let mut data = Catalog::default();
        let entry = example();
        let mut profile = entry.profile.clone();
        data.hosts.insert(entry.id.clone(), entry);
        assert!(validate(&data, "one", &profile).is_ok());
        profile.alias = "ORDERS".into();
        assert!(matches!(
            validate(&data, "two", &profile),
            Err(Failure::DuplicateAlias)
        ));
        profile.alias = "new".into();
        profile.address = "user@orders.invalid".into();
        assert!(matches!(
            validate(&data, "two", &profile),
            Err(Failure::InvalidProfile)
        ));
    }
}
