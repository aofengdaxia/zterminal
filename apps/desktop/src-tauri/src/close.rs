//! Keep general events (including native drop paths) private. The renderer
//! may only answer the current OS close request, once.
use crate::packaged;
use std::sync::Mutex;
use tauri::{State, WebviewWindow, ipc::Channel};

#[derive(Default)]
struct Listener {
    receiver: Option<Channel<u32>>,
    serial: u32,
    pending: Option<u32>,
}

#[derive(Default)]
pub struct CloseGuard(Mutex<Listener>);

impl CloseGuard {
    fn listen(&self, receiver: Option<Channel<u32>>) {
        let mut state = self.0.lock().unwrap();
        state.receiver = receiver;
        state.pending = None;
    }

    pub fn clear(&self) {
        self.listen(None);
    }

    pub fn intercept(&self) -> bool {
        let mut state = self.0.lock().unwrap();
        if state.pending.is_some() {
            return true;
        }
        let ticket = state.serial.wrapping_add(1);
        let Some(receiver) = &state.receiver else {
            return false;
        };
        // A failed delivery is not permission to destroy active sessions.
        // Leave the request retryable on the next close gesture.
        if receiver.send(ticket).is_ok() {
            state.serial = ticket;
            state.pending = Some(ticket);
        }
        true
    }

    fn resolve(&self, ticket: u32) -> Result<(), &'static str> {
        let mut state = self.0.lock().unwrap();
        if state.pending != Some(ticket) {
            return Err("no_pending_close");
        }
        state.pending = None;
        Ok(())
    }
}

#[tauri::command]
pub fn watch_window_close(
    window: WebviewWindow,
    guard: State<'_, CloseGuard>,
    receiver: Channel<u32>,
) -> Result<(), &'static str> {
    packaged(&window)?;
    guard.listen(Some(receiver));
    Ok(())
}

#[tauri::command]
pub fn resolve_window_close(
    window: WebviewWindow,
    guard: State<'_, CloseGuard>,
    ticket: u32,
    proceed: bool,
) -> Result<(), &'static str> {
    packaged(&window)?;
    guard.resolve(ticket)?;
    if proceed {
        window.destroy().map_err(|_| "window_close_failed")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn coalesces_close_and_rejects_replay_and_previous_page() {
        let guard = CloseGuard::default();
        let (tx, rx) = mpsc::channel();
        assert!(!guard.intercept());
        assert!(guard.resolve(0).is_err());
        guard.listen(Some(Channel::new(move |body| {
            tx.send(body.deserialize::<u32>()?).unwrap();
            Ok(())
        })));
        assert!(guard.intercept());
        assert!(guard.intercept());
        let first = rx.try_recv().unwrap();
        assert!(rx.try_recv().is_err());
        guard.resolve(first).unwrap();
        assert!(guard.intercept());
        let second = rx.try_recv().unwrap();
        assert!(guard.resolve(first).is_err());
        guard.clear();
        assert!(guard.resolve(second).is_err());
        assert!(!guard.intercept());
    }
}
