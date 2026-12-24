//! Inline SSH passwords are platform controls above the main webview. The
//! renderer supplies placement and a short-lived handle, never password bytes.
use super::{INVALID, Method, Profile, Result, Secret, Target, store};
use serde::Deserialize;
use std::{cell::RefCell, collections::HashMap};
use tauri::WebviewWindow;
use zeroize::Zeroizing;

#[cfg_attr(target_os = "macos", path = "password/macos.rs")]
#[cfg_attr(target_os = "linux", path = "password/linux.rs")]
#[cfg_attr(windows, path = "password/windows.rs")]
mod platform;

const UNAVAILABLE: &str = "password_field_unavailable";

#[derive(Deserialize, Clone, Copy)]
#[serde(deny_unknown_fields)]
pub struct Frame {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

impl Frame {
    fn valid(self) -> bool {
        self.x < 65536
            && self.y < 65536
            && (20..=8192).contains(&self.width)
            && (10..=512).contains(&self.height)
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Open {
        saved: Option<Target>,
        managed: bool,
    },
    Place {
        id: String,
        frame: Option<Frame>,
        reveal: bool,
        focus: bool,
    },
    Close {
        id: String,
    },
}

struct Field {
    saved: Option<Target>,
    managed: bool,
    control: platform::Control,
}

thread_local! {
    static FIELDS: RefCell<HashMap<String, Field>> = RefCell::new(HashMap::new());
}

pub(crate) fn clear() {
    FIELDS.with(|fields| {
        if let Ok(mut fields) = fields.try_borrow_mut() {
            fields.clear();
        }
    });
}

pub(crate) fn conceal() {
    FIELDS.with(|fields| {
        if let Ok(mut fields) = fields.try_borrow_mut() {
            for field in fields.values_mut() {
                field.control.mask();
            }
        }
    });
}

async fn main_thread<T: Send + 'static>(
    window: &WebviewWindow,
    run: impl FnOnce(&WebviewWindow, &mut HashMap<String, Field>) -> Result<T> + Send + 'static,
) -> Result<T> {
    crate::packaged(window)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let native = window.clone();
    window
        .run_on_main_thread(move || {
            if tx.is_closed() {
                return;
            }
            let result = crate::packaged(&native).and_then(|()| {
                FIELDS.with(|fields| {
                    let mut fields = fields.try_borrow_mut().map_err(|_| UNAVAILABLE)?;
                    run(&native, &mut fields)
                })
            });
            let _ = tx.send(result);
        })
        .map_err(|_| UNAVAILABLE)?;
    rx.await.map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub async fn host_password(window: WebviewWindow, request: Request) -> Result<Option<String>> {
    crate::packaged(&window)?;
    match request {
        Request::Open { saved, managed } => {
            let initial = if let Some(target) = &saved {
                let record = store::open(&window)?.take(target)?;
                if managed || record.host.profile.method != Method::Password {
                    return Err(INVALID);
                }
                Some(record.secret)
            } else {
                None
            };
            main_thread(&window, move |window, fields| {
                // Settings and a new-tab dialog can be open simultaneously.
                if fields.len() >= 4 {
                    return Err(UNAVAILABLE);
                }
                let id = store::id()?;
                let control =
                    platform::Control::new(window, initial.as_ref().map_or("", |s| &s.value))?;
                fields.insert(
                    id.clone(),
                    Field {
                        saved,
                        managed,
                        control,
                    },
                );
                Ok(Some(id))
            })
            .await
        }
        Request::Place {
            id,
            frame,
            reveal,
            focus,
        } => {
            main_thread(&window, move |_, fields| {
                if frame.is_some_and(|f| !f.valid()) {
                    return Err(UNAVAILABLE);
                }
                let field = fields.get_mut(&id).ok_or(UNAVAILABLE)?;
                field
                    .control
                    .place(frame, reveal && frame.is_some(), focus)?;
                Ok(None)
            })
            .await
        }
        Request::Close { id } => {
            main_thread(&window, move |_, fields| {
                fields.remove(&id);
                Ok(None)
            })
            .await
        }
    }
}

async fn read(
    window: &WebviewWindow,
    id: String,
    managed: bool,
) -> Result<(Option<Target>, Zeroizing<String>)> {
    main_thread(window, move |_, fields| {
        let field = fields.get_mut(&id).ok_or(UNAVAILABLE)?;
        if field.managed != managed {
            return Err(INVALID);
        }
        field.control.mask();
        #[cfg(windows)]
        if managed {
            // Let the managed confirmation prompt use WinSafe's message loop.
            field.control.place(None, false, false)?;
        }
        Ok((field.saved.clone(), field.control.value()?))
    })
    .await
}

// A field prefilled from the vault may only update that exact original login.
// A change of address, port, username or authentication method needs a blank field.
fn check_binding(
    saved: &Target,
    previous: Option<&Target>,
    old: &Profile,
    profile: &Profile,
) -> Result<()> {
    if !previous.is_some_and(|p| p.host_id == saved.host_id && p.revision == saved.revision)
        || !old.same_identity(profile)
    {
        return Err("authorization_changed");
    }
    Ok(())
}

pub(super) async fn personal(
    window: &WebviewWindow,
    id: String,
    previous: Option<&Target>,
    profile: &Profile,
) -> Result<Secret> {
    let (saved, mut raw) = read(window, id, false).await?;
    if let Some(target) = saved {
        let book = store::open(window)?;
        let old = &book.record(&target)?.host.profile;
        check_binding(&target, previous, old, profile)?;
    }
    Secret::password(std::mem::take(&mut *raw))
}

#[cfg(any(target_os = "linux", windows))]
pub(crate) async fn managed(window: &WebviewWindow, id: String) -> Result<Zeroizing<Vec<u8>>> {
    let (_, mut raw) = read(window, id, true).await?;
    let mut secret = Secret::password(std::mem::take(&mut *raw))?;
    Ok(Zeroizing::new(
        std::mem::take(&mut secret.value).into_bytes(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_password_is_bound_to_original_record_and_login() {
        let original = Profile {
            alias: "dev".into(),
            address: "dev.invalid".into(),
            port: 22,
            login: "user".into(),
            method: Method::Password,
            environment: "test".into(),
        };
        let target = Target {
            host_id: "one".into(),
            revision: "v1".into(),
        };
        let renamed = Profile {
            alias: "renamed".into(),
            ..original.clone()
        };
        assert!(check_binding(&target, Some(&target), &original, &renamed).is_ok());
        for changed in [
            Profile {
                address: "other.invalid".into(),
                ..original.clone()
            },
            Profile {
                port: 2222,
                ..original.clone()
            },
            Profile {
                login: "admin".into(),
                ..original.clone()
            },
            Profile {
                method: Method::Key,
                ..original.clone()
            },
        ] {
            assert!(check_binding(&target, Some(&target), &original, &changed).is_err());
        }
        for other in [
            None,
            Some(Target {
                host_id: "two".into(),
                ..target.clone()
            }),
            Some(Target {
                revision: "v2".into(),
                ..target.clone()
            }),
        ] {
            assert!(check_binding(&target, other.as_ref(), &original, &original).is_err());
        }
    }
}
