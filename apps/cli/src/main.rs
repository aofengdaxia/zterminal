use clap::{Parser, Subcommand};
use std::process::ExitCode;

#[derive(Parser)]
#[command(version, about = "Inspect the local zterminal service")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Query the running daemon without executing any commands.
    Status {
        #[arg(long)]
        json: bool,
    },
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let Command::Status { json } = Cli::parse().command;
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
