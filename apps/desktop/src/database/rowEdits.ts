import type { Edit, Row } from "./client";

export const batchLimit = 200;
export function rowsWithDrafts(data: Row[], edits: Edit[]): Edit[] {
  const changed = new Map(edits.map((edit) => [edit.before, edit]));
  return [
    ...data.map((before) => changed.get(before) ?? { before, values: [] }),
    ...edits.filter((edit) => !edit.before),
  ];
}

export function cellValue(edit: Edit, index: number) {
  const cell = edit.values?.find((c) => c.index === index);
  return cell ? cell.value : edit.before?.[index];
}

// Preserve the original row for the native FOR UPDATE comparison. A change back
// to its original value cancels only that cell, even during a batch edit.
export function setCell(edit: Edit, index: number, value: string | null): Edit {
  if (!edit.values) return edit;
  const values = edit.values.filter((cell) => cell.index !== index);
  if (value !== edit.before?.[index]) values.push({ index, value });
  return { before: edit.before, values };
}
export function markedRows(
  rows: Edit[],
  selected: Set<number>,
  action: "remove" | "undo" | ((row: Edit) => Edit),
) {
  const result: Edit[] = [];
  rows.forEach((row, i) => {
    if (selected.has(i)) {
      if (action === "undo") return;
      if (action === "remove") {
        if (row.before) result.push({ before: row.before, values: null });
        return;
      }
      row = action(row);
    }
    if (!row.values || row.values.length) result.push(row);
  });
  return result;
}
export function selection(
  current: Set<number>,
  n: number,
  anchor: number | undefined,
  extend: boolean,
  toggle: boolean,
) {
  const next = new Set(toggle ? current : []);
  if (extend && anchor !== undefined) {
    for (let i = Math.min(anchor, n); i <= Math.max(anchor, n); i++) next.add(i);
  } else if (toggle && current.has(n)) next.delete(n);
  else next.add(n);
  return next;
}
