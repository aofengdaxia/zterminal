import {
  directories,
  historyLimit,
  hosts,
  safeCommand,
  type CommandLog,
  type CommandRecord,
} from "./model.ts";

type HistoryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const prefix = "zterminal.preview.history.v1.";
const knownPaths = new Set(["~", ...directories.map((d) => "~/" + d)]);
const builtInIds = new Set(hosts.map((host) => host.id));

// User-created demo hosts receive temporary IDs that can be reused after a reload.
export const canPersist = (hostId: string) => builtInIds.has(hostId);

export function getHistoryStorage(): HistoryStorage | undefined {
  try {
    return window.localStorage;
  } catch {
    // Files opened with a restricted origin may not have access to localStorage.
    return undefined;
  }
}

// A tab ID belongs to one run of the application. Never restore it across launches.
// Project the permitted fields in both directions. Local storage is untrusted input.
function portableRecord(value: unknown): CommandRecord | undefined {
  if (!value || typeof value !== "object") return;
  const { command, time, cwd, source, failed } = value as Partial<CommandRecord>;
  if (
    typeof command !== "string" ||
    typeof time !== "number" ||
    !Number.isSafeInteger(time) ||
    time <= 0 ||
    time > 8.64e15 ||
    typeof cwd !== "string" ||
    !knownPaths.has(cwd) ||
    (source !== "manual" && source !== "assistant" && source !== "book") ||
    typeof failed !== "boolean"
  )
    return;
  return { command: safeCommand(command), time, cwd, source, failed };
}
function portableRecords(items: unknown) {
  if (!Array.isArray(items)) return [];
  return items
    .slice(0, historyLimit)
    .map(portableRecord)
    .filter((r) => r !== undefined);
}

export function loadLog(storage: HistoryStorage | undefined): CommandLog {
  const log: CommandLog = {};
  if (!storage) return log;
  for (const id of builtInIds) {
    try {
      const raw = storage.getItem(prefix + id);
      if (raw) log[id] = portableRecords(JSON.parse(raw));
    } catch {
      // A damaged record for one host must not block another host or the terminal.
    }
  }
  return log;
}

export function saveLog(storage: HistoryStorage | undefined, hostId: string, records: CommandRecord[]) {
  if (!storage || !canPersist(hostId)) return false;
  try {
    if (records.length) storage.setItem(prefix + hostId, JSON.stringify(portableRecords(records)));
    else storage.removeItem(prefix + hostId);
    return true;
  } catch {
    return false;
  }
}
