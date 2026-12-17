//! Linux owner only. No credential operations are exposed here.
use clap::{Args, Subcommand};
use serde_json::{Value, json};
use std::path::PathBuf;
use zterminal_ipc::{owner::OwnerClient, tasks::local_file};
use zterminal_protocol::{
    owner::{OwnerReply, OwnerRequest},
    tasks::Rule,
};

#[derive(Args)]
pub struct Options {
    #[arg(long)]
    host: String,
    #[arg(long)]
    uid: u32,
    #[arg(long)]
    scope: String,
    /// Grant lifetime in seconds (1..86400).
    #[arg(long, default_value_t = 3600)]
    ttl: u64,
    /// Maximum duration of a single attempt, in seconds (1..300).
    #[arg(long, default_value_t = 30)]
    timeout: u64,
}

impl Options {
    fn approve(self, rule: Rule) -> OwnerRequest {
        OwnerRequest::Grant {
            uid: self.uid,
            host_id: self.host,
            scope: self.scope,
            ttl_seconds: self.ttl,
            timeout_seconds: self.timeout,
            rule,
        }
    }
}

#[derive(Subcommand)]
pub enum Access {
    /// Show saved IDs, display names and current grants. No login credentials.
    List,
    /// Permit one fixed, argument-free remote executable.
    GrantCheck {
        #[command(flatten)]
        options: Options,
        #[arg(long)]
        program: String,
    },
    /// Approve the SHA-256 and size of a local file for one remote path.
    GrantUpload {
        #[command(flatten)]
        options: Options,
        #[arg(long)]
        file: PathBuf,
        #[arg(long)]
        destination: String,
    },
    /// Revoke a single grant by its ID.
    Revoke { grant_id: String },
}

pub async fn run(command: Access) -> Result<Value, String> {
    let owner = OwnerClient::configured().map_err(|_| "owner_disabled")?;
    let send = async |request| match owner
        .call(request, &[])
        .await
        .map_err(|_| "owner_unavailable")?
    {
        OwnerReply::Error { code } => Err(code),
        reply => Ok(reply),
    };
    let request = match command {
        Access::List => {
            let OwnerReply::Hosts { hosts } = send(OwnerRequest::List).await? else {
                return Err("incompatible_protocol".into());
            };
            let OwnerReply::Grants { grants } = send(OwnerRequest::Grants {}).await? else {
                return Err("incompatible_protocol".into());
            };
            let hosts=hosts.into_iter().map(|h|json!({"id":h.id,"alias":h.profile.alias,"environment":h.profile.environment})).collect::<Vec<_>>();
            return Ok(json!({"hosts":hosts,"grants":grants}));
        }
        Access::GrantCheck { options, program } => options.approve(Rule::Check { program }),
        Access::GrantUpload {
            options,
            file,
            destination,
        } => {
            let bytes = local_file(&file).map_err(|_| "invalid_local_file")?;
            let hash = ring::digest::digest(&ring::digest::SHA256, &bytes);
            let sha256 = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
            options.approve(Rule::Upload {
                destination,
                bytes: bytes.len(),
                sha256,
            })
        }
        Access::Revoke { grant_id } => OwnerRequest::Revoke { grant_id },
    };
    Ok(json!(send(request).await?))
}
