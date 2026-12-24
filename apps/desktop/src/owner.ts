import { invoke, isTauri } from "@tauri-apps/api/core";

export const ownerSupported = () => isTauri() && (navigator.userAgent.includes("Linux") || (localTerminalSupported() && localShell() === "PowerShell"));

export type LocalShell = "Bash" | "zsh" | "PowerShell";
export function shellForAgent(agent: string): LocalShell | undefined {
  if (/Windows NT/.test(agent)) return "PowerShell";
  if (/Macintosh/.test(agent)) return "zsh";
  if (/Linux/.test(agent)) return "Bash";
}
export const localShell = () => shellForAgent(navigator.userAgent);
export const localTerminalSupported = () => isTauri() && !!localShell() && !location.port &&
  (localShell() === "PowerShell"
    ? location.protocol === "http:" && location.hostname === "tauri.localhost"
    : location.protocol === "tauri:" && location.hostname === "localhost");
export const macShortcuts = () => localTerminalSupported() && localShell() === "zsh";
// Linux and Windows keep a separate service catalogue. Personal hosts live
// in the desktop vault and never acquire access to the daemon IPC by fallback.
export const personalHost = (host?: SavedHost | null) => localTerminalSupported() &&
  (!ownerSupported() || !host || host.id.startsWith("personal-"));
export const accountLabel = (id: number) => localShell() === "PowerShell"
  ? id === 1 ? "维护者" : id === 2 ? "助手" : "未识别账号"
  : "UID " + id;
export const terminalSupported = () => ownerSupported() && localTerminalSupported();

export type Profile = {
  alias: string;
  login: string;
  address: string;
  port: number;
  environment: string;
  method: "password" | "ed25519" | "key" | "certificate";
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
  review_id?: string;
  task_id: string | null;
  action: "run_check" | "read_logs" | "upload" | "download" | null;
  state: string | null;
  exit_code: number | null;
  elapsed_ms: number | null;
  bytes: number | null;
  reason: string | null;
};
export type AuditPage = { entries: AuditEntry[]; next: number; has_more: boolean; oldest: number | null };
export const phases: Record<string, string> = {
  preparing: "准备传输", checking_prefix: "核对已传内容", hashing: "计算源文件摘要",
  connecting: "正在连接", reading: "正在下载", comparing: "比对文件前缀", writing: "正在上传",
  verifying: "校验内容", publishing: "正在发布", cleaning: "正在清理", complete: "已结束",
};
export const stateNames: Record<string, string> = {
  running: "执行中", succeeded: "已完成", failed: "失败", interrupted: "已中断",
  cancelling: "取消中", cancelled: "已取消", unknown: "结果未知",
};
export const actionNames = { run_check: "检查", read_logs: "日志", upload: "上传", download: "下载" };
export type ManagedTask = {
  desktop?: boolean;
  download_available?: boolean;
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
  | { kind: "read_logs"; source: string; max_lines: number }
  | { kind: "check"; program: string; args?: string[]; cwd?: string }
  | ({ kind: "upload"; destination: string } & FileIdentity)
  | ({ kind: "download"; source: string } & FileIdentity);
type Permission = {
  review_required?: boolean;
  uid: number;
  host_id: string;
  scope: string;
  timeout_seconds: number;
  rule: Rule;
};
export type Grant = Permission & { id: string; expires_at: number };
type Review = {
  id:string; plan_id:string; uid:number; expires_at:number;
  book:{ run_id:string; version:number; steps:{action:keyof typeof actionNames; scope:string}[] };
};
export type Access = { host: SavedHost; grants: Grant[]; reviews?:Review[]; accounts: Record<string, string> };
export type NewGrant = Permission & { op: "grant"; if_revision: string; ttl_seconds: number };
export type AccessChange = NewGrant | { op:"decide"; id:string; plan_id:string; approve:boolean } | { op: "revoke"; grant_id: string };
export type HostTarget = { host_id: string; revision: string };
export type DirectoryEntry = { name: string; kind: "file" | "directory" | "link" | "other"; bytes: number | null; modified: number | null };
export type Cursor = { file: boolean; name: string };
export type Directory = { kind: "directory"; next?: Cursor; path: string; entries: DirectoryEntry[]; truncated: boolean };
export type Transfer =
  | { op: "upload"; target: HostTarget; directory: string; drop_token?: string }
  | { op: "download"; target: HostTarget; source: string; bytes: number; sha256: string }
  | { op: "save" | "resume" | "discard"; task_id: string };

export async function transfer(request: Transfer) {
  try {
    return { id: await invoke<string>("desktop_transfer", { request }) };
  } catch (reason) {
    return { error: reason === "cancelled" ? "已取消操作。" : message(typeof reason === "string" ? reason : "owner_unavailable") };
  }
}
type Action =
  | { op: "directory"; target: HostTarget; path: string | null; after?: Cursor }
  | { op: "read_access"; hostId: string }
  | { op: "review_local_file" | "review_upload_digest" }
  | { op: "confirm_access"; hostId: string; request: AccessChange }
  | { op: "tasks" | "archive" }
  | { op: "stop_task"; task_id: string }
  | { op: "task_output"; task_id: string; after: number }
  | { op: "audit"; query: { archive: boolean; before: number; limit: number; uid?: number; host_id?: string; task_id?: string } }
  | { op: "list" }
  | { op: "inspect"; id: string | null; profile: Profile; if_revision?:string }
  | { op: "delete" | "test"; id: string; if_revision?:string }
  | { op: "confirm"; token: string; field?: string };
type Reply =
  | Directory
  | { kind: "access"; access: Access }
  | { kind: "reviewed"; file: FileIdentity }
  | { kind: "granted"; grant: Grant }
  | { kind: "revoked" }
  | { kind: "decided" }
  | { kind: "tasks"; tasks: ManagedTask[]; aliases: Record<string, string> }
  | { kind: "task_output"; page: TaskOutput }
  | { kind: "stop_requested" }
  | { kind: "archived"; through: number; segments: number }
  | { kind: "audit"; page: AuditPage }
  | { kind: "hosts"; hosts: SavedHost[]; legacy?: boolean }
  | Challenge
  | { kind: "saved"; id: string }
  | { kind: "verified" | "deleted" }
  | { kind: "error"; code: string };

type PersonalRequest =
  | { op: "list" }
  | { op: "save"; profile: Profile; previous: HostTarget | null; keep_secret: boolean; field?: string }
  | { op: "delete"; target: HostTarget };

export async function personalHosts(request: PersonalRequest): Promise<Reply> {
  if (!localTerminalSupported()) return { kind: "error", code: "owner_disabled" };
  try {
    return await invoke<Reply>("mac_hosts", { request }) ?? { kind: "error", code: "storage_unavailable" };
  } catch (reason) {
    return { kind: "error", code: typeof reason === "string" ? reason : "storage_unavailable" };
  }
}

const errors: Record<string, string> = {
  local_key_missing: "本地加密密钥缺失。原文件已保留，请从同一份备份恢复完整的凭据目录。",
  local_key_invalid: "无法读取本地加密密钥。原文件已保留，请从同一份备份恢复完整的凭据目录。",
  storage_permissions: localShell() === "PowerShell" ? "请确认应用数据目录属于当前 Windows 用户，只有该用户、系统和管理员有访问权，且没有链接或联接点。" : "本地凭据目录或文件权限不安全。请确认归属当前账号，目录权限为 0700，文件为 0600，且没有链接。",
  invalid_certificate: "请选择与私钥匹配的 OpenSSH 用户证书，文件名通常以 -cert.pub 结尾。",
  file_unavailable: "文件读写失败，请检查权限和连接后刷新目录。",
  choose_local_folder: "地址不在主目录内。请点「选择目录」打开其他位置。",
  entry_changed: "文件已变动或列表已过期，请刷新后重试。",
  invalid_filename: "请输入有效文件名，不能包含斜杠或控制字符。",
  directory_not_empty: "目录不为空。为保护其中的文件，未执行删除。",
  directory_change_failed: "无法修改目录，请确认权限。只能删除空目录。",
  change_unknown: "连接中断，无法确认操作结果。请先刷新目录核对。",
  preview_unavailable: "无法启动系统快速查看。",
  preview_format: "此格式暂不支持快速查看。可下载后用本机应用打开。",
  preview_large: "快速查看仅支持不超过 64 MiB 的文件。",
  unsafe_folder: "请选用只有自己可以写入的本地目录。",
  transfer_unconfirmed: "暂时无法确认操作结果，请先查看任务记录并刷新目录。",
  transfer_storage: "无法读取或保存传输记录。请检查应用目录权限和可用空间。",
  transfer_busy: "任务状态已改变，请刷新后查看。",
  transfer_paused: "已暂停。可在任务记录中继续传输。",
  task_cancelled: "传输已取消，本次暂存已清理。",
  cleanup_unknown: "无法确认暂存文件是否已清理，请核对后再取消。",
  source_changed: "源文件内容已变化，已停止续传。请核对文件后新建任务。",
  prefix_mismatch: "暂存内容与源文件不一致，已停止续传。请取消并重新传输。",
  publication_unknown: "无法确认传输是否完成，请先刷新目录检查文件。",
  drop_expired: "拖入的文件已失效，请重新拖入。",
  upload_count: "每次请选择 1 至 96 个普通文件。",
  tree_limit: "文件夹最多 96 项（含目录）、12 层，单文件不超过 1 GiB。请拆分后传送。",
  tree_exists: "目标中已有同名项目，未合并或覆盖。请更换目标目录或先重命名。",
  tree_unsafe: "文件夹中有受保护的文件、链接、不可用的名称或无法读取的项目。请检查后重试。",
  duplicate_upload_name: "所选文件中有重名项，请分开上传，或先调整文件名。",
  directory_unavailable: "目录无法访问。请检查权限和路径，不能通过软链接进入。",
  destination_exists: "目标已存在。请使用新文件名，不会覆盖原文件。",
  file_not_approved: "所选文件和原任务的摘要或大小不符。",
  download_directory_unavailable: "请选用当前账号独占的目录（权限 0700），文件系统须支持匿名临时文件。",
  download_unavailable: "下载已领取或暂存已失效。请检查本地文件。",
  digest_mismatch: "摘要不匹配，已停止发布。",
  size_mismatch: "文件大小已变化，请刷新后核对。",
  invalid_destination: "请选用可信的远程目录，不能使用软链接。",
  unsafe_source: "仅允许读取真实路径中的普通文件。",
  service_unavailable: "与后台的连接已断开，请先查阅任务记录。",
  login_busy: "请先完成已打开的 SSH 登录，再重新连接。",
  ssh_timeout: "服务器未及时响应。请检查地址和 SSH 端口。若服务器限制来源，请确认安全组或防火墙的白名单已包含当前网络的出口 IP。",
  authentication_timeout: "服务器已响应，但登录验证未完成。请检查服务器的认证服务和网络状况。",
  shell_timeout: "登录已通过，但服务器未及时打开终端。请检查该账号的 Shell 和终端权限。",
  startup_timeout: "未收到桌面端的连接状态。请检查是否有待确认的窗口，然后重新连接。",
  address_unresolved: "无法解析服务器地址。请检查域名拼写、DNS 和 VPN 设置。",
  network_unreachable: "没有到目标地址的可用网络路径。请检查网络连接、VPN 或路由。",
  connection_refused: "目标端口拒绝了连接。请确认 SSH 服务正在监听所填端口，且防火墙允许访问。",
  algorithm_mismatch: "客户端和服务器没有共同支持的 SSH 算法。请检查服务器的主机密钥和加密算法配置。",
  prompt_unavailable: "无法显示系统对话框。请检查是否有其他窗口等待操作，再重试。",
  password_field_unavailable: "无法打开系统密码框，请重试或重新打开主机设置。",
  local_unavailable: "无法启动本地终端，请检查用户主目录和系统 Shell。",
  session_closed: "会话连接已断开，请核对主机配置与网络。",
  channel_rejected: "服务器拒绝打开 SSH 通道。",
  pty_rejected: "服务器拒绝分配交互终端，请检查账号的 PTY 权限。",
  shell_rejected: "服务器拒绝启动 Shell。",
  invalid_assistant: "请使用独立的助手账号。不能选择 root、维护者或认证服务账号。",
  invalid_grant: "授权信息无效。请检查助手账号、操作范围、路径和时限。",
  grant_exists: "该账号已有同名、同类型的授权。请先撤销原授权或更换标识。",
  grant_missing: "授权已过期或已撤销，请刷新授权列表。",
  authorization_changed: "主机配置已更新。请重新选择主机。",
  invalid_local_file: "无法读取文件。请选择不超过 1 GiB 的普通文件，不支持软链接。",
  invalid_file_digest: "请核对字节数（不超过 1 GiB）和 64 位十六进制 SHA-256。",
  review_required: "文件摘要未通过核对，请重新选择本地副本或核对异机文件摘要。",
  owner_disabled: "未配置独立认证服务。请在「本机自检」查看步骤。只想自己连接时可切换到「个人主机」。",
  owner_unavailable: "无法联系认证服务。请检查服务状态和桌面账号权限。",
  invalid_profile: "主机信息无效，请检查名称、地址、端口及登录账号。",
  duplicate_alias: "该名称已被使用，请换一个主机名称。",
  host_key_unknown: "服务器没有提供可验证的身份信息。",
  host_key_changed: "服务器身份与上次不同，已停止连接。请先联系管理员确认原因。",
  connection_failed: "无法连接到目标。请检查地址、SSH 端口、网络和服务器的 IP 白名单。",
  handshake_failed: "TCP 已连接，但 SSH 握手未完成。请确认此端口提供 SSH 服务。",
  handshake_closed: "TCP 已连接，SSH 握手完成前连接就被关闭。请检查服务器的 SSH 日志和连接限制。",
  handshake_reset: "网络连接在 SSH 握手期间被重置。请检查安全组、防火墙或服务器连接限制。",
  invalid_banner: "没有收到有效的 SSH 版本信息。请检查端口和服务器上的 SSH 服务。",
  key_exchange_failed: "双方未能完成密钥交换，尚未发送登录凭据。",
  invalid_signature: "无法验证握手签名或数据完整性。连接已停止，请联系管理员核实服务器身份。",
  invalid_host_key: "无法读取服务器提供的主机公钥。请核实主机密钥格式和 SSH 服务配置。",
  ssh_protocol: "服务器在握手时返回了不符合 SSH 协议的数据，已停止连接。",
  compat_unavailable: "无法初始化兼容连接。请使用默认方式重新连接。",
  compat_handshake_failed: "兼容连接也未完成 SSH 握手。请复制下方诊断信息，便于进一步排查。",
  authentication_failed: "登录失败，请检查用户名和登录方式，必要时编辑主机更新密码或私钥。",
  verification_required: "服务器需要额外的身份验证，已停止自动登录。",
  confirmation_expired: "本次确认已失效，请重新连接。",
  invalid_credential: "请检查输入的密码、私钥文件或私钥口令。",
  keyring_unavailable: "无法访问认证账号的系统密钥库，请检查 Secret Service。",
  credential_locked: "系统密钥库已锁定，请在认证账号中解锁后重试。",
  credential_missing: "缺少登录凭据，请编辑主机重新配置。",
  master_key_missing: "系统密钥库中缺少唯一的解锁密钥，已保留原文件。",
  storage_corrupt: "凭据文件无法通过完整性验证，已停止读写。请检查密钥和文件是否来自同一份备份。",
  storage_unavailable: "无法访问凭据文件，请检查应用数据目录和磁盘空间。",
  capacity_reached: "已达到当前容量上限。请检查主机、授权及任务数量。",
  cancelled: "已取消操作。",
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
    if (action.op === "review_local_file" || action.op === "review_upload_digest") {
      const file = await invoke<FileIdentity>(action.op);
      return { kind: "reviewed", file };
    }
    if (action.op === "confirm_access") {
      return await invoke<Reply>("confirm_access", { hostId: action.hostId, request: action.request });
    }
    return await (action.op === "confirm"
      ? invoke<Reply>("confirm_host", { token: action.token, ...(action.field && {field: action.field}) })
      : invoke<Reply>("manage_hosts", { request: action }));
  } catch (reason) {
    return { kind: "error", code: typeof reason === "string" ? reason : "owner_unavailable" };
  }
}

export function message(code: string) {
  return Object.hasOwn(errors, code) ? errors[code] : "操作未完成，请刷新后检查认证服务。";
}
