//! Desktop registration is opt-in. Approval belongs to this OS account
//! and covers the live personal catalog. An IDE label is never an OS identity.
#[cfg(target_os = "macos")]
use super::super::macos_mcp::bundled;
use super::{
    Action, CHANGES, Client, Entry, McpProgram, PROBE, State, catalog, confirm, home, probe,
    storage,
};
use crate::terminal::quick::personal as access;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};
use tauri::WebviewWindow;
use zterminal_bridge::Result;
use zterminal_protocol::desktop::{CLIENT_ENV, Readiness};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Scan {},
    Verify {
        client: String,
    },
    Install {
        clients: Vec<String>,
        revision: String,
    },
    Remove {
        client: String,
        revision: String,
    },
    Disable {
        revision: String,
    },
}

// Return only known local states and a count to the WebView. Never forward
// free text or host details from a subprocess or an IDE configuration.
#[derive(Deserialize)]
pub(super) struct Health {
    state: Readiness,
    hosts: u32,
}

impl Health {
    pub(super) fn parse(value: &Value) -> Result<Self> {
        let health: Self = serde_json::from_value(value.clone()).map_err(|_| PROBE)?;
        if value["mode"] != "personal"
            || value["target_checked"] != false
            || value["ready"] != health.state.enabled()
            || value["enabled"] != health.state.enabled()
            || value["hosts_ready"] != (health.hosts > 0)
            || (health.hosts > 0) != (health.state == Readiness::Available)
        {
            return Err(PROBE);
        }
        Ok(health)
    }
}

#[cfg(not(target_os = "macos"))]
fn bundled() -> McpProgram {
    let program = super::mcp();
    let adjacent = std::env::current_exe().is_ok_and(|exe| {
        let name = if cfg!(windows) {
            "zterminal-mcp.exe"
        } else {
            "zterminal-mcp"
        };
        let desktop = if cfg!(windows) {
            "zterminal-desktop.exe"
        } else {
            "zterminal-desktop"
        };
        exe.file_name().is_some_and(|v| v == desktop)
            && exe.with_file_name(name) == Path::new(program.command)
    });
    if adjacent {
        program
    } else {
        McpProgram::unavailable(program.command, PROBE)
    }
}

fn entry(command: &'static str, id: &str) -> Entry {
    Entry {
        command,
        env: BTreeMap::from([(CLIENT_ENV, id.to_owned())]),
    }
}

fn process(base: &Path, c: &Client, command: &'static str, action: Action) -> State {
    if !c.detected {
        return State::Missing;
    }
    storage::process(base, c, &entry(command, c.id), action).unwrap_or_else(|e| e)
}

// Check the live profile on every worker call, including while connecting.
// Removed, repointed and unreadable registrations do not inherit this access.
pub(crate) fn registration(id: &str) -> std::result::Result<(), Readiness> {
    let base = home().map_err(|_| Readiness::ProfileUnavailable)?;
    let McpProgram { command, issue } = bundled();
    if issue.is_some() {
        return Err(Readiness::HelperUnavailable);
    }
    let state = catalog(&base)
        .iter()
        .find(|c| c.id == id)
        .map(|c| process(&base, c, command, Action::Scan));
    match state {
        Some(State::Registered) => Ok(()),
        None | Some(State::Missing | State::Available | State::Upgrade) => {
            Err(Readiness::RegistrationMissing)
        }
        Some(State::Conflict) => Err(Readiness::ProfileConflict),
        _ => Err(Readiness::ProfileUnavailable),
    }
}

fn select<'a>(items: &'a [Client], ids: &[String]) -> Result<Vec<&'a Client>> {
    let selected: Vec<_> = items
        .iter()
        .filter(|c| c.detected && ids.iter().any(|id| id == c.id))
        .collect();
    if selected.is_empty() || selected.len() != ids.len() {
        return Err("mcp_scan_changed");
    }
    Ok(selected)
}

fn inspect(base: &Path, command: &'static str) -> Vec<Value> {
    catalog(base)
        .iter()
        .map(|c| {
            let state = process(base, c, command, Action::Scan);
            json!({"id":c.id,"name":c.name,"state":state})
        })
        .collect()
}

#[tauri::command]
pub async fn personal_mcp(window: WebviewWindow, request: Request) -> Result<Value> {
    crate::packaged(&window)?;
    let _lock = if matches!(request, Request::Scan {}) {
        None
    } else {
        Some(CHANGES.try_lock().map_err(|_| "executor_busy")?)
    };
    let base = home()?;
    let McpProgram { command, issue } = bundled();
    let mut results = Vec::<Value>::new();
    let mut health = None;
    match request {
        Request::Scan {} => (),
        Request::Verify { client } => {
            if issue.is_some() {
                return Err(PROBE);
            }
            let items = catalog(&base);
            let c = select(&items, std::slice::from_ref(&client))?[0];
            let state = super::probe_access(&entry(command, c.id), false)
                .await?
                .personal
                .ok_or(PROBE)?;
            if bundled() != McpProgram::ready(command) {
                return Err(PROBE);
            }
            health = Some(
                json!({"client":c.id, "state":state.state, "hosts":state.hosts,
                "ready":state.state.enabled(),"message":state.state.guidance()}),
            );
        }
        Request::Install { clients, revision } => {
            if issue.is_some() {
                return Err(PROBE);
            }
            let items = catalog(&base);
            let selected = select(&items, &clients)?;
            let names = selected
                .iter()
                .map(|c| c.name)
                .collect::<Vec<_>>()
                .join("、");
            access::check_revision(&window, &revision)?;
            let detail = format!(
                "客户端　{names}\n\n这些 IDE 将能使用所有已确认指纹的个人主机，包括以后新增的主机。可按 SSH 账号的权限执行命令、上传、下载，也可修改或删除远程数据。\n\nIDE 可能自动批准请求，同一系统账号的其他程序也可能使用这些权限。未选中的客户端将停止访问，可随时在设置中停用。"
            );
            confirm(
                &window,
                "允许所选 IDE 使用 zterminal？",
                detail,
                "登记并启用",
            )
            .await?;
            crate::packaged(&window)?;
            if bundled() != McpProgram::ready(command) {
                return Err(PROBE);
            }
            // Verify the actual MCP → windowless native command path, not just
            // an initialize response. Status never initiates a network login.
            probe(&entry(command, selected[0].id)).await?;
            if bundled() != McpProgram::ready(command) {
                return Err(PROBE);
            }
            crate::packaged(&window)?;
            access::check_revision(&window, &revision)?;
            let fresh = catalog(&base);
            let checked = select(&fresh, &clients)?;
            if !checked
                .iter()
                .zip(&selected)
                .all(|(a, b)| a.path == b.path && a.id == b.id)
            {
                return Err("mcp_scan_changed");
            }
            access::prepare_files()?;
            let mut accepted = Vec::new();
            for c in checked {
                let state = process(&base, c, command, Action::Install);
                if matches!(state, State::Registered | State::Added)
                    && process(&base, c, command, Action::Scan) == State::Registered
                {
                    accepted.push(c.id.to_owned());
                }
                results.push(json!({"id":c.id,"state":state}));
            }
            // A failed registration must never activate an unconfirmed IDE.
            if !accepted.is_empty() {
                access::enable(&window, &revision, accepted)?;
            }
        }
        Request::Remove { client, revision } => {
            let items = catalog(&base);
            let c = select(&items, std::slice::from_ref(&client))?[0];
            if process(&base, c, command, Action::Scan) != State::Registered {
                return Err("mcp_scan_changed");
            }
            confirm(
                &window,
                "移除 zterminal 接入？",
                format!("停止 {} 对个人主机的访问，仅移除匹配的 MCP 配置。", c.name),
                "移除",
            )
            .await?;
            access::revoke(&window, &revision, Some(c.id))?;
            let state = process(&base, c, command, Action::Remove);
            results.push(json!({"id":c.id,"state":state}));
        }
        Request::Disable { revision } => {
            // Stopping access must remain possible if an IDE no longer has
            // a readable configuration or the bundled helper was moved.
            access::revoke(&window, &revision, None)?;
        }
    }
    crate::packaged(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = access::settings(&window)?;
        settings["installed"] = json!(issue.is_none());
        settings["issue"] = json!(issue);
        settings["clients"] = json!(inspect(&base, command));
        settings["results"] = json!(results);
        settings["health"] = json!(health);
        Ok(settings)
    })
    .await
    .map_err(|_| "mcp_scan_failed")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn codex_defaults_are_not_a_different_registration() {
        use super::super::Format;
        let spec = entry(
            "/Applications/zterminal 2.app/Contents/MacOS/zterminal-mcp",
            "codex",
        );
        let config = |extra: &str| {
            format!(
                "[mcp_servers.zterminal]\ncommand = '{}'\n{extra}\nenv = {{ {CLIENT_ENV} = 'codex' }}\n",
                spec.command
            )
        };
        let defaults = config(
            "enabled=true\nargs=[]\nstartup_timeout_sec=15.0\ntool_timeout_sec=60\nrequired=false",
        );
        for action in [Action::Scan, Action::Install] {
            assert_eq!(
                spec.edit(Format::Codex, &defaults, action),
                Ok((State::Registered, None))
            );
        }
        for change in [
            "enabled=false",
            "args=['--other']",
            "args=''",
            "command2='other'",
            "cwd='/tmp'",
            "env_vars=['KEY']",
            "url='other'",
            "tool_timeout_sec=-1",
            "enabled_tools=['x']",
            "startup_timeout_sec=nan",
        ] {
            for action in [Action::Scan, Action::Install, Action::Remove] {
                assert_eq!(
                    spec.edit(Format::Codex, &config(change), action),
                    Err(State::Conflict)
                );
            }
        }
        for other in [
            defaults.replace("'codex'", "'claude'"),
            defaults.replace("2.app", "3.app"),
            defaults.replace("'codex'", "'codex', OTHER='x'"),
        ] {
            assert_eq!(
                spec.edit(Format::Codex, &other, Action::Scan),
                Err(State::Conflict)
            );
        }
    }

    #[test]
    fn health_requires_consistent_local_status() {
        let valid = json!({"mode":"personal","state":"available","hosts":2,"ready":true,
            "enabled":true,"hosts_ready":true,"target_checked":false});
        assert_eq!(Health::parse(&valid).unwrap().hosts, 2);
        for (key, value) in [
            ("mode", json!("paired")),
            ("state", json!("custom")),
            ("hosts", json!(0)),
            ("hosts_ready", json!(false)),
            ("enabled", json!(false)),
            ("target_checked", json!(true)),
        ] {
            let mut bad = valid.clone();
            bad[key] = value;
            assert!(Health::parse(&bad).is_err());
        }
    }

    #[test]
    fn profile_override_and_untrusted_names_are_rejected() {
        for request in [
            json!({"action":"scan","home":"/tmp"}),
            json!({"action":"install","clients":["codex"],"revision":"v","grants":[]}),
            json!({"action":"remove","client":"codex","revision":"v","path":"mine"}),
            json!({"action":"install","clients":["codex"],"revision":"v","grants":[{"target":{"host_id":"x","revision":"v"},"scope":{"exec":false,"upload":false,"download":false},"pin":"self-defined"}]}),
        ] {
            assert!(serde_json::from_value::<Request>(request).is_err());
        }
    }
    #[test]
    fn old_public_entries_upgrade_without_touching_other_servers() {
        use super::super::Format;
        let path = "zterminal-mcp";
        for format in [Format::Json, Format::Claude, Format::Codex, Format::VsCode] {
            let input = if format == Format::Codex {
                "[mcp_servers.other]\ncommand = 'keep-me'\n"
            } else {
                r#"{"unrelated":"keep-me"}"#
            };
            let public = Entry {
                command: path,
                env: BTreeMap::new(),
            };
            let original = public
                .edit(format, input, Action::Install)
                .unwrap()
                .1
                .unwrap();
            let new = entry(path, "codex");
            assert_eq!(
                new.edit(format, &original, Action::Scan).unwrap().0,
                State::Upgrade
            );
            let upgraded = new
                .edit(format, &original, Action::Install)
                .unwrap()
                .1
                .unwrap();
            assert!(upgraded.contains("keep-me") && upgraded.contains(CLIENT_ENV));
            assert_eq!(
                new.edit(format, &upgraded, Action::Scan).unwrap().0,
                State::Registered
            );
            assert_eq!(
                entry(path, "claude").edit(format, &upgraded, Action::Install),
                Err(State::Conflict)
            );
            assert_eq!(
                new.edit(format, &upgraded, Action::Install).unwrap().1,
                None
            );
            let removed = new
                .edit(format, &upgraded, Action::Remove)
                .unwrap()
                .1
                .unwrap();
            assert!(removed.contains("keep-me") && !removed.contains(CLIENT_ENV));
        }
    }
}
