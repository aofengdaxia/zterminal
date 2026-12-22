use super::*;
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
};
use tempfile::tempdir;

const PROGRAM: &str = "/usr/local/bin/zterminal-mcp";

fn local() -> Entry {
    Entry {
        command: PROGRAM,
        env: BTreeMap::new(),
    }
}

fn request(code: &str) -> Request {
    Request {
        action: Action::Install,
        clients: vec!["cursor".into()],
        code: code.into(),
        files: "none".into(),
    }
}

#[test]
fn diagnostics_reject_wrong_route_protocol_and_unexpected_fields() {
    let name = "lab".to_owned();
    let mut result = json!({"structuredContent":{"executor":"lab","ready":false,"hosts":[],"observed_at":100,
        "status":{"service_version":"0.1.0","protocol_version":1}}});
    assert!(parse_access(&result, Some(&name)).is_ok());
    result["structuredContent"]["readiness"] = json!({"upload":{"ready":false}});
    result["structuredContent"]["target_checked"] = json!(false);
    assert!(parse_access(&result, Some(&name)).is_ok());
    assert!(parse_access(&result, None).is_err());
    result["structuredContent"]["status"]["protocol_version"] = json!(2);
    assert!(parse_access(&result, Some(&name)).is_err());
    result["structuredContent"]["status"]["protocol_version"] = json!(1);
    result["structuredContent"]["unexpected"] = json!(true);
    assert!(parse_access(&result, Some(&name)).is_err());
}

#[cfg(target_os = "linux")]
#[test]
fn local_authorized_entry_can_only_target_an_independent_service() {
    for code in [
        "linux:0",
        "linux:502",
        "linux:4294967295",
        "linux:0501",
        "linux:+501",
        "linux:100:bad",
    ] {
        assert!(request(code).entry(PROGRAM, 502).is_err());
    }
    let mut req = request("linux:501");
    req.files = "both".into();
    let entry = req.entry(PROGRAM, 502).unwrap();
    assert_eq!(entry.env.len(), 2);
    assert_eq!(entry.env["ZTERMINAL_TASK_UID"], "501");
    assert_eq!(entry.env["ZTERMINAL_MCP_FILES"], "both");
}

#[test]
fn registration_cannot_supply_paths_commands_extra_env_or_another_account() {
    let valid = json!({"action":"install","clients":["cursor"],"code":"","files":"none"});
    assert!(serde_json::from_value::<Request>(valid.clone()).is_ok());
    for key in [
        "path", "program", "command", "env", "uid", "socket", "home", "args",
    ] {
        let mut forged = valid.clone();
        forged[key] = json!("forbidden");
        assert!(serde_json::from_value::<Request>(forged).is_err());
    }
    for code in [
        "502:502:dev",
        "0:502:dev",
        "501:0:dev",
        "501:502:../test",
        "501:502:test/a",
        "501:502:name:other",
        "1:2",
        "501:502:x\n",
    ] {
        assert!(request(code).entry(PROGRAM, 502).is_err());
    }
    let mut req = request("501:502:dev");
    req.files = "upload".into();
    assert!(matches!(req.entry(PROGRAM, 501), Err("mcp_wrong_account")));
    let entry = req.entry(PROGRAM, 502).unwrap();
    assert_eq!(entry.env["ZTERMINAL_MCP_FILES"], "upload");
    assert!(entry.env["ZTERMINAL_BRIDGE_SOCKET"].ends_with("/tmp/zterminal-bridge-501/dev.sock"));
    assert_eq!(entry.env.len(), 4);
    req.code.clear();
    assert!(req.entry(PROGRAM, 502).is_err());
    let dir = tempdir().unwrap();
    let mut apps = catalog(dir.path());
    let c = apps.iter_mut().find(|c| c.id == "cursor").unwrap();
    c.detected = false;
    assert!(req.selected(&apps).is_err());
    apps.iter_mut().find(|c| c.id == "cursor").unwrap().detected = true;
    assert_eq!(req.selected(&apps).unwrap().len(), 1);
    for ids in [
        vec![],
        vec!["cursor", "cursor"],
        vec!["cursor", "../../custom"],
    ] {
        req.clients = ids.into_iter().map(String::from).collect();
        assert!(req.selected(&apps).is_err());
    }
}

#[test]
fn catalog_installs_only_user_profiles_and_round_trips_all_formats() {
    let root = tempdir().unwrap();
    let home = root.path();
    let mut apps = catalog(home);
    assert!(apps.len() >= 10);
    for c in &mut apps {
        // Simulate startup before any user MCP file has been created.
        c.detected = true;
    }
    let selected: Vec<_> = apps.iter().collect();
    for entry in [local(), request("501:502:dev").entry(PROGRAM, 502).unwrap()] {
        assert!(
            report(home, &selected, &entry, Action::Scan)
                .iter()
                .all(|v| v["state"] == "available")
        );
        for c in &apps {
            let path = home.join(&c.path);
            assert_eq!(
                storage::process(home, c, &entry, Action::Install),
                Ok(State::Added),
                "{}",
                c.id
            );
            let bytes = fs::read_to_string(&path).unwrap();
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            if c.id == "codex" {
                let doc = bytes.parse::<toml_edit::DocumentMut>().unwrap();
                assert_eq!(
                    doc["mcp_servers"]["zterminal"]["command"].as_str(),
                    Some(PROGRAM)
                );
            } else {
                let obj: Value = serde_json::from_str(&bytes).unwrap();
                let key = if c.id == "vscode" {
                    "servers"
                } else {
                    "mcpServers"
                };
                assert_eq!(obj[key]["zterminal"]["command"], PROGRAM);
                if matches!(c.id, "claude" | "vscode") {
                    assert_eq!(obj[key]["zterminal"]["type"], "stdio");
                }
            }
            assert_eq!(
                storage::process(home, c, &entry, Action::Install),
                Ok(State::Registered)
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), bytes);
            assert_eq!(
                storage::process(home, c, &entry, Action::Remove),
                Ok(State::Removed)
            );
            assert_eq!(
                storage::process(home, c, &entry, Action::Remove),
                Ok(State::Available)
            );
        }
    }
    let detected = catalog(home);
    assert!(detected.iter().all(|c| c.detected));
    assert!(detected.iter().any(|c| c.path == ".qoder/settings.json"));
    let legacy = home.join(".gemini/antigravity/mcp_config.json");
    fs::create_dir_all(legacy.parent().unwrap()).unwrap();
    fs::rename(home.join(".gemini/config/mcp_config.json"), &legacy).unwrap();
    assert!(
        catalog(home)
            .iter()
            .any(|c| c.id == "antigravity" && home.join(&c.path) == legacy)
    );
}

#[test]
fn jsonc_comments_toml_tables_and_existing_private_values_are_preserved() {
    let spec = local();
    for (fmt, original, other) in [
        (
            Format::Codex,
            "# Keep\nmodel = 'x'\n[mcp_servers.other]\ncommand = 'ok' # Keep me\n",
            "command = 'ok' # Keep me",
        ),
        (
            Format::Codex,
            "mcp_servers = { other = { command = 'ok' } }\n",
            "command = 'ok'",
        ),
        (
            Format::Jsonc,
            "{\n// 保留\n\"mcpServers\": {\"other\":{\"args\":[1e+10]},},\n}",
            "\"other\":{\"args\":[1e+10]}",
        ),
        (
            Format::VsCode,
            "{\"servers\":{/* IDE */},\"inputs\":[],}",
            "/* IDE */",
        ),
        (
            Format::Claude,
            r#"{"private":{"notShared":"a\u0062"},"projects":{}}"#,
            r#""private":{"notShared":"a\u0062"}"#,
        ),
    ] {
        let added = spec
            .edit(fmt, original, Action::Install)
            .unwrap()
            .1
            .unwrap();
        assert!(added.contains(other));
        assert_eq!(
            spec.edit(fmt, &added, Action::Install),
            Ok((State::Registered, None))
        );
        let removed = spec.edit(fmt, &added, Action::Remove).unwrap().1.unwrap();
        assert!(removed.contains(other));
        assert_eq!(
            spec.edit(fmt, &removed, Action::Scan),
            Ok((State::Available, None))
        );
    }
    let last = r#"{"mcpServers":{"other":{},"zterminal":{"args":[],"command":"/usr/local/bin/zterminal-mcp"}}}"#;
    let text = spec
        .edit(Format::Json, last, Action::Remove)
        .unwrap()
        .1
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap(),
        json!({"mcpServers":{"other":{}}})
    );
}

#[test]
fn foreign_or_ambiguous_configuration_is_not_replaced_or_removed() {
    for (fmt, input) in [
        (Format::Json, "{"),
        (Format::Json, "[]"),
        (Format::Json, r#"{"mcpServers":null}"#),
        (Format::Json, r#"{"mcpServers":{},"mcpSe\u0072vers":{}}"#),
        (
            Format::Json,
            r#"{"mcpServers":{"zterminal":{},"zterminal":{}}}"#,
        ),
        (
            Format::Json,
            r#"{"mcpServers":{"zterminal":{"command":"x","command":"/usr/local/bin/zterminal-mcp","args":[]}}}"#,
        ),
        (
            Format::Jsonc,
            r#"{"mcpServers":{"zterminal":{"command":"custom","env":{"key":"private"}}}}"#,
        ),
        (Format::Jsonc, r#"{"mcpServers":{} "x":0}"#),
        (Format::Codex, "mcp_servers = 'invalid'"),
        (
            Format::Codex,
            "[mcp_servers.zterminal]\ncommand='/usr/local/bin/zterminal-mcp'\nenabled=false\n",
        ),
        (Format::Codex, "[broken"),
    ] {
        for action in [Action::Install, Action::Remove] {
            assert!(matches!(
                local().edit(fmt, input, action),
                Err(State::Invalid | State::Conflict)
            ));
        }
    }
}

#[test]
fn batch_isolates_errors_preserves_other_servers_and_never_follows_links() {
    let tmp = tempdir().unwrap();
    let home = tmp.path();
    fs::create_dir(home.join(".codex")).unwrap();
    fs::create_dir(home.join(".cursor")).unwrap();
    let dest = home.join(".cursor/mcp.json");
    let foreign = home.join(".claude.json");
    fs::write(
        &foreign,
        r#"{"private":"never-export","mcpServers":{"zterminal":{"command":"mine"}}}"#,
    )
    .unwrap();
    symlink(&foreign, &dest).unwrap();
    symlink(home.join(".cursor"), home.join(".qoder")).unwrap();
    let all = catalog(home);
    let selection = all
        .iter()
        .filter(|c| matches!(c.id, "claude" | "cursor" | "codex" | "qoder"))
        .collect::<Vec<_>>();
    let reply = report(home, &selection, &local(), Action::Install);
    let status = |name: &str| reply.iter().find(|c| c["id"] == name).unwrap()["state"].clone();
    assert_eq!(status("claude"), "conflict");
    assert_eq!(status("cursor"), "unsafe");
    assert_eq!(status("qoder"), "unsafe");
    assert_eq!(status("codex"), "added");
    assert!(!json!(reply).to_string().contains("never-export"));
    assert!(
        fs::read_to_string(&foreign)
            .unwrap()
            .contains("never-export")
    );
    fs::remove_file(&dest).unwrap();
    fs::hard_link(&foreign, &dest).unwrap();
    let cursor = all.iter().find(|c| c.id == "cursor").unwrap();
    let write = || storage::process(home, cursor, &local(), Action::Install);
    assert_eq!(write(), Err(State::Unsafe));
    fs::remove_file(&dest).unwrap();
    fs::write(&dest, "{}").unwrap();
    fs::set_permissions(&dest, fs::Permissions::from_mode(0o444)).unwrap();
    assert_eq!(write(), Err(State::Unsafe));
    fs::set_permissions(&dest, fs::Permissions::from_mode(0o600)).unwrap();
    fs::File::create(&dest)
        .unwrap()
        .set_len(2 * 1024 * 1024 + 1)
        .unwrap();
    assert_eq!(write(), Err(State::Large));
}

#[cfg(target_os = "linux")]
#[test]
fn portable_linux_helper_never_publishes_home_or_accepts_a_link_or_a_writable_program() {
    use super::super::{hint, trusted_linux_helper};
    use std::os::unix::fs::{PermissionsExt, symlink};
    let root = tempdir().unwrap();
    let helper = root.path().join("zterminal-mcp");
    fs::write(&helper, b"").unwrap();
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o777)).unwrap();
    assert!(!trusted_linux_helper(&helper));
    assert_eq!(hint(helper.to_str().unwrap()), "zterminal-mcp");
    fs::remove_file(&helper).unwrap();
    symlink("/bin/true", &helper).unwrap();
    assert!(!trusted_linux_helper(&helper));
    assert!(!trusted_linux_helper(Path::new("zterminal-mcp")));
    assert_eq!(hint("/usr/bin/zterminal-mcp"), "/usr/bin/zterminal-mcp");
}

// Opt-in compatibility test. Never install in a developer's real profile.
#[tokio::test]
#[ignore = "requires a built MCP executable and optional offline client binaries"]
async fn isolated_native_mcp_clients() {
    let tmp = tempdir().unwrap();
    let home = tmp.path();
    let program = std::env::var("ZTERMINAL_TEST_MCP").unwrap();
    assert!(Path::new(&program).is_absolute());
    let entry = Entry {
        command: program.leak(),
        env: BTreeMap::new(),
    };
    probe(&entry).await.unwrap();
    let mut bad = request("12001:12002:not-running")
        .entry(entry.command, 12002)
        .unwrap();
    bad.env.insert(
        "ZTERMINAL_BRIDGE_SOCKET",
        home.join("offline.sock").display().to_string(),
    );
    assert_eq!(probe(&bad).await, Err(PAIR));
    let apps = catalog(home);
    for (id, var, flags) in [
        (
            "codex",
            "ZTERMINAL_TEST_CODEX",
            &["mcp", "list", "--json"][..],
        ),
        ("claude", "ZTERMINAL_TEST_CLAUDE", &["mcp", "list"][..]),
        ("qoder", "ZTERMINAL_TEST_QODER", &["mcp", "list"][..]),
    ] {
        let Some(binary) = std::env::var_os(var) else {
            continue;
        };
        let item = apps.iter().find(|c| c.id == id).unwrap();
        assert_eq!(
            storage::process(home, item, &entry, Action::Install),
            Ok(State::Added)
        );
        let mut cmd = tokio::process::Command::new(binary);
        cmd.args(flags)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("HOME", home)
            .env("CODEX_HOME", home.join(".codex"))
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
            .env("NO_COLOR", "1")
            .current_dir(home)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        let result = tokio::time::timeout(Duration::from_secs(35), cmd.output())
            .await
            .unwrap()
            .unwrap();
        let output = String::from_utf8_lossy(&result.stdout);
        assert!(
            result.status.success() && output.contains("zterminal"),
            "{id} did not list zterminal"
        );
        match id {
            "codex" => assert!(output.contains(entry.command)),
            "claude" => assert!(output.contains("Connected")),
            _ => assert!(output.to_lowercase().contains("connected")),
        }
        println!("Verified {id} under a disposable HOME");
    }
}
