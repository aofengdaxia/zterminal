//! Only the packaged main window may start or drive a real shell.
//! PTY bytes go to xterm. Optional diagnostics use bounded categories only.

mod directory;

pub mod history;
mod local;
#[cfg(any(target_os = "linux", windows))]
mod managed;
pub mod script;

pub mod manuals;

pub mod quick;
use zterminal_protocol::terminal::Target;

use crate::packaged;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
};
use tauri::{State, WebviewWindow};
use tokio::sync::{mpsc, oneshot};
use zterminal_protocol::terminal::{Event, Input, Size};

struct Session {
    target: Option<Target>,
    scripts: script::Slot,

    directories: Option<Mutex<directory::Directories>>,

    recording: Option<history::Recording>,
    input: mpsc::Sender<Input>,
    output: Arc<tokio::sync::Mutex<mpsc::Receiver<Event>>>,
    _stop: oneshot::Sender<()>,
}

#[derive(Default)]
pub struct Sessions {
    next: AtomicU32,
    live: Mutex<HashMap<u32, Session>>,
}

impl Sessions {
    pub(crate) fn document_path(
        &self,
        id: u32,
        target: Option<&Target>,
        directory: u64,
        name: &str,
    ) -> Option<std::path::PathBuf> {
        self.with(id, |session| {
            match (session.target.as_ref(), target) {
                (None, None) => (),
                (Some(a), Some(b)) if a.host_id == b.host_id && a.revision == b.revision => (),
                _ => return None,
            }
            session
                .directories
                .as_ref()?
                .lock()
                .ok()?
                .resolve(directory, name)
        })
        .ok()
        .flatten()
    }
    pub fn close_all(&self) {
        if let Ok(mut sessions) = self.live.lock() {
            sessions.clear();
        }
    }
    fn with<T>(&self, id: u32, select: impl FnOnce(&Session) -> T) -> Result<T, &'static str> {
        let live = self.live.lock().map_err(|_| "session_closed")?;
        live.get(&id).map(select).ok_or("session_closed")
    }
}

#[derive(serde::Serialize)]
pub struct Opened {
    id: u32,
    tag: Option<String>,
}

fn managed_target(t: &Target) -> bool {
    cfg!(any(target_os = "linux", windows)) && !t.host_id.starts_with("personal-")
}

fn integration(
    window: &WebviewWindow,
    target: Option<&Target>,
    history_shell: bool,
) -> Result<Option<[u8; 16]>, String> {
    if target.is_none() || history_shell || quick::model::bridge::diagnostics(window) {
        return Ok(Some(history::random()?));
    }
    Ok(None)
}

#[tauri::command]
pub async fn open_terminal(
    window: WebviewWindow,
    state: State<'_, Sessions>,
    target: Option<Target>,
    size: Size,
    compatible: Option<bool>,
    history_shell: Option<bool>,
) -> Result<Opened, String> {
    packaged(&window)?;
    let compatible = compatible.unwrap_or(false);
    let history_shell = history_shell.unwrap_or(false);
    let managed = target.as_ref().is_some_and(managed_target);
    if !size.valid() || ((history_shell || compatible) && (target.is_none() || managed)) {
        return Err("invalid_frame".into());
    }
    #[cfg(any(target_os = "linux", windows))]
    let (remote, scope, bash) = if managed {
        let plan = managed::prepare(&window, target.clone()).await?;
        (plan.remote, plan.scope, plan.bash)
    } else {
        #[cfg(target_os = "linux")]
        if let Some(t) = target.as_ref() {
            quick::bridge::confirm_linux_terminal(&window, t).await?;
        }
        (
            None,
            String::new(),
            integration(&window, target.as_ref(), history_shell)?,
        )
    };
    #[cfg(not(any(target_os = "linux", windows)))]
    let (scope, bash) = (
        String::new(),
        integration(&window, target.as_ref(), history_shell)?,
    );
    let tag = bash.map(zterminal_shell::tag);
    packaged(&window)?;
    let id = state.next.fetch_add(1, Ordering::Relaxed);
    let (input, keys) = mpsc::channel(16);
    let (events, output) = mpsc::channel(32);
    let (stop, closed) = oneshot::channel();
    let scripts = script::Slot::default();
    let transport = scripts.transport.clone();
    {
        let mut live = state.live.lock().map_err(|_| "session_closed")?;
        if live.len() >= 16 {
            return Err("capacity_reached".into());
        }
        live.insert(
            id,
            Session {
                target: target.clone(),
                scripts,
                directories: tag
                    .as_deref()
                    .map(|t| Mutex::new(directory::Directories::new(t))),
                recording: tag
                    .clone()
                    .map(|t| history::Recording::new(scope, t, managed)),
                input,
                output: Arc::new(tokio::sync::Mutex::new(output)),
                _stop: stop,
            },
        );
    }
    #[cfg(any(target_os = "linux", windows))]
    if let Some((owner, target)) = remote {
        let open = zterminal_protocol::terminal::Open { target, size, bash };
        tokio::spawn(async move {
            tokio::select! {
                _ = closed => (),
                result = managed::forward(owner,open,keys,&events) => {
                    if let Err(code)=result {let _=events.send(Event::Error{code:code.into()}).await;}
                }
            }
        });
        return Ok(Opened { id, tag });
    }

    if let Some(target) = target {
        tokio::spawn(async move {
            let remote = quick::bridge::forward(
                &window,
                &target,
                size,
                compatible,
                bash,
                (keys, &events),
                transport,
            );
            tokio::select! {
                biased;
                _ = closed => (),
                result = remote => {
                    if let Err(code) = result {
                        let _ = events.send(Event::Error {code: code.into()}).await;
                    }
                }
            }
        });
        return Ok(Opened { id, tag });
    }
    std::thread::spawn(move || {
        if local::run(size, bash, keys, &events, closed).is_err() {
            let _ = events.blocking_send(Event::Error {
                code: "local_unavailable".into(),
            });
        }
    });
    Ok(Opened { id, tag })
}

#[tauri::command]
pub async fn terminal_input(
    window: WebviewWindow,
    state: State<'_, Sessions>,
    id: u32,
    frame: Input,
) -> Result<(), &'static str> {
    packaged(&window)?;
    if !frame.valid() {
        return Err("invalid_frame");
    }
    state
        .with(id, |s| s.input.clone())?
        .send(frame)
        .await
        .map_err(|_| "session_closed")
}

/// A read waits for a frame. The renderer requests the next frame only after
/// xterm consumes this one, bounding memory even when a pane is hidden.
#[tauri::command]
pub async fn terminal_read(
    window: WebviewWindow,
    state: State<'_, Sessions>,
    id: u32,
) -> Result<Event, &'static str> {
    packaged(&window)?;
    let output = state.with(id, |s| s.output.clone())?;
    let mut reader = output.try_lock().map_err(|_| "busy")?;

    loop {
        let mut event = reader.recv().await.ok_or("session_closed")?;
        if matches!(event, Event::Ready)
            && let Some(target) = state.with(id, |s| s.target.clone())?
        {
            crate::recent::connected(&window, &target.host_id);
        }
        if let Event::Data { bytes } = &mut event {
            state.with(id, |session| {
                if let Some(dirs) = &session.directories {
                    dirs.lock().map_err(|_| "session_closed")?.filter(bytes);
                }
                Ok::<_, &'static str>(())
            })??;
            if bytes.is_empty() {
                continue;
            }
        }
        return Ok(event);
    }
}

#[tauri::command]
pub async fn close_terminal(
    window: WebviewWindow,
    state: State<'_, Sessions>,
    id: u32,
) -> Result<(), &'static str> {
    packaged(&window)?;
    state.live.lock().map_err(|_| "session_closed")?.remove(&id);
    Ok(())
}
