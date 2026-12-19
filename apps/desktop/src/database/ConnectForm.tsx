import { useEffect, useState } from "react";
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
  const [error, setError] = useState("");
  const [profile, set] = useState(defaults("mysql"));
  const [save, remember] = useState(false);
  const update = (fields: Partial<Profile>) => set({ ...profile, ...fields });

  useEffect(() => {
    request<Connection[]>({ op: "list" })
      .then(setSaved)
      .catch((e) => setError(errorText(e)));
    if (macHostsSupported())
      void macHosts({ op: "list" }).then((result) => {
        if (result.kind === "hosts") setHosts(result.hosts);
      });
  }, []);
  async function act(action: Connect | { op: "forget"; key: string }) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (action.op === "forget") {
        await request(action);
        setSaved((old) => old.filter((c) => c.id !== action.key));
      } else await connect(action);
    } catch (e) {
      setError(errorText(e));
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
              set(defaults(profile.engine));
              setError("");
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
            <button
              className="icon-btn"
              disabled={busy}
              title="复制配置，新建连接"
              onClick={() => {
                set({ ...p, name: p.name + " 副本" });
                setError("");
                remember(false);
              }}
            >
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
            {macHostsSupported() && (
              <label>
                连接方式
                <select
                  value={profile.tunnel?.host_id ?? ""}
                  onChange={(e) => {
                    const host = hosts.find((h) => h.id === e.target.value);
                    update({
                      tunnel: host ? { host_id: host.id, revision: host.revision } : null,
                      tls: !host,
                    });
                  }}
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
            {profile.tunnel ? (
              <p>SSH 加密至跳板机。请确保跳板机到数据库的网络可信。</p>
            ) : (
              <label className="db-check">
                <input
                  type="checkbox"
                  checked={profile.tls}
                  onChange={(e) => update({ tls: e.target.checked })}
                />
                启用 TLS 并验证服务器身份{!profile.tls && <small>仅用于本机或可信网络</small>}
              </label>
            )}
            <label className="db-check">
              <input type="checkbox" checked={save} onChange={(e) => remember(e.target.checked)} />
              加密保存连接和密码到本机
            </label>
            {error && <p role="alert">{error}</p>}
            <div className="db-setup-foot">
              <p>
                <KeyRound />
                密码在下一步的系统窗口输入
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
