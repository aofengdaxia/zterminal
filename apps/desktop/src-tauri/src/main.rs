#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
mod owner;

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
    let client = zterminal_ipc::HostClient::from_launcher()
        .expect("unable to initialize host discovery channel");
    let builder = tauri::Builder::default().manage(client);
    #[cfg(target_os = "linux")]
    let builder = builder
        .manage(owner::Pending::default())
        .manage(owner::access::Reviewed::default())
        .invoke_handler(tauri::generate_handler![
            service_status,
            list_hosts,
            owner::manage_hosts,
            owner::confirm_host,
            owner::access::read_access,
            owner::access::review_local_file,
            owner::access::confirm_access
        ]);
    #[cfg(not(target_os = "linux"))]
    let builder = builder.invoke_handler(tauri::generate_handler![service_status, list_hosts]);
    builder
        .run(tauri::generate_context!())
        .expect("failed to run zterminal desktop");
}
