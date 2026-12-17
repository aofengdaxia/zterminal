use std::io;

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    tokio::select! {
        result = zterminal_ipc::serve(zterminal_core::handle) => result,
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
