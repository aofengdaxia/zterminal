import { CommandText } from "./CommandText";
import { memo, useEffect, useLayoutEffect, useState, useRef } from "react";
import { History, Search, X } from "lucide-react";
import {
  hostname,
  systems,
  commands,
  containers,
  type Host,
  type Session,
  type Entry,
  type Book,
} from "./model";
import { Distro } from "./Visuals";
import { interpret } from "./input";
import { CommandHistory, type HistoryContext } from "./CommandHistory";
import { InlineReply } from "./Assistant";
import { AccessLog, ProcessSnapshot } from "./Monitor";

function Prompt({ host, cwd, mark }: { host: Host; cwd: string; mark?: React.ReactNode }) {
  return (
    <span className="prompt">
      <b>
        {host.user}@{hostname(host)}
      </b>
      <span>:</span>
      <em>{cwd}</em>
      {mark ?? <span>{host.id === "local" ? "%" : "$"}</span>}{" "}
    </span>
  );
}
function SystemInfo({ host }: { host: Host }) {
  const local = host.id === "local";
  return (
    <div className="fetch">
      <div className="big-brand">
        <Distro host={host} size={164} large />
      </div>
      <div className="specs">
        <b className="fetch-title">
          {host.user}
          <i>@</i>
          {hostname(host)}
        </b>
        <div className="dashes">{"-".repeat(host.user.length + hostname(host).length + 1)}</div>
        <div>
          <b>OS</b> {systems[host.os]} {local ? "arm64" : "x86_64"}
        </div>
        <div>
          <b>Kernel</b> {local ? "Darwin 24.3.0" : "6.8.0-55-generic"}
        </div>
        <div>
          <b>Uptime</b> 18 days, 6 hours, 32 mins
        </div>
        <div>
          <b>Shell</b> {local ? "zsh 5.9" : "bash 5.2.21"}
        </div>
        <div>
          <b>CPU</b> {local ? "Apple M3 (8)" : "Intel Xeon (4) @ 2.50GHz"}
        </div>
        <div>
          <b>Memory</b> {Math.round((host.memory * 8192) / 100)} MiB / 8192 MiB
        </div>
        <div className="palette">
          {["#475264", "#fc6b7e", "#5addaa", "#f5ca76", "#609ef9", "#aa85f9", "#64d5ed", "#e3e7f0"].map(
            (c) => (
              <span key={c} style={{ background: c }} />
            ),
          )}
        </div>
      </div>
    </div>
  );
}
const Result = memo(function Result({ line, host }: { line: Entry; host: Host }) {
  if (!line.error && line.command === "htop") return <ProcessSnapshot host={host} />;
  if (!line.error && line.command.startsWith("tail ")) return <AccessLog />;
  if (/^(fastfetch|neofetch)\b/.test(line.command)) return <SystemInfo host={host} />;
  if (/^docker\s+ps\b/.test(line.command))
    return (
      <div className="containers">
        {[["NAMES", "IMAGE", "STATUS", "PORTS"], ...containers].flatMap((row, i) =>
          row.map((text, j) => (
            <span key={i + ":" + j} data-col={j} className={!i ? "heading" : ""}>
              {text}
            </span>
          )),
        )}
      </div>
    );
  if (line.command === "history" && line.output) {
    return (
      <pre className="command-result">
        {line.output.split("\n").map((row, index) => {
          const number = row.match(/^ *\d+  /)?.[0] ?? "";
          return (
            <span key={index}>
              {index > 0 && "\n"}
              {number}
              <CommandText text={row.slice(number.length)} />
            </span>
          );
        })}
      </pre>
    );
  }
  return line.output ? (
    <pre className={line.error ? "error" : "command-result"}>{line.output}</pre>
  ) : null;
});

export function Terminal({
  host,
  session,
  historyContext,
  patch,
  execute,
  ask,
  review,
  openBook,
  search,
  onCloseSearch,
  focus,
}: {
  host: Host;
  session: Session;
  historyContext: HistoryContext;
  patch: (update: Partial<Session>) => void;
  execute: (cmd: string) => void;
  ask: (question: string) => void;
  review: (cmd: string) => void;
  openBook: (book: Book) => void;
  search: boolean;
  onCloseSearch: () => void;
  focus: number;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const prefix = useRef<HTMLSpanElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [pointer, setPointer] = useState(-1);
  const pending = useRef<Pick<Session, "draft" | "mode" | "inserted">>({ draft: "" });
  const [query, setQuery] = useState("");
  const [browsing, browse] = useState(false);
  const [composing, setComposing] = useState(false);
  function closeHistory() {
    browse(false);
    if (window.innerWidth > 760) focusInput();
  }
  useEffect(() => {
    if (focus < 0 || search) browse(false);
  }, [focus, search]);
  const { entries, history, draft, reply, mode = "auto" } = session;
  const { text, route } = interpret(draft, mode);
  const askMode = mode === "ask" || (!!draft.trim() && route === "ask");
  const visible = search
    ? entries.filter((e) => (e.command + " " + e.output).toLowerCase().includes(query.toLowerCase()))
    : entries;
  const focusInput = () => input.current?.focus({ preventScroll: true });
  function fit() {
    const field = input.current!,
      hostLine = prefix.current!;
    if (!field.clientWidth) return;
    const indent = Math.ceil(hostLine.getBoundingClientRect().width);
    const separate = indent > field.clientWidth - 56;
    field.parentElement!.style.setProperty("--indent", separate ? "0px" : indent + "px");
    field.parentElement!.classList.toggle("wrapped", separate);
    field.style.height = "0";
    field.style.height = field.scrollHeight + "px";
  }
  useLayoutEffect(() => {
    const el = container.current!;
    const observer = new ResizeObserver(() => {
      fit();
      if (el.clientHeight && atBottom.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    observer.observe(prefix.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    fit();
    const el = container.current!;
    el.scrollTop = el.scrollHeight;
    atBottom.current = true;
  }, [draft, entries, reply, search, mode]);
  useEffect(() => {
    setPointer(-1);
  }, [entries]);
  useEffect(() => {
    if (!search && !browsing && focus >= 0 && window.innerWidth > 760) focusInput();
  }, [focus, search]);

  function submit(forceCommand = false) {
    if (!draft.trim()) return;
    setPointer(-1);
    if (forceCommand || route === "command") execute(draft.trim());
    else ask(text);
    focusInput();
  }
  function toggle() {
    patch({ mode: askMode ? "command" : "ask" });
    focusInput();
  }
  return (
    <>
      {!browsing && (
        <button
          className="icon-btn history-trigger"
          title="命令历史"
          aria-label="命令历史"
          aria-haspopup="dialog"
          onClick={() => {
            if (search) onCloseSearch();
            browse(true);
          }}
        >
          <History />
        </button>
      )}
      {browsing && (
        <CommandHistory
          {...historyContext}
          shell={history}
          hasDraft={!!draft}
          onClose={closeHistory}
          onFill={(command) => {
            setPointer(-1);
            patch({ draft: command, mode: "auto", reply: undefined, inserted: undefined });
            browse(false);
            focusInput();
          }}
        />
      )}
      {search && (
        <div className="findbar">
          <Search />
          <input
            autoFocus
            placeholder="搜索终端输出"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span>{visible.length} 条</span>
          <button className="icon-btn" onClick={onCloseSearch} title="关闭搜索">
            <X />
          </button>
        </div>
      )}
      <div
        className="terminal"
        ref={container}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.clientHeight) atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
        }}
        onClick={(e) => {
          if (!(e.target as HTMLElement).closest("button,textarea") && !window.getSelection()?.toString())
            focusInput();
        }}
      >
        {visible.map((entry, i) => (
          <div key={i} className="entry">
            <div>
              <Prompt host={host} cwd={entry.cwd} />
              <CommandText text={entry.command} />
            </div>
            <Result host={host} line={entry} />
          </div>
        ))}
        {reply && !search && (
          <InlineReply
            key={reply.text}
            reply={reply}
            hostName={host.name}
            dismiss={() => {
              patch({ reply: undefined });
              focusInput();
            }}
            insert={(cmd) => {
              patch({ draft: cmd, inserted: cmd, mode: "command", reply: undefined });
              focusInput();
            }}
            review={review}
            openBook={openBook}
          />
        )}
        <div className={"live-line" + (askMode ? " asking" : "") + (!draft ? " empty" : "")}>
          <span className="prefix" ref={prefix}>
            <Prompt
              host={host}
              cwd={session.cwd}
              mark={
                <button
                  className="prompt-mark"
                  type="button"
                  title={askMode ? "当前为 AI 提问，点击切换为命令" : "当前为命令，点击切换为 AI 提问"}
                  aria-label={askMode ? "切换为命令" : "切换为 AI 提问"}
                  onClick={toggle}
                >
                  {askMode ? "✦" : host.id === "local" ? "%" : "$"}
                </button>
              }
            />
          </span>
          {!askMode && !composing && draft && (
            <div className="live-highlight" aria-hidden="true">
              <CommandText text={draft} />
            </div>
          )}
          <textarea
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-label="命令或提问"
            rows={1}
            ref={input}
            value={draft}
            enterKeyHint="enter"
            onChange={(e) => {
              const value = e.target.value.replace(/[\r\n]+/g, " ");
              patch({
                draft: value,
                mode: pointer >= 0 || session.inserted ? "auto" : mode,
                inserted: undefined,
              });
              setPointer(-1);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                submit(e.ctrlKey || e.metaKey);
                return;
              }
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                const i = Math.max(
                  -1,
                  Math.min(history.length - 1, pointer + (e.key === "ArrowUp" ? 1 : -1)),
                );
                if (i === pointer) return;
                if (pointer === -1) pending.current = { draft, mode, inserted: session.inserted };
                setPointer(i);
                if (i < 0) patch(pending.current);
                else
                  patch({
                    draft: history.at(-1 - i)!,
                    mode: "command",
                    reply: undefined,
                    inserted: undefined,
                  });
              } else if (e.key === "Tab" && draft && mode !== "ask") {
                const match = commands.find((cmd) => cmd.startsWith(draft));
                if (match) {
                  e.preventDefault();
                  patch({ draft: match, inserted: undefined });
                }
              } else if (e.key === "Escape" && (reply || mode !== "auto")) {
                e.stopPropagation();
                patch({ mode: "auto", reply: undefined });
              } else if (e.ctrlKey && e.key.toLowerCase() === "l") {
                e.preventDefault();
                execute("clear");
              } else if (
                e.ctrlKey &&
                e.key.toLowerCase() === "c" &&
                input.current?.selectionStart === input.current?.selectionEnd &&
                !window.getSelection()?.toString()
              ) {
                setPointer(-1);
                patch({ draft: "", mode: "auto", reply: undefined, inserted: undefined });
              }
            }}
          />
        </div>
      </div>
    </>
  );
}
