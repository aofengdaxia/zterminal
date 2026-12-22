import type { NewGrant, Rule, SavedHost } from "./owner";

export type Draft = {
  review?:boolean;
  account: string;
  uid: string;
  scope: string;
  path: string;
  args: string;
  cwd: string;
  kind: Rule["kind"];
  minutes: string;
  timeout: string;
  lines: string;
  bytes: string;
  sha256: string;
};

export function newDraft(kind: Rule["kind"] = "check"): Draft {
  return {
    account: "", uid: "", scope: "", path: "", args:"", cwd:"", kind, minutes: "60",
    lines: "30", timeout: kind === "check" || kind === "read_logs" ? "30" : "600", bytes: "", sha256: "",
  };
}

function integer(value: string, min: number, max: number) {
  return /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;
}

// UX checks only. The service authorizes every change independently.
export function buildGrant(h: SavedHost, draft: Draft): NewGrant | string {
  const { kind, path, scope, minutes, timeout, bytes, sha256 } = draft;
  const uid = draft.account === "manual" ? draft.uid : draft.account;
  if (!integer(uid, 1, 4294967294)) return "请选择独立的助手账号。";
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(scope)) return "操作标识限 1–64 位英文字母、数字、点、短横线或下划线。";
  if (!integer(minutes, 1, 1440)) return "有效期为 1–1440 分钟。";
  const max = kind === "check" || kind === "read_logs" ? 300 : 3600;
  if (!integer(timeout, 1, max)) return `单次超时为 1–${max} 秒。`;
  const encoded = new TextEncoder();
  const parts = path.slice(1).split("/");
  if (!path.startsWith("/") || encoded.encode(path).length > 512 || /[\p{Cc}\p{Cf}]/u.test(path)
    || parts.some((part) => !part || part === "." || part === ".." || encoded.encode(part).length > 255))
    return "请输入规范的远端绝对路径，不能包含空路径段、. 或 ..。";
  let rule: Rule;
  if (kind === "check") {
    if (!/^[/A-Za-z0-9_.-]+$/.test(path)) return "检查只允许单个可执行文件的绝对路径，不能附带参数或 Shell 语法。";
    const args = draft.args ? draft.args.replace(/\r?\n$/,"").split(/\r?\n/) : [];
    const cwd = draft.cwd.trim();
    const plain = (value:string)=>value.trim()===value && /^[-_./:+=,@% \p{L}\p{N}]+$/u.test(value) &&
      !/(?:password|passwd|secret|token|api[-_]?key|credential|密码|密钥|密碼|口令)/i.test(value) && encoded.encode(value).length<=256;
    if (args.length>16 || args.some(arg=>!plain(arg)) || args.reduce((n,a)=>n+encoded.encode(a).length,0)>1024)
      return "每行一个固定参数，最多 16 个，共 1024 字节。请去掉空行、Shell 语法或敏感内容。";
    if (cwd && cwd!=="/" && (!plain(cwd) || !cwd.startsWith("/") ||
      cwd.slice(1).split("/").some(p=>!p || p==="." || p===".."))) return "请填写规范的绝对工作目录，或留空使用登录目录。";
    rule = { kind, program: path, ...(args.length ? {args}:{}), ...(cwd ? {cwd}:{}) };
  } else if (kind === "read_logs") {
    if (parts.length < 2 || !path.endsWith(".log") || parts.some((part) => part.startsWith(".")))
      return "请选择专用目录中的 .log 文件，不能使用隐藏路径。";
    if (!integer(draft.lines, 1, 100)) return "日志行数应在 1–100 之间。";
    rule = { kind, source: path, max_lines: Number(draft.lines) };
  } else {
    if (parts.length < 2 || /^\.zterminal-.*\.part$/.test(parts.at(-1)!)) return "请选择专用目录中的普通文件，不能使用传输临时文件。";
    if (!integer(bytes, 0, 1073741824) || !/^[\da-f]{64}$/i.test(sha256))
      return "请选择已审核的本地副本，或核对文件字节数和 64 位 SHA-256。单文件上限 1 GiB。";
    const file = { bytes: Number(bytes), sha256: sha256.toLowerCase() };
    rule = kind === "upload" ? { kind, destination: path, ...file } : { kind, source: path, ...file };
  }
  return { op: "grant", host_id: h.id, if_revision: h.revision, uid: Number(uid), scope,
    ...(draft.review && {review_required:true}), ttl_seconds: Number(minutes) * 60, timeout_seconds: Number(timeout), rule };
}
