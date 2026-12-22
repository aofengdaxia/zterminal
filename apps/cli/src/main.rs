use clap::{Parser, Subcommand};
use std::process::ExitCode;
#[cfg(any(target_os = "linux", windows))]
mod access;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod tasks;

#[derive(Parser)]
#[command(version, about = "Inspect zterminal and run approved tasks")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    #[cfg(any(target_os = "linux", windows))]
    /// Administer time-limited permissions as the host owner.
    Access {
        #[command(subcommand)]
        command: access::Access,
        #[arg(long, global = true)]
        json: bool,
    },
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    /// Read-only preflight. List granted operations and expiry, never remote paths or keys.
    Doctor {
        #[arg(long)]
        json: bool,
    },
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    /// Read a versioned manual from stdin. Preview first, run only with its plan ID.
    Runbook {
        #[command(subcommand)]
        command: tasks::Runbook,
        #[arg(long, global = true)]
        json: bool,
    },
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    /// Submit and query approved operations locally or on the paired executor.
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

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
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
        #[cfg(any(target_os = "linux", windows))]
        Command::Access { command, json } => {
            return print_result(
                access::run(command).await.map(|v| (v, ExitCode::SUCCESS)),
                json,
            );
        }
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        Command::Doctor { json } => return print_result(tasks::doctor().await, json),
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        Command::Runbook { command, json } => {
            return print_result(tasks::book(command).await, json);
        }
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        Command::Tasks {
            command,
            wait,
            json,
        } => {
            return tasks::run(command, wait, json)
                .await
                .unwrap_or_else(|code| print_result(Err(code), json));
        }
        Command::Hosts {
            command: HostCommand::List { json },
        } => {
            #[cfg(any(target_os = "linux", target_os = "macos", windows))]
            if zterminal_ipc::tasks::Client::selected() {
                use zterminal_protocol::tasks::{Reply, Request};
                let result = async {
                    let rpc = zterminal_ipc::tasks::Client::configured()
                        .map_err(|_| "invalid_task_client")?
                        .ok_or("task_client_disabled")?;
                    let Reply::Hosts { hosts } = rpc.call(Request::List {}).await? else {
                        return Err("incompatible_protocol".into());
                    };
                    Ok((
                        rpc.identify(serde_json::json!({"hosts":hosts})),
                        ExitCode::SUCCESS,
                    ))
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
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    if zterminal_ipc::tasks::Client::selected() {
        use zterminal_protocol::tasks::{Reply, Request};
        let result = async {
            let rpc = zterminal_ipc::tasks::Client::configured()
                .map_err(|_| "invalid_task_client")?
                .ok_or("task_client_disabled")?;
            let Reply::Status { status } = rpc.call(Request::Status {}).await? else {
                return Err("incompatible_protocol".into());
            };
            if status.protocol_version != zterminal_protocol::PROTOCOL_VERSION {
                return Err("incompatible_protocol".into());
            }
            Ok((rpc.identify(serde_json::json!(status)), ExitCode::SUCCESS))
        }
        .await;
        return print_result(result, json);
    }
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
