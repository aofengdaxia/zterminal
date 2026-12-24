//! Native Win32 controls only. The WebView receives neither paths nor credentials.
//! Never interpolate endpoint labels, prompts or values into a script or argv.
use super::Result;
use std::{path::PathBuf, sync::Mutex};
use tauri::WebviewWindow;
use winsafe::{co, gui, prelude::*};
use zeroize::Zeroizing;

const UNAVAILABLE: &str = "prompt_unavailable";

// WinSafe owns a process-wide font cache. Only one native credentials or review
// window can own it. Cancel stale requests instead of queuing secret prompts.
static ACTIVE: Mutex<()> = Mutex::new(());

pub(crate) fn claim_ui() -> Result<std::sync::MutexGuard<'static, ()>> {
    // Closing a WinSafe owner posts WM_CLOSE. Give its message loop a moment
    // to release the process-wide font, including when switching credentials.
    // Do not queue a request behind an unrelated long-running dialog.
    for _ in 0..40 {
        match ACTIVE.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(std::sync::TryLockError::Poisoned(_)) => break,
            Err(std::sync::TryLockError::WouldBlock) => {
                std::thread::sleep(std::time::Duration::from_millis(5))
            }
        }
    }
    Err("login_busy")
}

pub(crate) fn prompt(
    title: &str,
    body: &str,
    button: &str,
    hint: Option<&str>,
) -> Result<Zeroizing<String>> {
    form(title, body, button, hint, true, None).map(|(value, _)| value)
}

pub(crate) fn visible_input(
    title: &str,
    body: &str,
    button: &str,
    hint: &str,
) -> Result<Zeroizing<String>> {
    form(title, body, button, Some(hint), false, None).map(|(value, _)| value)
}

pub(crate) fn confirm_terminal(body: &str) -> Result<bool> {
    form(
        "打开真实终端",
        body,
        "打开终端",
        None,
        false,
        Some("使用 Bash 5 高亮命令，并在本机保存筛选后的历史"),
    )
    .map(|(_, integrate)| integrate)
}

fn form(
    title: &str,
    body: &str,
    button: &str,
    hint: Option<&str>,
    hide: bool,
    option: Option<&str>,
) -> Result<(Zeroizing<String>, bool)> {
    use std::{cell::RefCell, rc::Rc};
    let _guard = claim_ui()?;
    let details = body.replace("\r\n", "\n").replace('\n', "\r\n");
    let height = if details.len() > 640 || details.lines().count() > 8 {
        320
    } else {
        154
    };
    let buttons_y = height
        + if hint.is_some() {
            90
        } else if option.is_some() {
            62
        } else {
            30
        };
    let win = gui::WindowMain::new(gui::WindowMainOpts {
        title: &format!("zterminal  ·  {title}"),
        size: gui::dpi(556, buttons_y + 48),
        ..Default::default()
    });
    // Use a scrollable, read-only native control so a long target or file
    // excerpt cannot push the actual confirmation controls off screen.
    let _detail = gui::Edit::new(
        &win,
        gui::EditOpts {
            text: &details,
            position: gui::dpi(16, 14),
            width: gui::dpi_x(524),
            height: gui::dpi_y(height),
            control_style: co::ES::MULTILINE | co::ES::READONLY | co::ES::AUTOVSCROLL,
            window_style: co::WS::CHILD | co::WS::VISIBLE | co::WS::VSCROLL,
            ..Default::default()
        },
    );
    let field = hint.map(|label| {
        let _label = gui::Label::new(
            &win,
            gui::LabelOpts {
                text: label,
                position: gui::dpi(16, height + 23),
                size: gui::dpi(520, 20),
                ..Default::default()
            },
        );
        gui::Edit::new(
            &win,
            gui::EditOpts {
                position: gui::dpi(16, height + 46),
                width: gui::dpi_x(524),
                height: gui::dpi_y(26),
                control_style: if hide {
                    co::ES::PASSWORD | co::ES::AUTOHSCROLL
                } else {
                    co::ES::AUTOHSCROLL
                },
                ..Default::default()
            },
        )
    });
    let checkbox = option.map(|label| {
        gui::CheckBox::new(
            &win,
            gui::CheckBoxOpts {
                text: label,
                position: gui::dpi(16, height + 24),
                size: gui::dpi(524, 24),
                ..Default::default()
            },
        )
    });
    let make = |x, text: &str, id, primary| {
        gui::Button::new(
            &win,
            gui::ButtonOpts {
                text,
                position: gui::dpi(x, buttons_y),
                width: gui::dpi_x(140),
                height: gui::dpi_y(30),
                ctrl_id: id,
                control_style: if primary {
                    co::BS::DEFPUSHBUTTON
                } else {
                    co::BS::PUSHBUTTON
                },
                ..Default::default()
            },
        )
    };
    let cancel = make(250, "取消", 2, hint.is_none());
    let accept = make(400, button, 1, hint.is_some());
    let result = Rc::new(RefCell::new(None));
    let cancel_win = win.clone();
    cancel.on().bn_clicked(move || {
        cancel_win.close();
        Ok(())
    });
    let accept_win = win.clone();
    let value = result.clone();
    accept.on().bn_clicked(move || {
        let secret = if let Some(edit) = &field {
            let text = Zeroizing::new(edit.text()?);
            edit.set_text("")?;
            text
        } else {
            Zeroizing::new(String::new())
        };
        value
            .borrow_mut()
            .replace((secret, checkbox.as_ref().is_some_and(|c| c.is_checked())));
        accept_win.close();
        Ok(())
    });
    win.run_main(None).map_err(|_| UNAVAILABLE)?;
    result.borrow_mut().take().ok_or("cancelled")
}

pub(crate) async fn alert(
    window: &WebviewWindow,
    title: &'static str,
    body: String,
    button: &'static str,
    placeholder: Option<&'static str>,
) -> Result<Zeroizing<String>> {
    crate::packaged(window)?;
    let result =
        tauri::async_runtime::spawn_blocking(move || prompt(title, &body, button, placeholder))
            .await
            .map_err(|_| UNAVAILABLE)??;
    crate::packaged(window)?;
    Ok(result)
}

pub(crate) async fn choose(
    window: &WebviewWindow,
    details: String,
    button: &'static str,
    folder: bool,
    _hidden: bool,
) -> Result<PathBuf> {
    crate::packaged(window)?;
    let parent = window.clone();
    let path = tauri::async_runtime::spawn_blocking(move || {
        let dialog = rfd::FileDialog::new()
            .set_parent(&parent)
            .set_title(format!("{button} · {}", details.replace(['\r', '\n'], " ")));
        if folder {
            dialog.pick_folder()
        } else {
            dialog.pick_file()
        }
    })
    .await
    .map_err(|_| UNAVAILABLE)?
    .ok_or("cancelled")?;
    crate::packaged(window)?;
    crate::local_fs::checked_path(&path)
}

pub(crate) async fn choose_uploads(
    window: &WebviewWindow,
    details: String,
) -> Result<Vec<PathBuf>> {
    crate::packaged(window)?;
    let parent = window.clone();
    let paths = tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_parent(&parent)
            .set_title(details.replace(['\r', '\n'], " "))
            .pick_files()
    })
    .await
    .map_err(|_| UNAVAILABLE)?
    .ok_or("cancelled")?;
    crate::packaged(window)?;
    paths
        .iter()
        .map(|p| crate::local_fs::checked_path(p))
        .collect()
}

#[cfg(test)]
#[test]
#[ignore = "requires an isolated Windows test desktop and a human or UI driver"]
fn native_dialog_smoke() {
    let sample = prompt("测试", "仅输入演练文字 abcd", "确认", Some("测试文本")).unwrap();
    assert!(sample.as_str() == "abcd");
    assert!(matches!(
        prompt("测试取消", "请取消", "确认", None),
        Err("cancelled")
    ));
}
