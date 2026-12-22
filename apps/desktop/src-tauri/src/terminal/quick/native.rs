//! All credentials, local paths and decisions stay in the native process.
use super::{INVALID, Method, Profile, Result, Secret, files::operations::Preview};
use std::{io::Read, path::Path};
use tauri::WebviewWindow;
use zeroize::Zeroizing;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub(crate) use macos::*;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub(crate) use linux::*;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(crate) use windows::*;

pub async fn confirm(
    window: &WebviewWindow,
    profile: Profile,
    pin: String,
    action: &'static str,
) -> Result<()> {
    let endpoint = profile.description();
    let details = format!(
        "{endpoint}\n\n首次连接，请与服务器控制台或管理员提供的指纹核对。确认后将{action}，以后会自动检查服务器身份。\n\n{pin}"
    );
    alert(window, "信任这台服务器吗？", details, "信任并连接", None).await?;
    Ok(())
}

fn read_key(path: &Path) -> Result<Zeroizing<String>> {
    let file = crate::local_fs::read_file(path).map_err(|_| INVALID)?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(INVALID);
    }
    let mut data = Zeroizing::new(String::new());
    file.take(65537)
        .read_to_string(&mut data)
        .map_err(|_| INVALID)?;
    if data.len() > 65536 {
        return Err(INVALID);
    }
    Ok(data)
}

pub(super) async fn credential(window: &WebviewWindow, profile: &Profile) -> Result<Secret> {
    use russh::keys::{Error, decode_secret_key};
    let details = profile.description();
    if profile.method == Method::Password {
        let mut value = alert(
            window,
            "保存 SSH 密码",
            format!("{details}\n\n密码会加密保存在这台电脑上，终端和文件传送均可使用。"),
            "保存密码",
            Some("输入或粘贴 SSH 密码"),
        )
        .await?;
        return Secret::password(std::mem::take(&mut *value));
    }
    let file = choose(
        window,
        format!("{details}\n请选择 SSH 私钥，解锁后的密钥会加密保存在这台电脑上。"),
        "导入私钥",
        false,
        true,
    )
    .await?;
    let raw = read_key(&file)?;
    let key = match decode_secret_key(&raw, None) {
        Ok(k) => k,
        Err(Error::KeyIsEncrypted) => {
            let pass = alert(
                window,
                "解锁 SSH 私钥",
                details.clone(),
                "解锁",
                Some("私钥口令"),
            )
            .await?;
            decode_secret_key(&raw, Some(&pass)).map_err(|_| INVALID)?
        }
        Err(_) => return Err(INVALID),
    };
    let certificate = if profile.method == Method::Certificate {
        let path = choose(
            window,
            format!("{details}\n请选择与刚才的私钥配对的 OpenSSH 用户证书（通常是 *-cert.pub）。"),
            "导入证书",
            false,
            true,
        )
        .await?;
        let mut cert = read_key(&path).map_err(|_| "invalid_certificate")?;
        Some(std::mem::take(&mut *cert))
    } else {
        None
    };
    Secret::key(&key, certificate)
}

pub async fn remove(window: &WebviewWindow, profile: &Profile) -> Result<()> {
    alert(
        window,
        "删除这台主机？",
        format!(
            "{}\n\n这台电脑上保存的登录信息会一起删除，服务器上的文件不受影响。已打开的终端需要手动断开。",
            profile.description()
        ),
        "删除主机",
        None,
    )
    .await?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub async fn confirm_delete(window: &WebviewWindow, location: String) -> Result<()> {
    alert(
        window,
        "永久删除此项？",
        format!("{location}\n\n删除后无法撤销。只允许删除普通文件或空文件夹。"),
        "永久删除",
        None,
    )
    .await?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub(crate) async fn review_document(
    window: &WebviewWindow,
    service: String,
    content: String,
) -> Result<()> {
    alert(
        window,
        "发送文档片段给模型？",
        format!("{service}\n仅发送本次问题和片段，请确认没有敏感信息。\n\n{content}"),
        "发送",
        None,
    )
    .await?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub async fn preview(window: &WebviewWindow, copy: Preview) -> Result<()> {
    // Never execute a shell, a document handler or an association selected by the file.
    if copy.path.extension().is_none_or(|ext| ext != "txt") {
        return Err("preview_format");
    }
    let mut text = String::new();
    std::fs::File::open(&copy.path)
        .map_err(|_| "preview_unavailable")?
        .take(1024 * 1024 + 1)
        .read_to_string(&mut text)
        .map_err(|_| "preview_format")?;
    if text.len() > 1024 * 1024 || text.contains('\0') {
        return Err("preview_format");
    }
    match alert(window, "只读预览", text, "关闭", None).await {
        Ok(_) | Err("cancelled") => Ok(()),
        Err(e) => Err(e),
    }
}
#[cfg(target_os = "macos")]
pub async fn preview(_window: &WebviewWindow, copy: Preview) -> Result<()> {
    macos::preview(copy)
}

pub(crate) async fn confirm_action(
    window: &WebviewWindow,
    title: &'static str,
    body: String,
    accept: &'static str,
) -> Result<()> {
    alert(window, title, body, accept, None).await.map(|_| ())
}
