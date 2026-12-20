import { useEffect, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Columns3,
  Database,
  Download,
  Eye,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  LockKeyholeOpen,
  PanelLeft,
  Play,
  Power,
  RefreshCw,
  Square,
  SquareTerminal,
  Table2,
  X,
} from "lucide-react";
import { DatabaseDivider } from "../preview/DatabaseDivider";
import { useCloseWarning } from "../CloseGuard";
import { DataGrid, Filter } from "../preview/DataGrid";
import { SqlEditor } from "../preview/SqlConsole";
import { ConnectForm } from "./ConnectForm";
import { Review, Structure, TableView, startPage } from "./TableView";
import {
  closeSession,
  engines,
  errorText,
  request,
  type Catalog,
  type Connect,
  type Data,
  type Edit,
  type Job,
  type Page,
  type Query,
  type Relation,
  type Session,
  type Table,
} from "./client";
import "./live.css";

export function LiveDatabase() {
  const [session, set] = useState<Session>();
  const active = useRef(true);
  const id = useRef<string | undefined>(undefined);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (id.current) closeSession(id.current);
    };
  }, []);
  async function connect(action: Connect) {
    const opened = await request<Session>(action);
    if (!active.current) return closeSession(opened.id);
    id.current = opened.id;
    set(opened);
  }
  if (!session) return <ConnectForm connect={connect} />;
  return (
    <Workbench
      session={session}
      disconnect={() => {
        closeSession(session.id);
        id.current = undefined;
        set(undefined);
      }}
    />
  );
}

type Sheet = Query & { source: string; time: number; selection: boolean };
type Mode = "data" | "structure" | "sql";
const same = (a: Table, b?: Table) => a.name === b?.name && a.schema === b.schema;

function Workbench({ session, disconnect }: { session: Session; disconnect: () => void }) {
  const { id, profile } = session;
  const [database, setDatabase] = useState(profile.database);
  const [catalog, setCatalog] = useState(session.catalog);
  const [term, filter] = useState("");
  const [write, setWrite] = useState(false);
  const [mode, switchMode] = useState<Mode>("data");
  const [table, setTable] = useState<Table>();
  const [data, setData] = useState<Data>();
  const [page, setPage] = useState(startPage);
  const [version, renew] = useState(0);
  const [edits, change] = useState<Edit[]>([]);
  const [review, showReview] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, message] = useState("");
  const [text, setText] = useState("");
  const [selected, select] = useState(false);
  const [result, setResult] = useState<Sheet>();
  const [width, resize] = useState(244);
  const [collapsed, collapse] = useState(false);
  const [compact, setCompact] = useState(false);
  const [overlay, show] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const pending = !!edits.length;
  const locked = !!busy || pending;
  const opened = compact ? overlay : !collapsed;
  const sessionName = profile.user + "@" + profile.host + ":" + profile.port;
  const target = profile.name + " · " + sessionName + " / " + database;
  const relation = table && mode !== "sql" ? table.schema + "." + table.name : "";
  const destination = relation ? target + " · " + relation : target;
  useCloseWarning(busy
    ? destination + " " + busy + "。关闭可能中断操作，已发出的写入请核对结果。"
    : pending ? destination + " 有 " + edits.length + " 行待提交。关闭将丢弃这些更改，不会自动提交。" : undefined);
  useCloseWarning(!busy && text.trim() && (result?.source !== text || result.selection)
    ? target + " 中的 SQL 草稿尚未保存，关闭将丢弃草稿。" : undefined);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (!entry.contentRect.width) return;
      setCompact(entry.contentRect.width < 750);
      show(false);
    });
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, []);

  async function perform(label: string, fn: () => Promise<void>) {
    if (busy) return;
    setBusy(label);
    setError("");
    message("");
    try {
      await fn();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy("");
    }
  }
  function run<T>(job: Job, db = database) {
    return request<T>({ op: "run", id, database: db, job });
  }
  function toggleWrite() {
    void perform("等待确认", async () => {
      await request({ op: "write", id, database, enable: !write });
      setWrite(!write);
    });
  }
  async function refresh(db = database) {
    const next = await run<Catalog>({ kind: "catalog" }, db);
    setCatalog(next);
    if (db !== database) {
      setDatabase(db);
      setWrite(false);
      setText("");
      select(false);
      setResult(undefined);
      filter("");
      switchMode("data");
      setTable(undefined);
      setData(undefined);
    } else if (!next.relations.some((r) => same(r, table))) {
      setTable(undefined);
      setData(undefined);
    }
  }
  async function fetchPage(target: Table, next: Page) {
    const data = await run<Data>({ kind: "data", table: target, page: next });
    setTable(target);
    setPage(next);
    setData(data);
    renew((v) => v + 1);
  }
  function openTable({ schema, name }: Relation) {
    show(false);
    void perform("正在读取数据", async () => {
      await fetchPage({ schema, name }, startPage);
      switchMode(mode === "structure" ? "structure" : "data");
    });
  }
  function reload(next: Page) {
    if (table) void perform("正在读取数据", () => fetchPage(table, next));
  }
  function files(kind: "backup" | "restore" | "export" | "import" | "export_result") {
    let job: Job;
    if (kind === "import" || kind === "export") {
      if (!table) return;
      job = { kind, table };
    } else if (kind === "export_result") {
      if (!result) return;
      job = { kind, token: result.token };
    } else job = { kind };
    void perform(
      {
        backup: "正在备份",
        restore: "正在恢复",
        export: "正在导出",
        import: "正在导入",
        export_result: "正在导出",
      }[kind],
      async () => {
        const response = await run<{ message: string }>(job);
        message(response.message);
        if (kind === "restore") await refresh();
        if (kind === "import" && table) {
          setData(undefined);
          await fetchPage(table, startPage);
        }
      },
    );
  }
  function submit() {
    if (!data || !table) return;
    showReview(false);
    void perform("正在提交", async () => {
      const response = await run<{ message: string }>({
        kind: "apply",
        table,
        fields: data.schema.fields.map((f) => f.name),
        edits,
      });
      message(response.message);
      change([]);
      setData(undefined);
      await fetchPage(table, page);
    });
  }
  function sql() {
    if (!input.current || locked) return;
    const { selectionStart, selectionEnd } = input.current;
    const selection = text.slice(selectionStart, selectionEnd).trim();
    if (selectionStart !== selectionEnd && !selection) {
      setError("选区为空，请选中一条完整的 SQL。");
      return;
    }
    const statement = selection || text.trim();
    if (!statement) return;
    void perform("正在执行 SQL", async () => {
      const start = performance.now();
      setResult(undefined);
      const response = await run<Query>({ kind: "sql", text: statement, write });
      setResult({
        ...response,
        source: text,
        time: Math.round(performance.now() - start),
        selection: !!selection,
      });
      if (write) {
        setData(undefined);
        await refresh();
      }
    });
  }
  function view(next: Mode) {
    switchMode(next);
    if (next !== "sql" && table && !data) reload(page);
    if (next === "sql") select(false);
  }
  const grouped = new Map<string, Relation[]>();
  for (const r of catalog.relations) {
    if (!(r.schema + "." + r.name).toLowerCase().includes(term.trim().toLowerCase())) continue;
    if (!grouped.has(r.schema)) grouped.set(r.schema, []);
    grouped.get(r.schema)!.push(r);
  }
  const query = data ? "SELECT * FROM " + data.schema.qualified + " LIMIT 100;" : "SELECT 1;";
  return (
    <div
      className={"database db-live" + (compact ? " compact" : "")}
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape" && overlay) show(false);
      }}
    >
      {opened && compact && (
        <button className="db-shade" aria-label="收起对象树" onClick={() => show(false)} />
      )}
      <aside hidden={!opened} className="db-explorer" style={{ width }} aria-label="数据库对象">
        <div className="db-heading">
          <Database />
          <strong title={target}>{profile.name}</strong>
          <div className="spacer" />
          <button
            className="icon-btn"
            title="刷新对象树"
            disabled={locked}
            onClick={() => perform("正在读取数据库", () => refresh())}
          >
            <RefreshCw />
          </button>
          <button className="icon-btn" title="断开连接" disabled={locked} onClick={disconnect}>
            <Power />
          </button>
        </div>
        <div className="db-server-info">
          <span>
            {engines[profile.engine]} · {profile.tunnel ? "SSH 隧道" : profile.custom_ca ? "TLS · 自定义 CA" : profile.tls ? "TLS" : "未加密"}
          </span>
          <small title={sessionName}>{sessionName}</small>
          <label className="db-engine">
            <Database className="db-catalog" />
            <select
              aria-label="切换数据库"
              disabled={locked}
              value={database}
              onChange={(e) => {
                const db = e.target.value;
                void perform("正在切换数据库", () => refresh(db));
              }}
            >
              {[...new Set([database, ...catalog.databases])].map((db) => (
                <option key={db}>{db}</option>
              ))}
            </select>
            <ChevronDown />
          </label>
        </div>
        <Filter label="查找表或视图" value={term} change={filter} />
        <div className="db-tree">
          {Array.from(grouped, ([schema, items]) => (
            <details key={schema} open>
              <summary>
                <span>{schema}</span>
                <small>{items.length}</small>
              </summary>
              {items.map((r) => {
                const active = same(r, table);
                const Icon = r.view ? Eye : Table2;
                return (
                  <div key={r.name}>
                    <div className={"db-object" + (active ? " chosen" : "")}>
                      <button
                        className="db-name"
                        title={r.name}
                        disabled={locked}
                        onClick={() => openTable(r)}
                      >
                        <Icon className={r.view ? "db-view-icon" : "db-table-icon"} />
                        <span>{r.name}</span>
                      </button>
                    </div>
                    {active && data && (
                      <div className="db-columns">
                        {data.schema.fields.map((f) => (
                          <div key={f.name} title={f.name + " · " + f.kind}>
                            {f.primary ? <KeyRound className="db-key" /> : <Columns3 />}
                            <span>{f.name}</span>
                            <small>{f.kind}</small>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </details>
          ))}
          {!grouped.size && <p>{term ? "没有匹配的对象" : "没有可见的表或视图"}</p>}
          {catalog.more && <p>对象太多，仅列出部分结果。</p>}
        </div>
        {!compact && (
          <DatabaseDivider
            vertical
            label="调整对象树宽度"
            size={width}
            resize={resize}
            initial={244}
            min={180}
            max={500}
          />
        )}
      </aside>
      <div className="db-main">
        <header className="db-heading">
          <button
            className="icon-btn db-toggle"
            title="切换对象树"
            onClick={() => (compact ? show(!opened) : collapse(opened))}
          >
            <PanelLeft />
          </button>
          <div className="db-identity" aria-label="当前数据库连接" role="group" title={destination}>
            <div>
              <strong title={profile.name}>{profile.name}</strong>
              <ChevronRight />
              <b title={database}>{database}</b>
              {relation && <><ChevronRight /><span title={relation}>{relation}</span></>}
            </div>
            <small title={sessionName}>{sessionName}</small>
          </div>
          <div className="db-modes">
            <button aria-pressed={mode === "data"} disabled={locked} onClick={() => view("data")}>
              <Table2 />
              数据
            </button>
            <button
              aria-pressed={mode === "structure"}
              disabled={locked || !table}
              onClick={() => view("structure")}
            >
              <Columns3 />
              结构
            </button>
            <button aria-pressed={mode === "sql"} disabled={locked} onClick={() => view("sql")}>
              <SquareTerminal />
              SQL
            </button>
          </div>
        </header>
        <div className="db-operations">
          <button
            className={write ? "writing" : "reading"}
            disabled={locked}
            onClick={toggleWrite}
            title={write ? "恢复只读" : "开启写入"}
          >
            {write ? <LockKeyholeOpen /> : <LockKeyhole />}
            {write ? "已开启写入" : "只读 · 开启写入"}
          </button>
          <div className="spacer" />
          <button disabled={locked} title="备份当前数据库" onClick={() => files("backup")}>
            <Archive />
            备份
          </button>
          <button
            disabled={locked || !write || !!catalog.relations.length}
            title={catalog.relations.length ? "请切换到空数据库后恢复" : "开启写入后恢复到空库"}
            onClick={() => files("restore")}
          >
            <ArchiveRestore />
            恢复
          </button>
        </div>
        {busy && (
          <div className="db-message" role="status">
            <LoaderCircle className="model-spin" />
            {busy}…
            <div className="spacer" />
            {busy !== "等待确认" && (
              <button onClick={() => request({ op: "stop", id }).catch((e) => setError(errorText(e)))}>
                <Square />
                停止
              </button>
            )}
          </div>
        )}
        {!busy && (notice || error) && (
          <div className="db-message" role={error ? "alert" : "status"}>
            {[notice, error].filter(Boolean).join(" ")}
            <div className="spacer" />
            <button
              className="icon-btn"
              title="关闭提示"
              onClick={() => {
                message("");
                setError("");
              }}
            >
              <X />
            </button>
          </div>
        )}
        <div className="db-content">
          {mode === "sql" ? (
            <div className="sql-console">
              <div className="sql-actions">
                <button
                  className="primary"
                  disabled={locked || !text.trim()}
                  onClick={sql}
                  title="运行 SQL（Ctrl / ⌘ Enter）"
                >
                  <Play fill="currentColor" />
                  {selected ? "运行选区" : "运行"}
                </button>
                <kbd>Ctrl / ⌘ Enter</kbd>
                {!text.trim() && (
                  <button
                    disabled={locked}
                    onClick={() => {
                      setText(query);
                      input.current?.focus();
                    }}
                  >
                    填入查询
                  </button>
                )}
                <div className="spacer" />
                <button
                  disabled={locked || !result?.grid.rows.length || result.grid.binary}
                  onClick={() => files("export_result")}
                  title="仅导出已返回的查询结果"
                >
                  <Download />
                  导出结果
                </button>
              </div>
              <div className="sql-body">
                <SqlEditor
                  input={input}
                  text={text}
                  busy={!!busy}
                  select={select}
                  change={setText}
                  run={sql}
                  limit={131072}
                  placeholder="输入一条 SQL，或选中一条运行…"
                />
                {!result ? (
                  <p className="db-empty">每次在独立连接上执行一条 SQL，最多显示 500 行。</p>
                ) : !result.grid.rows.length ? (
                  <p className="db-empty" role="status">
                    执行成功 · 返回 0 行 · 影响 {result.grid.affected} 行 · {result.time} ms
                  </p>
                ) : (
                  <DataGrid
                    key={result.token}
                    label="查询结果"
                    caption={
                      (result.source !== text ? "上次结果" : result.selection ? "选区结果" : "查询结果") +
                      " · " +
                      result.time +
                      " ms"
                    }
                    data={{ columns: result.grid.columns.map((name) => ({ name })), rows: result.grid.rows }}
                    truncated={result.grid.more}
                  />
                )}
              </div>
            </div>
          ) : !data ? (
            <div className="db-empty">
              <Table2 />
              {catalog.relations.length ? "选择表或视图查看数据" : "当前库没有可见的表或视图"}
              <button className="secondary" disabled={locked} onClick={() => view("sql")}>
                打开 SQL 控制台
              </button>
            </div>
          ) : mode === "structure" ? (
            <Structure fields={data.schema.fields} />
          ) : (
            <TableView
              key={version}
              target={destination}
              data={data}
              page={page}
              load={reload}
              busy={!!busy}
              write={write}
              edits={edits}
              change={change}
              review={() => showReview(true)}
              transfer={files}
            />
          )}
        </div>
      </div>
      {review && data && (
        <Review
          target={target + " · " + data.schema.qualified}
          fields={data.schema.fields}
          edits={edits}
          busy={!!busy}
          back={() => showReview(false)}
          submit={submit}
        />
      )}
    </div>
  );
}
