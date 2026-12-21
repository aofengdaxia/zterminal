#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod close;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod database;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod editor;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod executor;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod file_drop;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod health;
#[cfg(target_os = "linux")]
mod owner;
mod terminal;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod vault;

fn packaged(window: &tauri::WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().map_err(|_| "owner_disabled")?;
    let internal = if cfg!(windows) {
        url.scheme() == "http" && url.host_str() == Some("tauri.localhost")
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    };
    if tauri::is_dev() || !internal || url.port().is_some() || window.label() != "main" {
        return Err("owner_disabled");
    }
    Ok(())
}

#[tauri::command]
async fn service_status() -> Result<String, String> {
    zterminal_ipc::status()
        .await
        .map(|status| status.to_string())
        .map_err(|_| "无法读取后台状态，请检查 zterminald 和本机通信目录。".into())
}

#[tauri::command]
async fn list_hosts(
    client: tauri::State<'_, zterminal_ipc::HostClient>,
) -> Result<zterminal_protocol::HostList, &'static str> {
    client.list().await.map_err(|error| error.code())
}

fn main() {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    executor::run_listener_if_requested();
    let client = zterminal_ipc::HostClient::from_launcher()
        .expect("unable to initialize host discovery channel");
    let builder = tauri::Builder::default()
        .manage(client)
        .manage(close::CloseGuard::default())
        .manage(terminal::Sessions::default())
        .on_page_load(|window, payload| {
            use tauri::Manager;
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                window.state::<close::CloseGuard>().clear();
            }
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            window.state::<file_drop::Drops>().clear();
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            window.state::<database::Sessions>().clear();
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            window.state::<editor::Documents>().clear();
            window.state::<terminal::Sessions>().close_all();
            #[cfg(target_os = "macos")]
            {
                window.state::<terminal::quick::bridge::Files>().clear();
                window.state::<terminal::quick::model::Pending>().clear();
            }
        })
        .on_window_event(|window, event| {
            use tauri::Manager;
            if let tauri::WindowEvent::CloseRequested { api, .. } = event
                && window.label() == "main"
                && window.state::<close::CloseGuard>().intercept()
            {
                api.prevent_close();
            }
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            if let tauri::WindowEvent::DragDrop(event) = event
                && window.label() == "main"
            {
                window.state::<file_drop::Drops>().handle(event);
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<close::CloseGuard>().clear();
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                window.state::<file_drop::Drops>().clear();
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                window.state::<database::Sessions>().clear();
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                window.state::<editor::Documents>().clear();
                window.state::<terminal::Sessions>().close_all();
                #[cfg(target_os = "macos")]
                {
                    window.state::<terminal::quick::bridge::Files>().clear();
                    window.state::<terminal::quick::model::Pending>().clear();
                }
            }
        });
    #[cfg(target_os = "linux")]
    let builder = builder
        .manage(owner::Pending::default())
        .manage(file_drop::Drops::default())
        .manage(database::Sessions::default())
        .manage(editor::Documents::default())
        .manage(owner::access::Reviewed::default())
        .invoke_handler(tauri::generate_handler![
            editor::document,
            close::watch_window_close,
            close::resolve_window_close,
            service_status,
            list_hosts,
            terminal::open_terminal,
            terminal::terminal_input,
            terminal::terminal_read,
            terminal::history::terminal_history,
            terminal::manuals::manuals,
            health::desktop_health,
            executor::executor_settings,
            executor::registration::mcp_clients,
            terminal::close_terminal,
            owner::files::desktop_transfer,
            file_drop::watch_drops,
            database::database_request,
            owner::manage_hosts,
            owner::confirm_host,
            owner::access::read_access,
            owner::access::review_local_file,
            owner::access::review_upload_digest,
            owner::access::confirm_access
        ]);
    #[cfg(target_os = "macos")]
    let builder = builder
        .manage(file_drop::Drops::default())
        .manage(database::Sessions::default())
        .manage(editor::Documents::default())
        .manage(terminal::quick::model::Pending::default())
        .manage(terminal::quick::bridge::Files::default())
        .invoke_handler(tauri::generate_handler![
            editor::document,
            close::watch_window_close,
            close::resolve_window_close,
            service_status,
            list_hosts,
            terminal::open_terminal,
            terminal::terminal_input,
            terminal::terminal_read,
            terminal::close_terminal,
            terminal::history::terminal_history,
            terminal::manuals::manuals,
            health::desktop_health,
            executor::executor_settings,
            executor::registration::mcp_clients,
            terminal::quick::model::bridge::mac_model,
            terminal::quick::bridge::mac_hosts,
            terminal::quick::bridge::mac_open_files,
            terminal::quick::bridge::mac_close_files,
            file_drop::watch_drops,
            database::database_request,
            terminal::quick::bridge::mac_local_files,
            terminal::quick::bridge::mac_upload_sources,
            terminal::quick::bridge::mac_list_files,
            terminal::quick::bridge::mac_file_tasks,
            terminal::quick::bridge::mac_transfer
        ]);
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        close::watch_window_close,
        close::resolve_window_close,
        service_status,
        list_hosts,
        terminal::open_terminal,
        terminal::terminal_input,
        terminal::terminal_read,
        terminal::close_terminal
    ]);
    let app = builder
        .build(tauri::generate_context!())
        .expect("failed to build zterminal desktop");
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    if !tauri::is_dev() {
        use tauri::Manager;
        // WebKit creates its cache below this root at Ready. A permissive
        // launcher umask would otherwise make the parent unsuitable for
        // private storage. Never chmod an existing directory on upgrade.
        if let Ok(base) = app.path().app_local_data_dir() {
            let _ = vault::prepare_base(&base);
        }
    }
    app.run(|app, event| {
        use tauri::Manager;
        // App-level quit (e.g. Command-Q) can bypass CloseRequested.
        if let tauri::RunEvent::ExitRequested {
            api, code: None, ..
        } = event
            && app.state::<close::CloseGuard>().intercept()
        {
            api.prevent_exit();
        }
    });
}
