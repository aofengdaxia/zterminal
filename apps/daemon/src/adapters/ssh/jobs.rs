//! No interactive channel, shell input, SSH agent forwarding or arbitrary
//! caller-supplied path. Rules are fixed by a previously authenticated owner.
use super::{Connection, Failure, authenticate};
use crate::adapters::vault::{Bytes, Vault};
use ring::digest::{SHA256, digest};
use russh::ChannelMsg;
use russh_sftp::{client::SftpSession, protocol::OpenFlags};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zterminal_core::{
    TrustedHost,
    tasks::TaskFailure::{self, Failed, Unknown},
};
use zterminal_protocol::tasks::{Grant, Output, Rule};

const LIMIT: usize = 2048;
type Outcome = Result<Output, TaskFailure>;

pub fn sha256(bytes: &[u8]) -> String {
    digest(&SHA256, bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn append(output: &mut Vec<u8>, data: &[u8]) -> bool {
    let count = data.len().min(LIMIT - output.len());
    output.extend_from_slice(&data[..count]);
    count < data.len()
}

// Only approve scripts with public diagnostic output. This secondary filter
// does not turn arbitrary remote logs into safe input for a model.
fn diagnostic(bytes: &[u8]) -> String {
    let text: String = String::from_utf8_lossy(bytes)
        .chars()
        .filter(|c| matches!(c, '\n' | '\t') || !c.is_control())
        .collect();
    let lower = text.to_ascii_lowercase();
    if [
        "private key",
        "password",
        "passwd",
        "token",
        "authorization:",
        "api_key",
        "api-key",
        "secret",
        "bearer ",
        "://",
    ]
    .iter()
    .any(|s| lower.contains(s))
    {
        return "[redacted]".into();
    }
    text.chars().take(LIMIT).collect()
}

async fn check(connection: &Connection, program: &str) -> Outcome {
    let mut channel = connection
        .session
        .channel_open_session()
        .await
        .map_err(|_| Failed("channel_rejected"))?;
    channel
        .exec(true, program)
        .await
        .map_err(|_| Unknown("connection_lost"))?;
    channel
        .eof()
        .await
        .map_err(|_| Unknown("connection_lost"))?;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut truncated = false;
    let mut exit = None;
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Data { data } => truncated |= append(&mut stdout, &data),
            ChannelMsg::ExtendedData { data, ext: 1 } => truncated |= append(&mut stderr, &data),
            ChannelMsg::ExitStatus { exit_status } => exit = Some(exit_status),
            ChannelMsg::Failure => return Err(Failed("check_rejected")),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    Ok(Output::Check {
        exit_code: exit.ok_or(Unknown("missing_exit_status"))?,
        stdout: diagnostic(&stdout),
        stderr: diagnostic(&stderr),
        truncated,
    })
}

async fn upload(
    connection: &Connection,
    task_id: &str,
    destination: &str,
    data: &[u8],
    expected: &str,
) -> Outcome {
    let (parent, _) = destination
        .rsplit_once('/')
        .ok_or(Failed("invalid_destination"))?;
    let stage = format!("{parent}/.zterminal-{task_id}.part");
    let channel = connection
        .session
        .channel_open_session()
        .await
        .map_err(|_| Failed("channel_rejected"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|_| Failed("sftp_unavailable"))?;
    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|_| Failed("sftp_unavailable"))?;
    // Require a dedicated, trusted directory. The server must prevent other
    // writers from swapping any component after REALPATH.
    if sftp
        .canonicalize(parent)
        .await
        .map_err(|_| Failed("invalid_destination"))?
        != parent
    {
        return Err(Failed("invalid_destination"));
    }
    if sftp
        .try_exists(destination)
        .await
        .map_err(|_| Failed("file_unavailable"))?
    {
        return Err(Failed("destination_exists"));
    }
    let mut file = sftp
        .open_with_flags(
            stage.as_str(),
            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
        )
        .await
        .map_err(|_| Failed("file_unavailable"))?;
    let result = async {
        file.write_all(data)
            .await
            .map_err(|_| Failed("write_failed"))?;
        file.close().await.map_err(|_| Failed("write_failed"))?;
        let mut staged = sftp
            .open(stage.as_str())
            .await
            .map_err(|_| Failed("readback_failed"))?;
        let mut bytes = Bytes::new(Vec::with_capacity(data.len() + 1));
        (&mut staged)
            .take(data.len() as u64 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| Failed("readback_failed"))?;
        staged
            .close()
            .await
            .map_err(|_| Failed("readback_failed"))?;
        if bytes.len() != data.len() || sha256(&bytes) != expected {
            return Err(Failed("digest_mismatch"));
        }
        // SFTP v3 standard rename, never the overwrite-capable POSIX extension.
        sftp.rename(stage.as_str(), destination)
            .await
            .map_err(|_| Unknown("publish_unconfirmed"))?;
        Ok(Output::Upload {
            bytes: bytes.len(),
            sha256: expected.to_owned(),
        })
    }
    .await;
    if result.is_err() {
        let _ = sftp.remove_file(stage.as_str()).await;
    }
    let _ = sftp.close().await;
    result
}

pub async fn execute(
    target: TrustedHost,
    vault: Vault,
    grant: &Grant,
    task_id: &str,
    body: Bytes,
) -> Outcome {
    let connection = authenticate(&target, || {
        if crate::adapters::epoch_seconds()? >= grant.expires_at {
            return Err(Failure::AccessDenied);
        }
        vault.open(&target)
    })
    .await
    .map_err(|reason| {
        Failed(match reason {
            Failure::HostKeyChanged => "host_key_changed",
            Failure::VerificationRequired => "verification_required",
            Failure::AuthenticationFailed => "authentication_failed",
            Failure::ConnectionFailed => "connection_failed",
            Failure::AccessDenied => "authorization_expired",
            _ => "login_failed",
        })
    })?;
    drop(vault);
    if !crate::adapters::epoch_seconds().is_ok_and(|now| now < grant.expires_at) {
        return Err(Failed("authorization_expired"));
    }
    match &grant.rule {
        Rule::Check { program } => check(&connection, program).await,
        Rule::Upload {
            destination,
            sha256,
            ..
        } => upload(&connection, task_id, destination, &body, sha256).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_output_keeps_draining_after_truncation() {
        let mut output = Vec::new();
        assert!(!append(&mut output, b"start"));
        assert!(append(&mut output, &[0; LIMIT]));
        assert!(append(&mut output, b"next"));
        assert_eq!(output.len(), LIMIT);
        assert!(output.starts_with(b"start"));
    }
    #[test]
    fn suppress_sensitive_diagnostics_and_controls() {
        assert_eq!(diagnostic(b"API_KEY=example"), "[redacted]");
        assert_eq!(diagnostic(b"ready\x07\n"), "ready\n");
    }
}
