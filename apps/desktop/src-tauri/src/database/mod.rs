//! Native database sessions are scoped to the packaged window, separate from the AI.
mod connection;
mod driver;
mod files;

pub(crate) fn missing_tools() -> Vec<&'static str> {
    ["pg_dump", "pg_restore", "mysql", "mysqldump"]
        .into_iter()
        .filter(|tool| files::tool(tool).is_err())
        .collect()
}
mod native;
mod profiles;
mod structure;
mod tables;
#[cfg(test)]
mod tests;

use driver::Db;
use profiles::{Credentials, Profile, Record, Saved, Store};
use serde::{Deserialize, Serialize};
type Error = String;
type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Postgres,
    Mysql,
}

use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tables::{Edit, Page, Table};
use tauri::{Manager, State, WebviewWindow};
use tokio::{sync::oneshot, time::timeout};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    List {},
    Connect {
        profile: Profile,
        save: bool,
        replace: Option<String>,
    },
    Test {
        source: connection::TestSource,
    },
    Enter {
        ticket: String,
        save: bool,
    },
    Release {
        ticket: String,
    },
    CancelConnect {
        attempt: String,
    },
    Open {
        key: String,
    },
    Forget {
        key: String,
    },
    Write {
        id: String,
        database: String,
        enable: bool,
    },
    Run {
        id: String,
        database: String,
        job: Job,
    },
    Stop {
        id: String,
    },
    Close {
        id: String,
    },
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Job {
    Catalog {},
    Structure {
        table: Table,
    },
    Definition {
        table: Table,
    },
    BackupTable {
        table: Table,
    },
    Alter {
        table: Table,
        change: structure::Change,
        fields: Vec<tables::Field>,
    },
    Data {
        table: Table,
        page: Page,
    },
    Sql {
        text: String,
        write: bool,
    },
    Apply {
        table: Table,
        fields: Vec<tables::Field>,
        edits: Vec<Edit>,
    },
    ExportResult {
        token: String,
    },
    Export {
        table: Table,
    },
    Import {
        table: Table,
    },
    Backup {},
    Restore {},
}
impl Job {
    fn writes(&self) -> bool {
        matches!(
            self,
            Self::Apply { .. }
                | Self::Alter { .. }
                | Self::Sql { write: true, .. }
                | Self::Import { .. }
                | Self::Restore {}
        )
    }
}

struct QueryResult {
    database: String,
    token: String,
    grid: driver::Grid,
}
struct Session {
    result: Mutex<Option<Arc<QueryResult>>>,
    record: Record,
    endpoint: Profile,
    route: String,
    tunnel: Option<tokio::task::JoinHandle<()>>,
    writable: Mutex<Option<String>>,
    stop: Mutex<Option<oneshot::Sender<()>>>,
    busy: tokio::sync::Mutex<()>,
}
impl Drop for Session {
    fn drop(&mut self) {
        if let Some(task) = &self.tunnel {
            task.abort();
        }
    }
}
impl Session {
    fn stop(&self) {
        if let Ok(mut slot) = self.stop.lock()
            && let Some(tx) = slot.take()
        {
            let _ = tx.send(());
        }
    }
    fn check(&self, w: &WebviewWindow) -> Result<()> {
        crate::packaged(w)?;
        #[cfg(target_os = "macos")]
        if let Some(ref ssh) = self.endpoint.tunnel {
            crate::terminal::quick::bridge::database_target_current(
                w,
                &zterminal_protocol::terminal::Target {
                    host_id: ssh.host_id.clone(),
                    revision: ssh.revision.clone(),
                },
            )
            .map_err(|_| "SSH 主机已变更，请重新连接。")?;
        }
        Ok(())
    }
    fn display(&self, database: &str) -> String {
        let mut p = self.record.saved.profile.clone();
        p.database = database.to_owned();
        format!("{}\n{}", p.display(), self.route)
    }
    async fn new(
        window: &WebviewWindow,
        record: Record,
        test: bool,
        report: &(impl Fn(connection::Stage) + Sync),
    ) -> Result<(Self, tables::Catalog, Option<String>)> {
        record.saved.profile.validate()?;
        #[allow(unused_mut)]
        let mut session = Self {
            result: Mutex::default(),
            endpoint: record.saved.profile.clone(),
            route: native::route(window, &record.saved.profile)?,
            record,
            tunnel: None,
            writable: Mutex::default(),
            stop: Mutex::default(),
            busy: tokio::sync::Mutex::new(()),
        };
        #[cfg(target_os = "macos")]
        if let Some(ssh) = &session.endpoint.tunnel {
            report(connection::Stage::Tunnel);
            let (port, task) = crate::terminal::quick::bridge::database_tunnel(
                window,
                &zterminal_protocol::terminal::Target {
                    host_id: ssh.host_id.clone(),
                    revision: ssh.revision.clone(),
                },
                session.endpoint.host.clone(),
                session.endpoint.port,
            )
            .await
            .map_err(|_| "SSH 隧道连接失败，请检查主机身份、登录及端口转发权限。")?;
            session.endpoint.host = "127.0.0.1".into();
            session.endpoint.port = port;
            session.tunnel = Some(task);
        }
        session.check(window)?;
        report(connection::Stage::Login);
        let mut db = Db::open(&session.endpoint, &session.record.credentials).await?;
        report(connection::Stage::Catalog);
        let data = timeout(Duration::from_secs(20), async {
            let version = if test {
                Some(db.server_version().await?)
            } else {
                None
            };
            let catalog = tables::catalog(&mut db).await?;
            Ok::<_, Error>((catalog, version))
        })
        .await
        .map_err(|_| "读取数据库列表超时。")??;
        Ok((session, data.0, data.1))
    }
    async fn run(
        &self,
        window: &WebviewWindow,
        database: String,
        job: Job,
        stop: oneshot::Receiver<()>,
    ) -> Result<Value> {
        self.check(window)?;
        let mut profile = self.endpoint.clone();
        profile.database = database.clone();
        profile.validate()?;
        if job.writes() && self.writable.lock().map_err(|_| CLOSED)?.as_deref() != Some(&database) {
            return Err("请先为当前数据库开启写入。".into());
        }
        let details = self.display(&database);
        if let Job::Sql {
            write: true,
            ref text,
        } = job
        {
            driver::statement(text, true)?;
            native::confirm(
                window,
                "在写入模式下执行 SQL？",
                format!(
                    "{details}\n将立即执行选中的单条 SQL，结构变更可能无法撤销。\n{}{}",
                    text.chars().take(600).collect::<String>(),
                    if text.chars().nth(600).is_some() {
                        "…\n仅展示前 600 个字符，请先在编辑器核对全文。"
                    } else {
                        ""
                    }
                ),
                "执行 SQL",
            )
            .await?;
        }
        self.check(window)?;
        let seconds = if matches!(
            job,
            Job::Data { .. }
                | Job::Sql { .. }
                | Job::Catalog {}
                | Job::Structure { .. }
                | Job::Definition { .. }
        ) {
            90
        } else {
            3600
        };
        let running = AtomicU64::new(0);
        let op = async {
            if let Job::ExportResult { token } = &job {
                let result = self
                    .result
                    .lock()
                    .map_err(|_| CLOSED)?
                    .clone()
                    .filter(|r| r.database == database && &r.token == token)
                    .ok_or("结果已过期，请重新运行查询。")?;
                return files::export_result(window, &result.grid).await;
            }
            if matches!(job, Job::Backup {} | Job::Restore {}) {
                return files::archive(
                    window,
                    &profile,
                    &self.record.credentials,
                    &details,
                    matches!(job, Job::Restore {}),
                    None,
                )
                .await;
            }
            let mut db = Db::open(&profile, &self.record.credentials).await?;
            if matches!(
                job,
                Job::Sql { .. }
                    | Job::Data { .. }
                    | Job::Export { .. }
                    | Job::Structure { .. }
                    | Job::Definition { .. }
                    | Job::Alter { .. }
            ) {
                running.store(db.server_id().await?, Ordering::Relaxed);
            }
            match job {
                Job::Catalog {} => {
                    let catalog = tables::catalog(&mut db).await?;
                    let mut writable = self.writable.lock().map_err(|_| CLOSED)?;
                    if writable.as_deref() != Some(&database) {
                        *writable = None;
                    }
                    let mut result = self.result.lock().map_err(|_| CLOSED)?;
                    if result.as_ref().is_some_and(|r| r.database != database) {
                        *result = None;
                    }
                    Ok(json!(catalog))
                }
                Job::Structure { table } => {
                    db.read_only().await?;
                    Ok(json!(tables::describe(&mut db, &table).await?))
                }
                Job::Definition { table } => {
                    db.read_only().await?;
                    let sql = structure::definition(&mut db, &table).await?;
                    Ok(json!({"sql":sql}))
                }
                Job::BackupTable { table } => {
                    structure::ordinary(&mut db, &table).await?;
                    files::archive(
                        window,
                        &profile,
                        &self.record.credentials,
                        &details,
                        false,
                        Some(&table),
                    )
                    .await
                }
                Job::Alter {
                    table,
                    fields,
                    change,
                } => {
                    let sql = structure::plan(&mut db, &table, &fields, &change).await?;
                    let note = match change {
                        structure::Change::Drop { .. } => {
                            "将永久删除此字段及其中所有数据。请先备份。"
                        }
                        structure::Change::Clone { .. } => {
                            "只复制结构，不复制行。LIKE 不包含外键和触发器，PostgreSQL 的序列默认值可能引用原序列。"
                        }
                        _ => "结构变更可能锁表，转换或删除的数据无法直接撤销。建议先备份。",
                    };
                    native::confirm(
                        window,
                        "确认表结构变更？",
                        format!("{details}\n{note}\n\n{sql}"),
                        "执行变更",
                    )
                    .await?;
                    self.check(window)?;
                    if structure::plan(&mut db, &table, &fields, &change).await? != sql {
                        return Err("表结构已变化，请重新核对。".into());
                    }
                    db.execute(&sql).await?;
                    Ok(json!({"message":"表结构变更已执行。"}))
                }
                Job::Data { table, page } => {
                    db.read_only().await?;
                    let schema = tables::describe(&mut db, &table).await?;
                    let grid = db
                        .rows(&schema.page(profile.engine, &page)?, page.limit.into())
                        .await?;
                    Ok(json!({"schema":schema,"grid":grid}))
                }
                Job::Sql { text, write } => {
                    let grid = db.console(&text, write).await?;
                    let token = profiles::id()?;
                    let reply = json!({"grid":grid,"token":token});
                    *self.result.lock().map_err(|_| CLOSED)? = Some(Arc::new(QueryResult {
                        database,
                        token,
                        grid,
                    }));
                    Ok(reply)
                }
                Job::Apply {
                    table,
                    fields,
                    edits,
                } => {
                    let total = tables::edit(&mut db, &table, &fields, &edits).await?;
                    Ok(json!({"message":format!("已提交 {total} 行。")}))
                }
                Job::Export { table } => files::export(window, &mut db, &table).await,
                Job::Import { table } => files::import(window, &mut db, &table, &details).await,
                _ => unreachable!(),
            }
        };
        // Keep the original connection alive while requesting cancellation on
        // a second connection. Never accept a server session ID from the UI.
        tokio::pin!(op);
        let reason = tokio::select! {
            result = &mut op => return result,
            _ = tokio::time::sleep(Duration::from_secs(seconds)) => "操作超时",
            _ = stop => "已请求停止",
        };
        let pid = running.load(Ordering::Relaxed);
        if pid != 0 {
            let _ = timeout(
                Duration::from_secs(4),
                driver::cancel(&profile, &self.record.credentials, pid),
            )
            .await;
        }
        Err(format!(
            "{reason}。若执行了写入或恢复，请先刷新核对服务器上的结果。"
        ))
    }
}
const CLOSED: &str = "会话已关闭，请重新连接。";
const BUSY: &str = "请等待当前数据库操作完成。";
#[derive(Default)]
pub struct Sessions {
    active: Mutex<HashMap<String, Arc<Session>>>,
    pending: connection::Pending,
}
impl Sessions {
    pub fn clear(&self) {
        self.pending.clear();
        if let Ok(mut map) = self.active.lock() {
            for (_, session) in map.drain() {
                session.stop();
            }
        }
    }
    fn get(&self, id: &str) -> Result<Arc<Session>> {
        self.active
            .lock()
            .map_err(|_| CLOSED)?
            .get(id)
            .cloned()
            .ok_or_else(|| CLOSED.into())
    }
}

#[tauri::command]
pub async fn database_request(
    window: WebviewWindow,
    state: State<'_, Sessions>,
    request: Request,
    attempt: Option<String>,
    progress: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<Value> {
    crate::packaged(&window)?;
    let load = || {
        let base = window
            .path()
            .app_data_dir()
            .map_err(|_| "无法访问连接目录。")?;
        Store::load(&base.join("database"))
    };
    match request {
        Request::List {} => Ok(json!(
            load()?.records.iter().map(|r| &r.saved).collect::<Vec<_>>()
        )),
        Request::CancelConnect { attempt } => state.pending.cancel(&attempt),
        Request::Release { ticket } => state.pending.release(&ticket),
        Request::Connect { .. }
        | Request::Open { .. }
        | Request::Test { .. }
        | Request::Enter { .. } => {
            state
                .pending
                .dial(
                    &window,
                    &state,
                    &load,
                    attempt,
                    request,
                    progress.map(|p| p.channel_on(window.as_ref().clone())),
                )
                .await
        }
        Request::Forget { key } => {
            let detail = native::saved_description(&window, &load()?.get(&key)?.saved.profile);
            native::confirm(
                &window,
                "移除本机保存的连接？",
                format!("{detail}\n只会移除本机登录信息，数据库内容保持不变。"),
                "移除",
            )
            .await?;
            let mut store = load()?;
            store.get(&key)?;
            store.records.retain(|r| r.saved.id != key);
            store.persist()?;
            Ok(Value::Null)
        }
        Request::Close { id } => {
            if let Some(session) = state.active.lock().map_err(|_| CLOSED)?.remove(&id) {
                session.stop();
            }
            Ok(Value::Null)
        }
        Request::Stop { id } => {
            state.get(&id)?.stop();
            Ok(Value::Null)
        }
        Request::Write {
            id,
            database,
            enable,
        } => {
            let session = state.get(&id)?;
            let _guard = session.busy.try_lock().map_err(|_| BUSY)?;
            if !profiles::valid_label(&database) {
                return Err("库名无效。".into());
            }
            if enable {
                let msg = format!(
                    "{}\n此标签将允许写入，切换数据库或断开后恢复只读。手写 SQL 和恢复脚本能修改该账号有权访问的其他对象，请核对权限。",
                    session.display(&database)
                );
                native::confirm(&window, "为此数据库开启写入？", msg, "开启写入").await?;
            }
            session.check(&window)?;
            *session.writable.lock().map_err(|_| CLOSED)? = enable.then_some(database);
            Ok(Value::Null)
        }
        Request::Run { id, database, job } => {
            let session = state.get(&id)?;
            let _guard = session.busy.try_lock().map_err(|_| BUSY)?;
            let (tx, rx) = oneshot::channel();
            *session.stop.lock().map_err(|_| CLOSED)? = Some(tx);
            state.get(&id)?;
            let result = session.run(&window, database, job, rx).await;
            session.stop.lock().map_err(|_| CLOSED)?.take();
            result
        }
    }
}
