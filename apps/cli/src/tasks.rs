use clap::{Args, Subcommand};
use std::{process::ExitCode, time::Duration};
use zterminal_ipc::tasks::Client;
use zterminal_protocol::tasks::{Output, Reply, Request, State, Submission, Task};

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
    /// Submit a pre-approved fixed check.
    Check(Job),
    /// Upload an approved file by basename inside ZTERMINAL_UPLOAD_DIR.
    Upload {
        #[command(flatten)]
        job: Job,
        #[arg(long)]
        file: String,
    },
    /// Query a task by the service-assigned task ID.
    Get { task_id: String },
    /// Recover the original task by caller request ID, without resubmitting it.
    Lookup { request_id: String },
}

pub async fn run(command: Command, wait: bool) -> Result<Task, String> {
    let client = Client::configured()
        .map_err(|_| "invalid_task_client")?
        .ok_or("task_client_disabled")?;
    let mut reply = match command {
        Command::Check(job) => client.call(Request::Check { job: job.into() }).await?,
        Command::Upload { job, file } => client.upload(job.into(), &file).await?,
        Command::Get { task_id } => client.call(Request::Get { task_id }).await?,
        Command::Lookup { request_id } => client.call(Request::Lookup { request_id }).await?,
    };
    loop {
        let Reply::Task { task } = reply else {
            return Err("incompatible_protocol".into());
        };
        if !wait || task.state != State::Running {
            return Ok(task);
        }
        tokio::time::sleep(Duration::from_millis(350)).await;
        reply = client.call(Request::Get { task_id: task.id }).await?;
    }
}

pub fn exit(task: &Task) -> ExitCode {
    match task.state {
        State::Unknown => ExitCode::from(2),
        State::Failed => match task.result.as_ref() {
            Some(Output::Check { exit_code, .. }) => {
                ExitCode::from(u8::try_from(*exit_code).unwrap_or(1))
            }
            _ => ExitCode::FAILURE,
        },
        State::Running | State::Succeeded => ExitCode::SUCCESS,
    }
}
