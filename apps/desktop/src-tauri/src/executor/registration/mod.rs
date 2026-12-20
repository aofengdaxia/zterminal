//! User-scoped MCP registration, independent of the broker's private store.
//! A paired IDE must run this page as the enrolled assistant, never as its broker.
mod catalog;
mod format;
mod storage;
#[cfg(test)]
mod tests;

use super::{confirm, home, mcp};
use catalog::{Client, catalog};
use format::Format;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path, process::Stdio, time::Duration};
use tauri::WebviewWindow;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use zterminal_bridge::{Result, uid};
use zterminal_protocol::executor::valid_name;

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

impl Request {
    fn entry(&self, command: &'static str, me: u32) -> Result<Entry> {
        let mut env = BTreeMap::new();
        if !self.code.is_empty() {
            let mut parts = self.code.split(':');
            let broker = parts
                .next()
                .and_then(|s| s.parse::<u32>().ok())
                .ok_or(INVALID)?;
            let assistant = parts
                .next()
                .and_then(|s| s.parse::<u32>().ok())
                .ok_or(INVALID)?;
            let name = parts.next().ok_or(INVALID)?;
            if parts.next().is_some()
                || !valid_name(name)
                || matches!(broker, 0 | u32::MAX)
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
            env.insert("ZTERMINAL_EXECUTOR", name.into());
            env.insert("ZTERMINAL_BRIDGE_UID", broker.to_string());
            env.insert(
                "ZTERMINAL_BRIDGE_SOCKET",
                format!("{tmp}/zterminal-bridge-{broker}/{name}.sock"),
            );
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
    let paired = entry.env.get("ZTERMINAL_EXECUTOR");
    let mut child = tokio::process::Command::new(entry.command)
        .env_clear()
        .envs(
            entry
                .env
                .iter()
                .filter(|(k, _)| **k != "ZTERMINAL_MCP_FILES"),
        )
        .current_dir("/")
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
        let call = if paired.is_some() {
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
        if let Some(name) = paired {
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
        Ok(())
    };
    let result = tokio::time::timeout(
        Duration::from_secs(if paired.is_some() { 25 } else { 5 }),
        run,
    )
    .await;
    drop(input);
    let _ = child.kill().await;
    result.map_err(|_| if paired.is_some() { PAIR } else { PROBE })?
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
    let (command, installed) = mcp();
    let entry = request.entry(command, uid())?;
    let action = request.action;
    if action != Action::Scan {
        if action == Action::Install && !installed {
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
                "已配对执行机 {name} · 代理 UID {}",
                entry.env["ZTERMINAL_BRIDGE_UID"]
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
                "当前系统账号 UID {}\n{names}\n{mode}\n文件工具  {files}\n\n{detail}",
                uid()
            ),
            button,
        )
        .await?;
        if action == Action::Install {
            if mcp() != (command, true) {
                return Err(PROBE);
            }
            probe(&entry).await?;
        }
    }
    crate::packaged(&window)?;
    tauri::async_runtime::spawn_blocking(move|| {
        let candidates = catalog(&base);
        let selected = request.selected(&candidates)?;
        let clients = report(&base,&selected,&entry,action);
        Ok(json!({"clients":clients,"uid":uid(),"installed":installed,
            "json":entry.snippet(Format::Json),"toml":entry.snippet(Format::Codex),"vscode":entry.snippet(Format::VsCode)}))
    }).await.map_err(|_|"mcp_scan_failed")?
}
