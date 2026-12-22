//! Headless host setup by a human maintainer. Neither approval nor credentials
//! are accepted from flags, environment variables or redirected input.
use clap::{Parser, Subcommand, ValueEnum};
use serde_json::{Value, json};
use std::{io::IsTerminal, path::Path};
use zeroize::Zeroizing;
use zterminal_ipc::owner::{OwnerClient, read_owner_key};
use zterminal_protocol::owner::{MAX_SECRET, Method, OwnerReply, OwnerRequest, Profile, SavedHost};

/// Native, interactive maintenance console. Run as the trusted owner in a
/// separate session. Never run inside an assistant or a recorded terminal.
#[derive(Parser)]
#[command(name = "zterminald --maintain", bin_name = "zterminald --maintain")]
struct Console {
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    action: Maintenance,
}

#[derive(Subcommand)]
enum Maintenance {
    /// Enroll or verify a managed SSH host, rotate its credential or remove it.
    Host {
        #[command(subcommand)]
        command: Host,
    },
    /// Verify and approve or reject one exact plan.
    Review { id: String },
}

#[tokio::main(flavor = "current_thread")]
pub(super) async fn open(args: impl Iterator<Item = String>) -> std::process::ExitCode {
    #[cfg(target_os = "linux")]
    if rustix::process::set_dumpable_behavior(rustix::process::DumpableBehavior::NotDumpable)
        .is_err()
    {
        eprintln!("private_console_required");
        return std::process::ExitCode::FAILURE;
    }
    let console = Console::parse_from(std::iter::once("zterminald --maintain".into()).chain(args));
    let result = async {
        let owner = OwnerClient::configured().map_err(|_| "owner_disabled".to_owned())?;
        match console.action {
            Maintenance::Host { command } => run(&owner, command).await,
            Maintenance::Review { id } => review(&owner, &id).await,
        }
    }
    .await;
    match result {
        Ok(data) => {
            if console.json {
                println!("{data}");
            } else {
                println!("操作已完成\n{data}");
            }
            std::process::ExitCode::SUCCESS
        }
        Err(error) => {
            if console.json {
                eprintln!("{}", json!({"error":error}));
            } else {
                eprintln!("未完成操作 · {error}");
            }
            std::process::ExitCode::FAILURE
        }
    }
}

#[derive(Clone, Copy, ValueEnum)]
pub enum Login {
    Password,
    Ed25519,
}
impl From<Login> for Method {
    fn from(value: Login) -> Self {
        match value {
            Login::Password => Self::Password,
            Login::Ed25519 => Self::Ed25519,
        }
    }
}

#[derive(Subcommand)]
pub enum Host {
    /// Verify a new host, then enter the password or a private key path via TTY.
    Add {
        #[arg(long)]
        alias: String,
        #[arg(long)]
        address: String,
        #[arg(long, default_value_t = 22)]
        port: u16,
        #[arg(long)]
        login: String,
        #[arg(long, default_value = "default")]
        environment: String,
        #[arg(long, value_enum, default_value = "password")]
        method: Login,
    },
    /// Replace a credential and revoke current grants on success.
    Rotate {
        id: String,
        #[arg(long)]
        if_revision: String,
        #[arg(long, value_enum)]
        method: Option<Login>,
    },
    /// Verify the pinned identity and authenticate with the saved credential.
    Test { id: String },
    /// Remove the host and its grants after terminal confirmation.
    Remove {
        id: String,
        #[arg(long)]
        if_revision: String,
    },
}

async fn call(
    owner: &OwnerClient,
    request: OwnerRequest,
    secret: &[u8],
) -> Result<OwnerReply, String> {
    match owner
        .call(request, secret)
        .await
        .map_err(|_| "owner_unavailable")?
    {
        OwnerReply::Error { code } => Err(code),
        reply => Ok(reply),
    }
}

fn read(prompt: &str) -> Result<Zeroizing<String>, String> {
    // Open /dev/tty or CONIN$ and restore the console on drop.
    rpassword::prompt_password(prompt)
        .map(Zeroizing::new)
        .map_err(|_| "cancelled".into())
}

fn confirm(prompt: &str) -> Result<(), String> {
    if read(prompt)?.as_str() == "yes" {
        Ok(())
    } else {
        Err("cancelled".into())
    }
}

fn credential(method: Method) -> Result<Zeroizing<Vec<u8>>, String> {
    match method {
        Method::Password => {
            let password = read("SSH 登录密码（不回显） > ")?;
            if password.is_empty()
                || password.len() > MAX_SECRET
                || password.contains(['\0', '\r', '\n'])
            {
                return Err("invalid_credential".into());
            }
            Ok(Zeroizing::new(password.as_bytes().to_vec()))
        }
        Method::Ed25519 => {
            let name = read("仅本人可读的 OpenSSH Ed25519 私钥绝对路径（不回显） > ")?;
            read_owner_key(Path::new(name.as_str())).map_err(|_| "invalid_credential".into())
        }
    }
}

async fn current(owner: &OwnerClient, id: &str, revision: &str) -> Result<SavedHost, String> {
    let OwnerReply::Hosts { hosts } = call(owner, OwnerRequest::List, &[]).await? else {
        return Err("incompatible_protocol".into());
    };
    let host = hosts.into_iter().find(|h| h.id == id).ok_or("not_found")?;
    if host.revision != revision {
        return Err("authorization_changed".into());
    }
    Ok(host)
}

fn show(host: &SavedHost) {
    let p = &host.profile;
    eprintln!(
        "受管主机  {:?} · {:?}\n{:?}@{:?}  端口 {}\nSSH 服务器指纹  {}",
        p.alias, p.environment, p.login, p.address, p.port, host.fingerprint
    );
}

async fn run(owner: &OwnerClient, command: Host) -> Result<Value, String> {
    if !matches!(command, Host::Test { .. })
        && !(std::io::stdin().is_terminal() && std::io::stderr().is_terminal())
    {
        return Err("interactive_owner_terminal_required".into());
    }
    // Check the authenticated owner channel before prompting or reading a key.
    let (id, profile, if_revision) = match command {
        Host::Test { id } => {
            if !matches!(
                call(owner, OwnerRequest::Test { id: id.clone() }, &[]).await?,
                OwnerReply::Verified
            ) {
                return Err("incompatible_protocol".into());
            }
            return Ok(json!({"id":id,"verified":true}));
        }
        Host::Add {
            alias,
            address,
            port,
            login,
            environment,
            method,
        } => (
            None,
            Profile {
                alias,
                address,
                port,
                login,
                environment,
                method: method.into(),
            },
            None,
        ),
        Host::Rotate {
            id,
            if_revision,
            method,
        } => {
            let mut profile = current(owner, &id, &if_revision).await?.profile;
            if let Some(method) = method {
                profile.method = method.into();
            }
            (Some(id), profile, Some(if_revision))
        }
        Host::Remove { id, if_revision } => {
            let host = current(owner, &id, &if_revision).await?;
            show(&host);
            confirm("将删除此主机和凭据，撤销所有授权并关闭关联会话。输入 yes 确认删除 > ")?;
            if !matches!(
                call(
                    owner,
                    OwnerRequest::Delete {
                        id: id.clone(),
                        if_revision: Some(if_revision)
                    },
                    &[]
                )
                .await?,
                OwnerReply::Deleted
            ) {
                return Err("incompatible_protocol".into());
            }
            return Ok(json!({"id":id,"removed":true}));
        }
    };
    let OwnerReply::Challenge {
        host,
        token,
        affected,
    } = call(
        owner,
        OwnerRequest::Inspect {
            id,
            profile,
            if_revision,
        },
        &[],
    )
    .await?
    else {
        return Err("incompatible_protocol".into());
    };
    show(&host);
    if !affected.is_empty() {
        eprintln!(
            "更新成功后会撤销 {} 项授权并断开关联会话。请按需重新授权。",
            affected.len()
        );
        for scope in affected {
            eprintln!("  · {scope:?}");
        }
    }
    confirm("请和服务器控制台提供的指纹核对。输入 yes 信任并验证登录 > ")?;
    let secret = credential(host.profile.method)?;
    let request = OwnerRequest::Confirm {
        token,
        fingerprint: host.fingerprint,
        length: secret.len(),
    };
    let OwnerReply::Saved { id } = call(owner, request, &secret).await? else {
        return Err("incompatible_protocol".into());
    };
    if host.id != id {
        return Err("incompatible_protocol".into());
    }
    Ok(json!({"id":id,"revision":host.revision,"verified":true}))
}

async fn review(owner: &OwnerClient, id: &str) -> Result<Value, String> {
    if !std::io::stdin().is_terminal() || !std::io::stderr().is_terminal() {
        return Err("interactive_owner_terminal_required".into());
    }
    let OwnerReply::Reviews { reviews } = call(owner, OwnerRequest::Reviews {}, &[]).await? else {
        return Err("incompatible_protocol".into());
    };
    let row = reviews
        .iter()
        .find(|r| r.id == id)
        .ok_or("review_unavailable")?;
    let OwnerReply::Hosts { hosts } = call(owner, OwnerRequest::List, &[]).await? else {
        return Err("incompatible_protocol".into());
    };
    let host = hosts
        .iter()
        .find(|h| h.id == row.book.host_id)
        .ok_or("not_found")?;
    let OwnerReply::Grants { grants } = call(owner, OwnerRequest::Grants {}, &[]).await? else {
        return Err("incompatible_protocol".into());
    };
    let details = owner.review_details(host, &grants, row)?;
    eprintln!("{details}");
    let answer = read("本次计划仅可运行一次。输入 yes 批准，no 拒绝，其他输入退出 > ")?;
    let approve = match answer.as_str() {
        "yes" => true,
        "no" => false,
        _ => return Err("cancelled".into()),
    };
    let request = OwnerRequest::Decide {
        id: row.id.clone(),
        plan_id: row.plan_id.clone(),
        approve,
    };
    if !matches!(call(owner, request, &[]).await?, OwnerReply::Decided) {
        return Err("incompatible_protocol".into());
    }
    Ok(json!({"id":id,"approved":approve}))
}
