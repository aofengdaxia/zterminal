//! Only coarse status crosses IPC. No host catalog, local paths or secrets.
use tauri::WebviewWindow;

#[derive(serde::Serialize)]
pub struct Health {
    owner: &'static str,
    binding: &'static str,
    missing: Vec<&'static str>,
}

#[cfg(windows)]
fn installed() -> bool {
    std::env::current_exe().is_ok_and(|p| p.with_file_name("zterminald.exe").is_file())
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

#[cfg(any(target_os = "linux", windows))]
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

#[cfg(any(target_os = "linux", windows))]
async fn owner_status(window: &WebviewWindow, binding: &str) -> &'static str {
    use zterminal_protocol::owner::{OwnerReply, OwnerRequest};
    if binding == "none" || binding == "restart" {
        return if installed() {
            "unconfigured"
        } else {
            "not_found"
        };
    }
    let Ok(client) = crate::owner::binding::client(window) else {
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
    #[cfg(any(target_os = "linux", windows))]
    let (owner, binding) = {
        let source = crate::owner::binding::source(&window);
        (owner_status(&window, source).await, source)
    };
    #[cfg(not(any(target_os = "linux", windows)))]
    let (owner, binding) = ("unpaired", "unsupported");
    let missing = crate::database::missing_tools();
    Ok(Health {
        owner,
        binding,
        missing,
    })
}

#[cfg(all(test, any(target_os = "linux", windows)))]
#[test]
fn identity_and_service_failures_have_distinct_repairs() {
    use std::io::ErrorKind::*;
    assert_eq!(failure(ConnectionRefused), "stopped");
    assert_eq!(failure(PermissionDenied), "identity");
    assert_eq!(failure(UnexpectedEof), "rejected");
    assert_eq!(failure(TimedOut), "timeout");
}
