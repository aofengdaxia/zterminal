import { useEffect, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { readHosts, type Discovery } from "./service";

const actions = { upload: "上传", download: "下载", run_check: "运行检查", read_logs: "读取日志" };

export function AuthorizedHosts() {
  const [result, setResult] = useState<Discovery>();
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    let timer: number;
    async function refresh() {
      const next = await readHosts();
      if (!active) return;
      setResult(next);
      timer = window.setTimeout(refresh, 5000);
    }
    void refresh();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [revision]);

  function reload() {
    setResult(undefined);
    setRevision((r) => r + 1);
  }
  useEffect(() => {
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, []);

  const hosts = result && "hosts" in result ? result.hosts : [];
  const shown = hosts.filter((h) =>
    [h.alias, h.id, h.environment].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <section aria-label="授权主机列表">
      <div className="host-search">
        <Search />
        <input
          autoFocus
          aria-label="搜索授权主机"
          placeholder="搜索别名、ID 或环境"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button className="icon-btn" title="刷新授权" disabled={!result} onClick={reload}>
          <RefreshCw />
        </button>
      </div>
      <div className="host-picker" aria-live="polite">
        {!result ? (
          <p>正在核对授权…</p>
        ) : "error" in result ? (
          <p>{result.error}</p>
        ) : !hosts.length ? (
          <p>当前身份尚未获授任何主机权限。</p>
        ) : !shown.length ? (
          <p>没有匹配的授权主机。</p>
        ) : (
          shown.map((h) => (
            <article key={h.id} className="authorized-host">
              <header>
                <strong>{h.alias}</strong>
                <span>{h.environment}</span>
              </header>
              <code>{h.id}</code>
              <ul>
                {h.permissions.map((p) => (
                  <li key={p.action + ":" + p.scope}>
                    {actions[p.action]} <code>{p.scope}</code>
                  </li>
                ))}
              </ul>
            </article>
          ))
        )}
      </div>
      <p className="discovery-note">这里只显示受管助手账号的权限。个人主机在「MCP 接入」登记 IDE 后自动可用，首次连接时需确认 SSH 指纹。</p>
    </section>
  );
}
