//! No interactive channel, shell input, SSH agent forwarding or arbitrary
//! caller-supplied path. Rules are fixed by a previously authenticated owner.
use super::{Connection, Failure, authenticate};

mod capture;
mod download;
mod logs;
mod upload;
use crate::adapters::{spool::Spool, vault::Vault};
use capture::Capture;
use russh::{ChannelMsg, Sig};
use tokio::{
    sync::watch,
    time::{Duration, Instant},
};
use zterminal_core::output::Transcript;
use zterminal_core::{
    TrustedHost,
    tasks::TaskFailure::{self, Cancelled, Failed, Interrupted, Unknown},
};
use zterminal_protocol::tasks::Stream;
use zterminal_protocol::tasks::{Grant, Output, Progress, Rule};
const LIMIT: usize = 2048;
type Outcome = Result<Output, TaskFailure>;

pub struct Control {
    pub lines: watch::Sender<Transcript>,
    pub body: Option<Spool>,
    pub resume: bool,
    pub stop: watch::Receiver<bool>,
    pub progress: watch::Sender<Option<Progress>>,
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
    text
}

async fn check(
    connection: &Connection,
    program: &str,
    mut stop: watch::Receiver<bool>,
    lines: watch::Sender<Transcript>,
) -> Outcome {
    let mut channel = connection
        .session
        .channel_open_session()
        .await
        .map_err(|_| Failed("channel_rejected"))?;
    if *stop.borrow_and_update() {
        return Err(Cancelled);
    }
    channel
        .exec(true, program)
        .await
        .map_err(|_| Unknown("connection_lost"))?;
    channel
        .eof()
        .await
        .map_err(|_| Unknown("connection_lost"))?;
    let mut stdout = Capture::new(Stream::Stdout, lines.clone());
    let mut stderr = Capture::new(Stream::Stderr, lines);
    let mut exit = None;

    let mut deadline = None;
    loop {
        let message = tokio::select! {
            _ = stop.changed(), if deadline.is_none() && exit.is_none() => {
                channel.signal(Sig::TERM).await.map_err(|_| Unknown("cancel_unconfirmed"))?;
                deadline = Some(Instant::now() + Duration::from_secs(3));
                continue;
            }
            _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)),
                if deadline.is_some() && exit.is_none() => return Err(Unknown("cancel_unconfirmed")),
            next = channel.wait() => match next {
                Some(message) => message,
                None => break,
            },
        };
        match message {
            ChannelMsg::Data { data } => stdout.receive(&data),
            ChannelMsg::ExtendedData { data, ext: 1 } => stderr.receive(&data),
            ChannelMsg::ExitStatus { exit_status } => exit = Some(exit_status),
            ChannelMsg::ExitSignal {
                signal_name: Sig::TERM,
                ..
            } if deadline.is_some() => return Err(Cancelled),
            ChannelMsg::Failure if deadline.is_some() => return Err(Unknown("cancel_unconfirmed")),
            ChannelMsg::Failure => return Err(Failed("check_rejected")),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    if exit.is_none() && deadline.is_some() {
        return Err(Unknown("cancel_unconfirmed"));
    }
    let (stdout, out_cut) = stdout.finish();
    let (stderr, err_cut) = stderr.finish();
    Ok(Output::Check {
        exit_code: exit.ok_or(Unknown("missing_exit_status"))?,
        stdout,
        stderr,
        truncated: out_cut || err_cut,
    })
}

pub async fn execute(
    target: TrustedHost,
    vault: Vault,
    grant: &Grant,
    task_id: &str,
    control: &mut Control,
    publish: impl AsyncFnOnce(Progress) -> bool,
) -> Outcome {
    let login = authenticate(&target, || {
        if crate::adapters::epoch_seconds()? >= grant.expires_at {
            return Err(Failure::AccessDenied);
        }
        vault.open(&target)
    });
    let connection = tokio::time::timeout(Duration::from_secs(10), login)
        .await
        .unwrap_or(Err(Failure::Timeout))
        .map_err(|reason| {
            let code = match reason {
                Failure::HostKeyChanged => "host_key_changed",
                Failure::VerificationRequired => "verification_required",
                Failure::AuthenticationFailed => "authentication_failed",
                Failure::ConnectionFailed => "connection_failed",
                Failure::Timeout => "login_timeout",
                Failure::AccessDenied => "authorization_expired",
                _ => "login_failed",
            };
            let transient = matches!(
                reason,
                Failure::ConnectionFailed | Failure::Timeout | Failure::HandshakeFailed
            );
            if matches!(grant.rule, Rule::Download { .. }) && transient
                || matches!(grant.rule, Rule::Upload { .. })
                    && (control.resume || control.body.is_none() || transient)
            {
                Interrupted(code)
            } else {
                Failed(code)
            }
        })?;
    drop(vault);
    if !crate::adapters::epoch_seconds().is_ok_and(|now| now < grant.expires_at) {
        return Err(Failed("authorization_expired"));
    }
    match &grant.rule {
        Rule::ReadLogs { source, max_lines } => {
            let mut stop = control.stop.clone();
            if *stop.borrow_and_update() {
                return Err(Cancelled);
            }
            tokio::select! {
                _ = stop.changed() => Err(Cancelled),
                result = logs::run(&connection,source,*max_lines) => result,
            }
        }
        Rule::Check { .. } => {
            let program = zterminal_core::tasks::approved_command(&grant.rule)
                .ok_or(Failed("invalid_grant"))?;
            check(
                &connection,
                &program,
                control.stop.clone(),
                control.lines.clone(),
            )
            .await
        }
        Rule::Download {
            source,
            bytes,
            sha256,
        } => download::run(&connection, source, *bytes, sha256, control).await,
        Rule::Upload {
            destination,
            sha256,
            ..
        } => upload::run(&connection, task_id, destination, sha256, control, publish).await,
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
#[cfg(test)]
mod signal_test {
    use super::*;
    use russh::{
        Channel, ChannelId,
        keys::{Algorithm, HashAlg, PrivateKey},
        server::{self, Auth, ChannelOpenHandle, Msg, Session},
    };
    use std::sync::Arc;
    use tokio::{net::TcpListener, time::timeout};
    use zterminal_ssh::{connect, parse_pin};

    // No executable or OS account: a one-connection SSH peer explicitly reports
    // what happened after receiving TERM. OpenSSH ForceCommand may refuse it.
    struct Peer(watch::Sender<bool>);
    impl server::Handler for Peer {
        type Error = russh::Error;
        async fn auth_none(&mut self, _: &str) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }
        async fn channel_open_session(
            &mut self,
            _: Channel<Msg>,
            reply: ChannelOpenHandle,
            _: &mut Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }
        async fn exec_request(
            &mut self,
            id: ChannelId,
            data: &[u8],
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            assert_eq!(data, b"/example/check");
            session.channel_success(id)?;
            self.0.send_replace(true);
            Ok(())
        }
        async fn signal(
            &mut self,
            id: ChannelId,
            sig: Sig,
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            assert!(matches!(sig, Sig::TERM));
            session.exit_signal_request(id, sig, false, "", "")?;
            session.close(id)
        }
    }

    #[tokio::test]
    async fn ssh_exit_signal_confirms_requested_cancellation() {
        timeout(Duration::from_secs(6), async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
            let pin = key.public_key().fingerprint(HashAlg::Sha256).to_string();
            let config = server::Config {
                keys: vec![key],
                ..Default::default()
            };
            let (cancel, stop) = watch::channel(false);
            let serve = async {
                let (stream, _) = listener.accept().await.unwrap();
                let peer = server::run_stream(Arc::new(config), stream, Peer(cancel))
                    .await
                    .unwrap();
                let _ = peer.await;
            };
            let call = async {
                let mut connection = connect("127.0.0.1", port, parse_pin(&pin).unwrap())
                    .await
                    .unwrap();
                assert!(
                    connection
                        .session
                        .authenticate_none("fixture")
                        .await
                        .unwrap()
                        .success()
                );
                assert!(matches!(
                    check(
                        &connection,
                        "/example/check",
                        stop,
                        watch::channel(Transcript::default()).0
                    )
                    .await,
                    Err(Cancelled)
                ));
            };
            tokio::join!(serve, call);
        })
        .await
        .unwrap();
    }
}
