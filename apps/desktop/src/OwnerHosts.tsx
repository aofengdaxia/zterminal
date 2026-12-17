import { useEffect, useState } from "react";
import { ArrowLeft, KeyRound, Pencil, Plus, RefreshCw, Search, ShieldCheck, Trash2, UserCheck } from "lucide-react";
import { manage, message, type Challenge, type SavedHost, type Profile } from "./owner";
import "./owner.css";
import { OwnerAudit } from "./OwnerAudit";
import { OwnerAccess } from "./OwnerAccess";

const blank: Profile = {
  alias: "",
  address: "",
  port: 22,
  login: "",
  environment: "测试",
  method: "ed25519",
};
const methodName = { password: "密码", ed25519: "Ed25519 私钥" };
type Draft = { profile: Profile; existing?: SavedHost };

export function OwnerHosts() {
  const [items, show] = useState<SavedHost[]>();
  const [query, search] = useState("");
  const [draft, edit] = useState<Draft>();
  const [pending, inspect] = useState<Challenge>();
  const [confirmed, check] = useState(false);
  const [removing, remove] = useState<string>();
  const [busy, wait] = useState("正在读取主机…");
  const [error, fail] = useState("");
  const [notice, notify] = useState("");
  const [auditing, showAudit] = useState(false);
  const [accessHost, selectHost] = useState<string>();

  useEffect(() => {
    let active = true;
    void manage({ op: "list" }).then((reply) => {
      if (!active) return;
      if (reply.kind === "hosts") show(reply.hosts);
      if (reply.kind === "error") fail(message(reply.code));
      wait("");
    });
    return () => {
      active = false;
    };
  }, []);

  function reset() {
    inspect(undefined);
    check(false);
    remove(undefined);
    fail("");
    notify("");
  }
  function change(next?: Draft) {
    reset();
    edit(next);
  }
  async function refresh(success = "") {
    reset();
    if (success) search("");
    edit(undefined);
    wait("正在读取主机…");
    show(undefined);
    const result = await manage({ op: "list" });
    if (result.kind === "hosts") {
      show(result.hosts);
      notify(success);
    }
    if (result.kind === "error") fail(message(result.code));
    wait("");
  }
  async function readFingerprint() {
    if (!draft) return;
    reset();
    wait("正在读取 SSH 主机指纹…");
    const result = await manage({
      op: "inspect",
      profile: draft.profile,
      id: draft.existing?.id ?? null,
    });
    if (result.kind === "challenge") inspect(result);
    if (result.kind === "error") fail(message(result.code));
    wait("");
  }
  async function save() {
    if (!pending || !confirmed) return;
    wait("请在系统窗口中确认登录，等待验证…");
    const result = await manage({ op: "confirm", token: pending.token });
    if (result.kind === "saved") {
      await refresh("登录验证通过，主机已保存。");
      return;
    }
    reset();
    if (result.kind === "error") fail(message(result.code));
    wait("");
  }
  async function act(host: SavedHost, op: "test" | "delete") {
    reset();
    wait(op === "test" ? "正在验证登录…" : "正在删除…");
    const result = await manage({ op, id: host.id });
    if (result.kind === "deleted") {
      await refresh("已移除主机及其凭据。");
      return;
    }
    if (result.kind === "verified") notify(`${host.profile.alias} 登录成功，测试连接已关闭。`);
    if (result.kind === "error") {
      if (
        [
          "credential_locked",
          "keyring_unavailable",
          "storage_corrupt",
          "master_key_missing",
          "owner_unavailable",
          "access_denied",
        ].includes(result.code)
      ) {
        show(undefined);
        search("");
      }
      fail(message(result.code));
    }
    wait("");
  }

  const p = draft?.profile;
  const shown = items?.filter(({ profile }) =>
    [profile.alias, profile.address, profile.login, profile.environment].some((field) =>
      field.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );
  const changed = draft?.existing && pending && draft.existing.fingerprint !== pending.host.fingerprint;
  const back = () => (pending ? reset() : change());
  if (accessHost) {
    return <OwnerAccess hostId={accessHost} onBack={() => {
      selectHost(undefined);
      void refresh();
    }} />;
  }
  if (auditing && items) {
    return <OwnerAudit hosts={items} onBack={() => {
      showAudit(false);
      void refresh();
    }} />;
  }
  return (
    <section className="owner-panel" aria-label="管理 SSH 主机">
      {draft && p ? (
        <>
          <div className="owner-head">
            <button disabled={!!busy} onClick={back}>
              <ArrowLeft />
              返回
            </button>
            <strong>
              {pending ? "确认主机身份" : draft.existing ? "编辑 SSH 主机" : "新建 SSH 主机"}
            </strong>
          </div>
          {pending ? (
            <div className="owner-confirm">
              <p>
                {p.alias} · {p.environment} · {methodName[p.method]}
              </p>
              <code>
                {p.login}@{p.address} · {p.port}
              </code>
              {changed && <p role="alert">指纹与上次保存的不同。请先联系管理员确认更换原因。</p>}
              <div className="owner-print">
                <span>
                  <ShieldCheck />
                  主机公钥指纹
                </span>
                <code>{pending.host.fingerprint}</code>
              </div>
              <p>
                请通过服务器控制台或管理员提供的信息核对指纹。确认后将在系统窗口中
                {p.method === "password" ? "输入密码" : "选择私钥"}。
              </p>
              <label className="owner-check">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={!!busy}
                  onChange={(e) => check(e.target.checked)}
                />
                我已通过可信渠道核对该指纹
              </label>
              <button className="primary" disabled={!!busy || !confirmed} onClick={save}>
                <KeyRound />
                继续验证登录
              </button>
            </div>
          ) : (
            <form
              autoComplete="off"
              onSubmit={(e) => {
                e.preventDefault();
                void readFingerprint();
              }}
            >
              <fieldset disabled={!!busy}>
                <label>
                  主机名称
                  <input
                    required
                    maxLength={96}
                    autoFocus
                    placeholder="orders-test"
                    value={p.alias}
                    onChange={(e) => edit({ ...draft, profile: { ...p, alias: e.target.value } })}
                  />
                </label>
                <label>
                  环境
                  <input
                    required
                    maxLength={96}
                    value={p.environment}
                    onChange={(e) => edit({ ...draft, profile: { ...p, environment: e.target.value } })}
                  />
                </label>
                <label>
                  服务器地址
                  <input
                    required
                    maxLength={253}
                    spellCheck={false}
                    placeholder="域名或 IP"
                    value={p.address}
                    onChange={(e) => edit({ ...draft, profile: { ...p, address: e.target.value } })}
                  />
                </label>
                <label>
                  端口
                  <input
                    required
                    type="number"
                    min={1}
                    max={65535}
                    value={p.port || ""}
                    onChange={(e) => edit({ ...draft, profile: { ...p, port: Number(e.target.value) } })}
                  />
                </label>
                <label>
                  登录账号
                  <input
                    required
                    maxLength={64}
                    spellCheck={false}
                    value={p.login}
                    onChange={(e) => edit({ ...draft, profile: { ...p, login: e.target.value } })}
                  />
                </label>
                <label>
                  认证方式
                  <select
                    value={p.method}
                    onChange={(e) =>
                      edit({
                        ...draft,
                        profile: { ...p, method: e.target.value === "password" ? "password" : "ed25519" },
                      })
                    }
                  >
                    <option value="ed25519">Ed25519 私钥</option>
                    <option value="password">密码</option>
                  </select>
                </label>
              </fieldset>
              <p>
                将连接真实服务器。读取指纹时不会发送登录凭据。
                {draft.existing ? "验证成功后将替换原配置，并撤销这台主机的助手授权。" : ""}
              </p>
              <button type="submit" className="primary" disabled={!!busy}>
                <ShieldCheck />
                读取主机指纹
              </button>
            </form>
          )}
        </>
      ) : (
        <>
          <div className="owner-head">
            <div className="host-search">
              <Search />
              <input
                aria-label="搜索 SSH 主机"
                placeholder="名称、地址、账号或环境"
                disabled={!items?.length || !!busy}
                value={query}
                onChange={(event) => {
                  search(event.target.value);
                  remove(undefined);
                }}
              />
              <button
                className="icon-btn"
                title="刷新 SSH 主机"
                disabled={!!busy}
                onClick={() => void refresh()}
              >
                <RefreshCw />
              </button>
            </div>
            <button disabled={!items || !!busy} onClick={() => showAudit(true)}>
              审计记录
            </button>
            <button
              className="primary"
              disabled={!items || !!busy}
              onClick={() => change({ profile: blank })}
            >
              <Plus />
              新建 SSH 主机
            </button>
          </div>
          {items && (
            <div className="host-picker">
              {!items.length && <p>还没有保存的 SSH 主机。</p>}
              {items.length > 0 && !shown?.length && <p>没有匹配的 SSH 主机。</p>}
              {shown?.map((h) => (
                <article className="authorized-host" key={h.id}>
                  <header>
                    <strong>{h.profile.alias}</strong>
                    <span>{h.profile.environment}</span>
                  </header>
                  <code>
                    {h.profile.login}@{h.profile.address} · {h.profile.port}
                  </code>
                  <details>
                    <summary>{methodName[h.profile.method]} · 查看指纹</summary>
                    <code>{h.fingerprint}</code>
                  </details>
                  {removing === h.id ? (
                    <div className="owner-actions">
                      <span>同时删除凭据并撤销助手授权？</span>
                      <button onClick={() => remove(undefined)}>取消</button>
                      <button className="danger" onClick={() => void act(h, "delete")}>
                        确认删除
                      </button>
                    </div>
                  ) : (
                    <div className="owner-actions">
                      <button className="secondary" disabled={!!busy} onClick={() => void act(h, "test")}>
                        测试连接
                      </button>
                      <button disabled={!!busy} onClick={() => selectHost(h.id)}>
                        <UserCheck />
                        助手授权
                      </button>
                      <button
                        disabled={!!busy}
                        onClick={() => change({ profile: h.profile, existing: h })}
                      >
                        <Pencil />
                        编辑
                      </button>
                      <button disabled={!!busy} onClick={() => remove(h.id)}>
                        <Trash2 />
                        删除
                      </button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
          {items && <p className="discovery-note">此处会测试真实 SSH 登录，保存主机不会向助手授权。</p>}
        </>
      )}
      {busy && <p role="status">{busy}</p>}
      {error && <p role="alert">{error}</p>}
      {notice && (
        <p role="status" className="success">
          {notice}
        </p>
      )}
    </section>
  );
}
