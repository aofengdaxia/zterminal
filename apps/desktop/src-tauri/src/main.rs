#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod close;
mod database;
mod editor;
mod executor;
mod file_drop;
mod health;
mod local_fs;
#[cfg(any(target_os = "linux", windows))]
mod owner;
mod recent;
mod terminal;
#[cfg_attr(windows, path = "vault_windows.rs")]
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
    terminal::quick::personal::run_if_requested();
    executor::run_listener_if_requested();
    let client = zterminal_ipc::HostClient::from_launcher()
        .expect("unable to initialize host discovery channel");
    let builder = tauri::Builder::default()
        .manage(client)
        .manage(close::CloseGuard::default())
        .manage(editor::Documents::default())
        .manage(terminal::Sessions::default())
        .on_page_load(|window, payload| {
            use tauri::Manager;
            let _ = window.run_on_main_thread(terminal::quick::password::clear);
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                window.state::<close::CloseGuard>().clear();
            }
            window.state::<file_drop::Drops>().clear();
            window.state::<database::Sessions>().clear();
            window.state::<editor::Documents>().clear();
            window.state::<terminal::Sessions>().close_all();
            {
                window.state::<terminal::quick::bridge::Files>().clear();
                window.state::<terminal::quick::model::Pending>().clear();
            }
        })
        .on_window_event(|window, event| {
            use tauri::Manager;
            if matches!(event, tauri::WindowEvent::Focused(false)) {
                terminal::quick::password::conceal();
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event
                && window.label() == "main"
                && window.state::<close::CloseGuard>().intercept()
            {
                api.prevent_close();
            }
            if let tauri::WindowEvent::DragDrop(event) = event
                && window.label() == "main"
            {
                window.state::<file_drop::Drops>().handle(event);
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                terminal::quick::password::clear();
                window.state::<close::CloseGuard>().clear();
                window.state::<file_drop::Drops>().clear();
                window.state::<database::Sessions>().clear();
                window.state::<editor::Documents>().clear();
                window.state::<terminal::Sessions>().close_all();
                {
                    window.state::<terminal::quick::bridge::Files>().clear();
                    window.state::<terminal::quick::model::Pending>().clear();
                }
            }
        });
    #[cfg(any(target_os = "linux", windows))]
    let builder = builder
        .manage(owner::Pending::default())
        .manage(owner::binding::Binding::default())
        .manage(owner::access::Reviewed::default());
    let builder = builder
        .manage(file_drop::Drops::default())
        .manage(database::Sessions::default())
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
            terminal::script::terminal_script,
            terminal::terminal_read,
            terminal::close_terminal,
            terminal::history::terminal_history,
            terminal::manuals::manuals,
            health::desktop_health,
            #[cfg(any(target_os = "linux", windows))]
            owner::binding::bind_service,
            executor::executor_settings,
            executor::registration::mcp_clients,
            executor::registration::personal::personal_mcp,
            executor::registration::mcp_diagnostics,
            terminal::quick::model::bridge::mac_model,
            terminal::quick::bridge::mac_hosts,
            terminal::quick::password::host_password,
            terminal::quick::bridge::mac_open_files,
            terminal::quick::bridge::mac_close_files,
            file_drop::watch_drops,
            database::database_request,
            terminal::quick::bridge::mac_local_files,
            terminal::quick::bridge::mac_upload_sources,
            terminal::quick::bridge::mac_list_files,
            terminal::quick::bridge::mac_file_tasks,
            terminal::quick::bridge::mac_transfer,
            #[cfg(any(target_os = "linux", windows))]
            owner::files::desktop_transfer,
            #[cfg(any(target_os = "linux", windows))]
            owner::manage_hosts,
            #[cfg(any(target_os = "linux", windows))]
            owner::confirm_host,
            #[cfg(any(target_os = "linux", windows))]
            owner::access::read_access,
            #[cfg(any(target_os = "linux", windows))]
            owner::access::review_local_file,
            #[cfg(any(target_os = "linux", windows))]
            owner::access::review_upload_digest,
            #[cfg(any(target_os = "linux", windows))]
            owner::access::confirm_access,
        ]);
    let app = builder
        .build(tauri::generate_context!())
        .expect("failed to build zterminal desktop");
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
