#[cfg(feature = "cli")]
use crate::pair::Config;
use crate::pair::Pair;
#[cfg(unix)]
use crate::pair::owned_dir;
#[cfg(feature = "cli")]
use clap::{Parser, Subcommand};
use russh::{client::AuthResult, keys::PrivateKeyWithHashAlg};
#[cfg(unix)]
use std::{
    fs::{self, OpenOptions},
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::PathBuf,
};
use std::{sync::Arc, time::Duration};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream as Stream};
use tokio::{task::JoinSet, time::timeout};
use zterminal_ipc::executor;
#[cfg(windows)]
use zterminal_ipc::pipe::{self, Stream};
use zterminal_protocol::executor::SSH_COMMAND;

pub type Result<T> = std::result::Result<T, &'static str>;
#[cfg(unix)]
pub fn uid() -> u32 {
    rustix::process::geteuid().as_raw()
}
const SESSION: Duration = Duration::from_secs(630);

#[cfg(feature = "cli")]
#[derive(Parser)]
#[command(
    version,
    about = "Restricted SSH transport for a paired Linux or Windows executor"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[cfg(feature = "cli")]
#[derive(Subcommand)]
enum Command {
    /// Show this local OS account identifier for pairing; never a credential.
    Identity,
    /// Create a fresh private pair and print only the restricted authorized_keys entry.
    Pair(Config),
    /// Reprint the public enrollment line without changing the pair.
    Public {
        #[arg(long)]
        name: String,
    },
    /// Run in a dedicated local account, separate from the assistant.
    Listen {
        #[arg(long)]
        name: String,
        /// Override the socket for independent CLI-only deployments.
        #[cfg(unix)]
        #[arg(long)]
        socket: Option<PathBuf>,
    },
    /// Test the approved SSH identity and list current target permissions.
    Check {
        #[arg(long)]
        name: String,
    },
    /// Pause the local desktop-managed listener without revoking server grants.
    Pause {
        #[arg(long)]
        name: String,
    },
    #[cfg(any(target_os = "linux", windows))]
    #[command(hide = true)]
    Receive {
        #[arg(long)]
        name: String,
        #[cfg(unix)]
        #[arg(long)]
        service_uid: u32,
        #[cfg(windows)]
        #[arg(long = "service-sid")]
        service_uid: String,
    },
}

#[cfg(feature = "cli")]
pub async fn run() -> Result<()> {
    let cli = Cli::parse();
    let id = crate::principal()?;
    let home = || std::env::home_dir().ok_or("private_storage_required");
    match cli.command {
        Command::Identity => println!("{id}"),
        Command::Pair(c) => {
            #[cfg(windows)]
            let c = Config {
                assistant_uid: zterminal_platform::security::account_sid(&c.assistant_uid)
                    .map_err(|_| "invalid_local_account")?,
                ..c
            };
            println!("{}", Pair::create(&home()?, c)?.authorized_key()?);
        }
        Command::Public { name } => println!("{}", Pair::open(&home()?, &name)?.authorized_key()?),
        #[cfg(unix)]
        Command::Listen {
            name,
            socket: Some(socket),
        } => listen(Arc::new(Pair::open(&home()?, &name)?), socket, false).await?,
        Command::Listen { name, .. } => crate::managed::serve(Pair::open(&home()?, &name)?).await?,
        Command::Check { name } => {
            let pair = Pair::open(&home()?, &name)?;
            let hosts = pair.permissions().await?;
            println!(
                "{}",
                serde_json::json!({"executor":name,"hosts":hosts,"running":crate::managed::running(&pair).await?})
            );
        }
        Command::Pause { name } => crate::managed::stop(&Pair::open(&home()?, &name)?).await?,
        #[cfg(any(target_os = "linux", windows))]
        Command::Receive { name, service_uid } => {
            if std::env::var("SSH_ORIGINAL_COMMAND").as_deref() != Ok(SSH_COMMAND)
                || std::env::var_os("SSH_TTY").is_some()
            {
                return Err("access_denied");
            }
            let mut stream = tokio::io::join(tokio::io::stdin(), tokio::io::stdout());
            timeout(
                SESSION,
                executor::receive_job(&mut stream, &name, service_uid),
            )
            .await
            .map_err(|_| "executor_timeout")?
            .map_err(|_| "request_rejected")?;
        }
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) async fn listen(pair: Arc<Pair>, path: PathBuf, managed: bool) -> Result<()> {
    const BIND: &str = "bridge_socket_unavailable";
    let dir = path.parent().ok_or(BIND)?;
    owned_dir(dir, 0o022)?;
    let mut lock = path.as_os_str().to_owned();
    lock.push(".lock");
    let lock = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(lock)
        .map_err(|_| BIND)?;
    lock.try_lock().map_err(|_| BIND)?;
    if let Ok(old) = path.symlink_metadata() {
        if old.uid() != uid() || !old.file_type().is_socket() {
            return Err(BIND);
        }
        fs::remove_file(&path).map_err(|_| BIND)?;
    }
    let listener = UnixListener::bind(&path).map_err(|_| BIND)?;
    // The assistant can be in a different primary group. Check kernel peer
    // credentials *before* reading a byte or opening any network connection.
    fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).map_err(|_| BIND)?;
    let mut jobs = JoinSet::new();
    loop {
        tokio::select! {
            Some(_)=jobs.join_next(),if !jobs.is_empty()=>{},
            incoming=listener.accept(),if managed || jobs.len()<8=>{
                let (socket,_)=incoming.map_err(|_|BIND)?;
                let Ok(peer)=socket.peer_cred() else { continue };
                if managed && peer.uid()==uid() {
                    if crate::managed::control(socket,&pair).await { return Ok(()); }
                    continue;
                }
                // Always admit the owner control channel, even when all
                // assistant slots are in use. Bound concurrent SSH work.
                if peer.uid()!=pair.config.assistant_uid || jobs.len()>=8 {continue;}
                let pair=pair.clone();
                jobs.spawn(async move{let _=timeout(SESSION,handle(socket,pair)).await;});
            }
        }
    }
}

#[cfg(windows)]
pub(crate) async fn listen(pair: Arc<Pair>) -> Result<()> {
    const BIND: &str = "bridge_socket_unavailable";
    let broker = crate::principal()?;
    let control = pipe::listen(&pair.config.name, None).map_err(|_| BIND)?;
    let tasks =
        pipe::listen(&pair.config.name, Some(&pair.config.assistant_uid)).map_err(|_| BIND)?;
    let verify = Duration::from_secs(2);
    let mut jobs = JoinSet::new();
    loop {
        tokio::select! {
            Some(_)=jobs.join_next(),if !jobs.is_empty()=>{},
            incoming=control.accept()=>{
                let mut socket=incoming.map_err(|_|BIND)?;
                if matches!(timeout(verify,pipe::authenticate(&mut socket,&broker)).await,Ok(Ok(())))
                    && crate::managed::control(socket,&pair).await {return Ok(());}
            }
            incoming=tasks.accept()=>{
                let mut socket=incoming.map_err(|_|BIND)?;
                if jobs.len()>=8 {continue;}
                let pair=pair.clone();
                jobs.spawn(async move{
                    if matches!(timeout(verify,pipe::authenticate(&mut socket,&pair.config.assistant_uid)).await,Ok(Ok(()))) {
                        let _=timeout(SESSION,handle(socket,pair)).await;
                    }
                });
            }
        }
    }
}

async fn handle(mut socket: Stream, pair: Arc<Pair>) {
    let c = &pair.config;
    let Ok(call) = executor::read_call(&mut socket, &c.name).await else {
        return executor::reject(&mut socket, "executor_mismatch").await;
    };
    match connect(&pair).await {
        Err(code) => executor::reject(&mut socket, code).await,
        Ok((_guard, mut remote)) => {
            // Never replay a call if SSH drops during submission.
            let _ = executor::forward(&mut socket, &mut remote, &call).await;
        }
    }
}

async fn connect(
    pair: &Pair,
) -> Result<(
    zterminal_ssh::Connection,
    impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + use<>,
)> {
    let c = &pair.config;
    let login = async {
        let pin = zterminal_ssh::parse_pin(&c.pin).ok_or("invalid_pair")?;
        let mut connection = zterminal_ssh::connect(&c.address, c.port, pin)
            .await
            .map_err(|e| match e {
                zterminal_ssh::Error::HostKeyChanged => "executor_identity_changed",
                _ => "executor_unreachable",
            })?;
        let result = connection
            .session
            .authenticate_publickey(
                c.login.as_str(),
                PrivateKeyWithHashAlg::new(pair.key.clone(), None),
            )
            .await
            .map_err(|_| "executor_login_failed")?;
        if !matches!(result, AuthResult::Success) {
            return Err("executor_login_failed");
        }
        let channel = connection
            .session
            .channel_open_session()
            .await
            .map_err(|_| "executor_rejected")?;
        channel
            .exec(true, SSH_COMMAND)
            .await
            .map_err(|_| "executor_rejected")?;
        Ok((connection, channel.into_stream()))
    };
    timeout(Duration::from_secs(14), login)
        .await
        .map_err(|_| "executor_timeout")?
}

impl Pair {
    /// Read the current grants through exactly the same restricted SSH command
    /// as the assistant. This interface accepts no arbitrary task or target.
    pub async fn permissions(&self) -> Result<Vec<zterminal_protocol::VisibleHost>> {
        let (_guard, mut channel) = connect(self).await?;
        executor::visible_hosts(&mut channel, &self.config.name).await
    }
}
