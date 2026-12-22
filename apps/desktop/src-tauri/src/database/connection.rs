//! A connection test authenticates against the actual endpoint. It cannot run
//! jobs, persist credentials, or change the destination of a saved login.
use super::{
    BUSY, CLOSED, Credentials, Profile, Record, Request, Result, Saved, Session, Sessions, Store,
    files, native, profiles,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{WebviewWindow, ipc::Channel};
use tokio::sync::oneshot;

#[derive(serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Stage {
    Certificate,
    Password,
    Confirm,
    Tunnel,
    Login,
    Catalog,
    Tools,
    Saving,
}

const TTL: Duration = Duration::from_secs(120);
const EXPIRED: &str = "测试结果已失效，请重新测试或直接连接。";
const CANCELLED: &str = "已取消连接。";
const MAX: usize = 16;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TestSource {
    Draft {
        profile: Profile,
        replace: Option<String>,
    },
    Saved {
        key: String,
    },
}

struct Draft {
    record: Record,
    replace: Option<String>,
}

struct Tested {
    draft: Draft,
    expires: Instant,
}

#[derive(Default)]
pub(super) struct Pending {
    tests: Arc<Mutex<HashMap<String, Tested>>>,
    attempts: Mutex<HashMap<String, Option<oneshot::Sender<()>>>>,
}

impl Pending {
    pub(super) fn clear(&self) {
        if let Ok(mut attempts) = self.attempts.lock() {
            attempts.clear();
        }
        if let Ok(mut tests) = self.tests.lock() {
            tests.clear();
        }
    }
    pub(super) fn cancel(&self, id: &str) -> Result<Value> {
        if let Some(sender) = self
            .attempts
            .lock()
            .map_err(|_| CLOSED)?
            .get_mut(id)
            .and_then(Option::take)
        {
            let _ = sender.send(());
        }
        Ok(Value::Null)
    }
    pub(super) fn release(&self, ticket: &str) -> Result<Value> {
        self.tests.lock().map_err(|_| CLOSED)?.remove(ticket);
        Ok(Value::Null)
    }
    fn issue(&self, draft: Draft) -> Result<String> {
        let id = profiles::id()?;
        let mut tests = self.tests.lock().map_err(|_| CLOSED)?;
        tests.retain(|_, test| test.expires > Instant::now());
        if tests.len() >= MAX {
            return Err("待使用的测试连接过多，请关闭其他测试标签。".into());
        }
        tests.insert(
            id.clone(),
            Tested {
                draft,
                expires: Instant::now() + TTL,
            },
        );
        let weak = Arc::downgrade(&self.tests);
        let key = id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(TTL).await;
            if let Some(map) = weak.upgrade()
                && let Ok(mut tests) = map.lock()
            {
                tests.remove(&key);
            }
        });
        Ok(id)
    }
    fn take(&self, ticket: &str) -> Result<Draft> {
        self.tests
            .lock()
            .map_err(|_| CLOSED)?
            .remove(ticket)
            .filter(|test| test.expires > Instant::now())
            .map(|test| test.draft)
            .ok_or_else(|| EXPIRED.into())
    }

    pub(super) async fn dial(
        &self,
        window: &WebviewWindow,
        state: &Sessions,
        load: &(impl Fn() -> Result<Store> + Sync),
        attempt: Option<String>,
        request: Request,
        progress: Option<Channel<Stage>>,
    ) -> Result<Value> {
        let id = attempt.unwrap_or(profiles::id()?);
        let (tx, rx) = oneshot::channel();
        {
            let mut attempts = self.attempts.lock().map_err(|_| CLOSED)?;
            if attempts.len() >= MAX
                || id.len() != 32
                || !id.bytes().all(|c| c.is_ascii_hexdigit())
                || attempts.contains_key(&id)
            {
                return Err(BUSY.into());
            }
            attempts.insert(id.clone(), Some(tx));
        }
        let report = |stage| {
            if let Some(ref channel) = progress {
                let _ = channel.send(stage);
            }
        };
        let result = tokio::select! {
            biased;
            _ = rx => Err(CANCELLED.into()),
            result = self.connect(window, state, load, request,&report,&id) => result,
        };
        self.attempts.lock().map_err(|_| CLOSED)?.remove(&id);
        result
    }

    async fn connect(
        &self,
        window: &WebviewWindow,
        state: &Sessions,
        load: &(impl Fn() -> Result<Store> + Sync),
        request: Request,
        report: &(impl Fn(Stage) + Sync),
        attempt: &str,
    ) -> Result<Value> {
        let test = matches!(request, Request::Test { .. });
        let saved = matches!(
            request,
            Request::Test {
                source: TestSource::Saved { .. }
            }
        );
        let mut save = false;
        let Draft { record, replace } = match request {
            Request::Open { key }
            | Request::Test {
                source: TestSource::Saved { key },
            } => Draft {
                record: load()?.get(&key)?.clone(),
                replace: None,
            },
            Request::Test {
                source: TestSource::Draft { profile, replace },
            } => {
                let note =
                    "仅测试登录和读取目录。密码暂存于本机内存，2 分钟后失效，测试不会保存连接。";
                typed(window, profile, replace, true, note, report).await?
            }
            Request::Connect {
                profile,
                save: remember,
                replace,
            } => {
                save = remember;
                let note = storage(window, load, save, replace.as_deref())?;
                typed(window, profile, replace, false, &note, report).await?
            }
            Request::Enter {
                ticket,
                save: remember,
            } => {
                let draft = self.take(&ticket)?;
                save = remember;
                if save {
                    let note = storage(window, load, true, draft.replace.as_deref())?;
                    report(Stage::Confirm);
                    native::confirm(
                        window,
                        "加密保存已测试的连接？",
                        format!(
                            "{}\n{}\n{note}",
                            draft.record.saved.profile.display(),
                            native::route(window, &draft.record.saved.profile)?
                        ),
                        "保存并连接",
                    )
                    .await?;
                }
                draft
            }
            _ => return Err(CLOSED.into()),
        };
        // Measure the actual network and metadata work, not time spent typing.
        let start = Instant::now();
        let (session, catalog, version) = Session::new(window, record, test, report).await?;
        session.check(window)?;
        let elapsed_ms = start.elapsed().as_millis();
        let tools = if let Some(server) = version.as_deref() {
            report(Stage::Tools);
            let checks = super::tools::inspect(session.record.saved.profile.engine, server).await;
            session.check(window)?;
            Some(checks)
        } else {
            None
        };
        // Honor a cancellation received in the final poll of the login future.
        if !self
            .attempts
            .lock()
            .map_err(|_| CLOSED)?
            .get(attempt)
            .is_some_and(Option::is_some)
        {
            return Err(CANCELLED.into());
        }
        if test {
            let ticket = if saved {
                None
            } else {
                Some(self.issue(Draft {
                    record: session.record.clone(),
                    replace,
                })?)
            };
            return Ok(json!({
                "ticket":ticket, "version":version,
                "elapsed_ms":elapsed_ms, "tools":tools,
                "objects":catalog.relations.len(), "more":catalog.more
            }));
        }

        let id = profiles::id()?;
        let mut sessions = state.active.lock().map_err(|_| CLOSED)?;
        if sessions.len() >= MAX {
            return Err("最多同时打开 16 个数据库连接。".into());
        }
        if save {
            report(Stage::Saving);
            load()?.remember(&session.record, replace.as_deref())?;
        }
        let reply = json!({"id":id, "profile":session.record.saved.profile, "catalog":catalog});
        sessions.insert(id, Arc::new(session));
        Ok(reply)
    }
}

fn storage(
    window: &WebviewWindow,
    load: &impl Fn() -> Result<Store>,
    save: bool,
    replace: Option<&str>,
) -> Result<String> {
    if !save {
        return Ok("仅本次使用密码，不修改已保存的连接。".into());
    }
    Ok(if let Some(key) = replace {
        let old = native::saved_description(window, &load()?.get(key)?.saved.profile);
        format!("登录成功后，加密更新以下本机连接及密码。\n{old}")
    } else {
        "登录成功后，连接信息和密码将加密保存在本机。".into()
    })
}

async fn typed(
    window: &WebviewWindow,
    profile: Profile,
    replace: Option<String>,
    test: bool,
    note: &str,
    report: &(impl Fn(Stage) + Sync),
) -> Result<Draft> {
    profile.validate()?;
    let ca_pem = if profile.custom_ca {
        report(Stage::Certificate);
        let path = native::choose(
            window,
            "选择数据库 CA 证书（PEM 格式，不含私钥）".into(),
            false,
        )
        .await?;
        Some(files::read_ca(&path)?)
    } else {
        None
    };
    report(Stage::Password);
    let password = native::password(window, &profile, test, note).await?;
    Ok(Draft {
        record: Record {
            saved: Saved {
                id: profiles::id()?,
                profile,
            },
            credentials: Credentials { password, ca_pem },
        },
        replace,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn draft() -> Draft {
        Draft {
            record: Record {
                saved: Saved {
                    id: profiles::id().unwrap(),
                    profile: super::super::tests::sample_profile(),
                },
                credentials: Credentials {
                    password: profiles::id().unwrap(),
                    ca_pem: None,
                },
            },
            replace: Some("old".into()),
        }
    }

    #[tokio::test]
    async fn test_receipts_are_single_use_scoped_and_expire() {
        let pending = Pending::default();
        let source = draft();
        let endpoint = source.record.saved.id.clone();
        let id = pending.issue(source).unwrap();
        let result = pending.take(&id).unwrap();
        assert_eq!(result.replace.as_deref(), Some("old"));
        assert_eq!(result.record.saved.id, endpoint);
        assert!(pending.take(&id).is_err());
        let id = pending.issue(draft()).unwrap();
        pending.tests.lock().unwrap().get_mut(&id).unwrap().expires = Instant::now();
        assert!(pending.take(&id).is_err());
        let id = pending.issue(draft()).unwrap();
        pending.release(&id).unwrap();
        assert!(pending.take(&id).is_err());
        let id = pending.issue(draft()).unwrap();
        let (tx, rx) = oneshot::channel();
        pending
            .attempts
            .lock()
            .unwrap()
            .insert("stopped".into(), Some(tx));
        pending.cancel("stopped").unwrap();
        assert!(rx.await.is_ok());
        pending.clear();
        assert!(pending.take(&id).is_err());
    }

    #[test]
    fn updating_a_profile_replaces_it_without_overwriting_a_later_edit() {
        let home = tempfile::tempdir().unwrap();
        let old = draft().record;
        let mut next = draft().record;
        next.saved.profile.port = 5401;
        {
            let mut store = Store::load(home.path()).unwrap();
            store.remember(&old, None).unwrap();
            store.remember(&next, Some(&old.saved.id)).unwrap();
            assert!(store.remember(&old, Some(&old.saved.id)).is_err());
        }
        let saved = Store::load(home.path()).unwrap();
        assert_eq!(saved.records.len(), 1);
        assert_eq!(saved.records[0].saved.profile.port, 5401);
        assert!(saved.records[0].credentials.password == next.credentials.password);
        assert!(saved.get(&old.saved.id).is_err());
    }
}
