import type { DraftFile } from "../editor/client";
import type { SavedHost } from "../owner";

// A leaf is the ID of a tab. Moving a view never restarts its session.
export type ResourceKind = "terminal" | "files" | "database";
export type ToolKind = "books" | "tasks" | "settings" | "help";
type View = { kind: ResourceKind | ToolKind } | { kind: "shell"; target: SavedHost | null; historyShell?: boolean }
  | { kind: "sftp"; target: SavedHost; side?: { editor: string; ratio: number } }
  | { kind: "editor"; target: SavedHost | null; file: DraftFile; location: string; line?: number; question?: string; jump?: number; dirty?: boolean };
export type TabKind = View["kind"];
export type Tab = { id: string; host: string; number: number; databaseLabel?: string } & View;
export type Axis = "x" | "y";
export type Edge = "left" | "right" | "top" | "bottom";
export type Zone = Edge | "center";
export type Tree = string | { axis: Axis; ratio: number; first: Tree; second: Tree };
export type Workspace = { tabs: Tab[]; active: string; tree: Tree; next: number; lastHidden?: string };
export type Box = { left: number; top: number; width: number; height: number };
export type Divider = { axis: Axis; ratio: number; bounds: Box; path: string };

export function workspace(local = false): Workspace {
  if (local) {
    const tab: Tab = { id: "tab-1", host: "pty:local", kind: "shell", target: null, number: 1 };
    return { tabs: [tab], active: tab.id, tree: tab.id, next: 2 };
  }
  const tabs = ["web", "api", "local"].map((host): Tab => ({
    id: host,
    host,
    kind: "terminal",
    number: 1,
  }));
  return { tabs, active: "web", tree: "web", next: 1 };
}

export function measure(tree: Tree) {
  const panes = new Map<string, Box>();
  const dividers: Divider[] = [];
  function walk(node: Tree, bounds: Box, path: string) {
    if (typeof node === "string") {
      panes.set(node, bounds);
      return;
    }
    const { axis, ratio } = node;
    const first = { ...bounds },
      second = { ...bounds };
    const size = axis === "x" ? "width" : "height",
      start = axis === "x" ? "left" : "top";
    first[size] *= ratio;
    second[size] -= first[size];
    second[start] += first[size];
    dividers.push({ axis, ratio, bounds, path });
    walk(node.first, first, path + "0");
    walk(node.second, second, path + "1");
  }
  walk(tree, { left: 0, top: 0, width: 1, height: 1 }, "");
  return { panes, dividers };
}
export function resizeSplit(tree: Tree, path: string, ratio: number): Tree {
  if (typeof tree === "string") return tree;
  if (!path) return { ...tree, ratio: Math.min(0.8, Math.max(0.2, ratio)) };
  const child = path[0] === "0" ? "first" : "second";
  return { ...tree, [child]: resizeSplit(tree[child], path.slice(1), ratio) };
}
function contains(tree: Tree, id: string): boolean {
  return typeof tree === "string" ? tree === id : contains(tree.first, id) || contains(tree.second, id);
}
function mapLeaves(tree: Tree, transform: (id: string) => Tree): Tree {
  if (typeof tree === "string") return transform(tree);
  return { ...tree, first: mapLeaves(tree.first, transform), second: mapLeaves(tree.second, transform) };
}
function replace(tree: Tree, id: string, node: Tree) {
  return mapLeaves(tree, (leaf) => (leaf === id ? node : leaf));
}
function detach(tree: Tree, id: string): Tree | undefined {
  if (typeof tree === "string") return tree === id ? undefined : tree;
  const first = detach(tree.first, id),
    second = detach(tree.second, id);
  if (!first) return second;
  if (!second) return first;
  return { ...tree, first, second };
}
export function activate(ws: Workspace, id: string): Workspace {
  if (id === ws.active || !ws.tabs.some((t) => t.id === id)) return ws;
  if (contains(ws.tree, id)) return { ...ws, active: id };
  if (fileEditor(ws, ws.active)?.editor.id === id) return toggleFileEditor(ws, ws.active);
  return { ...ws, active: id, lastHidden: ws.active, tree: replace(ws.tree, ws.active, id) };
}
export function connect(ws: Workspace, host: string, kind: ResourceKind | ToolKind = "terminal"): Workspace {
  return attach(ws, host, { kind });
}
export function connectFiles(ws: Workspace, target: SavedHost): Workspace {
  return attach(ws, "ssh:" + target.id, { kind: "sftp", target });
}
export function connectShell(ws: Workspace, target: SavedHost | null, historyShell = false): Workspace {
  return attach(ws, target ? "ssh:" + target.id : "pty:local", { kind: "shell", target, ...(historyShell && { historyShell }) });
}
// A file browser owns one optional editor slot, using the same tabs, resize
// handles and close protection as every other split. An unrelated split
// created by dragging must never be replaced by a subsequent file open.
function splitRatio(tree: Tree, browser: string, editor: string): number | undefined {
  if (typeof tree === "string") return;
  if (tree.axis === "x" && tree.first === browser && tree.second === editor) return tree.ratio;
  return splitRatio(tree.first, browser, editor) ?? splitRatio(tree.second, browser, editor);
}

export function fileEditor(ws: Workspace, browser: string) {
  const tab = ws.tabs.find(t => t.id === browser);
  if (tab?.kind !== "sftp" || !tab.side || !contains(ws.tree, browser)) return;
  const editor = ws.tabs.find(t => t.id === tab.side?.editor);
  if (editor?.kind !== "editor") return;
  const ratio = splitRatio(ws.tree, browser, editor.id);
  if (ratio === undefined && contains(ws.tree, editor.id)) return;
  return { editor, expanded: ratio !== undefined, ratio: ratio ?? tab.side.ratio };
}

function pairEditor(ws: Workspace, browser: string, editor: string, ratio: number): Workspace {
  const tabs = ws.tabs.map(t => {
    if (t.kind !== "sftp") return t;
    if (t.id === browser) return { ...t, side: { editor, ratio } };
    return t.side?.editor === editor ? { ...t, side: undefined } : t;
  });
  return { ...ws, tabs };
}

export function toggleFileEditor(ws: Workspace, browser: string): Workspace {
  const side = fileEditor(ws, browser);
  if (!side) return ws;
  const { editor: { id }, ratio } = side;
  if (side.expanded) {
    return pairEditor({ ...unsplit(ws, id), active: browser }, browser, id, ratio);
  }
  const tree = replace(ws.tree, browser, { axis: "x", ratio, first: browser, second: id });
  return { ...ws, tree, active: id };
}

export function openDocument(ws: Workspace, view: Extract<View, {kind: "editor"}>, beside = false, source = ws.active, background = false): Workspace {
  const found = ws.tabs.find(t => t.kind === "editor" && t.file.id === view.file.id);
  const [base, editor] = found ? [ws, found.id] : appendTab(ws, view.file.id, view);
  // A slow SFTP response must not move the cursor away from newer work,
  // replace a split, or scroll an editor already open in a different pane.
  if (background) return base;
  // Never replace an existing editor's draft with freshly fetched text.
  const next = found && (view.line || view.question) ? { ...base, tabs: base.tabs.map(t =>
    t.id === editor && t.kind === "editor"
      ? { ...t, line: view.line, question: view.question, jump: (t.jump ?? 0) + 1 } : t) } : base;
  if (!beside || editor === source || !contains(ws.tree, source)) return activate(next, editor);
  if (!ws.tabs.some(t => t.kind === "sftp" && t.id === source)) {
    return dock(next, editor, source, "right");
  }
  if (contains(ws.tree, editor)) return activate(next, editor);
  const side = fileEditor(ws, source);
  const ratio = side?.ratio ?? 0.44;
  const tree = side?.expanded
    ? replace(ws.tree, side.editor.id, editor)
    : replace(ws.tree, source, { axis: "x", ratio, first: source, second: editor });
  const lastHidden = side?.expanded ? side.editor.id : ws.lastHidden;
  return pairEditor({ ...next, tree, active: editor, lastHidden }, source, editor, ratio);
}

function appendTab(ws: Workspace, host: string, view: View): [Workspace, string] {
  const { kind } = view;
  const number =
    1 + ws.tabs.reduce((n, t) => (t.host === host && t.kind === kind ? Math.max(n, t.number) : n), 0);
  const tab = { id: "tab-" + ws.next, host, ...view, number };
  return [{ ...ws, tabs: [...ws.tabs, tab], next: ws.next + 1 }, tab.id];
}
function attach(ws: Workspace, host: string, view: View): Workspace {
  return activate(...appendTab(ws, host, view));
}
export function closeTab(ws: Workspace, id: string): Workspace {
  if (ws.tabs.length === 1) return ws;
  const tabs = ws.tabs.filter((t) => t.id !== id).map(t =>
    t.kind === "sftp" && t.side?.editor === id ? { ...t, side: undefined } : t);
  const oldIndex = ws.tabs.findIndex((tab) => tab.id === id);
  const tree = detach(ws.tree, id) ?? tabs[Math.max(0, oldIndex - 1)].id;
  const active = ws.active === id ? measure(tree).panes.keys().next().value! : ws.active;
  return { ...ws, tabs, active, tree };
}
export function zoneAt(x: number, y: number): Zone {
  const edges: [Edge, number][] = [
    ["left", x],
    ["right", 1 - x],
    ["top", y],
    ["bottom", 1 - y],
  ];
  const edge = edges.reduce((a, b) => (b[1] < a[1] ? b : a));
  return edge[1] < 0.3 ? edge[0] : "center";
}
export function previousTab(ws: Workspace) {
  const hidden = ws.tabs.filter((tab) => !contains(ws.tree, tab.id));
  return hidden.find((tab) => tab.id === ws.lastHidden) ?? hidden[0];
}
export function dock(ws: Workspace, source: string, target: string, zone: Zone): Workspace {
  if (!contains(ws.tree, target) || !ws.tabs.some((t) => t.id === source)) return ws;
  if (zone === "center") {
    if (source === target) return activate(ws, source);
    // Dropping in the middle swaps two visible panes, or opens a hidden tab here.
    const tree = mapLeaves(ws.tree, (id) => (id === target ? source : id === source ? target : id));
    return { ...ws, tree, active: source };
  }
  let tree = ws.tree;
  if (source === target) {
    const other = previousTab(ws);
    if (!other) return ws;
    tree = replace(tree, source, other.id);
    target = other.id;
  } else tree = detach(tree, source)!;
  const before = zone === "left" || zone === "top";
  const pair: Tree = {
    axis: zone === "left" || zone === "right" ? "x" : "y",
    ratio: 0.5,
    first: before ? source : target,
    second: before ? target : source,
  };
  return { ...ws, tree: replace(tree, target, pair), active: source };
}

export function unsplit(ws: Workspace, source: string): Workspace {
  const tree = detach(ws.tree, source);
  if (!tree) return ws;
  return {
    ...ws,
    tree,
    lastHidden: source,
    active: source === ws.active ? measure(tree).panes.keys().next().value! : ws.active,
  };
}
