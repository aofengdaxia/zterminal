//! Shared positive list for history and manual source selection.
pub fn plain(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    value.len() <= 512
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || " /._~-".contains(c))
        && !value.split([' ', '/']).any(|s| s.len() > 40)
        && ![
            "secret",
            "passwd",
            "password",
            "credential",
            "key",
            "token",
            "auth",
            ".env",
            ".ssh",
            ".aws",
            ".pem",
            "cookie",
            "private",
            "bearer",
            "sk-",
            "ghp_",
        ]
        .iter()
        .any(|s| lower.contains(s))
}

// Positive list. In particular, unknown programs, positional values to echo,
// arbitrary environment assignments, URLs and authentication switches never
// become reusable commands. Never persist the unfiltered source line.
pub fn project(line: &str) -> String {
    let mut words = line.split_whitespace();
    let Some(program) = words.next() else {
        return "…".into();
    };
    let allowed = match program {
        "pwd" | "whoami" | "id" | "uptime" | "date" | "hostname" | "true" | "false" | "clear"
        | "history" | "top" | "exit" | "reset" => words.next().is_none(),
        "ls" | "cd" | "du" | "cat" | "tail" | "head" | "less" | "stat" | "wc" => words.all(|a| {
            matches!(
                a,
                "-a" | "-l"
                    | "-h"
                    | "-lh"
                    | "-la"
                    | "-al"
                    | "-lah"
                    | "-alh"
                    | "-sh"
                    | "-f"
                    | "-n"
                    | "-r"
                    | "-t"
                    | "--"
                    | "-ltr"
            ) || a.starts_with('/')
                || a.starts_with("./")
                || a.starts_with("~/")
                || matches!(a, "." | ".." | "~")
        }),
        "df" => words.all(|a| {
            matches!(
                a,
                "-h" | "-H"
                    | "-i"
                    | "-hi"
                    | "-ih"
                    | "-k"
                    | "-T"
                    | "-hT"
                    | "-a"
                    | "--"
                    | "."
                    | ".."
                    | "~"
                    | "/"
                    | "/tmp"
                    | "/var"
                    | "/var/log"
                    | "/home"
                    | "/data"
                    | "/usr"
                    | "/opt"
                    | "/srv"
                    | "/mnt"
            )
        }),
        "uname" | "free" | "ps" | "ip" | "stty" | "ss" | "lsblk" | "sleep" => words.all(|a| {
            matches!(
                a,
                "-a" | "-h"
                    | "-r"
                    | "-m"
                    | "-ef"
                    | "-ah"
                    | "-hs"
                    | "-b"
                    | "-g"
                    | "-w"
                    | "-t"
                    | "-u"
                    | "route"
                    | "show"
                    | "link"
                    | "-lnt"
                    | "-tunlp"
                    | "-tuln"
                    | "aux"
                    | "addr"
                    | "a"
                    | "size"
                    | "-tulpn"
                    | "-lntp"
                    | "-f"
            ) || (a.len() <= 5 && a.bytes().all(|c| c.is_ascii_digit()))
        }),
        "vm_stat" | "ifconfig" | "sw_vers" | "nproc" | "arch" => words.next().is_none(),
        "docker"
            if matches!(
                line,
                "docker compose up -d"
                    | "docker compose pull"
                    | "docker compose build"
                    | "docker compose restart"
                    | "docker compose config -q"
            ) =>
        {
            true
        }
        "git" if line == "git pull --ff-only" => true,
        "docker" | "git" | "systemctl" | "kubectl" => words.all(|a| {
            matches!(
                a,
                "compose"
                    | "ps"
                    | "images"
                    | "version"
                    | "status"
                    | "log"
                    | "diff"
                    | "branch"
                    | "get"
                    | "pods"
                    | "nodes"
                    | "--version"
                    | "--oneline"
                    | "-a"
                    | "-s"
                    | "--no-pager"
                    | "list-units"
            )
        }),
        "echo" | "printf" | "export" | "curl" | "ssh" | "scp" | "mysql" | "psql" | "sudo"
        | "vim" | "vi" | "read" | "python" | "java" | "bash" | "env" | "tmux" | "grep" => false,
        _ => return "…".into(),
    };
    if allowed && plain(line) {
        line.to_owned()
    } else {
        format!("{program} …")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sensitive_and_unknown_values_are_never_reusable() {
        for line in [
            "echo hello",
            "sudo -S something",
            "export NAME=value",
            "curl -H something",
            "mysql -pSomething",
            "psql postgres://host",
            "df -h /private",
            "df -h /var/log/api_token",
            "df -h /;pwd",
            "df -h /tmp/customer",
            "ls ~/.ssh",
            "cat /tmp/auth.pem",
            "ls /tmp/a;pwd",
            "ls -l\npwd",
            "pwd\u{1b}[2J",
            "git -c a=b",
            "docker login",
            "cat /tmp/api_TOKEN",
            "cd /tmp/\u{202e}",
            "unknown",
        ] {
            let projected = project(line);
            assert!(projected.ends_with("…"));
            assert_eq!(project(&projected), projected);
        }
        for line in [
            "pwd",
            "df -h /",
            "df -hi /var/log",
            "ip route show",
            "ss -tunlp",
            "vm_stat",
            "ls -la",
            "uname -a",
            "git status",
            "cd /tmp/配置",
            "docker compose ps",
        ] {
            assert_eq!(project(line), line);
        }
    }
}
