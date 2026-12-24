//! User-scoped MCP registration, independent of the broker's private store.
//! A paired IDE must run this page as the enrolled assistant, never as its broker.
mod catalog;
mod format;
pub(crate) mod personal;
#[cfg_attr(windows, path = "storage_windows.rs")]
mod storage;
#[cfg(all(test, unix))]
mod tests;

use super::{McpProgram, confirm, home, mcp};
use catalog::{Client, catalog};
use format::Format;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path, process::Stdio, time::Duration};
use tauri::WebviewWindow;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use zterminal_bridge::{LocalId, Result, principal};
use zterminal_protocol::{PROTOCOL_VERSION, executor::valid_name, runbook::Access};

const INVALID: &str = "invalid_mcp_request";
const PROBE: &str = "mcp_unavailable";
const PAIR: &str = "mcp_pair_unavailable";
static CHANGES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Scan,
    Install,
    Remove,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Missing,
    Available,
    Upgrade,
    Registered,
    Conflict,
    Invalid,
    Unsafe,
    Large,
    Changed,
    Failed,
    Added,
    Removed,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    action: Action,
    clients: Vec<String>,
    code: String,
    files: String,
}

struct Entry {
    command: &'static str,
    env: BTreeMap<&'static str, String>,
}

impl Entry {
    fn local_service(&self) -> bool {
        self.env.contains_key("ZTERMINAL_TASK_UID") || self.env.contains_key("ZTERMINAL_TASK_SID")
    }
}

impl Request {
    fn entry(&self, command: &'static str, me: LocalId) -> Result<Entry> {
        let mut env = BTreeMap::new();
        if let Some(raw) = self.code.strip_prefix("linux:") {
            #[cfg(not(target_os = "linux"))]
            {
                let _ = raw;
                return Err(INVALID);
            }
            #[cfg(target_os = "linux")]
            {
                let uid = raw.parse::<u32>().map_err(|_| INVALID)?;
                if uid.to_string() != raw || matches!(uid, 0 | u32::MAX) || uid == me {
                    return Err(INVALID);
                }
                env.insert("ZTERMINAL_TASK_UID", raw.to_owned());
            }
        } else if let Some(sid) = self.code.strip_prefix("windows:") {
            #[cfg(unix)]
            {
                let _ = sid;
                return Err(INVALID);
            }
            #[cfg(windows)]
            {
                if !zterminal_platform::security::is_account_sid(sid) || sid == me {
                    return Err(INVALID);
                }
                env.insert("ZTERMINAL_TASK_SID", sid.to_owned());
            }
        } else if !self.code.is_empty() {
            let mut parts = self.code.split(':');
            let broker = parts.next().ok_or(INVALID)?;
            let assistant = parts.next().ok_or(INVALID)?;
            let name = parts.next().ok_or(INVALID)?;
            if parts.next().is_some() || !valid_name(name) || broker == assistant {
                return Err(INVALID);
            }
            env.insert("ZTERMINAL_EXECUTOR", name.into());
            #[cfg(windows)]
            {
                use zterminal_platform::security::is_account_sid;
                if !is_account_sid(broker) || !is_account_sid(assistant) {
                    return Err(INVALID);
                }
                if me != assistant {
                    return Err("mcp_wrong_account");
                }
                let pipe = zterminal_ipc::pipe::path(broker, name, false).map_err(|_| INVALID)?;
                env.insert("ZTERMINAL_BRIDGE_SID", broker.to_owned());
                env.insert(
                    "ZTERMINAL_BRIDGE_SOCKET",
                    pipe.into_os_string().into_string().map_err(|_| INVALID)?,
                );
            }
            #[cfg(unix)]
            {
                let broker = broker.parse::<u32>().map_err(|_| INVALID)?;
                let assistant = assistant.parse::<u32>().map_err(|_| INVALID)?;
                if matches!(broker, 0 | u32::MAX)
                    || matches!(assistant, 0 | u32::MAX)
                    || broker == assistant
                {
                    return Err(INVALID);
                }
                if me != assistant {
                    return Err("mcp_wrong_account");
                }
                let tmp = if cfg!(target_os = "macos") {
                    "/private/tmp"
                } else {
                    "/tmp"
                };
                env.insert("ZTERMINAL_BRIDGE_UID", broker.to_string());
                env.insert(
                    "ZTERMINAL_BRIDGE_SOCKET",
                    format!("{tmp}/zterminal-bridge-{broker}/{name}.sock"),
                );
            }
        }
        match self.files.as_str() {
            "none" => (),
            "upload" | "download" | "both" if !env.is_empty() => {
                env.insert("ZTERMINAL_MCP_FILES", self.files.clone());
            }
            _ => return Err(INVALID),
        }
        Ok(Entry { command, env })
    }

    fn selected<'a>(&self, catalog: &'a [Client]) -> Result<Vec<&'a Client>> {
        if self.action == Action::Scan {
            if !self.clients.is_empty() {
                return Err(INVALID);
            }
            return Ok(catalog.iter().collect());
        }
        let selection: Vec<_> = catalog
            .iter()
            .filter(|c| c.detected && self.clients.iter().any(|id| id == c.id))
            .collect();
        if selection.is_empty() || selection.len() != self.clients.len() {
            return Err("mcp_scan_changed");
        }
        Ok(selection)
    }
}

fn report(home: &Path, selected: &[&Client], entry: &Entry, action: Action) -> Vec<Value> {
    selected
        .iter()
        .map(|c| {
            let state = if c.detected {
                storage::process(home, c, entry, action).unwrap_or_else(|e| e)
            } else {
                State::Missing
            };
            json!({"id":c.id,"name":c.name,"state":state})
        })
        .collect()
}

// Exercise only the fixed, trusted helper. The selected IDE and any command in
// its existing profile are never started. No shell, inherited task env or files.
async fn probe(entry: &Entry) -> Result<()> {
    probe_access(entry, false).await.map(|_| ())
}

fn parse_access(result: &Value, paired: Option<&String>) -> Result<Access> {
    let mut data = result["structuredContent"].clone();
    if result["isError"] == true || data["executor"].as_str() != paired.map(String::as_str) {
        return Err(PAIR);
    }
    let object = data.as_object_mut().ok_or(PAIR)?;
    for key in [
        "executor",
        "ready",
        "upload_enabled",
        "download_enabled",
        "readiness",
        "target_checked",
    ] {
        object.remove(key);
    }
    let access: Access = serde_json::from_value(data).map_err(|_| PAIR)?;
    if access.status.protocol_version != PROTOCOL_VERSION {
        return Err(PAIR);
    }
    Ok(access)
}

#[derive(Default)]
struct Probe {
    managed: Option<Access>,
    personal: Option<personal::Health>,
}

async fn probe_access(entry: &Entry, inspect: bool) -> Result<Probe> {
    let paired = entry.env.get("ZTERMINAL_EXECUTOR");
    let managed = paired.is_some() || entry.local_service();
    let desktop = entry
        .env
        .contains_key(zterminal_protocol::desktop::CLIENT_ENV);
    if inspect && !managed {
        return Err(INVALID);
    }
    let mut cmd = tokio::process::Command::new(entry.command);
    cmd.env_clear();
    if desktop {
        #[cfg(unix)]
        cmd.env("HOME", home()?);
        #[cfg(target_os = "linux")]
        if let Some(dir) = std::env::var_os("XDG_DATA_HOME") {
            cmd.env("XDG_DATA_HOME", dir);
        }
    }
    #[cfg(windows)]
    super::windows_child(&mut cmd).map_err(|_| PROBE)?;
    #[cfg(unix)]
    cmd.current_dir("/");
    let mut child = cmd
        .envs(
            entry
                .env
                .iter()
                .filter(|(k, _)| **k != "ZTERMINAL_MCP_FILES"),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| PROBE)?;
    let mut input = child.stdin.take().ok_or(PROBE)?;
    let mut output = BufReader::new(child.stdout.take().ok_or(PROBE)?.take(128 * 1024)).lines();
    let run = async {
        let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
            "protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"zterminal","version":env!("CARGO_PKG_VERSION")}
        }});
        input
            .write_all(format!("{init}\n").as_bytes())
            .await
            .map_err(|_| PROBE)?;
        let line = output.next_line().await.map_err(|_| PROBE)?.ok_or(PROBE)?;
        let initialized: Value = serde_json::from_str(&line).map_err(|_| PROBE)?;
        if initialized["id"] != 1 || !initialized["result"]["capabilities"]["tools"].is_object() {
            return Err(PROBE);
        }
        let ready = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
        let call = if inspect || entry.local_service() {
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"zterminal_inspect","arguments":{}}})
        } else if paired.is_some() || desktop {
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"zterminal_status","arguments":{}}})
        } else {
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}})
        };
        input
            .write_all(format!("{ready}\n{call}\n").as_bytes())
            .await
            .map_err(|_| PROBE)?;
        let line = output.next_line().await.map_err(|_| PROBE)?.ok_or(PROBE)?;
        let reply: Value = serde_json::from_str(&line).map_err(|_| PROBE)?;
        let result = &reply["result"];
        if reply["id"] != 2 {
            return Err(PROBE);
        }
        if inspect || entry.local_service() {
            return Ok(Probe {
                managed: Some(parse_access(result, paired)?),
                ..Probe::default()
            });
        }
        if desktop {
            if result["isError"] == true
                || result["structuredContent"]["desktop_mcp"]
                    != zterminal_protocol::desktop::VERSION
            {
                return Err(PROBE);
            }
            return Ok(Probe {
                personal: Some(personal::Health::parse(&result["structuredContent"])?),
                ..Probe::default()
            });
        } else if let Some(name) = paired {
            if result["isError"] == true
                || result["structuredContent"]["executor"].as_str() != Some(name)
            {
                return Err(PAIR);
            }
        } else if !result["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|t| t["name"] == "zterminal_status"))
        {
            return Err(PROBE);
        }
        Ok(Probe::default())
    };
    let result = tokio::time::timeout(
        Duration::from_secs(if paired.is_some() { 25 } else { 5 }),
        run,
    )
    .await;
    drop(input);
    let _ = child.kill().await;
    result.map_err(|_| if managed { PAIR } else { PROBE })?
}

#[tauri::command]
pub async fn mcp_diagnostics(window: WebviewWindow, code: String) -> Result<Access> {
    crate::packaged(&window)?;
    let _lock = CHANGES.try_lock().map_err(|_| "executor_busy")?;
    let McpProgram { command, issue } = mcp();
    if issue.is_some() {
        return Err(PROBE);
    }
    let entry = Request {
        action: Action::Scan,
        clients: Vec::new(),
        code,
        files: "none".into(),
    }
    .entry(command, principal()?)?;
    let access = probe_access(&entry, true).await?.managed.ok_or(PAIR)?;
    crate::packaged(&window)?;
    Ok(access)
}

#[tauri::command]
pub async fn mcp_clients(window: WebviewWindow, request: Request) -> Result<Value> {
    crate::packaged(&window)?;
    let _lock = if request.action != Action::Scan {
        Some(CHANGES.try_lock().map_err(|_| "executor_busy")?)
    } else {
        None
    };
    let base = home()?;
    let McpProgram { command, issue } = mcp();
    let entry = request.entry(command, principal()?)?;
    let action = request.action;
    if action != Action::Scan {
        if action == Action::Install && issue.is_some() {
            return Err(PROBE);
        }
        let clients = catalog(&base);
        let names = request
            .selected(&clients)?
            .iter()
            .map(|c| c.name)
            .collect::<Vec<_>>()
            .join("、");
        let mode = match entry.env.get("ZTERMINAL_EXECUTOR") {
            Some(name) => format!(
                "已配对执行机 {name} · 代理账号 {}",
                entry.env[if cfg!(windows) {
                    "ZTERMINAL_BRIDGE_SID"
                } else {
                    "ZTERMINAL_BRIDGE_UID"
                }]
            ),
            None if entry.env.contains_key("ZTERMINAL_TASK_SID") => format!(
                "本机受管服务 · 服务 SID {}",
                entry.env["ZTERMINAL_TASK_SID"]
            ),
            None if entry.env.contains_key("ZTERMINAL_TASK_UID") => format!(
                "本机受管服务 · 服务 UID {}",
                entry.env["ZTERMINAL_TASK_UID"]
            ),
            None => "本机服务（不授予主机访问权限）".into(),
        };
        let files = match request.files.as_str() {
            "both" => "上传与下载",
            "upload" => "仅上传",
            "download" => "仅下载",
            _ => "不启用",
        };
        let (title, button, detail) = if action == Action::Install {
            (
                "注册 zterminal MCP？",
                "注册",
                "验证 MCP 后写入这些客户端的用户配置。客户端可以启动 MCP，已有同名配置不会被覆盖。",
            )
        } else {
            (
                "移除 zterminal MCP？",
                "移除",
                "仅移除与本次选择完全一致的条目。不会撤销执行机权限或中断已运行的进程。",
            )
        };
        confirm(
            &window,
            title,
            format!(
                "当前系统账号 {}\n{names}\n{mode}\n文件工具  {files}\n\n{detail}",
                principal()?
            ),
            button,
        )
        .await?;
        if action == Action::Install {
            if mcp() != McpProgram::ready(command) {
                return Err(PROBE);
            }
            probe(&entry).await?;
            if mcp() != McpProgram::ready(command) {
                return Err(PROBE);
            }
        }
    }
    crate::packaged(&window)?;
    tauri::async_runtime::spawn_blocking(move|| {
        let candidates = catalog(&base);
        let selected = request.selected(&candidates)?;
        let clients = report(&base,&selected,&entry,action);
        let entry=Entry { command:super::hint(entry.command), ..entry };
        Ok(json!({"clients":clients,"uid":principal()?,"installed":issue.is_none(),"issue":issue,
            "json":entry.snippet(Format::Json),"toml":entry.snippet(Format::Codex),"vscode":entry.snippet(Format::VsCode)}))
    }).await.map_err(|_|"mcp_scan_failed")?
}

#[cfg(all(windows, test))]
#[test]
fn local_sids_never_grant_owner_or_bridge_access() {
    let me = "S-1-5-21-1-2-3-2204";
    let request = |code: &str| {
        Request {
            action: Action::Install,
            clients: vec!["cursor".into()],
            code: code.into(),
            files: "both".into(),
        }
        .entry("zterminal-mcp.exe", me.into())
    };
    for code in [
        "linux:42",
        "windows:",
        "windows:BA",
        "windows:S-1-5-21-1-2-3-2204",
        "windows:S-1-5-21-1-2-3-2205:fake",
        "windows:S-1-5-21-1-2-3-02205",
    ] {
        assert!(request(code).is_err());
    }
    let entry = request("windows:S-1-5-21-1-2-3-2205").unwrap();
    assert!(entry.local_service());
    assert_eq!(entry.env.len(), 2);
    assert_eq!(entry.env["ZTERMINAL_TASK_SID"], "S-1-5-21-1-2-3-2205");
    assert_eq!(entry.env["ZTERMINAL_MCP_FILES"], "both");
}
