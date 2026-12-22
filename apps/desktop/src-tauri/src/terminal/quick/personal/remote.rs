use super::super::{bridge, files, login};
use super::{Authorized, Operation, Result, Target};
use russh::ChannelMsg;
use serde_json::{Value, json};
use std::{path::Path, time::Duration};
use zeroize::Zeroizing;
use zterminal_protocol::desktop::MAX_COMMAND;
use zterminal_ssh::Connection;

const INVALID: &str = "invalid_remote_request";
const UNKNOWN: &str = "outcome_unknown";
const MAX_STREAM: usize = 16 * 1024;

fn command(op: &Operation) -> Result<Option<&str>> {
    match op {
        Operation::Exec { command, .. }
            if !command.trim().is_empty()
                && command.len() <= MAX_COMMAND
                && !command
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\n' | '\t')) =>
        {
            Ok(Some(command))
        }
        Operation::Exec { .. } => Err(INVALID),
        Operation::Check { check, .. } => Ok(Some(match check.as_str() {
            "system" => "/usr/bin/uname -srm",
            "disk" => "/usr/bin/df -h /",
            "uptime" => "/usr/bin/uptime",
            "memory" => "/usr/bin/free -h",
            _ => return Err(INVALID),
        })),
        _ => Ok(None),
    }
}

// Keep only bounded, complete lines. Sensitive markers may span SSH packets.
// These heuristics are a second line of defense, not a way to share secrets.
#[derive(Default)]
struct Output {
    bytes: Zeroizing<Vec<u8>>,
    truncated: bool,
}
impl Output {
    fn push(&mut self, data: &[u8]) {
        let n = (MAX_STREAM - self.bytes.len()).min(data.len());
        self.bytes.extend_from_slice(&data[..n]);
        self.truncated |= n != data.len();
    }
    fn finish(self) -> (String, bool) {
        let mut out = String::new();
        let mut private = false;
        for raw in self.bytes.split_inclusive(|b| *b == b'\n') {
            if self.truncated && !raw.ends_with(b"\n") {
                break;
            }
            let Ok(line) = std::str::from_utf8(raw) else {
                out.push_str("[redacted]\n");
                continue;
            };
            let lower = Zeroizing::new(line.to_ascii_lowercase());
            if lower.contains("-----begin ") {
                private = true;
            }
            if private
                || raw.len() > 8192
                || line
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\n' | '\t' | '\r'))
                || [
                    "private key",
                    "password",
                    "passwd",
                    "token",
                    "authorization:",
                    "api_key",
                    "api-key",
                    "apikey",
                    "secret",
                    "bearer ",
                    "cookie:",
                    "credential",
                    "sk-",
                    "ghp_",
                    "://",
                ]
                .iter()
                .any(|needle| lower.contains(needle))
            {
                out.push_str("[redacted]\n");
            } else {
                out.push_str(&line.replace('\r', ""));
            }
            if lower.contains("-----end ") {
                private = false;
            }
        }
        (out, self.truncated)
    }
}

async fn shell(connection: &Connection, command: &str, grant: &Authorized<'_>) -> Result<Value> {
    let mut channel = connection
        .session
        .channel_open_session()
        .await
        .map_err(|_| "channel_rejected")?;
    grant.check()?;
    channel.exec(true, command).await.map_err(|_| UNKNOWN)?;
    channel.eof().await.map_err(|_| UNKNOWN)?;
    let mut out = Output::default();
    let mut err = Output::default();
    let mut exit = None;
    let mut tick = tokio::time::interval(Duration::from_secs(2));
    loop {
        let msg = tokio::select! {
            _=tick.tick()=>{grant.check().map_err(|_|UNKNOWN)?;continue;}
            msg=channel.wait()=>msg,
        };
        match msg {
            Some(ChannelMsg::Data { data }) => out.push(&data),
            Some(ChannelMsg::ExtendedData { data, ext: 1 }) => err.push(&data),
            Some(ChannelMsg::ExitStatus { exit_status }) => exit = Some(exit_status),
            Some(ChannelMsg::Failure) => return Err("channel_rejected"),
            Some(ChannelMsg::ExitSignal { .. }) => return Err(UNKNOWN),
            Some(ChannelMsg::Close) | None => break,
            _ => (),
        }
    }
    let code = exit.ok_or(UNKNOWN)?;
    let (stdout, a) = out.finish();
    let (stderr, b) = err.finish();
    Ok(json!({"exit_code":code,"stdout":stdout,"stderr":stderr,"truncated":a||b}))
}

fn valid_file(file: &str) -> bool {
    crate::local_fs::component(file)
        && !file.contains('\\')
        && !file.starts_with('.')
        && !file.contains(':')
        && !file.ends_with(['.', ' '])
}
fn validate_transfer(op: &Operation) -> Result<()> {
    match op {
        Operation::Upload {
            file, directory, ..
        } if !valid_file(file) || !zterminal_ssh::files::valid(directory) => Err(INVALID),
        Operation::Download { path, .. }
            if !zterminal_ssh::files::valid(path)
                || !path.rsplit('/').next().is_some_and(valid_file) =>
        {
            Err(INVALID)
        }
        _ => Ok(()),
    }
}
fn source(dir: &Path, file: &str) -> Result<std::path::PathBuf> {
    if !valid_file(file) {
        return Err(INVALID);
    }
    let src = dir.join(file);
    let input = crate::local_fs::read_file(&src).map_err(|_| "unsafe_source")?;
    let meta = input.metadata().map_err(|_| "unsafe_source")?;
    if !meta.is_file() {
        return Err("unsafe_source");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != zterminal_bridge::uid() || meta.nlink() != 1 || meta.mode() & 0o022 != 0 {
            return Err("unsafe_source");
        }
    }
    #[cfg(windows)]
    zterminal_platform::security::verify_owner(&input, &zterminal_bridge::principal()?)
        .map_err(|_| "unsafe_source")?;
    Ok(src)
}

async fn transfer(connection: &Connection, grant: &Authorized<'_>) -> Result<Value> {
    let sftp = bridge::sftp(connection).await?;
    let home = std::env::home_dir().ok_or("unsafe_folder")?;
    let upload = matches!(grant.operation, Operation::Upload { .. });
    let folder =
        zterminal_ipc::tasks::exchange_directory(&home, upload).map_err(|_| "unsafe_folder")?;
    let report = |progress: files::Progress| {
        if progress.phase == "publishing"
            || progress.bytes == 0
            || progress.bytes.is_multiple_of(8 * 1024 * 1024)
        {
            grant.check().map_err(|_| "transfer_cancel")?;
            if zterminal_ipc::tasks::exchange_directory(&home, upload)
                .ok()
                .as_ref()
                != Some(&folder)
            {
                return Err("transfer_cancel");
            }
        }
        Ok(())
    };
    let total = match grant.operation {
        Operation::Upload {
            file, directory, ..
        } => {
            let src = source(&folder, file)?;
            let mut job = files::jobs::Job::new(&grant.host, true, directory, src, None)?;
            job.send_once(&sftp, &report).await?;
            job.info.total
        }
        Operation::Download { path, .. } => {
            let size = sftp
                .symlink_metadata(path.as_str())
                .await
                .map_err(|_| "file_unavailable")?
                .size
                .ok_or("size_mismatch")?;
            files::download(&sftp, path, size, &folder, &report).await?;
            size
        }
        _ => return Err(INVALID),
    };
    Ok(json!({"verified":true,"bytes":total,"direction":if upload{"upload"}else{"download"}}))
}

pub(super) async fn execute(grant: &Authorized<'_>) -> Result<Value> {
    let program = command(grant.operation)?;
    validate_transfer(grant.operation)?;
    let target = Target {
        host_id: grant.host.id.clone(),
        revision: grant.host.revision.clone(),
    };
    // login reopens the catalog before sending login information and again
    // after authentication. Never trust a new fingerprint from this worker.
    let conn = login(
        || grant.check(),
        &target,
        |_| {},
        |_, _| async { Err("not_trusted") },
    )
    .await?;
    grant.check()?;
    if let Some(cmd) = program {
        tokio::time::timeout(Duration::from_secs(90), shell(&conn, cmd, grant))
            .await
            .unwrap_or(Err(UNKNOWN))
    } else if matches!(grant.operation, Operation::Connect { .. }) {
        Ok(json!({"connected":true,"fingerprint_verified":true,"session_closed":true}))
    } else {
        transfer(&conn, grant).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn separate_streams_are_filtered_before_release() {
        let mut s = Output::default();
        for packet in [
            b"ok\npass".as_slice(),
            b"word=never\n-----BEGIN OPENSSH PRIVATE KEY-----\n",
            b"sensitive\n-----END OPENSSH PRIVATE KEY-----\ndone",
        ] {
            s.push(packet);
        }
        let (text, truncated) = s.finish();
        assert!(!truncated && !text.contains("sensitive") && !text.contains("never"));
        assert!(text.starts_with("ok\n") && text.ends_with("done"));
        let mut s = Output::default();
        s.push(&[b'a'; MAX_STREAM + 100]);
        assert_eq!(s.finish(), (String::new(), true));
    }
    #[test]
    fn fixed_checks_and_exchange_paths_cannot_inject_operations() {
        for file in [
            "../key",
            "..",
            "/root/file",
            "a/b",
            "a\\b",
            "C:file",
            ".env",
            "file.",
            "name\nsh",
        ] {
            assert!(!valid_file(file));
        }
        assert!(valid_file("部署 v1.sh"));
        let check = |arg: &str| Operation::Check {
            host_id: "id".into(),
            check: arg.into(),
        };
        assert_eq!(command(&check("disk")), Ok(Some("/usr/bin/df -h /")));
        assert!(command(&check("disk; echo no")).is_err());
    }
}
