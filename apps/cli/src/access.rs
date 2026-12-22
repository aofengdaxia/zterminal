//! Non-secret management by the authenticated owner. Interactive decisions
//! and credential entry live exclusively in the native maintenance console.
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
    #[cfg(unix)]
    #[arg(long)]
    uid: u32,
    /// Windows assistant account bound to the local service.
    #[cfg(windows)]
    #[arg(long)]
    assistant_sid: String,
    /// Refuse the approval if the saved target has changed since access list.
    #[arg(long)]
    if_revision: Option<String>,
    /// Require a separate owner decision for each exact runbook. No direct submissions.
    #[arg(long)]
    review_required: bool,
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
    fn approve(self, _owner: &OwnerClient, rule: Rule) -> Result<OwnerRequest, String> {
        #[cfg(windows)]
        if _owner.assistant_sid() != self.assistant_sid {
            return Err("invalid_assistant".into());
        }
        Ok(OwnerRequest::Grant {
            #[cfg(unix)]
            uid: self.uid,
            #[cfg(windows)]
            uid: zterminal_ipc::service::ASSISTANT,
            host_id: self.host,
            if_revision: self.if_revision,
            review_required: self.review_required,
            scope: self.scope,
            ttl_seconds: self.ttl,
            timeout_seconds: self.timeout.unwrap_or(match rule {
                Rule::Check { .. } | Rule::ReadLogs { .. } => 30,
                Rule::Upload { .. } | Rule::Download { .. } => 600,
            }),
            rule,
        })
    }
}

#[derive(Subcommand)]
pub enum Access {
    /// List plans awaiting a decision in the owner's separate maintenance console.
    Reviews,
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
        #[cfg(unix)]
        #[arg(long)]
        uid: Option<u32>,
        #[cfg(windows)]
        #[arg(long,value_parser=["owner","assistant"])]
        role: Option<String>,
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
    /// Approve one remote executable, an optional literal argument list and a working directory.
    GrantCheck {
        #[command(flatten)]
        options: Options,
        #[arg(long)]
        program: String,
        /// Repeat for each non-secret fixed argument. Use --arg=-h for flags.
        #[arg(long = "arg", value_name = "ARG")]
        args: Vec<String>,
        /// Absolute POSIX working directory. Defaults to the account's login directory.
        #[arg(long)]
        cwd: Option<String>,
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
        Access::Reviews => OwnerRequest::Reviews {},
        Access::Tasks => OwnerRequest::Tasks {},
        Access::Stop { task_id } => OwnerRequest::StopTask { task_id },
        Access::Output { task_id, after } => OwnerRequest::TaskOutput { task_id, after },
        Access::Archive => OwnerRequest::Archive {},
        Access::GrantDownload {
            options,
            source,
            bytes,
            sha256,
        } => options.approve(
            &owner,
            Rule::Download {
                source,
                bytes,
                sha256: sha256.to_ascii_lowercase(),
            },
        )?,
        Access::Audit {
            archive,
            #[cfg(unix)]
            uid,
            #[cfg(windows)]
            role,
            host,
            task,
            after,
            limit,
        } => {
            #[cfg(windows)]
            let uid = role.map(|role| {
                if role == "owner" {
                    zterminal_ipc::service::OWNER
                } else {
                    zterminal_ipc::service::ASSISTANT
                }
            });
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
            let hosts=hosts.into_iter().map(|h|json!({"id":h.id,"alias":h.profile.alias,"environment":h.profile.environment,"revision":h.revision})).collect::<Vec<_>>();
            let result = json!({"hosts":hosts,"grants":grants});
            #[cfg(windows)]
            let result = {
                let mut v = result;
                v["roles"] = json!({"1":"owner","2":"assistant"});
                v["assistant_sid"] = json!(owner.assistant_sid());
                v
            };
            return Ok(result);
        }
        Access::GrantLogs {
            options,
            source,
            max_lines,
        } => options.approve(&owner, Rule::ReadLogs { source, max_lines })?,
        Access::GrantCheck {
            options,
            program,
            args,
            cwd,
        } => options.approve(&owner, Rule::Check { program, args, cwd })?,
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
            options.approve(
                &owner,
                Rule::Upload {
                    destination,
                    bytes,
                    sha256,
                },
            )?
        }
        Access::Revoke { grant_id } => OwnerRequest::Revoke { grant_id },
    };
    Ok(json!(send(request).await?))
}
