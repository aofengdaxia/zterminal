#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[tauri::command]
async fn service_status() -> Result<String, String> {
    zterminal_ipc::status()
        .await
        .map(|status| status.to_string())
        .map_err(|_| "无法读取后台状态，请检查 zterminald 和本机通信目录。".into())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![service_status])
        .run(tauri::generate_context!())
        .expect("failed to run zterminal desktop");
}
