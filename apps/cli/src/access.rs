//! Linux owner only. No credential operations are exposed here.
use clap::{Args, Subcommand};
use serde_json::{Value, json};
use std::path::PathBuf;
use zterminal_ipc::{owner::OwnerClient, tasks::review_file};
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
    /// Seconds per attempt. Checks and log reads default to 30 (1..300), transfers to 600 (1..3600).
    #[arg(long)]
    timeout: Option<u64>,
}

impl Options {
    fn approve(self, rule: Rule) -> OwnerRequest {
        OwnerRequest::Grant {
            uid: self.uid,
            host_id: self.host,
            if_revision: None,
            scope: self.scope,
            ttl_seconds: self.ttl,
            timeout_seconds: self.timeout.unwrap_or(match rule {
                Rule::Check { .. } | Rule::ReadLogs { .. } => 30,
                Rule::Upload { .. } | Rule::Download { .. } => 600,
            }),
            rule,
        }
    }
}

#[derive(Subcommand)]
pub enum Access {
    /// List current tasks across the owner's active approvals.
    Tasks,
    /// Request cancellation of a running task as the owner.
    Stop { task_id: String },
    /// Query sanitized check output as the owner.
    Output {
        task_id: String,
        #[arg(long, default_value_t = 0)]
        after: u64,
    },
    /// Seal any pending redacted events into the local encrypted archive.
    Archive,
    /// Authorize one exact remote file for download. Check its digest separately.
    GrantDownload {
        #[command(flatten)]
        options: Options,
        #[arg(long)]
        source: String,
        #[arg(long)]
        bytes: usize,
        #[arg(long)]
        sha256: String,
    },
    /// Read the owner's redacted audit journal. Use the returned next cursor for --after.
    Audit {
        #[arg(long)]
        archive: bool,
        #[arg(long)]
        uid: Option<u32>,
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        task: Option<String>,
        #[arg(long, default_value_t = 0)]
        after: u64,
        #[arg(long, value_parser=clap::value_parser!(u32).range(1..=100))]
        limit: Option<u32>,
    },
    /// Show saved IDs, display names and current grants. No login credentials.
    List,
    /// Allow the tail of one reviewed, sanitized .log file (1..100 complete lines).
    GrantLogs {
        #[command(flatten)]
        options: Options,
        #[arg(long)]
        source: String,
        #[arg(long, default_value_t = 30)]
        max_lines: u16,
    },
    /// Permit one fixed, argument-free remote executable.
    GrantCheck {
        #[command(flatten)]
        options: Options,
        #[arg(long)]
        program: String,
    },
    /// Approve one exact upload from a reviewed file or independently verified size and digest.
    GrantUpload {
        #[command(flatten)]
        options: Options,
        #[arg(long, required_unless_present = "sha256", conflicts_with_all = ["bytes", "sha256"])]
        file: Option<PathBuf>,
        #[arg(long, requires = "sha256")]
        bytes: Option<usize>,
        #[arg(long, requires = "bytes")]
        sha256: Option<String>,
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
        Access::Tasks => OwnerRequest::Tasks {},
        Access::Stop { task_id } => OwnerRequest::StopTask { task_id },
        Access::Output { task_id, after } => OwnerRequest::TaskOutput { task_id, after },
        Access::Archive => OwnerRequest::Archive {},
        Access::GrantDownload {
            options,
            source,
            bytes,
            sha256,
        } => options.approve(Rule::Download {
            source,
            bytes,
            sha256: sha256.to_ascii_lowercase(),
        }),
        Access::Audit {
            archive,
            uid,
            host,
            task,
            after,
            limit,
        } => {
            let query = zterminal_protocol::audit::Query {
                archive,
                uid,
                host_id: host,
                task_id: task,
                after,
                before: None,
                limit: limit.map(|v| v as usize),
            };
            let OwnerReply::Audit { page } = send(OwnerRequest::Audit { query }).await? else {
                return Err("incompatible_protocol".into());
            };
            return Ok(json!(page));
        }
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
        Access::GrantLogs {
            options,
            source,
            max_lines,
        } => options.approve(Rule::ReadLogs { source, max_lines }),
        Access::GrantCheck { options, program } => options.approve(Rule::Check { program }),
        Access::GrantUpload {
            options,
            file,
            bytes,
            sha256,
            destination,
        } => {
            let (bytes, sha256) = match (file, bytes, sha256) {
                (Some(path), None, None) => review_file(&path).map_err(|_| "invalid_local_file")?,
                (None, Some(len), Some(digest)) => (len, digest),
                _ => return Err("invalid_grant".into()),
            };
            options.approve(Rule::Upload {
                destination,
                bytes,
                sha256,
            })
        }
        Access::Revoke { grant_id } => OwnerRequest::Revoke { grant_id },
    };
    Ok(json!(send(request).await?))
}
