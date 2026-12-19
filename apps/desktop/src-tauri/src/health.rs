//! Only coarse status crosses IPC. No host catalog, local paths or secrets.
use tauri::WebviewWindow;

#[derive(serde::Serialize)]
pub struct Health {
    owner: &'static str,
    missing: Vec<&'static str>,
}

#[cfg(target_os = "linux")]
fn installed() -> bool {
    use std::os::unix::fs::PermissionsExt;
    let candidate = std::env::current_exe()
        .ok()
        .map(|p| p.with_file_name("zterminald"));
    candidate
        .into_iter()
        .chain(
            [
                "/usr/local/bin/zterminald",
                "/usr/bin/zterminald",
                "/opt/zterminal/bin/zterminald",
            ]
            .map(Into::into),
        )
        .any(|p| {
            p.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}

#[cfg(target_os = "linux")]
fn failure(kind: std::io::ErrorKind) -> &'static str {
    use std::io::ErrorKind::*;
    match kind {
        PermissionDenied => "identity",
        ConnectionReset | UnexpectedEof | BrokenPipe => "rejected",
        ConnectionRefused | NotFound => "stopped",
        TimedOut => "timeout",
        _ => "unavailable",
    }
}

#[cfg(target_os = "linux")]
async fn owner_status() -> &'static str {
    use zterminal_ipc::owner::OwnerClient;
    use zterminal_protocol::owner::{OwnerReply, OwnerRequest};
    if std::env::var_os("ZTERMINAL_AUTH_UID").is_none() {
        return if installed() {
            "unconfigured"
        } else {
            "not_found"
        };
    }
    let Ok(client) = OwnerClient::configured() else {
        return "identity";
    };
    match tokio::time::timeout(
        std::time::Duration::from_secs(5),
        client.call(OwnerRequest::List, &[]),
    )
    .await
    {
        Err(_) => "timeout",
        Ok(Err(error)) => failure(error.kind()),
        Ok(Ok(OwnerReply::Hosts { .. })) => "ready",
        Ok(Ok(OwnerReply::Error { code })) => match code.as_str() {
            "credential_locked" => "locked",
            "keyring_unavailable" => "keyring",
            "access_denied" => "identity",
            "master_key_missing" | "storage_corrupt" => "storage",
            _ => "unavailable",
        },
        _ => "unavailable",
    }
}

#[tauri::command]
pub async fn desktop_health(window: WebviewWindow) -> Result<Health, &'static str> {
    crate::packaged(&window)?;
    #[cfg(target_os = "linux")]
    let owner = owner_status().await;
    #[cfg(target_os = "macos")]
    let owner = "unpaired";
    let missing = crate::database::missing_tools();
    Ok(Health { owner, missing })
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn identity_and_service_failures_have_distinct_repairs() {
    use std::io::ErrorKind::*;
    assert_eq!(failure(ConnectionRefused), "stopped");
    assert_eq!(failure(PermissionDenied), "identity");
    assert_eq!(failure(UnexpectedEof), "rejected");
    assert_eq!(failure(TimedOut), "timeout");
}
