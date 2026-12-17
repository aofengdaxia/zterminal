use std::{future::Future, io};
use zterminal_protocol::{Request, Response};

#[cfg(target_os = "linux")]
mod adapters;
#[cfg(target_os = "linux")]
mod controlled;
#[cfg(target_os = "linux")]
mod owner;

fn main() -> io::Result<()> {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        None => run(std::future::pending()),
        #[cfg(target_os = "linux")]
        Some("--owner-service") => {
            let uid = args
                .next()
                .and_then(|s| s.parse().ok())
                .ok_or(io::ErrorKind::InvalidInput)?;
            if args.next().is_some() {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            owner::run(uid)
        }
        #[cfg(target_os = "linux")]
        Some("--controlled") => run(controlled::Launch::load(args.collect(), None)?.run()),
        #[cfg(target_os = "linux")]
        Some("--controlled-ssh") => {
            let principal = args.next().ok_or(io::ErrorKind::InvalidInput)?;
            run(controlled::Launch::load(args.collect(), Some(principal))?.run())
        }
        Some(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "unsupported mode",
        )),
    }
}

fn public(request: Request) -> Response {
    let response = zterminal_core::handle(request);
    if matches!(response, Response::Denied) {
        eprintln!("discovery caller=unverified result=rejected");
    }
    response
}

#[tokio::main(flavor = "current_thread")]
async fn run(supervised: impl Future<Output = io::Result<()>>) -> io::Result<()> {
    tokio::select! {
        result = zterminal_ipc::serve(public) => result,
        result = supervised => result,
        result = shutdown() => result,
    }
}

async fn shutdown() -> io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await
}
