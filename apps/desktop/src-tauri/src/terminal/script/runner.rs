use super::{Channel, Connection, Link, Plan, Result, Value, json};
use russh::ChannelMsg;
use std::{
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};

const LIMIT: usize = 64 * 1024;
const DURATION: Duration = Duration::from_secs(180);
const UNKNOWN: &str = "script_unknown";
const START: &str = "script_unavailable";

// The exact same fixed argv works with macOS Bash 3.2 and Linux. No part
// of the model response is in the command line. Neither an interrupted
// write nor a syntax error may run a valid prefix. fd 3 leaves stdin at EOF.
// Bash 3.2 silently accepts a here-document ending at EOF. Also parse
// candidate bodies inside a group so a missing terminator consumes the
// closing parenthesis and fails syntax checking. Only execute the original.
const BASH: &str = r#"IFS= read -r -d "" _zt_dir || exit 125
IFS= read -r -d "" _zt_src || exit 125
if [[ -n "$_zt_dir" ]]; then builtin cd -- "$_zt_dir" || exit 125; fi
_zt_check=$(builtin printf "%s\n" "$_zt_src" | LC_ALL=C /bin/bash --noprofile --norc -n 2>&1)
if [[ $? != 0 || -n "$_zt_check" ]]; then builtin printf "%s\n" "$_zt_check" >&2; exit 2; fi
if [[ "$_zt_src" == *"<<"* ]]; then
  _zt_check=$(builtin printf "( :\n%s\n)\n" "$_zt_src" | LC_ALL=C /bin/bash --noprofile --norc -n 2>&1)
  if [[ $? != 0 || -n "$_zt_check" ]]; then builtin printf "%s\n" "$_zt_check" >&2; exit 2; fi
fi
builtin printf "%s\n" "$_zt_src" | /bin/bash --noprofile --norc /dev/fd/3 3<&0 </dev/null"#;

#[cfg(windows)]
const POWERSHELL: &str = r#"$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$body = $reader.ReadToEnd()
if (!$body.EndsWith([string][char]0, [StringComparison]::Ordinal)) { exit 125 }
$split = $body.IndexOf([char]0)
if ($split -lt 0 -or $split -ge $body.Length - 1) { exit 125 }
$script = [ScriptBlock]::Create($body.Substring($split + 1, $body.Length - $split - 2))
if ($split) { Set-Location -LiteralPath $body.Substring(0, $split) }
& $script
if (!$?) { exit 1 }
if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }"#;

pub(super) fn payload(plan: &Plan, script: String) -> Vec<u8> {
    let mut bytes = Vec::new();
    if let Some((_, dir)) = &plan.directory {
        bytes.extend_from_slice(dir.as_bytes());
    }
    bytes.push(0);
    bytes.extend_from_slice(script.as_bytes());
    bytes.push(0);
    bytes
}

// Coalesce tiny reads. Return a bounded tail of both streams in arrival
// order, decoded only at display time so split UTF-8 characters survive.
#[derive(Default)]
pub(crate) struct Output {
    bytes: Vec<u8>,
    truncated: bool,
    progress: Option<Channel<Value>>,
    last: Option<Instant>,
}

impl Output {
    pub(crate) fn push(&mut self, data: &[u8]) {
        let discard = (self.bytes.len() + data.len()).saturating_sub(LIMIT);
        if discard != 0 {
            self.truncated = true;
            let kept = discard.min(self.bytes.len());
            self.bytes.drain(..kept);
            self.bytes.extend_from_slice(&data[discard - kept..]);
        } else {
            self.bytes.extend_from_slice(data);
        }
        if let Some(channel) = &self.progress
            && self
                .last
                .is_none_or(|t| t.elapsed() >= Duration::from_millis(200))
        {
            self.last = Some(Instant::now());
            let _ = channel.send(self.snapshot(None));
        }
    }

    pub(crate) fn snapshot(&self, exit_code: Option<i64>) -> Value {
        json!({"output":String::from_utf8_lossy(&self.bytes), "truncated":self.truncated, "exit_code":exit_code})
    }
}

#[cfg(unix)]
fn local_command() -> Result<Command> {
    let mut cmd = Command::new("/bin/bash");
    cmd.args(["--noprofile", "--norc", "-c", BASH])
        .process_group(0);
    Ok(cmd)
}

#[cfg(windows)]
fn local_command() -> Result<Command> {
    let root = std::path::PathBuf::from(std::env::var_os("SystemRoot").ok_or(START)?);
    if !root.is_absolute() {
        return Err(START);
    }
    let mut cmd = Command::new(root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
    cmd.args([
        "-NoProfile",
        "-NoLogo",
        "-NonInteractive",
        "-Command",
        POWERSHELL,
    ])
    .creation_flags(0x0800_0000);
    Ok(cmd)
}

pub(super) async fn local(
    bytes: Vec<u8>,
    output: &mut Output,
    cancel: impl Future<Output = &'static str>,
) -> Result<i64> {
    let mut child = local_command()?
        .env_clear()
        .envs(super::super::local::shell_env())
        .current_dir(super::super::local::home().map_err(|_| START)?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| START)?;
    let mut stdin = child.stdin.take().ok_or(START)?;
    let mut stdout = child.stdout.take().ok_or(START)?;
    let mut stderr = child.stderr.take().ok_or(START)?;
    let pump = async {
        let send = async move {
            stdin.write_all(&bytes).await.map_err(|_| UNKNOWN)?;
            drop(stdin);
            Ok::<_, &'static str>(())
        };
        let read = async {
            let (mut a, mut b) = ([0; 8192], [0; 8192]);
            let (mut out, mut err) = (true, true);
            while out || err {
                tokio::select! {
                    n = stdout.read(&mut a), if out => {
                        let n = n.map_err(|_| UNKNOWN)?;
                        out = n > 0;
                        if out {output.push(&a[..n]);}
                    }
                    n = stderr.read(&mut b), if err => {
                        let n = n.map_err(|_| UNKNOWN)?;
                        err = n > 0;
                        if err {output.push(&b[..n]);}
                    }
                }
            }
            Ok::<_, &'static str>(())
        };
        tokio::try_join!(send, read)?;
        let status = child.wait().await.map_err(|_| UNKNOWN)?;
        status.code().map(i64::from).ok_or(UNKNOWN)
    };
    let result = tokio::select! { biased;
        reason = cancel => Err(reason),
        result = pump => result,
    };
    if result.is_err() && child.id().is_some() {
        #[cfg(unix)]
        if let Some(pid) = child
            .id()
            .and_then(|id| rustix::process::Pid::from_raw(id as i32))
        {
            let _ = rustix::process::kill_process_group(pid, rustix::process::Signal::KILL);
        }
        let _ = timeout(Duration::from_secs(1), child.kill()).await;
    }
    result
}

fn bootstrap() -> String {
    format!("exec /bin/bash --noprofile --norc -c '{BASH}'")
}

// libssh2 must finish one in-flight operation before another one can
// consume packets. Its PTY loop owns this short-lived exchange.
pub(crate) struct CompatJob {
    pub command: String,
    pub bytes: Vec<u8>,
    pub result: tokio::sync::oneshot::Sender<Result<Value>>,
    pub output: Output,
}

pub(super) async fn remote(
    connection: &Connection,
    bytes: Vec<u8>,
    output: &mut Output,
    cancel: impl Future<Output = &'static str>,
) -> Result<i64> {
    tokio::pin!(cancel);
    let mut channel = tokio::select! { biased;
        reason = &mut cancel => return Err(reason),
        channel = connection.session.channel_open_session() => channel.map_err(|_| START)?,
    };
    let run = async {
        channel.exec(true, bootstrap()).await.map_err(|_| START)?;
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) => break,
                Some(ChannelMsg::WindowAdjusted { .. }) => continue,
                _ => return Err(START),
            }
        }
        channel.data_bytes(bytes).await.map_err(|_| UNKNOWN)?;
        channel.eof().await.map_err(|_| UNKNOWN)?;
        let mut exit = None;
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, ext: 1 }) => {
                    output.push(&data)
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => exit = Some(i64::from(exit_status)),
                Some(ChannelMsg::ExitSignal { .. } | ChannelMsg::Failure) => return Err(UNKNOWN),
                Some(ChannelMsg::Close) | None => return exit.ok_or(UNKNOWN),
                _ => (),
            }
        }
    };
    let result = tokio::select! { biased;
        reason = &mut cancel => Err(reason),
        result = run => result,
    };
    if result.is_err() {
        let _ = timeout(Duration::from_secs(1), async {
            let _ = channel.signal(russh::Sig::TERM).await;
            let _ = channel.close().await;
        })
        .await;
    }
    result
}

pub(super) async fn run(
    plan: Plan,
    script: String,
    progress: Option<Channel<Value>>,
    stop: impl Future<Output = &'static str>,
) -> Result<Value> {
    let cancel = async { timeout(DURATION, stop).await.unwrap_or("script_timeout") };
    let mut output = Output {
        progress,
        ..Default::default()
    };
    let bytes = payload(&plan, script);
    let exit_code = match plan.remote {
        Some(Link::Standard(transport)) => {
            let connection = transport.upgrade().ok_or("session_closed")?;
            remote(&connection, bytes, &mut output, cancel).await?
        }
        Some(Link::Compatible(sender)) => {
            let (result, receive) = tokio::sync::oneshot::channel();
            sender
                .try_send(CompatJob {
                    command: bootstrap(),
                    bytes,
                    output,
                    result,
                })
                .map_err(|_| START)?;
            return tokio::select! { biased;
                reason = cancel => Err(reason),
                outcome = receive => outcome.map_err(|_| UNKNOWN)?,
            };
        }
        None => local(bytes, &mut output, cancel).await?,
    };
    Ok(output.snapshot(Some(exit_code)))
}

#[cfg(all(test, unix))]
#[tokio::test]
async fn syntax_check_does_not_confuse_a_missing_locale_with_incomplete_input() {
    assert!(
        !BASH.contains('\''),
        "remote argv encloses this fixed bootstrap in single quotes"
    );
    let mut child = local_command()
        .unwrap()
        .env_clear()
        .env("LC_ALL", "no_such_locale_12345")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"\0printf 'valid'\0")
        .await
        .unwrap();
    let out = child.wait_with_output().await.unwrap();
    assert_eq!(out.stdout, b"valid");
    assert!(out.status.success());
}
