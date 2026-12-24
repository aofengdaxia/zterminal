import { invoke } from "@tauri-apps/api/core";
import { ChevronRight, CircleAlert, CircleCheck, Copy, History, Plug, RefreshCw, ShieldCheck, Stethoscope, Unplug } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { localShell } from "./owner";
import { MacMcpNotice } from "./MacMcpNotice";

const labels = {
  available: "可登记", registered: "已登记", upgrade: "可升级", missing: "未检测到",
  conflict: "保留已有同名配置", invalid: "配置格式异常", unsafe: "请核对配置权限",
  large: "配置过大", changed: "配置已变化", failed: "写入未确认",
};
const errors: Record<string,string> = {
  mcp_unavailable: "内置 MCP 启动或验证失败。请重新检测，若检测正常，请检查系统是否阻止了组件启动。",
  mcp_scan_changed: "检测到 IDE 配置变化，请重新检测。",
  desktop_access_changed: "登记状态已变化，请重新检测并核对。",
  login_busy: "正在使用主机配置，请稍后重新检测。",
  unsafe_folder: "请检查主目录中的 zt-out 和 zt-in，需为当前账号的私有文件夹。",
  executor_busy: "还有一项登记操作正在进行，请稍后重新检测。",
};
type Client = { id:string; name:string; state:keyof typeof labels };
type Event = { id:string; action:string; alias:string; client:string; state:string; time:number };
type Report = {
  installed:boolean; issue?:string|null; revision:string; enabled:string[]; clients:Client[]; legacy:boolean;
  health?: { client:string; state:string; hosts:number; ready:boolean; message:string } | null;
  results:{ id:string; state:string }[]; events:Event[];
};
type Request =
  | { action:"scan" }
  | { action:"verify"; client:string }
  | { action:"install"; revision:string; clients:string[] }
  | { action:"remove"; client:string; revision:string }
  | { action:"disable"; revision:string };

const selectable = (c:Client) => ["available","registered","upgrade"].includes(c.state);
const actions:Record<string,string> = { connect:"连接", check:"巡检", exec:"执行命令", upload:"上传", download:"下载" };
function selectedClients(report:Report, previous?:string[]) {
  // A scan must not opt a user back into an IDE they just unchecked.
  return report.clients.filter(selectable).filter(c => previous
    ? previous.includes(c.id)
    : !report.revision || (c.state==="registered" && report.enabled.includes(c.id))
  ).map(c=>c.id);
}

function transact(request:Request) {
  return invoke<Report>("personal_mcp",{request});
}

// Let the user check what this IDE session can actually see. Never copy
// the native report, host names, paths, or arguments supplied by the IDE.
const statusQuestion = "请实际调用 zterminal_status，说明 MCP 是否已就绪、有几台可用主机。若找不到工具，尝试读取 zterminal://status。两者都不可见时请说明当前会话无法访问该 MCP。只核对本机状态，不登录服务器。";

function StatusQuestion({client}:{client:string}) {
  const [state, setState] = useState<"idle"|"copied"|"manual">("idle");
  async function copy() {
    try { await navigator.clipboard.writeText(statusQuestion); setState("copied"); }
    catch { setState("manual"); }
  }
  return <>
    <button className="mcp-refresh" aria-label={"复制给 "+client+" 的自检提问"} onClick={copy}>
      {state==="copied" ? <><CircleCheck/>已复制，粘贴到 {client}</> : <><Copy/>复制自检提问</>}
    </button>
    {state==="manual" && <p className="personal-copy">请手动复制到 {client}　{statusQuestion}</p>}
  </>;
}

export function PersonalMcp({advanced}:{advanced:()=>void}) {
  const [report, setReport] = useState<Report>();
  const [draft, setDraft] = useState<string[]>([]);
  const [pending,setPending] = useState<Request["action"] | null>("scan");
  const [error,fail] = useState("");
  const [notice,inform] = useState("");
  const seq = useRef(0);
  const all = useRef<HTMLInputElement>(null);
  const busy = pending!==null;
  const visible = report?.clients.filter(c=>c.state!=="missing") ?? [];
  const available = visible.filter(selectable);
  const registered = visible.filter(c=>c.state==="registered" && report?.enabled.includes(c.id));
  const selected = available.filter(c=>draft.includes(c.id));
  const changed = report && (selected.length!==report.enabled.length
    || selected.some(c=>c.state!=="registered" || !report.enabled.includes(c.id)));
  const canSave = !!report?.installed && selected.length>0 && (changed || report.legacy);
  const buttonText = report?.legacy ? "升级登记" :
    !report?.revision || selected.some(c=>c.state!=="registered") ? "一键登记" :
    changed || !registered.length ? "保存并启用" : "已登记";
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
      const preserve=(request.action==="scan" || request.action==="verify") && report?.revision===next.revision && !!available.length;
      setReport(next);
      setDraft(selectedClients(next,preserve ? draft : undefined));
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

  function select(clients:string[]){
    setDraft(clients);
    inform("");
    fail("");
  }

  return <section className="exec-panel mcp-panel personal-panel" aria-label="个人主机接入">
    <div className="exec-row personal-heading">
      <h3><Plug/>接入本机 IDE</h3>
      <button className="mcp-refresh" disabled={busy} onClick={advanced}>高级接入<ChevronRight/></button>
    </div>
    <p className="personal-description">只需登记一次。IDE 会按需启动内置 MCP，关闭窗口或锁屏后也能使用。</p>
    <section className="exec-card">
      <div className="exec-row">
        <h3>选择客户端 <span className="mcp-count">{selected.length}/{available.length}</span></h3>
        <button className="mcp-refresh" disabled={busy} onClick={()=>void send({action:"scan"})}><RefreshCw/>重新检测</button>
      </div>
      {pending==="scan" && <p role="status">正在检测本机客户端…</p>}
      {report && !report.installed && (localShell()==="zsh" ? <MacMcpNotice issue={report.issue}/> :
        <p className="exec-warning"><CircleAlert/> 未找到可信的内置 MCP。
          {localShell()==="PowerShell" ? "请使用完整安装版，或整包解压后重试。" : "请使用完整桌面包，并核对程序所在目录的写入权限。"}</p>)}
      {report && !visible.length && <p>还没有检测到支持的 IDE。请先启动一次 Codex、Claude Code 等客户端，再重新检测。</p>}
      <div className="mcp-list">
        {visible.map(c=>{
          const active=registered.some(item=>item.id===c.id);
          return <div className="mcp-client" key={c.id}>
            <label>{selectable(c) ?
              <input type="checkbox" checked={draft.includes(c.id)} disabled={busy || !report?.installed}
                onChange={e=>select(available.filter(item=>item.id===c.id ? e.target.checked : draft.includes(item.id)).map(item=>item.id))}/> : <CircleAlert className="exec-warning"/>}
              {c.name}
            </label>
            <span className={active && report?.installed?"exec-live":selectable(c)?"exec-muted":"exec-warning"}>
              {selectable(c) && !report?.installed ? "等待 MCP 恢复" :
                active?(report?.legacy?"旧版登记":"已启用"):c.state==="registered"?"已登记 · 停用":labels[c.state]}</span>
            {report?.installed && c.state==="registered" && <button className="mcp-refresh" aria-label={"接入自检 "+c.name}
              disabled={busy} onClick={()=>void send({action:"verify",client:c.id})}><Stethoscope/>自检</button>}
            {c.state==="registered" && report && <button className="mcp-remove" aria-label={"移除 "+c.name}
              disabled={busy} onClick={()=>void send({action:"remove",client:c.id,revision:report.revision})}><Unplug/>移除</button>}
          </div>;
        })}
      </div>
      {pending==="verify" && <p role="status">正在启动内置 MCP，核对登记和主机列表…</p>}
      {!busy && !error && report?.health && <div role="status" className="personal-health">
        <div className="personal-health-title">
          <strong className={report.health.ready?"exec-live":"exec-warning"}>{clientName(report.health.client)} ·
            {report.health.ready?" MCP 已就绪 · "+report.health.hosts+" 台可用主机":" 需要处理"}</strong>
          {report.health.ready && <StatusQuestion client={clientName(report.health.client)}/>}
        </div>
        <p>{report.health.state==="available"
          ? "自检未登录服务器。可以在 IDE 中提问「用 zterminal 列出主机」，再指定主机验证 SSH。"
          : report.health.message}</p>
        <small>只验证本机登记和内置组件。若 IDE 仍看不到工具，请重载 MCP，确认使用相同的系统账号和配置。</small>
      </div>}
      {available.length>1 && <label className="mcp-all"><input type="checkbox" ref={all} disabled={busy || !report?.installed}
        checked={selected.length===available.length} onChange={e=>select(e.target.checked?available.map(c=>c.id):[])}/>全选可用客户端</label>}
      {report?.legacy && <p className="exec-warning">当前仍按旧版权限运行。点击「升级登记」一次，即可自动使用所有已确认指纹的个人主机。</p>}
      <div className="personal-trust">
        <ShieldCheck/>
        <div>
          <strong>现有和新增的个人主机自动可用</strong>
          <p>首次连接时在 zterminal 确认 SSH 指纹。登记的 IDE 可用该 SSH 账号执行命令、上传和下载，无需逐台设置。</p>
          <p>登录凭据留在本机。IDE 可能自动批准操作，同一系统账号下的其他程序也可能使用这些权限。</p>
        </div>
      </div>
      {report && <div className="personal-actions">
        <div className="exec-row">
          <div>{selected.length ? "已选 "+selected.length+" 个客户端" : "请选择要接入的客户端"}
            {report.enabled.some(id=>!draft.includes(id)) && <small>保存后，未勾选的客户端将停止访问。</small>}
          </div>
          {!!report.enabled.length && <button className="exec-remove" disabled={busy}
            onClick={()=>void send({action:"disable",revision:report.revision})}>停止全部访问</button>}
          <button className="primary" disabled={busy || !canSave}
            onClick={()=>void send({action:"install",revision:report.revision,clients:draft})}>
            {buttonText==="已登记"?<CircleCheck/>:<Plug/>}{buttonText}
          </button>
        </div>
        {busy && pending!=="scan" && pending!=="verify" && <p role="status">正在核对接入设置，请查看系统窗口…</p>}
        {notice && <p role="status" className="exec-live">{notice}</p>}
        {!busy && report.installed && !report.legacy && registered.length>0 && !changed && <p>在 IDE 里试试「用 zterminal 列出主机，检查测试机的磁盘空间」。</p>}
      </div>}
      {error && <p role="alert">{error}</p>}
    </section>
    {!!report?.events.length && <details className="exec-card personal-log">
      <summary><History/>最近的助手操作</summary>
      {report.events.map(item=><div key={item.id} className="exec-row">
        <span>{clientName(item.client)} · {item.alias} · {actions[item.action]}</span>
        <span>{new Date(item.time*1000).toLocaleString()} · {item.state==="ok"?"完成":item.state==="failed"?"失败":"结果未确认"}</span>
      </div>)}
    </details>}
    <details className="personal-help"><summary>文件存放位置与访问范围</summary>
      <p>上传从主目录的 <code>zt-out</code> 读取，下载保存在 <code>zt-in</code>。传输不会覆盖同名文件。</p>
      <p>远程命令具有登录账号的完整权限。需要限制主机或操作、逐次审批或配对执行机时，请使用「高级接入」。</p>
    </details>
  </section>;
}
