import { useEffect, useRef, useState } from "react";
import { ArrowRight, CopyPlus, Database, KeyRound, LoaderCircle, Plus, Trash2 } from "lucide-react";
import { macHosts, macHostsSupported, type SavedHost } from "../owner";
import { request, engines, errorText, type Connection, type Connect, type Profile } from "./client";

function defaults(engine: Profile["engine"]): Profile {
  const pg = engine === "postgres";
  return {
    name: "",
    engine,
    port: pg ? 5432 : 3306,
    host: "127.0.0.1",
    user: pg ? "postgres" : "",
    database: pg ? "postgres" : "",
    tls: true,
    tunnel: null,
  };
}
export function ConnectForm({ connect }: { connect: (op: Connect) => Promise<void> }) {
  const [saved, setSaved] = useState<Connection[]>([]);
  const [hosts, setHosts] = useState<SavedHost[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; code?: string; failed?: Profile }>();
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) alert.current?.scrollIntoView({ block: "nearest" });
  }, [error]);
  const [profile, set] = useState(defaults("mysql"));
  const [save, remember] = useState(false);
  const directAddress = useRef<string | null>(null);
  const update = (fields: Partial<Profile>) => {
    setError(undefined);
    set({ ...profile, ...fields });
  };
  function copy(p: Profile) {
    directAddress.current = null;
    set({ ...p, name: p.name + " 副本" });
    setError(undefined);
    remember(false);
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

  useEffect(() => {
    request<Connection[]>({ op: "list" })
      .then(setSaved)
      .catch((e) => setError({ message: errorText(e) }));
    if (macHostsSupported())
      void macHosts({ op: "list" }).then((result) => {
        if (result.kind === "hosts") setHosts(result.hosts);
      });
  }, []);
  async function act(action: Connect | { op: "forget"; key: string }) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (action.op === "forget") {
        await request(action);
        setSaved((old) => old.filter((c) => c.id !== action.key));
      } else await connect(action);
    } catch (e) {
      setError({
        message: errorText(e),
        code: typeof e === "string" ? e : undefined,
        failed: action.op === "open" ? saved.find((c) => c.id === action.key)?.profile : undefined,
      });
    } finally {
      setBusy(false);
    }
  }
  function choose(engine: Profile["engine"]) {
    if (profile.engine === engine) return;
    const old = defaults(profile.engine);
    const next = defaults(engine);
    update({
      engine,
      port: next.port,
      database: profile.database === old.database ? next.database : profile.database,
      user: profile.user === old.user ? next.user : profile.user,
    });
  }
  return (
    <div className="database db-connect">
      <aside className="db-profiles">
        <div className="db-heading">
          <Database className="db-catalog" />
          <strong>数据库连接</strong>
          <div className="spacer" />
          <button
            className="icon-btn"
            aria-label="新建连接"
            disabled={busy}
            onClick={() => {
              directAddress.current = null;
              set(defaults(profile.engine));
              setError(undefined);
              remember(false);
            }}
          >
            <Plus />
          </button>
        </div>
        {!saved.length && <p>保存后可从这里直接连接。</p>}
        {saved.map(({ id, profile: p }) => (
          <div key={id} className="db-profile">
            <button
              disabled={busy}
              onClick={() => act({ op: "open", key: id })}
              title={p.user + "@" + p.host + ":" + p.port + " / " + p.database}
            >
              <strong>{p.name}</strong>
              <small>
                {engines[p.engine]} · {p.database}
              </small>
            </button>
            <button className="icon-btn" disabled={busy} title="复制配置，新建连接" onClick={() => copy(p)}>
              <CopyPlus />
            </button>
            <button
              className="icon-btn"
              disabled={busy}
              title="移除本机保存的连接"
              onClick={() => act({ op: "forget", key: id })}
            >
              <Trash2 />
            </button>
          </div>
        ))}
      </aside>
      <div className="db-setup">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const { host, user, database, name } = profile;
            void act({
              op: "connect",
              save,
              profile: {
                ...profile,
                host: host.trim(),
                user: user.trim(),
                database:
                  database.trim() || (profile.engine === "postgres" ? "postgres" : "information_schema"),
                name: name.trim() || (database.trim() ? database.trim() + " @ " : "") + host.trim(),
              },
            });
          }}
          autoComplete="off"
        >
          <h2>新建数据库连接</h2>
          <fieldset disabled={busy}>
            <div className="db-engines">
              {(["mysql", "postgres"] as const).map((k) => (
                <button type="button" key={k} aria-pressed={k === profile.engine} onClick={() => choose(k)}>
                  <Database />
                  {engines[k]}
                </button>
              ))}
            </div>
            <label>
              连接名称
              <input
                value={profile.name}
                placeholder="选填，例如订单库"
                onChange={(e) => update({ name: e.target.value })}
              />
            </label>
            <div className="db-pair">
              <label>
                {profile.tunnel ? "数据库地址（从 SSH 主机访问）" : "服务器地址"}
                <input
                  required
                  spellCheck={false}
                  value={profile.host}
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
              {macHostsSupported() && (
                <label>
                  连接方式
                  <select
                    value={profile.tunnel?.host_id ?? ""}
                    onChange={(e) => selectRoute(hosts.find((h) => h.id === e.target.value))}
                  >
                    <option value="">直接连接</option>
                    {hosts.map((h) => (
                      <option key={h.id} value={h.id}>
                        SSH 隧道 · {h.profile.alias}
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
              <p>数据库与 SSH 服务在同一台机器时，地址可填 127.0.0.1。SSH 只加密至该主机，后续链路需可信。</p>
            ) : profile.custom_ca ? (
              <p>连接时请选择数据库提供方的 CA 证书（PEM），请勿选择私钥。</p>
            ) : !profile.tls ? (
              <p className="db-danger">连接未加密，请勿通过公网直连数据库。</p>
            ) : null}
            <label className="db-check">
              <input type="checkbox" checked={save} onChange={(e) => remember(e.target.checked)} />
              加密保存连接和密码到本机
            </label>
            {error && (
              <div className="db-connect-error" role="alert" ref={alert}>
                <strong>
                  {error.failed && error.failed.name + " · "}
                  {error.message}
                </strong>
                {error.failed ? (
                  <button type="button" onClick={() => copy(error.failed!)}>
                    复制此连接并调整设置
                  </button>
                ) : error.code === "tls_unknown_issuer" && !profile.custom_ca ? (
                  <button type="button" onClick={() => update({ tls: true, custom_ca: true })}>
                    使用自定义 CA 证书
                  </button>
                ) : error.code === "tls_unavailable" ? (
                  loopback ? (
                    <p>确认是本机数据库且未启用 TLS 后，可在「TLS 设置」中选择「不使用 TLS」。</p>
                  ) : macHostsSupported() ? (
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
            <div className="db-setup-foot">
              <p>
                <KeyRound />
                {profile.custom_ca ? "先选择 CA 证书，再输入密码" : "密码在下一步的系统窗口输入"}
              </p>
              <button className="primary" type="submit">
                {busy ? (
                  <>
                    <LoaderCircle className="model-spin" />
                    请稍候
                  </>
                ) : (
                  <>
                    连接数据库
                    <ArrowRight />
                  </>
                )}
              </button>
            </div>
          </fieldset>
        </form>
      </div>
    </div>
  );
}
