import { useEffect, useRef, useState } from "react";
import { TaskWorkspace } from "./OwnerTasks";
import { ownerSupported } from "./owner";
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

type DialogState =
  | { type: "diagnostics" }
  | { type: "new" | "hosts"; kind: ResourceKind }
  | { type: "save"; draft: Draft }
  | { type: "book"; book: Book; host: Host }
  | { type: "review"; cmd: string; tab: Tab }
  | { type: "task"; task: Task };

export function App() {
  const [hosts, setHosts] = useState(sampleHosts);
  const [ws, setWorkspace] = useState(workspace);
  const [storage] = useState(getHistoryStorage);
  const [demo, setDemo] = useState(() => startDemo(loadLog(storage)));
  const [writeFailed, setWriteFailed] = useState<Record<string, boolean>>({});
  const [demoTasks, setDemoTasks] = useState(false);
  const [books, setBooks] = useState(examples);
  const [dialog, setDialog] = useState<DialogState>();
  const [search, find] = useState<string>();
  const [zoom, setZoom] = useState(false);
  const [fontSize, resize] = useState(14);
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

  function refocus() {
    bump((n) => n + 1);
  }
  function close() {
    setDialog(undefined);
    refocus();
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
  function openTool(kind: ToolKind) {
    const previous = tabs.find((t) => t.kind === kind);
    if (previous) select(previous.id);
    else {
      setWorkspace(connect(ws, active.host, kind));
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
  function remove(id: string) {
    if (tabs.length < 2) return;
    setWorkspace(closeTab(ws, id));
    setDemo((old) => {
      const sessions = { ...old.sessions };
      delete sessions[id];
      return { ...old, sessions };
    });
    if (search === id) find(undefined);
    setZoom(false);
    refocus();
  }
  function place(source: string, target: string, zone: Zone) {
    let base = zoom ? { ...ws, tree: active.id } : ws;
    // Dragging the only tab creates a second, independent session on the same host.
    if (source === target && zone !== "center" && !previousTab(base)) {
      const tab = tabs.find((t) => t.id === target)!;
      const next = connect(base, tab.host);
      update(next.active, initial(get(tab.host), false));
      base = { ...base, tabs: next.tabs, next: next.next };
    }
    setWorkspace(dock(base, source, target, zone));
    find(undefined);
    setZoom(false);
    refocus();
  }
  function split(edge: Edge) {
    const source = previousTab(zoom ? { ...ws, tree: active.id } : ws);
    place(source?.id ?? active.id, active.id, edge);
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
    function keys(e: KeyboardEvent) {
      if (dialog || e.isComposing) return;
      if (e.key === "Escape") {
        if (search) find(undefined);
        else if (zoom) setZoom(false);
        else if (active.kind === "terminal") update(active.id, { reply: undefined, mode: "auto" });
        refocus();
        return;
      }
      if (!e.ctrlKey && !e.metaKey) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        add();
        return;
      }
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
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [dialog, active, search, zoom, demo.sessions]);

  function page(tab: Tab) {
    const { id } = tab;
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
        return <DatabaseView host={host} />;
      case "books":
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
          <TaskWorkspace visible={panes.has(tab.id)} demo={demoTasks} setDemo={setDemoTasks}>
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
    <div className="app" style={{ "--terminal-size": fontSize + "px" } as React.CSSProperties}>
      <TabStrip
        liveTasks={active.kind === "tasks" && ownerSupported() && !demoTasks}
        tabs={tabs}
        active={active}
        visible={visible}
        get={get}
        choose={select}
        remove={remove}
        add={add}
        openTool={openTool}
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
            minWidth: Math.floor(280 / Math.min(...boxes.map((b) => b.width))),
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
                {page(tab)}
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
            connect={(h) => open(h, dialog.kind)}
            add={() => setDialog({ type: "new", kind: dialog.kind })}
            openTool={openTool}
          />
        </Modal>
      )}
      {dialog?.type === "new" && (
        <Modal title="添加模拟主机" close={close}>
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
        <Modal title="任务详情" close={close}>
          <p>
            {get(dialog.task.host).name} · {dialog.task.time} ·{" "}
            {dialog.task.failed ? "未完成" : "模拟完成"}
          </p>
          <pre>{dialog.task.details.join("\n\n")}</pre>
          <div className="modal-actions">
            <button
              className="secondary"
              onClick={() => {
                if (tabs.some((t) => t.id === dialog.task.session)) select(dialog.task.session);
                else open(get(dialog.task.host), dialog.task.kind === "传输" ? "files" : "terminal");
              }}
            >
              打开会话
            </button>
          </div>
        </Modal>
      )}
      {dialog?.type === "diagnostics" && (
        <Modal title="本机服务" close={close}>
          <Diagnostics />
        </Modal>
      )}
    </div>
  );
}
