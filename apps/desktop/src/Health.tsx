import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw } from "lucide-react";
import { localShell, ownerSupported } from "./owner";

const status: Record<string, [string, string]> = {
  ready: ["认证服务正常", "已核对本机身份，可以管理 SSH 主机。"],
  not_found: ["未发现认证服务安装", "在标准安装位置及桌面程序旁未找到 zterminald。若已安装到其他目录，核对桌面启动器的 ZTERMINAL_AUTH_UID。"],
  unconfigured: ["尚未配置认证账号", "个人模式只需在「MCP 接入」登记 IDE。仅受管模式需要启动并绑定服务。"],
  stopped: ["未连接到认证服务", "请由独立认证账号启动服务，并检查 UID 和网络命名空间。"],
  identity: ["账号配置或身份不匹配", "用 id -u 核对桌面与认证账号。两者须不同，且均不能为 root。"],
  rejected: ["认证服务提前断开", "请核对服务启动时指定的桌面 UID 及双方版本。"],
  locked: ["认证账号的密钥库已锁定", "请在该账号中解锁默认密钥库，然后重新检查。"],
  keyring: ["无法访问密钥库", "在认证账号自己的 D-Bus 会话启动 Secret Service，确认默认密钥库可用。"],
  storage: ["认证存储异常", "请保留原数据和密钥，从可信备份核对完整性。"],
  timeout: ["认证服务响应超时", "请检查服务日志、会话和正在等待确认的操作。"],
  unavailable: ["无法确认服务状态", "请检查桌面安装版本和认证服务日志，然后重试。"],
  unpaired: ["助手执行机", "在「设置 → 执行机与助手」中选择配对，点击「测试连接」核对当前授权。助手账号下可用 zterminal status --json 确认实际执行机。"],
};
const windowsStatus: Record<string, [string, string]> = {
  not_found: ["未发现认证服务安装", "请安装包含 zterminald.exe 的同版 Windows 程序。"],
  unconfigured: ["尚未配置认证账号", "个人模式只需在「MCP 接入」登记 IDE。仅受管模式需要启动服务并绑定服务和助手的 SID。"],
  stopped: ["未连接到认证服务", "请核对服务已启动、服务 SID、助手 SID 和桌面账号。"],
  identity: ["账号配置或身份不匹配", "请在各账号运行 whoami /user 核对三个不同的 SID。"],
  rejected: ["认证服务提前断开", "请核对 --headless 指定的桌面账号、助手 SID 和程序版本。"],
};
type Check = {owner: string; missing: string[]; binding?: "launcher" | "saved" | "none" | "unavailable" | "restart" | "unsupported"};
const bindingErrors:Record<string,string> = {
  cancelled:"已取消，未更改服务绑定。",
  service_launcher:"本次启动由环境变量指定服务，请先核对启动器。",
  invalid_service_account:"请核对服务和助手账号，确认与当前登录账号不同。",
  owner_unavailable:"未能验证服务，请核对服务状态和账号，未保存绑定。",
  service_profile_changed:"服务绑定已变化，请退出并重新打开软件。",
  credential_locked:"服务凭据库已锁定，请在认证账号中解锁后重试。",
};
export function Health({retry}: {retry?: () => void}) {
  const [result, show] = useState<Check>();
  const [check, restart] = useState(0);
  const [failed, error] = useState(false);
  const shell = localShell();
  const [busy, wait] = useState(false);
  const [notice, announce] = useState("");
  async function bind(remove: boolean) {
    if (busy) return;
    wait(true);
    announce("");
    try {
      await invoke("bind_service", { remove });
      restart(n=>n+1);
    } catch (e) {
      announce(bindingErrors[String(e)] ?? "无法更新绑定，请检查本机应用目录权限，重新检查后再试。");
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    let active = true;
    show(undefined); error(false);
    invoke<Check>("desktop_health").then(r => {
      if (!active) return;
      if (!r || !Object.hasOwn(status,r.owner) || !Array.isArray(r.missing)) return error(true);
      show(r);
      if (r.owner === "ready" && check) retry?.();
    }).catch(() => { if (active) error(true); });
    return () => { active=false; };
  },[check]);
  const [title,detail] = result ? (shell === "PowerShell" && windowsStatus[result.owner]) || status[result.owner] : ["",""];
  return <section className="desktop-health" aria-label="本机自检">
    {failed ? <p>无法完成自检，请确认桌面版本。</p> : !result ? <p role="status">正在检查本机配置…</p> : <>
      {result.binding==="restart"
        ? <><strong>已解除绑定</strong><p>要重新绑定，请退出并重新打开软件。已打开的会话和助手授权不受影响。</p></>
        : <><strong>{title}</strong><p>{detail}</p></>}
      {result.binding==="launcher" && <p>本次服务身份由启动器设置。</p>}
      {result.binding==="unavailable" && <p>无法读取本机绑定，请检查应用目录权限。</p>}
      {ownerSupported() && (result.binding==="none" || result.binding==="saved") &&
        <button type="button" className="secondary" disabled={busy} onClick={()=>void bind(result.binding==="saved")}>
          {busy ? "请在系统窗口核对…" : result.binding==="saved" ? "解除本机绑定" : "绑定本机认证服务"}
        </button>}
      {notice && <p role="status">{notice}</p>}
      {ownerSupported() && result.binding!=="restart" && !["ready","locked","keyring","storage"].includes(result.owner) && (shell === "PowerShell" ? <details>
        <summary>查看 Windows 配置步骤</summary>
        <ol>
          <li>为桌面、助手和服务分别使用独立的普通 Windows 账号。用 <code>whoami /user</code> 查看各自的 SID。</li>
          <li>用服务账号运行 <code>zterminald.exe --headless 桌面SID --assistant-sid 助手SID</code>，替换为实际值并保持进程运行。</li>
          <li>点击「绑定本机认证服务」输入服务和助手的 SID。也可在桌面启动环境中设置 <code>ZTERMINAL_AUTH_SID</code> 为服务 SID，<code>ZTERMINAL_ASSISTANT_SID</code> 为助手 SID，重新打开应用。</li>
          <li>在受管主机上授权，再用助手账号进入「MCP 接入 → 高级接入 → 本机受管」，填服务 SID 检查权限。</li>
        </ol>
      </details> : <details>
        <summary>查看 Linux 配置步骤</summary>
        <ol>
          <li>将同版 zterminald 安装到可信目录，创建独立的非 root 认证账号。</li>
          <li>新环境用认证账号运行 <code>zterminald --headless 桌面UID</code>。旧密钥库继续使用 <code>zterminald --owner-service 桌面UID</code>，两种模式的主机和授权独立。</li>
          <li>点击「绑定本机认证服务」输入认证账号 UID。也可用 <code>ZTERMINAL_AUTH_UID=认证UID zterminal-desktop</code> 启动。请用实际数字替换两个 UID。</li>
          <li>在受管主机上授权，再用助手账号进入「MCP 接入 → 高级接入 → 本机受管」，填服务 UID 检查权限。</li>
        </ol>
      </details>)}
      {!retry && (result.missing.length ? <>
        <strong>备份或恢复工具缺失</strong><p>{result.missing.join("、")}。不影响直接查表和执行 SQL。</p>
        <details><summary>查看客户端安装方法</summary>
          <p>安装与数据库服务器版本兼容的命令行客户端。{shell === "PowerShell" ? "Windows 请使用官方安装程序将 PostgreSQL 和 MySQL 客户端安装到 Program Files。" : shell === "zsh" ? "Homebrew 可安装 libpq 和 mysql-client。" : "Debian 或 Ubuntu 可安装 postgresql-client 和 mysql-client。"}请核对安装目录和可执行权限后重试。</p>
        </details>
      </> : <strong>已找到 MySQL 和 PostgreSQL 备份、恢复工具</strong>)}
    </>}
    <div className="modal-actions"><button className="secondary" disabled={busy||(!failed&&!result)} onClick={()=>{announce("");restart(n=>n+1);}}>
      <RefreshCw/>重新检查
    </button></div>
  </section>;
}
