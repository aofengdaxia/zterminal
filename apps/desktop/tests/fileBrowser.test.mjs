import assert from "node:assert/strict";
import test from "node:test";
import { eligible, navigated, nextSort, selectedFiles, sorted } from "../src/fileBrowser.ts";
import {
  outcome,
  measureRate,
  transferFailure,
  processQueue,
  queueSummary,
  unsentItems,
  totalSize,
} from "../src/fileQueue.ts";

const start = { back: [], forward: [] };

test("history commits distinct paths, trims old entries and invalidates external root aliases", () => {
  const a = navigated(start, undefined, "~/");
  const b = navigated(a, "~/", "@/", "choose");
  const c = navigated(b, "@/", "@/docs");
  const d = navigated(c, "@/docs", "~/next");
  const prev = navigated(d, "~/next", "@/docs", "back");
  assert.deepEqual(prev, { back: ["~/", "@/"], forward: ["~/next"] });
  assert.deepEqual(navigated(prev, "@/docs", "~/next", "forward"), d);
  assert.equal(navigated(prev, "@/docs", "@/docs"), prev);
  assert.deepEqual(navigated(prev, "@/docs", "@/", "choose"), { back: ["~/"], forward: [] });
  assert.deepEqual(navigated(b, "@/", "@/", "choose"), b);
  assert.deepEqual(navigated(prev, "@/docs", "~/another").forward, []);
  let trail = start;
  for (let i = 0; i < 50; i++) trail = navigated(trail, "/" + i, "/" + (i + 1));
  assert.equal(trail.back.length, 30);
  assert.equal(trail.back[0], "/20");
});

test("page sorting is stable, keeps directories first and never changes the source page", () => {
  const row = (name, bytes, modified, kind = "file") => ({ name, bytes, modified, kind });
  const page = [
    row("10.zip", null, null),
    row("log", 2, 300),
    row("d", 5, 100, "directory"),
    row("3.zip", 7, 200),
  ];
  const names = (options) => sorted(page, options).map((r) => r.name);
  const byName = { key: "name", desc: false };
  const size = nextSort(byName, "bytes");
  assert.deepEqual(names(byName), ["d", "3.zip", "10.zip", "log"]);
  assert.deepEqual(names(size), ["d", "3.zip", "log", "10.zip"]);
  assert.deepEqual(names(nextSort(size, "bytes")), ["d", "log", "3.zip", "10.zip"]);
  assert.deepEqual(names(nextSort(size, "modified")), ["d", "log", "3.zip", "10.zip"]);
  assert.equal(page[0].name, "10.zip");
  assert.equal(totalSize(page), 14);
  assert.equal(page.filter(eligible).length, 2);
  assert.equal(eligible(row("empty", 0, null)), true);
  assert.equal(eligible(row("max", 2 ** 30, 1)), true);
  assert.equal(eligible(row("large", 2 ** 30 + 1, 1)), false);
  assert.equal(eligible(row("shortcut", 0, 1, "link")), false);
});

test("range and toggle selection use visible, eligible objects in display order", () => {
  const visible = ["a", "b", "c", "d", "e"];
  assert.deepEqual(selectedFiles(visible, ["e"], "b", "e", true, false), ["b", "c", "d", "e"]);
  assert.deepEqual(selectedFiles(visible, ["a", "c", "hidden"], "d", "c", true, true), ["a", "c", "d"]);
  assert.deepEqual(selectedFiles(visible, ["a", "c"], "a", "c", false, true), ["c"]);
  assert.deepEqual(selectedFiles(visible, ["b"], "c", "other", true, false), ["c"]);
  assert.deepEqual(selectedFiles(visible, ["a"], "hidden", "a", true, true), []);
});

const plan = () => ({
  side: "local",
  phase: "review",
  source: "~/",
  destination: "/srv",
  items: [1, 2, 3, 4, 5].map((id) => ({
    name: String(id),
    state: "waiting",
    request: { op: "upload", token: String(id), directory: "/srv" },
    bytes: id,
  })),
});
test("one file at a time, conflicts are isolated and uncertain writes are never repeated", async () => {
  const sent = [],
    snapshots = [];
  const input = plan();
  let active = 0;
  const first = await processQueue(
    input,
    async (item) => {
      assert.equal(++active, 1);
      await Promise.resolve();
      sent.push(item.name);
      active--;
      return {
        task: item.name,
        state: outcome([undefined, "destination_exists", "publication_unknown"][sent.length - 1]),
      };
    },
    (snapshot) => snapshots.push(snapshot),
    () => false,
  );
  assert.deepEqual(sent, ["1", "2", "3"]);
  assert.equal(first.phase, "held");
  assert.deepEqual(
    first.items.map((i) => i.state),
    ["completed", "conflict", "unknown", "waiting", "waiting"],
  );
  assert.equal(snapshots[0].items[0].state, "running");
  assert(input.items.every((i) => i.state === "waiting"));
  const done = await processQueue(
    first,
    async (item) => {
      sent.push(item.name);
      return { state: "completed" };
    },
    () => {},
    () => false,
  );
  assert.deepEqual(sent, ["1", "2", "3", "4", "5"]);
  assert.equal(done.phase, "done");
  assert.match(queueSummary(done.items), /完成 3 \/ 5 · 重名 1 · 需核对 1/);
});

test("holding a queue prevents new submissions, including when its tab was closed", async () => {
  let held = false;
  const row = await processQueue(
    plan(),
    async () => {
      held = true;
      return { state: "completed" };
    },
    () => {},
    () => held,
  );
  assert.equal(row.phase, "held");
  assert.equal(row.items.filter((i) => i.state === "waiting").length, 4);
  const closed = await processQueue(
    row,
    async () => assert.fail("submitted after unmount"),
    () => {},
    () => true,
  );
  assert.deepEqual(closed, row);
  for (const error of ["transfer_paused", "task_cancelled", "cleanup_unknown", "network_unreachable"]) {
    const paused = await processQueue(
      plan(),
      async () => ({ state: outcome(error) }),
      () => {},
      () => false,
    );
    assert.equal(paused.phase, "held");
    assert.equal(paused.items.filter((i) => i.state === "waiting").length, 4);
  }
});

test("reported task IDs work before the first progress event and lost replies require a check", () => {
  assert.deepEqual(transferFailure({ code: "destination_exists", task: "new" }), {
    reason: "destination_exists",
    task: "new",
  });
  assert.deepEqual(transferFailure("cancelled", "registered"), { reason: "cancelled", task: "registered" });
  assert.equal(outcome(transferFailure(new Error("unavailable")).reason), "unknown");
});
test("rates ignore skipped prefixes, reset for each verification phase, and handle tiny transfers", () => {
  const sample = measureRate();
  const event = (bytes, phase = "writing") => ({ bytes, phase, total: 1000000 });
  assert.equal(sample(event(14000), 100).rate, undefined);
  assert.equal(sample(event(18000), 250).rate, undefined);
  assert.equal(sample(event(18000), 1100).rate, 4000);
  assert.equal(sample(event(1, "verifying"), 1200).rate, undefined);
  assert.equal(sample(event(15000, "verifying"), 2000).rate, undefined);
  assert.equal(sample(event(17000, "reading"), 2100).rate, undefined);
  assert.equal(sample(event(20000, "reading"), 3100).rate, 3000);
});

test("only review files known not to have started, never replay a task or a single-use selection", () => {
  const row = (state, extra={}) => ({state,request:{op:"upload",token:"reviewed"},...extra});
  const skipped = row("skipped"), busy = row("failed",{rejectedBeforeStart:true});
  const plan = {phase:"done", items:[
    skipped, busy, row("failed"), row("unknown"), row("completed"), row("paused"), row("cancelled"),
    row("skipped",{request:{op:"tree"}}), row("conflict"), row("failed",{rejectedBeforeStart:true,task:"saved"}),
  ]};
  assert.deepEqual(unsentItems(plan),[skipped,busy]);
  assert.deepEqual(unsentItems({...plan, batch:"consumed"}),[]);
  assert.deepEqual(unsentItems({...plan, phase:"held"}),[]);
});
