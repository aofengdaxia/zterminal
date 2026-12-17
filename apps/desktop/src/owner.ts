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
export type SavedHost = { id: string; profile: Profile; fingerprint: string; revision: string };
export type Challenge = { kind: "challenge"; token: string; host: SavedHost };
export type AuditEntry = {
  sequence: number;
  timestamp: number;
  event: string;
  uid: number;
  host_id: string | null;
  grant_id: string | null;
  task_id: string | null;
  action: "run_check" | "upload" | "download" | null;
  state: string | null;
  exit_code: number | null;
  elapsed_ms: number | null;
  bytes: number | null;
  reason: string | null;
};
export type AuditPage = { entries: AuditEntry[]; next: number; has_more: boolean; oldest: number | null };
export const stateNames: Record<string, string> = {
  running: "执行中", succeeded: "已完成", failed: "失败", interrupted: "已中断",
  cancelling: "取消中", cancelled: "已取消", unknown: "结果未知",
};
export const actionNames = { run_check: "检查", upload: "上传", download: "下载" };
export type ManagedTask = {
  id: string;
  uid: number;
  host_id: string;
  scope: string;
  action: keyof typeof actionNames;
  state: string;
  progress: null | {
    phase: string;
    transferred_bytes: number;
    total_bytes: number;
    verified_bytes: number;
    resumed_from: number;
  };
  created_at: number;
  elapsed_ms: number | null;
  exit_code: number | null;
  error: string | null;
};
export type LogLine = { sequence: number; stream: "stdout" | "stderr"; text: string };
export type TaskOutput = {
  task_id: string;
  lines: LogLine[];
  has_more: boolean;
  lost: boolean;
  state: string;
  next: number;
};
export type FileIdentity = { bytes: number; sha256: string };
export type Rule =
  | { kind: "check"; program: string }
  | ({ kind: "upload"; destination: string } & FileIdentity)
  | ({ kind: "download"; source: string } & FileIdentity);
type Permission = {
  uid: number;
  host_id: string;
  scope: string;
  timeout_seconds: number;
  rule: Rule;
};
export type Grant = Permission & { id: string; expires_at: number };
export type Access = { host: SavedHost; grants: Grant[]; accounts: Record<string, string> };
export type NewGrant = Permission & { op: "grant"; if_revision: string; ttl_seconds: number };
export type AccessChange = NewGrant | { op: "revoke"; grant_id: string };
type Action =
  | { op: "read_access"; hostId: string }
  | { op: "review_local_file" }
  | { op: "confirm_access"; hostId: string; request: AccessChange }
  | { op: "tasks" | "archive" }
  | { op: "stop_task"; task_id: string }
  | { op: "task_output"; task_id: string; after: number }
  | { op: "audit"; query: { archive: boolean; before: number; limit: number; uid?: number; host_id?: string; task_id?: string } }
  | { op: "list" }
  | { op: "inspect"; id: string | null; profile: Profile }
  | { op: "delete" | "test"; id: string }
  | { op: "confirm"; token: string };
type Reply =
  | { kind: "access"; access: Access }
  | { kind: "reviewed"; file: FileIdentity }
  | { kind: "granted"; grant: Grant }
  | { kind: "revoked" }
  | { kind: "tasks"; tasks: ManagedTask[]; aliases: Record<string, string> }
  | { kind: "task_output"; page: TaskOutput }
  | { kind: "stop_requested" }
  | { kind: "archived"; through: number; segments: number }
  | { kind: "audit"; page: AuditPage }
  | { kind: "hosts"; hosts: SavedHost[] }
  | Challenge
  | { kind: "saved"; id: string }
  | { kind: "verified" | "deleted" }
  | { kind: "error"; code: string };

const errors: Record<string, string> = {
  invalid_assistant: "请使用独立的助手账号。不能选择 root、维护者或认证服务账号。",
  invalid_grant: "授权信息无效。请检查助手 UID、操作范围、路径和时限。",
  grant_exists: "该账号已有同名、同类型的授权。请先撤销原授权或更换标识。",
  grant_missing: "授权已过期或已撤销，请刷新授权列表。",
  authorization_changed: "主机配置已更新。请重新核对目标后再授权。",
  invalid_local_file: "无法读取文件。请选择不超过 1 GiB 的普通文件，不支持软链接。",
  review_required: "文件摘要未通过核对，请重新选择已审核的本地副本。",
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
  capacity_reached: "已达到当前容量上限。请检查主机、授权及任务数量。",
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
    if (action.op === "read_access") {
      const access = await invoke<Access>("read_access", { hostId: action.hostId });
      return { kind: "access", access };
    }
    if (action.op === "review_local_file") {
      const file = await invoke<FileIdentity>("review_local_file");
      return { kind: "reviewed", file };
    }
    if (action.op === "confirm_access") {
      return await invoke<Reply>("confirm_access", { hostId: action.hostId, request: action.request });
    }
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
