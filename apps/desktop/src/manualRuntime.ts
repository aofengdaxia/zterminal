import { invoke } from "@tauri-apps/api/core";
import { identity, manualError, targetOf, type Edition } from "./manuals.ts";
import type { SavedHost } from "./owner";
import type { Completed } from "./bashPrompt";

export const manuals = <T,>(request:object)=>invoke<T>("manuals",{request});
export type Plan = { changed:boolean; commands:(string|null)[] };
export type Run = { book:Edition; plan:Plan; values:(string|null)[] };
type Phase = "ready" | "checking" | "filled" | "running" | "verify" | "failed" | "done";
type Progress = Run & { step:number; phase:Phase; note:string; skipped:number };

const terminals=new Map<string, ManualSession>();
export const manualTerminal=(tab:string)=>terminals.get(tab);

// A guide can only stage one verified line in its own empty prompt. PTY
// completion events never invoke fill, send Return, or launch the next step.
export class ManualSession {
  private progress?:Progress;
  private listeners=new Set<()=>void>();
  private boundary=false;
  readonly tab:string;
  readonly terminal:number;
  readonly target:SavedHost|null;
  private fill:(s:string)=>boolean;
  private active:()=>boolean;
  constructor(tab:string, terminal:number, target:SavedHost|null,
    fill:(s:string)=>boolean, active:()=>boolean) {
    this.tab=tab;
    this.terminal=terminal;
    this.target=target;
    this.fill=fill;
    this.active=active;
    terminals.set(tab,this);
  }
  subscribe=(fn:()=>void)=>{ this.listeners.add(fn); return ()=>{this.listeners.delete(fn);}; };
  read=()=>this.progress;
  private update(next?:Progress) {
    this.progress=next;
    this.listeners.forEach(f=>f());
  }
  private patch(p:Partial<Progress>){
    if(this.progress)this.update({...this.progress,...p});
  }
  dispose(){
    if(terminals.get(this.tab)===this)terminals.delete(this.tab);
    this.update();
  }
  preview(book:Edition,values:(string|null)[]) {
    return manuals<Plan>({op:"plan",book:identity(book),values,target:targetOf(this.target),terminal:this.terminal});
  }
  start(run:Run){
    if(this.progress || terminals.get(this.tab)!==this || !run.book.steps.length ||
        run.book.steps.length!==run.plan.commands.length || run.values.length!==run.book.steps.length)return false;
    this.update({...run,step:0,phase:"ready",note:"",skipped:0});
    return true;
  }
  stop=()=>this.update();
  input(s:string) {
    const run=this.progress;
    if(!run)return;
    if(run.phase==="filled"){
      if(s==="\r")this.patch({phase:"running",note:"等待退出码…"});
      else this.patch({phase:"failed",note:"输入已修改，已停止指引。请自行核对终端输入。"});
    } else if(run.phase==="checking"){
      this.patch({phase:"ready",note:"终端输入发生变化，请重新核对。"});
    }
  }
  completed(entry:Completed) {
    const run=this.progress;
    if (!run || run.phase!=="running") return;
    if (run.plan.commands[run.step]!==entry.command) {
      this.patch({phase:"failed",note:"实际回显与计划不一致，已停止。"});
      return;
    }
    entry.source="book";
    if (entry.code!==0) {
      this.patch({phase:"failed",note:"退出码 "+entry.code+"，已停止。请先核对结果，勿重复提交。"});
    } else if(run.book.steps[run.step].edit.verify.trim()) {
      this.patch({phase:"verify",note:"退出码 0，请核验结果。"});
    } else this.advance(false);
  }
  confirm=()=>{
    if(this.progress?.phase==="verify" && this.active())this.advance(false);
  };
  ended(){this.boundary=true;}
  flushed(){
    if(this.boundary && this.progress?.phase==="running")this.patch({phase:"failed",note:"没有可核对的回显，已停止。"});
    this.boundary=false;
  }
  private advance(skip:boolean) {
    const run=this.progress;
    if(!run)return;
    const step=run.step+1;
    this.patch({step,skipped:run.skipped+Number(skip),phase:step===run.book.steps.length?"done":"ready",
      note:skip?"上一步已跳过":run.plan.commands[run.step]?"上一步退出码 0":"上一步已人工核对"});
  }
  async apply(skip=false) {
    const run=this.progress;
    if(!run || run.phase!=="ready" || !this.active() || terminals.get(this.tab)!==this)return;
    const waiting:Progress={...run,phase:"checking",note:"正在复核版本与目标…"};
    this.update(waiting);
    try {
      const fresh=await this.preview(run.book,run.values);
      if(this.progress!==waiting)return;
      if(!this.active() || terminals.get(this.tab)!==this || fresh.changed!==run.plan.changed ||
        JSON.stringify(fresh.commands)!==JSON.stringify(run.plan.commands))throw "manual_changed";
      if(skip || fresh.commands[run.step]===null) { this.advance(skip);return; }
      const text=fresh.commands[run.step];
      if(!text || !this.fill(text)) {
        this.patch({phase:"ready",note:"请先回到空白提示符并关闭查找和历史。"});
        return;
      }
      this.patch({phase:"filled",note:"已填入，请核对后按回车"});
    } catch(e) {
      if(this.progress===waiting)this.patch({phase:"failed",note:manualError(e)});
    }
  }
}
