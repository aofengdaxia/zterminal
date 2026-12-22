use super::Result;
use crate::{owner::native_dialog, packaged};
use gtk::{DialogFlags, FileChooserAction, FileChooserDialog, ResponseType, prelude::*};
use std::path::PathBuf;
use tauri::WebviewWindow;
use zeroize::Zeroizing;

pub(crate) async fn alert(
    window: &WebviewWindow,
    title: &'static str,
    body: String,
    button: &'static str,
    placeholder: Option<&'static str>,
) -> Result<Zeroizing<String>> {
    form(window, title, body, button, placeholder, false).await
}

pub(crate) async fn service_uid(window: &WebviewWindow) -> Result<String> {
    form(
        window,
        "绑定本机认证服务",
        "输入运行 zterminald 的独立账号 UID。请在该账号中运行 id -u 核对。".into(),
        "检查连接",
        Some("服务账号 UID"),
        true,
    )
    .await
    .map(|s| s.trim().to_owned())
}

async fn form(
    window: &WebviewWindow,
    title: &'static str,
    body: String,
    button: &'static str,
    placeholder: Option<&'static str>,
    visible: bool,
) -> Result<Zeroizing<String>> {
    packaged(window)?;
    let value = native_dialog(window.clone(), move |parent| {
        let dialog = gtk::Dialog::with_buttons(
            Some(title),
            Some(parent),
            DialogFlags::MODAL | DialogFlags::DESTROY_WITH_PARENT,
            &[
                ("取消", ResponseType::Cancel),
                (button, ResponseType::Accept),
            ],
        );
        let area = dialog.content_area();
        area.set_border_width(18);
        area.set_spacing(12);
        // A long review must not push either the cancel or accept button off screen.
        if body.len() > 768 || body.lines().count() > 9 || title == "只读预览" {
            let scroll =
                gtk::ScrolledWindow::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
            scroll.set_size_request(480, 280);
            let view = gtk::TextView::new();
            view.set_editable(false);
            view.set_wrap_mode(gtk::WrapMode::WordChar);
            if let Some(buffer) = view.buffer() {
                buffer.set_text(&body);
            }
            scroll.add(&view);
            area.add(&scroll);
        } else {
            let label = gtk::Label::new(Some(&body));
            label.set_line_wrap(true);
            label.set_line_wrap_mode(gtk::pango::WrapMode::WordChar);
            label.set_max_width_chars(70);
            label.set_selectable(true);
            label.set_xalign(0.);
            area.add(&label);
        }
        let field = gtk::Entry::new();
        if let Some(hint) = placeholder {
            field.set_visibility(visible);
            field.set_activates_default(true);
            field.set_input_purpose(if visible {
                gtk::InputPurpose::Digits
            } else {
                gtk::InputPurpose::Password
            });
            field.set_placeholder_text(Some(hint));
            field.set_width_chars(44);
            area.add(&field);
        }
        dialog.set_default_response(if placeholder.is_some() {
            ResponseType::Accept
        } else {
            ResponseType::Cancel
        });
        dialog.show_all();
        if placeholder.is_some() {
            field.grab_focus();
        }
        let accepted = dialog.run() == ResponseType::Accept;
        let value = Zeroizing::new(field.text().to_string());
        field.set_text("");
        dialog.close();
        accepted.then_some(value).ok_or("cancelled")
    })
    .await?;
    packaged(window)?;
    Ok(value)
}

async fn pick(
    window: &WebviewWindow,
    title: String,
    button: &'static str,
    folder: bool,
    hidden: bool,
    multiple: bool,
) -> Result<Vec<PathBuf>> {
    packaged(window)?;
    let paths = native_dialog(window.clone(), move |parent| {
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
                (button, ResponseType::Accept),
            ],
        );
        dialog.set_local_only(true);
        dialog.set_select_multiple(multiple);
        dialog.set_show_hidden(hidden);
        let paths = (dialog.run() == ResponseType::Accept).then(|| dialog.filenames());
        dialog.close();
        paths.filter(|p| !p.is_empty()).ok_or("cancelled")
    })
    .await?;
    packaged(window)?;
    Ok(paths)
}

pub(crate) async fn choose(
    window: &WebviewWindow,
    details: String,
    button: &'static str,
    folder: bool,
    hidden: bool,
) -> Result<PathBuf> {
    pick(window, details, button, folder, hidden, false)
        .await?
        .pop()
        .ok_or("cancelled")
}

pub(crate) async fn choose_uploads(
    window: &WebviewWindow,
    details: String,
) -> Result<Vec<PathBuf>> {
    pick(window, details, "选择文件", false, false, true).await
}
