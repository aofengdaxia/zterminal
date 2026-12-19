import { useEffect, useState } from "react";
import { CircleAlert, CircleSlash, Copy, LoaderCircle, RefreshCw, X } from "lucide-react";
import { macHostsSupported, message } from "./owner";

export const phases = {
  preparing: "正在准备 SSH 连接",
  checking_host: "正在获取服务器身份",
  confirming: "等待确认连接",
  connecting: "正在连接服务器",
  authenticating: "正在验证登录信息",
  starting_shell: "正在启动远程 Shell",
};
export type Phase = keyof typeof phases;
export type ConnectionNotice = { phase: Phase; code?: string };

const titles: Record<string, string> = {
  ssh_timeout: "SSH 连接超时",
  authentication_timeout: "登录验证超时",
  shell_timeout: "远程 Shell 启动超时",
  connection_refused: "连接被拒绝",
  network_unreachable: "网络不可达",
  address_unresolved: "无法解析主机名",
  handshake_failed: "SSH 握手失败",
  handshake_closed: "SSH 握手期间连接关闭",
  handshake_reset: "SSH 连接被重置",
  invalid_banner: "SSH 版本信息异常",
  key_exchange_failed: "SSH 密钥交换失败",
  invalid_signature: "服务器签名验证失败",
  invalid_host_key: "无法解析服务器公钥",
  ssh_protocol: "SSH 协议异常",
  compat_unavailable: "兼容连接不可用",
  compat_handshake_failed: "兼容握手失败",
  algorithm_mismatch: "SSH 算法不兼容",
  authentication_failed: "登录验证失败",
  verification_required: "需要额外验证",
  host_key_changed: "服务器身份发生变化",
  cancelled: "已取消登录",
  startup_timeout: "终端未响应",
  prompt_unavailable: "无法打开确认窗口",
  local_key_missing: "缺少本地密钥",
  local_key_invalid: "本地密钥损坏",
  storage_permissions: "凭据文件权限异常",
  storage_corrupt: "凭据文件校验失败",
  pty_rejected: "服务器拒绝分配终端",
  shell_rejected: "服务器拒绝启动 Shell",
};

export function failureTitle(code: string) {
  return Object.hasOwn(titles, code) ? titles[code] : "SSH 连接失败";
}

const retryable = new Set([
  "handshake_failed", "handshake_closed", "handshake_reset", "key_exchange_failed",
  "algorithm_mismatch", "ssh_protocol", "invalid_host_key", "invalid_banner",
]);

export function ConnectionStatus({ notice, name, attempt, cancel, retry }: {
  notice: ConnectionNotice;
  name: string;
  cancel: () => void;
  attempt: { compatible: boolean; previous?: string };
  retry: (compatible: boolean, previous?: string) => void;
}) {
  const { phase, code } = notice;
  const cancelled = code === "cancelled";
  const [seconds, elapsed] = useState(0);
  const [copyLabel, setCopyLabel] = useState("复制诊断");
  const compatible = attempt.compatible;
  const offer = macHostsSupported() && code && !compatible && retryable.has(code);
  // Only allowlisted local codes. No server text, endpoint or user data in the clipboard.
  const detail = code && Object.hasOwn(titles, code) ? code : "unknown";
  const current = [compatible ? "libssh2" : "russh", phase, detail].join(" / ");
  const diagnostic = [attempt.previous, current].filter(Boolean).join("\n");
  async function copy() {
    try {
      await navigator.clipboard.writeText(diagnostic);
      setCopyLabel("已复制");
    } catch {
      setCopyLabel("请手动选中诊断信息");
    }
  }
  useEffect(() => {
    if (code || phase === "confirming") return;
    const since = Date.now();
    const timer = window.setInterval(() => elapsed(Math.floor((Date.now() - since) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [phase, code]);

  return (
    <div className="ssh-notice" data-state={cancelled ? "cancelled" : code ? "error" : "pending"}>
      <div className="ssh-details">
        <div className="ssh-heading" role={code && !cancelled ? "alert" : "status"}>
          {cancelled ? <CircleSlash /> : code ? <CircleAlert /> : <LoaderCircle className="ssh-spinner" />}
          <strong>{code ? failureTitle(code) : phases[phase]}</strong>
          {!code && phase !== "confirming" && <span aria-hidden="true">{seconds} 秒</span>}
        </div>
        <code>{name}{compatible && " · 兼容连接"}</code>
        {code && !cancelled && (
          <>
            <p>{message(code)}</p>
            <small>出错阶段 · {phases[phase].replace(/^正在/, "")}</small>
            {macHostsSupported() && <code className="ssh-diagnostic">{diagnostic}</code>}
          </>
        )}
        {!code && phase === "confirming" && <p>请在系统窗口确认连接目标。</p>}
        {code ? (
          <div className="ssh-actions">
            {offer && <button className="primary" onClick={() => retry(true, current)}
              title="尝试另一种 SSH 实现，仍会核对服务器指纹">兼容连接</button>}
            <button className={offer ? "secondary" : "primary"} onClick={() => retry(compatible)}
              title="新建会话，不重放命令"><RefreshCw />重新连接</button>
            {compatible && <button className="secondary" onClick={() => retry(false)}>默认连接</button>}
            {macHostsSupported() && !cancelled &&
              <button className="secondary" title="仅复制连接方式、阶段和错误代码" onClick={copy}>
                <Copy />{copyLabel}
              </button>}
          </div>
        ) : (
          <button className="secondary" onClick={cancel}><X />取消连接</button>
        )}
      </div>
    </div>
  );
}
