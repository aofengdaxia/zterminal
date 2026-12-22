use clap::{Args, Subcommand};
use std::{
    io::{self, Write},
    process::ExitCode,
    time::Duration,
};
use zterminal_ipc::tasks::Client;
use zterminal_protocol::tasks::{Reply, Request, State, Stream, Submission};

#[derive(Args)]
pub struct Job {
    #[arg(long)]
    host: String,
    #[arg(long)]
    scope: String,
    /// Stable ID chosen once per intended operation. Reuse for a retry.
    #[arg(long)]
    request_id: String,
}

impl From<Job> for Submission {
    fn from(job: Job) -> Self {
        Self {
            host_id: job.host,
            scope: job.scope,
            request_id: job.request_id,
        }
    }
}

#[derive(Subcommand)]
pub enum Command {
    /// Stage an approved SFTP download. With --file, wait and save it in ZTERMINAL_DOWNLOAD_DIR.
    Download {
        #[command(flatten)]
        job: Job,
        #[arg(long)]
        file: Option<String>,
    },
    /// Explicitly continue a verified-source download after interruption. Rechecks the prefix.
    ResumeDownload {
        task_id: String,
        #[arg(long)]
        file: Option<String>,
    },
    /// Save an already verified download by basename without overwriting.
    Fetch {
        task_id: String,
        #[arg(long)]
        file: String,
    },
    /// Read filtered output by cursor. --follow streams lines, or JSON pages with --json.
    Output {
        task_id: String,
        #[arg(long, default_value_t = 0)]
        after: u64,
        #[arg(long)]
        follow: bool,
    },
    /// Submit a pre-approved fixed check.
    Check(Job),
    /// Read a bounded, filtered tail from one owner-approved log.
    ReadLogs(Job),
    /// Upload, then run a separately approved check on the same host.
    Deliver {
        #[command(flatten)]
        job: Job,
        #[arg(long)]
        file: String,
        #[arg(long)]
        check_scope: String,
    },
    /// Upload an approved file by basename inside ZTERMINAL_UPLOAD_DIR.
    Upload {
        #[command(flatten)]
        job: Job,
        #[arg(long)]
        file: String,
    },
    /// Query a task by the service-assigned task ID.
    Get { task_id: String },
    /// Continue an interrupted upload after rechecking the original file.
    Resume {
        task_id: String,
        #[arg(long)]
        file: String,
    },
    /// Ask to stop a check or cancel an upload and remove its partial file.
    Cancel { task_id: String },
    /// Recover the original task by caller request ID, without resubmitting it.
    Lookup { request_id: String },
}

pub async fn run(command: Command, wait: bool, json: bool) -> Result<ExitCode, String> {
    let client = Client::configured()
        .map_err(|_| "invalid_task_client")?
        .ok_or("task_client_disabled")?;
    let mut save = None;
    let mut reply = match command {
        Command::Output {
            task_id,
            mut after,
            follow,
        } => loop {
            let Reply::Output { page } = client
                .call(Request::Output {
                    task_id: task_id.clone(),
                    after,
                })
                .await?
            else {
                return Err("incompatible_protocol".into());
            };
            let more = page.has_more;
            let done = !(follow || wait) || (!more && !page.state.active());
            if json {
                if done || !page.lines.is_empty() || page.lost {
                    writeln!(io::stdout(), "{}", client.identify(serde_json::json!(page)))
                        .map_err(|_| "output_unavailable")?;
                }
            } else {
                if page.lost {
                    eprintln!("output_gap");
                }
                for line in &page.lines {
                    let output: &mut dyn Write = match line.stream {
                        Stream::Stdout => &mut io::stdout(),
                        Stream::Stderr => &mut io::stderr(),
                    };
                    output
                        .write_all(line.text.as_bytes())
                        .and_then(|_| output.flush())
                        .map_err(|_| "output_unavailable")?;
                }
            }
            if done {
                return Ok(if more {
                    ExitCode::SUCCESS
                } else {
                    exit(page.state, page.exit_code)
                });
            }
            after = page.next;
            if !more {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        },
        Command::Download { job, file } => {
            if !client.downloads_enabled() {
                return Err("download_directory_required".into());
            }
            save = file;
            client.call(Request::Download { job: job.into() }).await?
        }
        Command::ResumeDownload { task_id, file } => {
            if !client.downloads_enabled() {
                return Err("download_directory_required".into());
            }
            save = file;
            client.call(Request::ResumeDownload { task_id }).await?
        }
        Command::Fetch { task_id, file } => client.fetch(task_id, &file).await?,
        Command::ReadLogs(job) => client.call(Request::ReadLogs { job: job.into() }).await?,
        Command::Check(job) => client.call(Request::Check { job: job.into() }).await?,
        Command::Deliver {
            job,
            file,
            check_scope,
        } => client.deliver(job.into(), check_scope, &file).await?,
        Command::Upload { job, file } => client.upload(job.into(), &file).await?,
        Command::Get { task_id } => client.call(Request::Get { task_id }).await?,
        Command::Resume { task_id, file } => client.resume(task_id, &file).await?,
        Command::Cancel { task_id } => client.call(Request::Cancel { task_id }).await?,
        Command::Lookup { request_id } => client.call(Request::Lookup { request_id }).await?,
    };
    loop {
        let id = match reply {
            Reply::Task { task } => {
                if !(wait || save.is_some()) || !task.state.active() {
                    if task.state == State::Succeeded
                        && let Some(name) = save
                    {
                        client.fetch(task.id.clone(), &name).await?;
                    }
                    return Ok(super::print_result(
                        Ok((
                            client.identify(serde_json::json!(task)),
                            exit(task.state, task.exit_code()),
                        )),
                        json,
                    ));
                }
                task.id
            }
            Reply::Delivery { delivery } => {
                if !wait || !delivery.state.active() {
                    let code = exit(
                        delivery.state,
                        delivery.check.as_ref().and_then(|task| task.exit_code()),
                    );
                    return Ok(super::print_result(
                        Ok((client.identify(serde_json::json!(delivery)), code)),
                        json,
                    ));
                }
                delivery.id
            }
            _ => return Err("incompatible_protocol".into()),
        };
        tokio::time::sleep(Duration::from_millis(350)).await;
        reply = client.call(Request::Get { task_id: id }).await?;
    }
}

fn exit(state: State, exit_code: Option<u32>) -> ExitCode {
    match state {
        State::Unknown => ExitCode::from(2),
        State::Cancelled => ExitCode::from(3),
        State::Interrupted => ExitCode::from(4),
        State::Failed => ExitCode::from(exit_code.and_then(|n| u8::try_from(n).ok()).unwrap_or(1)),
        State::Running | State::Cancelling | State::Succeeded => ExitCode::SUCCESS,
    }
}

#[derive(Subcommand)]
pub enum Runbook {
    /// Validate the entire sequence or recover progress. No task is submitted.
    Preview,
    /// Submit an exact guarded plan to the owner for a decision. Never starts work.
    Request {
        #[arg(long)]
        plan_id: String,
    },
    /// Continue from the first unstarted step of this exact approved plan.
    Run {
        #[arg(long)]
        plan_id: String,
        /// Stop scheduling after this polling budget. Already submitted work continues.
        #[arg(long,default_value_t=60,value_parser=clap::value_parser!(u64).range(0..=3600))]
        wait_seconds: u64,
    },
}

pub async fn doctor() -> Result<(serde_json::Value, ExitCode), String> {
    let client = Client::configured().map_err(|_| "invalid_task_client")?;
    if let Some(client) = client {
        let value = client.inspect().await?;
        let ready = value["ready"] == true;
        Ok((
            value,
            if ready {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(5)
            },
        ))
    } else {
        let status = zterminal_ipc::status()
            .await
            .map_err(|_| "service_unavailable")?;
        Ok((
            serde_json::json!({"status":status,"ready":false,"target_checked":false,"hosts":[],"mode":"public_status_only"}),
            ExitCode::from(5),
        ))
    }
}

pub async fn book(command: Runbook) -> Result<(serde_json::Value, ExitCode), String> {
    use std::io::Read;
    let client = Client::configured()
        .map_err(|_| "invalid_task_client")?
        .ok_or("task_client_disabled")?;
    let mut json = Vec::new();
    io::stdin()
        .take(65537)
        .read_to_end(&mut json)
        .map_err(|_| "invalid_runbook")?;
    if json.len() > 65536 {
        return Err("invalid_runbook".into());
    }
    let manual = serde_json::from_slice(&json).map_err(|_| "invalid_runbook")?;
    let (id, wait) = match &command {
        Runbook::Preview => (None, 0),
        Runbook::Request { plan_id } => {
            let plan = client.request_review(&manual, plan_id).await?;
            return Ok((client.identify(serde_json::json!(plan)), ExitCode::SUCCESS));
        }
        Runbook::Run {
            plan_id,
            wait_seconds,
        } => (Some(plan_id.as_str()), *wait_seconds),
    };
    let plan = client
        .runbook(&manual, id, Duration::from_secs(wait))
        .await?;
    use zterminal_protocol::runbook::PlanState::{AlreadySatisfied, Task};
    let code = match (id, plan.state) {
        (None, _) | (_, Some(AlreadySatisfied | Task(State::Succeeded))) => ExitCode::SUCCESS,
        (_, Some(Task(State::Unknown))) => ExitCode::from(2),
        (_, Some(Task(State::Cancelled))) => ExitCode::from(3),
        (_, Some(Task(State::Interrupted))) => ExitCode::from(4),
        (_, Some(Task(State::Failed))) => ExitCode::FAILURE,
        _ => ExitCode::from(6),
    };
    Ok((client.identify(serde_json::json!(plan)), code))
}
