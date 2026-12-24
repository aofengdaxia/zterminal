//! Owner administration runs only in the bundled app. The WebView can
//! request a native prompt, but never supplies a local path or observes secret bytes.
pub mod access;
pub mod binding;
pub mod files;
use crate::packaged;
#[cfg(unix)]
use gtk::{Dialog, DialogFlags, ResponseType, prelude::*};
use std::sync::Mutex;
use tauri::{State, WebviewWindow};
use zeroize::Zeroizing;
use zterminal_ipc::owner::OwnerClient;
use zterminal_protocol::owner::{MAX_SECRET, Method, OwnerReply, OwnerRequest, SavedHost};

#[derive(Default)]
pub struct Pending(Mutex<Option<Challenge>>);
struct Challenge {
    token: String,
    host: SavedHost,
    affected: Vec<String>,
}

fn rotation_notice(affected: &[String]) -> String {
    if affected.is_empty() {
        return String::new();
    }
    let names = affected
        .iter()
        .take(6)
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join("、");
    let more = if affected.len() > 6 { "…" } else { "" };
    format!(
        "\n\n保存后会撤销 {} 项现有授权并断开相关会话。需要重新授权。\n{}{}",
        affected.len(),
        names,
        more
    )
}

pub(crate) fn client(window: &WebviewWindow) -> Result<OwnerClient, &'static str> {
    packaged(window)?;
    binding::client(window)
}

#[tauri::command]
pub async fn manage_hosts(
    window: WebviewWindow,
    state: State<'_, Pending>,
    request: OwnerRequest,
) -> Result<OwnerReply, &'static str> {
    if !matches!(
        request,
        OwnerRequest::List
            | OwnerRequest::Directory { .. }
            | OwnerRequest::Audit { .. }
            | OwnerRequest::Tasks {}
            | OwnerRequest::TaskOutput { .. }
            | OwnerRequest::StopTask { .. }
            | OwnerRequest::Archive {}
            | OwnerRequest::Inspect { .. }
            | OwnerRequest::Test { .. }
            | OwnerRequest::Delete { .. }
    ) {
        return Err("access_denied");
    }
    let folder = match &request {
        OwnerRequest::Directory {
            target,
            path: None,
            after: None,
        } => Some(target.host_id.clone()),
        _ => None,
    };
    let mut reply = client(&window)?
        .call(request, &[])
        .await
        .map_err(|_| "owner_unavailable")?;
    if let OwnerReply::Hosts { hosts } = &mut reply {
        crate::recent::first(&window, hosts, |host| &host.id);
    }
    if let Some(id) = folder
        && matches!(reply, OwnerReply::Directory { .. })
    {
        crate::recent::connected(&window, &id);
    }
    if let OwnerReply::Challenge {
        host,
        token,
        affected,
    } = &reply
    {
        *state.0.lock().map_err(|_| "owner_unavailable")? = Some(Challenge {
            token: token.clone(),
            host: host.clone(),
            affected: affected.clone(),
        });
    }
    Ok(reply)
}

type Secret = Zeroizing<Vec<u8>>;
#[cfg(unix)]
fn prompt(
    parent: &gtk::ApplicationWindow,
    host: &SavedHost,
    affected: &[String],
    password: Option<Secret>,
) -> Result<Secret, &'static str> {
    let dialog = Dialog::with_buttons(
        Some("信任这台服务器吗？"),
        Some(parent),
        DialogFlags::MODAL | DialogFlags::DESTROY_WITH_PARENT,
        &[
            ("取消", ResponseType::Cancel),
            ("信任并验证登录", ResponseType::Accept),
        ],
    );
    dialog.set_default_response(ResponseType::Cancel);
    let area = dialog.content_area();
    area.set_spacing(12);
    area.set_border_width(18);
    let p = &host.profile;
    let details = gtk::Label::new(Some(&format!(
        "{}  ·  {}\n{}@{}  ·  端口 {}\n请向管理员确认下面的服务器指纹。信任后会记住这台服务器的身份，连接时自动检查。\n{}{}",
        p.alias,
        p.environment,
        p.login,
        p.address,
        p.port,
        host.fingerprint,
        rotation_notice(affected)
    )));
    details.set_selectable(true);
    details.set_xalign(0.);
    details.set_max_width_chars(72);
    details.set_line_wrap(true);
    area.add(&details);
    let file =
        gtk::FileChooserButton::new("选择 OpenSSH Ed25519 私钥", gtk::FileChooserAction::Open);
    if p.method == Method::Ed25519 {
        file.set_local_only(true);
        area.add(&gtk::Label::new(Some("选择未加密的 OpenSSH Ed25519 私钥")));
        area.add(&file);
    }
    dialog.show_all();
    let accepted = dialog.run() == ResponseType::Accept;
    let path = file.filename();
    dialog.close();
    if !accepted {
        return Err("cancelled");
    }
    let secret = match p.method {
        Method::Ed25519 => zterminal_ipc::owner::read_owner_key(&path.ok_or("invalid_credential")?)
            .map_err(|_| "invalid_credential")?,
        Method::Password => password.ok_or("invalid_credential")?,
    };
    if secret.is_empty() || secret.len() > MAX_SECRET {
        return Err("invalid_credential");
    }
    Ok(secret)
}

#[tauri::command]
pub async fn confirm_host(
    window: WebviewWindow,
    state: State<'_, Pending>,
    token: String,
    field: Option<String>,
) -> Result<OwnerReply, &'static str> {
    let client = client(&window)?;
    let pending = state
        .0
        .lock()
        .map_err(|_| "owner_unavailable")?
        .take()
        .filter(|pending| pending.token == token)
        .ok_or("confirmation_expired")?;
    let fingerprint = pending.host.fingerprint.clone();
    let password = match (pending.host.profile.method, field) {
        (Method::Password, Some(id)) => {
            Some(crate::terminal::quick::password::managed(&window, id).await?)
        }
        (Method::Ed25519, None) => None,
        _ => return Err("invalid_credential"),
    };
    let secret = native_dialog(window, move |parent| {
        prompt(parent, &pending.host, &pending.affected, password)
    })
    .await?;
    let request = OwnerRequest::Confirm {
        token,
        fingerprint,
        length: secret.len(),
    };
    client
        .call(request, &secret)
        .await
        .map_err(|_| "owner_unavailable")
}

#[cfg(unix)]
pub(crate) async fn native_dialog<T: Send + 'static>(
    window: WebviewWindow,
    show: impl FnOnce(&gtk::ApplicationWindow) -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let native = window.clone();
    window
        .run_on_main_thread(move || {
            let result = native
                .gtk_window()
                .map_err(|_| "owner_unavailable")
                .and_then(|parent| show(&parent));
            let _ = sender.try_send(result);
        })
        .map_err(|_| "owner_unavailable")?;
    receiver.recv().await.ok_or("cancelled")?
}

#[cfg(windows)]
fn prompt(
    parent: &WebviewWindow,
    host: &SavedHost,
    affected: &[String],
    password: Option<Secret>,
) -> Result<Secret, &'static str> {
    use crate::terminal::quick::native;
    let p = &host.profile;
    let details = format!(
        "受管主机  {:?} · {:?}\n{}@{} · 端口 {}\n\n请与服务器控制台或管理员提供的指纹核对。信任后会自动检查服务器身份。\n{}{}",
        p.alias,
        p.environment,
        p.login,
        p.address,
        p.port,
        host.fingerprint,
        rotation_notice(affected)
    );
    let bytes = match p.method {
        Method::Password => {
            native::prompt("信任这台服务器吗？", &details, "信任并验证登录", None)?;
            password.ok_or("invalid_credential")?
        }
        Method::Ed25519 => {
            native::prompt("信任这台服务器吗？", &details, "信任并选择私钥", None)?;
            let path = rfd::FileDialog::new()
                .set_parent(parent)
                .set_title("选择未加密的 OpenSSH Ed25519 私钥")
                .pick_file()
                .ok_or("cancelled")?;
            zterminal_ipc::owner::read_owner_key(&path).map_err(|_| "invalid_credential")?
        }
    };
    if bytes.is_empty() || bytes.len() > MAX_SECRET {
        return Err("invalid_credential");
    }
    Ok(bytes)
}

#[cfg(windows)]
pub(crate) async fn native_dialog<T: Send + 'static>(
    window: WebviewWindow,
    show: impl FnOnce(&WebviewWindow) -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    packaged(&window)?;
    let parent = window.clone();
    let answer = tauri::async_runtime::spawn_blocking(move || show(&parent))
        .await
        .map_err(|_| "owner_unavailable")??;
    packaged(&window)?;
    Ok(answer)
}
