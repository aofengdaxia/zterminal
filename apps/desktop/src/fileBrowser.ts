import type { DirectoryEntry } from "./owner";

export type Direction = "back" | "forward";
export type Trail = Record<Direction, string[]>;
const append = (items: string[], value: string) => [...items.slice(-29), value];

// Only commit successful navigation. A newly picked external folder can reuse
// the @/ alias, so an old alias must never silently address the new root.
export function navigated(
  trail: Trail,
  from: string | undefined,
  to: string,
  move?: Direction | "choose",
): Trail {
  if (move === "choose" && to.startsWith("@/")) {
    const back = trail.back.filter((p) => !p.startsWith("@/"));
    return { back: from && !from.startsWith("@/") ? append(back, from) : back, forward: [] };
  }
  if (!from || from === to) return trail;
  if (move === "back") return { back: trail.back.slice(0, -1), forward: append(trail.forward, from) };
  return { back: append(trail.back, from), forward: move === "forward" ? trail.forward.slice(0, -1) : [] };
}

export const headings = { name: "名称", bytes: "大小", modified: "修改时间" };
export type Sort = { key: keyof typeof headings; desc: boolean };
export function nextSort(current: Sort, key: Sort["key"]): Sort {
  return { key, desc: current.key === key ? !current.desc : key !== "name" };
}

const names = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
// The server's directory cursor is based on its native order. Only sort the
// page already returned, and never derive pagination from the sorted array.
export function sorted<T extends DirectoryEntry>(page: T[], sort: Sort) {
  const compare = (a: T, b: T) => names.compare(a.name, b.name) || a.name.localeCompare(b.name);
  return [...page].sort((a, b) => {
    const kind = Number(b.kind === "directory") - Number(a.kind === "directory");
    if (kind) return kind;
    const sign = sort.desc ? -1 : 1;
    if (sort.key === "name") return sign * compare(a, b);
    const left = a[sort.key],
      right = b[sort.key];
    if (left === null || right === null)
      return Number(left === null) - Number(right === null) || compare(a, b);
    return sign * (left - right) || compare(a, b);
  });
}

export const maxFileBytes = 1024 ** 3;
export function oversized(row: DirectoryEntry) {
  return row.kind === "file" && (row.bytes ?? 0) > maxFileBytes;
}
export function eligible(row: DirectoryEntry) {
  return row.kind === "file" && row.bytes !== null && row.bytes >= 0 && row.bytes <= maxFileBytes;
}
export function selectedFiles<T>(
  rows: T[],
  before: T[],
  target: T,
  anchor: T | undefined,
  range: boolean,
  add: boolean,
) {
  const end = rows.indexOf(target);
  if (end < 0) return [];
  const start = anchor ? rows.indexOf(anchor) : -1;
  if (range && start >= 0) {
    const between = rows.slice(Math.min(start, end), Math.max(start, end) + 1);
    return add ? rows.filter((row) => before.includes(row) || between.includes(row)) : between;
  }
  if (!add) return [target];
  return rows.filter((row) => (row === target ? !before.includes(row) : before.includes(row)));
}

export function formatSize(n: number) {
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(1) + " KiB";
  if (n < 1073741824) return (n / 1048576).toFixed(1) + " MiB";
  return (n / 1073741824).toFixed(1) + " GiB";
}
