//! The shell must run as the desktop user, never as the credential service.
//! Threads own the blocking PTY handles. Bounded queues apply backpressure.
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use std::{
    io::{Read, Write},
    sync::mpsc::sync_channel,
    thread,
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};
use zterminal_protocol::terminal::{CHUNK, Event, Input, Size};

fn dimensions(size: Size) -> PtySize {
    PtySize {
        cols: size.cols,
        rows: size.rows,
        ..Default::default()
    }
}

#[cfg(target_os = "linux")]
fn shell(bash: Option<[u8; 16]>) -> Result<CommandBuilder, ()> {
    let mut cmd = CommandBuilder::new("/bin/bash");
    if let Some(tag) = bash {
        cmd.arg("-c");
        cmd.arg(zterminal_shell::desktop_bash(tag));
    } else {
        cmd.arg("-i");
    }
    Ok(cmd)
}

#[cfg(target_os = "macos")]
fn shell(_: Option<[u8; 16]>) -> Result<CommandBuilder, ()> {
    Ok(zsh())
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn zsh() -> CommandBuilder {
    let mut cmd = CommandBuilder::new("/bin/zsh");
    cmd.args(["-l", "-i"]);
    cmd
}

// Let zsh load its normal login files. Only the first, per-session .zshenv
// is ours. It restores the original config location before running user code.
#[cfg(any(target_os = "macos", all(test, unix)))]
fn zsh_startup(cmd: &mut CommandBuilder) -> std::io::Result<tempfile::TempDir> {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::Builder::new()
        .prefix("zterminal-zsh-")
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()?;
    std::fs::write(dir.path().join(".zshenv"), include_bytes!("highlight.zsh"))?;
    if let Some(path) = cmd.get_env("ZDOTDIR").map(ToOwned::to_owned) {
        cmd.env("ZTERMINAL_ORIGINAL_ZDOTDIR", path);
    }
    cmd.env("ZDOTDIR", dir.path());
    Ok(dir)
}

#[cfg(windows)]
fn shell(marker: Option<[u8; 16]>) -> Result<CommandBuilder, ()> {
    let root = std::path::PathBuf::from(std::env::var_os("SystemRoot").ok_or(())?);
    if !root.is_absolute() {
        return Err(());
    }
    let mut cmd = CommandBuilder::new(root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
    cmd.arg("-NoLogo");
    if let Some(marker) = marker {
        cmd.args(["-NoExit", "-Command"]);
        cmd.arg(zterminal_shell::powershell(marker));
    }
    Ok(cmd)
}

pub(super) fn home() -> Result<std::path::PathBuf, ()> {
    let home = std::path::PathBuf::from(
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).ok_or(())?,
    );
    if !home.is_absolute() || !home.is_dir() {
        return Err(());
    }
    Ok(home)
}

pub(super) fn shell_env() -> impl Iterator<Item = (&'static str, std::ffi::OsString)> {
    #[cfg(unix)]
    let keys = [
        "HOME",
        "USER",
        "LOGNAME",
        "PATH",
        "LANG",
        "LC_CTYPE",
        "LC_ALL",
        "TZ",
        "SHELL",
        "TMPDIR",
        #[cfg(target_os = "macos")]
        "ZDOTDIR",
    ];
    #[cfg(windows)]
    let keys = [
        "USERPROFILE",
        "USERNAME",
        "SystemRoot",
        "WINDIR",
        "ComSpec",
        "TEMP",
        "TMP",
        "PATH",
        "PATHEXT",
        "LOCALAPPDATA",
        "APPDATA",
        "ProgramData",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "PSModulePath",
        "HOMEDRIVE",
        "HOMEPATH",
    ];
    keys.into_iter()
        .filter_map(|key| std::env::var_os(key).map(|value| (key, value)))
}

fn command(bash: Option<[u8; 16]>) -> Result<CommandBuilder, ()> {
    let mut cmd = shell(bash)?;
    cmd.cwd(home()?);
    cmd.env_clear();
    for (key, value) in shell_env() {
        cmd.env(key, value);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    Ok(cmd)
}

pub(super) fn run(
    size: Size,
    bash: Option<[u8; 16]>,
    mut keys: mpsc::Receiver<Input>,
    events: &mpsc::Sender<Event>,
    mut closed: oneshot::Receiver<()>,
) -> Result<(), ()> {
    let pair = native_pty_system()
        .openpty(dimensions(size))
        .map_err(|_| ())?;
    let mut reader = pair.master.try_clone_reader().map_err(|_| ())?;
    let mut writer = pair.master.take_writer().map_err(|_| ())?;
    let cmd = command(bash)?;
    // Keep the private bootstrap alive until the shell exits. An unavailable
    // temp directory should not prevent the user from getting a normal zsh.
    #[cfg(target_os = "macos")]
    let (cmd, _startup) = {
        let mut cmd = cmd;
        if cmd.get_env("LANG").is_none() {
            cmd.env("LANG", "en_US.UTF-8");
        }
        if let Some(tag) = bash {
            cmd.env(
                "ZTERMINAL_STATUS_TAG",
                format!("{:032x}", u128::from_be_bytes(tag)),
            );
        }
        let startup = zsh_startup(&mut cmd).ok();
        (cmd, startup)
    };
    let mut child = pair.slave.spawn_command(cmd).map_err(|_| ())?;
    drop(pair.slave);
    let alive = events.blocking_send(Event::Ready).is_ok();
    let (hold, writer_guard) = sync_channel(1);
    thread::spawn(move || {
        while let Some(frame) = keys.blocking_recv() {
            let ok = match frame {
                Input::Data { bytes } => writer
                    .write_all(&bytes)
                    .and_then(|_| writer.flush())
                    .is_ok(),
                Input::Resize { size } => pair.master.resize(dimensions(size)).is_ok(),
            };
            if !ok {
                break;
            }
        }
        // portable-pty writes newline + EOF on writer drop. Retain it until
        // the shell has exited so a pending command cannot run on tab close.
        let _ = hold.send(writer);
    });
    let output = events.clone();
    let (drained, drain) = sync_channel(1);
    thread::spawn(move || {
        let mut bytes = [0u8; CHUNK];
        loop {
            match reader.read(&mut bytes) {
                Ok(0) => break,
                Ok(n) => {
                    if output
                        .blocking_send(Event::Data {
                            bytes: bytes[..n].to_vec(),
                        })
                        .is_err()
                    {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break, // Linux signals EIO when the slave closes.
            }
        }
        let _ = drained.send(());
    });
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status.exit_code()),
            Ok(None)
                if alive
                    && !events.is_closed()
                    && matches!(closed.try_recv(), Err(oneshot::error::TryRecvError::Empty)) =>
            {
                thread::sleep(Duration::from_millis(35));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    drop(writer_guard);
    if code.is_some() {
        // Do not hang on a background job retaining the slave after Bash exits.
        let _ = drain.recv_timeout(Duration::from_secs(2));
        let _ = events.blocking_send(Event::Exit { code });
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests;
