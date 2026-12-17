import { invoke, isTauri } from "@tauri-apps/api/core";

export type ServiceState = "checking" | "connected" | "unavailable" | "preview";
export type Diagnostic = { state: ServiceState; detail: string };

export async function readStatus(): Promise<Diagnostic> {
  if (!isTauri()) {
    return { state: "preview", detail: "浏览器预览无法访问本机后台。请通过 Tauri 打开桌面应用。" };
  }

  try {
    const detail = await invoke<string>("service_status");
    return { state: "connected", detail };
  } catch {
    return {
      state: "unavailable",
      detail: "无法读取后台状态。请启动 zterminald 并检查本机通信目录。",
    };
  }
}
