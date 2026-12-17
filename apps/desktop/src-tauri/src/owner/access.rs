//! Only the local, packaged owner window can request these operations. The
//! native dialog reviews immutable values, not a confirmation bit from JS.
use super::{client, native_dialog};
use gtk::{Dialog, DialogFlags, ResponseType, prelude::*};
use std::{collections::BTreeMap, sync::Mutex};
use tauri::{State, WebviewWindow};
use zterminal_ipc::owner::OwnerClient;
use zterminal_protocol::{
    owner::{OwnerReply, OwnerRequest, SavedHost},
    tasks::{Grant, Rule},
};

#[derive(serde::Serialize)]
pub struct Access {
    host: SavedHost,
    grants: Vec<Grant>,
    accounts: BTreeMap<u32, String>,
}

#[derive(Clone, PartialEq, serde::Serialize)]
pub struct FileIdentity {
    bytes: usize,
    sha256: String,
}

#[derive(Default)]
pub struct Reviewed(Mutex<Option<FileIdentity>>);

async fn read(service: OwnerClient, request: OwnerRequest) -> Result<OwnerReply, String> {
    match service
        .call(request, &[])
        .await
        .map_err(|_| "owner_unavailable")?
    {
        OwnerReply::Error { code } => Err(code),
        reply => Ok(reply),
    }
}

// Suggest local user accounts only. NSS/directory accounts may be entered by
// numeric UID. Names are hints, never evidence of a client's identity.
fn local_accounts(passwd: &str, eligible: impl Fn(u32) -> bool) -> BTreeMap<u32, String> {
    passwd
        .lines()
        .filter_map(|line| {
            let mut fields = line.split(':');
            let name = fields.next()?;
            let uid = fields.nth(1)?.parse().ok()?;
            ((1000..=60000).contains(&uid)
                && eligible(uid)
                && !name.is_empty()
                && !name.chars().any(char::is_control))
            .then(|| (uid, name.to_owned()))
        })
        .collect()
}

async fn load(service: OwnerClient, host_id: &str) -> Result<Access, String> {
    let OwnerReply::Hosts { hosts } = read(service, OwnerRequest::List).await? else {
        return Err("owner_unavailable".into());
    };
    let host = hosts
        .into_iter()
        .find(|h| h.id == host_id)
        .ok_or("not_found")?;
    let OwnerReply::Grants { mut grants } = read(service, OwnerRequest::Grants {}).await? else {
        return Err("owner_unavailable".into());
    };
    grants.retain(|g| g.host_id == host_id);
    let accounts = local_accounts(
        &std::fs::read_to_string("/etc/passwd").unwrap_or_default(),
        |uid| service.is_assistant_uid(uid),
    );
    Ok(Access {
        host,
        grants,
        accounts,
    })
}

#[tauri::command]
pub async fn read_access(window: WebviewWindow, host_id: String) -> Result<Access, String> {
    load(client(&window)?, &host_id).await
}

#[tauri::command]
pub async fn review_local_file(
    window: WebviewWindow,
    state: State<'_, Reviewed>,
) -> Result<FileIdentity, &'static str> {
    let service = client(&window)?;
    // Check the service peer and owner authorization before opening a picker.
    match service.call(OwnerRequest::Grants {}, &[]).await {
        Ok(OwnerReply::Grants { .. }) => (),
        Ok(OwnerReply::Error { code }) if code == "credential_locked" => {
            return Err("credential_locked");
        }
        _ => return Err("owner_unavailable"),
    }
    *state.0.lock().map_err(|_| "owner_unavailable")? = None;
    let path = native_dialog(window, |parent| {
        let dialog = gtk::FileChooserDialog::with_buttons(
            Some("选择已审核的本地副本"),
            Some(parent),
            gtk::FileChooserAction::Open,
            &[
                ("取消", ResponseType::Cancel),
                ("计算摘要", ResponseType::Accept),
            ],
        );
        dialog.set_local_only(true);
        dialog.set_modal(true);
        dialog.set_default_response(ResponseType::Accept);
        let accepted = dialog.run() == ResponseType::Accept;
        let path = dialog.filename();
        dialog.close();
        if !accepted {
            return Err("cancelled");
        }
        path.ok_or("invalid_local_file")
    })
    .await?;
    let (bytes, sha256) =
        tauri::async_runtime::spawn_blocking(move || zterminal_ipc::tasks::review_file(&path))
            .await
            .map_err(|_| "owner_unavailable")?
            .map_err(|_| "invalid_local_file")?;
    let file = FileIdentity { bytes, sha256 };
    *state.0.lock().map_err(|_| "owner_unavailable")? = Some(file.clone());
    Ok(file)
}

fn review_details(
    access: &Access,
    request: &OwnerRequest,
    file: Option<&FileIdentity>,
) -> Result<String, &'static str> {
    let h = &access.host;
    let (uid, scope, rule, duration, notice) = match request {
        OwnerRequest::Grant {
            host_id,
            if_revision,
            uid,
            scope,
            ttl_seconds,
            timeout_seconds,
            rule,
        } => {
            if *host_id != h.id || if_revision.as_ref() != Some(&h.revision) {
                return Err("authorization_changed");
            }
            if let Rule::Upload { bytes, sha256, .. } = rule
                && !file.is_some_and(|f| f.bytes == *bytes && f.sha256 == *sha256)
            {
                return Err("review_required");
            }
            (
                *uid,
                scope,
                rule,
                format!("有效期 {ttl_seconds} 秒，单次超时 {timeout_seconds} 秒"),
                "该 UID 下的所有进程均可在有效期内多次调用。请确认使用独立的助手账号。",
            )
        }
        OwnerRequest::Revoke { grant_id } => {
            let grant = access
                .grants
                .iter()
                .find(|g| &g.id == grant_id)
                .ok_or("grant_missing")?;
            (
                grant.uid,
                &grant.scope,
                &grant.rule,
                format!("授权 ID {}", grant.id),
                "撤销后将停止本地连接，移除相关任务和待领取文件。已启动的远程进程可能继续运行。",
            )
        }
        _ => return Err("access_denied"),
    };
    // Debug quoting escapes embedded controls, including bidirectional overrides.
    let action = match rule {
        Rule::Check { program } => format!("执行固定检查  {program:?}\n请确认脚本输出可交给助手。"),
        Rule::Upload {
            destination,
            bytes,
            sha256,
        } => format!("上传到  {destination:?}\n{bytes} 字节   SHA-256\n{sha256:?}"),
        Rule::Download {
            source,
            bytes,
            sha256,
        } => format!("下载自  {source:?}\n{bytes} 字节   SHA-256\n{sha256:?}"),
    };
    let p = &h.profile;
    let name = access
        .accounts
        .get(&uid)
        .map_or("手动指定的账号", String::as_str);
    Ok(format!(
        "{:?} · {:?}\n{}@{} · 端口 {}\n{}\n\n助手  {name:?}  (UID {uid})\n操作标识  {scope:?}\n{action}\n{duration}\n\n{notice}",
        p.alias, p.environment, p.login, p.address, p.port, h.fingerprint
    ))
}

fn confirm(
    parent: &gtk::ApplicationWindow,
    details: &str,
    revoke: bool,
) -> Result<(), &'static str> {
    let button = if revoke {
        "确认撤销"
    } else {
        "确认授权"
    };
    let dialog = Dialog::with_buttons(
        Some("核对助手权限"),
        Some(parent),
        DialogFlags::MODAL,
        &[
            ("取消", ResponseType::Cancel),
            (button, ResponseType::Accept),
        ],
    );
    dialog.set_default_response(ResponseType::Cancel);
    dialog.set_default_size(550, 384);
    let label = gtk::Label::new(Some(details));
    label.set_xalign(0.);
    label.set_yalign(0.);
    label.set_line_wrap(true);
    label.set_line_wrap_mode(gtk::pango::WrapMode::WordChar);
    label.set_max_width_chars(72);
    label.set_selectable(true);
    let area = dialog.content_area();
    area.set_border_width(18);
    let scroll = gtk::ScrolledWindow::new(gtk::Adjustment::NONE, gtk::Adjustment::NONE);
    scroll.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);
    scroll.set_max_content_height(410);
    scroll.set_propagate_natural_height(true);
    scroll.set_vexpand(true);
    scroll.set_size_request(440, 205);
    scroll.add(&label);
    area.add(&scroll);
    dialog.show_all();
    let accepted = dialog.run() == ResponseType::Accept;
    dialog.close();
    if accepted { Ok(()) } else { Err("cancelled") }
}

#[tauri::command]
pub async fn confirm_access(
    window: WebviewWindow,
    state: State<'_, Reviewed>,
    host_id: String,
    request: OwnerRequest,
) -> Result<OwnerReply, String> {
    let service = client(&window)?;
    match &request {
        OwnerRequest::Grant { uid, .. } if !service.is_assistant_uid(*uid) => {
            return Err("invalid_assistant".into());
        }
        OwnerRequest::Grant { .. } | OwnerRequest::Revoke { .. } => (),
        _ => return Err("access_denied".into()),
    }
    let access = load(service, &host_id).await?;
    let details = review_details(
        &access,
        &request,
        state.0.lock().map_err(|_| "owner_unavailable")?.as_ref(),
    )?;
    let revoke = matches!(request, OwnerRequest::Revoke { .. });
    native_dialog(window, move |parent| confirm(parent, &details, revoke)).await?;
    read(service, request).await
}
#[cfg(test)]
mod tests {
    use super::*;
    use zterminal_protocol::owner::{Method, Profile};

    #[test]
    fn suggestions_do_not_include_reserved_accounts_or_extra_fields() {
        let sample = "root:x:0:0:::\nowner:x:12002:2:::\nagent:x:12003:4:name:/home/test:/bin/sh\nservice:x:12001:3:::\nnobody:x:65534:9:::";
        assert_eq!(
            local_accounts(sample, |uid| !matches!(uid, 12001 | 12002)),
            BTreeMap::from([(12003, "agent".into())])
        );
    }

    #[test]
    fn native_review_binds_target_and_file_and_refuses_other_owner_requests() {
        let access = Access {
            host: SavedHost {
                id: "orders".into(),
                revision: "v2".into(),
                fingerprint: "fixture".into(),
                profile: Profile {
                    alias: "test".into(),
                    environment: "lab".into(),
                    port: 22,
                    login: "demo".into(),
                    address: "orders.invalid".into(),
                    method: Method::Ed25519,
                },
            },
            grants: vec![],
            accounts: BTreeMap::new(),
        };
        let file = FileIdentity {
            bytes: 57,
            sha256: "a".repeat(64),
        };
        let upload = |revision| OwnerRequest::Grant {
            uid: 12005,
            host_id: "orders".into(),
            scope: "send".into(),
            if_revision: revision,
            ttl_seconds: 600,
            timeout_seconds: 120,
            rule: Rule::Upload {
                destination: "/srv/fixture".into(),
                bytes: file.bytes,
                sha256: file.sha256.clone(),
            },
        };
        for revision in [None, Some("v1".to_string())] {
            assert_eq!(
                review_details(&access, &upload(revision), Some(&file)),
                Err("authorization_changed")
            );
        }
        let request = upload(Some("v2".into()));
        let other = FileIdentity {
            bytes: file.bytes,
            sha256: "b".repeat(64),
        };
        for selected in [None, Some(&other)] {
            assert_eq!(
                review_details(&access, &request, selected),
                Err("review_required")
            );
        }
        let text = review_details(&access, &request, Some(&file)).unwrap();
        for required in [
            "12005",
            "send",
            "/srv/fixture",
            "57",
            &file.sha256,
            "600",
            "120",
            "demo@orders.invalid",
        ] {
            assert!(text.contains(required));
        }
        assert_eq!(
            review_details(
                &access,
                &OwnerRequest::Delete {
                    id: "orders".into()
                },
                None
            ),
            Err("access_denied")
        );
        assert_eq!(
            review_details(
                &access,
                &OwnerRequest::Revoke {
                    grant_id: "other".into()
                },
                None
            ),
            Err("grant_missing")
        );
    }
}
