//! Only the local, packaged owner window can request these operations. The
//! native dialog reviews immutable values, not a confirmation bit from JS.
use super::{client, native_dialog};
#[cfg(unix)]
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
    reviews: Vec<zterminal_protocol::runbook::Review>,
    accounts: BTreeMap<u32, String>,
}

#[derive(Clone, PartialEq, serde::Serialize)]
pub struct FileIdentity {
    bytes: usize,
    sha256: String,
}

#[derive(Default)]
pub struct Reviewed(Mutex<Option<FileIdentity>>);

pub(super) async fn read(
    service: &OwnerClient,
    request: OwnerRequest,
) -> Result<OwnerReply, String> {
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
#[cfg(any(unix, test))]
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

async fn load(service: &OwnerClient, host_id: &str) -> Result<Access, String> {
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
    let reviews = if grants.iter().any(|g| g.review_required) {
        let OwnerReply::Reviews { mut reviews } = read(service, OwnerRequest::Reviews {}).await?
        else {
            return Err("owner_unavailable".into());
        };
        reviews.retain(|r| r.book.host_id == host_id);
        reviews
    } else {
        Vec::new()
    };
    #[cfg(unix)]
    let accounts = local_accounts(
        &std::fs::read_to_string("/etc/passwd").unwrap_or_default(),
        |uid| service.is_assistant_uid(uid),
    );
    #[cfg(windows)]
    let accounts = BTreeMap::from([(
        zterminal_ipc::service::ASSISTANT,
        service.assistant_sid().to_owned(),
    )]);
    Ok(Access {
        host,
        grants,
        reviews,
        accounts,
    })
}

#[tauri::command]
pub async fn read_access(window: WebviewWindow, host_id: String) -> Result<Access, String> {
    load(&client(&window)?, &host_id).await
}

#[tauri::command]
pub async fn review_local_file(
    window: WebviewWindow,
    state: State<'_, Reviewed>,
) -> Result<FileIdentity, &'static str> {
    review_upload(window, state, false).await
}

#[tauri::command]
pub async fn review_upload_digest(
    window: WebviewWindow,
    state: State<'_, Reviewed>,
) -> Result<FileIdentity, &'static str> {
    review_upload(window, state, true).await
}

fn digest(bytes: &str, sha256: &str) -> Result<FileIdentity, &'static str> {
    let sha256 = sha256.trim();
    let bytes = bytes.trim();
    if sha256.len() != 64
        || !sha256.bytes().all(|c| c.is_ascii_hexdigit())
        || !bytes.bytes().all(|c| c.is_ascii_digit())
    {
        return Err("invalid_file_digest");
    }
    let bytes = bytes
        .parse()
        .ok()
        .filter(|n| *n <= zterminal_protocol::tasks::MAX_UPLOAD)
        .ok_or("invalid_file_digest")?;
    Ok(FileIdentity {
        bytes,
        sha256: sha256.to_ascii_lowercase(),
    })
}

// Only a human at the maintenance desktop may supply the expected digest.
// The webview receives a display copy and never supplies the trusted values.
#[cfg(windows)]
fn enter_digest(_: &WebviewWindow) -> Result<FileIdentity, &'static str> {
    let input = crate::terminal::quick::native::visible_input(
        "核对跨机上传文件",
        "请从可信设备上已审核的文件获取字节数和 SHA-256。请勿照抄助手消息中的摘要。下一步仍需核对目标并授权。",
        "使用摘要",
        "依次填写字节数与 SHA-256，中间用空格分隔",
    )?;
    let mut fields = input.split_whitespace();
    match (fields.next(), fields.next(), fields.next()) {
        (Some(size), Some(hash), None) => digest(size, hash),
        _ => Err("invalid_file_digest"),
    }
}

#[cfg(unix)]
fn enter_digest(parent: &gtk::ApplicationWindow) -> Result<FileIdentity, &'static str> {
    let dialog = Dialog::with_buttons(
        Some("核对跨机上传文件"),
        Some(parent),
        DialogFlags::MODAL,
        &[
            ("取消", ResponseType::Cancel),
            ("使用摘要", ResponseType::Accept),
        ],
    );
    dialog.set_default_response(ResponseType::Cancel);
    let area = dialog.content_area();
    area.set_border_width(18);
    area.set_spacing(10);
    let hint = "请从可信设备上已审核的文件获取字节数与 SHA-256。\n请勿照抄助手消息中的摘要。下一步仍需核对目标并授权。";
    area.add(&gtk::Label::new(Some(hint)));
    let bytes = gtk::Entry::new();
    bytes.set_placeholder_text(Some("字节数（最大 1 GiB）"));
    let hash = gtk::Entry::new();
    hash.set_width_chars(68);
    hash.set_placeholder_text(Some("SHA-256（64 位十六进制）"));
    area.add(&bytes);
    area.add(&hash);
    dialog.show_all();
    let result = if dialog.run() == ResponseType::Accept {
        digest(&bytes.text(), &hash.text())
    } else {
        Err("cancelled")
    };
    dialog.close();
    result
}

async fn review_upload(
    window: WebviewWindow,
    state: State<'_, Reviewed>,
    by_digest: bool,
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
    let file = if by_digest {
        native_dialog(window, enter_digest).await?
    } else {
        let path = super::files::pick(window, None).await?;
        let (bytes, sha256) =
            tauri::async_runtime::spawn_blocking(move || zterminal_ipc::tasks::review_file(&path))
                .await
                .map_err(|_| "owner_unavailable")?
                .map_err(|_| "invalid_local_file")?;
        FileIdentity { bytes, sha256 }
    };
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
            review_required,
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
                if *review_required {
                    "每次运行手册需要维护者单独批准。不能直接提交此操作。"
                } else {
                    "该账号下的所有进程均可在有效期内多次调用。请确认使用独立的助手账号。"
                },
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
        Rule::ReadLogs { source, max_lines } => format!(
            "读取末尾最多 {max_lines} 行  {source:?}\n每次最多返回 8 KiB。授权期内可反复读取，请确认日志已脱敏且目录可信。"
        ),
        Rule::Check { program, args, cwd } => {
            zterminal_core::tasks::approved_command(rule).ok_or("invalid_grant")?;
            let directory = cwd.as_deref().unwrap_or("默认登录目录");
            format!(
                "执行固定检查  {program:?}\n工作目录  {directory:?}\n固定参数  {args:?}\n请确认命令可重复执行，输出可以交给助手。"
            )
        }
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
    let identity = if cfg!(windows) {
        format!("Windows SID {name}")
    } else {
        format!("{name:?}  (UID {uid})")
    };
    Ok(format!(
        "{:?} · {:?}\n{}@{} · 端口 {}\n{}\n\n助手  {identity}\n操作标识  {scope:?}\n{action}\n{duration}\n\n{notice}",
        p.alias, p.environment, p.login, p.address, p.port, h.fingerprint
    ))
}

#[cfg(windows)]
pub(crate) fn confirm(
    _: &WebviewWindow,
    details: &str,
    title: &str,
    button: &str,
) -> Result<(), &'static str> {
    crate::terminal::quick::native::prompt(title, details, button, None).map(|_| ())
}

#[cfg(unix)]
pub(crate) fn confirm(
    parent: &gtk::ApplicationWindow,
    details: &str,
    title: &str,
    button: &str,
) -> Result<(), &'static str> {
    let dialog = Dialog::with_buttons(
        Some(title),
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
        OwnerRequest::Decide {
            id,
            plan_id,
            approve,
        } => {
            let access = load(&service, &host_id).await?;
            let row = access
                .reviews
                .iter()
                .find(|r| r.id == *id && r.plan_id == *plan_id)
                .ok_or("confirmation_expired")?;
            let details = service.review_details(&access.host, &access.grants, row)?;
            let action = if *approve {
                "仅批准本次计划"
            } else {
                "拒绝本次计划"
            };
            native_dialog(window, move |parent| {
                confirm(parent, &details, "核对手册和执行账号", action)
            })
            .await?;
            return read(&service, request).await;
        }
        OwnerRequest::Grant { .. } | OwnerRequest::Revoke { .. } => (),
        _ => return Err("access_denied".into()),
    }
    let access = load(&service, &host_id).await?;
    let details = review_details(
        &access,
        &request,
        state.0.lock().map_err(|_| "owner_unavailable")?.as_ref(),
    )?;
    let revoke = matches!(request, OwnerRequest::Revoke { .. });
    native_dialog(window, move |parent| {
        confirm(
            parent,
            &details,
            "核对助手权限",
            if revoke {
                "确认撤销"
            } else {
                "确认授权"
            },
        )
    })
    .await?;
    read(&service, request).await
}
#[cfg(test)]
mod tests {
    use super::*;
    use zterminal_protocol::owner::{Method, Profile};

    #[test]
    fn normalize_only_complete_upload_approvals() {
        let hex = "AF".repeat(32);
        let file = digest(" 12 ", &hex).unwrap();
        assert_eq!(file.bytes, 12);
        assert_eq!(file.sha256, "af".repeat(32));
        for n in ["", "-1", "+3", "1.2", "1073741825"] {
            assert!(digest(n, &hex).is_err());
        }
        for bad in [&hex[1..], &"z".repeat(64), &"a".repeat(65)] {
            assert!(digest("3", bad).is_err());
        }
    }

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
            reviews: vec![],
            accounts: BTreeMap::from([(12005, "S-1-5-21-1-2-3-12005".into())]),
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
            review_required: false,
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
                    id: "orders".into(),
                    if_revision: None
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
