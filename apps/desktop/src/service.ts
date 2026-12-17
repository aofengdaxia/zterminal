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
export const desktopAvailable = isTauri;
export type VisibleHost = {
  id: string;
  alias: string;
  environment: string;
  permissions: { action: "upload" | "download" | "run_check" | "read_logs"; scope: string }[];
};
export type Discovery = { hosts: VisibleHost[] } | { error: string };

export async function readHosts(): Promise<Discovery> {
  if (!isTauri()) return { error: "仅桌面应用可以查看授权主机。" };
  try {
    return await invoke<{ hosts: VisibleHost[] }>("list_hosts");
  } catch (error) {
    switch (error) {
      case "access_denied":
        return { error: "当前应用未获授权。请通过受控启动器打开桌面应用。" };
      case "incompatible_protocol":
        return { error: "后台协议不兼容，请检查应用与后台的版本。" };
      case "result_too_large":
        return { error: "授权列表超出单次查询上限，请缩小授权范围。" };
      default:
        return { error: "后台不可用。请检查 zterminald 或重新启动授权会话。" };
    }
  }
}
