import type { Side } from "./useFileDirectory";
export type SendRequest =
  | { op: "tree"; batch: string; token: string }
  | { op: "upload"; directory: string; token?: string; drop_token?: string }
  | { op: "download"; source: string; bytes: number; folder?: string };
export type QueueItem = {
  name: string;
  bytes: number;
  directory?: boolean;
  request: SendRequest;
  state:
    | "waiting"
    | "running"
    | "completed"
    | "conflict"
    | "paused"
    | "cancelled"
    | "unknown"
    | "failed"
    | "skipped";
  task?: string;
  rejectedBeforeStart?: boolean;
  detail?: string;
};
export type FileQueue = {
  phase: "review" | "running" | "held" | "done";
  side: Side;
  source: string;
  destination: string;
  batch?: string;
  items: QueueItem[];
};
export const totalSize = (files: { bytes: number | null }[]) =>
  files.reduce((size, f) => size + (f.bytes ?? 0), 0);
export function outcome(error?: string): QueueItem["state"] {
  switch (error) {
    case undefined:
      return "completed";
    case "destination_exists":
      return "conflict";
    case "cancelled":
    case "task_cancelled":
      return "cancelled";
    case "transfer_paused":
      return "paused";
    case "transfer_unconfirmed":
    case "transfer_storage":
    case "cleanup_unknown":
    case "publication_unknown":
    case "change_unknown":
      return "unknown";
    default:
      return "failed";
  }
}
export function queueSummary(items: QueueItem[]) {
  const count = (state: QueueItem["state"]) => items.filter((item) => item.state === state).length;
  const list = ["完成 " + count("completed") + " / " + items.length];
  if (count("conflict")) list.push("重名 " + count("conflict"));
  if (count("skipped")) list.push("未发送 " + count("skipped"));
  if (count("waiting")) list.push("等待 " + count("waiting"));
  if (count("unknown")) list.push("需核对 " + count("unknown"));
  if (count("failed")) list.push("失败 " + count("failed"));
  if (count("cancelled")) list.push("取消 " + count("cancelled"));
  if (count("paused")) list.push("暂停 " + count("paused"));
  return list.join(" · ");
}

export type Receipt = Pick<QueueItem, "state" | "task" | "detail" | "rejectedBeforeStart">;

// A folder manifest and a system picker selection are single-use. Jobs with
// a receipt must be handled by ID from the task log, including paused jobs.
export function unsentItems(plan: FileQueue) {
  if (plan.phase !== "done" || plan.batch) return [];
  return plan.items.filter(i => !i.directory && !i.task && i.request.op !== "tree" &&
    (i.state === "skipped" || (i.state === "failed" && i.rejectedBeforeStart)));
}
// Submit only unsent entries, one at a time. A failed or uncertain operation
// stays in the task log and is never replayed by 'continue remaining'.
export async function processQueue(
  plan: FileQueue,
  send: (item: QueueItem) => Promise<Receipt>,
  publish: (plan: FileQueue) => void,
  hold: () => boolean,
): Promise<FileQueue> {
  const items = [...plan.items];
  for (let i = 0; i < items.length; i++) {
    if (items[i].state !== "waiting") continue;
    if (hold()) break;
    items[i] = { ...items[i], state: "running" };
    publish({ ...plan, phase: "running", items: [...items] });
    const receipt = await send(items[i]);
    items[i] = { ...items[i], ...receipt };
    if (items[i].directory && receipt.state !== "completed") {
      // No descendant may be sent into a folder that was not created
      // by this queue. A sibling can still proceed after explicit review.
      const prefix = items[i].name + "/";
      for (let j = i + 1; j < items.length; j++) {
        if (items[j].state === "waiting" && items[j].name.startsWith(prefix))
          items[j] = { ...items[j], state: "skipped", detail: "上级文件夹未确认创建" };
      }
      break;
    }
    if (receipt.state !== "completed" && receipt.state !== "conflict") break;
  }
  return { ...plan, items, phase: items.some((i) => i.state === "waiting") ? "held" : "done" };
}

// A resumed file can start partway through. Use transferred deltas within
// a phase, never total bytes / elapsed time since the dialog was opened.
export type TransferProgress = {
  task?: string | null;
  phase: string;
  bytes: number;
  total: number;
  rate?: number;
};
export function measureRate() {
  let phase = "",
    start = 0,
    offset = 0,
    rate: number | undefined;
  return (event: TransferProgress, now: number): TransferProgress => {
    if (event.phase !== phase || event.bytes < offset) {
      phase = event.phase;
      start = now;
      offset = event.bytes;
      rate = undefined;
    } else if ((phase === "writing" || phase === "reading") && now - start >= 650) {
      rate = Math.round(((event.bytes - offset) * 1000) / (now - start));
      offset = event.bytes;
      start = now;
    }
    return rate ? { ...event, rate } : event;
  };
}

export function transferFailure(error: unknown, submitted?: string): { reason: string; task?: string } {
  if (
    error &&
    typeof error === "object" &&
    "task" in error &&
    "code" in error &&
    typeof error.task === "string" &&
    typeof error.code === "string"
  )
    return { reason: error.code, task: error.task };
  return { reason: typeof error === "string" ? error : "transfer_unconfirmed", task: submitted };
}
