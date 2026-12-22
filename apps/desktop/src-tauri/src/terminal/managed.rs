use super::history;
use crate::owner::{client, native_dialog};
#[cfg(unix)]
use gtk::{Dialog, DialogFlags, ResponseType, prelude::*};
use std::time::Duration;
use tauri::WebviewWindow;
use tokio::sync::mpsc;
use zterminal_ipc::owner::OwnerClient;
use zterminal_protocol::{
    owner::{OwnerReply, OwnerRequest},
    terminal::{Event, Input, Open, Target},
};

#[cfg(windows)]
fn confirm(_: &WebviewWindow, details: &str) -> Result<bool, &'static str> {
    super::quick::native::confirm_terminal(&format!(
        "{details}\n\n键盘输入会直接发送至该终端。请核对目标。\n高亮与历史记录需要远端 /bin/bash。"
    ))
}

#[cfg(unix)]
fn confirm(parent: &gtk::ApplicationWindow, details: &str) -> Result<bool, &'static str> {
    let dialog = Dialog::with_buttons(
        Some("打开真实终端"),
        Some(parent),
        DialogFlags::MODAL | DialogFlags::DESTROY_WITH_PARENT,
        &[
            ("取消", ResponseType::Cancel),
            ("打开终端", ResponseType::Accept),
        ],
    );
    dialog.set_default_response(ResponseType::Cancel);
    let text = gtk::Label::new(Some(&format!(
        "{details}\n\n键盘输入会直接发送至该终端。请核对目标。"
    )));
    text.set_xalign(0.);
    text.set_max_width_chars(72);
    text.set_line_wrap(true);
    text.set_line_wrap_mode(gtk::pango::WrapMode::WordChar);
    let area = dialog.content_area();
    area.set_border_width(20);
    area.add(&text);
    area.set_spacing(12);
    let integration =
        gtk::CheckButton::with_label("使用 Bash 5 高亮命令，并在本机保存筛选后的历史");
    area.add(&integration);
    let hint = gtk::Label::new(Some(
        "需要 /bin/bash。关闭时使用原有 Shell，不新增本机记录。",
    ));
    hint.set_xalign(0.);
    area.add(&hint);
    dialog.show_all();
    let accepted = dialog.run() == ResponseType::Accept;
    let enabled = integration.is_active();
    dialog.close();
    if accepted {
        Ok(enabled)
    } else {
        Err("cancelled")
    }
}

pub(super) struct Plan {
    pub remote: Option<(OwnerClient, Target)>,
    pub scope: String,
    pub bash: Option<[u8; 16]>,
}

pub(super) async fn prepare(
    window: &WebviewWindow,
    target: Option<Target>,
) -> Result<Plan, String> {
    let Some(target) = target else {
        // Local coloring uses Bash markers too. It does not grant permission to
        // persist commands. The user can opt in later from this session's history.
        return Ok(Plan {
            remote: None,
            scope: history::scope(None),
            bash: Some(history::random()?),
        });
    };
    // The renderer provides only an identifier and the revision it displayed.
    let owner = client(window)?;
    let hosts = match owner
        .call(OwnerRequest::List, &[])
        .await
        .map_err(|_| "owner_unavailable")?
    {
        OwnerReply::Hosts { hosts } => hosts,
        OwnerReply::Error { code } => return Err(code),
        _ => return Err("owner_unavailable".into()),
    };
    let host = hosts
        .iter()
        .find(|h| h.id == target.host_id && h.revision == target.revision)
        .ok_or("authorization_changed")?;
    let p = &host.profile;
    let details = format!(
        "SSH  ·  {}  ·  {}\n{}@{}  ·  端口 {}",
        p.alias, p.environment, p.login, p.address, p.port
    );
    let enabled = native_dialog(window.clone(), move |parent| confirm(parent, &details)).await?;
    let bash = if enabled {
        Some(history::random()?)
    } else {
        None
    };
    Ok(Plan {
        remote: Some((owner, target)),
        scope: history::scope(Some(host)),
        bash,
    })
}

pub(super) async fn forward(
    owner: OwnerClient,
    open: Open,
    mut keys: mpsc::Receiver<Input>,
    events: &mpsc::Sender<Event>,
) -> Result<(), &'static str> {
    let (mut output, mut input) =
        tokio::time::timeout(Duration::from_secs(5), owner.terminal(&open))
            .await
            .map_err(|_| "timeout")?
            .map_err(|_| "owner_unavailable")?;
    let send = async {
        while let Some(frame) = keys.recv().await {
            input.write(&frame).await.map_err(|_| "session_closed")?;
        }
        Ok(())
    };
    let receive = async {
        loop {
            let event = output.read().await.map_err(|_| "session_closed")?;
            let done = matches!(event, Event::Exit { .. } | Event::Error { .. });
            if events.send(event).await.is_err() || done {
                return Ok(());
            }
        }
    };
    tokio::select! { result=send=>result, result=receive=>result }
}
