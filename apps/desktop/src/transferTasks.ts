import { invoke } from "@tauri-apps/api/core";
import { message } from "./owner";

export type TransferRow = {
  id: string; host_id:string; host: string; upload: boolean; remote: string; name: string; local_folder?: string | null; created: number;
  status: "running" | "pausing" | "cancelling" | "publishing" | "paused" | "conflict" | "unknown" | "cancelled" | "completed";
  bytes: number; total: number; phase: string; error?: string | null;
};
export type TaskAction = "pause" | "resume" | "cancel" | "discard" | "version" | "forget";
let active = 0;

// A transfer can outlive the originating pane, but not the desktop process.
export const hasTransfers = () => active > 0;
export async function trackTransfer<T>(run: () => Promise<T>) {
  active++;
  try { return await run(); }
  finally { active--; }
}
export const transferError = (e: unknown) => message(typeof e === "string" ? e : "transfer_storage");
export const listTasks = () => invoke<TransferRow[]>("mac_file_tasks", { request: { op: "list" } });
export function fileTask(op: TaskAction, id: string) {
  const run = () => invoke<TransferRow[]>("mac_file_tasks", { request: { op, id } });
  return ["version", "resume", "discard"].includes(op) ? trackTransfer(run) : run();
}
