import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, KeyRound, Pause, Play, Plus, RefreshCw, Server, ShieldCheck, Unplug } from "lucide-react";
import { actionNames, localShell, manage, message, type SavedHost } from "./owner";
import { OwnerAccess } from "./OwnerAccess";
import { MacMcpNotice } from "./MacMcpNotice";
import type { VisibleHost } from "./service";
import { mcpConfig, type Route, type Toolset, type Client } from "./executorConfig";
import "./executor.css";

type Pair = Route & {
  address: string; port: number; login: string; pin: string;
  assistant_uid: number | string; service_uid: number | string; revision: string; public_line: string;
  installed: boolean; issue?: string|null; running: boolean; hosts?: VisibleHost[];
};
type Catalog = { names: string[]; uid: number | string };
const empty = { name: "", address: "", port: "22", login: "", account: "", service_uid: "12001" };
type Draft = typeof empty;
type Operation = "test" | "start" | "pause" | "archive";
const windows = localShell() === "PowerShell";
const identifier = windows ? "SID" : "UID";
const errors: Record<string,string> = {
  invalid_local_account: windows ? "找不到独立的 Windows 助手账号。请使用该账号的用户名或 SID，不能用用户组。" : "找不到独立助手账号。请填写运行 Codex 或 Claude Code 的本机用户名或 UID，不能用 root 或认证服务账号。",
  same_account: "助手与当前桌面使用了同一账号。请先为助手创建独立的系统账号，再填写该账号。",
  dedicated_non_root_account_required: "请使用普通桌面账号管理配对。",
  invalid_pair: "请核对执行机地址、端口、账号与配对名。已有记录损坏时请保留原目录。",
  pair_already_exists: "配对名已存在。请换个名称，或从上方列表选择原配对。",
  pair_changed: "配对身份已变化。请刷新列表后重新核对。",
  executor_busy: "另一项配对操作还未结束。请稍后刷新。",
  executor_unreachable: "无法与执行机建立 SSH 连接。请核对地址、端口、网络与白名单。",
  executor_timeout: "连接超时。请检查网络和执行机上的 SSH 服务。",
  executor_identity_changed: "执行机指纹已变化，已阻止登录。请先向管理员核实原因，确认安全后再重新配对。",
  executor_login_failed: "执行机拒绝登录。请确认受限公钥已完整安装到指定账号，且该账号允许公钥登录。",
  executor_rejected: "SSH 已连接，任务通道没有正常响应。请检查执行机上的 zterminal-bridge、强制命令和版本。",
  executor_service_unavailable: "无法使用执行机上的任务服务。请核对服务账号、认证服务和接收账号。",
  credential_locked: "执行机的凭据库已锁定，请联系维护者解锁。",
  bridge_socket_unavailable: windows ? "无法核对本机代理，请检查系统账号、配对信息和运行中的实例。" : "无法核对本机代理。请检查套接字目录的所有者与权限。",
  listener_mismatch: "运行中的代理与当前配对不一致。请先核对旧代理。",
  bridge_start_failed: "启动本机代理失败。请确认应用安装完整，并检查运行账号和配对目录权限。",
  stop_unconfirmed: "未确认本机代理已停止，请刷新后核对。",
  private_storage_required: "本机配对目录不可用，请核对主目录归属和私有文件权限。",
  invalid_local_file: message("invalid_local_file"),
  cancelled: "已取消操作。",
};
const failure = (e: unknown) => errors[String(e)] ?? "无法完成配对操作，请核对桌面版本后重试。";
const request = <T,>(value: object) => invoke<T>("executor_settings", { request: value });

export function CopyBlock({ label, text }: { label: string; text: string }) {
  const [notice, setNotice] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => setNotice(""), [text]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("已复制");
    } catch {
      field.current?.focus();
      field.current?.select();
      try {
        if (document.execCommand("copy")) { setNotice("已复制"); return; }
      } catch { /* Some WebViews disable the legacy clipboard API. */ }
      setNotice("已选中，请手动复制");
    }
  }
  return <div className="exec-snippet">
    <div className="exec-row"><strong>{label}</strong>
      <button type="button" className="secondary" onClick={() => void copy()} aria-label={"复制" + label}>
        {notice === "已复制" ? <Check/> : <Copy/>}{notice || "复制"}</button></div>
    <textarea aria-label={label} readOnly spellCheck={false} value={text} rows={text.includes("\n") ? Math.min(9,text.split("\n").length+2) : 1}
      onFocus={e=>e.currentTarget.select()}/>
  </div>;
}

function UploadReview() {
  const [file,set] = useState<{bytes:number;sha256:string}>();
  const [busy,wait] = useState(false);
  const [error,fail] = useState("");
  async function choose() {
    wait(true);fail("");set(undefined);
    try { set(await request({op:"upload_digest"})); }
    catch(e) { if(e!=="cancelled")fail(failure(e)); }
    finally { wait(false); }
  }
  return <details>
    <summary>核对跨机上传文件</summary>
    <p>在本机选取已审核的文件，将字节数和 SHA-256 交给执行机维护者，在「受管主机授权 → 上传文件 → 核对异机文件摘要」中核对。计算摘要不会上传文件。</p>
    <button className="secondary" disabled={busy} onClick={()=>void choose()}>{busy?"正在计算…":"选择文件并计算摘要"}</button>
    {error && <p role="alert">{error}</p>}
    {file && <CopyBlock label={file.bytes+" 字节 · SHA-256"} text={file.sha256}/>}
  </details>;
}

export function FileTools({ value, change, disabled }: { value: Toolset; change: (v:Toolset)=>void; disabled?:boolean }) {
  return <label className="exec-files">文件工具
    <select value={value} disabled={disabled} onChange={e=>change(e.target.value as Toolset)}>
      <option value="none">不启用</option><option value="upload">仅上传</option>
      <option value="download">仅下载</option><option value="both">上传与下载</option>
    </select>
  </label>;
}

function Configuration({ pair }: { pair: Pair }) {
  const [client, choose] = useState<Client>("Codex");
  const [files, allow] = useState<Toolset>("none");
  return <section className="exec-card">
    <h3><Server/>连接 AI 助手</h3>
    <CopyBlock label="MCP 接入码" text={[pair.broker_uid,pair.assistant_uid,pair.name].join(":")}/>
    <p>启动代理后，在运行 IDE 的助手账号（{identifier} {pair.assistant_uid}）打开「设置 → MCP 接入 → 高级接入 → 已配对执行机」，粘贴接入码即可批量注册。接入码只标明账号和配对名，不含密钥。</p>
    <strong>手动配置单个客户端</strong>
    <div className="exec-row">
      <div className="exec-choices" role="group" aria-label="客户端">
        {(["Codex", "Claude Code"] as const).map(c => <button key={c} aria-pressed={client===c}
          onClick={()=>choose(c)}>{c}</button>)}
      </div>
      <FileTools value={files} change={allow}/>
    </div>
    {files !== "none" && <p>同版 MCP 在助手主目录中准备
      {files !== "download" && <code> zt-out（发件）</code>}{files !== "upload" && <code> zt-in（收件）</code>}。
      文件仍需执行机单独授权。</p>}
    {(files==="upload" || files==="both") && <UploadReview/>}
    <p>在本机助手账号 {identifier} {pair.assistant_uid} 下，
      {client === "Codex" ? <>将以下段落合并到 <code>~/.codex/config.toml</code>，重新打开 Codex。</>
        : <>将以下内容合并到可信 MCP 配置，或单独保存为 <code>zt.json</code>，用 <code>claude --mcp-config zt.json</code> 启动。</>}
    </p>
    {!pair.installed && (localShell()==="zsh" ? <MacMcpNotice issue={pair.issue}/> :
      <p className="exec-warning">未发现可供助手运行的 MCP 程序。请将同版程序安装到 <code>{pair.command}</code>，或把配置中的 command 改为可信安装路径。</p>)}
    {localShell()==="zsh" && pair.installed && pair.command==="zterminal-mcp" && <p>手动配置时请填写助手账号可访问的应用包内 Contents/MacOS/zterminal-mcp 完整路径，也可在助手账号下使用一键注册。</p>}
    {localShell()==="Bash" && pair.command==="zterminal-mcp" && <p>请将 command 改为助手账号可访问的 zterminal-mcp 绝对路径。也可在助手账号下使用一键注册。</p>}
    {windows && <p>手动配置时，请将 command 改为助手账号可访问的 zterminal-mcp.exe 的绝对路径。一键注册会自动使用本机安装路径。</p>}
    <CopyBlock key={client + files} label={client + " 配置"} text={mcpConfig(pair,client,files)}/>
    <p>只合并一次 zterminal 条目。切换客户端不会改变权限，需分权时请使用不同的本机账号、执行机登录账号和配对。</p>
  </section>;
}

function Profile({ pair, run, busy }: { pair: Pair; run: (op: Operation)=>void; busy: boolean }) {
  return <>
    <section className="exec-card">
      <div className="exec-row">
        <h3><KeyRound/>执行机身份</h3>
        <span className={pair.running ? "exec-live" : "exec-muted"}>{pair.running ? "本机代理运行中" : "本机代理未启动"}</span>
      </div>
      <strong className="exec-address">{pair.login}@{pair.address} · {pair.port}</strong>
      <p>本机助手 {identifier} {pair.assistant_uid}　·　执行机服务 {typeof pair.service_uid==="string"?"SID":"UID"} {pair.service_uid}</p>
      <details open={!pair.hosts && !pair.running || undefined}>
        <summary>安装受限公钥 · 首次配对</summary>
        <p>请执行机管理员把下方完整一行加入账号 <code>{pair.login}</code> 的授权公钥文件，保留 restrict 和强制命令。安装后再测试连接。</p>
        <CopyBlock label="受限公钥" text={pair.public_line}/>
        <p>已信任的 SSH 指纹　<code>{pair.pin}</code></p>
      </details>
      <div className="exec-row exec-actions">
        <button className="secondary" disabled={busy} onClick={()=>run("test")}><RefreshCw/>测试连接</button>
        <button className={pair.running?"secondary":"primary"} disabled={busy} onClick={()=>run(pair.running?"pause":"start")}>
          {pair.running ? <><Pause/>暂停代理</> : <><Play/>验证并启动代理</>}</button>
      </div>
      <p>{pair.running ? "退出桌面后代理继续运行。暂停仅阻止新请求，执行机已受理的任务会继续。" : "测试连接只读取当前授权。启动代理后，助手才能通过此配对提交任务。"}</p>
      {pair.hosts && <div className="exec-grants">
        <strong className="exec-live"><ShieldCheck/>连接正常 · 本次查询可访问 {pair.hosts.length} 台主机</strong>
        {pair.hosts.map(host=><div key={host.id}>
          <strong>{host.alias}</strong> · {host.environment} <code>{host.id}</code>
          <div className="exec-tags">{host.permissions.map(p=><span key={p.action+p.scope}>{actionNames[p.action]} · {p.scope}</span>)}</div>
        </div>)}
        <p>授权由执行机的维护者在「设置 → 受管主机授权」或命令行管理。权限变更后请重新测试。</p>
      </div>}
    </section>
    <Configuration pair={pair}/>
    <button className="exec-remove" disabled={busy} onClick={()=>run("archive")}><Unplug/>停用并归档本机配对</button>
  </>;
}

function Enroll({ uid, busy, submit, cancel, onEdit }: {
  onEdit: ()=>void;
  uid: number | string; busy: boolean; submit: (d:Draft)=>void; cancel?:()=>void;
}) {
  const [draft,set] = useState(empty);
  const [remoteWindows,chooseWindows] = useState(false);
  function field(k:keyof Draft,label:string,placeholder:string,info?:string) {
    const number=k==="port" || k==="service_uid" && !remoteWindows;
    return <label>{label}
      <input value={draft[k]} required type={number?"number":"text"} autoComplete="off" spellCheck={false}
        pattern={k==="name"?"[A-Za-z0-9][A-Za-z0-9._\\x2d]{0,47}":undefined}
        min={number?1:undefined} max={k==="port"?65535:k==="service_uid"?4294967294:undefined}
        maxLength={k==="address"?253:k==="account" && windows?184:k==="service_uid"?72:48} placeholder={placeholder}
        onChange={e=>set({...draft,[k]:e.target.value})}/>
      {info && <small>{info}</small>}
    </label>;
  }
  return <form className="exec-card" onChange={onEdit} onSubmit={e=>{e.preventDefault();if(!busy)submit(draft);}}>
    <h3><KeyRound/>配对 {remoteWindows?"Windows":"Linux"} 执行机</h3>
    <p>填写运行 zterminald 的常在线机器。目标服务器和登录凭据由执行机管理。</p>
    <fieldset disabled={busy}>
      <label>执行机系统
        <select value={remoteWindows?"windows":"linux"} onChange={e=>{
          const win=e.target.value==="windows";
          chooseWindows(win);
          set({...draft,service_uid:win?"":empty.service_uid});
        }}>
          <option value="linux">Linux</option>
          <option value="windows">Windows · OpenSSH</option>
        </select>
      </label>
      {field("name","配对名","例如 deploy","字母或数字开头，可用 . _ -")}
      {field("account","本机助手账号","用户名或 "+identifier,"独立于当前桌面账号 "+identifier+" "+uid)}
      {field("address","执行机地址","IP 或域名")}
      {field("port","SSH 端口","22")}
      {field("login","执行机登录账号","例如 ztdeploy","专用于接收助手任务的 SSH 账号")}
      {remoteWindows ? field("service_uid","认证服务 SID","S-1-5-21-…","在执行机的服务账号下运行 zterminal-bridge identity")
        : field("service_uid","认证服务 UID","例如 12001","执行机上运行 zterminald 的账号 UID")}
    </fieldset>
    <p>首次连接会在系统窗口显示主机指纹。核实并信任后生成公钥。无需输入服务器密码。</p>
    <div className="exec-row exec-actions">
      {cancel && <button type="button" className="secondary" disabled={busy} onClick={cancel}><ArrowLeft/>返回</button>}
      <button className="primary" disabled={busy || (remoteWindows && !/^S-1-(?:5-21|12-1)(?:-\d{1,10}){4}$/.test(draft.service_uid.trim()))}><ShieldCheck/>连接并核对身份</button></div>
  </form>;
}

export function ExecutorSettings() {
  const [catalog,set] = useState<Catalog>();
  const [selected,select] = useState("");
  const [pair,show] = useState<Pair>();
  const [adding,add] = useState(false);
  const [busy,wait] = useState("");
  const [error,fail] = useState("");
  const [notice,notify] = useState("");
  const seq=useRef(0);
  async function perform(label:string,action:(current:()=>boolean)=>Promise<void>){
    const ticket=++seq.current;
    const current=()=>ticket===seq.current;
    wait(label);fail("");notify("");
    try { await action(current); }
    catch(e) {
      if(current()){
        fail(failure(e));
        if(e==="pair_changed" || e==="listener_mismatch")show(undefined);
      }
    }
    finally { if(current())wait(""); }
  }
  function load(name?:string){
    show(undefined);add(false);
    void perform("正在读取本机配对…",async current=>{
      const result=await request<Catalog>({op:"list"});
      if(!current())return;
      set(result);
      const id=name&&result.names.includes(name)?name:result.names[0]??"";
      select(id);
      if(!id){add(true);return;}
      const next=await request<Pair>({op:"detail",name:id});
      if(current())show(next);
    });
  }
  useEffect(()=>{load(); return ()=>{++seq.current;};},[]);
  function enroll(d:Draft){
    void perform("正在获取执行机身份，请留意系统确认窗口…",async current=>{
      const service=d.service_uid.trim();
      const draft={...d,name:d.name.trim(),address:d.address.trim(),login:d.login.trim(),account:d.account.trim(),port:Number(d.port),service_uid:service.startsWith("S-")?service:Number(service)};
      const result=await request<Pair>({op:"enroll",draft});
      if(!current())return;
      set(old=>old && {...old,names:[...old.names,result.name]});
      show(result);select(result.name);add(false);
      notify("本机配对已保存。请先安装受限公钥，再启动代理。");
    });
  }
  function run(op:Operation) {
    if(!pair)return;
    show({...pair,hosts:undefined});
    const target={name:pair.name,revision:pair.revision};
    void perform(op==="test"?"正在验证 SSH 登录并查询授权…":"请在系统窗口确认，等待操作完成…",async current=>{
      if(op==="archive"){
        await request({op,target});
        if(current())load();
        return;
      }
      const result=await request<Pair>({op,target});
      if(current())show(result);
    });
  }
  return <section className="exec-panel" aria-label="执行机配对">
    <div className="exec-row">
      {catalog && catalog.names.length>0 ? <>
        <select aria-label="当前配对" value={selected} disabled={!!busy} onChange={e=>load(e.target.value)}>
          {catalog.names.map(name=><option key={name}>{name}</option>)}
        </select>
        <button className="secondary" disabled={!!busy||adding} onClick={()=>{add(true);fail("");notify("");}}><Plus/>新建配对</button>
      </> : <strong>跨机任务</strong>}
      <button className="secondary" disabled={!!busy} onClick={()=>load(selected)} aria-label="刷新配对列表"><RefreshCw/></button>
    </div>
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status" className="exec-live">{notice}</p>}
    {catalog&&adding?<Enroll uid={catalog.uid} busy={!!busy} submit={enroll} onEdit={()=>fail("")} cancel={selected?()=>load(selected):undefined}/>
      :pair && <Profile key={pair.revision} pair={pair} busy={!!busy} run={run}/>}
  </section>;
}

export function LocalPermissions() {
  const [hosts,set] = useState<SavedHost[]>();
  const [selected,select] = useState("");
  const [error,fail] = useState("");
  const [revision,refresh] = useState(0);
  useEffect(()=>{
    let active=true;
    set(undefined);fail("");
    void manage({op:"list"}).then(reply=>{
      if(!active)return;
      if(reply.kind==="hosts")set(reply.hosts);
      else fail(message(reply.kind==="error"?reply.code:"owner_unavailable"));
    });
    return ()=>{active=false;};
  },[revision]);
  return <section className="exec-panel" aria-label="本机受管主机授权">
    {selected?<div className="exec-card"><OwnerAccess hostId={selected} onBack={()=>{select("");refresh(n=>n+1);}}/></div>:
    <div className="exec-card">
      <div className="exec-row"><h3><ShieldCheck/>选择受管主机</h3>
        <button className="secondary" onClick={()=>refresh(n=>n+1)} aria-label="刷新目标主机"><RefreshCw/></button></div>
      <p>个人主机请到「MCP 接入」登记 IDE，无需在此授权。</p>
      <p>{localShell() === "PowerShell" ? "为本机受管服务绑定的 Windows 助手账号逐项授权。" : "此处管理本机 Linux 认证服务的授权。跨机使用时，请授权给执行机上的 SSH 接收账号。"}</p>
      {error?<p role="alert">{error}</p>:!hosts?<p role="status">正在读取主机…</p>:
        hosts.length?hosts.map(h=><button key={h.id} className="exec-host" onClick={()=>select(h.id)}>
          <span><strong>{h.profile.alias}</strong> · {h.profile.environment}<small>{h.profile.login}@{h.profile.address} · {h.profile.port}</small></span>
          <span>管理授权</span>
        </button>):<p>请先从「＋ → 远程主机 → 受管主机」添加目标。</p>}
    </div>}
  </section>;
}
