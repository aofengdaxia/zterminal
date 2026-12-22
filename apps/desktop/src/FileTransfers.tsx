import { macShortcuts } from "./owner";
import { useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ArrowRight,
  ArrowUpFromLine,
  ArrowDownToLine,
  CheckCircle2,
  CircleAlert,
  File,
  LoaderCircle,
  Pause,
  Play,
  X,
} from "lucide-react";
import type { FileOperations } from "./useFileOperations";
import type { Side } from "./useFileDirectory";
import { phases } from "./owner";
import { formatSize } from "./fileBrowser";
import { queueSummary, totalSize, type QueueItem } from "./fileQueue";

const labels = {
  waiting: "等待",
  running: "传输中",
  completed: "已校验",
  paused: "已暂停",
  failed: "失败",
  cancelled: "已取消",
  unknown: "需核对",
  conflict: "同名",
  skipped: "未发送",
};

function completionHint(items: QueueItem[]) {
  const has = (state: QueueItem["state"]) => items.some((item) => item.state === state);
  if (has("unknown")) return "有文件需要核对，请先检查目标目录和任务记录。";
  if (has("failed") || has("paused") || has("cancelled")) return "部分文件未完成，可在任务记录中查看详情。";
  if (has("conflict")) return "原文件已保留。点「另存版本」可用新名称保存。";
  if (has("skipped")) return "队列已结束，已跳过剩余文件。";
  return "所选文件已全部传送并校验。";
}

function BatchPanel({ actions }: { actions: FileOperations }) {
  const { queue, startQueue, halting, pauseQueue, dismissQueue, version, busy } = actions;
  const current = useRef<HTMLLIElement>(null);
  const [unfinished, showUnfinished] = useState(false);
  useEffect(() => { showUnfinished(false); }, [queue?.phase]);
  const index = queue?.items.findIndex((item) => item.state === "running");
  useEffect(() => {
    current.current?.scrollIntoView({ block: "nearest" });
  }, [index]);
  if (!queue) return null;
  const { phase, items } = queue;
  const review = phase === "review";
  const up = queue.side === "local";
  const chosen = review ? items.filter((i) => i.state === "waiting") : items;
  const count = chosen.length;
  const waiting = items.filter((i) => i.state === "waiting").length;
  const pending = items.filter(i => i.state !== "completed");
  const filtered = phase === "done" && unfinished && pending.length > 0;
  const Icon = up ? ArrowUpFromLine : ArrowDownToLine;
  return (
    <section className={"fm-batch " + phase} aria-label="传输队列">
      <div className="fm-batch-top">
        <Icon />
        <strong>
          {review ? "确认" : ""}
          {up ? "上传" : "下载"} {count} 项
        </strong>
        <small>{formatSize(totalSize(chosen))}</small>
        <span className="fm-batch-brief">
          {review
            ? items.some((i) => i.directory)
              ? "保留空文件夹，不合并已有目录"
              : "逐个校验，遇到同名文件保留原件"
            : queueSummary(items)}
        </span>
        <div className="fm-batch-controls">
          {review && (
            <>
              <button onClick={() => void dismissQueue()}>取消</button>
              <button className="primary" disabled={!count} onClick={() => void startQueue()}>
                <Play />
                开始{up ? "上传" : "下载"}
              </button>
            </>
          )}
          {phase === "running" && waiting > 0 && (
            <button disabled={halting} onClick={pauseQueue}>
              <Pause />
              {halting ? "当前文件完成后暂停" : "暂停后续"}
            </button>
          )}
          {phase === "held" && (
            <>
              <button onClick={() => void dismissQueue()}>跳过剩余</button>
              <button className="primary" onClick={() => void startQueue()}>
                <Play />
                继续剩余 {waiting} 项
              </button>
            </>
          )}
          {phase === "done" && pending.length > 0 && pending.length < count && (
            <button aria-pressed={filtered} onClick={() => showUnfinished(!filtered)}>
              {filtered ? "显示全部" : "仅看未完成 " + pending.length + " 项"}
            </button>
          )}
          {phase === "done" && actions.remaining > 0 && (
            <button disabled={actions.blocked} onClick={actions.reviewRemaining} title="重新核对源文件和目标，确认后才会传送">
              复核未发送 {actions.remaining} 项
            </button>
          )}
          {phase === "done" && (
            <button title="关闭队列" disabled={!!busy} onClick={() => void dismissQueue()}>
              <X />
            </button>
          )}
        </div>
      </div>
      <div className="fm-route">
        <span title={queue.source}>{queue.source}</span>
        <ArrowRight />
        <strong title={queue.destination}>{queue.destination}</strong>
      </div>
      <ul>
        {(filtered ? pending : items).map((item, i) => {
          const StatusIcon =
            item.state === "running"
              ? LoaderCircle
              : item.state === "completed"
                ? CheckCircle2
                : item.state === "waiting" || item.state === "skipped"
                  ? File
                  : CircleAlert;
          return (
            <li key={i} className={item.state} ref={item.state === "running" ? current : null}>
              {review ? (
                <input
                  type="checkbox"
                  checked={item.state === "waiting"}
                  disabled={item.directory}
                  aria-label={"本次传送 " + item.name}
                  onChange={(e) => actions.includeItem(item, e.target.checked)}
                />
              ) : (
                <StatusIcon className={item.state === "running" ? "fm-spin" : ""} />
              )}
              <span title={item.name}>{item.name}</span>
              <small>{item.directory ? "文件夹" : formatSize(item.bytes)}</small>
              {item.detail && (
                <span className="fm-batch-note" title={item.detail}>
                  {item.detail}
                </span>
              )}
              {!review && <strong title={item.detail}>{item.directory && item.state === "completed" ? "已创建" : labels[item.state]}</strong>}
              {item.state === "conflict" && item.task && phase === "done" && (
                <button
                  title={"另存版本 · " + item.name}
                  disabled={!!busy}
                  onClick={() => void version(item)}
                >
                  另存版本
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function FileTransfers({
  actions,
  dragging,
  tasks,
}: {
  actions: FileOperations;
  dragging?: Side;
  tasks: () => void;
}) {
  const {
    busy,
    progress,
    error,
    result,
    confirm,
    ask,
    interrupt,
    stopping,
    conflict,
    version,
    task,
    clear,
    queue,
  } = actions;
  const active = queue?.items.find((i) => i.state === "running");
  const meter = progress
    ? (phases[progress.phase] ?? busy) +
      " · " +
      formatSize(progress.bytes) +
      " / " +
      formatSize(progress.total) +
      (progress.rate ? " · " + formatSize(progress.rate) + "/s" : "")
    : "";
  const fallback =
    queue?.phase === "review"
      ? "核对传输方向和目标目录，可取消勾选不需要的文件"
      : queue?.phase === "done"
        ? completionHint(queue.items)
        : (macShortcuts() ? "⌘" : "Ctrl") + " 点选多个文件 · Shift 连选 · 拖动文件可传送";
  const status =
    error ||
    (busy && stopping) ||
    (meter ? (active ? active.name + " · " : "") + meter : busy || result || fallback);
  return (
    <>
      <BatchPanel actions={actions} />
      <div className={"fm-status" + (error ? " problem" : "")} role={error ? "alert" : "status"}>
        {busy ? (
          <LoaderCircle className="fm-spin" />
        ) : dragging ? (
          dragging === "local" ? (
            <ArrowUpFromLine />
          ) : (
            <ArrowDownToLine />
          )
        ) : (
          <ArrowLeftRight />
        )}
        <span title={task ? status + " · 任务 ID " + task : status}>{status}</span>
        {progress && <progress aria-label="文件传送进度" max={progress.total || 1} value={progress.bytes} />}
        {busy &&
          task &&
          progress &&
          progress.phase !== "publishing" &&
          !stopping &&
          (confirm ? (
            <>
              <button onClick={() => ask(false)}>返回</button>
              <button onClick={() => void interrupt("cancel")}>确认取消并清理</button>
            </>
          ) : (
            <>
              <button onClick={() => void interrupt("pause")}>暂停</button>
              <button onClick={() => ask(true)}>取消传输</button>
            </>
          ))}
        {conflict && task && (
          <button className="fm-version" title="自动追加编号，保留原文件" onClick={() => void version()}>
            另存版本
          </button>
        )}
        {error || result ? (
          <button title="关闭提示" onClick={clear}>
            <X />
          </button>
        ) : (
          !busy && <small>单文件 ≤ 1 GiB · 不覆盖同名文件</small>
        )}
        <button className="fm-tasks" onClick={tasks}>
          任务记录
        </button>
      </div>
    </>
  );
}
