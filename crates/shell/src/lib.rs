//! Fixed, opt-in Bash integration shared by the desktop PTY and SSH adapter.
//! The only substitution is a per-session marker encoded as hex. No commands,
//! paths or credentials from the renderer are interpolated into the launcher.

pub fn tag(bytes: [u8; 16]) -> String {
    format!("{:032x}", u128::from_be_bytes(bytes))
}

pub fn bash(bytes: [u8; 16]) -> String {
    // Keep the Bash history protocol (633) separate from diagnostic
    // metadata (635), so no real directory enters the diagnostic parser.
    let rc = include_str!("bash.sh")
        .replace(
            "@ENVIRONMENT@",
            &include_str!("environment.bash").replace("]633;", "]635;"),
        )
        .replace("@TAG@", &tag(bytes));
    launch(&rc)
}

/// Fixed, in-memory startup code. PowerShell still loads the user's normal
/// profile. Do not change policy, bind keys or install any modules.
pub fn powershell(bytes: [u8; 16]) -> String {
    include_str!("prompt.ps1").replace("@TAG@", &tag(bytes))
}

/// An explicit, interactive SSH Bash with environment and status markers.
/// Only a native random tag can be interpolated. No user input goes here.
pub fn diagnostic_bash(bytes: [u8; 16]) -> String {
    let rc = include_str!("diagnostic.bash")
        .replace("@ENVIRONMENT@", include_str!("environment.bash"))
        .replace("@TAG@", &tag(bytes));
    let bash = launch(&rc);
    format!(r#"if [ -x /bin/bash ]; then {bash}; else exec "$SHELL" -l; fi"#)
}

fn launch(rc: &str) -> String {
    // Feed --rcfile from a pipe, never write a remote startup file. The outer
    // launcher also works when the SSH login shell is /bin/sh.
    format!(
        r#"exec /bin/bash -c 'exec /bin/bash --rcfile <(printf "%s\n" "$1") -i' zterminal '{}'"#,
        rc.replace('\'', "'\\''")
    )
}
