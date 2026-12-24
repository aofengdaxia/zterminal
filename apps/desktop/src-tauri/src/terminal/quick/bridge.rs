use super::{
    Host, NETWORK_LIMIT, Profile, Result, Target, compat, files, login, login_with, native, store,
    timeout,
};
use crate::{file_drop::Drops, packaged};
use files::{
    jobs::{Job, Jobs, Summary},
    local::{Browser, Listing, tree::Piece, uploads::Prepared},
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
        field: Option<String>,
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
            let mut hosts = store::Book::load(&base)?.hosts();
            crate::recent::first(&window, &mut hosts, |host| &host.id);
            let legacy = hosts.is_empty() && store::legacy(&base, store::HOST_FILE);
            Ok(Reply::Hosts { hosts, legacy })
        }
        Request::Save {
            profile,
            previous,
            keep_secret,
            field,
        } => {
            profile.endpoint()?;
            if let Some(target) = &previous {
                store::open(&window)?.record(target)?;
            }
            let secret = if let Some(field) = field {
                if keep_secret || profile.method != super::Method::Password {
                    return Err(super::INVALID);
                }
                Some(super::password::personal(&window, field, previous.as_ref(), &profile).await?)
            } else if keep_secret {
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

#[cfg(target_os = "linux")]
pub(crate) async fn confirm_linux_terminal(window: &WebviewWindow, target: &Target) -> Result<()> {
    let host = store::open(window)?.record(target)?.host.clone();
    // First use has its own native fingerprint prompt, even if the server
    // is subsequently unreachable. Known targets retain Linux's login gate.
    if !host.fingerprint.is_empty() {
        native::alert(
            window,
            "打开 SSH 终端？",
            host.profile.description(),
            "打开终端",
            None,
        )
        .await?;
        store::open(window)?.record(target)?;
    }
    Ok(())
}

pub async fn forward(
    window: &WebviewWindow,
    target: &Target,
    size: Size,
    compatible: bool,
    diagnostic: Option<[u8; 16]>,
    (keys, events): (
        tokio::sync::mpsc::Receiver<Input>,
        &tokio::sync::mpsc::Sender<Event>,
    ),
    transport: crate::terminal::script::Transport,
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
        let (send, scripts) = tokio::sync::mpsc::channel(1);
        transport
            .set(crate::terminal::script::Link::Compatible(send))
            .map_err(|_| "session_closed")?;
        return shell.forward(keys, events, scripts).await;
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
    // Only a personal, already authenticated shell supplies this handle.
    // Never reconnect by address or infer a target from terminal output.
    transport
        .set(crate::terminal::script::Link::Standard(shell.transport()))
        .map_err(|_| "session_closed")?;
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
pub struct Files(Mutex<HashMap<String, Arc<Session>>>, Jobs);

impl Files {
    pub fn clear(&self) {
        if let Ok(mut live) = self.0.lock() {
            live.clear();
        }
    }
    fn forget(&self, target: &Target) {
        self.1.suspend(&target.revision);
        if let Ok(mut live) = self.0.lock() {
            live.retain(|_, s| s.target.revision != target.revision);
        }
    }
    pub(crate) fn document_path(&self, id: &str, token: &str) -> Result<std::path::PathBuf> {
        let session = self.get(id)?;
        let browser = session.local.lock().map_err(|_| "session_closed")?;
        let item = browser.item(token)?;
        let path = item.file()?;
        browser.allowed(path)?;
        Ok(path.to_owned())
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
    progress: Channel<ConnectStage>,
) -> Result<String> {
    packaged(&window)?;
    let connection = connect(&window, &target, true, |stage| {
        let _ = progress.send(stage);
    })
    .await?;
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
    let host_id = target.host_id.clone();
    live.insert(
        id.clone(),
        Arc::new(Session {
            target,
            connection: tokio::sync::Mutex::new(connection),
            local: Mutex::new(local),
        }),
    );
    drop(live);
    crate::recent::connected(&window, &host_id);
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
pub enum UploadSources {
    TreeUpload {
        directory: String,
        token: String,
    },
    TreeDownload {
        source: String,
        folder: String,
    },
    Prepare {
        directory: String,
        drop_token: Option<String>,
    },
    Discard {
        batch: String,
    },
}

#[tauri::command]
pub async fn mac_upload_sources(
    window: WebviewWindow,
    state: State<'_, Files>,
    drops: State<'_, Drops>,
    id: String,
    request: UploadSources,
) -> Result<Option<Prepared>> {
    packaged(&window)?;
    let session = state.get(&id)?;
    let (directory, drop_token) = match request {
        UploadSources::TreeUpload { directory, token } => {
            store::open(&window)?.record(&session.target)?;
            let local = session.clone();
            let manifest = tauri::async_runtime::spawn_blocking(move || {
                local
                    .local
                    .lock()
                    .map_err(|_| "session_closed")?
                    .scan_upload(&token, directory)
            })
            .await
            .map_err(|_| "tree_unsafe")??;
            let connection = session.connection.try_lock().map_err(|_| "login_busy")?;
            let client = sftp(&connection).await?;
            timeout(
                Duration::from_secs(30),
                manifest.check_remote_destination(&client),
            )
            .await
            .map_err(|_| "ssh_timeout")??;
            state.get(&id)?;
            store::open(&window)?.record(&session.target)?;
            return Ok(Some(
                session
                    .local
                    .lock()
                    .map_err(|_| "session_closed")?
                    .keep_tree(manifest),
            ));
        }
        UploadSources::TreeDownload { source, folder } => {
            store::open(&window)?.record(&session.target)?;
            let mut manifest = session
                .local
                .lock()
                .map_err(|_| "session_closed")?
                .prepare_download(&folder, &source)?;
            let connection = session.connection.try_lock().map_err(|_| "login_busy")?;
            timeout(Duration::from_secs(60), manifest.scan_download(&connection))
                .await
                .map_err(|_| "ssh_timeout")??;
            state.get(&id)?;
            store::open(&window)?.record(&session.target)?;
            return Ok(Some(
                session
                    .local
                    .lock()
                    .map_err(|_| "session_closed")?
                    .keep_tree(manifest),
            ));
        }
        UploadSources::Discard { batch } => {
            session
                .local
                .lock()
                .map_err(|_| "session_closed")?
                .discard_uploads(&batch);
            return Ok(None);
        }
        UploadSources::Prepare {
            directory,
            drop_token,
        } => (directory, drop_token),
    };
    files::validate(&directory, None)?;
    let details = store::open(&window)?
        .record(&session.target)?
        .host
        .profile
        .description();
    let paths = match drop_token {
        Some(token) => drops.take_many(&token)?,
        None => {
            let note = format!(
                "{details}\n上传到 {directory}。可选 1 至 96 个文件，单个不超过 1 GiB，不覆盖已有文件。"
            );
            native::choose_uploads(&window, note).await?
        }
    };
    state.get(&id)?;
    store::open(&window)?.record(&session.target)?;
    tauri::async_runtime::spawn_blocking(move || {
        session
            .local
            .lock()
            .map_err(|_| "session_closed")?
            .prepare(directory, paths)
            .map(Some)
    })
    .await
    .map_err(|_| "invalid_local_file")?
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Transfer {
    Tree {
        batch: String,
        token: String,
    },
    CreateLocal {
        folder: String,
        name: String,
    },
    CreateRemote {
        directory: String,
        name: String,
    },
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

#[derive(Serialize)]
pub struct TransferProgress {
    #[serde(flatten)]
    progress: files::Progress,
    task: Option<String>,
}

pub(crate) fn service_label(window: &WebviewWindow, target: &Target) -> Result<String> {
    let book = store::open(window)?;
    let record = book.record(target)?;
    if record.host.fingerprint.is_empty() {
        return Err("not_trusted");
    }
    Ok(record.host.profile.description())
}
pub(crate) async fn service_connection(
    window: &WebviewWindow,
    target: &Target,
) -> Result<Connection> {
    service_label(window, target)?;
    connect(window, target, false, |_| {}).await
}
pub(crate) async fn document_connection(
    window: &WebviewWindow,
    target: &Target,
) -> Result<(Connection, russh_sftp::client::SftpSession)> {
    store::open(window)?.record(target)?;
    let connection = connect(window, target, true, |_| {}).await?;
    let channel = sftp(&connection).await?;
    store::open(window)?.record(target)?;
    Ok((connection, channel))
}

pub(super) async fn sftp(connection: &Connection) -> Result<russh_sftp::client::SftpSession> {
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
    sftp.set_timeout(30);
    Ok(sftp)
}

// A very fast failure can reach the webview before its first progress
// event. Return the accepted task id with the error so conflict actions
// always use the correct task, even when no progress has been rendered.
#[derive(Serialize)]
#[serde(untagged)]
pub enum TransferFailure {
    Before(&'static str),
    Task { task: String, code: &'static str },
}
impl From<&'static str> for TransferFailure {
    fn from(code: &'static str) -> Self {
        Self::Before(code)
    }
}

#[tauri::command]
pub async fn mac_transfer(
    window: WebviewWindow,
    state: State<'_, Files>,
    drops: State<'_, Drops>,
    id: String,
    request: Transfer,
    progress: Channel<TransferProgress>,
) -> std::result::Result<(), TransferFailure> {
    packaged(&window)?;
    let session = state.get(&id)?;
    let host = store::open(&window)?.record(&session.target)?.host.clone();
    let details = host.profile.description();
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
        Transfer::Tree { batch, token } => {
            check()?;
            let piece = browser()?.take_tree(&batch, &token)?;
            match piece {
                Piece::LocalDir => return Ok(()),
                Piece::RemoteDir { parent, name } => {
                    let connection = session.connection.try_lock().map_err(|_| "login_busy")?;
                    let client = sftp(&connection).await?;
                    check()?;
                    timeout(
                        Duration::from_secs(30),
                        operations::create_folder(&client, &parent, &name),
                    )
                    .await
                    .map_err(|_| "change_unknown")?
                    .map_err(|e| {
                        if e == "destination_exists" {
                            "tree_exists"
                        } else {
                            e
                        }
                    })?;
                    browser()?.created_remote(&batch, operations::child(&parent, &name)?)?;
                    return Ok(());
                }
                Piece::Upload(dir, path) => Work::Upload(dir, path),
                Piece::Download(path, bytes, dir) => Work::Download(path, bytes, dir),
            }
        }
        Transfer::CreateLocal { folder, name } => {
            check()?;
            let local = session.clone();
            return tauri::async_runtime::spawn_blocking(move || {
                local
                    .local
                    .lock()
                    .map_err(|_| "session_closed")?
                    .create_folder(&folder, &name)
            })
            .await
            .map_err(|_| "directory_change_failed")?
            .map_err(Into::into);
        }
        Transfer::CreateRemote { directory, name } => {
            operations::child(&directory, &name)?;
            let connection = session.connection.try_lock().map_err(|_| "login_busy")?;
            let client = sftp(&connection).await?;
            check()?;
            return operations::create_folder(&client, &directory, &name)
                .await
                .map_err(Into::into);
        }
        Transfer::Local { token, action } => {
            let item = browser()?.item(&token)?;
            if matches!(action, Action::Delete {}) {
                native::confirm_delete(&window, format!("本机\n{}", item.path.display())).await?;
            }
            check()?;
            let item = browser()?.item(&token)?;
            let copy = tauri::async_runtime::spawn_blocking(move || match action {
                Action::Preview {} => Preview::local(&item).map(Some),
                Action::Rename { name } => item.change(Some(&name)).map(|()| None),
                Action::Delete {} => item.change(None).map(|()| None),
            })
            .await
            .map_err(|_| "file_unavailable")??;
            if let Some(copy) = copy {
                check()?;
                native::preview(&window, copy).await?;
            }
            return Ok(());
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
                (Some(key), None) => browser()?.upload_source(&key, &directory)?,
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
                _ => return Err("invalid_local_file".into()),
            };
            browser()?.allowed(&crate::local_fs::checked_path(&path)?)?;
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
            let name = source
                .rsplit('/')
                .next()
                .filter(|n| crate::local_fs::component(n))
                .ok_or("unsafe_source")?;
            let destination = crate::local_fs::checked_path(&dir)?.join(name);
            browser()?.allowed(&destination)?;
            Work::Download(source, bytes, dir)
        }
    };
    check()?;
    let connection = session.connection.try_lock().map_err(|_| "login_busy")?;
    let mut job = match work {
        Work::Upload(directory, path) => Job::new(&host, true, &directory, path, None)?,
        Work::Download(source, bytes, dir) => Job::new(&host, false, &source, dir, Some(bytes))?,
        Work::Remote(directory, entry, action) => {
            let client = sftp(&connection).await?;
            check()?;
            let report = |update| {
                state.get(&id)?;
                progress
                    .send(TransferProgress {
                        progress: update,
                        task: None,
                    })
                    .map_err(|_| "session_closed")
            };
            if let Some(copy) =
                operations::remote(&client, &directory, &entry, action, &report).await?
            {
                state.get(&id)?;
                native::preview(&window, copy).await?;
            }
            return Ok(());
        }
    };
    // After acceptance the job holds the connection. Closing its tab retires
    // browsing handles without revoking the transfer or exposing a local path.
    let base = store::base(&window)?;
    let jobs = &state.1;
    jobs.start(&base, &job)?;
    let task = job.info.id.clone();
    let send = |p: files::Progress| {
        if p.phase == "publishing" {
            store::open(&window)?.record(&session.target)?;
        }
        let _ = progress.send(TransferProgress {
            progress: p,
            task: Some(task.clone()),
        });
        Ok(())
    };
    let result = async {
        send(files::Progress {
            phase: "preparing",
            bytes: 0,
            total: job.info.total,
        })?;
        let client = sftp(&connection).await?;
        jobs.run(&base, &client, &mut job, &send).await
    }
    .await;
    jobs.finish(&base, &task, result)
        .map_err(|code| TransferFailure::Task { task, code })
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum TaskRequest {
    List,
    Pause { id: String },
    Cancel { id: String },
    Resume { id: String },
    Version { id: String },
    Discard { id: String },
    Forget { id: String },
}

pub(crate) fn receipts(
    window: &WebviewWindow,
    target: &Target,
) -> Result<Vec<crate::terminal::manuals::Receipt>> {
    let files = window.state::<Files>();
    files.1.receipts(&store::base(window)?, target)
}

#[tauri::command]
pub async fn mac_file_tasks(
    window: WebviewWindow,
    state: State<'_, Files>,
    request: TaskRequest,
) -> Result<Vec<Summary>> {
    packaged(&window)?;
    let jobs = &state.1;
    let base = store::base(&window)?;
    let version = matches!(request, TaskRequest::Version { .. });
    let discard = matches!(request, TaskRequest::Discard { .. });
    match request {
        TaskRequest::List => (),
        TaskRequest::Forget { id } => jobs.forget(&base, &id)?,
        TaskRequest::Pause { id } => jobs.stop(&base, &id, false)?,
        TaskRequest::Cancel { id } => jobs.stop(&base, &id, true)?,
        TaskRequest::Resume { id } | TaskRequest::Version { id } | TaskRequest::Discard { id } => {
            let mut job = jobs.claim(&base, &id, version, discard)?;
            let target = Target {
                host_id: job.host_id.clone(),
                revision: job.revision.clone(),
            };
            let result = async {
                if discard && !job.needs_remote_cleanup() {
                    job.discard_local().map_err(|_| "cleanup_unknown")?;
                    return Err("task_cancelled");
                }
                let browser = Browser::new(
                    window.path().home_dir().map_err(|_| "unsafe_folder")?,
                    base.clone(),
                )?;
                let dest = if job.info.upload {
                    job.local.clone()
                } else {
                    job.local.join(&job.info.name)
                };
                browser.allowed(&dest)?;
                let record = store::open(&window)?.record(&target)?.host.clone();
                if record.fingerprint.is_empty() {
                    return Err("host_key_changed");
                }
                let connection = connect(&window, &target, true, |_| {}).await?;
                let client = sftp(&connection).await?;
                store::open(&window)?.record(&target)?;
                jobs.run(&base, &client, &mut job, &|p| {
                    if p.phase == "publishing" {
                        store::open(&window)?.record(&target)?;
                    }
                    Ok(())
                })
                .await
            }
            .await;
            match jobs.finish(&base, &id, result) {
                Ok(()) | Err("task_cancelled" | "transfer_paused" | "destination_exists") => (),
                Err(e) => return Err(e),
            }
        }
    }
    jobs.list(&base)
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
    let tunnel = super::forward_database(connection, host, port).await?;
    crate::recent::connected(window, &target.host_id);
    Ok(tunnel)
}

pub(crate) fn database_host_label(window: &WebviewWindow, target: &Target) -> Result<String> {
    let catalog = store::open(window)?;
    let p = &catalog.record(target)?.host.profile;
    Ok(format!(
        "{} （{}@{} · 端口 {}）",
        p.alias, p.login, p.address, p.port
    ))
}

pub(crate) fn database_target_current(window: &WebviewWindow, target: &Target) -> Result<()> {
    store::open(window)?.record(target).map(|_| ())
}
