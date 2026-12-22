//! Desktop registration is opt-in. Approval belongs to this OS account
//! and these host revisions. An IDE name is a label, never an OS identity.
use super::{
    Action, CHANGES, Client, Entry, PROBE, State, catalog, confirm, home, mcp, probe, storage,
};
use crate::terminal::quick::personal::{self as access, Grant};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};
use tauri::WebviewWindow;
use zterminal_bridge::Result;
use zterminal_protocol::desktop::CLIENT_ENV;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Scan {},
    Install {
        clients: Vec<String>,
        grants: Vec<Grant>,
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

fn bundled() -> (&'static str, bool) {
    let (command, installed) = mcp();
    let adjacent = std::env::current_exe().is_ok_and(|exe| {
        let name = if cfg!(windows) {
            "zterminal-mcp.exe"
        } else {
            "zterminal-mcp"
        };
        let desktop = if cfg!(target_os = "macos") {
            "zterminal"
        } else if cfg!(windows) {
            "zterminal-desktop.exe"
        } else {
            "zterminal-desktop"
        };
        exe.file_name().is_some_and(|v| v == desktop)
            && exe.with_file_name(name) == Path::new(command)
    });
    (command, installed && adjacent)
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
pub(crate) fn registered(id: &str) -> bool {
    let Ok(base) = home() else { return false };
    let (command, installed) = bundled();
    installed
        && catalog(&base)
            .iter()
            .any(|c| c.id == id && process(&base, c, command, Action::Scan) == State::Registered)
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
    let (command, installed) = bundled();
    let mut results = Vec::<Value>::new();
    match request {
        Request::Scan {} => (),
        Request::Install {
            clients,
            grants,
            revision,
        } => {
            if !installed {
                return Err(PROBE);
            }
            let items = catalog(&base);
            let selected = select(&items, &clients)?;
            let names = selected
                .iter()
                .map(|c| c.name)
                .collect::<Vec<_>>()
                .join("、");
            let targets = access::preview(&window, &revision, &grants)?;
            let detail = format!(
                "客户端　{names}\n\n{targets}\n\n仅以上选择有效，未选中的客户端将停止访问。权限保持到撤销或主机变更。IDE 可能自动批准请求，同一系统账号的其他程序也可能使用这些权限。请仅在受信任的个人电脑使用。"
            );
            confirm(
                &window,
                "允许所选 IDE 使用 zterminal？",
                detail,
                "登记并启用",
            )
            .await?;
            crate::packaged(&window)?;
            if bundled() != (command, true) {
                return Err(PROBE);
            }
            // Verify the actual MCP → windowless native command path, not just
            // an initialize response. Status never initiates a network login.
            probe(&entry(command, selected[0].id)).await?;
            crate::packaged(&window)?;
            access::preview(&window, &revision, &grants)?;
            let fresh = catalog(&base);
            let checked = select(&fresh, &clients)?;
            if !checked
                .iter()
                .zip(&selected)
                .all(|(a, b)| a.path == b.path && a.id == b.id)
            {
                return Err("mcp_scan_changed");
            }
            access::prepare_files(&grants)?;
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
                access::enable(&window, &revision, accepted, grants)?;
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
        settings["installed"] = json!(installed);
        settings["clients"] = json!(inspect(&base, command));
        settings["results"] = json!(results);
        Ok(settings)
    })
    .await
    .map_err(|_| "mcp_scan_failed")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_override_and_untrusted_names_are_rejected() {
        for request in [
            json!({"action":"scan","home":"/tmp"}),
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
