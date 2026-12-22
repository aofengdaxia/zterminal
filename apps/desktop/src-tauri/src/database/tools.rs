//! Locate the same trusted tools for the local preflight and the real operation.
//! Only fixed names, numeric versions and a status can leave this module.
use super::{Engine, Result};
use serde::Serialize;
#[cfg(unix)]
use std::path::Path;
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command};

const IO: &str = "无法为数据库工具创建独立的运行目录。";

// Only trusted, absolute install locations. Do not invoke a shell or look up
// user-supplied executables in the working directory or PATH.
pub(super) fn tool(name: &str) -> Result<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(test)]
    if let Some(path) = std::env::var_os("ZT_DB_FIXTURES") {
        roots.push(PathBuf::from(path).join("dbtools"));
    }
    #[cfg(unix)]
    for prefix in ["/opt/homebrew", "/usr/local"] {
        for location in [
            "opt/libpq/bin",
            "opt/mysql-client/bin",
            "opt/mysql/bin",
            "mysql/bin",
            "bin",
        ] {
            roots.push(Path::new(prefix).join(location));
        }
        for n in (13..=19).rev() {
            roots.push(Path::new(prefix).join(format!("opt/postgresql@{n}/bin")));
        }
    }
    #[cfg(unix)]
    roots.push("/usr/bin".into());
    #[cfg(windows)]
    {
        // Only the official installation roots. Do not use the Shell PATH,
        // alternate command extensions, the workspace or the current directory.
        if let Some(base) = std::env::var_os("ProgramFiles").map(PathBuf::from)
            && base.is_absolute()
        {
            for version in (13..=19).rev() {
                roots.push(
                    base.join("PostgreSQL")
                        .join(version.to_string())
                        .join("bin"),
                );
            }
            for version in [
                "9.7", "9.6", "9.5", "9.4", "9.3", "9.2", "9.1", "9.0", "8.4", "8.0", "5.7",
            ] {
                roots.push(
                    base.join("MySQL")
                        .join(format!("MySQL Server {version}"))
                        .join("bin"),
                );
            }
        }
    }
    roots
        .into_iter()
        .map(|dir| {
            if cfg!(windows) {
                dir.join(format!("{name}.exe"))
            } else {
                dir.join(name)
            }
        })
        .find(|path| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                path.metadata()
                    .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            }
            #[cfg(windows)]
            {
                crate::local_fs::checked_path(path).is_ok_and(|p| p.is_file())
            }
        })
        .ok_or_else(|| {
            let package = if name.starts_with("pg_") {
                "libpq"
            } else {
                "mysql-client"
            };
            format!("未找到 {name}。请安装与服务器版本兼容的 {package} 客户端工具。")
        })
}

pub(super) fn name(engine: Engine, restore: bool) -> &'static str {
    match (engine.pg(), restore) {
        (true, false) => "pg_dump",
        (true, true) => "pg_restore",
        (false, true) => "mysql",
        (false, false) => "mysqldump",
    }
}

pub(super) fn command(engine: Engine, restore: bool) -> Result<(Command, tempfile::TempDir)> {
    let bin = name(engine, restore);
    let program = tool(bin)?;
    let mut cmd = Command::new(&program);
    let private = tempfile::tempdir().map_err(|_| IO)?;
    cmd.kill_on_drop(true)
        .env_clear()
        .env("LC_ALL", "C")
        .current_dir(private.path())
        .env("HOME", private.path());
    #[cfg(unix)]
    cmd.env("PATH", "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin");
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or(IO)?;
        let path = std::env::join_paths([program.parent().ok_or(IO)?, &root.join("System32")])
            .map_err(|_| IO)?;
        cmd.creation_flags(0x08000000)
            .env("PATH", path)
            .env("SystemRoot", root);
        for key in ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP", "TMP"] {
            cmd.env(key, private.path());
        }
    }
    Ok((cmd, private))
}

#[derive(Serialize, Debug)]
pub(super) struct Check {
    pub name: &'static str,
    pub version: Option<String>,
    pub state: &'static str,
}

// Never forward a version banner, a path, stderr or the contents of a config file.
fn version(pg: bool, line: &str) -> Option<String> {
    let (_, tail) = if pg {
        line.split_once("(PostgreSQL) ")?
    } else {
        line.split_once(" Distrib ")
            .or_else(|| line.split_once(" Ver "))?
    };
    let value: String = tail
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .take(25)
        .collect();
    (value.len() <= 24 && value.contains('.') && value.split('.').all(|n| n.parse::<u32>().is_ok()))
        .then_some(value)
}

fn state(engine: Engine, restore: bool, server: &str, output: &str) -> Check {
    let version = version(engine.pg(), output);
    let major = |s: &str| s.split('.').next().and_then(|n| n.parse::<u32>().ok());
    let state = if !engine.pg() && output.to_ascii_lowercase().contains("mariadb") {
        "mysql_required"
    } else if let Some(ver) = &version {
        if engine.pg() && !restore && major(ver).zip(major(server)).is_some_and(|(a, b)| a < b) {
            "older"
        } else {
            "detected"
        }
    } else {
        "unknown"
    };
    Check {
        name: name(engine, restore),
        version,
        state,
    }
}

async fn check(engine: Engine, restore: bool, server: &str) -> Check {
    let name = name(engine, restore);
    if tool(name).is_err() {
        return Check {
            name,
            version: None,
            state: "missing",
        };
    }
    let read = async {
        let (mut cmd, _private) = command(engine, restore).ok()?;
        if !engine.pg() {
            cmd.arg("--no-defaults");
        }
        let mut child = cmd
            .arg("--version")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .ok()?;
        let mut bytes = Vec::new();
        child
            .stdout
            .take()?
            .take(1024)
            .read_to_end(&mut bytes)
            .await
            .ok()?;
        if !child.wait().await.ok()?.success() || bytes.len() == 1024 {
            return None;
        }
        String::from_utf8(bytes).ok()
    };
    let output = tokio::time::timeout(Duration::from_millis(1500), read)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    state(engine, restore, server, &output)
}

// Read-only, local and bounded. Never supply a connection string or credentials.
pub(super) async fn inspect(engine: Engine, server: &str) -> [Check; 2] {
    let (dump, restore) = tokio::join!(check(engine, false, server), check(engine, true, server));
    [dump, restore]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identify_only_numeric_versions_and_known_incompatibilities() {
        let pg = "pg_dump (PostgreSQL) 16.8 (private OS name)";
        let old = state(Engine::Postgres, false, "17.1", pg);
        assert_eq!(old.state, "older");
        assert_eq!(old.version.as_deref(), Some("16.8"));
        assert_eq!(state(Engine::Postgres, true, "17.1", pg).state, "detected");
        assert_eq!(state(Engine::Postgres, false, "9.6", pg).state, "detected");
        assert_eq!(
            state(Engine::Postgres, false, "17", "unknown 19").state,
            "unknown"
        );
        assert_eq!(
            version(false, "mysql  Ver 8.4.2 for Linux").as_deref(),
            Some("8.4.2")
        );
        let other = state(
            Engine::Mysql,
            false,
            "8.0",
            "mysqldump  Ver 10.19 Distrib 10.11.6-MariaDB",
        );
        assert_eq!(other.state, "mysql_required");
        assert_eq!(other.version.as_deref(), Some("10.11.6"));
        for invalid in ["private", "1..0", "-1", "3.0.0.12345678901234567890"] {
            assert_eq!(version(false, &format!("mysql Ver {invalid}")), None);
        }
    }
}
