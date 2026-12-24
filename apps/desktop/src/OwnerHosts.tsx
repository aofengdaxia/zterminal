import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, FolderClosed, KeyRound, Pencil, Plus, RefreshCw, Search, Server, SquareTerminal, Trash2, UserCheck } from "lucide-react";
import { personalHosts, terminalSupported, manage, message, localTerminalSupported, type SavedHost, type Profile } from "./owner";
import { Health } from "./Health";
import { HostPassword } from "./HostPassword";
import { OwnerAudit } from "./OwnerAudit";
import { OwnerAccess } from "./OwnerAccess";
import { parseSshAddress, targetConflicts, targetLabel, type SshTarget } from "./sshAddress";
import "./owner.css";

const blank: Profile = { alias: "", address: "", port: 22, login: "", environment: "默认", method: "password" };
const methodName = { password: "密码", ed25519: "Ed25519 私钥", key: "SSH 私钥", certificate: "SSH 用户证书" };
const target = (h: SavedHost) => ({ host_id: h.id, revision: h.revision });
const listHosts = (personal: boolean) => personal ? personalHosts({ op: "list" }) : manage({ op: "list" });
type Draft = { profile: Profile; existing?: SavedHost; replace?: boolean };
type Props = { files: boolean; settings?: boolean; visible?: boolean; openShell: (host: SavedHost) => void; openFiles: (host: SavedHost) => void };

export function OwnerHosts(props: Props) {
  const [personal, choose] = useState(localTerminalSupported);
  return <HostList {...props} key={String(personal)} personal={personal} choose={choose}/>;
}
function HostList({ files, openShell, openFiles, personal, choose, settings, visible = true }: Props & {
  personal: boolean; choose: (value: boolean) => void;
}) {
  const live = localTerminalSupported();
  const open = files ? openFiles : openShell;
  const active = useRef(false);
  const [items, show] = useState<SavedHost[]>();
  const [legacy, markLegacy] = useState(false);
  const [query, search] = useState("");
  const [draft, edit] = useState<Draft>();
  const [field, setField] = useState<string>();
  const [pendingTarget, preview] = useState<SshTarget>();
  const [rejectedPaste, rejectPaste] = useState(false);
  const [securityOpen, showSecurity] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const addressBlocked = !!pendingTarget || rejectedPaste;
  const priorAddress = useRef("");
  const [removing, remove] = useState<string>();
  const [busy, wait] = useState("正在读取主机…");
  const [error, fail] = useState("");
  const [notice, notify] = useState("");
  const [auditing, showAudit] = useState(false);
  const [accessHost, selectHost] = useState<string>();

  useLayoutEffect(() => {
    // Reveal the new message above the pinned controls in a short dialog.
    if (!securityOpen && !rejectedPaste && !pendingTarget && !error && !busy) return;
    const dialog = form.current?.closest("dialog, .preferences");
    if (dialog) dialog.scrollTop = dialog.scrollHeight;
  }, [securityOpen, rejectedPaste, pendingTarget, error, busy]);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (!visible || draft || auditing || accessHost) return;
    let current = true;
    void listHosts(personal).then((reply) => {
      if (!current) return;
      if (reply.kind === "hosts") {
        show(reply.hosts);
        markLegacy(!!reply.legacy);
        fail("");
      }
      if (reply.kind === "error") {
        show(undefined);
        fail(message(reply.code));
      }
      wait("");
    });
    return () => { current = false; };
  }, [visible]);

  function change(next?: Draft) {
    preview(undefined);
    rejectPaste(false);
    showSecurity(false);
    edit(next);
    remove(undefined);
    fail("");
    notify("");
  }
  async function refresh(success = "", connectId?: string) {
    change();
    if (success) search("");
    wait("正在读取主机…");
    show(undefined);
    const result = await listHosts(personal);
    if (!active.current) return;
    wait("");
    if (result.kind === "hosts") {
      show(result.hosts);
      markLegacy(!!result.legacy);
      notify(success);
      if (connectId) {
        const saved = result.hosts.find((h) => h.id === connectId);
        if (saved) open(saved);
        else fail(message("not_found"));
      }
    }
    if (result.kind === "error") fail(message(result.code));
  }

  const p = draft?.profile;
  const old = draft?.existing;
  const canReuse = personal && old && p && p.address === old.profile.address && p.port === old.profile.port &&
    p.login === old.profile.login && p.method === old.profile.method;
  const inline = p?.method === "password";
  const keep = !!canReuse && !inline && !draft?.replace;
  const blocked = !!busy || addressBlocked || (inline && !field);
  async function save(connect: boolean) {
    if (!p || blocked) return;
    const parsed = parseSshAddress(p.address);
    if (!parsed) return fail("地址无效。请核对主机、端口和用户名，地址中请勿包含口令或路径。");
    if (parsed.address !== p.address) {
      applyAddress(parsed);
      return;
    }
    fail("");
    const profile = { ...p, alias: p.alias.trim() || p.address.trim(), address: p.address.trim(), login: p.login.trim(), environment: p.environment.trim() };
    wait(personal ? (keep || inline ? "正在保存…" : "请在系统窗口中完成登录信息设置…") : "正在连接服务器…");
    let result = personal
      ? await personalHosts({ op: "save", profile, previous: old ? target(old) : null, keep_secret: keep, ...(inline && {field}) })
      : await manage({ op: "inspect", profile, id: old?.id ?? null, if_revision:old?.revision });
    if (!active.current) return;
    if (result.kind === "challenge") {
      if (old && old.profile.address === profile.address && old.profile.port === profile.port && old.fingerprint !== result.host.fingerprint) {
        result = { kind: "error", code: "host_key_changed" };
      } else {
        wait("请在系统窗口中确认服务器身份并登录…");
        result = await manage({ op: "confirm", token: result.token, ...(inline && {field}) });
      }
    }
    if (!active.current) return;
    if (result.kind === "saved") return refresh("主机已保存。", connect ? result.id : undefined);
    if (result.kind === "error") fail(inline && result.code === "invalid_credential"
      ? "请填写有效的服务器密码。首尾空白会自动去除，密码中间不能换行。" : message(result.code));
    wait("");
  }
  async function act(host: SavedHost, op: "test" | "delete") {
    change();
    wait(op === "test" ? "正在验证登录…" : "正在删除…");
    const result = personal ? await personalHosts({ op: "delete", target: target(host) })
      : await manage({ op, id: host.id, ...(op==="delete" && { if_revision:host.revision }) });
    if (result.kind === "deleted") return refresh("已移除主机及其凭据。");
    if (result.kind === "verified") notify(host.profile.alias + " 登录成功，测试连接已关闭。");
    if (result.kind === "error") {
      if (["credential_locked", "keyring_unavailable", "local_key_missing", "local_key_invalid", "storage_permissions", "storage_unavailable", "storage_corrupt", "master_key_missing", "owner_unavailable", "access_denied"].includes(result.code)) {
        show(undefined);
        search("");
      }
      fail(message(result.code));
    }
    wait("");
  }

  if (accessHost) return <OwnerAccess hostId={accessHost} onBack={() => { selectHost(undefined); void refresh(); }} />;
  if (auditing && items) return <OwnerAudit hosts={items} onBack={() => { showAudit(false); void refresh(); }} />;
  const shown = items?.filter(({ profile }) => [profile.alias, profile.address, profile.login, profile.environment]
    .some((field) => field.toLowerCase().includes(query.trim().toLowerCase())));
  function update(fields: Partial<Profile>) {
    // Editing the label, port or login is not an acknowledgement of a rejected target.
    if (fields.address !== undefined) {
      preview(undefined);
      rejectPaste(false);
    }
    if (draft) edit({ ...draft, profile: { ...draft.profile, ...fields } });
    fail("");
  }
  function applyAddress(fields: SshTarget) {
    rejectPaste(false);
    if (p && targetConflicts(p, fields)) {
      preview(fields);
      fail("");
    } else update(fields);
  }
  function splitAddress(text: string) {
    const next = parseSshAddress(text);
    if (!next || next.address === text) return false;
    applyAddress(next);
    return true;
  }
  const add = () => change({ profile: blank });
  return (
    <section className="owner-panel" aria-label="管理 SSH 主机">
      {settings && !draft && <div className="server-heading"><h3><Server />SSH 服务器</h3><small>最近连接优先</small></div>}
      {terminalSupported() && !draft && <>
        <nav className="task-source host-source" aria-label="主机来源">
          <button aria-pressed={personal} onClick={() => choose(true)}>个人主机</button>
          <button aria-pressed={!personal} onClick={() => choose(false)}>受管主机</button>
        </nav>
        <p className="host-source-note">{personal
          ? "个人连接 · 凭据加密保存在本机。确认 SSH 指纹后，已接入个人模式的 IDE 可自动使用该主机。"
          : "受管连接 · 在「助手授权」中查看允许的操作、到期时间，或撤销权限。"}</p>
      </>}
      {draft && p ? (
        <form ref={form} className="host-form" autoComplete="off" onSubmit={(e) => {
          e.preventDefault();
          const button = (e.nativeEvent as SubmitEvent).submitter;
          const action = button?.getAttribute("value");
          void save(live && (settings ? action === "connect" : action !== "only"));
        }}>
          <div className="owner-head">
            <button type="button" onClick={() => change()} disabled={!!busy}><ArrowLeft />主机列表</button>
            <strong>{old ? "编辑 SSH 主机" : "新建 SSH 主机"}</strong>
          </div>
          <fieldset disabled={!!busy}>
            <label className={personal ? "wide" : undefined}>主机名称
              <input autoFocus maxLength={96} placeholder="例如 杭州生产服务器，留空使用地址" value={p.alias}
                onChange={(e) => update({ alias: e.target.value })} />
            </label>
            {!personal && <label className="host-environment">环境
              <input required maxLength={96} value={p.environment} onChange={(e) => update({ environment: e.target.value })} />
            </label>}
            <label className="host-address">服务器地址
              <input required maxLength={345} spellCheck={false} placeholder="IP、域名或 user@host:端口" value={p.address}
                aria-invalid={rejectedPaste}
                onFocus={() => { priorAddress.current = p.address; }}
                onBlur={(e) => { if (!addressBlocked) splitAddress(e.target.value); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && (addressBlocked || splitAddress(e.currentTarget.value)))
                    e.preventDefault();
                }}
                onPaste={(e) => {
                  e.preventDefault();
                  priorAddress.current = p.address;
                  const parsed = parseSshAddress(e.clipboardData.getData("text/plain"));
                  if (parsed) applyAddress(parsed);
                  else {
                    preview(undefined);
                    rejectPaste(true);
                    fail("");
                  }
                }}
                onChange={(e) => update({ address: e.target.value })} />
            </label>
            <label className="host-port">端口
              <input required type="number" min={1} max={65535} value={p.port || ""} onChange={(e) => update({ port: Number(e.target.value) })} />
            </label>
            <label>用户名
              <input required maxLength={64} spellCheck={false} placeholder="例如 ubuntu" value={p.login} onChange={(e) => update({ login: e.target.value })} />
            </label>
            <label className="host-method-field">登录方式
              <select value={p.method} onChange={(e) => update({ method: e.target.value as Profile["method"] })}>
                <option value="password">密码</option>
                {personal ? <><option value="key">SSH 私钥</option><option value="certificate">SSH 用户证书 + 私钥</option></>
                  : <option value="ed25519">Ed25519 私钥</option>}
              </select>
            </label>
            {inline && <HostPassword key={canReuse ? old.id : "new"} saved={canReuse ? old : undefined}
              managed={!personal} disabled={!!busy} onReady={setField} />}
          </fieldset>
          {rejectedPaste && <div role="alert" className="host-paste-warning">
            <span>无法识别 SSH 地址，尚未替换。请重新输入主机和端口，不要在地址中包含密码。</span>
            {p.address && <button type="button" className="secondary" onClick={() => rejectPaste(false)}>继续使用原地址</button>}
          </div>}
          {pendingTarget && <div role="group" aria-label="确认 SSH 地址">
            <p>用户名或端口与已填内容不同。使用 <code>{targetLabel({ ...p, ...pendingTarget })}</code> 吗？</p>
            <div className="owner-actions">
              <button type="button" className="secondary" onClick={() => update(pendingTarget)}>使用新地址</button>
              <button type="button" onClick={() => update({ address: priorAddress.current })}>保留原值</button>
            </div>
          </div>}
          {canReuse && !inline && <label className="owner-check">
            <input type="checkbox" disabled={!!busy} checked={keep} onChange={(e) => edit({ ...draft, replace: !e.target.checked })} />
            使用已保存的{methodName[p.method]}
          </label>}
          <p className="credential-hint"><KeyRound /><span>{keep ? "当前登录信息将保留。" :
            inline ? (canReuse ? "已填入保存的密码。点击眼睛可查看，保存时去掉首尾空白。" :
              "保存时自动去掉密码首尾的空格和换行。") :
            p.method === "certificate" ? "下一步依次选择 SSH 私钥和配套的 OpenSSH 用户证书。" :
            p.method === "ed25519" ? "下一步选择未加密的 OpenSSH Ed25519 私钥。" :
            "下一步选择 SSH 私钥。如果设置了口令，系统会提示解锁。"}</span>
            {personal && <button type="button" className="credential-info" aria-expanded={securityOpen}
              onClick={() => showSecurity(!securityOpen)}>{securityOpen ? "收起说明" : "凭据安全"}</button>}
          </p>
          {personal && <p className="host-security" data-open={securityOpen}>
            同一系统账号下的程序可能访问本机凭据文件。需要隔离助手时，请使用独立系统账号和受管授权。
          </p>}
          {personal && old && <p>保存后，IDE 下次列出主机时会读取已确认指纹的新配置，无需重新登记。</p>}
          {!personal && old && <p>验证成功后将断开旧终端、替换原配置并撤销这台主机的助手授权。</p>}
          <div className="host-footer">
            {busy && <p role="status">{busy}</p>}
            {error && <p role="alert">{error}</p>}
            <div className="host-buttons">
              <button className="primary" type="submit" value={settings ? "only" : undefined} disabled={blocked}>{settings ? personal ? "保存" : "验证并保存" : live ? files ? "保存并打开文件" : "保存并连接" : "验证并保存"}</button>
              {live && <button className="secondary" type="submit" value={settings ? "connect" : "only"} disabled={blocked}>{settings ? "保存并连接" : personal ? "仅保存" : "验证并保存"}</button>}
            </div>
          </div>
        </form>
      ) : items?.length === 0 ? (
        <div className="host-empty">
          <Server /><strong>还没有保存的 SSH 主机</strong>
          <p>{personal && legacy ? "旧版主机文件已保留。请在新版重新添加一次，之后可直接连接。" : "添加一次，远程终端和文件传送都能使用。"}</p>
          <button className="primary" onClick={add}><Plus />新建 SSH 主机</button>
        </div>
      ) : (
        <>
          <div className="owner-head">
            <div className="host-search">
              <Search />
              <input aria-label="搜索 SSH 主机" placeholder="搜索名称、地址或用户名" disabled={!items || !!busy}
                value={query} onChange={(e) => { search(e.target.value); remove(undefined); }} />
              <button className="icon-btn" title="刷新 SSH 主机" disabled={!!busy} onClick={() => void refresh()}><RefreshCw /></button>
            </div>
            <button className="primary" disabled={!items || !!busy} onClick={add}><Plus />新建 SSH 主机</button>
          </div>
          <div className="host-picker">
            {items && !shown?.length && <p>没有匹配的 SSH 主机。</p>}
            {shown?.map((h) => (
              <article className="saved-host" key={h.id}>
                <div className="saved-row">
                  <button className="saved-summary" disabled={!!busy || !live} onClick={() => open(h)}>
                    <Server /><span><strong>{h.profile.alias}</strong>
                      <code>{h.profile.login}@{h.profile.address} · {h.profile.port}</code>
                    </span>
                  </button>
                  <span className="host-method">{methodName[h.profile.method]}</span>
                  <button className="icon-btn" title="编辑" aria-label="编辑" disabled={!!busy} onClick={() => change({ profile: h.profile, existing: h })}><Pencil /></button>
                  <button className="icon-btn" title="删除" aria-label="删除" disabled={!!busy}
                    onClick={() => personal ? void act(h, "delete") : remove(h.id)}><Trash2 /></button>
                  {settings && <button className="icon-btn" title="传送文件" aria-label="传送文件" disabled={!!busy}
                    onClick={() => openFiles(h)}><FolderClosed /></button>}
                  {live && <button className="secondary" disabled={!!busy} onClick={() => open(h)}>
                    {files ? <><FolderClosed />传送文件</> : <><SquareTerminal />连接</>}
                  </button>}
                </div>
                {!personal && <div className="owner-actions">
                  {removing === h.id ? <>
                    <span>断开终端、删除凭据并撤销助手授权？</span>
                    <button onClick={() => remove(undefined)}>取消</button>
                    <button className="danger" onClick={() => void act(h, "delete")}>确认删除</button>
                  </> : <>
                    <span>{h.profile.environment}</span>
                    <button disabled={!!busy} onClick={() => void act(h, "test")}>测试连接</button>
                    <button disabled={!!busy} onClick={() => selectHost(h.id)}><UserCheck />助手授权</button>
                  </>}
                </div>}
              </article>
            ))}
          </div>
        </>
      )}
      {!draft && !personal && items && <button className="audit-link" disabled={!!busy} onClick={() => showAudit(true)}>审计记录</button>}
      {!draft && busy && <p role="status">{busy}</p>}
      {!draft && error && <p role="alert">{error}</p>}
      {live && !personal && !items && !busy && error && <details>
        <summary>本机自检与配置帮助</summary>
        <Health retry={() => void refresh()} />
      </details>}
      {notice && <p role="status" className="success">{notice}</p>}
    </section>
  );
}
