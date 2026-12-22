//! AppKit is the sole collector of credentials and local paths on macOS.
use super::Result;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSModalResponseOK, NSOpenPanel, NSSecureTextField,
};
use objc2_foundation::{NSSize, NSString};
use std::path::PathBuf;
use tauri::WebviewWindow;
use zeroize::Zeroizing;

async fn dialog<T: Send + 'static>(
    window: &WebviewWindow,
    show: impl FnOnce(MainThreadMarker) -> Result<T> + Send + 'static,
) -> Result<T> {
    crate::packaged(window)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let (start, started) = tokio::sync::oneshot::channel();
    let native = window.clone();
    window
        .run_on_main_thread(move || {
            if tx.is_closed() || crate::packaged(&native).is_err() {
                return;
            }
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            if start.send(()).is_ok() && !tx.is_closed() {
                let _ = tx.send(show(mtm));
            }
        })
        .map_err(|_| "prompt_unavailable")?;
    // Bound dispatch to AppKit, never the time the user spends reading a
    // fingerprint. A delayed callback must not open an expired dialog.
    tokio::time::timeout(std::time::Duration::from_secs(8), started)
        .await
        .map_err(|_| "prompt_unavailable")?
        .map_err(|_| "prompt_unavailable")?;
    let result = rx.await.map_err(|_| "prompt_unavailable")?;
    crate::packaged(window)?;
    result
}

pub(crate) async fn alert(
    window: &WebviewWindow,
    title: &'static str,
    body: String,
    button: &'static str,
    placeholder: Option<&'static str>,
) -> Result<Zeroizing<String>> {
    dialog(window, move |mtm| {
        let alert = NSAlert::new(mtm);
        alert.setMessageText(&NSString::from_str(title));
        alert.setInformativeText(&NSString::from_str(&body));
        let field = placeholder.map(|text| {
            let input = NSSecureTextField::new(mtm);
            input.setFrameSize(NSSize::new(380., 26.));
            input.setEditable(true);
            input.setSelectable(true);
            input.setPlaceholderString(Some(&NSString::from_str(text)));
            alert.setAccessoryView(Some(&input));
            alert.window().setInitialFirstResponder(Some(&input));
            input
        });
        alert.addButtonWithTitle(&NSString::from_str(button));
        alert
            .addButtonWithTitle(&NSString::from_str("取消"))
            .setKeyEquivalent(&NSString::from_str("\u{1b}"));
        let accepted = alert.runModal() == NSAlertFirstButtonReturn;
        let mut value = Zeroizing::new(String::new());
        if let Some(input) = field {
            if accepted {
                *value = input.stringValue().to_string()
            }
            input.setStringValue(&NSString::from_str(""));
        }
        if accepted {
            Ok(value)
        } else {
            Err("cancelled")
        }
    })
    .await
}

/// A plain text view keeps long configuration excerpts reviewable on a small
/// screen. The file and question cannot change the dialog's action labels.
pub(crate) async fn review_document(
    window: &WebviewWindow,
    service: String,
    content: String,
) -> Result<()> {
    use objc2_app_kit::NSTextView;
    dialog(window, move |mtm| {
        let alert = NSAlert::new(mtm);
        alert.setMessageText(&NSString::from_str("发送文档片段给模型？"));
        alert.setInformativeText(&NSString::from_str(&format!(
            "{service}\n仅发送本次问题和片段，请确认没有敏感信息。"
        )));
        let scroll = NSTextView::scrollableTextView(mtm);
        scroll.setFrameSize(NSSize::new(480., 238.));
        let text = scroll
            .documentView()
            .and_then(|v| v.downcast::<NSTextView>().ok())
            .ok_or("prompt_unavailable")?;
        text.setRichText(false);
        text.setString(&NSString::from_str(&content));
        text.setEditable(false);
        alert.setAccessoryView(Some(&scroll));
        alert.addButtonWithTitle(&NSString::from_str("发送"));
        alert
            .addButtonWithTitle(&NSString::from_str("取消"))
            .setKeyEquivalent(&NSString::from_str("\u{1b}"));
        if alert.runModal() == NSAlertFirstButtonReturn {
            Ok(())
        } else {
            Err("cancelled")
        }
    })
    .await
}

pub async fn choose(
    window: &WebviewWindow,
    details: String,
    button: &'static str,
    folder: bool,
    hidden: bool,
) -> Result<PathBuf> {
    dialog(window, move |mtm| {
        let panel = NSOpenPanel::openPanel(mtm);
        panel.setCanChooseFiles(!folder);
        panel.setCanChooseDirectories(folder);
        panel.setAllowsMultipleSelection(false);
        panel.setResolvesAliases(false);
        panel.setShowsHiddenFiles(hidden);
        panel.setMessage(Some(&NSString::from_str(&details)));
        panel.setPrompt(Some(&NSString::from_str(button)));
        if panel.runModal() != NSModalResponseOK {
            return Err("cancelled");
        }
        let path = panel
            .URL()
            .filter(|url| url.isFileURL())
            .and_then(|url| url.path())
            .ok_or("invalid_local_file")?;
        Ok(PathBuf::from(path.to_string()))
    })
    .await
}

pub async fn choose_uploads(window: &WebviewWindow, details: String) -> Result<Vec<PathBuf>> {
    dialog(window, move |mtm| {
        let panel = NSOpenPanel::openPanel(mtm);
        panel.setCanChooseFiles(true);
        panel.setCanChooseDirectories(false);
        panel.setAllowsMultipleSelection(true);
        panel.setResolvesAliases(false);
        panel.setMessage(Some(&NSString::from_str(&details)));
        panel.setPrompt(Some(&NSString::from_str("选择文件")));
        if panel.runModal() != NSModalResponseOK {
            return Err("cancelled");
        }
        let urls = panel.URLs();
        if !(1..=crate::file_drop::MAX_UPLOADS).contains(&urls.count()) {
            return Err("upload_count");
        }
        (0..urls.count())
            .map(|i| {
                let url = urls.objectAtIndex(i);
                if !url.isFileURL() {
                    return Err("invalid_local_file");
                }
                Ok(PathBuf::from(
                    url.path().ok_or("invalid_local_file")?.to_string(),
                ))
            })
            .collect()
    })
    .await
}

pub async fn confirm_delete(window: &WebviewWindow, location: String) -> Result<()> {
    dialog(window, move |mtm| {
        let alert = NSAlert::new(mtm);
        alert.setMessageText(&NSString::from_str("永久删除此项？"));
        alert.setInformativeText(&NSString::from_str(&format!(
            "{location}\n\n删除后无法撤销。只允许删除普通文件或空文件夹。"
        )));
        // Return must not confirm a destructive action.
        alert.addButtonWithTitle(&NSString::from_str("取消"));
        alert.addButtonWithTitle(&NSString::from_str("永久删除"));
        if alert.runModal() == objc2_app_kit::NSAlertSecondButtonReturn {
            Ok(())
        } else {
            Err("cancelled")
        }
    })
    .await
}

pub(super) fn preview(copy: super::Preview) -> Result<()> {
    use std::process::{Command, Stdio};
    // Give Quick Look only a non-executable private copy, never the source.
    let mut child = Command::new("/usr/bin/qlmanage")
        .arg("-p")
        .arg(&copy.path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "preview_unavailable")?;
    tauri::async_runtime::spawn_blocking(move || {
        let _ = child.wait();
        drop(copy);
    });
    Ok(())
}
