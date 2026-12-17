use clap::{Parser, Subcommand};
use std::process::ExitCode;
#[cfg(target_os = "linux")]
mod access;
#[cfg(target_os = "linux")]
mod tasks;

#[derive(Parser)]
#[command(version, about = "Inspect zterminal and run approved tasks")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    #[cfg(target_os = "linux")]
    /// Administer time-limited permissions as the host owner.
    Access {
        #[command(subcommand)]
        command: access::Access,
        #[arg(long, global = true)]
        json: bool,
    },
    #[cfg(target_os = "linux")]
    /// Submit and query approved operations as the calling Linux user.
    Tasks {
        #[command(subcommand)]
        command: tasks::Command,
        /// Poll the original task until it reaches a terminal state.
        #[arg(long, global = true)]
        wait: bool,
        #[arg(long, global = true)]
        json: bool,
    },
    /// Inspect the targets visible to this client.
    Hosts {
        #[command(subcommand)]
        command: HostCommand,
    },
    /// Query the running daemon without executing any commands.
    Status {
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum HostCommand {
    List {
        #[arg(long)]
        json: bool,
    },
}

fn main() -> ExitCode {
    match zterminal_ipc::HostClient::from_launcher() {
        Ok(client) => run(client),
        Err(_) => {
            eprintln!("invalid supervised channel");
            ExitCode::FAILURE
        }
    }
}

#[cfg(target_os = "linux")]
fn print_result(result: Result<(serde_json::Value, ExitCode), String>, json: bool) -> ExitCode {
    match result {
        Ok((value, code)) => {
            if json {
                println!("{value}");
            } else {
                println!("{value:#}");
            }
            code
        }
        Err(code) => {
            eprintln!("{}", serde_json::json!({"error":code}));
            ExitCode::FAILURE
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn run(client: zterminal_ipc::HostClient) -> ExitCode {
    let json = match Cli::parse().command {
        #[cfg(target_os = "linux")]
        Command::Access { command, json } => {
            return print_result(
                access::run(command).await.map(|v| (v, ExitCode::SUCCESS)),
                json,
            );
        }
        #[cfg(target_os = "linux")]
        Command::Tasks {
            command,
            wait,
            json,
        } => {
            return print_result(
                tasks::run(command, wait)
                    .await
                    .map(|t| (serde_json::json!(t), tasks::exit(&t))),
                json,
            );
        }
        Command::Hosts {
            command: HostCommand::List { json },
        } => {
            #[cfg(target_os = "linux")]
            if std::env::var_os("ZTERMINAL_TASK_UID").is_some() {
                use zterminal_protocol::tasks::{Reply, Request};
                let result = async {
                    let rpc = zterminal_ipc::tasks::Client::configured()
                        .map_err(|_| "invalid_task_client")?
                        .ok_or("task_client_disabled")?;
                    let Reply::Hosts { hosts } = rpc.call(Request::List {}).await? else {
                        return Err("incompatible_protocol".into());
                    };
                    Ok((serde_json::json!({"hosts":hosts}), ExitCode::SUCCESS))
                }
                .await;
                return print_result(result, json);
            }
            return match client.list().await {
                Ok(list) => {
                    if json {
                        println!("{}", serde_json::json!(list));
                    } else if list.hosts.is_empty() {
                        println!("没有获准的主机");
                    } else {
                        for host in list.hosts {
                            let grants = host
                                .permissions
                                .iter()
                                .map(|p| format!("{:?}({})", p.action, p.scope))
                                .collect::<Vec<_>>();
                            println!(
                                "{}\t{}\t{}\t{}",
                                host.id,
                                host.alias,
                                host.environment,
                                grants.join(", ")
                            );
                        }
                    }
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    if json {
                        eprintln!("{}", serde_json::json!({"error":err.code()}));
                    } else {
                        eprintln!("hosts list: {}", err.code());
                    }
                    ExitCode::FAILURE
                }
            };
        }
        Command::Status { json } => json,
    };
    match zterminal_ipc::status().await {
        Ok(status) => {
            if json {
                println!("{}", serde_json::json!(status));
            } else {
                println!("{status}");
            }
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("zterminald status unavailable: {err}");
            ExitCode::FAILURE
        }
    }
}
