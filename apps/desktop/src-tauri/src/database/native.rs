use super::{Result, profiles::Profile};
use std::path::PathBuf;
use tauri::WebviewWindow;
use zeroize::Zeroizing;

fn translate(e: &str) -> String {
    if e == "cancelled" {
        "已取消操作。"
    } else {
        "无法打开系统窗口。"
    }
    .into()
}
async fn dialog(
    window: &WebviewWindow,
    title: &'static str,
    detail: String,
    accept: &'static str,
    password: bool,
) -> Result<Zeroizing<String>> {
    crate::packaged(window)?;
    #[cfg(target_os = "macos")]
    let answer = crate::terminal::quick::native::alert(
        window,
        title,
        detail,
        accept,
        password.then_some("数据库密码"),
    )
    .await;
    #[cfg(target_os = "linux")]
    let answer = crate::owner::native_dialog(window.clone(), move |parent| {
        use gtk::{ResponseType, prelude::*};
        let dialog = gtk::Dialog::with_buttons(
            Some(title),
            Some(parent),
            gtk::DialogFlags::MODAL | gtk::DialogFlags::DESTROY_WITH_PARENT,
            &[
                ("取消", ResponseType::Cancel),
                (accept, ResponseType::Accept),
            ],
        );
        dialog.set_default_response(if password {
            ResponseType::Accept
        } else {
            ResponseType::Cancel
        });
        let area = dialog.content_area();
        area.set_border_width(18);
        area.set_spacing(10);
        let label = gtk::Label::new(Some(&detail));
        label.set_line_wrap(true);
        label.set_max_width_chars(72);
        area.add(&label);
        let field = gtk::Entry::new();
        if password {
            field.set_visibility(false);
            field.set_activates_default(true);
            field.set_input_purpose(gtk::InputPurpose::Password);
            field.set_placeholder_text(Some("数据库密码"));
            area.add(&field);
        }
        dialog.show_all();
        if password {
            field.grab_focus();
        }
        let accepted = dialog.run() == ResponseType::Accept;
        let value = Zeroizing::new(field.text().to_string());
        field.set_text("");
        dialog.close();
        if accepted {
            Ok(value)
        } else {
            Err("cancelled")
        }
    })
    .await;
    crate::packaged(window)?;
    answer.map_err(translate)
}
// Resolve the route again in the trusted process. A loopback database
// endpoint can refer to different servers depending on the SSH host.
pub(super) fn route(_window: &WebviewWindow, profile: &Profile) -> Result<String> {
    #[cfg(target_os = "macos")]
    if let Some(ref ssh) = profile.tunnel {
        let host = crate::terminal::quick::bridge::database_host_label(
            _window,
            &zterminal_protocol::terminal::Target {
                host_id: ssh.host_id.clone(),
                revision: ssh.revision.clone(),
            },
        )
        .map_err(|_| "SSH 主机已变更或移除，请重新选择隧道。")?;
        return Ok(format!("SSH 隧道 · {host}"));
    }
    Ok(if profile.custom_ca {
        "校验 TLS 证书及主机名，额外信任所选 CA"
    } else if profile.tls {
        "校验 TLS 证书及主机名"
    } else {
        "未启用 TLS，仅限可信网络"
    }
    .into())
}
pub(super) fn saved_description(window: &WebviewWindow, profile: &Profile) -> String {
    let method = route(window, profile).unwrap_or_else(|_| "SSH 主机已变更或移除".into());
    format!("{}\n{method}", profile.display())
}

pub async fn password(
    window: &WebviewWindow,
    profile: &Profile,
    test: bool,
    storage: &str,
) -> Result<String> {
    let mut value = dialog(
        window,
        if test {
            "测试数据库连接"
        } else {
            "连接数据库"
        },
        format!(
            "{}\n{}\n{}",
            profile.display(),
            route(window, profile)?,
            storage
        ),
        if test { "测试" } else { "连接" },
        true,
    )
    .await?;
    if value.contains(['\n', '\r', '\0']) || value.len() > 4096 {
        return Err("密码过长或包含不支持的控制字符。".into());
    }
    Ok(std::mem::take(&mut *value))
}
pub async fn confirm(
    w: &WebviewWindow,
    title: &'static str,
    detail: String,
    accept: &'static str,
) -> Result<()> {
    dialog(w, title, detail, accept, false).await.map(|_| ())
}
pub async fn choose(w: &WebviewWindow, title: String, folder: bool) -> Result<PathBuf> {
    crate::packaged(w)?;
    #[cfg(target_os = "macos")]
    let result = crate::terminal::quick::native::choose(
        w,
        title,
        if folder {
            "保存到此处"
        } else {
            "选择文件"
        },
        folder,
        false,
    )
    .await;
    #[cfg(target_os = "linux")]
    let result = crate::owner::native_dialog(w.clone(), move |parent| {
        use gtk::{FileChooserAction, FileChooserDialog, ResponseType, prelude::*};
        let dialog = FileChooserDialog::with_buttons(
            Some(&title),
            Some(parent),
            if folder {
                FileChooserAction::SelectFolder
            } else {
                FileChooserAction::Open
            },
            &[
                ("取消", ResponseType::Cancel),
                ("选择", ResponseType::Accept),
            ],
        );
        dialog.set_local_only(true);
        let path = (dialog.run() == ResponseType::Accept)
            .then(|| dialog.filename())
            .flatten();
        dialog.close();
        path.ok_or("cancelled")
    })
    .await;
    crate::packaged(w)?;
    result.map_err(translate)
}
