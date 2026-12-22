//! Native, packaged desktop only. The assistant never runs under the
//! desktop/broker UID. There is no generic SSH, shell or administrator RPC.
pub mod registration;
#[cfg(unix)]
use nix::unistd::{Uid, User};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::WebviewWindow;
#[cfg(unix)]
use zterminal_bridge::uid;
use zterminal_bridge::{Config, Pair, Result, managed, principal};
#[cfg(windows)]
use zterminal_platform::{security, windows as disk};
use zterminal_protocol::executor::valid_name;

const LISTENER: &str = "--zterminal-managed-listener";
const INVALID: &str = "invalid_pair";
const START: &str = "bridge_start_failed";
const ACCOUNT: &str = "invalid_local_account";
static CHANGES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn home() -> Result<PathBuf> {
    principal()?;
    std::env::home_dir().ok_or("private_storage_required")
}

pub fn run_listener_if_requested() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(LISTENER)) {
        return;
    }
    let mut run = || -> Result<()> {
        let name = args
            .next()
            .and_then(|v| v.into_string().ok())
            .ok_or(INVALID)?;
        let revision = args
            .next()
            .and_then(|v| v.into_string().ok())
            .ok_or(INVALID)?;
        if args.next().is_some() || tauri::is_dev() {
            return Err(INVALID);
        }
        let base = home()?;
        let pair = Pair::open(&base, &name)?;
        if pair.revision() != revision {
            return Err("pair_changed");
        }
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| START)?;
        rt.block_on(managed::serve(pair))
    };
    std::process::exit(if run().is_ok() { 0 } else { 1 })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    name: String,
    address: String,
    port: u16,
    login: String,
    account: String,
    service_uid: zterminal_bridge::ServiceIdentity,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    name: String,
    revision: String,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    List {},
    UploadDigest {},
    Enroll { draft: Draft },
    Detail { name: String },
    Test { target: Selection },
    Start { target: Selection },
    Pause { target: Selection },
    Archive { target: Selection },
}

fn validate(d: &Draft) -> Result<()> {
    if !valid_name(&d.name)
        || !valid_name(&d.login)
        || d.login == "root"
        || d.port == 0
        || d.address.is_empty()
        || d.address.len() > 253
        || !d
            .address
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-:_".contains(&c))
        || !d.service_uid.valid()
    {
        return Err(INVALID);
    }
    #[cfg(windows)]
    if d.account.is_empty() || d.account.len() > 184 || d.account.chars().any(char::is_control) {
        return Err(ACCOUNT);
    }
    #[cfg(unix)]
    if !valid_name(&d.account) {
        return Err(ACCOUNT);
    }
    Ok(())
}

#[cfg(windows)]
struct User {
    name: String,
    sid: String,
}

#[cfg(windows)]
fn assistant(account: &str) -> Result<User> {
    let sid = security::account_sid(account).map_err(|_| ACCOUNT)?;
    if principal()? == sid {
        return Err("same_account");
    }
    Ok(User {
        name: account.to_string(),
        sid,
    })
}

#[cfg(unix)]
fn assistant(account: &str) -> Result<User> {
    let user = match account.parse::<u32>() {
        Ok(n) => User::from_uid(Uid::from_raw(n)),
        Err(_) => User::from_name(account),
    }
    .map_err(|_| ACCOUNT)?
    .ok_or(ACCOUNT)?;
    let n = user.uid.as_raw();
    if n == uid() {
        return Err("same_account");
    }
    if n == 0
        || n == u32::MAX
        || !valid_name(&user.name)
        || std::env::var("ZTERMINAL_AUTH_UID").is_ok_and(|s| s.parse::<u32>() == Ok(n))
    {
        return Err(ACCOUNT);
    }
    Ok(user)
}

pub(crate) async fn confirm(
    w: &WebviewWindow,
    title: &'static str,
    detail: String,
    button: &'static str,
) -> Result<()> {
    crate::packaged(w)?;
    #[cfg(target_os = "linux")]
    crate::owner::native_dialog(w.clone(), move |p| {
        crate::owner::access::confirm(p, &detail, title, button)
    })
    .await?;
    #[cfg(any(target_os = "macos", windows))]
    crate::terminal::quick::native::alert(w, title, detail, button, None).await?;
    crate::packaged(w)
}

fn describe(c: &Config) -> String {
    format!(
        "执行机  {}\n远程账号  {}@{} · 端口 {}\n服务  {}\n本机助手账号标识  {}\n主机指纹  {}",
        c.name, c.login, c.address, c.port, c.service_uid, c.assistant_uid, c.pin
    )
}

async fn enroll(w: &WebviewWindow, base: &Path, d: Draft) -> Result<Pair> {
    validate(&d)?;
    if Pair::names(base)?.contains(&d.name) {
        return Err("pair_already_exists");
    }
    let user = assistant(&d.account)?;
    let pin = tokio::time::timeout(
        Duration::from_secs(14),
        zterminal_bridge::inspect(&d.address, d.port),
    )
    .await
    .map_err(|_| "executor_timeout")?
    .map_err(|_| "executor_unreachable")?;
    let config = Config {
        name: d.name,
        address: d.address,
        port: d.port,
        login: d.login,
        pin,
        #[cfg(unix)]
        assistant_uid: user.uid.as_raw(),
        #[cfg(windows)]
        assistant_uid: user.sid,
        service_uid: d.service_uid,
    };
    confirm(w,"信任这台执行机并生成受限公钥？",
        format!("{}\n本机账号  {}\n\n请用执行机控制台或向管理员核实指纹。同一助手账号下的所有程序共享权限。此步骤不会自动授权目标主机。",describe(&config),user.name),"信任并生成公钥").await?;
    Pair::create(base, config)
}

fn select(base: &Path, s: &Selection) -> Result<Pair> {
    let pair = Pair::open(base, &s.name)?;
    if pair.revision() != s.revision {
        return Err("pair_changed");
    }
    Ok(pair)
}

#[cfg(windows)]
fn mcp() -> (&'static str, bool) {
    // Resolve the helper only next to this executable. No PATH lookup or
    // executable path supplied by the renderer or read from an IDE profile.
    static PATH: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    let path = PATH.get_or_init(|| {
        let exe = std::env::current_exe().ok()?;
        let path = disk::checked(&exe)
            .ok()?
            .with_file_name("zterminal-mcp.exe");
        path.to_str().map(str::to_owned)
    });
    match path {
        Some(path) => (path, security::trusted_program(Path::new(path)).is_ok()),
        None => ("zterminal-mcp.exe", false),
    }
}

// The native registration writes the verified helper path. Keep the local
// user profile paths out of the renderer's copyable example.
fn hint(command: &str) -> &str {
    if cfg!(windows) {
        "zterminal-mcp.exe"
    } else if cfg!(target_os = "linux")
        && !matches!(
            command,
            "/usr/local/bin/zterminal-mcp"
                | "/opt/zterminal/bin/zterminal-mcp"
                | "/usr/bin/zterminal-mcp"
        )
    {
        "zterminal-mcp"
    } else {
        command
    }
}

#[cfg(target_os = "linux")]
fn trusted_linux_helper(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    // Do not install a config pointing into a writable shared directory.
    // URLs, shell interpolation and IDE variable expansions are not paths.
    path.is_absolute()
        && path.file_name().is_some_and(|n| n == "zterminal-mcp")
        && path
            .to_str()
            .is_some_and(|s| !s.contains(['$', '%', '`']) && !s.chars().any(char::is_control))
        && path
            .ancestors()
            .take_while(|p| p.parent().is_some())
            .enumerate()
            .all(|(index, p)| {
                p.symlink_metadata().is_ok_and(|m| {
                    (m.uid() == 0 || m.uid() == uid())
                        && (m.mode() & 0o022) == 0
                        && if index == 0 {
                            m.is_file()
                                && m.mode() & 0o6000 == 0
                                && m.mode() & (if m.uid() == uid() { 0o100 } else { 0o001 }) != 0
                        } else {
                            m.is_dir()
                        }
                })
            })
}

#[cfg(target_os = "linux")]
fn mcp() -> (&'static str, bool) {
    static SIBLING: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    let local = SIBLING.get_or_init(|| {
        std::env::current_exe()
            .ok()?
            .with_file_name("zterminal-mcp")
            .to_str()
            .map(str::to_owned)
    });
    let standard = [
        "/usr/local/bin/zterminal-mcp",
        "/opt/zterminal/bin/zterminal-mcp",
        "/usr/bin/zterminal-mcp",
    ];
    for path in local.as_deref().into_iter().chain(standard) {
        if trusted_linux_helper(Path::new(path)) {
            return (path, true);
        }
    }
    (standard[0], false)
}

#[cfg(target_os = "macos")]
fn mcp() -> (&'static str, bool) {
    use std::os::unix::fs::MetadataExt;
    // An assistant account can run a Mac bundle installed by the desktop
    // account. Trust its sibling only in the very bundle we are running.
    let bundled_owner = |path: &str, owner: u32| {
        cfg!(target_os = "macos")
            && std::env::current_exe().is_ok_and(|exe| {
                exe == Path::new(path).with_file_name("zterminal")
                    && path.starts_with("/Applications/zterminal.app/Contents/MacOS/")
                    && exe
                        .symlink_metadata()
                        .is_ok_and(|m| m.is_file() && m.uid() == owner)
            })
    };
    let default = "/usr/local/bin/zterminal-mcp";
    for path in [
        #[cfg(target_os = "macos")]
        "/Applications/zterminal.app/Contents/MacOS/zterminal-mcp",
        default,
        "/opt/zterminal/bin/zterminal-mcp",
        "/usr/bin/zterminal-mcp",
    ] {
        if Path::new(path).symlink_metadata().is_ok_and(|m| {
            m.is_file()
                && (m.uid() == 0 || m.uid() == uid() || bundled_owner(path, m.uid()))
                && m.mode() & 0o022 == 0
                && m.mode() & 0o001 != 0
        }) {
            return (path, true);
        }
    }
    (default, false)
}

async fn upload_digest(window: WebviewWindow) -> Result<Value> {
    #[cfg(any(target_os = "macos", windows))]
    let path = crate::terminal::quick::native::choose(
        &window,
        "选择已审核的上传文件。仅计算字节数和 SHA-256。".into(),
        "计算摘要",
        false,
        false,
    )
    .await?;
    #[cfg(target_os = "linux")]
    let path = crate::owner::files::pick(window, None).await?;
    let (bytes, sha256) =
        tauri::async_runtime::spawn_blocking(move || zterminal_ipc::tasks::review_file(&path))
            .await
            .map_err(|_| "invalid_local_file")?
            .map_err(|_| "invalid_local_file")?;
    Ok(json!({"bytes":bytes,"sha256":sha256}))
}

async fn detail(pair: &Pair) -> Result<Value> {
    let c = pair.config();
    let (command, installed) = mcp();
    let running = managed::running(pair).await?;
    Ok(json!({
        "name":c.name,"address":c.address,"port":c.port,"login":c.login,"pin":c.pin,
        "assistant_uid":c.assistant_uid,"service_uid":c.service_uid,"revision":pair.revision(),
        "public_line":pair.authorized_key()?,"running":running,"broker_uid":principal()?,
        "socket":managed::socket(&c.name)?,"command":hint(command),"installed":installed
    }))
}

#[cfg(windows)]
fn windows_child(cmd: &mut tokio::process::Command) -> Result<()> {
    let system = PathBuf::from(winsafe::GetSystemDirectory().map_err(|_| START)?);
    let root = system.parent().ok_or(START)?;
    cmd.env("SystemRoot", root)
        .env("WINDIR", root)
        .env("PATH", &system)
        .current_dir(&system)
        .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    Ok(())
}

async fn launch(base: &Path, pair: &Pair) -> Result<()> {
    if managed::running(pair).await? {
        return Ok(());
    }
    let mut cmd = tokio::process::Command::new(std::env::current_exe().map_err(|_| START)?);
    cmd.args([LISTENER, &pair.config().name, &pair.revision()])
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(false);
    #[cfg(unix)]
    cmd.env("HOME", base)
        .env("PATH", "/usr/bin:/bin")
        .current_dir("/")
        .process_group(0);
    #[cfg(windows)]
    {
        windows_child(&mut cmd)?;
        cmd.env("USERPROFILE", base).current_dir(base);
    }
    let mut child = cmd.spawn().map_err(|_| START)?;
    for _ in 0..80 {
        if managed::running(pair).await? {
            tauri::async_runtime::spawn(async move {
                let _ = child.wait().await;
            });
            return Ok(());
        }
        if child.try_wait().map_err(|_| START)?.is_some() {
            return Err(START);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let _ = child.kill().await;
    Err(START)
}

#[tauri::command]
pub async fn executor_settings(window: WebviewWindow, request: Request) -> Result<Value> {
    crate::packaged(&window)?;
    let _exclusive = CHANGES.try_lock().map_err(|_| "executor_busy")?;
    let base = home()?;
    let pair = match request {
        Request::UploadDigest {} => return upload_digest(window).await,
        Request::List {} => return Ok(json!({"names":Pair::names(&base)?,"uid":principal()?})),
        Request::Enroll { draft } => enroll(&window, &base, draft).await?,
        Request::Detail { name } => Pair::open(&base, &name)?,
        Request::Pause { target } => {
            let pair = select(&base, &target)?;
            confirm(
                &window,
                "暂停本机代理？",
                format!(
                    "{}\n\n助手将无法通过此代理发起新任务。已在执行机受理的任务仍会继续。",
                    describe(pair.config())
                ),
                "暂停代理",
            )
            .await?;
            managed::stop(&pair).await?;
            pair
        }
        Request::Archive { target } => {
            let pair = select(&base, &target)?;
            confirm(&window,"停用本机配对？",format!("{}\n\n本机托管代理将停止，加密记录将移入私有归档。单独指定 --socket 的代理需另行停止。请执行机管理员移除受限公钥并撤销不再使用的授权。",describe(pair.config())),"停用并归档").await?;
            managed::stop(&pair).await?;
            pair.archive(&base)?;
            return Ok(json!({"archived":true}));
        }
        Request::Test { ref target } | Request::Start { ref target } => {
            let pair = select(&base, target)?;
            let start = matches!(request, Request::Start { .. });
            if start {
                let user = assistant(&pair.config().assistant_uid.to_string())?;
                confirm(&window,"允许助手账号使用此代理？",
                    format!("{}\n本机账号  {}\n\n连接测试通过后，代理将在桌面退出后继续运行。该账号下的程序可按执行机当前及后续授权操作。可在设置中暂停。",describe(pair.config()),user.name),"验证并启动").await?;
            }
            let hosts = pair.permissions().await?;
            crate::packaged(&window)?;
            if start {
                launch(&base, &pair).await?;
            }
            let mut result = detail(&pair).await?;
            result["hosts"] = json!(hosts);
            return Ok(result);
        }
    };
    detail(&pair).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_native_code_selects_pin_executable_and_socket() {
        assert!(
            serde_json::from_value::<Request>(json!({"op":"upload_digest","path":"x"})).is_err()
        );
        let mut draft = json!({"name":"lab","address":"server.invalid","port":22,"login":"agent","service_uid":1101,"account":"operator"});
        let parse = |v: Value| serde_json::from_value::<Request>(json!({"op":"enroll","draft":v}));
        assert!(parse(draft.clone()).is_ok());
        for key in [
            "pin", "socket", "secret", "program", "home", "command", "uid",
        ] {
            draft[key] = json!("forge");
            assert!(parse(draft.clone()).is_err());
            draft.as_object_mut().unwrap().remove(key);
        }
        for (key, value) in [
            ("name", "../a"),
            ("login", "root"),
            ("account", "aid\nx"),
            ("address", "host:22/x"),
        ] {
            let mut altered = draft.clone();
            altered[key] = json!(value);
            assert!(validate(&serde_json::from_value(altered).unwrap()).is_err());
        }
        assert!(assistant(&principal().unwrap().to_string()).is_err());
        assert!(assistant("0").is_err());
    }
}
