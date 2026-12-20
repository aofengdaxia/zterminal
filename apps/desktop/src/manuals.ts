import type { SavedHost } from "./owner";

export type Evidence = {
  key: string; session: string; time: number;
  kind: "manual" | "assistant" | "gap" | "upload" | "download" | "run_check" | "read_logs";
  command: string | null; cwd: string | null; bytes: number | null; sha256: string | null;
};
export type Instruction = { source: Evidence; edit: { key: string; purpose: string; verify: string; on_failure:string; parameter: number | null } };
export type Selection = { id: string; version: number };
export type Edition = Selection & {
  title: string; description: string; requirements: string; host: string | null;
  time: number; steps: Instruction[];
};
export type ManualRequest = {
  host?: string; session?: string; task?: string; query?: string; draft?: boolean;
};
export const identity = (b: Edition): Selection => ({id: b.id, version:b.version});
export const targetOf = (host?: SavedHost | null) => host ? {host_id:host.id,revision:host.revision} : null;
export const kinds = {manual:"手动",assistant:"AI 建议",gap:"未收录",upload:"上传文件",download:"下载文件",run_check:"固定检查",read_logs:"读取日志"};
export function label(row: Evidence) {
  if (row.command) return row.command;
  return kinds[row.kind] + (row.bytes == null ? "" : " · " + row.bytes.toLocaleString() + " 字节");
}
export function instruction(source: Evidence): Instruction {
  return {source, edit: {key:source.key, purpose:"", verify:"", on_failure:"", parameter:null}};
}
export function defaultParameter(s: Instruction) {
  return s.edit.parameter === null ? null : s.source.command!.split(" ")[s.edit.parameter];
}
export function bookIntent(text:string): ManualRequest | undefined {
  const q=text.trim();
  if (/^(?:请|帮我|请帮我)?(?:把)?(?:本次|刚才的?|这些|上面的?|当前)?(?:步骤|操作|命令|会话)?(?:保存|整理|生成|记)(?:成|为|一份|到)?(?:操作)?(?:手册|教程)[。！!]?$/u.test(q))
    return {draft:true};
  if (/^(?:请|帮我|请帮我)?(?:(?:用|按|按照)(?:上次|之前)|(?:用|按|按照|查找|搜索|找|打开|执行|运行)?(?:操作手册|手册|教程))/u.test(q)
      || /^(?:请|帮我|请帮我)?(?:查找|搜索|找|打开|用|执行|运行).+(?:手册|教程)[?？。]?$/.test(q)) return {query:q};
}

function normalize(s:string) {
  return s.toLowerCase().replace(/请帮我|帮我|请|上次的?|之前的?|操作手册|手册|教程|按照|查找|打开|运行|执行|再来一次|再来|一遍|一下|重新|再做|一次|方法|做法|搜索|[^\p{L}\p{N}]/gu,"");
}
// Local matching, independent of a configured model. A match never starts a run.
export function findBooks(books:Edition[], question:string) {
  const q=normalize(question).replace(/^(?:按|用|找)/u,"");
  if (!q) return books;
  const parts=Array.from(new Set([...q.matchAll(/[a-z0-9]+|(?=(\p{Script=Han}{2}))/gu)].map(m=>m[1] || m[0])));
  const terms=parts.filter(part=>/^[a-z0-9]+$/.test(part));
  return books.map(book=>{
    const title=normalize(book.title);
    const full=title+" "+normalize(book.description);
    const score=book.id.startsWith(q) || title===q ? 100
      : terms.some(term=>!full.includes(term)) ? 0
      : full.includes(q) || (title.length>1 && q.includes(title)) ? 80
      : parts.filter(part=>full.includes(part)).length;
    return {book, score};
  }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score).map(r=>r.book);
}

export function selectedSources(rows: Evidence[], session:string, task?:string) {
  return rows.filter(row=>task ? row.key==="task_"+task : row.kind==="assistant" && row.session===session)
    .slice(-32).map(instruction);
}

// Preserve the original event order until the operator moves a step.
export function includeSources(steps:Instruction[], extra:Evidence[], reordered:boolean) {
  const used=new Set(steps.map(s=>s.source.key));
  const selected=extra.filter(r=>r.kind!=="gap"&&!used.has(r.key)).slice(0,32-steps.length);
  const merged=[...steps,...selected.map(instruction)];
  return reordered ? merged : merged.sort((a,b)=>a.source.time-b.source.time);
}

export function changes(current:Edition, older:Edition) {
  const result:string[]=[];
  for (const [k,label] of [["title","标题"],["description","说明"],["requirements","前置条件"]] as const)
    if (current[k]!==older[k]) result.push(label+"已修改");
  const index = new Map(older.steps.map((s,i)=>[s.source.key,i]));
  current.steps.forEach((s,i)=>{
    const old=index.get(s.source.key);
    if(old===undefined) result.push("新增第 "+(i+1)+" 步");
    else {
      if (old!==i) result.push("第 "+(old+1)+" 步移至第 "+(i+1)+" 步");
      if (JSON.stringify(s.edit)!==JSON.stringify(older.steps[old].edit)) result.push("第 "+(i+1)+" 步设置已修改");
    }
  });
  older.steps.forEach((s,i)=>{
    if (!current.steps.some(x=>x.source.key===s.source.key)) result.push("移除原第 "+(i+1)+" 步");
  });
  return result.join(" · ") || "步骤与说明相同";
}

const messages:Record<string,string> = {
  invalid_manual:"请检查标题和步骤，说明中请勿填写口令、密钥、链接或敏感信息。",
  manual_storage:"手册库无法通过校验，已保留原文件。请核对私有目录及备份。",
  manual_changed:"手册版本已更新或已删除，请重新打开核对。",
  manual_source_changed:"来源记录已变化，请重新选择步骤。",
  manual_target:"主机或登录身份已变化，请核对主机后重新连接。",
  manual_history_required:"请在目标终端启用本次历史，确认主机与会话一致。",
  manual_parameter:"请填写有效的绝对路径或数字。禁止空格、上级目录、敏感路径和 Shell 语法。",
  manual_capacity:"手册库已满，请清理不再需要的手册。",
  session_closed:"会话已关闭，请重新选择。",
  login_busy:"本机记录正在更新，请稍后重试。",
  history_unavailable:"无法读取命令历史，请检查本机记录与密钥。",
};
export const manualError=(e:unknown)=>messages[String(e)] ?? "手册操作未完成，请刷新后重试。";
