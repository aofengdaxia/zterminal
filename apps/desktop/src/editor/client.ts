import { invoke } from "@tauri-apps/api/core";
import { createContext } from "react";
import { macHostsSupported, message, terminalSupported, type SavedHost } from "../owner";

export type DraftFile = { id: string; name: string; text: string; crlf: boolean; demo?: boolean };
export type Origin =
  | { op: "pick" }
  | { op: "path"; path: string }
  | { op: "local"; session: string; token: string }
  | { op: "remote"; path: string; host: SavedHost }
  | { op: "demo"; name: string };
export type Open = (origin: Origin, options?: { line?: number; beside?: boolean; question?: string }) => void;
export const OpenDocument = createContext<Open>(() => {});
export const supported = () => macHostsSupported() || terminalSupported();
export const editable = (name: string) =>
  /\.(?:ini|conf|config|properties|json|toml|ya?ml|md|markdown|html?|txt)$/i.test(name);
export const shortcut = macHostsSupported() ? "⌘ O" : "Ctrl Shift O";
export const request = <T = void>(request: object) => invoke<T>("document", { request });

export const samples: Record<string, string> = {
  "nginx.conf":
    "# 上传服务 · 示例\nserver {\n    listen 8080;\n    server_name example.test;\n\n    client_max_body_size 10m;\n    location /api/ {\n        proxy_pass http://upstream;\n        proxy_read_timeout 60s;\n    }\n}\n",
  "php.ini":
    "[PHP]\n; 资源限制\nmemory_limit = 128M\nmax_execution_time = 30\n\n; 上传限制\nupload_max_filesize = 8M\npost_max_size = 12M\n",
  "README.md":
    "# 发布手册\n\n先检查配置，再重载服务。\n\n## 检查清单\n\n- 核对部署目标\n- 备份当前版本\n- 检查响应\n\n> 先在测试环境验证。\n",
  "index.html":
    '<!doctype html>\n<html lang="zh-CN">\n  <head><title>服务状态</title></head>\n  <body>\n    <h1>服务状态</h1>\n    <p>所有服务均已启动。</p>\n  </body>\n</html>\n',
};

export function loadFile(origin: Origin) {
  if (origin.op === "demo")
    return Promise.resolve<DraftFile>({
      id: "demo-" + origin.name,
      name: origin.name,
      text: samples[origin.name],
      crlf: false,
      demo: true,
    });
  if (origin.op === "remote") {
    const { path, host } = origin;
    return request<DraftFile>({ op: "remote", target: { host_id: host.id, revision: host.revision }, path });
  }
  return request<DraftFile>(origin);
}

export function problem(error: unknown) {
  const code = String(error);
  const errors: Record<string, string> = {
    editor_io: "未能读写文件，请检查文件、目录权限及连接。",
    editor_permissions: "无法保留所属用户或权限，请用有权编辑此文件的账号打开。",
    editor_rename: "服务器不支持原子替换，原文件已保留。",
    editor_conflict: "原文件已被改动，已停止保存。请先复制草稿，再重新载入核对。",
    editor_unconfirmed: "无法确认写入结果。请先重新载入核对，避免重复写入。",
    editor_cleanup: "未能清理临时文件，请检查目标目录中的 .zt-edit- 文件。",
    editor_blocked: "此路径、文件类型或链接不支持编辑。请选择普通配置文件或文档。",
    editor_size: "编辑器支持 256 KiB 以内的文档。",
    editor_encoding: "仅支持 UTF-8 纯文本和统一的 LF 或 CRLF 换行。",
    editor_sensitive: "检测到可能的凭据或敏感信息，已拦截。请移除敏感值或缩小选区。",
    editor_no_backup: "还没有上一版。每次保存前会在本机加密保留一版。",
    editor_backup: "无法验证本机备份，请检查应用数据目录。",
    editor_closed: "文档会话已失效，请重新打开文件。",
    editor_limit: "最多同时编辑 24 个文档，请先关闭部分标签。",
    editor_busy: "当前文档正在处理中。",
    editor_excerpt: "请选中要解读或修改的片段，最多 80 行、6 KiB，问题不超过 1 KiB。",
    editor_reply: "回复无法安全应用。请缩小选区，明确要改的内容后重试。",
    model_missing: "请先在设置中保存一个可用的模型。",
    model_changed: "模型设置已变更，请重新提问。",
  };
  return errors[code] ?? message(code);
}
