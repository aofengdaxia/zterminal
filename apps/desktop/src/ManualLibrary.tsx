import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, BookOpen, Check, ChevronRight, ClipboardList, FilePlus2, History, LockKeyhole, Pencil, RefreshCw, Search, Terminal, Trash2, X } from "lucide-react";
import { useCloseWarning } from "./CloseGuard";
import { CommandText } from "./preview/CommandText";
import type { Tab } from "./preview/layout";
import { localShell, personalHosts, localTerminalSupported, ownerSupported, manage, type SavedHost } from "./owner";
import { changes, defaultParameter, findBooks, identity, includeSources, kinds, label, manualError, selectedSources, targetOf,
  type Edition, type Evidence, type Instruction, type ManualRequest } from "./manuals";
import { manuals, manualTerminal, type ManualSession, type Plan } from "./manualRuntime";
import "./manual-library.css";

type ShellTab = Extract<Tab,{kind:"shell"}>;
type Props = {request:ManualRequest; tabs:Tab[]; select:(tab:string)=>void};
type Editor = {host?:SavedHost; title:string;description:string;requirements:string;steps:Instruction[]};
const when=(time:number)=>new Date(time).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
const machine=(host?:SavedHost|null)=>host?host.profile.alias+" · "+host.profile.environment:"本地 "+localShell();
const tabName=(tab:ShellTab)=>machine(tab.target)+(tab.number>1?" · "+tab.number:"");
const policy="仅在本机加密保存。请勿写入口令和敏感信息。";

function EvidenceLine({row,command}:{row:Evidence;command?:string|null}){
  return <>
    <code>{row.command?<CommandText text={command??row.command}/>:label(row)}</code>
    <small>{when(row.time)} · {row.command ? kinds[row.kind]+" · 退出码 0" : "已完成 · "+row.key.slice(5,13)}
      {row.cwd && " · "+row.cwd}</small>
    {!row.command && row.sha256 && <small className="mb-digest">SHA-256 {row.sha256}</small>}
  </>;
}

function StepEditor({steps,update}:{steps:Instruction[];update:(steps:Instruction[])=>void}){
  function swap(i:number,j:number){
    const next=steps.slice();
    [next[i],next[j]]=[next[j],next[i]];
    update(next);
  }
  return <div className="mb-steps">
    {steps.map(({source,edit},i)=>{
      const patch=(p:Partial<typeof edit>)=>update(steps.map((s,n)=>n===i?{source,edit:{...edit,...p}}:s));
      const params=source.command?.split(" ").map((word,index)=>({word,index})).filter(p=>p.index>0&&/^(?:\/|\d{1,5}$)/.test(p.word))??[];
      return <article key={source.key}>
        <div className="mb-row"><b>{i+1}</b><div className="mb-grow"><EvidenceLine row={source}/></div>
          <div className="mb-tools">
            <button title="上移" disabled={!i} onClick={()=>swap(i,i-1)}><ArrowUp/></button>
            <button title="下移" disabled={i===steps.length-1} onClick={()=>swap(i,i+1)}><ArrowDown/></button>
            <button title="移除步骤" onClick={()=>update(steps.filter(s=>s.source.key!==source.key))}><X/></button>
          </div>
        </div>
        {source.command && steps.slice(0,i).some(s=>s.source.command===source.command) && <p className="mb-caution">与前面的命令重复，请确认是否保留。</p>}
        <div className="mb-pair">
          <label>目的<input maxLength={100} value={edit.purpose} placeholder={source.command?"这一步做什么":"填写文件用途或操作标识"} onChange={e=>patch({purpose:e.target.value})}/></label>
          <label>核验方法<input maxLength={100} value={edit.verify} placeholder={source.command?"预期看到什么":"如何确认操作成功"} onChange={e=>patch({verify:e.target.value})}/></label>
        </div>
        <label>失败处理<input maxLength={100} value={edit.on_failure} placeholder="失败后停止，填写排查或回退方法" onChange={e=>patch({on_failure:e.target.value})}/></label>
        {params.length>0 && <label>每次运行时填写
          <select value={edit.parameter??""} onChange={e=>patch({parameter:e.target.value===""?null:Number(e.target.value)})}>
            <option value="">保留原命令</option>
            {params.map(p=><option key={p.index} value={p.index}>{p.word.startsWith("/")?"路径":"数值"} · {p.word}</option>)}
          </select>
        </label>}
        {!source.command && <small>人工步骤 · 请在相应工具中完成并核对。本手册不会执行后台任务或传送文件。</small>}
      </article>;
    })}
  </div>;
}

function Review({book,tabs,select}:{book:Edition;tabs:Tab[];select:Props["select"]}){
  const shells=tabs.filter((t):t is ShellTab=>t.kind==="shell" && !!t.target===!!book.host);
  const [tab,choose]=useState(shells.find(t=>(t.target?.id??null)===book.host)?.id??"");
  const [values,setValues]=useState(()=>book.steps.map(defaultParameter));
  const [preview,show]=useState<{plan:Plan;session:ManualSession}>();
  const [error,fail]=useState("");
  const [waiting,wait]=useState(false);
  const [approved,approve]=useState(false);
  const target=shells.find(t=>t.id===tab);
  const checked=target && preview && manualTerminal(tab)===preview.session ? preview : undefined;
  function clear(){show(undefined);approve(false);fail("");}
  async function check(){
    clear();
    const session=manualTerminal(tab);
    if(!session || !target)return fail("请选择已连接且开启本次历史的终端。");
    wait(true);
    try{
      const plan=await session.preview(book,values);
      if(manualTerminal(tab)!==session)throw "session_closed";
      show({plan,session});
    }catch(e){fail(manualError(e));}
    finally{wait(false);}
  }
  function start(){
    if(!checked || !target || (checked.plan.changed && !approved))return;
    if(!checked.session.start({book,values,plan:checked.plan}))return fail("该会话已结束或已有指引，请先在目标终端核对。");
    select(target.id);
    clear();
  }
  return <section className="mb-run">
    <h3><Terminal/>逐步执行</h3>
    <p>请在目标终端右上角的时钟菜单启用历史，核对目录、权限和前置条件。每条命令都要按回车执行，有核验条件时会等你确认，执行失败即停止。</p>
    <label>已打开的{book.host?" SSH ":"本地"}终端
      <select disabled={waiting} value={target?.id??""} onChange={e=>{clear();choose(e.target.value);}}>
        <option value="">选择目标终端</option>
        {shells.map((t,i)=><option key={t.id} value={t.id}>{tabName(t)} · 标签 {i+1}</option>)}
      </select>
    </label>
    {book.steps.map(({source},i)=>values[i]!==null&&<label key={source.key}>第 {i+1} 步 · {defaultParameter(book.steps[i])?.startsWith("/")?"绝对路径":"数值"}
      <input spellCheck={false} disabled={waiting} maxLength={240} value={values[i]??""}
        onChange={e=>{clear();setValues(old=>old.map((v,n)=>i===n?e.target.value:v));}}/>
    </label>)}
    {checked && target && <div className="mb-check">
      <strong>{book.title} · v{book.version} → {tabName(target)}</strong>
      {target.target && <small>{target.target.profile.login}@{target.target.profile.address} · {target.target.profile.port}</small>}
      {checked.plan.commands.map((cmd,i)=><div key={i}><span>{i+1}.</span>{cmd?<CommandText text={cmd}/>:label(book.steps[i].source)+" · 人工核对"}</div>)}
      {checked.plan.changed && <label className="mb-caution"><input type="checkbox" checked={approved} onChange={e=>approve(e.target.checked)}/>
        已换主机，我已重新核对目标系统、目录、工具版本和权限</label>}
    </div>}
    {error && <p role="alert">{error}</p>}
    {checked?<button className="primary" disabled={checked.plan.changed&&!approved} onClick={start}>开始逐步指引<ChevronRight/></button>:
      <button className="primary" disabled={!target||waiting} onClick={()=>void check()}>{waiting?"正在核对…":"核对目标与参数"}</button>}
  </section>;
}

function DraftPane({request,hosts,parent,save,back,dirty,hostError}:{
  request:ManualRequest;hosts:SavedHost[];parent?:Edition;save:(book:Edition)=>void;
  back:()=>void;dirty:(v:boolean)=>void;hostError:string;
}){
  const [hostId,setHost]=useState(request.host??"");
  const host=hosts.find(h=>h.id===hostId);
  const [records,setRecords]=useState<Evidence[]>([]);
  const [session,setSession]=useState("");
  const [refresh,reload]=useState(0);
  const [busy,wait]=useState(false);
  const [saving,persist]=useState(false);
  const [error,fail]=useState("");
  const [draft,edit]=useState<Editor>({title:parent?.title??"",description:parent?.description??"",
    requirements:parent?.requirements??"",steps:parent?.steps??[]});
  const [modified,mark]=useState(false);
  const reordered=useRef(false);
  const [confirm,discard]=useState(false);
  const container=useRef<HTMLDivElement>(null);
  function patch(change:Partial<Editor>){
    fail("");dirty(true);mark(true);discard(false);
    edit(d=>({...d,...change}));
  }
  useEffect(()=>{
    if(parent)return;
    let live=true;
    wait(true);fail("");setRecords([]);
    if(hostId&&!host){wait(false);fail(hostError||"未找到对应主机，请刷新或选择其他主机。");return;}
    const initial=request.host===host?.id;
    void manuals<{rows:Evidence[];session:string|null}>({op:"sources",target:targetOf(host),session:initial&&request.session||null})
      .then(({rows,session:current})=>{
        if(!live)return;
        const task=initial?request.task:undefined;
        const newest=[...rows].reverse();
        const selected=task?"":current??newest.find(r=>r.kind==="assistant")?.session??newest.find(r=>r.session)?.session??"";
        setSession(selected);
        setRecords(rows);
        const steps=selectedSources(rows,selected,task);
        edit(d=>({...d,host,steps}));
        if(task&&!steps.length)fail("该任务已清理、主机版本已变化或尚未成功完成。");
      }).catch(e=>{if(live)fail(manualError(e));}).finally(()=>{if(live)wait(false);});
    return ()=>{live=false;};
  },[host,hostId,request,parent,refresh,hostError]);
  const sessions=new Map<string,number>();
  for(const row of records)if(row.session)sessions.set(row.session,row.time);
  const visible=records.filter(r=>!r.session||!session||session===r.session);
  const eligible=visible.filter(r=>r.kind!=="gap");
  const ai=eligible.filter(r=>r.kind==="assistant").length;
  const task=visible.filter(r=>!r.session).length;
  function toggle(row:Evidence){
    if(draft.steps.some(s=>s.source.key===row.key))patch({steps:draft.steps.filter(s=>s.source.key!==row.key)});
    else patch({steps:includeSources(draft.steps,[row],reordered.current)});
  }
  async function submit(){
    fail("");persist(true);
    try{
      const result=await manuals<Edition>({op:"save",target:parent?null:targetOf(draft.host),draft:{
        parent:parent?identity(parent):null,title:draft.title.trim(),description:draft.description.trim(),
        requirements:draft.requirements.trim(),steps:draft.steps.map(s=>s.edit)}});
      dirty(false);save(result);
    }catch(e){fail(manualError(e));container.current?.scrollIntoView({block:"start"});}
    finally{persist(false);}
  }
  const missing=visible.length-eligible.length;
  return <div className="mb-compose" ref={container}>
    <div className="mb-row">
      <button className="secondary" disabled={saving} onClick={()=>modified?discard(true):back()}><ArrowLeft/>返回手册</button>
      <strong>{parent?"编辑 v"+parent.version+" · 另存新版本":"从记录整理"}</strong>
      {confirm&&<><span className="mb-caution">放弃未保存的修改？</span><button onClick={back}>放弃</button><button onClick={()=>discard(false)}>继续编辑</button></>}
    </div>
    {error&&<p role="alert">{error}</p>}
    <fieldset className={"mb-columns"+(parent?" mb-single":"")} disabled={saving}>
      {!parent&&<section className="mb-pool">
        <h3><History/>成功记录 <span className="mb-count">{eligible.length}</span>
          <button title="重新读取记录" disabled={busy||modified} onClick={()=>reload(n=>n+1)}><RefreshCw/></button>
        </h3>
        <label>来源
          <select value={hostId} disabled={modified} onChange={e=>{setHost(e.target.value);edit(d=>({...d,steps:[]}));}}>
            <option value="">本地 {localShell()}</option>
            {hosts.map(h=><option key={h.id} value={h.id}>{machine(h)}</option>)}
            {hostId&&!host&&<option value={hostId}>主机不可用</option>}
          </select>
        </label>
        <label>命令会话
          <select value={session} disabled={busy} onChange={e=>{
            const key=e.target.value;
            setSession(key);
            if(!modified&&!request.task)edit(d=>({...d,steps:selectedSources(records,key)}));
          }}>
            <option value="">所有会话</option>
            {session&&!sessions.has(session)&&<option value={session}>当前会话 · 暂无记录</option>}
            {[...sessions].reverse().map(([key,time],i)=><option key={key} value={key}>{when(time)} · 会话 {sessions.size-i}</option>)}
          </select>
        </label>
        <p>{ai} 条 AI 建议 · {task} 条已完成任务。{missing>0&&`另有 ${missing} 条失败、已隐藏或回放记录未收录。`}</p>
        {ai>0 && <button className="secondary" disabled={busy||draft.steps.length>=32} onClick={()=>{
          patch({steps:includeSources(draft.steps,eligible.filter(r=>r.kind==="assistant"),reordered.current)});
        }}>补选当前 AI 建议</button>}
        {busy?<p role="status">正在读取记录…</p>:!eligible.length?<p className="mb-tips">暂无可用步骤。在终端右上角打开命令历史并启用本次历史，执行一条可核对的命令，例如 <code>df -h /</code>。也可选择其他会话。</p>:
          <div className="mb-rows">{eligible.map(row=>{
            const picked=draft.steps.some(s=>s.source.key===row.key);
            return <button key={row.key} aria-pressed={picked} disabled={!picked&&draft.steps.length>=32} onClick={()=>toggle(row)}>
              <span className="mb-tick">{picked&&<Check/>}</span><span><EvidenceLine row={row}/></span>
            </button>;
          })}</div>}
        {hostError&&!hostId&&<small>{hostError}</small>}
      </section>}
      <section className="mb-editor">
        <h3><ClipboardList/>手册草稿 <span className="mb-count">{draft.steps.length} / 32 步</span></h3>
        <label>手册名称<input maxLength={48} value={draft.title} onChange={e=>patch({title:e.target.value})} placeholder="例如 检查磁盘和内存"/></label>
        <label>用途说明<input maxLength={200} value={draft.description} onChange={e=>patch({description:e.target.value})} placeholder="以后可以用这句话找回手册"/></label>
        <label>前置条件与权限<input maxLength={200} value={draft.requirements} onChange={e=>patch({requirements:e.target.value})} placeholder="例如 进入应用目录，确认当前账号可运行 Docker"/></label>
        {draft.steps.length?<StepEditor steps={draft.steps} update={steps=>{
          if(steps.length===draft.steps.length && steps.some((s,i)=>s.source.key!==draft.steps[i].source.key))reordered.current=true;
          patch({steps});
        }}/>:<p className="mb-tips">{parent?"已移除全部步骤，请返回后重新编辑。":"请勾选要保留的操作。同一会话中成功采纳的 AI 建议会预先选中。"}</p>}
        <small>{policy} 清空历史不会删除已保存的版本。</small>
        <button className="primary" disabled={busy||saving||!draft.steps.length||!draft.title.trim()||!!(hostId&&!host&&!parent)}
          onClick={()=>void submit()}><Check/>{saving?"保存中…":parent?"保存为 v"+(parent.version+1):"保存手册"}</button>
      </section>
    </fieldset>
  </div>;
}

export default function ManualLibrary({request,tabs,select}:Props){
  const [books,set]=useState<Edition[]>([]);
  const [hosts,load]=useState<SavedHost[]>([]);
  const [hostError,warn]=useState("");
  const [query,search]=useState("");
  const [chosen,choose]=useState("");
  const [version,setVersion]=useState(0);
  const [revision,refresh]=useState(0);
  const [loading,wait]=useState(true);
  const [error,fail]=useState("");
  const [draft,create]=useState<ManualRequest>();
  const [parent,revise]=useState<Edition>();
  const [dirty,mark]=useState(false);
  const [removing,remove]=useState(false);
  const [saving,persist]=useState(false);
  const [editingKey,reset]=useState(0);
  const page=useRef<HTMLElement>(null);
  useCloseWarning(dirty?"手册草稿尚未保存，关闭后会丢失本次修改。":undefined);
  function resetSelection(){
    remove(false);choose("");setVersion(0);fail("");
  }
  function open(intent:ManualRequest={},previous?:Edition){
    reset(n=>n+1);create(intent);revise(previous);remove(false);page.current?.scrollTo(0,0);
  }
  function back(){
    mark(false);create(undefined);revise(undefined);page.current?.scrollTo(0,0);
  }
  useEffect(()=>{
    if(dirty){fail("已有未保存的手册，请先保存或返回。");return;}
    resetSelection();search(request.query??"");
    if(request.draft)open(request);else back();
  },[request]);
  useEffect(()=>{
    let active=true;
    wait(true);fail("");warn("");
    void Promise.all([manuals<Edition[]>({op:"list"}),localTerminalSupported() ? personalHosts({op:"list"}) : undefined,
      ownerSupported() ? manage({op:"list"}) : undefined])
      .then(([catalog,personal,managed])=>{
        if(!active)return;
        if(!Array.isArray(catalog))throw "manual_storage";
        set(catalog);
        if(personal?.kind==="hosts" || managed?.kind==="hosts") {
          load([...(personal?.kind==="hosts"?personal.hosts:[]), ...(managed?.kind==="hosts"?managed.hosts:[])]);
          if(personal?.kind==="error")warn("个人主机列表不可用。");
        }
        else {load([]);warn("远程主机列表不可用，仍可使用本地记录。");}
      }).catch(e=>{if(active)fail(manualError(e));})
      .finally(()=>{if(active)wait(false);});
    return ()=>{active=false;};
  },[revision]);
  const latest=books.filter((b,i)=>!books.slice(i+1).some(n=>n.id===b.id)).reverse();
  const matches=findBooks(latest,query);
  const selected=matches.find(b=>b.id===chosen)??(!query||matches.length===1?matches[0]:undefined);
  const versions=books.filter(b=>b.id===selected?.id);
  const book=versions.find(b=>b.version===version)??selected;
  const previous=versions.find(b=>book && b.version===book.version-1);
  async function erase(current:Edition){
    persist(true);fail("");
    try{
      await manuals({op:"delete",book:identity(current)});
      set(rows=>rows.filter(r=>r.id!==current.id));resetSelection();
    }catch(e){fail(manualError(e));}
    finally{persist(false);}
  }
  return <section className="manual-library" ref={page} aria-label="本机操作手册">
    <div className="mb-inner">
      <header className="mb-row">
        <h2><BookOpen/>操作手册</h2><small><LockKeyhole/>本机加密保存</small>
        {!draft&&<><button className="secondary" title="刷新手册" disabled={loading||saving} onClick={()=>{resetSelection();refresh(n=>n+1);}}><RefreshCw/></button>
          <button className="primary" disabled={loading||saving} onClick={()=>open({...request,task:undefined,session:undefined})}><FilePlus2/>从记录整理</button></>}
      </header>
      {error&&<p role="alert">{error}</p>}
      {loading?<p role="status">正在读取本机手册…</p>:draft?
        <DraftPane key={editingKey} request={draft} hosts={hosts} parent={parent} hostError={hostError} dirty={mark} back={back}
          save={saved=>{set(old=>[...old,saved]);search("");resetSelection();choose(saved.id);back();}}/>:
        <div className="mb-columns">
          <section className="mb-list">
            <label className="mb-search"><Search/><input aria-label="搜索手册" spellCheck={false} placeholder="搜索名称或用一句话查找" value={query}
              onChange={e=>{resetSelection();search(e.target.value);}}/></label>
            <small>我的手册 · {matches.length}</small>
            {matches.map(b=><button className="mb-item" key={b.id} aria-pressed={selected?.id===b.id}
              onClick={()=>{resetSelection();choose(b.id);}}>
              <strong>{b.title}</strong><small>v{b.version} · {b.steps.length} 步 · {when(b.time)}</small>
            </button>)}
          </section>
          {!book?<section className="mb-empty">
            <BookOpen/><h3>{matches.length?"找到了多本手册，请选择一本":query?"没有匹配的手册":"从一次成功的操作开始"}</h3>
            <p>{matches.length?"选择后可先查看步骤和版本，查找不会执行命令。":query?"换个关键词试试。搜索只在本机进行。":"先从终端右上角的时钟启用本次历史。成功运行的 AI 建议会按会话预选，你也可以补选命令和文件任务。"}</p>
            {!matches.length&&!query&&<button className="secondary" onClick={()=>open(request)}><History/>查看可用记录</button>}
          </section>:<section className="mb-reader" key={book.id+book.version}>
            <div className="mb-row">
              <h3 className="mb-grow">{book.title}</h3>
              <select aria-label="手册版本" value={book.version} onChange={e=>{remove(false);setVersion(Number(e.target.value));}}>
                {[...versions].reverse().map(v=><option key={v.version} value={v.version}>v{v.version}{selected===v?" · 最新":""}</option>)}
              </select>
              {book===selected&&<>
                <button title="编辑手册" disabled={saving} onClick={()=>open({},book)}><Pencil/></button>
                <button title="删除手册" disabled={saving} onClick={()=>remove(true)}><Trash2/></button>
              </>}
            </div>
            <small>来源 · {book.host?hosts.find(h=>h.id===book.host)?.profile.alias??"原 SSH 主机不可用":"本地 "+localShell()} · {when(book.time)} · {book.id.slice(0,8)}</small>
            {removing&&<div className="mb-row mb-caution">将删除此手册的所有版本，保留原始历史。
              <button disabled={saving} onClick={()=>void erase(book)}>确认删除</button><button onClick={()=>remove(false)}>取消</button>
            </div>}
            {previous&&<small>与 v{previous.version} 相比 · {changes(book,previous)}</small>}
            {book.description&&<p>{book.description}</p>}
            {book.requirements&&<p className="mb-tips">前置条件与权限 · {book.requirements}</p>}
            <div className="mb-steps">{book.steps.map(({source,edit},i)=><article key={source.key}>
              <div className="mb-row"><b>{i+1}</b><div className="mb-grow">
                {edit.purpose&&<strong>{edit.purpose}</strong>}
                <EvidenceLine row={source}/>
                {edit.parameter!==null&&<small>可替换参数 · {defaultParameter(book.steps[i])}</small>}
                {edit.verify&&<p>核验 · {edit.verify}</p>}
                {edit.on_failure&&<p>失败处理 · {edit.on_failure}</p>}
              </div></div>
            </article>)}</div>
            {book===selected&&!removing?<Review book={book} tabs={tabs} select={select}/>:
              !removing&&<p>历史版本仅供阅读。逐步指引请使用最新版本。</p>}
          </section>}
        </div>}
    </div>
  </section>;
}
