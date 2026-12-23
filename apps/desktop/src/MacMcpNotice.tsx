import { CircleAlert } from "lucide-react";
import { appBuild } from "./build";

const reopen = "按 ⌘Q 完全退出，再从访达的「应用程序」打开已安装的 zterminal。";
const replace = "按 ⌘Q 退出，用访达重新解压完整的 macOS 安装包，替换原应用后再打开。";
const issues: Record<string, [string, string]> = {
  mac_translocated: ["macOS 正在运行临时隔离副本", reopen],
  mac_location: ["当前打开的副本在「应用程序」之外", "若已安装，" + reopen + "也支持个人主目录中的「应用程序」。"],
  mac_relaunch: ["无法确认当前运行的应用位置", reopen],
  mac_bundle: ["当前应用的包结构不完整", replace],
  mac_missing: ["当前应用包缺少 zterminal-mcp", replace + "无需单独安装 CLI。"],
  mac_not_executable: ["当前账号无法执行应用或内置 MCP", replace + "请保留包内文件的执行权限。"],
  mac_permissions: ["当前账号无法读取应用包", "请在访达「显示简介」里检查当前账号对应用和所在文件夹的访问权限。"],
  mac_unsafe: ["应用路径包含链接、异常文件或不安全的权限", "请使用原始应用包，避免链接和其他用户可写的目录。" + replace],
  mac_owner: ["应用与内置 MCP 的文件归属异常", replace],
  mac_path: ["安装路径含有 IDE 可能误读的字符", "请退出应用，使用原名 zterminal.app，放到「应用程序」顶层后重新打开。"],
  mac_unknown: ["未找到可信的 zterminal-mcp", reopen + "若仍有问题，请确认使用的是完整的同版应用。"],
};

export function MacMcpNotice({issue}:{issue?:string|null}) {
  const code = issue && Object.hasOwn(issues, issue) ? issue : "mac_unknown";
  const [title, step] = issues[code];
  return <div className="mac-mcp-notice" role="status">
    <CircleAlert size={16} className="exec-warning" aria-hidden="true"/>
    <div>
      <strong className="exec-warning">{title}</strong>
      <p>{step}</p>
      <small><code>{appBuild} · {code}</code></small>
    </div>
  </div>;
}
