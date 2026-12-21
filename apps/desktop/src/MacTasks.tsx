import { useEffect, useState } from "react";
import { ArrowDownToLine, ArrowUpFromLine, ListChecks, RefreshCw, Search } from "lucide-react";
import { phases } from "./owner";
import { formatSize } from "./fileBrowser";
import { fileTask, listTasks, transferError, type TaskAction, type TransferRow } from "./transferTasks";

const labels = {
  running: "传送中", pausing: "暂停中", cancelling: "取消中", publishing: "发布中", paused: "已暂停",
  conflict: "目标重名", unknown: "待核实", cancelled: "已取消", completed: "已完成",
};
const active = (row: TransferRow) => ["running", "pausing", "cancelling", "publishing"].includes(row.status);
const groups = ["全部", "进行中", "需关注", "已完成"];

type Collect=(host:string,id:string)=>void;
export function MacTasks({ visible,collect }: { visible: boolean;collect:Collect }) {
  const [rows, setRows] = useState<TransferRow[]>();
  const [selected, select] = useState("");
  const [query, search] = useState("");
  const [group, filter] = useState("全部");
  const [revision, refresh] = useState(0);
  const [error, fail] = useState("");
  useEffect(() => {
    if (!visible) return;
    let closed = false;
    let timer: number | undefined;
    async function read() {
      try {
        const list = await listTasks();
        if (closed) return;
        fail("");
        setRows(list);
        timer = window.setTimeout(read, list.some(active) ? 600 : 3000);
      } catch (e) {
        if (!closed) fail(transferError(e));
      }
    }
    void read();
    return () => { closed = true; window.clearTimeout(timer); };
  }, [visible, revision]);
  const matches = (rows ?? []).filter(row => {
    if (group === "进行中" && !active(row)) return false;
    if (group === "需关注" && !["paused", "conflict", "unknown"].includes(row.status)) return false;
    if (group === "已完成" && row.status !== "completed") return false;
    return [row.host, row.id, row.name, row.local_folder, row.remote, row.upload ? "上传" : "下载"].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  });
  const current = matches.find(r => r.id === selected) ?? matches[0];
  const reload = () => refresh(r => r + 1);
  return <section className="task-workspace">
    <div className="live-tasks">
      <header>
        <h2><ListChecks />传输任务</h2>
        <div className="job-search">
          <Search /><input aria-label="搜索传输任务" placeholder="主机、文件名或任务 ID" value={query} onChange={e => search(e.target.value)} />
        </div>
        <button title="刷新传输任务" onClick={reload}><RefreshCw /></button>
      </header>
      <div className="filters">
        {groups.map(g => <button key={g} className={group === g ? "selected" : ""} aria-pressed={group === g} onClick={() => filter(g)}>{g}</button>)}
      </div>
      {error ? <p role="alert">{error}</p> : !rows ? <p role="status">正在读取任务…</p> : !current ? (
        <div className="empty-state"><ListChecks />{rows.length ? "没有匹配的任务" : "暂无传输任务"}</div>
      ) : <div className="job-columns">
        <div className="job-list" aria-label="传输任务列表">
          {matches.map(row => <button key={row.id} aria-pressed={current.id === row.id} onClick={() => select(row.id)}>
            {row.upload ? <ArrowUpFromLine /> : <ArrowDownToLine />}
            <b title={row.name}>{row.name}</b>
            <span data-state={row.status === "completed" ? "succeeded" : row.status}>{labels[row.status]}</span>
            <small>{row.host.split("\n")[0]}</small>
            <time>{new Date(row.created * 1000).toLocaleTimeString("zh-CN", { hour12: false })}</time>
          </button>)}
        </div>
        <TaskDetail collect={collect} key={current.id} row={current} reload={reload} />
      </div>}
    </div>
  </section>;
}

function TaskDetail({ row, reload,collect }: { collect:Collect;row: TransferRow; reload: () => void }) {
  const [confirm, ask] = useState<TaskAction>();
  const [error, fail] = useState("");
  const [pending, setPending] = useState<TransferRow["status"]>();
  const { status } = row;
  useEffect(() => { ask(undefined); }, [status]);
  async function run(op: TaskAction) {
    ask(undefined);
    fail("");
    setPending(status);
    const pending = fileTask(op, row.id);
    reload();
    try { await pending; }
    catch (e) { fail(transferError(e)); }
    finally { setPending(undefined); reload(); }
  }
  const paused = status === "paused" || status === "conflict";
  const canStop = status === "running" || paused;
  const problem = error || (paused && row.error && row.error !== "transfer_paused" && transferError(row.error));
  return <article className="job-details">
    <header>
      <h3>{row.upload ? "上传" : "下载"} · {row.name}</h3>
      <span data-state={status}>{labels[status]}</span>
    </header>
    <dl>
      <dt>主机</dt><dd>{row.host}</dd>
      <dt>{row.upload ? "远程目标" : "远程来源"}</dt><dd><code>{row.remote}</code></dd>
      {row.local_folder && <><dt>本机目录</dt><dd>{row.local_folder}</dd></>}
      <dt>任务 ID</dt><dd><code>{row.id}</code></dd>
      <dt>提交时间</dt><dd>{new Date(row.created * 1000).toLocaleString("zh-CN", { hour12: false })}</dd>
    </dl>
    <div className="job-progress">
      <header><span>{active(row) ? phases[row.phase] ?? labels[status] : labels[status]}</span>
        <span>{formatSize(row.bytes)} / {formatSize(row.total)}</span></header>
      <progress aria-label="已传送" max={row.total || 1} value={row.total ? row.bytes : Number(status === "completed")} />
    </div>
    {problem && <p role="alert">{problem}</p>}
    {status==="completed" && row.host_id && <button className="secondary" onClick={()=>collect(row.host_id,row.id)}>整理为手册</button>}
    {status === "paused" && <p>继续前将重新连接，核对源文件和已传内容。</p>}
    {status === "conflict" && <p>另存版本会在文件名后追加随机编号，保留原文件。</p>}
    {status === "unknown" && <p>无法确认是否已发布。请先检查目标文件和暂存文件，此任务不会重试。</p>}
    {active(row) && <p>可关闭文件标签。退出应用会中断传输，建议先暂停。</p>}
    <div className="file-actions">
      {confirm ? <>
        <span>{confirm === "forget" ? "仅移除本机记录，保留文件，无法再续传或清理。"
          : "取消传输并删除本次暂存文件？"}</span>
        <button onClick={() => ask(undefined)}>返回</button>
        <button onClick={() => void run(confirm)}>{confirm === "forget" ? "确认移除" : "确认取消"}</button>
      </> : pending !== status && <>
        {status === "running" && <button onClick={() => void run("pause")}>暂停</button>}
        {status === "paused" && <button className="primary" onClick={() => void run("resume")}>继续传输</button>}
        {status === "conflict" && <button className="primary" onClick={() => void run("version")}>另存版本</button>}
        {canStop && <button onClick={() => ask(paused ? "discard" : "cancel")}>取消传输</button>}
        {!active(row) && <button onClick={() => ask("forget")}>仅移除记录</button>}
      </>}
    </div>
  </article>;
}
