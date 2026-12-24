//! Explicit macOS terminal retry. No subprocess, agent, private-key files or
//! automatic authentication fallback. The catalog and trust gate are shared.
use super::{Method, Profile, Result, Secret, Transport, code};
use crate::terminal::script::CompatJob;
use russh::keys::ssh_key::Fingerprint;
use ssh2::{BlockDirections, ExtendedData, HashType, MethodType, Session};
use std::{
    io::{self, Read, Write},
    time::Duration,
};
use tokio::{io::Interest, net::TcpStream, sync::mpsc, time::timeout};
use zterminal_protocol::terminal::{CHUNK, Event, Input, Size};

const CLOSED: &str = "session_closed";

// Use an explicit allowlist on both directions. In particular, do not enable
// SHA-1, CBC or DSA just because another implementation is being used.
fn configure(session: &Session) -> Result<()> {
    use MethodType::*;
    const CIPHERS: &str = "aes256-gcm@openssh.com,aes128-gcm@openssh.com,aes256-ctr,aes128-ctr";
    const MACS: &str =
        "hmac-sha2-256-etm@openssh.com,hmac-sha2-512-etm@openssh.com,hmac-sha2-256,hmac-sha2-512";
    for (method, order) in [
        (
            Kex,
            "ecdh-sha2-nistp256,ecdh-sha2-nistp384,ecdh-sha2-nistp521,curve25519-sha256,curve25519-sha256@libssh.org,diffie-hellman-group14-sha256,diffie-hellman-group16-sha512",
        ),
        (
            HostKey,
            "ssh-ed25519,ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521,rsa-sha2-512,rsa-sha2-256",
        ),
        (CryptCs, CIPHERS),
        (CryptSc, CIPHERS),
        (MacCs, MACS),
        (MacSc, MACS),
    ] {
        session
            .method_pref(method, order)
            .map_err(|_| "algorithm_mismatch")?;
    }
    Ok(())
}

pub(super) struct Client {
    session: Session,
    socket: TcpStream,
}

impl Client {
    async fn handshake(p: &Profile) -> Result<Self> {
        let stream = zterminal_ssh::open_socket(&p.address, p.port)
            .await
            .map_err(code)?;
        let mut session = Session::new().map_err(|_| "compat_unavailable")?;
        configure(&session)?;
        session.set_blocking(false);
        session.set_tcp_stream(stream.try_clone().map_err(|_| CLOSED)?);
        let client = Self {
            session,
            socket: TcpStream::from_std(stream).map_err(|_| CLOSED)?,
        };
        let mut shared = client.session.clone();
        client
            .run("compat_handshake_failed", || shared.handshake())
            .await?;
        Ok(client)
    }

    fn pin(&self) -> Result<[u8; 32]> {
        self.session
            .host_key_hash(HashType::Sha256)
            .and_then(|h| h.try_into().ok())
            .ok_or("host_key_unknown")
    }

    // The session uses a nonblocking clone of this socket. Always try once
    // first because libssh2 buffers packets. A handshake may change direction
    // between retries. Only clear readiness for the direction that blocked.
    async fn io<T>(&self, mut call: impl FnMut() -> io::Result<T>) -> io::Result<T> {
        let mut result = call();
        while matches!(&result, Err(e) if e.kind() == io::ErrorKind::WouldBlock) {
            let direction = self.session.block_directions();
            let interest = match direction {
                BlockDirections::Outbound | BlockDirections::Both => Interest::WRITABLE,
                _ => Interest::READABLE,
            };
            result = self
                .socket
                .async_io(interest, || {
                    let next = call();
                    match next {
                        Err(e)
                            if e.kind() == io::ErrorKind::WouldBlock
                                && self.session.block_directions() == direction =>
                        {
                            Err(e)
                        }
                        _ => Ok(next),
                    }
                })
                .await?;
        }
        result
    }

    async fn run<T>(
        &self,
        failure: &'static str,
        mut call: impl FnMut() -> std::result::Result<T, ssh2::Error>,
    ) -> Result<T> {
        self.io(|| call().map_err(io::Error::from))
            .await
            .map_err(|_| failure)
    }

    // This runs exclusively in the PTY owner. Use another SSH channel,
    // never the interactive stream, with the same pinned SSH connection.
    async fn script(&self, job: CompatJob) {
        const START: &str = "script_unavailable";
        const UNKNOWN: &str = "script_unknown";
        let CompatJob {
            command,
            bytes,
            mut output,
            mut result,
        } = job;
        let run = async {
            let mut channel = self.run(START, || self.session.channel_session()).await?;
            channel
                .handle_extended_data(ExtendedData::Merge)
                .map_err(|_| START)?;
            self.run(START, || channel.exec(&command)).await?;
            let mut rest = bytes.as_slice();
            while !rest.is_empty() {
                let n = self.io(|| channel.write(rest)).await.map_err(|_| UNKNOWN)?;
                if n == 0 {
                    return Err(UNKNOWN);
                }
                rest = &rest[n..];
            }
            self.run(UNKNOWN, || channel.send_eof()).await?;
            let mut data = [0; CHUNK];
            loop {
                let n = self
                    .io(|| channel.read(&mut data))
                    .await
                    .map_err(|_| UNKNOWN)?;
                if n == 0 {
                    break;
                }
                output.push(&data[..n]);
            }
            self.run(UNKNOWN, || channel.wait_close()).await?;
            if channel
                .exit_signal()
                .map_err(|_| UNKNOWN)?
                .exit_signal
                .is_some()
            {
                return Err(UNKNOWN);
            }
            let code = channel.exit_status().map_err(|_| UNKNOWN)?;
            Ok(output.snapshot(Some(i64::from(code))))
        };
        // Dropping the IPC receiver cancels this operation (including a
        // queued request) and drops only its temporary channel.
        tokio::select! { biased;
            _ = result.closed() => (),
            outcome = run => { let _ = result.send(outcome); }
        }
    }

    pub(super) async fn shell(self, size: Size, diagnostic: Option<[u8; 16]>) -> Result<Shell> {
        let mut channel = self
            .run("channel_rejected", || self.session.channel_session())
            .await?;
        channel
            .handle_extended_data(ExtendedData::Merge)
            .map_err(|_| "channel_rejected")?;
        self.run("pty_rejected", || {
            channel.request_pty(
                "xterm-256color",
                None,
                Some((size.cols.into(), size.rows.into(), 0, 0)),
            )
        })
        .await?;
        if let Some(tag) = diagnostic {
            let command = zterminal_ssh::diagnostic_bash(tag);
            self.run("shell_rejected", || channel.exec(&command))
                .await?;
        } else {
            self.run("shell_rejected", || channel.shell()).await?;
        }
        Ok(Shell {
            client: self,
            channel,
        })
    }
}

impl Transport for Client {
    async fn inspect(p: &Profile) -> Result<String> {
        let client = Self::handshake(p).await?;
        Ok(Fingerprint::Sha256(client.pin()?).to_string())
    }

    async fn connect(p: &Profile, expected: [u8; 32]) -> Result<Self> {
        let client = Self::handshake(p).await?;
        if client.pin()? != expected {
            return Err("host_key_changed");
        }
        Ok(client)
    }

    async fn authenticate(&mut self, p: &Profile, secret: &Secret) -> Result<()> {
        self.run("authentication_failed", || match p.method {
            Method::Password => self.session.userauth_password(&p.login, &secret.value),
            Method::Key | Method::Certificate => self.session.userauth_pubkey_memory(
                &p.login,
                secret.certificate.as_deref(),
                &secret.value,
                None,
            ),
        })
        .await?;
        if !self.session.authenticated() {
            return Err("authentication_failed");
        }
        Ok(())
    }
}

pub(super) struct Shell {
    client: Client,
    channel: ssh2::Channel,
}

impl Shell {
    async fn input(&mut self, frame: Input) -> Result<()> {
        if !frame.valid() {
            return Err("invalid_frame");
        }
        match frame {
            Input::Resize { size } => {
                self.client
                    .run(CLOSED, || {
                        self.channel.request_pty_size(
                            size.cols.into(),
                            size.rows.into(),
                            None,
                            None,
                        )
                    })
                    .await?
            }
            Input::Data { bytes } => {
                let mut rest = bytes.as_slice();
                while !rest.is_empty() {
                    let n = self
                        .client
                        .io(|| self.channel.write(rest))
                        .await
                        .map_err(|_| CLOSED)?;
                    if n == 0 {
                        return Err(CLOSED);
                    }
                    rest = &rest[n..];
                }
            }
        }
        Ok(())
    }

    pub(super) async fn forward(
        mut self,
        mut keys: mpsc::Receiver<Input>,
        events: &mpsc::Sender<Event>,
        mut scripts: mpsc::Receiver<CompatJob>,
    ) -> Result<()> {
        events.send(Event::Ready).await.map_err(|_| CLOSED)?;
        let mut data = [0; CHUNK];
        loop {
            tokio::select! {
                Some(job) = scripts.recv() => self.client.script(job).await,
                frame = keys.recv() => self.input(frame.ok_or(CLOSED)?).await?,
                chunk = self.client.io(|| self.channel.read(&mut data)) => {
                    let n = chunk.map_err(|_| CLOSED)?;
                    if n == 0 { break; }
                    events.send(Event::Data { bytes: data[..n].to_vec() }).await.map_err(|_| CLOSED)?;
                }
            }
        }
        timeout(
            Duration::from_secs(3),
            self.client.run(CLOSED, || self.channel.wait_close()),
        )
        .await
        .map_err(|_| CLOSED)??;
        let code = self
            .channel
            .exit_status()
            .ok()
            .and_then(|n| n.try_into().ok());
        events.send(Event::Exit { code }).await.map_err(|_| CLOSED)
    }
}
