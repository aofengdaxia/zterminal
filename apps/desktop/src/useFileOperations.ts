import { useEffect, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useCloseWarning } from "./CloseGuard";
import { fileTask, trackTransfer } from "./transferTasks";
import { eligible } from "./fileBrowser";
import { joinPath } from "./filePaths";
import { message, type DirectoryEntry } from "./owner";
import {
  outcome,
  measureRate,
  transferFailure,
  type TransferProgress as Progress,
  processQueue,
  unsentItems,
  type FileQueue,
  type QueueItem,
  type Receipt,
  type SendRequest,
} from "./fileQueue";
import type { FolderView, Row, Side } from "./useFileDirectory";

export type Action = { op: "rename"; name: string } | { op: "preview" | "delete" };
type Operation =
  | { op: "local"; token: string; action: Action }
  | { op: "remote"; directory: string; entry: DirectoryEntry; action: Action }
  | { op: "create_local"; folder: string; name: string }
  | { op: "create_remote"; directory: string; name: string };
type Prepared = { id: string; files: { token: string; bytes: number; name: string; directory?: boolean }[] };
const code = (err: unknown) => (typeof err === "string" ? err : "session_closed");

export function useFileOperations(session: string, host: string, local: FolderView, remote: FolderView) {
  const locked = useRef(false);
  const live = useRef(true);
  const hold = useRef(false);
  const [queue, setQueue] = useState<FileQueue>();
  const [halting, halt] = useState(false);
  const [progress, update] = useState<Progress>();
  const [busy, wait] = useState("");
  const [task, setTask] = useState("");
  const [conflict, setConflict] = useState(false);
  const [stopping, stop] = useState("");
  const [confirm, ask] = useState(false);
  const [result, announce] = useState("");
  const [error, fail] = useState("");
  const planned = !!queue && queue.phase !== "done";
  const unresolved = local.unresolved || remote.unresolved;
  const blocked = !!busy || planned || local.loading || remote.loading || unresolved;
  const uploadable = !blocked && !!remote.dir && remote.dir.path !== "/";
  const hasDestination = !!local.dir?.folder && local.dir.can_download !== false;
  const downloadable = uploadable && hasDestination;
  useCloseWarning(
    planned
      ? "队列中尚未开始的文件将不会发送。已提交的文件可在任务记录中查看。"
      : busy && !task
        ? busy + "关闭可能中断文件操作，请先等待完成或核对结果。"
        : undefined,
  );
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      hold.current = true;
    };
  }, []);

  function clear() {
    fail("");
    announce("");
    setConflict(false);
    if (!locked.current) setTask("");
  }
  function lock(title: string) {
    clear();
    locked.current = true;
    wait(title);
    stop("");
    ask(false);
  }
  function unlock() {
    locked.current = false;
    wait("");
    update(undefined);
    stop("");
    ask(false);
  }
  function discard(batch?: string) {
    if (batch)
      void invoke("mac_upload_sources", { id: session, request: { op: "discard", batch } }).catch(() => {});
  }
  // All file operations share one native SFTP connection in this pane. Capture
  // the task ID from this invocation, never from a previous render.
  async function execute(request: Operation | SendRequest): Promise<Receipt> {
    const channel = new Channel<Progress>();
    const measure = measureRate();
    let id: string | undefined;
    setTask("");
    stop("");
    ask(false);
    channel.onmessage = (p) => {
      if (!live.current) return;
      update(measure(p, performance.now()));
      if (p.task) {
        id = p.task;
        setTask(p.task);
      }
    };
    try {
      const run = () => invoke("mac_transfer", { id: session, request, progress: channel });
      await (request.op === "upload" || request.op === "download" || request.op === "tree" ? trackTransfer(run) : run());
      return { state: "completed", task: id };
    } catch (err) {
      const { reason, task } = transferFailure(err, id);
      if (task) setTask(task);
      return {
        state: outcome(reason),
        task,
        rejectedBeforeStart: !task && ["transfer_busy", "capacity_reached"].includes(reason),
        detail: reason === "cancelled" ? "已取消操作" : message(reason),
      };
    } finally {
      channel.onmessage = () => {};
      update(undefined);
    }
  }
  async function run(
    request: Operation | SendRequest,
    pending: string,
    success: string,
    changed?: FolderView,
  ) {
    if (
      !live.current ||
      locked.current ||
      (request.op === "local" || request.op === "create_local" ? local.loading || local.unresolved || planned : blocked)
    )
      return false;
    lock(pending);
    setQueue(undefined);
    try {
      const result = await execute(request);
      if (result.state === "completed") {
        announce(success);
        if (changed && live.current) await changed.refresh();
        return true;
      }
      if (result.state === "conflict" && result.task) setConflict(true);
      if (result.state === "cancelled" || result.state === "paused") announce(result.detail!);
      else fail(result.detail!);
      return false;
    } finally {
      unlock();
    }
  }

  async function interrupt(op: "pause" | "cancel") {
    const id = task;
    ask(false);
    stop(op === "pause" ? "正在暂停…" : "正在取消…");
    try {
      await fileTask(op, id);
    } catch (err) {
      if (locked.current) {
        stop("");
        fail(message(code(err)));
      }
    }
  }

  async function version(item?: QueueItem) {
    const id = item?.task ?? task;
    if (!id || locked.current || blocked) return;
    lock("正在另存版本…");
    try {
      const row = (await fileTask("version", id)).find((r) => r.id === id);
      if (row?.status === "completed") {
        announce("已另存为 " + row.name);
        if (item && queue)
          setQueue({
            ...queue,
            items: queue.items.map((i) =>
              i === item ? { ...i, state: "completed", detail: "已另存为 " + row.name } : i,
            ),
          });
        if (live.current) await (row.upload ? remote : local).refresh();
      } else if (row?.status === "conflict") {
        if (!item) {
          setConflict(true);
          setTask(id);
        }
        fail(message("destination_exists"));
      } else announce("请在任务记录查看传输结果");
    } catch (err) {
      fail(message(code(err)));
    } finally {
      unlock();
    }
  }

  async function finish(plan: FileQueue) {
    discard(plan.batch);
    setQueue(plan);
    setTask("");
    announce("");
    if (live.current) await (plan.side === "local" ? remote : local).refresh();
  }
  function pauseQueue() {
    hold.current = true;
    halt(true);
  }
  function includeItem(item: QueueItem, checked: boolean) {
    if (locked.current || item.directory) return;
    setQueue((plan) =>
      plan?.phase === "review"
        ? {
            ...plan,
            items: plan.items.map((row) =>
              row === item ? { ...row, state: checked ? "waiting" : "skipped" } : row,
            ),
          }
        : plan,
    );
  }
  const remaining = queue ? unsentItems(queue) : [];
  function reviewRemaining() {
    if (!queue || !remaining.length || blocked || locked.current) return;
    const current = remaining.every(({ request, name, bytes }) => {
      if (request.op === "upload") {
        return uploadable && remote.dir?.path === request.directory && !!request.token &&
          local.dir?.entries.some(r => r.token === request.token && r.name === name && r.bytes === bytes);
      }
      return request.op === "download" && downloadable && !!remote.dir &&
        local.dir?.folder === request.folder && joinPath(remote.dir.path, name) === request.source &&
        remote.dir.entries.some(r => r.name === name && r.bytes === bytes && eligible(r));
    });
    if (!current) {
      fail("原文件或目录已变化，请核对两侧位置后重新选择。");
      return;
    }
    clear();
    setQueue({
      ...queue, phase: "review",
      items: remaining.map(({ name, bytes, request }) => ({ name, bytes, request, state: "waiting" })),
    });
  }
  async function startQueue() {
    if (!queue || !["review", "held"].includes(queue.phase) || locked.current) return;
    const plan =
      queue.phase === "review"
        ? { ...queue, items: queue.items.filter((i) => i.state === "waiting") }
        : queue;
    if (!plan.items.length) return;
    hold.current = false;
    halt(false);
    const title = queue.side === "local" ? "正在上传" : "正在下载";
    lock(title + "…");
    try {
      const result = await processQueue(
        plan,
        (item) => {
          wait(title + " · " + item.name);
          return execute(item.request);
        },
        setQueue,
        () => !live.current || hold.current,
      );
      if (!live.current) return;
      if (result.phase === "done") await finish(result);
      else {
        setQueue(result);
        setTask("");
        announce("后续文件已暂停，请核对结果再继续。");
      }
    } finally {
      halt(false);
      unlock();
    }
  }
  async function dismissQueue() {
    if (!queue || locked.current) return;
    if (queue.phase === "held") {
      lock("正在结束队列…");
      try {
        await finish({
          ...queue,
          phase: "done",
          items: queue.items.map((i) => (i.state === "waiting" ? { ...i, state: "skipped" } : i)),
        });
      } finally {
        unlock();
      }
    } else if (queue.phase !== "running") {
      if (queue.phase === "review") discard(queue.batch);
      setQueue(undefined);
      clear();
    }
  }

  async function send(side: Side, rows: Row[], elsewhere = false, batch?: string) {
    const dir = remote.dir;
    const up = side === "local";
    const tree = !batch && !elsewhere && rows.length === 1 && rows[0].kind === "directory";
    if (
      locked.current ||
      blocked ||
      !live.current ||
      !dir ||
      dir.path === "/" ||
      !rows.length ||
      rows.length > 96 ||
      rows.some((row) => (!tree && !eligible(row)) || (up && !row.token)) ||
      (!up && !downloadable && !elsewhere) ||
      (elsewhere && rows.length > 1)
    ) {
      discard(batch);
      return;
    }
    const localPath = batch
      ? "本机所选文件"
      : "本机 " + (local.dir?.label ? local.dir.label + " · " : "") + (local.dir?.path ?? "");
    const remotePath = host + " " + dir.path;
    const route = {
      side,
      source: up ? localPath : remotePath,
      destination: up ? remotePath : localPath,
    };
    if (tree) {
      lock("正在核对文件夹内容和目标目录…");
      setQueue(undefined);
      try {
        const manifest = await invoke<Prepared>("mac_upload_sources", {
          id: session,
          request: up
            ? { op: "tree_upload", token: rows[0].token, directory: dir.path }
            : { op: "tree_download", source: joinPath(dir.path, rows[0].name), folder: local.dir?.folder },
        });
        if (!live.current) return discard(manifest.id);
        setQueue({
          ...route,
          phase: "review",
          batch: manifest.id,
          items: manifest.files.map(({ name, bytes, token, directory }) => ({
            name, bytes, directory, state: "waiting",
            request: { op: "tree", batch: manifest.id, token },
          })),
        });
      } catch (err) {
        fail(message(code(err)));
      } finally {
        unlock();
      }
      return;
    }
    const items: QueueItem[] = rows.map((row) => ({
      name: row.name,
      bytes: row.bytes!,
      state: "waiting",
      request: up
        ? { op: "upload", directory: dir.path, token: row.token }
        : {
            op: "download",
            source: joinPath(dir.path, row.name),
            bytes: row.bytes!,
            folder: elsewhere ? undefined : local.dir?.folder,
          },
    }));
    if (items.length === 1) {
      try {
        await run(
          items[0].request,
          up ? "正在上传…" : "正在下载…",
          up ? "已校验并上传文件" : "已校验并下载文件",
          up ? remote : local.dir ? local : undefined,
        );
      } finally {
        discard(batch);
      }
      return;
    }
    clear();
    setQueue({
      ...route,
      phase: "review",
      items,
      batch,
    });
  }
  async function upload(drop_token?: string, count?: number) {
    if (locked.current || planned) return;
    if (unresolved) return fail("地址尚未确认，请先打开目录或选择保留原目录。");
    if (!remote.dir || !uploadable) return fail("请先打开可写的远程目录，不能上传到根目录。");
    const directory = remote.dir.path;
    if (drop_token && (count ?? 1) === 1) {
      await run({ op: "upload", directory, drop_token }, "正在上传…", "已校验并上传文件", remote);
      return;
    }
    lock(drop_token ? "正在核对拖入的文件…" : "请选择要上传的文件…");
    let batch: Prepared;
    try {
      batch = await invoke<Prepared>("mac_upload_sources", {
        id: session,
        request: { op: "prepare", directory, drop_token },
      });
    } catch (err) {
      if (err === "cancelled") announce("已取消操作");
      else fail(message(code(err)));
      return;
    } finally {
      unlock();
    }
    await send(
      "local",
      batch.files.map((f) => ({ ...f, kind: "file", modified: null })),
      false,
      batch.id,
    );
  }

  function create(side: Side, name: string) {
    const localSide = side === "local";
    const folder = localSide ? local : remote;
    if (!folder.dir || (localSide ? !folder.dir.folder : folder.dir.path === "/"))
      return Promise.resolve(false);
    const request: Operation = localSide
      ? { op: "create_local", folder: folder.dir.folder!, name }
      : { op: "create_remote", directory: folder.dir.path, name };
    return run(request, "正在新建文件夹…", "已新建文件夹 " + name, folder);
  }
  function act(side: Side, entry: Row, action: Action) {
    const folder = side === "local" ? local : remote;
    if (!folder.dir || (side === "local" && !entry.token)) return Promise.resolve(false);
    const request: Operation =
      side === "local"
        ? { op: "local", token: entry.token!, action }
        : { op: "remote", directory: folder.dir.path, entry, action };
    if (action.op === "preview") return run(request, "正在准备预览…", "已打开只读副本，修改不会写回原文件");
    const target = side === "local" ? "本机" : "远程";
    return action.op === "rename"
      ? run(request, "正在重命名…", target + "已重命名为 " + action.name, folder)
      : run(request, "等待系统确认…", target + "已删除 " + entry.name, folder);
  }
  return {
    queue,
    planned,
    includeItem,
    reviewRemaining,
    remaining: remaining.length,
    startQueue,
    dismissQueue,
    pauseQueue,
    halting,
    progress,
    task,
    busy,
    blocked,
    confirm,
    ask,
    stopping,
    error,
    fail,
    result,
    clear,
    conflict,
    version,
    interrupt,
    uploadable,
    downloadable,
    hasDestination,
    send,
    upload,
    create,
    act,
  };
}
export type FileOperations = ReturnType<typeof useFileOperations>;
