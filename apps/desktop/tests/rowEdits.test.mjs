import { test } from "node:test";
import assert from "node:assert/strict";
import { cellValue, markedRows, rowsWithDrafts, selection, setCell } from "../src/database/rowEdits.ts";

test("range selection follows its anchor, toggles individual rows and leaves the input unchanged", () => {
  const old = new Set([4]);
  assert.deepEqual(selection(old, 1, 3, true, false), new Set([1, 2, 3]));
  assert.deepEqual(selection(old, 3, 1, true, true), new Set([1, 2, 3, 4]));
  assert.deepEqual(selection(old, 4, 4, false, true), new Set());
  assert.deepEqual(selection(old, 0, undefined, true, false), new Set([0]));
  assert.deepEqual(old, new Set([4]));
});

test("batch updates preserve the original row, distinguish NULL and empty strings and undo one cell at a time", () => {
  const original = [
    ["1", "pending", null],
    ["2", "done", ""],
  ];
  const rows = rowsWithDrafts(original, []);
  const edits = markedRows(rows, new Set([0, 1]), (row) => setCell(row, 1, "done"));
  assert.equal(edits.length, 1);
  assert.equal(edits[0].before, original[0]);
  const pending = rowsWithDrafts(original, edits);
  const staged = markedRows(pending, new Set([0, 1]), (row) => setCell(row, 2, ""));
  assert.equal(staged.length, 1);
  assert.equal(cellValue(staged[0], 2), "");
  assert.equal(original[0][2], null);
  assert.deepEqual(setCell(staged[0], 2, null), edits[0]);
  assert.equal(markedRows(staged, new Set([0]), (row) => setCell(row, 1, "pending"))[0].values.length, 1);
  assert.equal(markedRows(edits, new Set([0]), (row) => setCell(row, 1, "pending")).length, 0);
});

test("deletion cancels pending inserts, undo preserves unselected drafts, and equal rows remain distinct", () => {
  const original = [["same"], ["same"]];
  const added = setCell({ before: null, values: [] }, 0, "new");
  const changed = setCell({ before: original[1], values: [] }, 0, "edited");
  const rows = rowsWithDrafts(original, [added, changed]);
  assert.equal(rows[0].before, original[0]);
  assert.equal(rows[1], changed);
  assert.equal(rows[2], added);
  const removed = markedRows(rows, new Set([0, 2]), "remove");
  assert.deepEqual(removed, [{ before: original[0], values: null }, changed]);
  assert.deepEqual(markedRows(rowsWithDrafts(original, removed), new Set([0]), "undo"), [changed]);
  assert.deepEqual(markedRows(rows, new Set([1]), "remove"), [{ before: original[1], values: null }, added]);
});
