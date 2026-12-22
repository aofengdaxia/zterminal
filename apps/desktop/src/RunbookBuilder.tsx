import { invoke } from "@tauri-apps/api/core";
import { ArrowDown, ArrowUp, ClipboardCheck, Plus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { CopyBlock } from "./ExecutorSettings";
import type { Toolset } from "./executorConfig";
import { actionNames } from "./owner";
import { ChooseSource, ReviewSource, type Outline } from "./RunbookSource";

type Permission = {
  review_required?: boolean; action: keyof typeof actionNames; scope: string; expires_at: number; timeout_seconds: number;
};
type Target = { id: string; alias: string; environment: string; permissions: Permission[] };
type Access = {
  status: { protocol_version: number; service_version: string }; observed_at: number; hosts: Target[];
};
// Drafts are user input. Never persist a permission, a timeout or an
// approval decision in them. Those come from the most recent inspection.
type Step = Pick<Permission, "action" | "scope"> & { file?: string };
type Draft = { steps: Step[]; guard: boolean; id: string; version: string; cli: boolean; source?: Outline };
type Editor = { draft?: Draft; save: (value: Draft) => void };

const stamp = (seconds: number) => new Date(seconds * 1000).toLocaleString();
const newId = () => "job-" + Array.from(crypto.getRandomValues(new Uint8Array(10)), n => n.toString(16).padStart(2,"0")).join("");
const usable = (p: Step, files: Toolset) =>
  (p.action !== "upload" && p.action !== "download") || files === "both" || files === p.action;
const validFile = (name: string) => !!name && name !== "." && name !== ".." &&
  !/[/\\:]/.test(name) && !Array.from(name).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
  new TextEncoder().encode(name).length <= 255;

function Builder({host, files, now, draft, save}: Editor & {host: Target; files: Toolset; now: number}) {
  const [initial] = useState<Draft>(() => ({ steps: [], guard: false, id: newId(), version: "1", cli: false }));
  const current = draft ?? initial;
  function update(fields: Partial<Draft>) { save({ ...current, ...fields }); }
  const { steps, guard, id, version, cli, source } = current;
  const validVersion = /^[1-9]\d{0,9}$/.test(version) && Number(version) < 2 ** 32;
  const permission = (p: Step) => host.permissions.find(s =>
    s.action === p.action && s.scope === p.scope && s.expires_at > now);
  const available = (p: Step) => usable(p,files) && !!permission(p);
  const review = steps.some(p => permission(p)?.review_required);
  const valid = validVersion && steps.length > 0 && steps.every(p => available(p) && (p.action !== "upload" || validFile(p.file || "")));
  const allowGuard = steps.length > 1 && steps[0].action === "run_check";
  const manual = { host_id: host.id, run_id: id, version: Number(version),
    ...(allowGuard && guard ? {preflight: true} : {}),
    steps: steps.map(({action,scope,file})=>({action,scope,file})) };
  function reorder(i: number, offset: number) {
    const copy = [...steps];
    copy.splice(i + offset, 0, ...copy.splice(i,1));
    setSteps(copy);
  }
  function setSteps(next: Step[]) {
    update({ steps: next, guard: guard && next.length > 1 && next[0] === steps[0] });
  }
  const reference = source && <ReviewSource source={source} target={host.alias + " · " + host.environment}
    allowed={host.permissions.filter(available)} change={value => update({source: value})}
    build={choices => update({source: {...source, reviewing:false}, steps: choices, guard:false, id:newId()})}/>;
  if (source?.reviewing) return reference;
  return <>
    {reference}
    {!source && !steps.length && <ChooseSource choose={value => update({source:value})}/>}
    <div className="runbook-scopes">
      {host.permissions.map(p => <div className="exec-row" key={p.action+"-"+p.scope}>
        <div><strong>{actionNames[p.action]} · {p.scope}</strong>
          <small>{p.expires_at <= now ? "授权已到期" : "到期于 " + stamp(p.expires_at)} · 超时 {p.timeout_seconds} 秒
            {p.review_required && " · 逐次审批"}{!usable(p,files) && " · 请先启用相应文件工具"}</small>
        </div>
        <button className="secondary" aria-label={"添加步骤 "+p.scope}
          disabled={!available(p) || steps.length >= 32} onClick={()=>setSteps([...steps, {action:p.action, scope:p.scope}])}><Plus/>添加步骤</button>
      </div>)}
    </div>
    {!!steps.length && <>
      <div className="exec-row"><h3>无头手册 · {steps.length}/32</h3>
        <label className="runbook-revision">版本<input type="text" inputMode="numeric" maxLength={10} value={version}
          aria-invalid={!validVersion} onChange={e=>update({ version:e.target.value })}/></label>
      </div>
      <ol className="runbook-steps">
        {steps.map((p,i)=><li key={i}>
          <div className="exec-row">
            <span>{actionNames[p.action]} · {p.scope}</span>
            <div>
              <button aria-label={"上移第 "+(i+1)+" 步"} disabled={!i} onClick={()=>reorder(i,-1)}><ArrowUp/></button>
              <button aria-label={"下移第 "+(i+1)+" 步"} disabled={i===steps.length-1} onClick={()=>reorder(i,1)}><ArrowDown/></button>
              <button aria-label={"移除第 "+(i+1)+" 步"} onClick={()=>setSteps(steps.filter((_,j)=>j!==i))}><X/></button>
            </div>
          </div>
          {p.action==="upload" && <label>待发文件名（zt-out）
            <input placeholder="只填写文件名" autoComplete="off" spellCheck={false} value={p.file ?? ""} maxLength={255}
              onChange={e=>setSteps(steps.map((s,j)=>i===j?{...s,file:e.target.value}:s))}/>
            {!!p.file && !validFile(p.file) && <small role="alert">请去掉目录、控制字符或过长的名称。</small>}
          </label>}
          {p.action==="download" && <small>文件暂存于执行机，成功后用任务编号单独领取。</small>}
          {!available(p) && <small role="alert">此步骤当前不可用，请核对授权与文件工具。</small>}
        </li>)}
      </ol>
      {allowGuard && <div className="exec-warning">
        <label>
          <input type="checkbox" checked={guard}
            onChange={event=>update({ guard:event.target.checked })}/>
          将首步用作前置检查
        </label>
        <small>仅用于约定了退出码的检查脚本。0 继续，42 表示目标已满足并跳过余下步骤，其他非零码停止并报错。</small>
      </div>}
      <div className="exec-row">
        <div className="exec-choices" role="group" aria-label="手册格式">
          <button aria-pressed={!cli} onClick={()=>update({cli:false})}>MCP</button>
          <button aria-pressed={cli} onClick={()=>update({cli:true})}>CLI</button>
        </div>
        <button className="secondary" onClick={()=>update({id:newId()})}>生成新运行编号</button>
      </div>
      {!validVersion && <p role="alert">版本应为 1 至 4294967295 的整数。</p>}
      {valid && <p>请按当前权限重新预览。授权、步骤或参数有变化时，请勿沿用旧计划。</p>}
      {valid && <CopyBlock label={cli ? "手册 JSON" : "zterminal_runbook 预览参数"}
        text={JSON.stringify(cli ? manual : {mode:"preview",manual}, null, 2)}/>}
      {valid && review && <p>需要逐次审批。预览后，{cli
        ? <>用同一份 JSON 执行 <code>zterminal runbook request --plan-id &lt;plan_id&gt; --json</code></>
        : <>提交相同的 manual、plan_id 和 <code>mode=request</code></>}。在执行机「受管主机授权」批准后，重新预览，确认 review 为 approved 再运行。</p>}
      {valid && <p>{cli ? <>用标准输入传给 <code>zterminal runbook preview --json</code>。核对后执行 <code>zterminal runbook run --plan-id &lt;plan_id&gt; --json</code>，传入同一份手册。</> :
        <>把参数交给助手调用 <code>zterminal_runbook</code>。核对计划{review ? "并获批后" : "后"}把 mode 改为 run，并补上返回的 plan_id。</>}
        {" "}断线后按原参数重新预览，继续同一次运行时保留编号。重新执行整份手册才需要新编号。</p>}
    </>}
  </>;
}

type Connection = { code: string; files: Toolset; disabled: boolean; registered: number };

// McpSettings keys this component by the connection identity. Keep only the
// drafts across rescans. Changing accounts must discard even in-memory input.
export function RunbookBuilder({ installed, ...connection }: Connection & { installed: boolean }) {
  const [host, select] = useState("");
  const [drafts, setDrafts] = useState<Map<string, Draft>>(() => new Map());
  function save(host: string, draft: Draft) {
    setDrafts(previous => new Map(previous).set(host, draft));
  }
  return installed ? <Inspection {...connection} host={host} select={select} drafts={drafts} save={save}/> : null;
}

function Inspection({code, files, registered, disabled, host, select, drafts, save}: Connection & {
  host: string; select: (id: string) => void;
  drafts: Map<string, Draft>; save: (host: string, value: Draft) => void;
}) {
  const [access,set] = useState<Access>();
  const [error,fail] = useState("");
  const [busy,wait] = useState(false);
  const [now,tick] = useState(0);
  useEffect(()=>{
    if(!access)return;
    const start = performance.now();
    const timer=window.setInterval(()=>tick(access.observed_at+Math.floor((performance.now()-start)/1000)),1000);
    return ()=>window.clearInterval(timer);
  },[access]);
  async function inspect() {
    wait(true); fail("");
    try {
      const result = await invoke<Access>("mcp_diagnostics",{code});
      set(result); tick(result.observed_at);
      // Do not silently switch a draft to a different target after revocation.
      if (!result.hosts.some(t => t.id === host) && !hasDraft)
        select(result.hosts[0]?.id ?? "");
    } catch(e) {
      set(undefined);
      fail(e==="executor_busy"?"另一个操作正在进行，请稍后重试。" : e==="mcp_unavailable"?"无法验证本机 MCP 程序，请检查安装。" :
        code.startsWith("windows:")?"未能读取本机授权，请核对服务 SID、运行账号和任务服务版本。" :
        code.startsWith("linux:")?"未能读取本机授权，请核对服务 UID、运行账号和任务服务版本。" :
        "无法读取执行机授权，请核对账号、接入码、代理监听状态和执行机版本。");
    } finally {wait(false);}
  }
  const target=access?.hosts.find(t=>t.id===host);
  const active = target?.permissions.filter(p => p.expires_at > now) ?? [];
  const available = active.filter(p => usable(p, files));
  const hasDraft = !!(drafts.get(host)?.steps.length || drafts.get(host)?.source);
  const staleDraft = !!access && !target && hasDraft;
  return <section className="exec-card" aria-label="接入自检与无头手册">
    <div className="exec-row">
      <h3><ClipboardCheck/>接入自检与无头手册</h3>
      <button className="secondary" disabled={disabled || busy} onClick={()=>void inspect()}>{busy?"正在自检…":"检查可用权限"}</button>
    </div>
    <p>用当前账号核对服务和有效授权。不会登录目标主机、传送文件或执行命令。选择已获授权的步骤可生成手册。</p>
    {error && <p role="alert">{error}</p>}
    {!access && drafts.size > 0 && <p>已在本次设置中保留草稿。请重新检查权限，核对步骤后再复制。</p>}
    {!busy && access && <>
      <p className="exec-live" role="status">已连接 · {code.startsWith("windows:") || code.startsWith("linux:") ? "本机服务" : code.split(":").at(-1)} · v{access.status.service_version} · {access.hosts.length} 台主机 · {stamp(access.observed_at)}</p>
      <ul className="runbook-diagnostics" aria-label="自检结果">
        <li>{registered ? "已注册 " + registered + " 个客户端" : "尚未注册当前配置"}</li>
        <li>任务服务在线</li>
        <li>{active.length ? "当前主机 " + active.length + " 项有效授权" : "当前主机无有效授权"}</li>
        <li>{available.length ? available.length + " 项可用" : active.length ?
          "对应文件工具未启用" : "暂无可用操作"}</li>
        <li>目标主机未连接测试</li>
      </ul>
      {staleDraft && <p className="exec-warning" role="alert">
        原主机不在本次授权列表中，已暂停草稿的全部步骤。请核对账号、授权和有效期后重新检查。
      </p>}
      {!access.hosts.length && !staleDraft && <p className="exec-warning">没有有效授权。请让维护者在受管主机中核对助手账号和到期时间。</p>}
      {!!access.hosts.length && <div className="exec-row"><label htmlFor="runbook-host">授权主机</label>
        <select id="runbook-host" value={host} onChange={e=>select(e.target.value)}>
          {staleDraft && <option value={host} disabled>原主机授权不可用</option>}
          {access.hosts.map(t=><option key={t.id} value={t.id}>{t.alias} · {t.environment} · {t.id}</option>)}
        </select>
      </div>}
      {target && <Builder key={target.id} host={target} files={files} now={now}
        draft={drafts.get(target.id)} save={value=>save(target.id,value)}/>}
    </>}
  </section>;
}
