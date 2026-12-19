use crate::pair::{Config, Pair, owned_dir};
use clap::{Parser, Subcommand};
use russh::{client::AuthResult, keys::PrivateKeyWithHashAlg};
use std::{
    fs::{self, OpenOptions},
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio::{
    net::{UnixListener, UnixStream},
    task::JoinSet,
    time::timeout,
};
use zterminal_ipc::executor;
use zterminal_protocol::executor::SSH_COMMAND;

pub type Result<T> = std::result::Result<T, &'static str>;
pub fn uid() -> u32 {
    rustix::process::geteuid().as_raw()
}
const SESSION: Duration = Duration::from_secs(630);

#[derive(Parser)]
#[command(
    version,
    about = "Restricted SSH transport for a paired Linux executor"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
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
        #[arg(long)]
        socket: PathBuf,
    },
    #[cfg(target_os = "linux")]
    #[command(hide = true)]
    Receive {
        #[arg(long)]
        name: String,
        #[arg(long)]
        service_uid: u32,
    },
}

pub async fn run() -> Result<()> {
    let cli = Cli::parse();
    if uid() == 0 {
        return Err("dedicated_non_root_account_required");
    }
    let home = || {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or("private_storage_required")
    };
    match cli.command {
        Command::Pair(c) => println!("{}", Pair::create(&home()?, c)?.authorized_key()?),
        Command::Public { name } => println!("{}", Pair::open(&home()?, &name)?.authorized_key()?),
        Command::Listen { name, socket } => {
            listen(Arc::new(Pair::open(&home()?, &name)?), socket).await?
        }
        #[cfg(target_os = "linux")]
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

async fn listen(pair: Arc<Pair>, path: PathBuf) -> Result<()> {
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
            incoming=listener.accept(),if jobs.len()<8=>{
                let (socket,_)=incoming.map_err(|_|BIND)?;
                if !socket.peer_cred().is_ok_and(|p|p.uid()==pair.config.assistant_uid){continue;}
                let pair=pair.clone();
                jobs.spawn(async move{let _=timeout(SESSION,handle(socket,pair)).await;});
            }
        }
    }
}

async fn handle(mut socket: UnixStream, pair: Arc<Pair>) {
    let c = &pair.config;
    let Ok(call) = executor::read_call(&mut socket, &c.name).await else {
        return executor::reject(&mut socket, "executor_mismatch").await;
    };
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
    match timeout(Duration::from_secs(14), login).await {
        Err(_) => executor::reject(&mut socket, "executor_timeout").await,
        Ok(Err(code)) => executor::reject(&mut socket, code).await,
        Ok(Ok((_guard, mut remote))) => {
            // Never replay a call if SSH drops during submission.
            let _ = executor::forward(&mut socket, &mut remote, &call).await;
        }
    }
}
