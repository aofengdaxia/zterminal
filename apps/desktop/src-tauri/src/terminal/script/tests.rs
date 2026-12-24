use super::*;
use std::future::pending;

fn bash() -> Plan {
    Plan {
        engine: Engine::Bash,
        directory: None,
        remote: None,
    }
}

#[test]
fn no_hidden_lines_overlong_bodies_or_user_supplied_paths() {
    for value in [
        "",
        " \n\t",
        "pwd\x00\nwhoami",
        "\x1b[2m",
        "f\rtest",
        "x\u{202e}txt",
    ] {
        assert!(!valid(value));
    }
    assert!(valid("for i in 1 2; do\n\tprintf '%s' \"$i\"\ndone\n"));
    assert!(valid(&"多".repeat(8192)));
    assert!(!valid(&"多".repeat(8193)));
    let mut data =
        json!({"op":"run","engine":"bash","job":1,"directory":2,"revision":"v","script":"pwd"});
    assert!(serde_json::from_value::<Request>(data.clone()).is_ok());
    data["cwd"] = "/".into();
    assert!(serde_json::from_value::<Request>(data).is_err());
}

#[tokio::test]
async fn tickets_cannot_replay_cancel_another_job_or_outlive_a_pane() {
    let mut slot = Slot::default();
    let mut stop = slot.begin(1).unwrap();
    assert!(slot.begin(2).is_err());
    assert!(slot.stop(2).is_err());
    assert!(stop.try_recv().is_err());
    slot.stop(1).unwrap();
    assert_eq!(stop.recv().await, Some(()));
    assert!(slot.begin(2).is_err());
    slot.active = None;
    assert!(slot.begin(1).is_err());
    slot.stop(2).unwrap();
    assert!(slot.begin(2).is_err());
    let mut cancelled = slot.begin(3).unwrap();
    assert!(slot.stop(1).is_err());
    drop(slot);
    assert!(cancelled.recv().await.is_none());
}

const TRIAL: &str = r#"set -eu
total=0
add() { total=$((total + $1)); }
for n in 2 3 5; do
    add "$n"
done
if [ "$total" = 10 ]; then
    cat <<'REPORT'
literal "$HOME" $(false)
REPORT
fi
printf '总数=%s\n' "$total"
printf 'detail\n' >&2
exit 7"#;

fn check_trial(frame: &Value) {
    assert_eq!(frame["exit_code"], 7);
    assert_eq!(frame["truncated"], false);
    let stdout = frame["output"].as_str().unwrap();
    assert!(stdout.contains("总数=10") && stdout.contains("detail"));
    assert!(stdout.contains("literal \"$HOME\" $(false)"));
}

#[cfg(unix)]
#[tokio::test]
async fn local_script_preserves_literals_directory_and_exit_status() {
    let mut plan = bash();
    let dir = tempfile::Builder::new()
        .prefix("with ' $(exit) 空格")
        .tempdir()
        .unwrap();
    plan.directory = Some((3, dir.path().to_str().unwrap().into()));
    let script = format!("printf '%s\\n' \"$PWD\"\n{TRIAL}");
    let result = runner::run(plan, script, None, pending()).await.unwrap();
    check_trial(&result);
    assert!(
        result["output"]
            .as_str()
            .unwrap()
            .contains(dir.path().to_str().unwrap())
    );
}

#[cfg(unix)]
#[tokio::test]
async fn no_side_effects_for_syntax_errors_truncation_or_bad_directory() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("ran");
    let source = format!("touch '{}'\n", marker.display());
    for tail in [
        "if true; then\n",
        "cat <<END\nmissing\n",
        "cat <<-'END'\n\tmissing\n",
        "cat <<')'\nmissing",
        "echo '",
    ] {
        let result = runner::run(bash(), source.clone() + tail, None, pending())
            .await
            .unwrap();
        assert_eq!(result["exit_code"], 2);
        assert!(!marker.exists());
    }
    let mut bytes = runner::payload(&bash(), source.clone());
    bytes.pop();
    let code = runner::local(bytes, &mut Default::default(), pending())
        .await
        .unwrap();
    assert_eq!(code, 125);
    let mut plan = bash();
    plan.directory = Some((1, marker.to_str().unwrap().into()));
    let result = runner::run(plan, source, None, pending()).await.unwrap();
    assert_eq!(result["exit_code"], 125);
    assert!(!marker.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn valid_heredocs_keep_tabs_quotes_and_original_line_numbers() {
    let source = "cat <<-'END'\n\t$HOME\n\tEND\ncat <<< \"line $LINENO\"";
    let result = runner::run(bash(), source.into(), None, pending())
        .await
        .unwrap();
    assert_eq!(result["exit_code"], 0);
    assert_eq!(result["output"], "$HOME\nline 4\n");
}

#[cfg(unix)]
#[tokio::test]
async fn large_script_cannot_consume_its_body_as_stdin_and_output_is_bounded() {
    let source = format!(
        "#{}\ncat\nprintf '%090000d' 1\nprintf 'end'",
        "x".repeat(20000)
    );
    let frame = runner::run(bash(), source, None, pending()).await.unwrap();
    assert_eq!(frame["exit_code"], 0);
    assert_eq!(frame["truncated"], true);
    let output = frame["output"].as_str().unwrap();
    assert_eq!(output.len(), 65536);
    assert!(output.ends_with("1end"));
}

#[cfg(unix)]
#[tokio::test]
async fn cancel_interrupts_script_with_a_blocking_child() {
    use std::time::Duration;
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        runner::run(bash(), "sleep 15\necho late".into(), None, async {
            tokio::time::sleep(Duration::from_millis(80)).await;
            "script_stopped"
        }),
    )
    .await
    .unwrap();
    assert_eq!(result.unwrap_err(), "script_stopped");
}

#[cfg(any(target_os = "linux", windows))]
pub(crate) async fn openssh_trial(transport: Link) {
    let remote = || Plan {
        remote: Some(transport.clone()),
        ..bash()
    };
    let result = runner::run(remote(), TRIAL.into(), None, pending())
        .await
        .unwrap();
    check_trial(&result);
    let broken = runner::run(
        remote(),
        "echo earlier\nif true; then".into(),
        None,
        pending(),
    )
    .await
    .unwrap();
    assert_eq!(broken["exit_code"], 2);
    assert!(!broken["output"].as_str().unwrap().contains("earlier"));
    let result = runner::run(remote(), "sleep 5\necho late".into(), None, async {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        "script_stopped"
    })
    .await;
    assert_eq!(result.unwrap_err(), "script_stopped");
    let result = runner::run(remote(), "id -un".into(), None, pending())
        .await
        .unwrap();
    assert_eq!(result["output"], "sshtrial\n");
    // The enclosing test still has to resize/use/exit the original PTY.
}

#[cfg(windows)]
#[tokio::test]
async fn windows_script_runs_whole_block_and_preserves_exit_status() {
    let plan = Plan {
        engine: Engine::PowerShell,
        ..bash()
    };
    let source =
        "$sum = 0\nforeach ($n in 1..4) { $sum += $n }\nWrite-Output \"合计=$sum\"\nexit 7";
    let result = runner::run(plan, source.into(), None, pending())
        .await
        .unwrap();
    assert_eq!(result["exit_code"], 7);
    assert!(result["output"].as_str().unwrap().contains("合计=10"));
}
