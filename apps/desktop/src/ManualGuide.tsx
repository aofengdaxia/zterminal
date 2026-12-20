import { useSyncExternalStore } from "react";
import { BookOpen, Check, X } from "lucide-react";
import { CommandText } from "./preview/CommandText";
import { label } from "./manuals";
import type { ManualSession } from "./manualRuntime";
import "./manual-guide.css";

export function ManualGuide({session,top}:{session:ManualSession;top:boolean}) {
  const run=useSyncExternalStore(session.subscribe,session.read);
  if(!run)return null;
  const {book,phase,step,plan,note}=run;
  const current=book.steps[step];
  return <aside className={"manual-guide"+(top?" near-top":"")} aria-label="逐步执行手册">
    <header><BookOpen size={15}/><strong>{book.title} · v{book.version}</strong>
      <span>{Math.min(step+1,book.steps.length)} / {book.steps.length}</span>
      <button title="结束指引，保留终端现状" aria-label="结束指引" onClick={session.stop}><X size={15}/></button>
    </header>
    {current ? <>
      <div>{plan.commands[step] ? <CommandText text={plan.commands[step]!}/> : label(current.source)+" · "+current.source.key.slice(5,13)+" · 请在任务记录中自行核对"}</div>
      {current.edit.purpose && <small>{current.edit.purpose}</small>}
      {current.edit.verify && <small>核验 · {current.edit.verify}</small>}
      {phase==="failed" && current.edit.on_failure && <small>失败处理 · {current.edit.on_failure}</small>}
      <footer>
        <span role="status" data-failed={phase==="failed"}>{note}</span>
        {phase==="verify" && <button className="primary" onClick={session.confirm}>已核验，继续</button>}
        {phase==="ready" && <>
          <button onClick={()=>void session.apply(true)}>已满足，跳过</button>
          <button className="primary" onClick={()=>void session.apply()}>{plan.commands[step]?"填入终端":"已人工核对"}</button>
        </>}
      </footer>
    </> : <footer><Check size={15}/>指引结束 · 已核对 {step-run.skipped} 步，跳过 {run.skipped} 步</footer>}
  </aside>;
}
