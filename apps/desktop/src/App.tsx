import { FileEditorPanel, OpenDocument, loadFile, problem, request, samples, supported, type Open, type DraftFile } from "./editor/client";
import { sameTarget, wireTarget, type EditorTab, type Bindings, type Candidate } from "./editor/workflow";
import { LiveDatabase } from "./database/LiveDatabase";
import { PaneCloseScope, useCloseGuard } from "./CloseGuard";
import { findShortcut, newTabShortcut } from "./newTabShortcut";
import { liveDatabases } from "./database/client";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TaskWorkspace, type TaskSource } from "./OwnerTasks";
import { localTerminalSupported, macShortcuts, ownerSupported, personalHost, type SavedHost } from "./owner";
import { RemoteFiles } from "./RemoteFiles";
import { Play } from "lucide-react";
import { Terminal } from "./preview/Terminal";
import { getHistoryStorage, canPersist, loadLog, saveLog } from "./preview/history";
import { TabStrip, Status, NewTab, tabTitle } from "./preview/Workspace";
import { useDockDrag, SplitHandle, DropPreview, position } from "./preview/Docking";
import { Preferences, Help } from "./preview/Pages";
import { DatabaseView } from "./preview/DatabaseView";
import {
  Books,
  BookPreview,
  Diagnostics,
  EditBook,
  FileBrowser,
  Modal,
  NewHost,
  StepList,
  Tasks,
} from "./preview/Views";
import {
  examples,
  hosts as sampleHosts,
  initial,
  runSteps,
  startDemo,
  type Host,
  type Book,
  type Step,
  type Task,
  type Session,
  type Draft,
} from "./preview/model";
import {
  activate,
  closeTab,
  connect,
  connectShell,
  connectFiles,
  openDocument,
  fileEditor,
  toggleFileEditor,
  dock,
  unsplit,
  previousTab,
  measure,
  resizeSplit,
  workspace,
  type ResourceKind,
  type ToolKind,
  type Edge,
  type Zone,
  type Tab,
} from "./preview/layout";
import { suggest } from "./preview/suggest";
import { modelLabel, type ModelSettings } from "./preview/modelSettings";

import type { ManualRequest } from "./manuals";

const ManualLibrary=lazy(()=>import("./ManualLibrary"));
const OpenByPath = lazy(() => import("./editor/OpenByPath"));
const Finder = lazy(() => import("./editor/Finder"));
const DocumentEditor = lazy(() => import("./editor/DocumentEditor"));
const LiveTerminal = lazy(() => import("./LiveTerminal"));

type DialogState =
  | { type: "documents" }
  | { type: "address"; host: SavedHost | null; initial?: string }
  | { type: "locate"; host: SavedHost | null; goal?: string }
  | { type: "diagnostics" }
  | { type: "new" | "hosts"; kind: ResourceKind }
  | { type: "save"; draft: Draft }
  | { type: "book"; book: Book; host: Host }
  | { type: "review"; cmd: string; tab: Tab }
  | { type: "task"; task: Task };

export function App() {
  const live = localTerminalSupported();
  const [hosts, setHosts] = useState(sampleHosts);
  const [ws, setWorkspace] = useState(() => workspace(live));
  const [storage] = useState(getHistoryStorage);
  const [demo, setDemo] = useState(() => startDemo(loadLog(storage), !live));
  const [writeFailed, setWriteFailed] = useState<Record<string, boolean>>({});
  const [taskSource, setTaskSource] = useState<TaskSource>(live ? "personal" : "managed");
  const [books, setBooks] = useState(examples);
  const [manualRequest,requestManual] = useState<ManualRequest>({});
  const [dialog, setDialog] = useState<DialogState>();
  const [search, find] = useState<string>();
  const [zoom, setZoom] = useState(false);
  const [fontSize, resize] = useState(() => {
    try {
      const n = live ? Number(localStorage.getItem("zt.terminal.font-size")) : 14;
      return [12,13,14,15,16,18].includes(n) ? n : 14;
    } catch { return 14; }
  });
  useEffect(()=>{
    if (live) try { localStorage.setItem("zt.terminal.font-size",String(fontSize)); }
    catch { /* Private WebViews can disable local storage. Keep this session usable. */ }
  },[fontSize,live]);
  const [modelSettings, setModelSettings] = useState<ModelSettings>();
  const [focus, bump] = useState(0);
  const [message, toast] = useState("");
  const { tabs, tree } = ws;
  const get = (id: string) => hosts.find((h) => h.id === id)!;
  const active = tabs.find((t) => t.id === ws.active)!;
  const hasSplit = typeof tree !== "string";
  const { panes, dividers } = measure(zoom ? ws.active : tree);
  const visible = Array.from(panes.keys());
  const canvas = useRef<HTMLDivElement>(null);
  const guard = useCloseGuard(live, tabs, t => tabTitle(t, get(t.host)), remove, toast, refocus);

  function refocus() {
    bump((n) => n + 1);
  }
  function close() {
    setDialog(undefined);
    // WebKit may restore the old control after React's layout effects run.
    if (dialog) requestAnimationFrame(refocus);
    else refocus();
  }
  function add() {
    setDialog({ type: "hosts", kind: "terminal" });
  }
  function update(id: string, patch: Partial<Session>) {
    setDemo((old) => ({
      ...old,
      sessions: { ...old.sessions, [id]: { ...old.sessions[id], ...patch } },
    }));
  }
  function select(id: string) {
    setWorkspace((old) => activate(old, id));
    find(undefined);
    close();
  }
  function openManual(intent:ManualRequest) {
    requestManual(intent);
    openTool("books");
  }
  function openTool(kind: ToolKind) {
    const previous = tabs.find((t) => t.kind === kind);
    if (previous) select(previous.id);
    else {
      setWorkspace(connect(ws, "target" in active ? "local" : active.host, kind));
      find(undefined);
      close();
    }
  }
  function open(h: Host, kind: ResourceKind) {
    const next = connect(ws, h.id, kind);
    if (kind === "terminal")
      update(next.active, initial(h, !tabs.some((t) => t.kind === "terminal" && t.host === h.id)));
    setWorkspace(next);
    find(undefined);
    close();
  }
  function openFiles(host: SavedHost) {
    setWorkspace(connectFiles(ws, host));
    find(undefined);
    close();
  }
  function openShell(host: SavedHost | null, historyShell = false) {
    setWorkspace(connectShell(ws, host, historyShell));
    find(undefined);
    close();
  }
  const opening = useRef(false);
  const currentView = useRef(ws.active);
  useLayoutEffect(()=>{currentView.current=ws.active;},[ws.active]);
  const [bindings] = useState<Bindings>(() => new Map());
  async function openFound(host: SavedHost | null, files: Candidate[], goal: string) {
    if (opening.current) return;
    opening.current = true;
    close();
    const failed: string[] = [];
    try {
      find(undefined);
      setZoom(false);
      const source = currentView.current;
      const opened: {file: DraftFile; location: string}[] = [];
      for (const row of files) {
        toast("正在打开 " + row.name + "…");
        try {
          const file = await request<DraftFile>({op:"found", target:wireTarget(host), ticket:row.ticket});
          opened.push({file, location: row.location});
        } catch (e) {
          if (e !== "cancelled") failed.push(row.name + " · " + problem(e));
        }
      }
      // Publish the batch once. Opening the first document must not look
      // like the user switched tabs while the second ticket was loading.
      const background = currentView.current !== source;
      setWorkspace(old => opened.reduce((next, item) => openDocument(next, {
        kind:"editor", target:host, ...item, line:1, question:goal.trim() || undefined,
      }, false, source, background || old.active !== source), old));
      toast(failed.join("  ") || (background ? "文档已在后台标签中打开" : ""));
      if(!background) refocus();
    } finally { opening.current = false; }
  }
  function showFile(file: DraftFile, target: SavedHost | null, path: string, options?: Parameters<Open>[1]) {
    const background = currentView.current !== active.id;
    setWorkspace((old) =>
      openDocument(
        old,
        {
          kind: "editor",
          target,
          file,
          location: target ? path : file.name,
          line: options?.line,
          question: options?.question,
        },
        options?.beside,
        active.id,
        background || old.active !== active.id,
      ),
    );
    if (background) { toast(file.name + " 已在后台标签中打开"); return; }
    toast("");
    find(undefined);
    setZoom(false);
    refocus();
  }
  const openFile: Open = async (origin, options) => {
    if (origin.op === "address") { setDialog({type:"address", host:origin.host, initial:origin.initial}); return; }
    if (origin.op === "locate") { setDialog({type:"locate", host:origin.host, goal:options?.question}); return; }
    if (!live && origin.op === "pick") { setDialog({type:"documents"}); return; }
    if (opening.current) return;
    opening.current = true;
    close();
    if ((origin.op === "remote" || origin.op === "shell") && origin.host) toast("正在打开远程文档…");
    try {
      const file = await loadFile(origin);
      if (origin.op === "remote" || origin.op === "shell") showFile(file, origin.host, file.location ?? origin.path, options);
      else showFile(file, null, file.name, options);
    } catch (e) {
      toast(e === "cancelled" ? "" : problem(e));
    } finally { opening.current = false; }
  };
  function remove(id: string) {
    const closed = tabs.find(t => t.id === id);
    if (closed?.kind === "editor" && !closed.file.demo)
      void request({ op: "close", id: closed.file.id }).catch(() => {});
    if (tabs.length < 2 && !("target" in active) && !(active.kind === "database" && liveDatabases())) return;
    const base = tabs.length === 1 ? connect(ws, "local", "help") : ws;
    setWorkspace(closeTab(base, id));
    if (tabs.length === 1) add();
    setDemo((old) => {
      const sessions = { ...old.sessions };
      delete sessions[id];
      return { ...old, sessions };
    });
    if (search === id) find(undefined);
    setZoom(false);
    refocus();
  }
  function place(source: string, target: string, zone: Zone, fromMenu = false) {
    let base = zoom ? { ...ws, tree: active.id } : ws;
    // Only shell and file tabs have a reusable target. A database/tool tab's
    // host is a preview placeholder and must never select a simulated shell.
    if (source === target && zone !== "center" && !previousTab(base)) {
      const tab = tabs.find((t) => t.id === target)!;
      const next = tab.kind === "shell" ? connectShell(base, tab.target)
        : tab.kind === "sftp" ? connectFiles(base, tab.target)
        : live ? connectShell(base, null) : connect(base, tab.host);
      if (!live) update(next.active, initial(get(tab.host), false));
      base = { ...base, tabs: next.tabs, next: next.next };
      if (fromMenu) source = next.active;
    }
    setWorkspace(dock(base, source, target, zone));
    find(undefined);
    setZoom(false);
    refocus();
  }
  function split(edge: Edge) {
    const source = previousTab(zoom ? { ...ws, tree: active.id } : ws);
    place(source?.id ?? active.id, active.id, edge, true);
  }
  const { begin, preview } = useDockDrag(({ source, target, zone }) => {
    if (zone !== "strip") {
      place(source, target, zone);
      return;
    }
    setWorkspace(unsplit(ws, source));
    find(undefined);
    setZoom(false);
    refocus();
  }, hasSplit);

  function run(
    h: Host,
    id: string,
    steps: Step[],
    name?: string,
    fromAssistant = false,
    preserveInput = false,
  ) {
    const result = runSteps(demo, h, steps, name, id, fromAssistant ? "assistant" : "manual");
    if ((name || preserveInput) && demo.sessions[id]) {
      const { draft, mode, inserted } = demo.sessions[id];
      result.sessions[id] = { ...result.sessions[id], draft, mode, inserted };
    }
    if (storage && canPersist(h.id) && result.commandLog !== demo.commandLog) {
      const ok = saveLog(storage, h.id, result.commandLog[h.id]);
      setWriteFailed((old) => ({ ...old, [h.id]: !ok }));
    }
    setDemo(result);
    const job = result.tasks[0];
    if (name || steps[0].type === "file")
      toast(job.failed ? job.details.at(-1)! : job.label + " · 模拟完成");
    return job;
  }
  function clearLog(hostId: string) {
    if (storage && canPersist(hostId) && !saveLog(storage, hostId, [])) return false;
    setDemo((old) => ({ ...old, commandLog: { ...old.commandLog, [hostId]: [] } }));
    return true;
  }
  function ask(tab: Tab, question: string) {
    const session = demo.sessions[tab.id];
    const draft = demo.drafts[tab.id];
    const saving = /(保存|整理|生成|记成|做成).*(手册|教程)/.test(question);
    const reply = saving
      ? { text: "这个会话还没有采纳过 AI 建议。执行建议后可自动整理为手册。" }
      : suggest(question, get(tab.host), session, books);
    update(tab.id, {
      draft: "",
      inserted: undefined,
      mode: "auto",
      reply:
        saving && draft
          ? undefined
          : { ...reply, modelLabel: modelSettings && modelLabel(modelSettings) },
    });
    if (saving && draft) setDialog({ type: "save", draft });
  }
  function play(book: Book, hostId: string) {
    if (live) {
      // A demo playbook may show sample output, but never create a terminal
      // that can later be docked next to a real database or SSH session.
      const task = run(get(hostId), "sample-" + hostId, book.steps, book.name);
      setDialog({ type: "task", task });
      return;
    }
    const candidates = tabs.filter((t) => t.kind === "terminal" && t.host === hostId);
    const target =
      candidates.find((t) => t.id === active.id) ??
      candidates.find((t) => panes.has(t.id)) ??
      candidates[0];
    const next = target ? activate(ws, target.id) : connect(ws, hostId);
    const job = run(get(hostId), next.active, book.steps, book.name);
    setWorkspace(next);
    find(undefined);
    close();
    if (job.failed) setDialog({ type: "task", task: job });
  }
  function discard(draft: Draft) {
    setDemo((old) => {
      const drafts = { ...old.drafts };
      delete drafts[draft.session];
      return { ...old, drafts };
    });
    close();
  }
  async function copyHost(h: Host) {
    const value = h.user + "@" + h.address;
    try {
      await navigator.clipboard.writeText(value);
      toast("已复制模拟连接地址");
    } catch {
      window.prompt("复制模拟地址", value);
    }
  }

  useEffect(() => {
    if (!message) return;
    const id = setTimeout(() => toast(""), 2600);
    return () => clearTimeout(id);
  }, [message]);
  useEffect(() => {
    canvas.current
      ?.querySelector<HTMLElement>(".pane.current")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active.id, zoom]);
  useEffect(() => {
    // Capture only this shortcut before xterm can send it to the PTY.
    function newTab(e: KeyboardEvent) {
      if (supported() && !dialog && !guard.prompt && !e.defaultPrevented && !e.isComposing && !e.altKey &&
          e.key.toLowerCase() === "o" && (macShortcuts() ? e.metaKey && !e.shiftKey : e.ctrlKey && e.shiftKey)
          && !document.querySelector('.pane.current [role="dialog"]')) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) {
          if (active.kind === "shell" && active.target && personalHost(active.target))
            openFile({op:"address",host:active.target});
          else openFile({op:"pick"});
        }
        return;
      }
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey ||
          !newTabShortcut.matches(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat && !dialog && !guard.prompt && !document.querySelector('.pane.current [role="dialog"]')) add();
    }
    window.addEventListener("keydown", newTab, true);
    return () => window.removeEventListener("keydown", newTab, true);
  }, [dialog, guard.prompt, active]);
  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (dialog || guard.prompt || e.isComposing || active.kind === "editor") return;
      if (active.kind === "shell") {
        if (findShortcut.matches(e) && !document.querySelector('.pane.current [role="dialog"],.pane.current .ai-prompt')) {
          e.preventDefault();
          e.stopPropagation();
          find(active.id);
        }
        return;
      }
      if (e.key === "Escape") {
        if (search) find(undefined);
        else if (zoom) setZoom(false);
        else if (active.kind === "terminal") update(active.id, { reply: undefined, mode: "auto" });
        refocus();
        return;
      }
      if (!e.ctrlKey && !e.metaKey) return;
      const key = e.key.toLowerCase();
      if (active.kind !== "terminal") return;
      if (key === "i") {
        e.preventDefault();
        find(undefined);
        update(active.id, { mode: demo.sessions[active.id].mode === "ask" ? "auto" : "ask" });
        refocus();
      }
      if (key === "f") {
        e.preventDefault();
        find(active.id);
      }
    }
    const capture = active.kind === "shell";
    window.addEventListener("keydown", keys, capture);
    return () => window.removeEventListener("keydown", keys, capture);
  }, [dialog, guard.prompt, active, search, zoom, demo.sessions]);

  function toggleEditor(browser: string) {
    setWorkspace(old => toggleFileEditor(old, browser));
    setZoom(false);
    refocus();
  }

  function page(tab: Tab) {
    const { id } = tab;
    if (tab.kind === "editor") {
      const browser = tabs.find(t => t.kind === "sftp" && t.side?.editor === id && fileEditor(ws, t.id)?.expanded);
      return (
        <Suspense fallback={<p role="status">正在加载编辑器…</p>}>
          <DocumentEditor tab={tab} bindings={bindings}
            panel={browser && { collapse: () => toggleEditor(browser.id), close: () => guard.closeTab(id) }}
            peers={tabs.filter((t): t is EditorTab => t.kind === "editor" && t.id !== id &&
              !t.file.demo && sameTarget(t.target, tab.target))}
            visible={panes.has(id)} active={active.id === id && !dialog && !guard.prompt}
            settings={() => openTool("settings")} dirty={dirty => setWorkspace(old => ({
              ...old, tabs: old.tabs.map(t => t.id === id && t.kind === "editor" ? { ...t, dirty } : t),
            }))} />
        </Suspense>
      );
    }
    if (tab.kind === "sftp") {
      const side = fileEditor(ws, id);
      return (
        <FileEditorPanel value={side && {
          expanded: side.expanded, name: side.editor.file.name, toggle: () => toggleEditor(id),
        }}>
          <RemoteFiles host={tab.target} tasks={() => { setTaskSource(personalHost(tab.target) ? "personal" : "managed"); openTool("tasks"); }} />
        </FileEditorPanel>
      );
    }
    if (tab.kind === "shell") return (
      <Suspense fallback={<p role="status">正在加载终端…</p>}>
        <LiveTerminal manuals={openManual} target={tab.target} historyShell={tab.historyShell} newBash={() => openShell(tab.target,true)}
          search={search === id} closeSearch={() => { find(undefined); refocus(); }} fontSize={fontSize} settings={() => openTool("settings")}
          focus={active.id === id && !dialog && !guard.prompt ? focus : -1} begin={begin} tabId={id} />
      </Suspense>
    );
    const host = get(tab.host);
    const session = demo.sessions[id];
    const edit = (draft: Draft) => setDialog({ type: "save", draft });
    const openBook = (book: Book) => setDialog({ type: "book", book, host });
    switch (tab.kind) {
      case "terminal":
        return (
          <>
            <Terminal
              host={host}
              session={session}
              historyContext={{
                sessionId: id,
                hostName: tabTitle(tab, host),
                records: demo.commandLog[host.id] ?? [],
                persistent: !!storage && canPersist(host.id) && !writeFailed[host.id],
                clear: () => clearLog(host.id),
              }}
              focus={active.id === id ? focus : -1}
              search={search === id}
              onCloseSearch={() => find(undefined)}
              patch={(change) => update(id, change)}
              execute={(cmd) =>
                run(host, id, [{ type: "command", command: cmd }], undefined, cmd === session.inserted)
              }
              ask={(q) => ask(tab, q)}
              review={(cmd) => setDialog({ type: "review", cmd, tab })}
              openBook={openBook}
            />
            <Status host={host} tab={tab} begin={begin} copy={() => copyHost(host)} />
          </>
        );
      case "files":
        return <FileBrowser files={demo.files} host={host} transfer={(step) => run(host, id, [step])} />;
      case "database":
        return liveDatabases() ? <LiveDatabase title={name => setWorkspace(old => ({
          ...old, tabs:old.tabs.map(tab=>tab.id===id ? {...tab,databaseLabel:name} : tab),
        }))}/> : <DatabaseView host={host} />;
      case "books":
        if(live) return (
          <Suspense fallback={<p role="status">正在打开本机手册…</p>}>
            <ManualLibrary request={manualRequest} tabs={tabs} select={select}/>
          </Suspense>
        );
        return (
          <Books
            books={books}
            open={openBook}
            drafts={Object.values(demo.drafts)}
            edit={edit}
            draftName={(d) => {
              const origin = tabs.find((t) => t.id === d.session);
              return origin ? tabTitle(origin, get(d.host)) : get(d.host).name + "（已关闭）";
            }}
          />
        );
      case "tasks":
        return (
          <TaskWorkspace collect={(host,task)=>openManual({host,task,draft:true})} visible={panes.has(tab.id)} source={taskSource} setSource={setTaskSource}>
            <Tasks
              tasks={demo.tasks}
              hosts={hosts}
              open={(task) => setDialog({ type: "task", task })}
              collect={edit}
            />
          </TaskWorkspace>
        );
      case "settings":
        return (
          <Preferences
            openShell={openShell}
            openFiles={openFiles}
            visible={panes.has(tab.id) && !dialog}
            size={fontSize}
            resize={resize}
            modelSettings={modelSettings}
            changeModel={setModelSettings}
            diagnose={() => setDialog({ type: "diagnostics" })}
          />
        );
      case "help":
        return <Help />;
    }
  }
  const boxes = Array.from(panes.values());
  return (
    <OpenDocument value={openFile}>
    <div className="app" style={{ "--terminal-size": fontSize + "px" } as React.CSSProperties}>
      <TabStrip
        liveTasks={active.kind === "tasks" && (live || ownerSupported() && taskSource !== "demo")}
        tabs={tabs}
        active={active}
        visible={visible}
        get={get}
        choose={select}
        remove={guard.closeTab}
        add={add}
        openTool={kind=>kind==="books" ? openManual({host:"target" in active?active.target?.id:undefined}) : openTool(kind)}
        begin={begin}
        returning={preview?.zone === "strip"}
        search={() => find(active.id)}
        clear={() =>
          run(
            get(active.host),
            active.id,
            [{ type: "command", command: "clear" }],
            undefined,
            false,
            true,
          )
        }
        copy={() => copyHost(get(active.host))}
        split={split}
        merge={() => {
          setZoom(false);
          setWorkspace({ ...ws, tree: active.id });
          refocus();
        }}
        zoom={zoom}
        toggleZoom={() => {
          setZoom(!zoom);
          refocus();
        }}
        hasSplit={hasSplit}
      />
      <main>
        <div
          className="canvas"
          ref={canvas}
          style={{
            minWidth: Math.floor(Math.max(...Array.from(panes,([id,box])=>{
              const tab=tabs.find(t=>t.id===id);
              const paired=tab?.kind==="sftp" && fileEditor(ws,id)?.expanded;
              return (paired ? 226 : tab?.kind==="editor" ? 244 : 280) / box.width;
            }))),
            minHeight: Math.floor(168 / Math.min(...boxes.map((b) => b.height))),
          }}
        >
          {tabs.map((tab) => {
            const box = panes.get(tab.id);
            const focusPane = () => {
              if (active.id !== tab.id) setWorkspace((old) => activate(old, tab.id));
            };
            return (
              <section
                key={tab.id}
                className={"pane" + (active.id === tab.id ? " current" : "")}
                aria-label={tabTitle(tab, get(tab.host))}
                data-pane={tab.id}
                hidden={!box}
                style={box ? position(box) : undefined}
                onPointerDown={focusPane}
                onFocusCapture={focusPane}
              >
                <PaneCloseScope value={{ id: tab.id, checks: guard.checks }}>
                  {page(tab)}
                </PaneCloseScope>
                {preview?.target === tab.id && <DropPreview zone={preview.zone} />}
              </section>
            );
          })}
          {dividers.reverse().map((handle) => (
            <SplitHandle
              key={handle.path}
              split={handle}
              onResize={(ratio) =>
                setWorkspace((old) => ({ ...old, tree: resizeSplit(old.tree, handle.path, ratio) }))
              }
            />
          ))}
        </div>
      </main>
      {message && (
        <div role="status" className="toast">
          {message}
        </div>
      )}
      {dialog?.type === "hosts" && (
        <Modal title="新建标签" close={close}>
          <NewTab
            kind={dialog.kind}
            change={(kind) => setDialog({ type: "hosts", kind })}
            hosts={hosts}
            tabs={tabs}
            connect={open}
            openShell={openShell}
            openFiles={openFiles}
            add={() => setDialog({ type: "new", kind: dialog.kind })}
          />
        </Modal>
      )}
      {dialog?.type === "new" && (
        <Modal title="新建主机 · 离线预览" close={close}>
          <NewHost
            hosts={hosts}
            add={(h) => {
              setHosts([...hosts, h]);
              open(h, dialog.kind);
            }}
          />
        </Modal>
      )}
      {dialog?.type === "save" && (
        <Modal title="整理为操作手册" close={close}>
          <EditBook
            steps={dialog.draft.steps}
            discard={dialog.draft.session ? () => discard(dialog.draft) : undefined}
            save={(name, steps) => {
              setBooks([
                {
                  id: String(Date.now()),
                  name,
                  description: "整理自 " + get(dialog.draft.host).name,
                  steps,
                },
                ...books,
              ]);
              discard(dialog.draft);
              toast("已保存到操作手册");
            }}
          />
        </Modal>
      )}
      {dialog?.type === "review" && (
        <Modal title="确认模拟执行" close={close}>
          <p>
            目标会话 · {tabTitle(dialog.tab, get(dialog.tab.host))} （{get(dialog.tab.host).address}）
          </p>
          <StepList steps={[{ type: "command", command: dialog.cmd }]} />
          <p>仅展示模拟结果。执行成功后将自动整理到本会话的手册草稿。</p>
          <div className="modal-actions">
            <button className="secondary" onClick={close}>
              取消
            </button>
            <button
              className="primary"
              onClick={() => {
                run(
                  get(dialog.tab.host),
                  dialog.tab.id,
                  [{ type: "command", command: dialog.cmd }],
                  undefined,
                  true,
                  true,
                );
                select(dialog.tab.id);
              }}
            >
              <Play />
              确认执行
            </button>
          </div>
        </Modal>
      )}
      {dialog?.type === "book" && (
        <Modal title={dialog.book.name} close={close}>
          <BookPreview
            book={dialog.book}
            host={dialog.host}
            hosts={hosts}
            run={(id) => play(dialog.book, id)}
          />
        </Modal>
      )}
      {dialog?.type === "task" && (
        <Modal title={live ? "演示任务详情" : "任务详情"} close={close}>
          <p>
            {get(dialog.task.host).name} · {dialog.task.time} ·{" "}
            {dialog.task.failed ? "未完成" : "模拟完成"}
          </p>
          <pre>{dialog.task.details.join("\n\n")}</pre>
          {!live && <div className="modal-actions">
            <button
              className="secondary"
              onClick={() => {
                if (tabs.some((t) => t.id === dialog.task.session)) select(dialog.task.session);
                else open(get(dialog.task.host), dialog.task.kind === "传输" ? "files" : "terminal");
              }}
            >
              打开会话
            </button>
          </div>}
        </Modal>
      )}
      {dialog?.type === "diagnostics" && (
        <Modal title={live ? "本机自检" : "本机服务"} close={close}>
          <Diagnostics />
        </Modal>
      )}
      {dialog?.type === "address" && <Suspense fallback={null}>
        <OpenByPath host={dialog.host} initial={dialog.initial} close={close}
          opened={(file,address,beside) => {
            close();
            showFile(file,dialog.host,address.path,{line:address.line,beside});
          }}
          browse={() => {
            if (!dialog.host) return openFile({op:"pick"});
            const existing = tabs.find(t=>t.kind === "sftp" && sameTarget(t.target,dialog.host));
            if (existing) select(existing.id);
            else openFiles(dialog.host);
          }}/>
      </Suspense>}
      {dialog?.type === "locate" && <Suspense fallback={null}>
        <Finder host={dialog.host} goal={dialog.goal} close={close}
          open={(files,goal) => void openFound(dialog.host, files, goal)} />
      </Suspense>}
      {dialog?.type === "documents" && <Modal title="文档编辑示例" close={close}>
        <p>在内存中试用高亮、解读和排版预览。示例不会访问本机文件或模型。</p>
        <div className="modal-actions">{Object.keys(samples).map(name =>
          <button key={name} className="secondary" onClick={() => openFile({op:"demo", name})}>{name}</button>)}</div>
      </Modal>}
      {guard.prompt}
    </div>
    </OpenDocument>
  );
}
