//! Forward only pointer positions and a single-use reference. Tauri's general
//! path-bearing drag events stay disabled for the renderer.
use crate::packaged;
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{DragDropEvent, State, WebviewWindow, ipc::Channel};

#[derive(serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Notice {
    Hover {
        x: f64,
        y: f64,
    },
    Leave,
    Drop {
        x: f64,
        y: f64,
        token: Option<String>,
    },
}

struct Pending {
    token: String,
    path: PathBuf,
    created: Instant,
}

impl Pending {
    fn new(paths: &[PathBuf]) -> Option<Self> {
        let [path] = paths else { return None };
        if !path.is_absolute() {
            return None;
        }
        let mut random = [0; 16];
        SystemRandom::new().fill(&mut random).ok()?;
        Some(Self {
            token: format!("{:032x}", u128::from_be_bytes(random)),
            path: path.clone(),
            created: Instant::now(),
        })
    }
    fn matches(&self, token: &str) -> bool {
        self.token == token && self.created.elapsed() < Duration::from_secs(20)
    }
}

#[derive(Default)]
pub struct Drops {
    sender: Mutex<Option<Channel<Notice>>>,
    pending: Mutex<Option<Pending>>,
}

impl Drops {
    pub fn clear(&self) {
        if let Ok(mut sender) = self.sender.lock() {
            *sender = None;
        }
        if let Ok(mut pending) = self.pending.lock() {
            *pending = None;
        }
    }
    pub fn handle(&self, event: &DragDropEvent) {
        let Ok(sender) = self.sender.lock() else {
            return;
        };
        let Some(channel) = sender.as_ref() else {
            return;
        };
        let notice = match event {
            DragDropEvent::Enter { position: p, .. } | DragDropEvent::Over { position: p } => {
                Notice::Hover { x: p.x, y: p.y }
            }
            DragDropEvent::Leave => Notice::Leave,
            DragDropEvent::Drop { paths, position } => {
                let Ok(mut pending) = self.pending.lock() else {
                    return;
                };
                *pending = Pending::new(paths);
                Notice::Drop {
                    x: position.x,
                    y: position.y,
                    token: pending.as_ref().map(|drop| drop.token.clone()),
                }
            }
            _ => return,
        };
        let _ = channel.send(notice);
    }
    pub(super) fn take(&self, token: &str) -> Result<PathBuf, &'static str> {
        self.pending
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
            .filter(|drop| drop.matches(token))
            .map(|drop| drop.path)
            .ok_or("drop_expired")
    }
}

#[tauri::command]
pub fn watch_drops(
    window: WebviewWindow,
    state: State<'_, Drops>,
    receiver: Channel<Notice>,
) -> Result<(), &'static str> {
    packaged(&window)?;
    *state.sender.lock().map_err(|_| "owner_unavailable")? = Some(receiver);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_never_cross_the_renderer_boundary_or_survive_token_reuse() {
        let path = std::path::Path::new("/fixture/local.txt").to_path_buf();
        assert!(Pending::new(&[path.clone(), path.clone()]).is_none());
        assert!(Pending::new(&[PathBuf::from("relative")]).is_none());
        let drops = Drops::default();
        let item = Pending::new(std::slice::from_ref(&path)).unwrap();
        let token = item.token.clone();
        let data = serde_json::to_string(&Notice::Drop {
            x: 1.,
            y: 2.,
            token: Some(token.clone()),
        })
        .unwrap();
        assert!(!data.contains("fixture"));
        *drops.pending.lock().unwrap() = Some(item);
        assert_eq!(drops.take(&token).unwrap(), path);
        assert!(drops.take(&token).is_err());
        let mut expired = Pending::new(&[path]).unwrap();
        expired.created -= Duration::from_secs(21);
        let token = expired.token.clone();
        *drops.pending.lock().unwrap() = Some(expired);
        assert!(drops.take(&token).is_err());
        #[cfg(target_os = "linux")]
        assert!(serde_json::from_str::<crate::owner::files::Transfer>(r#"{"op":"upload","target":{"host_id":"a","revision":"b"},"directory":"/dst","path":"/local"}"#).is_err());
    }
}
