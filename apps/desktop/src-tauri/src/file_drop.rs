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
        count: usize,
    },
}

pub(crate) const MAX_UPLOADS: usize = 96;

struct Pending {
    token: String,
    paths: Vec<PathBuf>,
    created: Instant,
}

impl Pending {
    fn new(paths: &[PathBuf]) -> Option<Self> {
        let limit = if cfg!(target_os = "macos") {
            MAX_UPLOADS
        } else {
            1
        };
        Self::with_limit(paths, limit)
    }
    fn with_limit(paths: &[PathBuf], limit: usize) -> Option<Self> {
        if paths.is_empty() || paths.len() > limit || paths.iter().any(|p| !p.is_absolute()) {
            return None;
        }
        let mut random = [0; 16];
        SystemRandom::new().fill(&mut random).ok()?;
        Some(Self {
            token: format!("{:032x}", u128::from_be_bytes(random)),
            paths: paths.to_vec(),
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
                    count: paths.len(),
                }
            }
            _ => return,
        };
        let _ = channel.send(notice);
    }
    pub(super) fn take(&self, token: &str) -> Result<PathBuf, &'static str> {
        let mut paths = self.take_many(token)?;
        if paths.len() != 1 {
            return Err("invalid_local_file");
        }
        paths.pop().ok_or("drop_expired")
    }
    pub(super) fn take_many(&self, token: &str) -> Result<Vec<PathBuf>, &'static str> {
        let mut slot = self.pending.lock().map_err(|_| "drop_expired")?;
        if !slot.as_ref().is_some_and(|drop| drop.matches(token)) {
            return Err("drop_expired");
        }
        slot.take().map(|drop| drop.paths).ok_or("drop_expired")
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
    fn grouped_drops_are_bounded_single_use_and_not_silently_reduced_to_one() {
        let paths = vec![PathBuf::from("/fixture/a"), PathBuf::from("/fixture/b")];
        assert!(Pending::with_limit(&[], MAX_UPLOADS).is_none());
        assert!(Pending::with_limit(&paths, 1).is_none());
        assert!(
            Pending::with_limit(&vec![paths[0].clone(); MAX_UPLOADS + 1], MAX_UPLOADS).is_none()
        );
        assert!(
            Pending::with_limit(&[paths[0].clone(), PathBuf::from("relative")], MAX_UPLOADS)
                .is_none()
        );
        let drops = Drops::default();
        for single in [true, false] {
            let item = Pending::with_limit(&paths, MAX_UPLOADS).unwrap();
            let token = item.token.clone();
            *drops.pending.lock().unwrap() = Some(item);
            assert!(drops.take_many("wrong").is_err());
            if single {
                assert!(drops.take(&token).is_err())
            } else {
                assert_eq!(drops.take_many(&token).unwrap(), paths)
            }
            assert!(drops.take_many(&token).is_err());
        }
    }

    #[test]
    fn paths_never_cross_the_renderer_boundary_or_survive_token_reuse() {
        let path = std::path::Path::new("/fixture/local.txt").to_path_buf();
        #[cfg(not(target_os = "macos"))]
        assert!(Pending::new(&[path.clone(), path.clone()]).is_none());
        assert!(Pending::new(&[PathBuf::from("relative")]).is_none());
        let drops = Drops::default();
        let item = Pending::new(std::slice::from_ref(&path)).unwrap();
        let token = item.token.clone();
        let data = serde_json::to_string(&Notice::Drop {
            x: 1.,
            y: 2.,
            token: Some(token.clone()),
            count: 1,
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
