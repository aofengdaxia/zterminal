//! Development only. Private stdin carries key/resize frames, stdout carries
//! unmodified terminal bytes. No daemon, IPC endpoint, history or model access.
#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("The local PTY probe currently requires Linux.");
    std::process::exit(1);
}

#[cfg(target_os = "linux")]
fn main() -> std::process::ExitCode {
    match probe::run() {
        Ok(code) => std::process::ExitCode::from(code),
        Err(_) => {
            eprintln!("Local terminal probe failed.");
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(target_os = "linux")]
mod probe {
    use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
    use rustix::process::{Pid, WaitOptions, set_child_subreaper, wait};
    use serde::Deserialize;
    use std::{
        io::{self, BufRead, Read, Write},
        sync::mpsc::{RecvTimeoutError, sync_channel},
        thread,
        time::Duration,
    };
    type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

    #[derive(Deserialize)]
    #[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
    enum Frame {
        Input { data: Vec<u8> },
        Resize { cols: u16, rows: u16 },
        Close,
    }

    fn forward_input(master: Box<dyn MasterPty + Send>, writer: &mut dyn Write) -> Result<()> {
        let mut source = io::stdin().lock();
        let mut line = Vec::new();
        loop {
            line.clear();
            if source.by_ref().take(32_768).read_until(b'\n', &mut line)? == 0 {
                return Ok(());
            }
            if !line.ends_with(b"\n") {
                return Err("incomplete frame".into());
            }
            match serde_json::from_slice(&line)? {
                Frame::Input { data } if data.len() <= 4096 => {
                    writer.write_all(&data)?;
                    writer.flush()?;
                }
                Frame::Resize { cols, rows } if cols > 0 && rows > 0 => {
                    master.resize(PtySize {
                        cols,
                        rows,
                        ..Default::default()
                    })?;
                }
                Frame::Close => return Ok(()),
                _ => return Err("invalid frame".into()),
            }
        }
    }

    fn forward_output(mut reader: Box<dyn Read + Send>) -> io::Result<()> {
        let mut output = io::stdout().lock();
        let mut bytes = [0; 8192];
        loop {
            // Linux PTYs return EIO at slave close. The child status is authoritative.
            let size = match reader.read(&mut bytes) {
                Ok(0) => return Ok(()),
                Err(e) if e.raw_os_error() == Some(rustix::io::Errno::IO.raw_os_error()) => {
                    return Ok(());
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
                Ok(size) => size,
            };
            output.write_all(&bytes[..size])?;
            output.flush()?;
        }
    }

    pub fn run() -> Result<u8> {
        // Reap orphaned foreground jobs even in containers without a reaping init.
        set_child_subreaper(Some(Pid::INIT))?;
        let home = tempfile::Builder::new().prefix("zt-pty-").tempdir()?;
        let mut cmd = CommandBuilder::new("/bin/bash");
        if std::env::args().nth(1).as_deref() == Some("--integration") {
            std::fs::write(home.path().join(".bashrc"), "PS1='zt-lab$ '\n")?;
            cmd.arg("-c");
            cmd.arg(zterminal_shell::bash([1; 16]));
        } else {
            cmd.args(["--noprofile", "--norc", "-i"]);
        }
        cmd.cwd(home.path());
        cmd.env_clear();
        cmd.env("HOME", home.path());
        cmd.env("LANG", "C.UTF-8");
        cmd.env("TERM", "xterm-256color");
        cmd.env("PATH", "/usr/bin:/bin");
        cmd.env("HISTFILE", "/dev/null");
        cmd.env("PS1", "zt-lab$ ");

        let pair = native_pty_system().openpty(PtySize::default())?;
        let reader = pair.master.try_clone_reader()?;
        let mut writer = pair.master.take_writer()?;
        let mut child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);

        // Blocking reads on either side must never prevent the other side closing.
        let (stop, closed) = sync_channel(2);
        let (flushed, drain) = sync_channel(1);
        let failed = stop.clone();
        thread::spawn(move || {
            let ok = forward_input(pair.master, &mut writer).is_ok();
            // portable-pty sends newline + EOF when its writer drops. Keep it alive
            // until after the shell exits so an unfinished command never runs on close.
            let _ = stop.send((ok, Some(writer)));
        });
        thread::spawn(move || {
            if forward_output(reader).is_err() {
                let _ = failed.send((false, None));
            }
            let _ = flushed.send(());
        });
        let code = loop {
            if let Some(status) = child.try_wait()? {
                // Preserve output preceding exit, even when stdin is still open.
                let _ = drain.recv_timeout(Duration::from_secs(1));
                break status.exit_code() as u8;
            }
            match closed.recv_timeout(Duration::from_millis(40)) {
                Err(RecvTimeoutError::Timeout) => continue,
                result => {
                    let _ = child.kill();
                    child.wait()?;
                    break if matches!(result, Ok((true, _))) {
                        0
                    } else {
                        1
                    };
                }
            }
        };
        // Give jobs terminated by Bash's hangup time to exit. A detached job
        // must not prevent the probe itself from shutting down.
        for _ in 0..50 {
            match wait(WaitOptions::NOHANG) {
                Ok(Some(_)) => continue,
                Ok(None) => thread::sleep(Duration::from_millis(10)),
                Err(_) => break,
            }
        }
        Ok(code)
    }
}
