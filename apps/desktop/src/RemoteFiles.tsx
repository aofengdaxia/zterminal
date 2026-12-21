import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ArrowDownToLine, ArrowUpFromLine, RefreshCw, Search, X } from "lucide-react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useCloseWarning } from "./CloseGuard";
import {
  macHostsSupported,
  manage,
  message,
  phases,
  stateNames,
  transfer,
  type DirectoryEntry,
  type ManagedTask,
  type SavedHost,
  type Transfer,
} from "./owner";
import { watchDrops, type DropNotice } from "./fileDrop";
import { phases as connecting, type Phase } from "./ConnectionStatus";
import { useFileDirectory, type LastDirectory } from "./useFileDirectory";
import { FileNavigation, FilePages, fileShortcut } from "./FileNavigation";
import { LinuxFileList } from "./LinuxFileList";
import { formatSize as bytes } from "./fileBrowser";
import { joinPath as fullPath } from "./filePaths";
import { MacFileManager } from "./MacFileManager";
import "./remote-files.css";

const active = (task: ManagedTask) => ["running", "cancelling"].includes(task.state);

export function DesktopActions({ task, refresh }: { task: ManagedTask; refresh: () => void }) {
  const [busy, wait] = useState(false);
  const [notice, show] = useState("");
  const [saved, savedLocally] = useState(false);
  if (!task.desktop) return null;
  const download = task.action === "download" && task.state === "succeeded";
  const interrupted = task.action === "upload" && task.state === "interrupted";
  if (!download && !interrupted) return null;
  async function act(op: "save" | "resume" | "discard") {
    wait(true);
    show("");
    const result = await transfer({ op, task_id: task.id });
    wait(false);
    if (result.error) show(result.error);
    else if (op === "save") {
      savedLocally(true);
      show("文件已校验并保存到本地。");
      refresh();
    } else refresh();
  }
  return (
    <div className="file-actions">
      {download && !saved && !task.download_available && <span>暂存已领取或已失效</span>}
      {download && !saved && task.download_available && (
        <button className="primary" disabled={busy} onClick={() => void act("save")}>
          <ArrowDownToLine />
          保存到本地
        </button>
      )}
      {interrupted && (
        <>
          {task.progress?.phase !== "cleaning" && (
            <button disabled={busy} onClick={() => void act("resume")}>
              选择原文件续传
            </button>
          )}
          <button disabled={busy} onClick={() => void act("discard")}>
            取消并清理
          </button>
        </>
      )}
      <span role="status">{busy ? "等待系统确认…" : notice}</span>
    </div>
  );
}

const fileError = (e: unknown) => message(typeof e === "string" ? e : "session_closed");

function useMacSession(host: SavedHost) {
  const [session, setSession] = useState<string>();
  const [problem, setProblem] = useState("");
  const [stage, progress] = useState<Phase>("preparing");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let closed = false;
    let id: string | undefined;
    const release = () => {
      if (id) void invoke("mac_close_files", { id }).catch(() => {});
    };
    const frame = requestAnimationFrame(() => {
      const channel = new Channel<Phase>();
      channel.onmessage = (p) => {
        if (!closed) progress(p);
      };
      void invoke<string>("mac_open_files", {
        progress: channel,
        target: { host_id: host.id, revision: host.revision },
      }).then(
        (opened) => {
          id = opened;
          if (closed) release();
          else setSession(opened);
        },
        (e: unknown) => {
          if (!closed) setProblem(fileError(e));
        },
      );
    });
    return () => {
      closed = true;
      cancelAnimationFrame(frame);
      release();
    };
  }, [host.id, host.revision, attempt]);
  return {
    session,
    problem,
    stage,
    reconnect: () => {
      progress("preparing");
      setSession(undefined);
      setProblem("");
      retry((n) => n + 1);
    },
  };
}

export function RemoteFiles({ host, tasks }: { host: SavedHost; tasks: () => void }) {
  if (macHostsSupported()) return <MacFiles key={host.revision} host={host} tasks={tasks} />;
  return <LinuxFiles key={host.revision} host={host} tasks={tasks} />;
}

function MacFiles({ host, tasks }: { host: SavedHost; tasks: () => void }) {
  const { session, problem, stage, reconnect } = useMacSession(host);
  const restore = useRef<LastDirectory | undefined>(undefined);
  return session ? (
    <MacFileManager
      key={session}
      restore={restore}
      host={host}
      tasks={tasks}
      session={session}
      reconnect={reconnect}
    />
  ) : (
    <div className="file-connecting" role={problem ? "alert" : "status"}>
      {!problem && <RefreshCw className="fm-spin" />}
      <strong>{host.profile.alias} · SFTP</strong>
      <span>{connecting[stage]}</span>
      {problem && <span>{problem}</span>}
      {problem && (
        <button className="secondary" onClick={reconnect}>
          重新连接
        </button>
      )}
    </div>
  );
}

function LinuxFiles({ host, tasks }: { host: SavedHost; tasks: () => void }) {
  const pane = useRef<HTMLElement>(null);
  const [hovering, hover] = useState(false);
  const [query, search] = useState("");
  const [selected, select] = useState<DirectoryEntry>();
  const [hash, edit] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [job, watch] = useState<string>();
  const [task, report] = useState<ManagedTask>();
  const [tick, poll] = useState(0);
  const [stopping, confirmStop] = useState(false);
  const target = { host_id: host.id, revision: host.revision };

  const folder = useFileDirectory({ target });
  const { dir, loading } = folder;
  const uploaded = useEffectEvent(() => void folder.refresh());
  useEffect(() => {
    select(undefined);
    fail("");
  }, [dir]);
  useEffect(() => {
    search("");
  }, [dir?.path]);

  useEffect(() => {
    if (!job) return;
    let closed = false;
    let timer: number | undefined;
    async function check() {
      const reply = await manage({ op: "tasks" });
      if (closed) return;
      const row =
        reply.kind === "tasks" && reply.tasks.find((t) => t.id === job && t.desktop && t.host_id === host.id);
      if (!row) {
        report(undefined);
        watch(undefined);
        fail("无法确认文件任务状态，请先查看任务记录。");
        return;
      }
      report(row);
      if (active(row)) timer = window.setTimeout(check, 750);
      else if (row.download_available) timer = window.setTimeout(check, 10000);
      else if (row.state === "succeeded" && row.action === "upload") uploaded();
    }
    void check();
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [host.id, job, tick]);

  async function start(request: Transfer) {
    wait(true);
    confirmStop(false);
    fail("");
    const reply = await transfer(request);
    wait(false);
    if (!reply.id) return fail(reply.error || "无法确认结果，请先查看任务记录。");
    select(undefined);
    report(undefined);
    watch(reply.id);
  }
  async function cancel(task: ManagedTask) {
    wait(true);
    const reply = await manage({ op: "stop_task", task_id: task.id });
    wait(false);
    confirmStop(false);
    if (reply.kind !== "stop_requested") fail("无法确认取消请求，请查看任务记录。");
    poll((n) => n + 1);
  }
  const current = dir?.path;
  const needle = query.toLowerCase();
  const rows = dir?.entries.filter((e) => e.name.toLowerCase().includes(needle)) ?? [];
  const p = task?.progress;
  const done = p?.phase === "verifying" ? p.verified_bytes : p?.transferred_bytes;
  const working = busy || (!!job && (!task || active(task)));
  const disabled = working || loading;
  useCloseWarning(working ? "文件任务尚未结束。关闭不会取消后台任务，请到任务记录核对进度。" : undefined);
  const uploadable = !!dir && current !== "/" && !disabled;
  function upload() {
    if (dir && uploadable) void start({ op: "upload", target, directory: dir.path });
  }
  const dropped = useEffectEvent((event: DropNotice, hit: Element | null) => {
    const inside = hit && pane.current?.contains(hit);
    hover(!!inside && event.kind === "hover" && uploadable);
    if (!inside || event.kind !== "drop") return;
    if (!event.token) return fail("请每次拖入一个本地普通文件。");
    if (!dir || !uploadable) return fail("当前目录或任务状态不允许上传，请稍后重试。");
    void start({ op: "upload", target, directory: dir.path, drop_token: event.token });
  });
  useEffect(() => watchDrops((event, hit) => dropped(event, hit)), []);
  return (
    <section
      ref={pane}
      className="remote-files linux-files"
      onKeyDown={(e) => fileShortcut(e, folder, disabled)}
      aria-label={"远程文件 · " + host.profile.alias}
    >
      {hovering && (
        <div className="file-drop">
          <ArrowUpFromLine />
          <strong>松开后核对上传</strong>
          <code>{current}</code>
        </div>
      )}
      <header>
        <strong>SFTP</strong>
        <span>
          {host.profile.login}@{host.profile.address} · {host.profile.environment}
        </span>
        <button
          className="primary"
          disabled={!uploadable}
          title="选择文件，或将一个本地文件拖到此窗格"
          onClick={upload}
        >
          <ArrowUpFromLine />
          上传文件
        </button>
      </header>
      <nav aria-label="远程导航">
        <FileNavigation folder={folder} disabled={disabled} />
        <label>
          <Search />
          <input
            aria-label="筛选文件"
            placeholder="筛选本页"
            value={query}
            disabled={disabled}
            onChange={(e) => {
              search(e.target.value);
              select(undefined);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") search("");
            }}
          />
        </label>
      </nav>
      {selected && dir?.entries.includes(selected) && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!disabled && selected.bytes !== null)
              void start({
                op: "download",
                target,
                source: fullPath(dir.path, selected.name),
                bytes: selected.bytes,
                sha256: hash.toLowerCase(),
              });
          }}
        >
          <label>
            下载 {selected.name} · {bytes(selected.bytes!)}
            <input
              autoFocus
              required
              disabled={disabled}
              spellCheck={false}
              pattern="[A-Fa-f0-9]{64}"
              maxLength={64}
              placeholder="填入可信来源提供的 SHA-256"
              value={hash}
              onChange={(e) => edit(e.target.value.trim())}
            />
          </label>
          <button className="primary" disabled={disabled || !/^[\da-f]{64}$/i.test(hash)}>
            校验并暂存
          </button>
          <button type="button" title="关闭" onClick={() => select(undefined)}>
            <X />
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {folder.error && (
        <div className="fm-error" role="alert">
          <span>{folder.error}</span>
          <button disabled={disabled} onClick={folder.retry}>
            重试
          </button>
          <button title="关闭提示" onClick={folder.clear}>
            <X />
          </button>
        </div>
      )}
      <LinuxFileList
        folder={folder}
        rows={rows}
        disabled={disabled}
        upload={upload}
        choose={(entry) => {
          select(entry);
          edit("");
          fail("");
        }}
      />
      <footer>
        {(folder.pages.length > 0 || dir?.next) && (
          <div className="remote-pages">
            <FilePages folder={folder} disabled={disabled} count={rows.length} />
          </div>
        )}
        <span role="status">
          {busy ? (
            "等待确认或正在提交…"
          ) : task ? (
            <>
              {task.action === "upload" ? "上传" : "下载"} · {stateNames[task.state]}
              {p && active(task) && ` · ${phases[p.phase] || ""}`}
              {p && ` · ${bytes(done ?? 0)} / ${bytes(p.total_bytes)}`}
              {task.error && " · " + message(task.error)}
            </>
          ) : job ? (
            "正在查询任务…"
          ) : (
            `${rows?.length ?? 0} 项 · 上传和下载均不覆盖已有文件`
          )}
        </span>
        {task && active(task) && p && (
          <progress aria-label="文件传输进度" value={done ?? 0} max={p.total_bytes || 1} />
        )}
        {task?.state === "running" && (
          <div className="file-actions">
            {stopping ? (
              <>
                <button disabled={busy} onClick={() => confirmStop(false)}>
                  继续传输
                </button>
                <button disabled={busy} onClick={() => void cancel(task)}>
                  确认取消
                </button>
              </>
            ) : (
              <button disabled={busy} onClick={() => confirmStop(true)}>
                取消传输
              </button>
            )}
          </div>
        )}
        {task && <DesktopActions key={task.id} task={task} refresh={() => poll((n) => n + 1)} />}
        <button onClick={tasks}>任务记录</button>
      </footer>
    </section>
  );
}
