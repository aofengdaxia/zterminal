import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ArrowDownToLine, ArrowUp, ArrowUpFromLine, ChevronLeft, ChevronRight, File, Folder, Home, Link, RefreshCw, Search, X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { useCloseWarning } from "./CloseGuard";
import { macHostsSupported, manage, message, phases, stateNames, transfer, type Cursor, type Directory, type DirectoryEntry, type ManagedTask, type SavedHost, type Transfer } from "./owner";
import { watchDrops, type DropNotice } from "./fileDrop";
import { FileAddress } from "./FileAddress";
import { MacFileManager } from "./MacFileManager";
import "./remote-files.css";

const bytes = (n: number) => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KiB" : (n / 1048576).toFixed(1) + " MiB";
const fullPath = (dir: string, file: string) => (dir === "/" ? "" : dir) + "/" + file;
const active = (task: ManagedTask) => ["running", "cancelling"].includes(task.state);

export function DesktopActions({ task, refresh }: { task: ManagedTask; refresh: () => void }) {
  const [busy, wait] = useState(false);
  const [notice, show] = useState("");
  const [saved, savedLocally] = useState(false);
  if (!task.desktop) return null;
  const download = task.action === "download" && task.state === "succeeded";
  const interrupted = task.action === "upload" && task.state === "interrupted";
  if (!download && !interrupted) return null;
  async function act(op: "save" | "resume" | "discard") {
    wait(true);
    show("");
    const result = await transfer({ op, task_id: task.id });
    wait(false);
    if (result.error) show(result.error);
    else if (op === "save") {
      savedLocally(true);
      show("文件已校验并保存到本地。");
      refresh();
    } else refresh();
  }
  return (
    <div className="file-actions">
      {download && !saved && !task.download_available && <span>暂存已领取或已失效</span>}
      {download && !saved && task.download_available && <button className="primary" disabled={busy} onClick={() => void act("save")}>
        <ArrowDownToLine />保存到本地
      </button>}
      {interrupted && <>
        {task.progress?.phase !== "cleaning" &&
          <button disabled={busy} onClick={() => void act("resume")}>选择原文件续传</button>}
        <button disabled={busy} onClick={() => void act("discard")}>取消并清理</button>
      </>}
      <span role="status">{busy ? "等待系统确认…" : notice}</span>
    </div>
  );
}

const fileError = (e: unknown) => message(typeof e === "string" ? e : "session_closed");

function useMacSession(host: SavedHost) {
  const [session, setSession] = useState<string>();
  const [problem, setProblem] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let closed = false;
    let id: string | undefined;
    const release = () => { if (id) void invoke("mac_close_files", { id }).catch(() => {}); };
    const frame = requestAnimationFrame(() => {
      void invoke<string>("mac_open_files", { target: { host_id: host.id, revision: host.revision } })
        .then((opened) => {
          id = opened;
          if (closed) release();
          else setSession(opened);
        }, (e: unknown) => { if (!closed) setProblem(fileError(e)); });
    });
    return () => { closed = true; cancelAnimationFrame(frame); release(); };
  }, [host.id, host.revision, attempt]);
  return { session, problem, reconnect: () => { setSession(undefined); setProblem(""); retry((n) => n + 1); } };
}

export function RemoteFiles({ host, tasks }: { host: SavedHost; tasks: () => void }) {
  if (macHostsSupported()) return <MacFiles key={host.revision} host={host} tasks={tasks} />;
  return <LinuxFiles host={host} tasks={tasks} />;
}

function MacFiles({ host, tasks }: { host: SavedHost; tasks: () => void }) {
  const { session, problem, reconnect } = useMacSession(host);
  return session ? <MacFileManager key={session} host={host} tasks={tasks} session={session} reconnect={reconnect} /> :
    <div className="file-connecting" role="status">{problem || "正在连接 " + host.profile.alias + "…"}
      {problem && <button className="secondary" onClick={reconnect}>重新连接</button>}
    </div>;
}

function LinuxFiles({ host, tasks }: { host: SavedHost; tasks: () => void }) {
  const pane = useRef<HTMLElement>(null);
  const [home, setHome] = useState("/");
  const [hovering, hover] = useState(false);
  const [path, setPath] = useState<string | null>(null);
  const [pages, paginate] = useState<Cursor[]>([]);
  const after = pages.at(-1);
  function navigate(to: string | null) {
    setPath(to);
    paginate([]);
  }
  const [dir, list] = useState<Directory>();
  const [query, search] = useState("");
  const [revision, reload] = useState(0);
  const [selected, select] = useState<DirectoryEntry>();
  const [hash, edit] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [job, watch] = useState<string>();
  const [task, report] = useState<ManagedTask>();
  const [tick, poll] = useState(0);
  const [stopping, confirmStop] = useState(false);
  const target = { host_id: host.id, revision: host.revision };

  useEffect(() => {
    let closed = false;
    list(undefined);
    fail("");
    select(undefined);
    search("");
    const request = manage({ op: "directory", target: { host_id: host.id, revision: host.revision }, path, after });
    void request.then((reply) => {
      if (closed) return;
      if (reply.kind === "directory") {
        if (path === null) setHome(reply.path);
        list(reply);
      }
      else fail(message(reply.kind === "error" ? reply.code : "directory_unavailable"));
    }, (e: unknown) => { if (!closed) fail(fileError(e)); });
    return () => { closed = true; };
  }, [host, path, revision, after]);

  useEffect(() => {
    if (!job) return;
    let closed = false;
    let timer: number | undefined;
    async function check() {
      const reply = await manage({ op: "tasks" });
      if (closed) return;
      const row = reply.kind === "tasks" && reply.tasks.find((t) => t.id === job && t.desktop && t.host_id === host.id);
      if (!row) {
        report(undefined);
        watch(undefined);
        fail("无法确认文件任务状态，请先查看任务记录。");
        return;
      }
      report(row);
      if (active(row)) timer = window.setTimeout(check, 750);
      else if (row.download_available) timer = window.setTimeout(check, 10000);
      else if (row.state === "succeeded" && row.action === "upload") reload((n) => n + 1);
    }
    void check();
    return () => { closed = true; window.clearTimeout(timer); };
  }, [host.id, job, tick]);

  async function start(request: Transfer) {
    wait(true);
    confirmStop(false);
    fail("");
    const reply = await transfer(request);
    wait(false);
    if (!reply.id) return fail(reply.error || "无法确认结果，请先查看任务记录。");
    select(undefined);
    report(undefined);
    watch(reply.id);
  }
  async function cancel(task: ManagedTask) {
    wait(true);
    const reply = await manage({ op: "stop_task", task_id: task.id });
    wait(false);
    confirmStop(false);
    if (reply.kind !== "stop_requested") fail("无法确认取消请求，请查看任务记录。");
    poll((n) => n + 1);
  }
  const current = dir?.path ?? path;
  const needle = query.toLowerCase();
  const rows = dir?.entries.filter((e) => e.name.toLowerCase().includes(needle));
  const parent = current?.slice(0, current.lastIndexOf("/")) || "/";
  const p = task?.progress;
  const done = p?.phase === "verifying" ? p.verified_bytes : p?.transferred_bytes;
  const disabled = busy || (!!job && (!task || active(task)));
  useCloseWarning(disabled ? "文件任务尚未结束。关闭不会取消后台任务，请到任务记录核对进度。" : undefined);
  const uploadable = !!dir && current !== "/" && !disabled;
  const dropped = useEffectEvent((event: DropNotice, hit: Element | null) => {
    const inside = hit && pane.current?.contains(hit);
    hover(!!inside && event.kind === "hover" && uploadable);
    if (!inside || event.kind !== "drop") return;
    if (!event.token) return fail("请每次拖入一个本地普通文件。");
    if (!dir || !uploadable) return fail("当前目录或任务状态不允许上传，请稍后重试。");
    void start({ op: "upload", target, directory: dir.path, drop_token: event.token });
  });
  useEffect(() => watchDrops((event, hit) => dropped(event, hit)), []);
  return (
    <section ref={pane} className="remote-files linux-files" aria-label={"远程文件 · " + host.profile.alias}>
      {hovering && <div className="file-drop"><ArrowUpFromLine /><strong>松开后核对上传</strong><code>{current}</code></div>}
      <header>
        <strong>SFTP</strong>
        <span>{host.profile.login}@{host.profile.address} · {host.profile.environment}</span>
        <button className="primary" disabled={!uploadable} title="选择文件，或将一个本地文件拖到此窗格"
          onClick={() => {
            if (!dir) return;
            void start({ op: "upload", target, directory: dir.path });
          }}>
          <ArrowUpFromLine />上传文件
        </button>
      </header>
      <nav>
        <button title="起始目录" onClick={() => { navigate(null); reload((v) => v + 1); }}><Home /></button>
        <button title="上一级" disabled={!current || current === "/"} onClick={() => navigate(parent)}><ArrowUp /></button>
        <FileAddress current={current ?? ""} home={home} disabled={disabled} navigate={to => {
          navigate(to);
          reload(v => v + 1);
        }} />
        <button title="刷新目录" onClick={() => reload((v) => v + 1)}><RefreshCw /></button>
        <label><Search /><input aria-label="筛选文件" placeholder="筛选本页" value={query} onChange={(e) => search(e.target.value)} /></label>
      </nav>
      {selected && dir && <form onSubmit={(e) => {
        e.preventDefault();
        if (selected.bytes !== null) void start({ op: "download", target, source: fullPath(dir.path, selected.name), bytes: selected.bytes, sha256: hash.toLowerCase() });
      }}>
        <label>下载 {selected.name} · {bytes(selected.bytes!)}
          <input required spellCheck={false} pattern="[A-Fa-f0-9]{64}" maxLength={64} placeholder="填入可信来源提供的 SHA-256" value={hash} onChange={(e) => edit(e.target.value.trim())} />
        </label>
        <button className="primary" disabled={disabled || !/^[\da-f]{64}$/i.test(hash)}>校验并暂存</button>
        <button type="button" title="关闭" onClick={() => select(undefined)}><X /></button>
      </form>}
      {error && <p role="alert">{error}</p>}
      <div className="remote-table" key={pages.length}>
        <div className="remote-entry headings"><span>名称</span><span>大小</span><span>修改时间</span><span /></div>
        {rows?.map((entry) => {
          const folder = entry.kind === "directory";
          const isFile = entry.kind === "file";
          const Icon = folder ? Folder : entry.kind === "link" ? Link : File;
          const canRead = entry.bytes !== null && entry.bytes <= 1073741824 && current !== "/";
          return (
            <div className="remote-entry" key={entry.name}>
              <button className="remote-name" title={entry.name} disabled={!folder} onClick={() => navigate(fullPath(dir!.path, entry.name))}>
                <Icon /><span>{entry.name}</span>
              </button>
              <span>{isFile && entry.bytes !== null ? bytes(entry.bytes) : entry.kind === "link" ? "软链接" : "—"}</span>
              <time>{entry.modified === null ? "—" : new Date(entry.modified * 1000).toLocaleString("zh-CN", { hour12: false })}</time>
              {isFile && <button disabled={!canRead || disabled} title={canRead ? "下载 " + entry.name : "仅支持专用目录内不超过 1 GiB 的普通文件"}
                onClick={() => { select(entry); edit(""); fail(""); }}><ArrowDownToLine />下载</button>}
            </div>
          );
        })}
        {!rows?.length && !error && <p>{dir ? (query ? "没有匹配的文件" : "目录为空") : "正在读取远程目录…"}</p>}
        {dir?.truncated && <p>部分名称无法安全显示，或本次读取达到了目录扫描上限。</p>}
      </div>
      <footer>
        {(pages.length > 0 || dir?.next) && <div className="remote-pages">
          <button title="上一页" aria-label="上一页" disabled={!pages.length} onClick={() => paginate(pages.slice(0, -1))}><ChevronLeft /></button>
          第 {pages.length + 1} 页
          <button title="下一页" aria-label="下一页" disabled={!dir?.next} onClick={() => dir?.next && paginate([...pages, dir.next])}><ChevronRight /></button>
        </div>}
        <span role="status">
          {busy ? "等待确认或正在提交…" : (task ? <>
            {task.action === "upload" ? "上传" : "下载"} · {stateNames[task.state]}
            {p && active(task) && ` · ${phases[p.phase] || ""}`}
            {p && ` · ${bytes(done ?? 0)} / ${bytes(p.total_bytes)}`}
            {task.error && " · " + message(task.error)}
          </> : job ? "正在查询任务…" : `${rows?.length ?? 0} 项 · 上传和下载均不覆盖已有文件`)}
        </span>
        {task && active(task) && p && <progress aria-label="文件传输进度" value={done ?? 0} max={p.total_bytes || 1} />}
        {task?.state === "running" && <div className="file-actions">
          {stopping ? <>
            <button disabled={busy} onClick={() => confirmStop(false)}>继续传输</button>
            <button disabled={busy} onClick={() => void cancel(task)}>确认取消</button>
          </> : <button disabled={busy} onClick={() => confirmStop(true)}>取消传输</button>}
        </div>}
        {task && <DesktopActions key={task.id} task={task} refresh={() => poll((n) => n + 1)} />}
        <button onClick={tasks}>任务记录</button>
      </footer>
    </section>
  );
}
