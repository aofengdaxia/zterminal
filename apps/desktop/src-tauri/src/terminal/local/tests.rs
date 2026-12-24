use super::*;
use std::{fs, os::unix::fs::PermissionsExt, path::Path, time::Instant};

#[test]
fn zsh_login_preserves_user_config_and_colors_only_the_editable_line() {
    if !Path::new("/bin/zsh").exists() {
        eprintln!("skipping interactive zsh test because /bin/zsh is unavailable");
        return;
    }
    for custom in [false, true] {
        let home = tempfile::tempdir().unwrap();
        let mut cmd = zsh();
        cmd.cwd(home.path());
        cmd.env_clear();
        cmd.env("HOME", home.path());
        cmd.env("TERM", "xterm-256color");
        cmd.env("PATH", "/usr/bin:/bin");
        cmd.env("LANG", "en_US.UTF-8");
        let config = if custom {
            let path = home.path().join("custom config");
            fs::create_dir(&path).unwrap();
            cmd.env("ZDOTDIR", &path);
            path
        } else {
            home.path().to_owned()
        };
        let files = [
            (".zshenv", "trace+=E\n"),
            (".zprofile", "trace+=P\n"),
            (".zshrc", "trace+=R\nPROMPT='test> '\nRPROMPT='right'\n"),
            (".zlogin", "trace+=L\nprint -r -- startup-$trace\n"),
        ];
        for (name, body) in files {
            fs::write(config.join(name), body).unwrap();
        }
        cmd.env("ZTERMINAL_STATUS_TAG", "ab".repeat(16));
        let startup = zsh_startup(&mut cmd).unwrap();
        assert_eq!(
            startup.path().metadata().unwrap().permissions().mode() & 0o777,
            0o700
        );
        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let (tx, rx) = sync_channel(64);
        thread::spawn(move || {
            let mut buf = [0; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
        let read_until = |needle: &str, phase: &str| {
            let until = Instant::now() + Duration::from_secs(5);
            let mut raw = Vec::new();
            while !raw.windows(needle.len()).any(|w| w == needle.as_bytes()) {
                let chunk = rx
                    .recv_timeout(until.saturating_duration_since(Instant::now()))
                    .unwrap_or_else(|_| {
                        panic!(
                            "{phase} missing {needle:?} in {:?}",
                            String::from_utf8_lossy(&raw)
                        )
                    });
                raw.extend(chunk);
            }
            String::from_utf8_lossy(&raw).into_owned()
        };
        // PTY output can be flushed before ZLE returns to its input loop.
        // Keep the interrupt a separate keystroke after a quiet redraw,
        // instead of racing SIGINT against the widget that produced it.
        let interrupt = |writer: &mut dyn Write| {
            let deadline = Instant::now() + Duration::from_secs(5);
            while rx.recv_timeout(Duration::from_millis(20)).is_ok() {
                assert!(Instant::now() < deadline, "ZLE did not finish redrawing");
            }
            writer.write_all(&[3]).unwrap();
        };
        let start = read_until("test> ", "startup");
        assert!(start.contains("startup-EPRL"), "{start:?}");
        let tag = "ab".repeat(16);
        let mut dirs = crate::terminal::directory::Directories::new(&tag);
        let mut bytes = start.as_bytes().to_vec();
        dirs.filter(&mut bytes);
        assert!(String::from_utf8_lossy(&bytes).contains(&format!("634;{tag};1\x07")));
        let nested = home.path().join("站点 1");
        fs::create_dir(&nested).unwrap();
        writer.write_all("cd '站点 1'\r".as_bytes()).unwrap();
        let mut changed = read_until("test> ", "after cd").into_bytes();
        dirs.filter(&mut changed);
        assert_eq!(dirs.resolve(2, "x.md"), Some(nested.join("x.md")));
        assert_eq!(dirs.resolve(1, "x.md"), Some(home.path().join("x.md")));
        writer.write_all(b"cd ..\r").unwrap();
        read_until("test> ", "back home");
        assert!(
            start.contains(&format!("633;{};E;macos;", "ab".repeat(16))),
            "{start:?}"
        );
        writer.write_all(b"false\r").unwrap();
        let failure = read_until("test> ", "failure prompt");
        assert!(
            failure.contains(";C\x07") && failure.contains(";D;1;"),
            "{failure:?}"
        );
        assert!(failure.contains(";home\x07"), "{failure:?}");
        writer
            .write_all(b"git status --short | grep -i 'word' ./path")
            .unwrap();
        let edit = read_until("\x1b[38;5;147m", "edit");
        for code in [81, 80, 222, 211, 149] {
            assert!(edit.contains(&format!("\x1b[38;5;{code}m")), "{edit:?}");
        }
        interrupt(&mut writer);
        read_until("test> ", "first interrupt");
        writer
            .write_all(b"if true; then echo $(touch not-run); fi")
            .unwrap();
        read_until("\x1b[38;5;213m", "substitution");
        interrupt(&mut writer);
        read_until("test> ", "second interrupt");
        assert!(!home.path().join("not-run").exists());
        writer
            .write_all(b"read -rs 'value?hid''den> '; print -r -- length-$#value\r")
            .unwrap();
        read_until("hidden> ", "secret");
        writer.write_all(b"private-input\r").unwrap();
        let output = read_until("test> ", "result");
        assert!(!output.contains("private-input"));
        assert!(output.contains("length-13"), "{output:?}");
        writer.write_all(b"exit 0\r").unwrap();
        assert!(child.wait().unwrap().success());
        for (name, body) in files {
            assert_eq!(fs::read_to_string(config.join(name)).unwrap(), body);
        }
        startup.close().unwrap();
    }
}

#[cfg(target_os = "linux")]
#[test]
fn desktop_bash_emits_a_private_directory_even_when_shell_history_is_disabled() {
    use std::process::{Command, Stdio};
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("sub dir");
    fs::create_dir(&folder).unwrap();
    let tag = [14; 16];
    let mut bash = Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", root.path())
        .env("TERM", "dumb")
        .current_dir(root.path())
        .arg("-c")
        .arg(zterminal_shell::desktop_bash(tag))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    bash.stdin
        .take()
        .unwrap()
        .write_all(b"set +o history\ncd 'sub dir'\nexit\n")
        .unwrap();
    let out = bash.wait_with_output().unwrap();
    assert!(out.status.success());
    let mut bytes = out.stdout;
    let mut dirs = crate::terminal::directory::Directories::new(&zterminal_shell::tag(tag));
    dirs.filter(&mut bytes);
    assert_eq!(dirs.latest(), Some((2, folder.to_str().unwrap())));
    assert!(!String::from_utf8_lossy(&bytes).contains("sub dir"));
    assert!(!zterminal_shell::bash(tag).contains("]634;"));
}
