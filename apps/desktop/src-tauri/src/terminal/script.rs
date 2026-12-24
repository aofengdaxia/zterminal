//! Reviewed scripts are a separate operation on one *live* desktop session.
//! No PTY paste, extra login, file upload, model-supplied argv or fallback host.
mod runner;

use super::{Session, Sessions, managed_target, quick};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock, Weak};
use tauri::{State, WebviewWindow, ipc::Channel};
use tokio::sync::mpsc;
use zterminal_ssh::Connection;

type Result<T> = std::result::Result<T, &'static str>;
pub(super) use runner::CompatJob;
pub(crate) type Transport = Arc<OnceLock<Link>>;

#[derive(Clone)]
pub(crate) enum Link {
    Standard(Weak<Connection>),
    Compatible(mpsc::Sender<CompatJob>),
}

#[derive(Default)]
pub(super) struct Slot {
    pub(super) transport: Transport,
    serial: u32,
    active: Option<mpsc::Sender<()>>,
}

impl Slot {
    fn next(&self) -> Result<u32> {
        if self.active.is_some() {
            return Err("script_busy");
        }
        self.serial.checked_add(1).ok_or("session_closed")
    }

    fn begin(&mut self, job: u32) -> Result<mpsc::Receiver<()>> {
        if job != self.next()? {
            return Err("script_changed");
        }
        let (stop, cancelled) = mpsc::channel(1);
        self.serial = job;
        self.active = Some(stop);
        Ok(cancelled)
    }

    fn stop(&mut self, job: u32) -> Result<()> {
        if job == self.serial {
            // Keep the slot occupied through channel/process cleanup.
            if let Some(stop) = self.active.as_mut() {
                let _ = stop.try_send(());
            }
            return Ok(());
        }
        // The stop IPC can overtake the start. Invalidate its ticket.
        if self.next()? == job {
            self.serial = job;
            return Ok(());
        }
        Err("script_changed")
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Bash,
    PowerShell,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Inspect,
    Run {
        job: u32,
        engine: Engine,
        directory: Option<u64>,
        revision: String,
        script: String,
    },
    Stop {
        job: u32,
    },
}

fn valid(script: &str) -> bool {
    fn visible(c: char) -> bool {
        match c {
            '\t' | '\n' => true,
            '\u{ad}'
            | '\u{61c}'
            | '\u{180e}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}'
            | '\u{feff}' => false,
            _ => !c.is_control(),
        }
    }
    script.len() <= 24 * 1024 && !script.trim().is_empty() && script.chars().all(visible)
}

struct Plan {
    engine: Engine,
    directory: Option<(u64, String)>,
    remote: Option<Link>,
}

impl Plan {
    fn inspect(session: &Session) -> Result<Self> {
        if session.input.is_closed() {
            return Err("session_closed");
        }
        let remote = match session.target.as_ref() {
            None => None,
            Some(t) if managed_target(t) => return Err("script_unsupported"),
            Some(_) => match session.scripts.transport.get() {
                None => return Err("script_unsupported"),
                Some(Link::Standard(conn)) if conn.strong_count() == 0 => {
                    return Err("session_closed");
                }
                Some(Link::Compatible(channel)) if channel.is_closed() => {
                    return Err("session_closed");
                }
                Some(link) => Some(link.clone()),
            },
        };
        let engine = if cfg!(windows) && remote.is_none() {
            Engine::PowerShell
        } else {
            Engine::Bash
        };
        // Only use a private hint from the same session. It never determines
        // where the script is authorized or which interpreter to launch.
        let directory = if let Some(dirs) = &session.directories {
            dirs.lock()
                .map_err(|_| "session_closed")?
                .latest()
                .map(|(index, path)| (index, path.to_owned()))
        } else {
            None
        };
        if directory
            .as_ref()
            .is_some_and(|(_, path)| (engine == Engine::Bash) != path.starts_with('/'))
        {
            return Err("script_changed");
        }
        Ok(Self {
            engine,
            directory,
            remote,
        })
    }

    fn key(&self) -> Option<u64> {
        self.directory.as_ref().map(|(key, _)| *key)
    }
}

#[tauri::command]
pub async fn terminal_script(
    window: WebviewWindow,
    state: State<'_, Sessions>,
    id: u32,
    request: Request,
    progress: Channel<Value>,
) -> Result<Value> {
    crate::packaged(&window)?;
    let Request::Run {
        job,
        engine,
        directory,
        revision,
        script,
    } = request
    else {
        let mut live = state.live.lock().map_err(|_| "session_closed")?;
        let session = live.get_mut(&id).ok_or("session_closed")?;
        if let Request::Stop { job } = request {
            session.scripts.stop(job)?;
            return Ok(Value::Null);
        }
        let plan = Plan::inspect(session)?;
        return Ok(json!({
            "engine":plan.engine, "job":session.scripts.next()?,
            "directory":plan.key(), "remote":plan.remote.is_some(),
        }));
    };
    if !valid(&script) {
        return Err("script_invalid");
    }
    quick::model::bridge::check_revision(&window, &revision)?;
    if let Some(target) = state.with(id, |s| s.target.clone())? {
        if managed_target(&target) {
            return Err("script_unsupported");
        }
        quick::bridge::service_label(&window, &target)?;
    }
    crate::packaged(&window)?;
    let (plan, mut stop, input) = {
        let mut live = state.live.lock().map_err(|_| "session_closed")?;
        let session = live.get_mut(&id).ok_or("session_closed")?;
        let plan = Plan::inspect(session)?;
        if plan.engine != engine || plan.key() != directory {
            return Err("script_changed");
        }
        (plan, session.scripts.begin(job)?, session.input.clone())
    };
    let result = runner::run(plan, script, Some(progress), async {
        tokio::select! {
            _ = stop.recv() => "script_stopped",
            _ = input.closed() => "session_closed",
        }
    })
    .await;
    let mut live = state.live.lock().map_err(|_| "session_closed")?;
    if let Some(session) = live.get_mut(&id) {
        session.scripts.active = None;
    }
    result
}

#[cfg(test)]
pub(crate) mod tests;
