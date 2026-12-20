import { CommandText } from "./CommandText";
import { useEffect, useRef, useState } from "react";
import {
  Check,
  CircleCheck,
  CircleX,
  Copy,
  CornerDownLeft,
  HardDrive,
  History,
  Search,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { historyLimit, safeCommand, type CommandRecord } from "./model";

const scopes = { session: "本次会话", host: "这台主机", shell: "Shell 历史" };
type Scope = keyof typeof scopes;
const sources = { manual: "手动", assistant: "AI 建议", book: "手册" };
const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
function timestamp(time: number) {
  const when = new Date(time);
  const clock = timeFormat.format(when);
  if (when.toDateString() === new Date().toDateString()) return clock;
  return when.toLocaleDateString("zh-CN") + " " + clock;
}

export type HistoryContext = {
  sessionId: string;
  hostName: string;
  records: CommandRecord[];
  persistent: boolean;
  clear: () => boolean | Promise<boolean>;
};
type Props = HistoryContext & {
  shell: string[];
  live?: { collect?:()=>void; entries: { command: string; index: number }[]; notice: string; enable?: () => void; enableLabel?: string };
  hasDraft: boolean;
  onFill: (command: string) => void;
  onClose: () => void;
};

export function CommandHistory({
  sessionId,
  records,
  persistent,
  clear,
  hostName,
  shell,
  live,
  hasDraft,
  onFill,
  onClose,
}: Props) {
  const [scope, setScope] = useState<Scope>("session");
  const [query, search] = useState("");
  const [confirm, request] = useState<{ type: "clear" } | { type: "replace"; command: string }>();
  const [failure, report] = useState(false);
  const [copied, mark] = useState<number>();
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const local = scope !== "shell";
  const rows: { command: string; record?: CommandRecord; index?: number }[] = local
    ? records
        .filter((r) => scope === "host" || r.session === sessionId)
        .map((record) => ({ record, command: record.command }))
    : live?.entries ?? shell.map((command, i) => ({ command: safeCommand(command), index: i + 1 })).reverse();
  const needle = query.trim().toLowerCase();
  const matches = rows.filter(({ command, record }) =>
    [command, record?.cwd, record && sources[record.source]].join(" ").toLowerCase().includes(needle),
  );
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
    mark(undefined);
  }, [scope, query]);
  useEffect(() => {
    if (copied === undefined) return;
    const timer = setTimeout(() => mark(undefined), 1400);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    function outside(e: PointerEvent) {
      if (!panel.current?.contains(e.target as Node)) onClose();
    }
    function escape(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.isComposing) return;
      // WebKit can deliver a second Escape to the newly focused xterm.
      // Readline then interprets the next letter as an Alt shortcut.
      e.preventDefault();
      e.stopImmediatePropagation();
      if (confirm) {
        request(undefined);
        input.current?.focus();
      } else onClose();
    }
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", escape, true);
    };
  }, [onClose, confirm]);
  function changeScope(value: Scope) {
    setScope(value);
    report(false);
    request(undefined);
    input.current?.focus();
  }
  function fill(command: string) {
    if (hasDraft) request({ type: "replace", command });
    else onFill(command);
  }
  async function copy(command: string, index: number) {
    try {
      await navigator.clipboard.writeText(command);
      mark(index);
    } catch {
      window.prompt("复制命令", command);
    }
  }
  return (
    <div className="command-history" role="dialog" aria-label={"命令历史 · " + hostName} ref={panel}>
      <header>
        <History />
        <h2>命令历史</h2>
        <span title={hostName}>{hostName}</span>
        {live?.collect && <button className="collect-commands" onClick={live.collect}>整理为手册</button>}
        <button className="icon-btn" title="关闭历史" onClick={onClose}>
          <X />
        </button>
      </header>
      <div className="history-scopes" role="group" aria-label="历史范围">
        {(Object.keys(scopes) as Scope[]).map((s) => (
          <button key={s} aria-pressed={scope === s} onClick={() => changeScope(s)}>
            {scopes[s]}
          </button>
        ))}
      </div>
      <div className="history-search">
        <Search />
        <input
          ref={input}
          autoFocus={window.innerWidth > 760}
          aria-label="搜索历史命令"
          placeholder="搜索历史命令"
          value={query}
          onChange={(e) => {
            search(e.target.value);
            request(undefined);
          }}
        />
        {query && (
          <button
            title="清除筛选"
            onClick={() => {
              search("");
              input.current?.focus();
            }}
          >
            <X />
          </button>
        )}
        <small>{matches.length} 条</small>
      </div>
      <div className="history-list" ref={list}>
        {matches.map(({ record, command, index }, i) => {
          const masked = command.endsWith("…");
          return (
            <div className="history-row" key={i}>
              {record ? (
                record.failed ? (
                  <CircleX className="error" aria-label="执行失败" />
                ) : (
                  <CircleCheck className="success" aria-label="执行成功" />
                )
              ) : (
                <small>#{index}</small>
              )}
              <div className="history-content">
                <code>
                  <CommandText text={command} />
                </code>
                {(record || masked) && (
                  <div className="history-meta">
                    {record && (
                      <>
                        <time dateTime={new Date(record.time).toISOString()}>
                          {timestamp(record.time)}
                        </time>
                        <span>{record.cwd}</span>
                        <span className={record.source === "assistant" ? "ai-source" : ""}>
                          {sources[record.source]}
                        </span>
                        {scope === "host" && (
                          <span>
                            {!record.session
                              ? "以往会话"
                              : record.session === sessionId
                                ? "本次会话"
                                : "其他会话"}
                          </span>
                        )}
                        {record.code !== undefined ? <span className={record.failed ? "error" : ""}>退出码 {record.code}</span>
                          : record.failed && <span className="error">失败</span>}
                      </>
                    )}
                    {masked && <span>已隐藏敏感或未知内容</span>}
                  </div>
                )}
              </div>
              {!masked && (
                <div className="history-actions">
                  <button
                    className="icon-btn"
                    title={copied === i ? "已复制" : "复制命令"}
                    onClick={() => copy(command, i)}
                  >
                    {copied === i ? <Check className="success" /> : <Copy />}
                  </button>
                  <button
                    className="icon-btn"
                    aria-label="填入终端"
                    title="填入终端，回车才会执行"
                    onClick={() => fill(command)}
                  >
                    <CornerDownLeft />
                  </button>
                </div>
              )}
            </div>
          );
        })}
        {!matches.length && (
          <div className="history-empty">
            <span>
              {needle
                ? "没有匹配的命令"
                : scope === "session"
                  ? "本次会话还没有执行记录"
                  : local
                    ? "这台主机还没有本机记录"
                    : "当前 Shell 暂无历史"}
            </span>
            {!needle &&
              scope === "session" &&
              (records.length ? (
                <button onClick={() => changeScope("host")}>
                  查看这台主机的 {records.length} 条记录
                </button>
              ) : (
                shell.length > 0 && (
                  <button onClick={() => changeScope("shell")}>
                    查看 Shell 中的 {shell.length} 条命令
                  </button>
                )
              ))}
          </div>
        )}
      </div>
      {confirm ? (
        <div className="history-confirm">
          <p>
            {confirm.type === "clear"
              ? "清空这台主机的本机记录？Shell 历史和任务记录会保留。"
              : "替换还未提交的输入？"}
          </p>
          {confirm.type === "replace" && (
            <code>
              <CommandText text={confirm.command} />
            </code>
          )}
          <div>
            <button className="secondary" onClick={() => request(undefined)}>
              取消
            </button>
            <button
              className="primary"
              onClick={() => {
                if (confirm.type === "replace") onFill(confirm.command);
                else {
                  void Promise.resolve(clear()).then((ok) => report(!ok));
                  request(undefined);
                  search("");
                }
              }}
            >
              {confirm.type === "clear" ? "确认清空" : "替换输入"}
            </button>
          </div>
        </div>
      ) : (
        <footer>
          {local ? <HardDrive /> : <Terminal />}
          <span>
            {failure
              ? "无法清除本机存储，请检查存储权限"
              : live?.notice ? live.notice
              : !local
                ? live ? "本次 Shell 新增的已筛选记录，未读取旧历史文件" : "模拟 Shell 的 history，未导入本机记录"
                : persistent
                  ? "本机记录 · 每台主机保留 " + historyLimit + " 条"
                  : "仅本次打开期间保留"}
          </span>
          {scope === "session" && live?.enable && (
            <button onClick={live.enable}>{live.enableLabel ?? "启用本次历史"}</button>
          )}
          {scope === "host" && records.length > 0 && (
            <button title="清空这台主机的本机记录" onClick={() => request({ type: "clear" })}>
              <Trash2 />
              清空
            </button>
          )}
        </footer>
      )}
    </div>
  );
}
