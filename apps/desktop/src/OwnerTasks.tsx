import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDownToLine, ArrowUpFromLine, ListChecks, ScrollText, RefreshCw, Search, SquareTerminal } from "lucide-react";
import { MacTasks } from "./MacTasks";
import { accountLabel, localTerminalSupported, actionNames, phases, manage, message, ownerSupported, stateNames, type LogLine, type ManagedTask } from "./owner";
import { DesktopActions } from "./RemoteFiles";
import "./owner-tasks.css";

const icons = { run_check: SquareTerminal, read_logs: ScrollText, upload: ArrowUpFromLine, download: ArrowDownToLine };
const active = (state: string) => state === "running" || state === "cancelling";
const relevant = (state: string) => ["unknown", "failed", "interrupted"].includes(state);
const formatDate = (date: number) => new Date(date * 1000).toLocaleString("zh-CN", { hour12: false });
const bytes = (n: number) => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KiB" : (n / 1048576).toFixed(1) + " MiB";

type Collect=(host:string,id:string)=>void;
export type TaskSource = "personal" | "managed" | "demo";
export function TaskWorkspace({ visible, children, source, setSource, collect }: {
  collect:Collect;
  visible: boolean;
  children: ReactNode;
  source: TaskSource;
  setSource: (source: TaskSource) => void;
}) {
  const live = localTerminalSupported();
  if (live && !ownerSupported()) return <MacTasks visible={visible} collect={collect}/>;
  if (!ownerSupported()) return children;
  return (
    <section className="task-workspace">
      <nav className="task-source" aria-label="任务来源">
        {live && <button aria-pressed={source==="personal"} onClick={() => setSource("personal")}>个人传输</button>}
        <button aria-pressed={source==="managed"} onClick={() => setSource("managed")}>后台任务</button>
        {!live && <button aria-pressed={source==="demo"} onClick={() => setSource("demo")}>演示记录</button>}
      </nav>
      {source==="personal" ? <MacTasks visible={visible} collect={collect}/> : source==="demo" ? children : visible && <LiveTasks collect={collect}/>}
    </section>
  );
}

function LiveTasks({collect}:{collect:Collect}) {
  const [rows, setRows] = useState<ManagedTask[]>();
  const [hosts, setHosts] = useState<Record<string, string>>({});
  const [selected, select] = useState("");
  const [query, search] = useState("");
  const [group, filter] = useState("全部");
  const [revision, refresh] = useState(0);
  const [error, fail] = useState("");
  useEffect(() => {
    let closed = false;
    let timer: number | undefined;
    async function read() {
      const result = await manage({ op: "tasks" });
      if (closed) return;
      if (result.kind === "tasks") {
        setRows(result.tasks);
        setHosts(result.aliases);
        fail("");
        timer = window.setTimeout(read, result.tasks.some((r) => active(r.state)) ? 1000 : 4000);
      } else {
        setRows(undefined);
        setHosts({});
        select("");
        fail(message(result.kind === "error" ? result.code : "owner_unavailable"));
      }
    }
    void read();
    return () => { closed = true; window.clearTimeout(timer); };
  }, [revision]);

  const visible = (rows ?? []).filter((t) => {
    if (group === "进行中" && !active(t.state)) return false;
    if (group === "需关注" && !relevant(t.state)) return false;
    if (group === "已完成" && t.state !== "succeeded") return false;
    return [t.scope, t.id, t.host_id, hosts[t.host_id], t.uid].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  });
  const current = visible.find((t) => t.id === selected) ?? visible[0];
  return (
    <div className="live-tasks">
      <header>
        <h2><ListChecks />任务记录</h2>
        <div className="job-search">
          <Search />
          <input aria-label="搜索后台任务" placeholder="主机、操作、账号或任务 ID" value={query} onChange={(e) => search(e.target.value)} />
        </div>
        <button title="刷新后台任务" onClick={() => refresh((r) => r + 1)}><RefreshCw /></button>
      </header>
      <div className="filters">
        {["全部", "进行中", "需关注", "已完成"].map((g) => (
          <button key={g} className={g === group ? "selected" : ""} aria-pressed={g === group} onClick={() => filter(g)}>{g}</button>
        ))}
      </div>
      {error ? <p role="alert">{error}</p> : !rows ? <p role="status">正在读取任务…</p> : !current ? (
        <div className="empty-state"><ListChecks />{rows.length ? "没有匹配的任务" : "暂无有效授权下的后台任务"}</div>
      ) : (
        <div className="job-columns">
          <div className="job-list" aria-label="后台任务列表">
            {visible.map((row) => {
              const Icon = icons[row.action];
              return (
                <button key={row.id} aria-pressed={current.id === row.id} onClick={() => select(row.id)}>
                  <Icon />
                  <b>{row.desktop ? "桌面" + actionNames[row.action] + " · " + row.id.slice(0, 6) : row.scope}</b>
                  <span data-state={row.state}>{stateNames[row.state]}</span>
                  <small>{hosts[row.host_id] || row.host_id} · {accountLabel(row.uid)}</small>
                  <time>{new Date(row.created_at * 1000).toLocaleTimeString("zh-CN", { hour12: false })}</time>
                </button>
              );
            })}
          </div>
          <TaskDetails collect={collect} key={current.id} task={current} alias={hosts[current.host_id]} refresh={() => refresh((r) => r + 1)} />
        </div>
      )}
    </div>
  );
}

function TaskDetails({ task, alias, refresh, collect }: { collect:Collect; task: ManagedTask; alias?: string; refresh: () => void }) {
  const [asking, confirm] = useState(false);
  const [busy, wait] = useState(false);
  const [notice, inform] = useState("");
  const p = task.progress;
  const done = p?.phase === "verifying" ? p.verified_bytes : p?.transferred_bytes;
  async function stop() {
    wait(true);
    const result = await manage({ op: "stop_task", task_id: task.id });
    inform(result.kind === "stop_requested" ? "已请求取消，请核对最终状态。" : "未能取消，请刷新确认任务状态。");
    wait(false);
    confirm(false);
    refresh();
  }
  return (
    <article className="job-details">
      <header>
        <h3>{actionNames[task.action]} · {task.scope}</h3>
        <span data-state={task.state}>{stateNames[task.state]}</span>
      </header>
      <dl>
        <dt>主机</dt><dd>{alias || task.host_id} · {accountLabel(task.uid)}</dd>
        <dt>任务 ID</dt><dd><code>{task.id}</code></dd>
        <dt>提交时间</dt><dd>{formatDate(task.created_at)}</dd>
        {task.elapsed_ms != null && <><dt>执行耗时</dt><dd>{task.elapsed_ms.toLocaleString()} ms</dd></>}
        {task.exit_code != null && <><dt>退出码</dt><dd>{task.exit_code}</dd></>}
      </dl>
      {p && done != null && (
        <div className="job-progress">
          <header><span>{phases[p.phase]}</span><span>{bytes(done)} / {bytes(p.total_bytes)}</span></header>
          <progress aria-label="传输进度" max={p.total_bytes || 1} value={p.total_bytes ? done : Number(task.state === "succeeded")} />
          <small>已校验 {bytes(p.verified_bytes)}{p.resumed_from > 0 && " · 续传起点 " + bytes(p.resumed_from)}</small>
        </div>
      )}
      {task.error && <code className="job-error">{task.error}</code>}
      {task.state === "unknown" && <p>无法确认远程结果，请核实后再操作。保留原任务 ID 查询回执，勿重复提交变更。</p>}
      {!task.desktop && task.state === "interrupted" && <p>{p?.phase === "cleaning"
        ? "清理未完成，请用原账号再次请求取消。"
        : task.action === "upload" || task.action === "download"
          ? "请用原账号和任务 ID 调用 zterminal_resume 续传，或用 zterminal_cancel 取消。请勿重新创建任务。"
          : "请用原任务 ID 核对回执和服务器状态。不会自动重跑。"}</p>}
      {!task.desktop && task.action === "download" && task.state === "succeeded" && <p>
        {task.download_available
          ? "文件已校验，等待领取。请用原账号和任务 ID 调用 zterminal_fetch，或使用 zterminal tasks fetch。"
          : "文件已校验，当前没有可领取的暂存。请检查原账号的本地文件和领取回执。"}
      </p>}
      {task.state==="succeeded" && !task.exit_code && <button className="secondary" onClick={()=>collect(task.host_id,task.id)}>整理为手册</button>}
      <DesktopActions task={task} refresh={refresh} />
      {task.state === "running" && p?.phase !== "publishing" && (
        asking ? <div className="job-confirm">
          <p>{task.action === "read_logs" ? "取消本次日志读取？" : task.action === "run_check" ? "请求停止真实远程命令？已产生的变更仍会保留。" : "取消真实文件传输并放弃临时文件？"}</p>
          <button disabled={busy} onClick={() => confirm(false)}>继续执行</button>
          <button className="stop-job" disabled={busy} onClick={() => void stop()}>确认取消</button>
        </div> : <button className="stop-job" onClick={() => confirm(true)}>取消任务</button>
      )}
      {notice && <p role="status">{notice}</p>}
      {(task.action === "run_check" || task.action === "read_logs") && <CommandOutput id={task.id} logs={task.action === "read_logs"} />}
    </article>
  );
}

function CommandOutput({ id, logs }: { id: string; logs: boolean }) {
  const [lines, show] = useState<LogLine[]>([]);
  const [lost, mark] = useState(false);
  const [error, fail] = useState("");
  const [attempt, retry] = useState(0);
  const box = useRef<HTMLPreElement>(null);
  const tail = useRef(true);
  useEffect(() => {
    let closed = false;
    let timer: number | undefined;
    let after = 0;
    fail("");
    mark(false);
    async function read() {
      const reply = await manage({ op: "task_output", task_id: id, after });
      if (closed) return;
      if (reply.kind !== "task_output" || reply.page.task_id !== id) {
        show([]);
        fail(message(reply.kind === "error" ? reply.code : "owner_unavailable"));
        return;
      }
      const page = reply.page;
      if (page.lost) mark(true);
      after = page.next;
      if (page.lines.length) show((old) => [...(page.lost ? [] : old), ...page.lines].slice(-128));
      if (page.has_more || active(page.state)) timer = window.setTimeout(read, page.has_more ? 0 : 600);
    }
    void read();
    return () => { closed = true; window.clearTimeout(timer); };
  }, [id, attempt]);
  useEffect(() => {
    if (box.current && tail.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);
  return (
    <div className="job-output">
      <h4>{logs ? "日志快照" : "命令输出"} <small>{logs ? "按授权截取 · 最多 8 KiB" : "最近 128 行"} · 已过滤</small></h4>
      {lost && <p>部分输出已超出保留范围。</p>}
      {error ? <p role="alert">{error} <button onClick={() => retry((v) => v + 1)}>重新读取</button></p> : (
        <pre ref={box} onScroll={(e) => {
          const node = e.currentTarget;
          tail.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
        }}>
          {!lines.length && "暂无可显示的输出"}
          {lines.map((line) => <span key={line.sequence} data-stream={line.stream}><b>{line.stream}</b>{line.text}</span>)}
        </pre>
      )}
    </div>
  );
}
