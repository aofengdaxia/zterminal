import { useEffect, useEffectEvent, useRef, useState, type PointerEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useCloseWarning } from "./CloseGuard";
import { ArrowLeftRight, ArrowUpFromLine, ArrowDownToLine, LoaderCircle, X } from "lucide-react";
import { fileTask, trackTransfer } from "./transferTasks";
import { watchDrops, type DropNotice } from "./fileDrop";
import { message, phases, type Cursor, type DirectoryEntry, type SavedHost } from "./owner";
import { joinPath } from "./filePaths";
import { FilePane, formatSize } from "./FilePane";
import "./file-manager.css";

export type Side = "local" | "remote";
export type Row = DirectoryEntry & { token?: string };
type Listing = { path: string; entries: Row[]; truncated: boolean; next?: Cursor; folder?: string; label?: string };
type Progress = { task?: string | null; phase: string; bytes: number; total: number };
export type Action = { op: "rename"; name: string } | { op: "preview" | "delete" };
type Request =
  | { op: "upload"; directory: string; token?: string; drop_token?: string }
  | { op: "download"; source: string; bytes: number; folder?: string }
  | { op: "local"; token: string; action: Action }
  | { op: "remote"; directory: string; entry: DirectoryEntry; action: Action };

type Drag = { side: Side; entry: Row; pointer: number; x: number; y: number; moved: boolean };
const errorText = (err: unknown) => message(typeof err === "string" ? err : "session_closed");

function useDirectory(id: string, side: Side) {
  const [dir, show] = useState<Listing>();
  const [error, fail] = useState("");
  const [home, setHome] = useState(side === "local" ? "~/" : "/");
  const [pages, paginate] = useState<Cursor[]>([]);
  const [loading, wait] = useState(true);
  const serial = useRef(0);

  async function read(path: string | null, trail: Cursor[] = [], choose = false) {
    const requestId = ++serial.current;
    wait(true);
    fail("");
    const after = trail.at(-1) ?? null;
    try {
      const reply = side === "remote" ? await invoke<Listing>("mac_list_files", { id, path, after })
        : await invoke<Listing>("mac_local_files", { id, request: choose ? { op: "choose" } : { op: "list", path: path ?? "~/", after } });
      if (requestId !== serial.current) return;
      if (path === null && !choose) setHome(reply.path);
      show(reply);
      paginate(trail);
    } catch (err) {
      if (requestId === serial.current && err !== "cancelled") fail(errorText(err));
    } finally {
      if (requestId === serial.current) wait(false);
    }
  }
  useEffect(() => {
    const frame = requestAnimationFrame(() => void read(null));
    return () => { cancelAnimationFrame(frame); serial.current++; };
  }, [id, side]);
  const refresh = () => read(dir?.path ?? null, pages);
  return { side, dir, home, pages, loading, error, read, refresh, clear: () => fail("") };
}

export type FolderView = ReturnType<typeof useDirectory>;

export function MacFileManager({ host, session, reconnect, tasks }: {
  host: SavedHost; session: string; tasks: () => void; reconnect: () => void;
}) {
  const local = useDirectory(session, "local");
  const remote = useDirectory(session, "remote");
  const view = { local, remote };
  const container = useRef<HTMLElement>(null);
  const gesture = useRef<Drag | undefined>(undefined);
  const locked = useRef(false);
  const [over, hover] = useState<Side>();
  const [dragging, drag] = useState<Side>();
  const [progress, update] = useState<Progress>();
  const [busy, wait] = useState("");
  const [task, setTask] = useState("");
  const [conflict, setConflict] = useState(false);
  const [stopping, stop] = useState("");
  const [confirm, ask] = useState(false);
  useCloseWarning(busy && !task ? busy + "关闭可能中断文件操作，请先等待完成或核对结果。" : undefined);
  const [result, announce] = useState("");
  const [error, fail] = useState("");
  const blocked = !!busy || local.loading || remote.loading;
  const uploadable = !blocked && !!remote.dir && remote.dir.path !== "/";
  const downloadable = !blocked && !!local.dir?.folder && !!remote.dir && remote.dir.path !== "/";

  async function perform(request: Request, pending: string, success: string, changed?: FolderView) {
    if (locked.current || (request.op === "local" ? local.loading : blocked)) return false;
    locked.current = true;
    wait(pending);
    fail("");
    announce("");
    setTask("");
    setConflict(false);
    stop("");
    ask(false);
    const channel = new Channel<Progress>();
    const transfer = request.op === "upload" || request.op === "download";
    channel.onmessage = p => {
      update(p);
      if (p.task) setTask(p.task);
    };
    try {
      const run = () => invoke("mac_transfer", { id: session, request, progress: channel });
      await (transfer ? trackTransfer(run) : run());
      announce(success);
      if (changed) await changed.refresh();
      return true;
    } catch (err) {
      if (err === "destination_exists" && transfer) setConflict(true);
      if (err === "cancelled") announce("已取消操作");
      else if (err === "task_cancelled" || err === "transfer_paused") announce(errorText(err));
      else fail(errorText(err));
      return false;
    } finally {
      channel.onmessage = () => {};
      update(undefined);
      wait("");
      locked.current = false;
    }
  }

  async function interrupt(op: "pause" | "cancel") {
    ask(false);
    stop(op === "pause" ? "正在暂停…" : "正在取消…");
    try { await fileTask(op, task); }
    catch (err) { if (locked.current) { stop(""); fail(errorText(err)); } }
  }

  async function version() {
    if (!task || locked.current) return;
    locked.current = true;
    setConflict(false);
    fail("");
    wait("正在另存版本…");
    try {
      const row = (await fileTask("version", task)).find(r => r.id === task);
      if (row?.status === "completed") {
        announce("已另存为 " + row.name);
        await (row.upload ? remote : local).refresh();
      } else if (row?.status === "conflict") {
        setConflict(true);
        fail(errorText("destination_exists"));
      } else announce("请在任务记录查看传输结果");
    } catch (err) {
      fail(errorText(err));
    } finally {
      wait("");
      locked.current = false;
    }
  }

  function upload(source?: { token: string } | { drop_token: string }) {
    if (!remote.dir || !uploadable) return fail("请先打开可写的远程目录，不能上传到根目录。");
    void perform({ op: "upload", directory: remote.dir.path, ...source }, "正在上传…", "已校验并上传文件", remote);
  }
  function transfer(side: Side, entry: Row, direct: boolean) {
    if (side === "local") {
      if (entry.token) upload({ token: entry.token });
      return;
    }
    if (!remote.dir || entry.bytes === null || (direct && !downloadable)) return;
    const request: Request = { op: "download", source: joinPath(remote.dir.path, entry.name), bytes: entry.bytes };
    if (direct) request.folder = local.dir?.folder;
    void perform(request, "正在下载…", "已校验并下载文件", local.dir ? local : undefined);
  }

  async function act(side: Side, entry: Row, action: Action) {
    const folder = view[side];
    if (!folder.dir || (side === "local" && !entry.token)) return false;
    const request: Request = side === "local" ? { op: "local", token: entry.token!, action }
      : { op: "remote", directory: folder.dir.path, entry, action };
    if (action.op === "preview") return perform(request, "正在准备预览…", "已打开只读副本，修改不会写回原文件");
    const target = side === "local" ? "本机" : "远程";
    return action.op === "rename"
      ? perform(request, "正在重命名…", target + "已重命名为 " + action.name, folder)
      : perform(request, "等待系统确认…", target + "已删除 " + entry.name, folder);
  }

  function hitSide(hit: Element | null) {
    const target = hit?.closest<HTMLElement>("[data-file-side]");
    return target && container.current?.contains(target) ? target.dataset.fileSide as Side : undefined;
  }

  // Finder supplies a native one-use ticket. Never treat browser data as a path.
  const dropped = useEffectEvent((event: DropNotice, hit: Element | null) => {
    const inside = hitSide(hit) === "remote";
    hover(inside && event.kind === "hover" && uploadable ? "remote" : undefined);
    if (!inside || event.kind !== "drop" || locked.current) return;
    announce("");
    if (!event.token) return fail("请每次从 Finder 拖入一个普通文件。");
    if (blocked) return fail("正在读取目录，请稍后再拖入。");
    upload({ drop_token: event.token });
  });
  useEffect(() => watchDrops((event, hit) => dropped(event, hit)), []);

  // Pointer capture works even when the native WebView owns OS file drops.
  function begin(e: PointerEvent<HTMLButtonElement>, side: Side, entry: Row) {
    if (e.button !== 0 || !e.isPrimary || gesture.current || blocked) return;
    gesture.current = { side, entry, pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function destination(e: PointerEvent) {
    const side = hitSide(document.elementFromPoint(e.clientX, e.clientY));
    if (!side || side === gesture.current?.side) return;
    if (side === "local" ? downloadable : uploadable) return side;
  }
  function move(e: PointerEvent) {
    const current = gesture.current;
    if (!current || current.pointer !== e.pointerId) return;
    if (!current.moved && Math.hypot(e.clientX - current.x, e.clientY - current.y) < 5) return;
    current.moved = true;
    drag(current.side);
    hover(destination(e));
  }
  function reset() {
    gesture.current = undefined;
    drag(undefined);
    hover(undefined);
  }
  function finish(e: PointerEvent) {
    const current = gesture.current;
    if (!current || current.pointer !== e.pointerId) return;
    const accepted = current.moved && destination(e);
    reset();
    if (accepted) transfer(current.side, current.entry, true);
  }
  useEffect(() => {
    window.addEventListener("blur", reset);
    return () => window.removeEventListener("blur", reset);
  }, []);

  return (
    <section ref={container} className={"remote-files file-manager" + (dragging ? " dragging" : "")}
      aria-label={"文件传送 · " + host.profile.alias} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={reset} onLostPointerCapture={reset}
      onKeyDown={e => { if (e.key === "Escape" && gesture.current) { e.stopPropagation(); reset(); } }}>
      <div className="fm-columns">
        {([local, remote]).map(folder => (
          <FilePane session={session} key={folder.side} folder={folder} host={host} busy={!!busy || (folder.side === "remote" && local.loading)} activeDrop={over === folder.side}
            uploadable={uploadable} downloadable={downloadable} upload={() => upload()} reconnect={reconnect}
            transfer={transfer} act={act} begin={begin} />
        ))}
      </div>
      <div className={"fm-status" + (error ? " problem" : "")} role={error ? "alert" : "status"}>
        {busy ? <LoaderCircle className="fm-spin" /> : dragging ? (dragging === "local" ? <ArrowUpFromLine /> : <ArrowDownToLine />) : <ArrowLeftRight />}
        <span title={task ? "任务 ID · " + task : ""}>{task && task.slice(0, 6) + " · "}
          {error || (busy && stopping) || (progress ? (phases[progress.phase] ?? busy) + " · " + formatSize(progress.bytes) + " / " + formatSize(progress.total)
          : busy || result || "将本机或 Finder 文件拖到右侧上传，拖回左侧下载")}</span>
        {progress && <progress aria-label="文件传送进度" max={progress.total || 1} value={progress.bytes} />}
        {busy && task && progress && progress.phase !== "publishing" && !stopping && (confirm ? <>
          <button onClick={() => ask(false)}>返回</button>
          <button onClick={() => void interrupt("cancel")}>确认取消并清理</button>
        </> : <>
          <button onClick={() => void interrupt("pause")}>暂停</button>
          <button onClick={() => ask(true)}>取消传输</button>
        </>)}
        {conflict && task && <button className="fm-version" title="自动追加编号，保留原文件" onClick={() => void version()}>另存版本</button>}
        {error || result ? <button title="关闭提示" onClick={() => { fail(""); announce(""); setConflict(false); if (!busy) setTask(""); }}><X /></button>
          : !busy && <small>单文件 ≤ 1 GiB · 不覆盖同名文件</small>}
        <button className="fm-tasks" onClick={tasks}>任务记录</button>
      </div>
    </section>
  );
}
