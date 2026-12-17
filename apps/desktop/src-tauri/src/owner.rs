//! Owner administration runs only in the bundled Linux app. The WebView can
//! request a native prompt, but never supplies a local path or observes secret bytes.
pub mod access;
use gtk::{Dialog, DialogFlags, ResponseType, prelude::*};
use std::{fs::OpenOptions, io::Read, os::unix::fs::OpenOptionsExt, sync::Mutex};
use tauri::{State, WebviewWindow};
use zeroize::Zeroizing;
use zterminal_ipc::owner::OwnerClient;
use zterminal_protocol::owner::{MAX_SECRET, Method, OwnerReply, OwnerRequest, SavedHost};

#[derive(Default)]
pub struct Pending(Mutex<Option<(String, SavedHost)>>);

fn client(window: &WebviewWindow) -> Result<OwnerClient, &'static str> {
    let url = window.url().map_err(|_| "owner_disabled")?;
    if window.label() != "main" || url.scheme() != "tauri" || url.host_str() != Some("localhost") {
        return Err("owner_disabled");
    }
    OwnerClient::configured().map_err(|_| "owner_disabled")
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
    let reply = client(&window)?
        .call(request, &[])
        .await
        .map_err(|_| "owner_unavailable")?;
    if let OwnerReply::Challenge { host, token } = &reply {
        *state.0.lock().map_err(|_| "owner_unavailable")? = Some((token.clone(), host.clone()));
    }
    Ok(reply)
}

type Secret = Zeroizing<Vec<u8>>;
fn prompt(parent: &gtk::ApplicationWindow, host: &SavedHost) -> Result<Secret, &'static str> {
    let dialog = Dialog::with_buttons(
        Some("确认 SSH 主机并登录"),
        Some(parent),
        DialogFlags::MODAL | DialogFlags::DESTROY_WITH_PARENT,
        &[
            ("取消", ResponseType::Cancel),
            ("测试并保存", ResponseType::Accept),
        ],
    );
    dialog.set_default_response(ResponseType::Cancel);
    let area = dialog.content_area();
    area.set_spacing(12);
    area.set_border_width(18);
    let p = &host.profile;
    let details = gtk::Label::new(Some(&format!(
        "{}  ·  {}\n{}@{}  ·  端口 {}\n请从可信渠道核对下方指纹后再继续。\n{}",
        p.alias, p.environment, p.login, p.address, p.port, host.fingerprint
    )));
    details.set_selectable(true);
    details.set_xalign(0.);
    details.set_max_width_chars(72);
    details.set_line_wrap(true);
    area.add(&details);
    let password = gtk::Entry::new();
    let file =
        gtk::FileChooserButton::new("选择 OpenSSH Ed25519 私钥", gtk::FileChooserAction::Open);
    match p.method {
        Method::Password => {
            password.set_visibility(false);
            password.set_input_purpose(gtk::InputPurpose::Password);
            password.set_placeholder_text(Some("SSH 登录密码"));
            area.add(&password);
        }
        Method::Ed25519 => {
            file.set_local_only(true);
            area.add(&gtk::Label::new(Some("选择未加密的 OpenSSH Ed25519 私钥")));
            area.add(&file);
        }
    }
    dialog.show_all();
    let accepted = dialog.run() == ResponseType::Accept;
    let path = file.filename();
    let mut secret = Secret::new(password.text().as_bytes().to_vec());
    password.set_text("");
    dialog.close();
    if !accepted {
        return Err("cancelled");
    }
    if p.method == Method::Ed25519 {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path.ok_or("invalid_credential")?)
            .map_err(|_| "invalid_credential")?;
        if !file
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() <= MAX_SECRET as u64)
        {
            return Err("invalid_credential");
        }
        secret.reserve_exact(MAX_SECRET + 1);
        file.take(MAX_SECRET as u64 + 1)
            .read_to_end(&mut secret)
            .map_err(|_| "invalid_credential")?;
    }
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
) -> Result<OwnerReply, &'static str> {
    let client = client(&window)?;
    let (_, host) = state
        .0
        .lock()
        .map_err(|_| "owner_unavailable")?
        .take()
        .filter(|(stored, _)| stored == &token)
        .ok_or("confirmation_expired")?;
    let fingerprint = host.fingerprint.clone();
    let secret = native_dialog(window, move |parent| prompt(parent, &host)).await?;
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

async fn native_dialog<T: Send + 'static>(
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
