import { invoke, isTauri } from "@tauri-apps/api/core";

export const ownerSupported = () => isTauri() && navigator.userAgent.includes("Linux");

export type Profile = {
  alias: string;
  login: string;
  address: string;
  port: number;
  environment: string;
  method: "password" | "ed25519";
};
export type SavedHost = { id: string; profile: Profile; fingerprint: string };
export type Challenge = { kind: "challenge"; token: string; host: SavedHost };
type Action =
  | { op: "list" }
  | { op: "inspect"; id: string | null; profile: Profile }
  | { op: "delete" | "test"; id: string }
  | { op: "confirm"; token: string };
type Reply =
  | { kind: "hosts"; hosts: SavedHost[] }
  | Challenge
  | { kind: "saved"; id: string }
  | { kind: "verified" | "deleted" }
  | { kind: "error"; code: string };

const errors: Record<string, string> = {
  owner_disabled: "请使用已配置独立认证服务的 Linux 桌面安装版。",
  owner_unavailable: "无法联系认证服务。请检查服务状态和桌面账号权限。",
  invalid_profile: "主机信息无效，请检查名称、地址、端口及登录账号。",
  duplicate_alias: "该名称已被使用，请换一个主机名称。",
  host_key_unknown: "无法核对服务端主机密钥。",
  host_key_changed: "主机指纹不匹配，已停止登录。请联系管理员核实变更。",
  connection_failed: "无法连接到目标，请核对地址、端口和网络。",
  handshake_failed: "SSH 握手失败，请检查端口和服务端支持的算法。",
  authentication_failed: "登录失败，请核对账号及凭据。原配置未更改。",
  verification_required: "服务器需要额外的身份验证，已停止自动登录。",
  confirmation_expired: "本次确认已失效，请重新读取主机指纹。",
  invalid_credential: "请提供有效密码或未加密的 OpenSSH Ed25519 私钥。",
  keyring_unavailable: "无法访问认证账号的系统密钥库，请检查 Secret Service。",
  credential_locked: "系统密钥库已锁定，请在认证账号中解锁后重试。",
  credential_missing: "缺少登录凭据，请编辑主机重新配置。",
  master_key_missing: "系统密钥库中缺少唯一的解锁密钥，已保留原文件。",
  storage_corrupt: "主机文件无法通过完整性验证，已停止读取和写入。",
  storage_unavailable: "无法访问主机配置文件，请检查认证账号的数据目录。",
  capacity_reached: "已达到当前主机或凭据库容量上限。",
  cancelled: "已取消。请重新读取指纹后再继续。",
  access_denied: "当前账号未获准管理 SSH 主机。",
  not_found: "主机已不存在，请刷新列表。",
  timeout: "操作超时。请先刷新列表核对结果。",
};

// Only an opaque one-use approval token goes back to the native dialog.
// Never display arbitrary transport errors, record secrets or cache host data.
export async function manage(action: Action): Promise<Reply> {
  if (!ownerSupported()) return { kind: "error", code: "owner_disabled" };
  try {
    return await (action.op === "confirm"
      ? invoke<Reply>("confirm_host", { token: action.token })
      : invoke<Reply>("manage_hosts", { request: action }));
  } catch (reason) {
    return { kind: "error", code: typeof reason === "string" ? reason : "owner_unavailable" };
  }
}

export function message(code: string) {
  return Object.hasOwn(errors, code) ? errors[code] : "操作未完成，请刷新后检查认证服务。";
}
