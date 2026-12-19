import { CommandText } from "./CommandText";
import { useState, useEffect, useRef, lazy, Suspense, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BookOpen,
  Check,
  ChevronRight,
  Sparkles,
  FileText,
  Folder,
  History,
  Home,
  Monitor,
  Play,
  RefreshCw,
  Server,
  Trash2,
  X,
  ArrowLeftRight,
  SquareTerminal,
} from "lucide-react";
import {
  describe,
  listFiles,
  shortPath,
  localHost,
  type Files,
  type Host,
  type Book,
  type Step,
  type Task,
  type Draft,
} from "./model";
import { Health } from "../Health";
import { localShell, localTerminalSupported } from "../owner";
import { readStatus, type Diagnostic } from "../service";
const Console = lazy(() => import("../Console"));

export function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        // WebKit can fire cancel before dispatching Escape. Keep the dialog
        // modal through that key event so an underlying PTY never receives it.
        const node = e.currentTarget;
        window.setTimeout(() => {
          if (node.open && ref.current === node) close();
        }, 0);
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="dialog-body">
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" title="关闭" onClick={close}>
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

export function FileBrowser({
  host,
  files,
  transfer,
}: {
  host: Host;
  files: Files;
  transfer: (step: Step) => void;
}) {
  const [paths, setPaths] = useState(["~", "~"]);
  const [chosen, setChosen] = useState<{ pane: number; name: string }>();
  const navigate = (i: number, path: string) => {
    setPaths(paths.map((p, j) => (i === j ? path : p)));
    setChosen(undefined);
  };
  const panes = host.id === "local" ? [localHost] : [localHost, host];
  return (
    <div className="subpage files">
      <div className="page-heading">
        <h2>文件管理</h2>
        <span className="hint">模拟文件系统</span>
      </div>
      <p>
        {host.id === "local"
          ? "点击「＋」并选择远程主机的文件标签，即可体验双向传输。"
          : "选择示例文件后上传或下载。文件仅在当前预览中复制。"}
      </p>
      <div className="panes">
        {panes.map((h, i) => {
          const items = listFiles(files, h.id, paths[i]);
          const item =
            chosen?.pane === i ? items.find((f) => !f.folder && chosen.name === f.name) : undefined;
          return (
            <section key={i} className="file-pane">
              <header>
                {i ? <Server /> : <Monitor />}
                {i ? host.name : "本地文件"}
                <div className="spacer" />
                {panes.length > 1 && (
                  <button
                    disabled={!item}
                    className="secondary"
                    onClick={() => {
                      if (item)
                        transfer({
                          type: "file",
                          direction: i ? "下载" : "上传",
                          item,
                          from: paths[i],
                          to: paths[1 - i],
                        });
                    }}
                  >
                    {i ? <ArrowDown /> : <ArrowUp />}
                    {i ? "下载" : "上传"}
                  </button>
                )}
              </header>
              <div className="path">
                <button
                  className="icon-btn"
                  disabled={paths[i] === "~"}
                  title="上一级"
                  onClick={() => navigate(i, "~")}
                >
                  <ArrowLeft />
                </button>
                <button title="主目录" className="icon-btn" onClick={() => navigate(i, "~")}>
                  <Home />
                </button>
                <code>{shortPath(h, paths[i])}</code>
              </div>
              {items.map((f) => (
                <button
                  key={f.name}
                  className={"file" + (item === f ? " chosen" : "")}
                  onClick={() =>
                    f.folder
                      ? navigate(i, "~/" + f.name)
                      : setChosen(item === f ? undefined : { pane: i, name: f.name })
                  }
                >
                  {f.folder ? <Folder /> : <FileText />}
                  <span>{f.name}</span>
                  <div className="spacer" />
                  <small>{f.folder ? <ChevronRight /> : f.size}</small>
                </button>
              ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}

export function Books({
  books,
  open,
  drafts,
  edit,
  draftName,
}: {
  books: Book[];
  open: (book: Book) => void;
  drafts: Draft[];
  edit: (draft: Draft) => void;
  draftName: (draft: Draft) => string;
}) {
  return (
    <div className="subpage utility">
      <h2>
        <BookOpen />
        操作手册
      </h2>
      <p>仅演示示例主机上的操作。草稿和试跑结果保存在本次演示中，不会读取或执行真实终端的命令。</p>
      {drafts.length > 0 && (
        <>
          <h3>AI 自动整理</h3>
          <div className="book-list">
            {drafts.map((draft) => (
              <button key={draft.session} onClick={() => edit(draft)}>
                <span className="book-icon">
                  <Sparkles />
                </span>
                <span>
                  <strong>{draftName(draft)} · 草稿</strong>
                  <small>
                    {draft.steps.slice(-3).map((step, index) => (
                      <span key={index}>
                        {index > 0 && " → "}
                        <StepText step={step} />
                      </span>
                    ))}
                  </small>
                </span>
                <span className="spacer" />
                <span>{draft.steps.length} 步</span>
                <ChevronRight />
              </button>
            ))}
          </div>
        </>
      )}
      <h3>可运行的手册</h3>
      <div className="book-list">
        {books.map((b) => (
          <button key={b.id} onClick={() => open(b)}>
            <span className="book-icon">
              <BookOpen />
            </span>
            <span>
              <strong>{b.name}</strong>
              <small>{b.description}</small>
            </span>
            <span className="spacer" />
            <span>{b.steps.length} 步</span>
            <ChevronRight />
          </button>
        ))}
      </div>
    </div>
  );
}

export function Tasks({
  tasks,
  hosts,
  open,
  collect,
}: {
  tasks: Task[];
  hosts: Host[];
  open: (t: Task) => void;
  collect: (draft: Draft) => void;
}) {
  const [picking, setPicking] = useState(false);
  const [selected, select] = useState<number[]>([]);
  const picked = tasks.filter((t) => selected.includes(t.id) && t.reusable).reverse();
  const first = picked[0];
  const [filter, setFilter] = useState("全部");
  const visible = tasks.filter(
    (t) => (!picking || t.reusable) && (filter === "全部" || t.kind === filter),
  );
  return (
    <div className="subpage">
      <div className="page-heading">
        <h2>任务记录</h2>
        {tasks.some((t) => t.reusable) && (
          <button
            className="secondary"
            onClick={() => {
              setPicking(!picking);
              select([]);
              setFilter("全部");
            }}
          >
            {picking ? "取消" : "选取步骤"}
          </button>
        )}
      </div>
      {picking && (
        <div className="collect-steps">
          <small>选取同一主机的步骤，按执行时间排列。</small>
          <button
            className="primary"
            disabled={!first}
            onClick={() => {
              collect({ host: first.host, session: "", steps: picked.map((task) => task.reusable!) });
              select([]);
              setPicking(false);
            }}
          >
            整理为手册 · {picked.length}
          </button>
        </div>
      )}
      <div className="filters">
        {(picking ? ["全部", "命令", "传输"] : ["全部", "命令", "传输", "手册"]).map((k) => (
          <button className={filter === k ? "selected" : ""} key={k} onClick={() => setFilter(k)}>
            {k}
          </button>
        ))}
      </div>
      {visible.length ? (
        <div className="task-list">
          {visible.map((t) => (
            <button
              key={t.id}
              aria-pressed={picking ? selected.includes(t.id) : undefined}
              disabled={!!(picking && first && first.host !== t.host)}
              onClick={() => {
                if (picking)
                  select(
                    selected.includes(t.id) ? selected.filter((id) => id !== t.id) : [...selected, t.id],
                  );
                else open(t);
              }}
            >
              {t.kind === "命令" ? (
                <SquareTerminal />
              ) : t.kind === "传输" ? (
                <ArrowLeftRight />
              ) : (
                <BookOpen />
              )}
              <span className="task-name">
                {t.kind === "命令" ? (
                  <code>
                    <CommandText text={t.label} />
                  </code>
                ) : (
                  t.label
                )}
                <small>
                  {hosts.find((h) => h.id === t.host)?.name} · {t.time}
                  {t.fromAssistant ? " · AI 建议" : ""}
                </small>
              </span>
              <div className="spacer" />
              <span className={t.failed ? "error" : "success"}>{t.failed ? "未完成" : "已完成"}</span>
              <ChevronRight />
            </button>
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <History />
          <h3>还没有{filter === "全部" ? "任务" : filter}记录</h3>
          <p>
            在终端运行命令、传输文件或执行手册后，
            <br />
            模拟结果会显示在这里。
          </p>
        </div>
      )}
    </div>
  );
}

function StepText({ step }: { step: Step }) {
  return <code>{step.type === "command" ? <CommandText text={step.command} /> : describe(step)}</code>;
}

export function StepList({ steps, remove }: { steps: Step[]; remove?: (n: number) => void }) {
  return (
    <ol className="steps">
      {steps.map((step, i) => (
        <li key={i}>
          <StepText step={step} />
          {remove && (
            <button title="删除这一步" className="icon-btn" onClick={() => remove(i)}>
              <Trash2 />
            </button>
          )}
        </li>
      ))}
    </ol>
  );
}

export function BookPreview({
  book,
  host,
  hosts,
  run,
}: {
  book: Book;
  host: Host;
  hosts: Host[];
  run: (id: string) => void;
}) {
  const [id, setId] = useState(host.id);
  return (
    <>
      <p>{book.description}</p>
      <label>
        目标主机
        <select value={id} onChange={(e) => setId(e.target.value)}>
          {hosts.map((h) => (
            <option key={h.id} value={h.id}>
              {h.name} · {h.address}
            </option>
          ))}
        </select>
      </label>
      <StepList steps={book.steps} />
      <p>仅在预览内模拟执行，遇到不支持的步骤将停止。</p>
      <div className="modal-actions">
        <button className="primary" onClick={() => run(id)}>
          <Play />
          运行 {book.steps.length} 步
        </button>
      </div>
    </>
  );
}
export function EditBook({
  steps,
  save,
  discard,
}: {
  steps: Step[];
  save: (name: string, steps: Step[]) => void;
  discard?: () => void;
}) {
  const [items, setItems] = useState(steps);
  const [name, setName] = useState("");
  return (
    <>
      <label>
        手册名称
        <input
          value={name}
          placeholder="例如：上线前检查"
          onChange={(e) => setName(e.target.value)}
          maxLength={48}
        />
      </label>
      <p>保留需要复用的步骤。手册只保存在本次预览内。</p>
      {items.length ? (
        <StepList steps={items} remove={(i) => setItems(items.filter((_, j) => j !== i))} />
      ) : (
        <p>暂无可保存的步骤。关闭后可以重新选择。</p>
      )}
      <div className="modal-actions">
        {discard && (
          <button className="secondary" onClick={discard}>
            丢弃草稿
          </button>
        )}
        <button
          disabled={!name.trim() || !items.length}
          className="primary"
          onClick={() => save(name.trim(), items)}
        >
          <Check />
          保存手册
        </button>
      </div>
    </>
  );
}
export function NewHost({ add, hosts }: { add: (host: Host) => void; hosts: Host[] }) {
  const [name, setName] = useState("");
  const [os, setOs] = useState("Ubuntu");
  const exists = hosts.some((h) => h.name === name.trim());
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim() || exists) return;
        add({
          id: "demo" + hosts.length,
          name: name.trim(),
          os,
          address: "192.0.2." + hosts.length,
          user: "demo",
          latency: 16,
          cpu: 14,
          memory: 32,
          disk: 25,
          group: "开发与测试",
        });
      }}
    >
      <p>仅添加模拟主机，自动分配示例地址。请勿填写真实连接信息。</p>
      <label>
        主机名称
        <input
          required
          value={name}
          maxLength={22}
          placeholder="如 demo-server"
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {exists && <div className="error">已存在同名主机</div>}
      <label>
        操作系统
        <select value={os} onChange={(e) => setOs(e.target.value)}>
          {["Ubuntu", "Debian", "Rocky Linux", "Fedora"].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      <div className="modal-actions">
        <button type="submit" className="primary" disabled={!name.trim() || exists}>
          添加并打开
          <ArrowRight />
        </button>
      </div>
    </form>
  );
}

export function Diagnostics() {
  if (localTerminalSupported() && localShell() !== "PowerShell") return <Health />;
  return <VersionInfo />;
}

function VersionInfo() {
  const [info, setInfo] = useState<Diagnostic>({ state: "checking", detail: "正在检查本机服务…" });
  const [attempt, reload] = useState(0);
  useEffect(() => {
    let active = true;
    readStatus().then((v) => {
      if (active) setInfo(v);
    });
    return () => {
      active = false;
    };
  }, [attempt]);
  return (
    <>
      <p>仅查询本机 zterminald 的版本。预览中的主机与操作始终使用模拟数据。</p>
      <div className="diagnostics">
        <Suspense fallback={info.detail}>
          <Console {...info} />
        </Suspense>
      </div>
      <div className="modal-actions">
        <button className="secondary" onClick={() => reload(attempt + 1)}>
          <RefreshCw />
          重新检查
        </button>
      </div>
    </>
  );
}
