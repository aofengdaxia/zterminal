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
    let answer = crate::terminal::quick::native::alert(
        window,
        title,
        detail,
        accept,
        password.then_some("数据库密码"),
    )
    .await;
    crate::packaged(window)?;
    answer.map_err(translate)
}
// Resolve the route again in the trusted process. A loopback database
// endpoint can refer to different servers depending on the SSH host.
pub(super) fn route(_window: &WebviewWindow, profile: &Profile) -> Result<String> {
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
    crate::packaged(w)?;
    result.map_err(translate)
}
