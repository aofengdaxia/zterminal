#[cfg(any(target_os = "macos", target_os = "linux"))]
mod bridge;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod pair;

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn main() -> std::process::ExitCode {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return std::process::ExitCode::FAILURE;
    };
    let outcome = runtime.block_on(bridge::run());
    // A timed-out forced command can still have a blocking stdin read
    // pending. Never wait indefinitely for the remote peer on shutdown.
    runtime.shutdown_background();
    match outcome {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(code) => {
            eprintln!("{code}");
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn main() {
    eprintln!("zterminal-bridge requires macOS or Linux");
    std::process::exit(1);
}
