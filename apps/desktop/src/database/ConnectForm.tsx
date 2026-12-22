import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import {
  ArrowRight,
  CheckCircle2,
  Database,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  Unplug,
  X,
} from "lucide-react";
import { localTerminalSupported, type SavedHost } from "../owner";
import {
  engines,
  environments,
  stages,
  errorText,
  type Session,
  type Profile,
  type Connection,
} from "./client";
import { useConnection } from "./useConnection";
import { changeEngine, defaults, endpoint, normalized, parseAddress, sshHost } from "./connectionFields";
import { SavedConnections, SavedTarget } from "./SavedConnections";

function Elapsed({ since }: { since: number }) {
  const [seconds, set] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => set(Math.floor((Date.now() - since) / 1000)), 1000);
    return () => clearInterval(interval);
  }, [since]);
  return <small>{seconds} 秒</small>;
}

export function ConnectForm({ connect }: { connect: (session: Session) => void }) {
  const {
    saved,
    hosts,
    refresh,
    loading,
    pending,
    dial,
    stopped,
    report,
    error,
    fail,
    reset,
    notice,
    hint,
    forget,
  } = useConnection(connect);
  const [profile, set] = useState(defaults("mysql"));
  const [save, remember] = useState(false);
  const [editing, edit] = useState<Connection>();
  const busy = !!pending;
  const surface = useRef<HTMLDivElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const directAddress = useRef<string | null>(null);
  const stale = profile.tunnel && !sshHost(profile, hosts);
  const selected = pending?.saved ?? report?.saved ?? error?.failed;
  const testedRoute = report && sshHost(report.profile, hosts);
  useEffect(() => {
    if (error || report || busy || notice) alert.current?.scrollIntoView({ block: "nearest" });
  }, [error, report, busy, notice]);
  function update(fields: Partial<Profile>) {
    reset();
    const next = { ...profile, ...fields };
    if (!next.tunnel && (profile.host !== next.host || profile.port !== next.port) && !next.tls) {
      next.tls = true;
      next.custom_ca = false;
      hint("连接目标已变更，已恢复 TLS 验证。");
    }
    set(next);
  }
  function start(target?: Connection, copy = false) {
    reset();
    directAddress.current = null;
    const p = target?.profile;
    set(p ? { ...p, name: p.name + (copy ? " 副本" : "") } : defaults(profile.engine));
    edit(copy ? undefined : target);
    remember(!!target && !copy);
    if (surface.current) surface.current.scrollTop = 0;
  }
  function savedAction(op: "open" | "edit" | "copy" | "forget" | "test", item: Connection) {
    if (op === "edit" || op === "copy") return start(item, op === "copy");
    if (op === "forget") {
      void forget(item).then((ok) => {
        if (ok && editing?.id === item.id) start();
      });
      return;
    }
    if (op === "open") void dial({ op, key: item.id }, item.profile, item);
    else void dial({ op, source: { kind: "saved", key: item.id } }, item.profile, item);
  }
  function submit(test = false) {
    if (busy || !form.current?.reportValidity()) return;
    try {
      if (stale) throw "已保存的 SSH 主机已变更或移除，请重新选择连接方式。";
      const prepared = normalized(profile);
      const replace = editing?.id;
      if (test) void dial({ op: "test", source: { kind: "draft", profile: prepared, replace } }, prepared);
      else if (report?.ticket) void dial({ op: "enter", ticket: report.ticket, save }, prepared);
      else void dial({ op: "connect", profile: prepared, replace, save }, prepared);
    } catch (e) {
      reset();
      fail({ message: errorText(e) });
    }
  }
  function paste(e: ClipboardEvent<HTMLInputElement>) {
    try {
      const imported = parseAddress(e.clipboardData.getData("text/plain"), profile);
      if (!imported) return;
      e.preventDefault();
      update(imported);
      hint("已填入连接信息，请核对数据库、用户名和连接方式。");
    } catch (reason) {
      e.preventDefault();
      reset();
      fail({ message: errorText(reason) });
    }
  }
  function selectRoute(host?: SavedHost, sameMachine = false) {
    // 127.0.0.1 inside a tunnel refers to another machine.
    if (host && !profile.tunnel) directAddress.current = profile.host;
    const address = host ? profile.host : (directAddress.current ?? profile.host);
    update({
      tunnel: host ? { host_id: host.id, revision: host.revision } : null,
      tls: !host,
      custom_ca: false,
      host: sameMachine ? "127.0.0.1" : address,
    });
  }
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(profile.host.trim().toLowerCase());
  const matching = hosts.filter(
    (h) => h.profile.address?.toLowerCase() === profile.host.trim().toLowerCase(),
  );
  const directHost = matching.length === 1 ? matching[0] : undefined;

  return (
    <div className="database db-connect">
      <SavedConnections
        list={saved}
        hosts={hosts}
        current={selected?.id ?? editing?.id}
        busy={busy}
        loading={loading}
        create={() => start()}
        refresh={() => {
          reset();
          void refresh();
        }}
        onAction={savedAction}
      />
      <div className="db-setup" ref={surface}>
        <form
          ref={form}
          onSubmit={(e) => {
            e.preventDefault();
            if (!selected) submit();
          }}
          autoComplete="off"
        >
          {selected ? (
            <SavedTarget item={selected} hosts={hosts} />
          ) : (
            <>
              <div className="db-new-title">
                <h2>{editing ? "编辑数据库连接" : "新建数据库连接"}</h2>
                {editing ? (
                  <button type="button" className="secondary" disabled={busy} onClick={() => start()}>
                    取消编辑
                  </button>
                ) : (
                  <span>
                    <ShieldCheck />
                    默认只读
                  </span>
                )}
              </div>
              <fieldset disabled={busy}>
                <div className="db-engines">
                  {(["mysql", "postgres"] as const).map((k) => (
                    <button
                      type="button"
                      key={k}
                      aria-pressed={k === profile.engine}
                      onClick={() => update(changeEngine(profile, k))}
                    >
                      <Database />
                      {engines[k]}
                    </button>
                  ))}
                </div>
                <div className="db-pair db-named">
                  <label>
                    连接名称
                    <input
                      value={profile.name}
                      placeholder="选填，例如订单库"
                      onChange={(e) => update({ name: e.target.value })}
                    />
                  </label>
                  <label>
                    环境
                    <select
                      value={profile.environment ?? ""}
                      onChange={(e) =>
                        update({ environment: (e.target.value as Profile["environment"]) || undefined })
                      }
                    >
                      <option value="">未标记</option>
                      {Object.entries(environments).map(([key, value]) => (
                        <option key={key} value={key}>
                          {value}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="db-pair">
                  <label>
                    <span className="db-host-label">
                      {profile.tunnel ? "数据库地址（从 SSH 主机访问）" : "服务器地址"}{" "}
                      <small aria-hidden="true">可粘贴主机:端口或无密码连接串</small>
                    </span>
                    <input
                      required
                      spellCheck={false}
                      value={profile.host}
                      onPaste={paste}
                      placeholder="可粘贴地址:端口或无密码的连接串"
                      title="可粘贴 host:port 或不含密码和参数的连接串"
                      onChange={(e) => update({ host: e.target.value })}
                    />
                  </label>
                  <label>
                    端口
                    <input
                      required
                      type="number"
                      min={1}
                      max={65535}
                      value={profile.port || ""}
                      onChange={(e) => update({ port: Number(e.target.value) })}
                    />
                  </label>
                </div>
                <div className="db-pair">
                  <label>
                    数据库名
                    <input
                      placeholder={profile.engine === "postgres" ? "postgres" : "可留空，连接后选库"}
                      spellCheck={false}
                      value={profile.database}
                      onChange={(e) => update({ database: e.target.value })}
                    />
                  </label>
                  <label>
                    用户名
                    <input
                      required
                      spellCheck={false}
                      value={profile.user}
                      onChange={(e) => update({ user: e.target.value })}
                    />
                  </label>
                </div>
                <div className="db-security">
                  {localTerminalSupported() && (
                    <label>
                      连接方式
                      <select
                        value={stale ? "" : (profile.tunnel?.host_id ?? "")}
                        onChange={(e) => selectRoute(hosts.find((h) => h.id === e.target.value))}
                      >
                        {stale && (
                          <option value="" disabled>
                            请重选主机
                          </option>
                        )}
                        <option value={stale ? "direct" : ""}>直接连接</option>
                        {hosts.map((h) => (
                          <option key={h.id} value={h.id}>
                            SSH 隧道 · {h.profile.alias} ({h.profile.login ? h.profile.login + "@" : ""}
                            {h.profile.address})
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {!profile.tunnel && (
                    <label>
                      TLS 设置
                      <select
                        value={!profile.tls ? "off" : profile.custom_ca ? "custom" : "verify"}
                        onChange={(e) =>
                          update({ tls: e.target.value !== "off", custom_ca: e.target.value === "custom" })
                        }
                      >
                        <option value="verify">验证证书和主机名（推荐）</option>
                        <option value="custom">验证证书和主机名 · 自定义 CA</option>
                        <option value="off">不使用 TLS（仅限本机或可信网络）</option>
                      </select>
                    </label>
                  )}
                </div>
                {profile.tunnel ? (
                  <p>
                    数据库与 SSH 服务在同一台机器时，地址可填 127.0.0.1。SSH 只加密至该主机，后续链路需可信。
                  </p>
                ) : profile.custom_ca ? (
                  <p>连接时请选择数据库提供方的 CA 证书（PEM），请勿选择私钥。</p>
                ) : !profile.tls ? (
                  <p className="db-danger">连接未加密，请勿通过公网直连数据库。</p>
                ) : null}

                {profile.tunnel && (
                  <div className="db-route-tools">
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => update({ host: "127.0.0.1" })}
                      disabled={loopback}
                    >
                      使用 SSH 主机上的本机数据库
                    </button>
                    <button
                      type="button"
                      title="刷新 SSH 主机"
                      disabled={loading}
                      onClick={() => {
                        reset();
                        void refresh();
                      }}
                    >
                      <RefreshCw />
                      刷新主机
                    </button>
                  </div>
                )}
                {stale && <p className="db-danger">原 SSH 主机已变更，请重新选择隧道。</p>}
                <label className="db-check">
                  <input type="checkbox" checked={save} onChange={(e) => remember(e.target.checked)} />
                  {editing ? "登录成功后更新已保存的连接和密码" : "加密保存连接和密码到本机"}
                </label>
              </fieldset>
            </>
          )}
          <div className="db-feedback" ref={alert}>
            {pending && (
              <div className="db-wait" role="status">
                <LoaderCircle className="model-spin" />
                <strong>
                  {pending.cancel && pending.title !== "等待系统确认" ? (
                    "正在取消连接…"
                  ) : (
                    <>
                      {pending.title}
                      {pending.stage && <span className="db-current-stage">{stages[pending.stage]}</span>}
                    </>
                  )}
                </strong>
                <Elapsed key={pending.id} since={pending.start} />
                {!pending.cancel && pending.stage !== "saving" && (
                  <button type="button" onClick={stopped}>
                    取消连接
                  </button>
                )}
              </div>
            )}
            {notice && !pending && <p role="status">{notice}</p>}
            {report && (
              <div className="db-test-ok" role="status">
                <CheckCircle2 />
                <div>
                  <strong>
                    测试成功 · {engines[report.profile.engine]} {report.version} · {report.elapsed_ms} ms
                  </strong>
                  <p>
                    {!report.saved && (
                      <>
                        {report.profile.name} · {testedRoute && "SSH · " + testedRoute.alias + " · "}
                        {endpoint(report.profile)} / {report.profile.database} ·{" "}
                      </>
                    )}
                    {report.objects}
                    {report.more ? "+" : ""} 个可见对象{report.saved && " · 测试结束，未保留会话"}
                  </p>
                  {report.ticket && <p>两分钟内可直接连接，无需再输密码。尚未保存到本机。</p>}
                  {report.tools?.map(tool => (
                    <p key={tool.name} className={tool.state === "detected" ? undefined : "tool-warning"}>
                      {tool.name.endsWith("dump") ? "备份" : "恢复"} · {tool.name} {tool.version}
                      {tool.state === "older" && " · 版本低于服务器，请升级后再备份"}
                      {tool.state === "mysql_required" && " · 检测到 MariaDB 工具，请安装 MySQL 客户端"}
                      {tool.state === "missing" && " · 未找到，请安装对应的客户端工具"}
                      {tool.state === "unknown" && " · 无法确认版本，请检查本机工具"}
                    </p>
                  ))}
                </div>
                {!report.saved && (
                  <button className="icon-btn" type="button" title="关闭测试结果" onClick={reset}>
                    <X />
                  </button>
                )}
              </div>
            )}
            {error && (
              <div className="db-connect-error" role="alert">
                <strong>
                  {error.failed && error.failed.profile.name + " · "}
                  {error.message}
                </strong>
                {error.stage && <span className="db-error-stage">出错阶段 · {stages[error.stage]}</span>}
                {error.failed ? (
                  <div className="db-remedy">
                    <button type="button" onClick={() => start(error.failed)}>
                      编辑原连接
                    </button>
                    <button type="button" onClick={() => start(error.failed, true)}>
                      复制此连接并调整设置
                    </button>
                  </div>
                ) : error.code === "tls_unknown_issuer" && !profile.custom_ca ? (
                  <button type="button" onClick={() => update({ tls: true, custom_ca: true })}>
                    使用自定义 CA 证书
                  </button>
                ) : error.code === "tls_unavailable" ? (
                  loopback ? (
                    <p>确认是本机数据库且未启用 TLS 后，可在「TLS 设置」中选择「不使用 TLS」。</p>
                  ) : localTerminalSupported() ? (
                    <>
                      <p>可在「连接方式」中选择已保存的 SSH 主机。没有主机时，先从「＋ → 远程主机」添加。</p>
                      {directHost && (
                        <button type="button" onClick={() => selectRoute(directHost, true)}>
                          同机部署时，改用「{directHost.profile.alias}」的 SSH 隧道访问 127.0.0.1
                        </button>
                      )}
                    </>
                  ) : (
                    <p>公网连接请先开启 TLS，或通过已验证的 SSH 隧道访问本机转发端口。</p>
                  )
                ) : null}
              </div>
            )}
          </div>
          {selected ? (
            !busy && (
              <div className="db-setup-foot db-selected-actions">
                <button
                  type="button"
                  className="db-back"
                  title={report ? "关闭测试结果" : "返回连接表单"}
                  onClick={reset}
                >
                  返回表单
                </button>
                <div className="db-submit-buttons">
                  <button type="button" className="secondary" onClick={() => savedAction("test", selected)}>
                    <RefreshCw />
                    重新测试
                  </button>
                  {report?.saved && (
                    <button type="button" className="primary" onClick={() => savedAction("open", selected)}>
                      打开此连接 <ArrowRight />
                    </button>
                  )}
                </div>
              </div>
            )
          ) : (
            <div className="db-setup-foot">
              <p>
                <KeyRound />{" "}
                {report?.ticket
                  ? "将使用已测试的登录信息"
                  : profile.custom_ca
                    ? "先选择 CA 证书，再输入密码"
                    : editing
                      ? "编辑后需在系统窗口重新输入密码"
                      : "密码在下一步的系统窗口输入"}
              </p>
              <div className="db-submit-buttons">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => submit(true)}
                  disabled={busy || !!stale}
                >
                  <Unplug />
                  测试连接
                </button>
                <button className="primary" type="submit" disabled={busy || !!stale}>
                  连接数据库 <ArrowRight />
                </button>
              </div>
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
