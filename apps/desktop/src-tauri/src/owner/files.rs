//! The renderer may name a remote entry, never a local file. Review the
//! authoritative peer, both paths and digest in the native window before allowing a transfer.
use super::{
    access::{confirm, read},
    client, native_dialog,
};
use crate::file_drop;
#[cfg(unix)]
use gtk::{FileChooserAction, FileChooserDialog, ResponseType, prelude::*};
use std::path::{Path, PathBuf};
use tauri::WebviewWindow;
use zterminal_ipc::{owner::OwnerClient, tasks::review_file};
use zterminal_protocol::{
    owner::{OwnerReply, OwnerRequest, SavedHost},
    tasks::{Grant, Reply, Request, Rule, Submission},
    terminal::Target,
};

#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Transfer {
    Upload {
        target: Target,
        directory: String,
        drop_token: Option<String>,
    },
    Download {
        target: Target,
        source: String,
        bytes: usize,
        sha256: String,
    },
    Resume {
        task_id: String,
    },
    Discard {
        task_id: String,
    },
    Save {
        task_id: String,
    },
}

pub(crate) async fn pick(
    window: WebviewWindow,
    save: Option<String>,
) -> Result<PathBuf, &'static str> {
    choose_file(window, save, false).await
}

#[cfg(windows)]
async fn choose_file(
    window: WebviewWindow,
    save: Option<String>,
    _editor: bool,
) -> Result<PathBuf, &'static str> {
    native_dialog(window, move |parent| {
        let dialog = rfd::FileDialog::new().set_parent(parent);
        if let Some(filename) = save {
            // POSIX filenames are not necessarily safe Windows filenames.
            let name = if zterminal_platform::windows_component(&filename) {
                filename.as_str()
            } else {
                "download"
            };
            dialog
                .set_title("保存到私有目录（不覆盖已有文件）")
                .set_file_name(name)
                .save_file()
                .ok_or("cancelled")
        } else {
            let path = dialog
                .set_title("选择已审核的本地文件")
                .pick_file()
                .ok_or("cancelled")?;
            crate::local_fs::checked_path(&path)
        }
    })
    .await
}

#[cfg(unix)]
pub(crate) async fn choose_file(
    window: WebviewWindow,
    save: Option<String>,
    editor: bool,
) -> Result<PathBuf, &'static str> {
    native_dialog(window, move |parent| {
        let (title, action, button) = if save.is_some() {
            (
                "保存到仅本人可访问的目录（不能覆盖）",
                FileChooserAction::Save,
                "选择位置",
            )
        } else if editor {
            ("打开脚本、配置文件或文档", FileChooserAction::Open, "打开")
        } else {
            ("选择已审核的本地文件", FileChooserAction::Open, "计算摘要")
        };
        let dialog = FileChooserDialog::with_buttons(
            Some(title),
            Some(parent),
            action,
            &[
                ("取消", ResponseType::Cancel),
                (button, ResponseType::Accept),
            ],
        );
        dialog.set_local_only(true);
        dialog.set_modal(true);
        if let Some(name) = save {
            dialog.set_current_name(&name);
        }
        dialog.set_default_response(ResponseType::Accept);
        let accepted = dialog.run() == ResponseType::Accept;
        let path = dialog.filename();
        dialog.close();
        if !accepted {
            return Err("cancelled");
        }
        path.filter(|p| p.is_absolute()).ok_or("invalid_local_file")
    })
    .await
}

fn parts(path: &Path) -> Result<(&Path, &str), &'static str> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.chars().any(char::is_control))
        .ok_or("invalid_local_file")?;
    Ok((path.parent().ok_or("invalid_local_file")?, name))
}

async fn digest(path: &Path) -> Result<(usize, String), &'static str> {
    let path = path.to_owned();
    tauri::async_runtime::spawn_blocking(move || review_file(&path))
        .await
        .map_err(|_| "invalid_local_file")?
        .map_err(|_| "invalid_local_file")
}

async fn host(service: &OwnerClient, id: &str) -> Result<SavedHost, String> {
    let OwnerReply::Hosts { hosts } = read(service, OwnerRequest::List).await? else {
        return Err("owner_unavailable".into());
    };
    hosts
        .into_iter()
        .find(|h| h.id == id)
        .ok_or_else(|| "not_found".into())
}

async fn review(
    window: WebviewWindow,
    host: &SavedHost,
    rule: &Rule,
    local: Option<&Path>,
    button: &'static str,
) -> Result<(), String> {
    let (path, bytes, sha) = match rule {
        Rule::Upload {
            destination,
            bytes,
            sha256,
        } => (destination, bytes, sha256),
        Rule::Download {
            source,
            bytes,
            sha256,
        } => (source, bytes, sha256),
        _ => return Err("access_denied".into()),
    };
    let p = &host.profile;
    let local = local.map_or_else(String::new, |path| format!("\n本地  {path:?}"));
    let details = format!(
        "{:?}  ·  {:?}\n{}@{}  ·  端口 {}\n{}\n\n远端  {path:?}{local}\n{bytes} 字节  ·  SHA-256\n{sha:?}\n\n文件仅供当前桌面账号传输，不覆盖已有文件。",
        p.alias, p.environment, p.login, p.address, p.port, host.fingerprint
    );
    native_dialog(window, move |parent| {
        confirm(parent, &details, "核对 SFTP 传输", button)
    })
    .await?;
    Ok(())
}

async fn prepare(
    window: WebviewWindow,
    service: &OwnerClient,
    target: Target,
    rule: Rule,
    local: Option<&Path>,
) -> Result<Submission, String> {
    let peer = host(service, &target.host_id).await?;
    if peer.revision != target.revision {
        return Err("authorization_changed".into());
    }
    review(
        window,
        &peer,
        &rule,
        local,
        if local.is_some() {
            "确认上传"
        } else {
            "校验并暂存"
        },
    )
    .await?;
    let OwnerReply::Granted { grant } =
        read(service, OwnerRequest::PrepareTransfer { target, rule }).await?
    else {
        return Err("owner_unavailable".into());
    };
    Ok(Submission {
        host_id: grant.host_id,
        request_id: grant.scope.clone(),
        scope: grant.scope,
    })
}

async fn existing(service: &OwnerClient, id: &str) -> Result<(SavedHost, Grant), String> {
    let OwnerReply::Granted { grant } =
        read(service, OwnerRequest::TransferRule { task_id: id.into() }).await?
    else {
        return Err("access_denied".into());
    };
    Ok((host(service, &grant.host_id).await?, grant))
}

#[tauri::command]
pub async fn desktop_transfer(
    window: WebviewWindow,
    drops: tauri::State<'_, file_drop::Drops>,
    request: Transfer,
) -> Result<String, String> {
    let service = client(&window)?;
    let reply = match request {
        Transfer::Upload {
            target,
            directory,
            drop_token,
        } => {
            let peer = host(&service, &target.host_id).await?;
            if peer.revision != target.revision {
                return Err("authorization_changed".into());
            }
            let path = match drop_token {
                Some(token) => drops.take(&token)?,
                None => pick(window.clone(), None).await?,
            };
            let (folder, name) = parts(&path)?;
            let (bytes, sha256) = digest(&path).await?;
            let destination = format!("{directory}/{name}");
            let job = prepare(
                window,
                &service,
                target,
                Rule::Upload {
                    destination,
                    bytes,
                    sha256,
                },
                Some(&path),
            )
            .await?;
            service.files(folder).upload(job, name).await?
        }
        Transfer::Download {
            target,
            source,
            bytes,
            sha256,
        } => {
            let job = prepare(
                window,
                &service,
                target,
                Rule::Download {
                    source,
                    bytes,
                    sha256,
                },
                None,
            )
            .await?;
            service.file_tasks().call(Request::Download { job }).await?
        }
        Transfer::Resume { task_id } => {
            let (peer, grant) = existing(&service, &task_id).await?;
            if matches!(grant.rule, Rule::Download { .. }) {
                review(window, &peer, &grant.rule, None, "核对并恢复下载").await?;
                service
                    .file_tasks()
                    .call(Request::ResumeDownload { task_id })
                    .await?
            } else {
                let Rule::Upload { bytes, sha256, .. } = &grant.rule else {
                    return Err("access_denied".into());
                };
                let path = pick(window.clone(), None).await?;
                let (folder, name) = parts(&path)?;
                let (size, hash) = digest(&path).await?;
                if size != *bytes || hash != *sha256 {
                    return Err("file_not_approved".into());
                }
                review(window, &peer, &grant.rule, Some(&path), "确认续传").await?;
                service.files(folder).resume(task_id, name).await?
            }
        }
        Transfer::Discard { task_id } => {
            let (peer, grant) = existing(&service, &task_id).await?;
            if !matches!(grant.rule, Rule::Upload { .. } | Rule::Download { .. }) {
                return Err("access_denied".into());
            }
            review(window, &peer, &grant.rule, None, "取消并清理临时文件").await?;
            service
                .file_tasks()
                .call(Request::Cancel { task_id })
                .await?
        }
        Transfer::Save { task_id } => {
            let (peer, grant) = existing(&service, &task_id).await?;
            let Rule::Download { source, .. } = &grant.rule else {
                return Err("access_denied".into());
            };
            let (_, name) = parts(Path::new(source))?;
            let path = pick(window.clone(), Some(name.into())).await?;
            let (folder, name) = parts(&path)?;
            review(window, &peer, &grant.rule, Some(&path), "保存新文件").await?;
            service.files(folder).fetch(task_id, name).await?
        }
    };
    match reply {
        Reply::Task { task } => Ok(task.id),
        _ => Err("owner_unavailable".into()),
    }
}
