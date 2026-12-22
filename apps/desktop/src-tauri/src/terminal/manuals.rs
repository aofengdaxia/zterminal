//! Personal manuals are owner-only snapshots. No IPC to assistants, user
//! scripts, raw terminal transcripts, execution or background replay here.
use super::{Sessions, history};
use crate::{packaged, vault::Vault};
use ring::{aead, digest};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::Read,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, State, WebviewWindow};
use zeroize::Zeroizing;
use zterminal_core::manuals::{
    Draft, Edition, MAX_EDITIONS, Record, Selection, latest, plan, reusable, save, sensitive,
};
use zterminal_protocol::terminal::Target;

type Result<T> = std::result::Result<T, &'static str>;
const STORAGE: &str = "manual_storage";
#[cfg(any(target_os = "linux", windows))]
const UNAVAILABLE: &str = "manual_target";
const CATALOG: &str = "catalog.v1";
const MAX_STORE: usize = 2 * 1024 * 1024;

pub(crate) struct Receipt {
    pub id: String,
    pub action: &'static str,
    pub time: u64,
    pub bytes: Option<u64>,
    pub sha256: Option<String>,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hash(data: impl AsRef<[u8]>) -> String {
    hex(digest::digest(&digest::SHA256, data.as_ref()).as_ref())
}

fn clock() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| STORAGE)?
        .as_millis() as u64)
}

fn projected(scope: &str, entries: Vec<history::Entry>, receipts: Vec<Receipt>) -> Vec<Record> {
    let mut rows = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for e in entries {
        let eligible = e.code == 0 && e.source != history::Source::Book && reusable(&e.command);
        let kind = match (eligible, e.source) {
            (false, _) => "gap",
            (true, history::Source::Assistant) => "assistant",
            _ => "manual",
        };
        // Do not forward the terminal integration tag to the library.
        let session = hash(e.session);
        let key = hash(format!(
            "{scope}/{session}/{}/{kind}/{}:{}",
            e.time, e.cwd, e.command
        ));
        if !seen.insert(key.clone()) {
            continue;
        }
        rows.push(Record {
            key,
            session,
            time: e.time,
            kind: kind.into(),
            command: eligible.then_some(e.command),
            cwd: (eligible && e.cwd != "…" && !sensitive(&e.cwd)).then_some(e.cwd),
            bytes: None,
            sha256: None,
        });
    }
    for r in receipts {
        rows.push(Record {
            key: format!("task_{}", r.id),
            session: String::new(),
            time: r.time.saturating_mul(1000),
            kind: r.action.into(),
            command: None,
            cwd: None,
            bytes: r.bytes,
            sha256: r.sha256,
        });
    }
    // History and task journals are newest first. Retain the submission order
    // for commands sharing a clock tick.
    rows.reverse();
    rows.sort_by_key(|r| r.time);
    rows
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    List {},
    Sources {
        session: Option<String>,
        target: Option<Target>,
    },
    Save {
        target: Option<Target>,
        draft: Draft,
    },
    Delete {
        book: Selection,
    },
    Plan {
        book: Selection,
        target: Option<Target>,
        terminal: u32,
        values: Vec<Option<String>>,
    },
}

fn catalog<T>(
    base: &Path,
    write: bool,
    action: impl FnOnce(&mut Vec<Edition>) -> Result<T>,
) -> Result<T> {
    let vault = Vault::open_directory(base, "manuals-v1")?;
    let existing = vault.read(CATALOG)?;
    if existing.is_none() && !write {
        return action(&mut vec![]);
    }
    let key = vault.master(existing.is_none() && vault.empty_except_lock()?)?;
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, key.as_ref()).map_err(|_| STORAGE)?,
    );
    let aad = aead::Aad::from(b"zterminal/manuals/v1");
    let mut books: Vec<Edition> = if let Some(file) = existing {
        let mut data = Zeroizing::new(Vec::new());
        file.take((MAX_STORE + 1) as u64)
            .read_to_end(&mut data)
            .map_err(|_| STORAGE)?;
        if data.len() > MAX_STORE {
            return Err(STORAGE);
        }
        let (nonce, body) = data.split_at_mut_checked(12).ok_or(STORAGE)?;
        let nonce = aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| STORAGE)?;
        let json = key.open_in_place(nonce, aad, body).map_err(|_| STORAGE)?;
        serde_json::from_slice(json).map_err(|_| STORAGE)?
    } else {
        vec![]
    };
    if books.len() > MAX_EDITIONS || !books.iter().all(Edition::valid) {
        return Err(STORAGE);
    }
    let result = action(&mut books)?;
    if write {
        let nonce = history::random::<12>()?;
        let mut body = serde_json::to_vec(&books).map_err(|_| STORAGE)?;
        key.seal_in_place_append_tag(aead::Nonce::assume_unique_for_key(nonce), aad, &mut body)
            .map_err(|_| STORAGE)?;
        if body.len() + nonce.len() > MAX_STORE {
            return Err("manual_capacity");
        }
        vault.replace(CATALOG, &[&nonce[..], &body].concat())?;
    }
    Ok(result)
}

#[cfg(any(target_os = "linux", windows))]
async fn managed(
    w: &WebviewWindow,
    target: &Target,
    include: bool,
) -> Result<(String, Vec<Receipt>)> {
    use zterminal_protocol::{
        Action,
        owner::{OwnerReply, OwnerRequest},
        tasks::State,
    };
    let client = crate::owner::client(w)?;
    let Ok(OwnerReply::Hosts { hosts }) = client.call(OwnerRequest::List, &[]).await else {
        return Err(UNAVAILABLE);
    };
    let host = hosts
        .iter()
        .find(|h| h.id == target.host_id && h.revision == target.revision)
        .ok_or(UNAVAILABLE)?;
    let scope = history::scope(Some(host));
    if !include {
        return Ok((scope, vec![]));
    }
    let Ok(OwnerReply::Tasks { tasks, .. }) = client.call(OwnerRequest::Tasks {}, &[]).await else {
        return Err(UNAVAILABLE);
    };
    let receipts = tasks
        .into_iter()
        .filter(|t| {
            t.host_id == host.id
                && t.state == State::Succeeded
                && t.exit_code.is_none_or(|c| c == 0)
        })
        .map(|t| Receipt {
            id: t.id,
            time: t.created_at,
            bytes: t.progress.map(|p| p.total_bytes as u64),
            sha256: None,
            action: match t.action {
                Action::Upload => "upload",
                Action::Download => "download",
                Action::RunCheck => "run_check",
                Action::ReadLogs => "read_logs",
            },
        })
        .collect();
    Ok((scope, receipts))
}

async fn resolve(
    w: &WebviewWindow,
    target: &Target,
    include: bool,
) -> Result<(String, Vec<Receipt>)> {
    #[cfg(any(target_os = "linux", windows))]
    if super::managed_target(target) {
        return managed(w, target, include).await;
    }
    let scope = super::quick::history_scope(w, target)?;
    let receipts = if include {
        super::quick::bridge::receipts(w, target)?
    } else {
        vec![]
    };
    Ok((scope, receipts))
}

#[tauri::command]
pub async fn manuals(
    window: WebviewWindow,
    state: State<'_, Sessions>,
    request: Action,
) -> Result<Value> {
    packaged(&window)?;
    let base = window.path().app_local_data_dir().map_err(|_| STORAGE)?;
    let target = match &request {
        Action::Sources { target, .. }
        | Action::Save { target, .. }
        | Action::Plan { target, .. } => target.as_ref(),
        _ => None,
    };
    let include = matches!(
        &request,
        Action::Sources { .. }
            | Action::Save {
                draft: Draft { parent: None, .. },
                ..
            }
    );
    let (scope, receipts) = match target {
        Some(t) => resolve(&window, t, include).await?,
        None => (history::scope(None), vec![]),
    };
    packaged(&window)?;
    if let Action::Plan { terminal, .. } = &request {
        let active = state.with(*terminal, |s| {
            s.recording.as_ref().and_then(history::Recording::identity)
        })?;
        if !active.is_some_and(|(bound, _)| bound == scope) {
            return Err("manual_history_required");
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let sources = if include {
            projected(&scope, history::records(&base, &scope)?, receipts)
        } else {
            vec![]
        };
        match request {
            Action::Sources { session, .. } => {
                Ok(json!({"rows":sources,"session":session.map(hash)}))
            }
            Action::List {} => catalog(&base, false, |b| Ok(json!(b))),
            Action::Save { draft, target } => catalog(&base, true, |b| {
                save(
                    b,
                    draft,
                    target.map(|t| t.host_id),
                    scope,
                    &sources,
                    hex(&history::random::<16>()?),
                    clock()?,
                )?;
                Ok(json!(b.last()))
            }),
            Action::Delete { book } => catalog(&base, true, |b| {
                latest(b, &book)?;
                b.retain(|entry| entry.id != book.id);
                Ok(Value::Null)
            }),
            Action::Plan {
                book,
                values,
                target,
                ..
            } => catalog(&base, false, |b| {
                Ok(json!(plan(
                    b,
                    &book,
                    &scope,
                    target.as_ref().map(|t| t.host_id.as_str()),
                    &values,
                )?))
            }),
        }
    })
    .await
    .map_err(|_| STORAGE)?
}

#[cfg(test)]
mod tests;
