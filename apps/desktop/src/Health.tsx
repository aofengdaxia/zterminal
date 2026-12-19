import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw } from "lucide-react";
import { macHostsSupported } from "./owner";

const status: Record<string, [string, string]> = {
  ready: ["认证服务正常", "已核对本机身份，可以管理 SSH 主机。"],
  not_found: ["未发现认证服务安装", "在标准安装位置及桌面程序旁未找到 zterminald。若已安装到其他目录，核对桌面启动器的 ZTERMINAL_AUTH_UID。"],
  unconfigured: ["尚未配置认证账号", "请在可信桌面启动器中设置 ZTERMINAL_AUTH_UID 为独立认证账号的 UID，再重新启动应用。"],
  stopped: ["未连接到认证服务", "请由独立认证账号启动服务，并检查 UID 和网络命名空间。"],
  identity: ["账号配置或身份不匹配", "用 id -u 核对桌面与认证账号。两者须不同，且均不能为 root。"],
  rejected: ["认证服务提前断开", "请核对 --owner-service 指定的桌面 UID 及双方版本。"],
  locked: ["认证账号的密钥库已锁定", "请在该账号中解锁默认密钥库，然后重新检查。"],
  keyring: ["无法访问密钥库", "在认证账号自己的 D-Bus 会话启动 Secret Service，确认默认密钥库可用。"],
  storage: ["认证存储异常", "请保留原数据和密钥，从可信备份核对完整性。"],
  timeout: ["认证服务响应超时", "请检查服务日志、会话和正在等待确认的操作。"],
  unavailable: ["无法确认服务状态", "请检查桌面安装版本和认证服务日志，然后重试。"],
  unpaired: ["助手执行机由命令行工具连接", "Mac 可通过独立的 zterminal-bridge 连接 Linux 执行机。请在助手账号下运行 zterminal status --json 核对执行机名称。桌面自检不读取助手的配对。"],
};
type Check = {owner: string; missing: string[]};
export function Health({retry}: {retry?: () => void}) {
  const [result, show] = useState<Check>();
  const [check, restart] = useState(0);
  const [failed, error] = useState(false);
  const mac = macHostsSupported();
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
  const [title,detail]=result ? status[result.owner] : ["",""];
  return <section className="desktop-health" aria-label="本机自检">
    {failed ? <p>无法完成自检，请确认桌面版本。</p> : !result ? <p role="status">正在检查本机配置…</p> : <>
      <strong>{title}</strong>
      <p>{detail}</p>
      {!mac && !["ready","locked","keyring","storage"].includes(result.owner) && <details>
        <summary>查看 Linux 配置步骤</summary>
        <ol>
          <li>将同版 zterminald 安装到可信目录，创建独立的非 root 认证账号。</li>
          <li>在认证账号的 D-Bus 会话解锁密钥库并运行 <code>zterminald --owner-service 桌面UID</code>。</li>
          <li>桌面账号用 <code>ZTERMINAL_AUTH_UID=认证UID zterminal-desktop</code> 启动。请用实际数字替换两个 UID。</li>
        </ol>
      </details>}
      {!retry && (result.missing.length ? <>
        <strong>备份或恢复工具缺失</strong><p>{result.missing.join("、")}。不影响直接查表和执行 SQL。</p>
        <details><summary>查看客户端安装方法</summary>
          <p>安装与数据库服务器版本兼容的命令行客户端。{mac ? "Homebrew 可安装 libpq 和 mysql-client。" : "Debian 或 Ubuntu 可安装 postgresql-client 和 mysql-client。"}请核对安装目录和可执行权限后重试。</p>
        </details>
      </> : <strong>已找到 MySQL 和 PostgreSQL 备份、恢复工具</strong>)}
    </>}
    <div className="modal-actions"><button className="secondary" disabled={!failed&&!result} onClick={()=>restart(n=>n+1)}>
      <RefreshCw/>重新检查
    </button></div>
  </section>;
}
