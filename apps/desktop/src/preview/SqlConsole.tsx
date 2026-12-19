import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { CircleAlert, LoaderCircle, Play, RotateCcw, Square, Table2 } from "lucide-react";
import QueryWorker from "./query.worker?worker";
import { maxSqlLength, type QueryOutcome, type QueryRequest } from "./query";
import { DataGrid } from "./DataGrid";
import { DatabaseDivider } from "./DatabaseDivider";

export type Worksheet = {
  text: string;
  result?: { source: string; selection: boolean; duration: number; outcome: QueryOutcome };
};

const keywords = new Set(
  "select from left right inner join outer on with where and or not is null case when then else end distinct as order by group having asc desc union all limit offset in like between true false insert into update delete set create alter drop table index view values explain show describe returning primary key default".split(
    " ",
  ),
);
const functions = new Set("sum count avg min max coalesce round length cast".split(" "));
function highlight(text: string) {
  const parts: ReactNode[] = [];
  const tokens =
    /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\b[a-z_]\w*\b|\b\d+(?:\.\d+)?\b/gi;
  let start = 0;
  for (const token of text.matchAll(tokens)) {
    const word = token[0].toLowerCase();
    const kind = keywords.has(word)
      ? "keyword"
      : functions.has(word)
        ? "function"
        : /^\d/.test(word)
          ? "number"
          : /^['"`]/.test(word)
            ? "string"
            : /^(--|\/\*)/.test(word)
              ? "comment"
              : "";
    if (kind) {
      parts.push(
        text.slice(start, token.index),
        <span key={token.index} className={"sql-" + kind}>
          {token[0]}
        </span>,
      );
      start = token.index + token[0].length;
    }
  }
  parts.push(text.slice(start), "\n");
  return parts;
}

export function SqlConsole({
  engine,
  database,
  example,
  sheet,
  change,
}: Omit<QueryRequest, "sql"> & {
  example: string;
  sheet: Worksheet;
  change: (next: Worksheet) => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [selection, select] = useState(false);
  const [busy, setBusy] = useState(false);
  const cancel = useRef<(() => void) | undefined>(undefined);
  const { text, result } = sheet;
  useEffect(() => () => cancel.current?.(), []);

  function run() {
    if (busy || !input.current) return;
    const { selectionStart, selectionEnd } = input.current;
    const selected = text.slice(selectionStart, selectionEnd).trim();
    const start = performance.now();
    const done = (outcome: QueryOutcome) => {
      cancel.current?.();
      setBusy(false);
      change({
        text,
        result: {
          source: text,
          selection: !!selected,
          duration: Math.round(performance.now() - start),
          outcome,
        },
      });
    };
    try {
      const worker = new QueryWorker();
      const timer = window.setTimeout(() => done({ error: "查询已超时，请减少查询范围。" }), 4000);
      cancel.current = () => {
        clearTimeout(timer);
        worker.terminate();
        cancel.current = undefined;
      };
      worker.onmessage = (e: MessageEvent<QueryOutcome>) => done(e.data);
      worker.onerror = () => done({ error: "查询未能完成，请检查浏览器支持和查询范围。" });
      worker.postMessage({ engine, database, sql: selected || text } satisfies QueryRequest);
      setBusy(true);
    } catch {
      done({ error: "无法启动本地查询，请使用支持 Web Worker 的浏览器。" });
    }
  }
  const changed = result && text !== result.source;
  const caption = changed ? "上次结果" : result?.selection ? "选区结果" : "查询结果";
  return (
    <div className="sql-console">
      <div className="sql-actions">
        {busy ? (
          <button
            className="secondary"
            onClick={() => {
              cancel.current?.();
              setBusy(false);
            }}
          >
            <Square />
            停止
          </button>
        ) : (
          <button
            className="primary"
            onClick={run}
            disabled={!text.trim()}
            title="运行 SQL（Ctrl / ⌘ Enter）"
          >
            <Play fill="currentColor" />
            {selection ? "运行选区" : "运行"}
          </button>
        )}
        <kbd>Ctrl / ⌘ Enter</kbd>
        <div className="spacer" />
        <span>SQLite · 只读示例</span>
        <button
          className="sql-reset"
          title="恢复当前表的示例 SQL"
          disabled={busy || text === example}
          onClick={() => {
            change({ text: example });
            select(false);
            input.current?.focus();
          }}
        >
          <RotateCcw />
          恢复示例
        </button>
      </div>
      <div className="sql-body">
        <SqlEditor
          input={input}
          text={text}
          busy={busy}
          select={select}
          change={(next) => change({ ...sheet, text: next })}
          run={run}
        />
        {busy ? (
          <p className="db-empty" role="status">
            <LoaderCircle className="model-spin" />
            正在查询…
          </p>
        ) : !result ? (
          <p className="db-empty">
            <Table2 />
            点击“运行”查看查询结果，可选中一条 SQL 单独运行。
          </p>
        ) : "error" in result.outcome ? (
          <div role="alert" className="sql-error">
            <CircleAlert />
            <div>
              <b>{changed ? "上次查询失败" : "查询失败"}</b>
              <p>{result.outcome.error}</p>
            </div>
          </div>
        ) : (
          <DataGrid
            data={result.outcome.data}
            label="查询结果"
            truncated={result.outcome.data.truncated}
            caption={`${caption} · ${result.duration} ms`}
          />
        )}
      </div>
    </div>
  );
}

export function SqlEditor({
  input,
  text,
  busy,
  select,
  change,
  run,
  limit = maxSqlLength,
  placeholder = "输入 SELECT 查询…",
}: {
  input: RefObject<HTMLTextAreaElement | null>;
  text: string;
  busy: boolean;
  select: (selected: boolean) => void;
  change: (text: string) => void;
  run: () => void;
  limit?: number;
  placeholder?: string;
}) {
  const paint = useRef<HTMLPreElement>(null);
  const gutter = useRef<HTMLPreElement>(null);
  const [height, setHeight] = useState(182);
  return (
    <div className="sql-editor" style={{ height }}>
      <pre ref={gutter} className="sql-lines" aria-hidden>
        {text
          .split("\n")
          .map((_, i) => i + 1)
          .join("\n")}
      </pre>
      <div className="sql-source">
        <pre aria-hidden ref={paint}>
          {highlight(text)}
        </pre>
        <textarea
          autoFocus
          aria-label="SQL 编辑器"
          ref={input}
          value={text}
          maxLength={limit}
          readOnly={busy}
          wrap="off"
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          placeholder={placeholder}
          onSelect={(e) => select(e.currentTarget.selectionStart !== e.currentTarget.selectionEnd)}
          onScroll={(e) => {
            const { scrollTop, scrollLeft } = e.currentTarget;
            paint.current!.scrollTop = scrollTop;
            paint.current!.scrollLeft = scrollLeft;
            gutter.current!.scrollTop = scrollTop;
          }}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              run();
            }
          }}
        />
      </div>
      <DatabaseDivider
        label="调整编辑器高度"
        size={height}
        resize={setHeight}
        initial={182}
        min={78}
        max={600}
      />
    </div>
  );
}
