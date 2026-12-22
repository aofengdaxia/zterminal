import { invoke } from "@tauri-apps/api/core";
import { ChevronRight, CircleAlert, CircleCheck, History, Plug, RefreshCw, Server, ShieldCheck, Unplug } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { localShell } from "./owner";

const labels = {
  available: "可登记", registered: "已登记", upgrade: "可升级", missing: "未检测到",
  conflict: "保留已有同名配置", invalid: "配置格式异常", unsafe: "请核对配置权限",
  large: "配置过大", changed: "配置已变化", failed: "写入未确认",
};
const errors: Record<string,string> = {
  mcp_unavailable: "内置 MCP 启动失败。请将完整桌面版放在可信目录，再重新检测。",
  mcp_scan_changed: "检测到 IDE 配置变化，请重新检测。",
  desktop_access_changed: "主机或授权已变化，请重新检测并核对。",
  authorization_changed: "主机登录信息已变化，请重新检测。",
  not_found: "主机已移除，请重新检测。",
  login_busy: "正在使用主机配置，请稍后重新检测。",
  unsafe_folder: "请检查主目录中的 zt-out 和 zt-in，需为当前账号的私有文件夹。",
  executor_busy: "还有一项登记操作正在进行，请稍后重新检测。",
};
type Scope = { exec: boolean; upload: boolean; download: boolean };
type Target = { host_id: string; revision: string };
type Grant = { target: Target; scope: Scope };
type Host = Target & { alias: string; assistant_alias?: string; trusted: boolean; scope: Scope | null };
type Client = { id:string; name:string; state:keyof typeof labels };
type Event = { id:string; action:string; alias:string; client:string; state:string; time:number };
type Report = {
  installed:boolean; revision:string; enabled:string[]; clients:Client[]; hosts:Host[];
  results:{ id:string; state:string }[]; events:Event[];
};
type Draft = { clients:string[]; grants:Grant[] };
type Request =
  | { action:"scan" }
  | ({ action:"install"; revision:string } & Draft)
  | { action:"remove"; client:string; revision:string }
  | { action:"disable"; revision:string };

const inspection = (): Scope => ({ exec:false, upload:false, download:false });
const selectable = (c:Client) => ["available","registered","upgrade"].includes(c.state);
const target = ({ host_id,revision }:Host) => ({host_id,revision});
const actions:Record<string,string> = { connect:"连接", check:"巡检", exec:"执行命令", upload:"上传", download:"下载" };
const editable = (report:Report) => report.clients.filter(selectable);
const same = (grant:Grant,h:Target) => grant.target.host_id===h.host_id && grant.target.revision===h.revision;

function matchesSaved(report: Report, draft: Draft): boolean {
  const saved = draftFor(report);
  return report.enabled.length === draft.clients.length
    && draft.clients.every(id => saved.clients.includes(id))
    && saved.grants.length === draft.grants.length
    && draft.grants.every(g => saved.grants.some(old => same(old, g.target)
      && old.scope.exec === g.scope.exec && old.scope.upload === g.scope.upload
      && old.scope.download === g.scope.download));
}

function draftFor(r:Report, previous?:Draft):Draft {
  const fresh = !r.revision;
  // Keep deliberate deselections, even if another app or host appears on a rescan.
  const clients = editable(r).filter(c => previous ? previous.clients.includes(c.id) :
    fresh || (c.state==="registered" && r.enabled.includes(c.id))).map(c=>c.id);
  const grants = r.hosts.flatMap(h=>{
    if (!h.trusted) return [];
    const scope = previous ? previous.grants.find(g=>same(g,h))?.scope : h.scope ?? (fresh ? inspection() : null);
    return scope ? [{ target:target(h), scope }] : [];
  });
  return {clients,grants};
}

function transact(request:Request) {
  return invoke<Report>("personal_mcp",{request});
}

export function PersonalMcp({advanced}:{advanced:()=>void}) {
  const [report, setReport] = useState<Report>();
  const [draft, setDraft] = useState<Draft>({clients:[],grants:[]});
  const [pending,setPending] = useState<Request["action"] | null>("scan");
  const [error,fail] = useState("");
  const [notice,inform] = useState("");
  const seq = useRef(0);
  const all = useRef<HTMLInputElement>(null);
  const busy = pending!==null;
  const visible = report?.clients.filter(c=>c.state!=="missing") ?? [];
  const available = visible.filter(selectable);
  const registered = visible.filter(c=>c.state==="registered" && report?.enabled.includes(c.id));
  const selected = available.filter(c=>draft.clients.includes(c.id));
  const hasFile = draft.grants.some(g=>g.scope.upload || g.scope.download);
  const hasExec = draft.grants.some(g=>g.scope.exec);
  const changed = report && !matchesSaved(report, draft);
  const canSave = !!report?.installed && selected.length>0 && (!report.revision || changed);
  const clientName=(id:string)=>report?.clients.find(c=>c.id===id)?.name ?? id;

  useEffect(()=>{
    if (all.current) all.current.indeterminate=selected.length>0 && selected.length!==available.length;
  },[selected.length,available.length,report]);

  async function send(request:Request) {
    const turn=++seq.current;
    setPending(request.action); fail(""); inform("");
    try {
      const next=await transact(request);
      if(turn!==seq.current)return;
      const preserve=request.action==="scan" && report?.revision===next.revision;
      setReport(next);
      setDraft(draftFor(next,preserve ? draft : undefined));
      if(request.action==="install"){
        const active=next.results.filter(c=>next.enabled.includes(c.id) && ["added","registered"].includes(c.state));
        const failed=next.results.filter(c=>!active.includes(c)).map(c=>clientName(c.id));
        if(failed.length) fail("未确认登记 "+failed.join("、")+"，请核对对应配置。");
        if(active.length) inform("已启用 "+active.map(c=>clientName(c.id)).join("、")+"。重载 MCP 或重启对应 IDE 后即可使用。");
      } else if(request.action==="remove"){
        if(next.results[0]?.state==="removed") inform("已移除 "+clientName(request.client)+" 并停止其访问。");
        else fail("已停用该 IDE 的访问，未能移除其配置，请重新检测。");
      } else if(request.action==="disable") inform("已停止所有个人主机访问，IDE 登记仍保留。");
    }catch(e){
      if(turn!==seq.current)return;
      if(e==="cancelled") inform("已取消，未修改配置。");
      else fail(errors[String(e)] ?? "未能确认当前状态，请重新检测。");
    }finally{
      if(turn===seq.current)setPending(null);
    }
  }

  useEffect(()=>{
    void send({action:"scan"});
    return ()=>{seq.current++;};
  },[]);

  function select(id:string,checked:boolean){
    setDraft({...draft,clients:available.filter(c=>c.id===id?checked:draft.clients.includes(c.id)).map(c=>c.id)});
    inform("");
  }
  function permit(h:Host,scope:Scope|null){
    if(!report)return;
    setDraft({...draft,grants:report.hosts.flatMap(host=>{
      const current=host.host_id===h.host_id ? scope : draft.grants.find(g=>same(g,host))?.scope;
      return current && host.trusted ? [{target:target(host),scope:current}] : [];
    })});
    inform("");
  }

  return <section className="exec-panel mcp-panel personal-panel" aria-label="个人主机接入">
    <div className="exec-row personal-heading">
      <h3><Plug/>接入本机 IDE</h3>
      <button className="mcp-refresh" disabled={busy} onClick={advanced}>高级接入<ChevronRight/></button>
    </div>
    <p className="personal-description">MCP 已内置，无需安装 CLI。IDE 会按需启动 zterminal，关闭窗口或锁屏后也能使用。</p>
    <section className="exec-card">
      <div className="exec-row">
        <h3>选择客户端 <span className="mcp-count">{selected.length}/{available.length}</span></h3>
        <button className="mcp-refresh" disabled={busy} onClick={()=>void send({action:"scan"})}><RefreshCw/>重新检测</button>
      </div>
      {pending==="scan" && <p role="status">正在检测本机客户端…</p>}
      {report && !report.installed && <p className="exec-warning"><CircleAlert/> 未找到可信的内置 MCP。
        {localShell()==="zsh" ? "请将完整的 zterminal.app 移入「应用程序」后重新打开。" :
          localShell()==="PowerShell" ? "请使用完整安装版，或整包解压后重试。" : "请使用完整桌面包，并核对程序所在目录的写入权限。"}</p>}
      {report && !visible.length && <p>还没有检测到支持的 IDE。请先启动一次 Codex、Claude Code 等客户端，再重新检测。</p>}
      <div className="mcp-list">
        {visible.map(c=>{
          const active=registered.some(item=>item.id===c.id);
          return <div className="mcp-client" key={c.id}>
            <label>{selectable(c) ?
              <input type="checkbox" checked={draft.clients.includes(c.id)} disabled={busy || !report?.installed}
                onChange={e=>select(c.id,e.target.checked)}/> : <CircleAlert className="exec-warning"/>}
              {c.name}
            </label>
            <span className={active?"exec-live":selectable(c)?"exec-muted":"exec-warning"}>
              {active?"已启用":c.state==="registered"?"已登记 · 停用":labels[c.state]}</span>
            {c.state==="registered" && report && <button className="mcp-remove" aria-label={"移除 "+c.name}
              disabled={busy} onClick={()=>void send({action:"remove",client:c.id,revision:report.revision})}><Unplug/>移除</button>}
          </div>;
        })}
      </div>
      {available.length>1 && <label className="mcp-all"><input type="checkbox" ref={all} disabled={busy || !report?.installed}
        checked={selected.length===available.length} onChange={e=>setDraft({...draft,clients:e.target.checked?available.map(c=>c.id):[]})}/>全选可用客户端</label>}
    </section>

    {report && <section className="exec-card personal-servers">
      <div className="exec-row">
        <h3><Server/>允许使用的个人主机 <span className="mcp-count">{draft.grants.length}</span></h3>
        {!!report.enabled.length && <button className="exec-remove" disabled={busy} onClick={()=>void send({action:"disable",revision:report.revision})}>停止全部访问</button>}
      </div>
      {!report.hosts.length ? <p>可以先登记 IDE。用「＋ → 远程主机」添加并连接主机，确认指纹后再来开放。</p> :
        <p>勾选主机可验证 SSH 连接、检查系统、磁盘、内存和运行时间。按需额外开放以下操作。</p>}
      <div className="personal-hosts">
        {report.hosts.map(h=>{
          const scope=draft.grants.find(g=>same(g,h))?.scope;
          return <div key={h.host_id} className="personal-host">
            <label><input type="checkbox" checked={!!scope} disabled={busy || !h.trusted}
              onChange={e=>permit(h,e.target.checked?inspection():null)}/><span><strong>{h.alias}</strong>
                {h.assistant_alias && h.assistant_alias!==h.alias && <small>助手看到的名称为 {h.assistant_alias}</small>}
              </span></label>
            {!h.trusted ? <span className="exec-muted">请先手动连接，确认指纹</span> :
            <div className="personal-scopes">
              {([["exec","远程命令"],["upload","上传"],["download","下载"]] as const).map(([key,text])=>
                <label key={key}><input type="checkbox" aria-label={h.alias+" "+text} checked={scope?.[key]??false}
                  disabled={busy || !scope} onChange={e=>scope && permit(h,{...scope,[key]:e.target.checked})}/>{text}</label>)}
            </div>}
          </div>;
        })}
      </div>
      {hasExec && <p className="exec-warning">远程命令拥有该 SSH 账号的完整命令权限，可读取、修改或删除服务器数据。请核对 IDE 的自动批准设置。</p>}
      {hasFile && <p>上传仅从主目录的 <code>zt-out</code> 读取，下载仅保存到 <code>zt-in</code>。不覆盖同名文件。</p>}
      <p className="personal-trust"><ShieldCheck/> <span>登录凭据留在 zterminal。所选 IDE 共享权限，直至撤销或主机变更。同一系统账号下的其他程序也可能使用这些权限。</span></p>
    </section>}
    {report && <div className="personal-actions">
      <div className="exec-row">
        <div>{selected.length ? "已选 "+selected.length+" 个客户端 · "+draft.grants.length+" 台主机" : "请选择要接入的客户端"}
          {report.enabled.length>0 && changed && <small>保存后，未勾选的客户端或主机将停止访问。</small>}</div>
        <button className="primary" disabled={busy || !canSave}
          onClick={()=>void send({action:"install",revision:report.revision,...draft})}>
          {canSave?<Plug/>:<CircleCheck/>}
          {!report.revision || selected.some(c=>c.state!=="registered") ? "一键登记" : changed || !registered.length ? "保存并启用" : "已登记"}
        </button>
      </div>
      {busy && pending!=="scan" && <p role="status">正在核对接入设置，请查看系统窗口…</p>}
      {notice && <p role="status" className="exec-live">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {!busy && registered.length>0 && !changed && <p>在 IDE 里试试「用 zterminal 列出可用的主机{draft.grants.length?"并检查磁盘空间":""}」。</p>}
    </div>}
    {!report && error && <p role="alert">{error}</p>}
    {!!report?.events.length && <details className="exec-card personal-log">
      <summary><History/>最近的助手操作</summary>
      {report.events.map(item=><div key={item.id} className="exec-row">
        <span>{clientName(item.client)} · {item.alias} · {actions[item.action]}</span>
        <span>{new Date(item.time*1000).toLocaleString()} · {item.state==="ok"?"完成":item.state==="failed"?"失败":"结果未确认"}</span>
      </div>)}
    </details>}
    <p>需要独立账号、逐次审批或配对执行机时，请使用「高级接入」。</p>
  </section>;
}
