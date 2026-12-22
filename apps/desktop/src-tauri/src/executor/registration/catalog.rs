//! Fixed user-level destinations. No project files, recursive scans, shell
//! startup scripts or caller-supplied paths. Never execute a detected client.
use super::format::Format::{self, *};
use std::path::Path;

pub(super) struct Client {
    pub id: &'static str,
    pub name: &'static str,
    pub path: String,
    pub format: Format,
    pub detected: bool,
}

#[cfg(target_os = "macos")]
const SUPPORT: &str = "Library/Application Support";
#[cfg(target_os = "linux")]
const SUPPORT: &str = ".config";

#[cfg(windows)]
const SUPPORT: &str = "AppData/Roaming";

#[cfg(windows)]
fn executable(home: &Path, command: &str) -> bool {
    [
        ".local/bin",
        "AppData/Roaming/npm",
        ".cargo/bin",
        "AppData/Local/Microsoft/WindowsApps",
    ]
    .iter()
    .any(|dir| {
        ["exe", "cmd"]
            .iter()
            .any(|ext| home.join(dir).join(format!("{command}.{ext}")).is_file())
    })
}

#[cfg(unix)]
fn executable(home: &Path, command: &str) -> bool {
    use std::os::unix::fs::PermissionsExt;
    [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/snap/bin",
        ".local/bin",
        ".npm-global/bin",
        ".cargo/bin",
    ]
    .iter()
    .any(|bin| {
        home.join(bin)
            .join(command)
            .metadata()
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    })
}

fn application(home: &Path, app: &str) -> bool {
    if home.join(SUPPORT).join(app).is_dir() {
        return true;
    }
    #[cfg(windows)]
    {
        let label = if app == "Code" {
            "Microsoft VS Code"
        } else {
            app
        };
        if home.join("AppData/Local/Programs").join(label).is_dir()
            || std::env::var_os("ProgramFiles").is_some_and(|p| Path::new(&p).join(label).is_dir())
        {
            return true;
        }
    }
    cfg!(target_os = "macos")
        && ["/Applications", "Applications"]
            .iter()
            .any(|dir| home.join(dir).join(format!("{app}.app")).is_dir())
}

pub(super) fn catalog(home: &Path) -> Vec<Client> {
    let profile = |path: &str| home.join(path).exists();
    let user = |app: &str| format!("{SUPPORT}/{app}/User/mcp.json");
    let mut items = Vec::new();
    let mut add = |id, name, path: String, format, detected: bool| {
        let detected = detected || profile(&path);
        items.push(Client {
            id,
            name,
            path,
            format,
            detected,
        });
    };
    add(
        "codex",
        "Codex",
        ".codex/config.toml".into(),
        Codex,
        profile(".codex") || application(home, "Codex") || executable(home, "codex"),
    );
    add(
        "claude",
        "Claude Code",
        ".claude.json".into(),
        Claude,
        profile(".claude") || executable(home, "claude"),
    );
    add(
        "cursor",
        "Cursor",
        ".cursor/mcp.json".into(),
        Jsonc,
        profile(".cursor") || application(home, "Cursor") || executable(home, "cursor"),
    );
    // The CLI uses settings.json. Prefer an existing IDE-specific MCP file
    // when present; don't populate two competing profiles for the same app.
    let qoder = [user("Qoder"), ".qoder/mcp.json".into()]
        .into_iter()
        .find(|s| profile(s))
        .unwrap_or_else(|| ".qoder/settings.json".into());
    add(
        "qoder",
        "Qoder",
        qoder,
        Jsonc,
        profile(".qoder")
            || application(home, "Qoder")
            || executable(home, "qoder")
            || executable(home, "qodercli"),
    );
    add(
        "trae",
        "TRAE",
        user("Trae"),
        Jsonc,
        application(home, "Trae") || profile(".trae") || executable(home, "trae"),
    );
    add(
        "trae_cn",
        "TRAE CN",
        user("Trae CN"),
        Jsonc,
        application(home, "Trae CN") || profile(".trae-cn") || executable(home, "trae-cn"),
    );
    add(
        "windsurf",
        "Windsurf",
        ".codeium/windsurf/mcp_config.json".into(),
        Json,
        profile(".codeium/windsurf")
            || profile(".windsurf")
            || application(home, "Windsurf")
            || executable(home, "windsurf"),
    );
    let current = ".gemini/config/mcp_config.json";
    let previous = ".gemini/antigravity/mcp_config.json";
    let antigravity = if profile(previous) && !profile(current) {
        previous
    } else {
        current
    };
    add(
        "antigravity",
        "Antigravity",
        antigravity.into(),
        Json,
        application(home, "Antigravity")
            || application(home, "Antigravity IDE")
            || profile(".gemini/antigravity")
            || profile(".antigravity")
            || executable(home, "antigravity")
            || executable(home, "agy"),
    );
    add(
        "vscode",
        "VS Code",
        user("Code"),
        VsCode,
        application(home, "Code")
            || (cfg!(target_os = "macos") && application(home, "Visual Studio Code"))
            || executable(home, "code"),
    );
    add(
        "gemini",
        "Gemini CLI",
        ".gemini/settings.json".into(),
        Json,
        executable(home, "gemini"),
    );
    if cfg!(any(target_os = "macos", windows)) {
        add(
            "desktop",
            "Claude Desktop",
            format!("{SUPPORT}/Claude/claude_desktop_config.json"),
            Json,
            application(home, "Claude"),
        );
    }
    items
}
