use super::{
    Host, NETWORK_LIMIT, Profile, Result, Target, compat, files, login, login_with, native, store,
    timeout,
};
use crate::{file_drop::Drops, packaged};
use files::{
    local::{Browser, Listing},
    operations::{self, Action, Preview},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::Manager;
use tauri::{State, WebviewWindow, ipc::Channel};
use zterminal_protocol::{
    owner::{DirectoryCursor, DirectoryEntry, OwnerReply},
    terminal::{ConnectStage, Event, Input, Size},
};
use zterminal_ssh::{Connection, Shell, files::directory};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    List,
    Save {
        profile: Profile,
        previous: Option<Target>,
        keep_secret: bool,
    },
    Delete {
        target: Target,
    },
}
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Reply {
    Hosts { hosts: Vec<Host>, legacy: bool },
    Saved { id: String },
    Deleted,
}

#[tauri::command]
pub async fn mac_hosts(
    window: WebviewWindow,
    state: State<'_, Files>,
    request: Request,
) -> Result<Reply> {
    packaged(&window)?;
    match request {
        Request::List => {
            let base = store::base(&window)?;
            let hosts = store::Book::load(&base)?.hosts();
            let legacy = hosts.is_empty() && store::legacy(&base, store::HOST_FILE);
            Ok(Reply::Hosts { hosts, legacy })
        }
        Request::Save {
            profile,
            previous,
            keep_secret,
        } => {
            profile.endpoint()?;
            if let Some(target) = &previous {
                store::open(&window)?.record(target)?;
            }
            let secret = if keep_secret {
                None
            } else {
                Some(native::credential(&window, &profile).await?)
            };
            let host = store::open(&window)?.save(previous.as_ref(), profile, secret)?;
            if let Some(target) = previous {
                state.forget(&target);
            }
            Ok(Reply::Saved { id: host.id })
        }
        Request::Delete { target } => {
            let profile = store::open(&window)?.record(&target)?.host.profile.clone();
            native::remove(&window, &profile).await?;
            store::open(&window)?.delete(&target)?;
            state.forget(&target);
            Ok(Reply::Deleted)
        }
    }
}

async fn connect(
    window: &WebviewWindow,
    target: &Target,
    files: bool,
    progress: impl Fn(ConnectStage),
) -> Result<Connection> {
    login(
        || store::open(window),
        target,
        progress,
        |p, pin| {
            native::confirm(
                window,
                p,
                pin,
                if files {
                    "打开文件传送"
                } else {
                    "打开远程终端"
                },
            )
        },
    )
    .await
}

pub async fn forward(
    window: &WebviewWindow,
    target: &Target,
    size: Size,
    compatible: bool,
    diagnostic: Option<[u8; 16]>,
    keys: tokio::sync::mpsc::Receiver<Input>,
    events: &tokio::sync::mpsc::Sender<Event>,
) -> Result<()> {
    // These five fixed events precede any output, in a queue of 32.
    let progress = |stage| {
        let _ = events.try_send(Event::Connecting { stage });
    };
    if compatible {
        let client: compat::Client = login_with(
            || store::open(window),
            target,
            progress,
            |p, pin| native::confirm(window, p, pin, "使用兼容连接打开远程终端"),
        )
        .await?;
        progress(ConnectStage::StartingShell);
        let shell = timeout(NETWORK_LIMIT, client.shell(size, diagnostic))
            .await
            .map_err(|_| "shell_timeout")??;
        return shell.forward(keys, events).await;
    }
    let connection = connect(window, target, false, progress).await?;
    progress(ConnectStage::StartingShell);
    let shell = timeout(NETWORK_LIMIT, async {
        match diagnostic {
            Some(tag) => Shell::with_diagnostics(connection, size, tag).await,
            None => Shell::open(connection, size, None).await,
        }
    })
    .await
    .map_err(|_| "shell_timeout")??;
    shell
        .forward(keys, events)
        .await
        .map_err(|_| "session_closed")
}

struct Session {
    target: Target,
    local: Mutex<Browser>,
    connection: tokio::sync::Mutex<Connection>,
}
#[derive(Default)]
pub struct Files(Mutex<HashMap<String, Arc<Session>>>);

impl Files {
    pub fn clear(&self) {
        if let Ok(mut live) = self.0.lock() {
            live.clear();
        }
    }
    fn forget(&self, target: &Target) {
        if let Ok(mut live) = self.0.lock() {
            live.retain(|_, s| s.target.revision != target.revision);
        }
    }
    fn get(&self, id: &str) -> Result<Arc<Session>> {
        self.0
            .lock()
            .map_err(|_| "session_closed")?
            .get(id)
            .cloned()
            .ok_or("session_closed")
    }
}

#[tauri::command]
pub async fn mac_open_files(
    window: WebviewWindow,
    state: State<'_, Files>,
    target: Target,
) -> Result<String> {
    packaged(&window)?;
    let connection = connect(&window, &target, true, |_| {}).await?;
    store::open(&window)?.record(&target)?;
    let id = store::id()?;
    let local = Browser::new(
        window
            .path()
            .home_dir()
            .map_err(|_| "directory_unavailable")?,
        store::base(&window)?,
    )?;
    let mut live = state.0.lock().map_err(|_| "session_closed")?;
    if live.len() >= 16 {
        return Err("capacity_reached");
    }
    live.insert(
        id.clone(),
        Arc::new(Session {
            target,
            connection: tokio::sync::Mutex::new(connection),
            local: Mutex::new(local),
        }),
    );
    Ok(id)
}

#[tauri::command]
pub async fn mac_close_files(
    window: WebviewWindow,
    state: State<'_, Files>,
    id: String,
) -> Result<()> {
    packaged(&window)?;
    state.0.lock().map_err(|_| "session_closed")?.remove(&id);
    Ok(())
}

#[tauri::command]
pub async fn mac_list_files(
    window: WebviewWindow,
    state: State<'_, Files>,
    id: String,
    path: Option<String>,
    after: Option<DirectoryCursor>,
) -> Result<OwnerReply> {
    packaged(&window)?;
    let session = state.get(&id)?;
    let connection = session.connection.lock().await;
    state.get(&id)?;
    store::open(&window)?.record(&session.target)?;
    timeout(Duration::from_secs(30), directory(&connection, path, after))
        .await
        .map_err(|_| "ssh_timeout")?
        .map_err(|_| "directory_unavailable")
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Browse {
    List {
        path: String,
        after: Option<DirectoryCursor>,
    },
    Choose,
}

#[tauri::command]
pub async fn mac_local_files(
    window: WebviewWindow,
    state: State<'_, Files>,
    id: String,
    request: Browse,
) -> Result<Listing> {
    packaged(&window)?;
    let session = state.get(&id)?;
    let (path, after, folder) = match request {
        Browse::List { path, after } => (path, after, None),
        Browse::Choose => (
            String::new(),
            None,
            Some(
                native::choose(
                    &window,
                    "选择左栏的本机目录，目录内的普通文件可以拖到右栏上传。".into(),
                    "打开目录",
                    true,
                    false,
                )
                .await?,
            ),
        ),
    };
    state.get(&id)?;
    store::open(&window)?.record(&session.target)?;
    tauri::async_runtime::spawn_blocking(move || {
        session
            .local
            .lock()
            .map_err(|_| "session_closed")?
            .list(&path, after, folder)
    })
    .await
    .map_err(|_| "directory_unavailable")?
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Transfer {
    Upload {
        directory: String,
        token: Option<String>,
        drop_token: Option<String>,
    },
    Download {
        source: String,
        bytes: u64,
        folder: Option<String>,
    },
    Local {
        token: String,
        action: Action,
    },
    Remote {
        directory: String,
        entry: DirectoryEntry,
        action: Action,
    },
}

#[tauri::command]
pub async fn mac_transfer(
    window: WebviewWindow,
    state: State<'_, Files>,
    drops: State<'_, Drops>,
    id: String,
    request: Transfer,
    progress: Channel<files::Progress>,
) -> Result<()> {
    packaged(&window)?;
    let session = state.get(&id)?;
    let connection = session.connection.try_lock().map_err(|_| "login_busy")?;
    let details = store::open(&window)?
        .record(&session.target)?
        .host
        .profile
        .description();
    let browser = || session.local.lock().map_err(|_| "session_closed");
    let check = || -> Result<()> {
        state.get(&id)?;
        store::open(&window)?.record(&session.target)?;
        Ok(())
    };
    enum Work {
        Upload(String, std::path::PathBuf),
        Download(String, u64, std::path::PathBuf),
        Remote(String, DirectoryEntry, Action),
    }
    let work = match request {
        Transfer::Local { token, action } => {
            let item = browser()?.item(&token)?;
            if matches!(action, Action::Delete {}) {
                native::confirm_delete(&window, format!("本机\n{}", item.path.display())).await?;
            }
            check()?;
            let item = browser()?.item(&token)?;
            return tauri::async_runtime::spawn_blocking(move || match action {
                Action::Preview {} => native::preview(Preview::local(&item)?),
                Action::Rename { name } => item.change(Some(&name)),
                Action::Delete {} => item.change(None),
            })
            .await
            .map_err(|_| "file_unavailable")?;
        }
        Transfer::Remote {
            directory,
            entry,
            action,
        } => {
            let path = operations::child(&directory, &entry.name)?;
            if matches!(action, Action::Delete {}) {
                native::confirm_delete(&window, format!("远程 · {details}\n{path}")).await?;
            }
            Work::Remote(directory, entry, action)
        }
        Transfer::Upload {
            directory,
            token,
            drop_token,
        } => {
            files::validate(&directory, None)?;
            let path = match (token, drop_token) {
                (Some(key), None) => browser()?.item(&key)?.file()?.to_owned(),
                (None, Some(key)) => drops.take(&key)?,
                (None, None) => {
                    native::choose(
                        &window,
                        format!("{details}\n选择一个文件上传到 {directory}，不会覆盖已有文件。"),
                        "上传",
                        false,
                        false,
                    )
                    .await?
                }
                _ => return Err("invalid_local_file"),
            };
            browser()?.allowed(&path.canonicalize().map_err(|_| "invalid_local_file")?)?;
            Work::Upload(directory, path)
        }
        Transfer::Download {
            source,
            bytes,
            folder,
        } => {
            files::validate(&source, Some(bytes))?;
            let dir = match folder {
                Some(key) => browser()?.folder(&key)?,
                None => native::choose(&window, format!(
                    "{details}\n下载 {source}（{bytes} 字节）\n请选择保存目录，不会覆盖已有文件。"
                ), "下载到此处", true, false).await?,
            };
            let destination = dir
                .canonicalize()
                .map_err(|_| "unsafe_folder")?
                .join(source.rsplit('/').next().ok_or("unsafe_source")?);
            browser()?.allowed(&destination)?;
            Work::Download(source, bytes, dir)
        }
    };
    check()?;
    let sftp = timeout(NETWORK_LIMIT, async {
        let channel = connection
            .session
            .channel_open_session()
            .await
            .map_err(|_| "session_closed")?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|_| "channel_rejected")?;
        russh_sftp::client::SftpSession::new(channel.into_stream())
            .await
            .map_err(|_| "channel_rejected")
    })
    .await
    .map_err(|_| "ssh_timeout")??;
    let report = |update| {
        state.get(&id)?;
        progress.send(update).map_err(|_| "session_closed")
    };
    state.get(&id)?;
    match work {
        Work::Upload(directory, path) => files::upload(&sftp, &directory, &path, &report).await,
        Work::Download(source, bytes, dir) => {
            files::download(&sftp, &source, bytes, &dir, &report).await
        }
        Work::Remote(directory, entry, action) => {
            if let Some(copy) =
                operations::remote(&sftp, &directory, &entry, action, &report).await?
            {
                state.get(&id)?;
                native::preview(copy)?;
            }
            Ok(())
        }
    }
}

pub(crate) async fn database_tunnel(
    window: &WebviewWindow,
    target: &Target,
    host: String,
    port: u16,
) -> Result<(u16, tokio::task::JoinHandle<()>)> {
    let connection = login(
        || store::open(window),
        target,
        |_| {},
        |p, pin| native::confirm(window, p, pin, "打开数据库隧道"),
    )
    .await?;
    super::forward_database(connection, host, port).await
}

pub(crate) fn database_target_current(window: &WebviewWindow, target: &Target) -> Result<()> {
    store::open(window)?.record(target).map(|_| ())
}
