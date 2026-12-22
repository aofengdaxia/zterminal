//! Only a maintainer can set these literals when creating a grant. The
//! assistant always references a scope and can never replace its arguments.
use super::authorized_path;
use zterminal_protocol::tasks::Rule;

fn literal(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value.trim() == value
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || " -_./:+=,@%".contains(c))
        && !crate::manuals::sensitive(value)
}

pub fn approved_command(rule: &Rule) -> Option<String> {
    let Rule::Check { program, args, cwd } = rule else {
        return None;
    };
    if !authorized_path(program)
        || !program
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/_.-".contains(&b))
        || args.len() > 16
        || args.iter().any(|s| !literal(s))
        || args.iter().map(String::len).sum::<usize>() > 1024
    {
        return None;
    }
    let mut command = String::new();
    if let Some(directory) = cwd {
        if directory != "/" && (!authorized_path(directory) || !literal(directory)) {
            return None;
        }
        command.push_str("cd '");
        command.push_str(directory);
        command.push_str("' && exec ");
    }
    // Preserve the exact bare request for existing forced-command hosts.
    command.push_str(program);
    for arg in args {
        command.push_str(" '");
        command.push_str(arg);
        command.push('\'');
    }
    Some(command)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixed(args: &[&str], cwd: Option<&str>) -> Rule {
        Rule::Check {
            program: "/usr/local/bin/inspect".into(),
            args: args.iter().map(|s| s.to_string()).collect(),
            cwd: cwd.map(str::to_string),
        }
    }

    #[test]
    fn old_grants_and_fixed_argv_use_exact_literals_only() {
        let old: Rule =
            serde_json::from_str(r#"{"kind":"check","program":"/usr/bin/df"}"#).unwrap();
        assert_eq!(approved_command(&old).as_deref(), Some("/usr/bin/df"));
        assert_eq!(
            serde_json::to_value(&old).unwrap(),
            serde_json::json!({"kind":"check","program":"/usr/bin/df"})
        );
        assert_eq!(
            approved_command(&fixed(&["--name", "站点 1", "-h"], Some("/srv/站点 A"))).unwrap(),
            "cd '/srv/站点 A' && exec /usr/local/bin/inspect '--name' '站点 1' '-h'"
        );
        assert_eq!(
            approved_command(&fixed(&["--all"], None)).unwrap(),
            "/usr/local/bin/inspect '--all'"
        );
        for arg in [
            "",
            "  ",
            "'",
            "a\nb",
            "-q;id",
            "$(date)",
            "a|b",
            "*",
            "$HOME",
            "--token=abc",
            "--password",
            "<input",
            "one\u{202e}two",
        ] {
            assert!(approved_command(&fixed(&[arg], None)).is_none(), "{arg:?}");
        }
        for dir in [
            "./here",
            "/tmp/../srv",
            "/srv/''",
            "/etc/.ssh",
            "/srv/; id",
            "/tmp//a",
        ] {
            assert!(approved_command(&fixed(&[], Some(dir))).is_none());
        }
        assert!(approved_command(&fixed(&["a"; 17], None)).is_none());
        assert!(approved_command(&fixed(&[&"x".repeat(257)], None)).is_none());
    }
}
