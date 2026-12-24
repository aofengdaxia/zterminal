//! SSH transport shared by the isolated Linux service and macOS interactive login.
//! Inspection never returns a usable connection. All credential-bearing
//! connections must present the exact SHA-256 host key approved by the user.
use russh::{
    Channel, ChannelMsg,
    client::{self, AuthResult, Msg},
    keys::{HashAlg, PublicKeyOrCertificate, ssh_key::Fingerprint},
};
use std::{
    io,
    net::{Shutdown, TcpStream},
    sync::{Arc, OnceLock},
};
use zterminal_protocol::terminal::{CHUNK, Event, Input, Size};

#[derive(Debug, Clone, Copy)]
pub enum Error {
    HostKeyUnknown,
    HostKeyChanged,
    AddressUnresolved,
    ConnectionRefused,
    NetworkUnreachable,
    TimedOut,
    ConnectionFailed,
    AlgorithmMismatch,
    HandshakeFailed,
    HandshakeClosed,
    HandshakeReset,
    InvalidBanner,
    KeyExchangeFailed,
    InvalidSignature,
    InvalidHostKey,
    ProtocolError,
}

pub fn parse_pin(text: &str) -> Option<[u8; 32]> {
    match text.parse::<Fingerprint>().ok()? {
        Fingerprint::Sha256(bytes) => Some(bytes),
        _ => None,
    }
}

pub struct Pinned {
    expected: Option<[u8; 32]>,
    observed: Arc<OnceLock<Fingerprint>>,
}

impl client::Handler for Pinned {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        value: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = value else {
            return Ok(false);
        };
        let fingerprint = key.fingerprint(HashAlg::Sha256);
        if self
            .expected
            .is_some_and(|pin| fingerprint != Fingerprint::Sha256(pin))
        {
            return Ok(false);
        }
        Ok(self.observed.set(fingerprint).is_ok())
    }
}

// russh drives the connection in a background task. Cancellation of the outer
// future on lock, expiry, timeout or revocation must close the actual TCP stream.
struct CloseOnDrop(TcpStream);
impl Drop for CloseOnDrop {
    fn drop(&mut self) {
        let _ = self.0.shutdown(Shutdown::Both);
    }
}

pub struct Connection {
    pub session: client::Handle<Pinned>,
    fingerprint: String,
    _guard: CloseOnDrop,
}

/// Both desktop SSH implementations use the same address resolution and errors.
pub async fn open_socket(address: &str, port: u16) -> Result<TcpStream, Error> {
    let addresses = tokio::net::lookup_host((address, port))
        .await
        .map_err(|_| Error::AddressUnresolved)?
        .collect::<Vec<_>>();
    if addresses.is_empty() {
        return Err(Error::AddressUnresolved);
    }
    tokio::net::TcpStream::connect(addresses.as_slice())
        .await
        .and_then(|s| s.into_std())
        .map_err(|e| match e.kind() {
            io::ErrorKind::ConnectionRefused => Error::ConnectionRefused,
            io::ErrorKind::TimedOut => Error::TimedOut,
            io::ErrorKind::NetworkUnreachable | io::ErrorKind::HostUnreachable => {
                Error::NetworkUnreachable
            }
            _ => Error::ConnectionFailed,
        })
}

// Drop transport details here. Error strings can contain peer-controlled data.
fn handshake_error(error: russh::Error) -> Error {
    use russh::Error as Ssh;
    match error {
        Ssh::UnknownKey => Error::HostKeyChanged,
        Ssh::NoCommonAlgo { .. } | Ssh::UnknownAlgo => Error::AlgorithmMismatch,
        Ssh::ConnectionTimeout | Ssh::InactivityTimeout | Ssh::Elapsed(_) => Error::TimedOut,
        Ssh::Version => Error::InvalidBanner,
        Ssh::KexInit | Ssh::Kex => Error::KeyExchangeFailed,
        Ssh::WrongServerSig | Ssh::Signature(_) | Ssh::PacketAuth => Error::InvalidSignature,
        Ssh::CouldNotReadKey | Ssh::Keys(_) | Ssh::SshKey(_) => Error::InvalidHostKey,
        Ssh::PacketSize(_)
        | Ssh::SshEncoding(_)
        | Ssh::StrictKeyExchangeViolation { .. }
        | Ssh::Inconsistent
        | Ssh::IndexOutOfBounds
        | Ssh::Utf8(_) => Error::ProtocolError,
        Ssh::Disconnect | Ssh::HUP => Error::HandshakeClosed,
        Ssh::IO(e) => match e.kind() {
            io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted => {
                Error::HandshakeReset
            }
            io::ErrorKind::BrokenPipe
            | io::ErrorKind::UnexpectedEof
            | io::ErrorKind::NotConnected => Error::HandshakeClosed,
            io::ErrorKind::TimedOut => Error::TimedOut,
            _ => Error::HandshakeFailed,
        },
        _ => Error::HandshakeFailed,
    }
}

async fn handshake(
    address: &str,
    port: u16,
    expected: Option<[u8; 32]>,
) -> Result<Connection, Error> {
    let socket = open_socket(address, port).await?;
    let _guard = CloseOnDrop(socket.try_clone().map_err(|_| Error::ConnectionFailed)?);
    let stream = tokio::net::TcpStream::from_std(socket).map_err(|_| Error::ConnectionFailed)?;
    let observed = Arc::new(OnceLock::new());
    let handler = Pinned {
        expected,
        observed: observed.clone(),
    };
    // A healthy command can be silent for its entire run. Callers cap login
    // and total operation time independently of packet activity.
    let config = client::Config {
        keepalive_interval: Some(std::time::Duration::from_secs(15)),
        keepalive_max: 3,
        ..Default::default()
    };
    let session = client::connect_stream(Arc::new(config), stream, handler)
        .await
        .map_err(handshake_error)?;
    let fingerprint = observed.get().ok_or(Error::HostKeyUnknown)?.to_string();
    Ok(Connection {
        session,
        fingerprint,
        _guard,
    })
}

/// The untrusted connection is dropped here. It cannot be used for authentication.
pub async fn inspect(address: &str, port: u16) -> Result<String, Error> {
    Ok(handshake(address, port, None).await?.fingerprint)
}

pub async fn connect(address: &str, port: u16, fingerprint: [u8; 32]) -> Result<Connection, Error> {
    handshake(address, port, Some(fingerprint)).await
}

impl Connection {
    pub async fn password(&mut self, login: &str, password: &str) -> Result<(), &'static str> {
        match self
            .session
            .authenticate_password(login, password)
            .await
            .map_err(|_| "connection_failed")?
        {
            AuthResult::Success => Ok(()),
            AuthResult::Failure {
                partial_success: true,
                ..
            } => Err("verification_required"),
            AuthResult::Failure { .. } => Err("authentication_failed"),
        }
    }
}

pub trait Keys {
    fn next(&mut self) -> impl Future<Output = Option<Input>> + Send;
}

pub trait Screen {
    fn write(&mut self, event: Event) -> impl Future<Output = io::Result<()>> + Send;
}

impl Keys for tokio::sync::mpsc::Receiver<Input> {
    async fn next(&mut self) -> Option<Input> {
        self.recv().await
    }
}

impl Screen for &tokio::sync::mpsc::Sender<Event> {
    async fn write(&mut self, event: Event) -> io::Result<()> {
        self.send(event)
            .await
            .map_err(|_| io::ErrorKind::BrokenPipe.into())
    }
}

pub struct Shell {
    connection: Arc<Connection>,
    channel: Channel<Msg>,
}

async fn accepted(channel: &mut Channel<Msg>) -> bool {
    // request_pty/request_shell only enqueue a request. Do not claim success
    // until the peer acknowledges each request separately.
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Success) => return true,
            Some(ChannelMsg::WindowAdjusted { .. }) => continue,
            _ => return false,
        }
    }
}

pub use zterminal_shell::diagnostic_bash;

impl Shell {
    /// The desktop may open an independent, non-PTY channel on this exact
    /// authenticated transport. A saved handle must not keep a closed shell alive.
    pub fn transport(&self) -> std::sync::Weak<Connection> {
        Arc::downgrade(&self.connection)
    }

    pub async fn open(
        connection: Connection,
        size: Size,
        bash: Option<[u8; 16]>,
    ) -> Result<Self, &'static str> {
        Self::start(connection, size, bash.map(zterminal_shell::bash)).await
    }

    /// Only for an interactive desktop session with explicit diagnostics enabled.
    pub async fn with_diagnostics(
        connection: Connection,
        size: Size,
        tag: [u8; 16],
    ) -> Result<Self, &'static str> {
        Self::start(connection, size, Some(diagnostic_bash(tag))).await
    }

    async fn start(
        connection: Connection,
        size: Size,
        launcher: Option<String>,
    ) -> Result<Self, &'static str> {
        let mut channel = connection
            .session
            .channel_open_session()
            .await
            .map_err(|_| "channel_rejected")?;
        channel
            .request_pty(
                true,
                "xterm-256color",
                size.cols.into(),
                size.rows.into(),
                0,
                0,
                &[],
            )
            .await
            .map_err(|_| "pty_rejected")?;
        if !accepted(&mut channel).await {
            return Err("pty_rejected");
        }
        match launcher {
            Some(command) => channel.exec(true, command).await,
            None => channel.request_shell(true).await,
        }
        .map_err(|_| "shell_rejected")?;
        if !accepted(&mut channel).await {
            return Err("shell_rejected");
        }
        Ok(Shell {
            connection: Arc::new(connection),
            channel,
        })
    }

    pub async fn forward(self, mut keys: impl Keys, mut output: impl Screen) -> io::Result<()> {
        let (mut from_server, to_server) = self.channel.split();
        output.write(Event::Ready).await?;
        let keys = async {
            loop {
                let Some(frame) = keys.next().await else {
                    break;
                };
                if !frame.valid() {
                    break;
                }
                let operation = match frame {
                    Input::Data { bytes } => to_server.data_bytes(bytes).await,
                    Input::Resize { size } => {
                        to_server
                            .window_change(size.cols.into(), size.rows.into(), 0, 0)
                            .await
                    }
                };
                if operation.is_err() {
                    break;
                }
            }
        };
        let screen = async {
            let mut code = None;
            while let Some(message) = from_server.wait().await {
                match message {
                    ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, ext: 1 } => {
                        for bytes in data.chunks(CHUNK) {
                            output
                                .write(Event::Data {
                                    bytes: bytes.to_vec(),
                                })
                                .await?;
                        }
                    }
                    ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            output.write(Event::Exit { code }).await
        };
        tokio::select! {
            _=keys=>Ok(()),
            result=screen=>result,
        }
    }
}

pub mod files;
