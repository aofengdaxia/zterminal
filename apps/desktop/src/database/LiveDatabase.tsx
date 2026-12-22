import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Columns3,
  Download,
  LoaderCircle,
  LockKeyhole,
  LockKeyholeOpen,
  PanelLeft,
  Play,
  Square,
  SquareTerminal,
  Table2,
  X,
} from "lucide-react";
import { ObjectTree, type TreeAction } from "./ObjectTree";
import { Definition, Designer, Structure, type Design } from "./Structure";
import { useCloseWarning } from "../CloseGuard";
import { DataGrid } from "../preview/DataGrid";
import { SqlEditor } from "../preview/SqlConsole";
import { ConnectForm } from "./ConnectForm";
import { endpoint } from "./connectionFields";
import { Review, TableView, startPage } from "./TableView";
import {
  closeSession,
  errorText,
  request,
  type Alter,
  type Schema,
  type Catalog,
  environments,
  type Data,
  type Edit,
  type Job,
  type Page,
  type Query,
  type Relation,
  type Session,
  type Table,
} from "./client";
import { Modal } from "../preview/Views";
import { draftKey, draftNotice, queryLabel, type Drafts } from "./sqlDrafts";
import "./live.css";

type Title = { title: (name?: string) => void };
export function LiveDatabase({title}: Title) {
  const [drafts] = useState<Drafts>(()=>new Map());
  const [leaving,leave] = useState(false);
  useCloseWarning(()=>draftNotice(drafts));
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
  function connect(opened: Session) {
    if (!active.current) return closeSession(opened.id);
    id.current = opened.id;
    set(opened);
  }
  if (!session) return <ConnectForm connect={connect} />;
  function end(discard: boolean) {
    if (!id.current) return;
    if (discard) drafts.clear();
    closeSession(id.current);
    id.current = undefined;
    leave(false);
    title(undefined);
    set(undefined);
  }
  return <>
    <Workbench session={session} drafts={drafts} title={title}
      disconnect={()=>draftNotice(drafts)?leave(true):end(false)}/>
    {leaving && <Modal title="断开数据库连接？" close={()=>leave(false)}>
      <p>{draftNotice(drafts)?.replace("关闭将丢弃草稿。","保留后可在本标签重新连接相同数据库时恢复。")}</p>
      <p>草稿只保留在当前标签内存中。查询结果和写入权限将清除。</p>
      <div className="modal-actions">
        <button className="secondary" onClick={()=>leave(false)}>取消</button>
        <button className="secondary" onClick={()=>end(true)}>丢弃草稿并断开</button>
        <button className="primary" onClick={()=>end(false)}>保留草稿并断开</button>
      </div>
    </Modal>}
  </>;
}

type Sheet = Query & { source: string; statement: string; database: string; at: string; time: number; selection: boolean };
type Mode = "data" | "structure" | "sql";
const same = (a: Table, b?: Table) => a.name === b?.name && a.schema === b.schema;

function Workbench({ session, drafts, title, disconnect }: Title & { session: Session; drafts: Drafts; disconnect: () => void }) {
  const { id, profile } = session;
  const [database, setDatabase] = useState(profile.database);
  const [catalog, setCatalog] = useState(session.catalog);
  const [definition, setDefinition] = useState<Schema>();
  const [form, design] = useState<Design>();
  const [clipboard, setClipboard] = useState<{ target: string; sql: string }>();
  const [draft, setDraft] = useState(false);
  const [write, setWrite] = useState(false);
  const [mode, switchMode] = useState<Mode>(()=>drafts.has(draftKey(profile,database))?"sql":"data");
  const [table, setTable] = useState<Table>();
  const [data, setData] = useState<Data>();
  const [page, setPage] = useState(startPage);
  const [version, renew] = useState(0);
  const [edits, change] = useState<Edit[]>([]);
  const [review, showReview] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, message] = useState("");
  const [text, setText] = useState(()=>drafts.get(draftKey(profile,database))?.text ?? "");
  const [selected, select] = useState<string>();
  const [attempt, attempted] = useState<{statement: string; at: string}>();
  const [result, setResult] = useState<Sheet>();
  const [collapsed, collapse] = useState(false);
  const [compact, setCompact] = useState(false);
  const [overlay, show] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  // WebKit can fire a native textarea select event without React's
  // synthetic onSelect (for example after selecting with the keyboard).
  useEffect(()=>{
    const field=input.current;
    if(!field || mode!=="sql") return;
    const update=()=>select(field.selectionStart===field.selectionEnd ? undefined :
      field.value.slice(field.selectionStart,field.selectionEnd).trim());
    field.addEventListener("select",update);
    field.addEventListener("selectionchange",update);
    return ()=>{
      field.removeEventListener("select",update);
      field.removeEventListener("selectionchange",update);
    };
  },[mode,database]);
  const pending = !!edits.length;
  const locked = !!busy || pending || draft || !!clipboard || !!form;
  const schema = data?.schema ?? definition;
  const isView = catalog.relations.find((r) => same(r, table))?.view ?? true;
  const opened = compact ? overlay : !collapsed;
  const sessionName = endpoint(profile);
  const route = session.via ? "SSH · " + session.via : undefined;
  const env = profile.environment && environments[profile.environment];
  const target =
    (env ? "【" + env + "】" : "") +
    profile.name +
    " · " +
    (route ? route + " · " : "") +
    sessionName +
    " / " +
    database;
  const relation = table && mode !== "sql" ? table.schema + "." + table.name : "";
  const destination = relation ? target + " · " + relation : target;
  useCloseWarning(
    busy
      ? destination + " " + busy + "。关闭可能中断操作，已发出的写入请核对结果。"
      : pending
        ? destination + " 有 " + edits.length + " 行待提交。关闭将丢弃这些更改，不会自动提交。"
        : undefined,
  );
  const updateTitle = useEffectEvent(()=>title((env==="生产" ? "生产 · " : "") + profile.name + " / " + database));
  useEffect(()=>{ updateTitle(); }, [profile, database]);
  useLayoutEffect(()=>{
    const key=draftKey(profile,database);
    if(!text.trim()) drafts.delete(key);
    else drafts.set(key,{text, label:profile.name+" / "+database,
      dirty:result?.source!==text || result.selection});
  },[database,profile,drafts,text,result]);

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
      const saved = drafts.get(draftKey(profile,db));
      setText(saved?.text ?? "");
      select(undefined);
      setResult(undefined);
      attempted(undefined);
      setDefinition(undefined);
      switchMode(saved ? "sql" : "data");
      if (saved) message("已恢复 " + db + " 的 SQL 草稿，尚未执行。");
      setTable(undefined);
      setData(undefined);
    } else if (!next.relations.some((r) => same(r, table))) {
      setDefinition(undefined);
      setTable(undefined);
      setData(undefined);
    }
  }
  async function fetchPage(target: Table, next: Page) {
    const data = await run<Data>({ kind: "data", table: target, page: next });
    setTable(target);
    setPage(next);
    setData(data);
    setDefinition(data.schema);
    renew((v) => v + 1);
  }
  async function readStructure(selected: Table, form?: Design) {
    const schema = await run<Schema>({ kind: "structure", table: selected });
    setTable(selected);
    setPage(startPage);
    setDefinition(schema);
    setData(undefined);
    switchMode("structure");
    design(form);
  }
  async function allowWrite() {
    if (!write) {
      await request({ op: "write", id, database, enable: true });
      setWrite(true);
    }
  }
  function authorize(action?: () => void) {
    if (write) return action?.();
    void perform("等待确认", async () => {
      await allowWrite();
      action?.();
    });
  }
  function reload(next: Page) {
    if (table) void perform("正在读取数据", () => fetchPage(table, next));
  }
  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      message(label);
    } catch {
      setError("无法访问剪贴板，请检查系统权限。");
    }
  }
  function definitionSQL(selected: Table) {
    void perform("正在读取建表 SQL", async () => {
      const { sql } = await run<{ sql: string }>({ kind: "definition", table: selected });
      const name = selected.schema + "." + selected.name;
      try {
        await navigator.clipboard.writeText(sql);
        message(
          "已复制 " +
            name +
            " 的建表 SQL。" +
            (profile.engine === "postgres" ? "引用的序列和其他依赖需单独处理。" : ""),
        );
      } catch {
        setClipboard({ sql, target: target + " · " + name });
      }
    });
  }
  function applyDesign(change: Alter) {
    if (!table || !definition || !form || busy) return;
    void perform("正在核对表结构", async () => {
      await allowWrite();
      const result = await run<{ message: string }>({
        kind: "alter",
        table,
        fields: definition.fields,
        change,
      });
      design(undefined);
      message(result.message);
      setData(undefined);
      setDefinition(undefined);
      const next =
        change.op === "rename_table" || change.op === "clone" ? { ...table, name: change.name } : table;
      await refresh();
      await readStructure(next);
    });
  }
  function files(
    kind: "backup" | "restore" | "export" | "import" | "export_result" | "backup_table",
    selected = table,
  ) {
    let job: Job;
    if (kind === "import" || kind === "export" || kind === "backup_table") {
      if (!selected) return;
      job = { kind, table: selected };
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
        backup_table: "正在备份表",
      }[kind],
      async () => {
        if (kind === "import" || kind === "restore") await allowWrite();
        const response = await run<{ message: string }>(job);
        message(response.message);
        if (kind === "restore") await refresh();
        if (kind === "import" && selected) {
          if (same(selected, table)) setData(undefined);
          await fetchPage(selected, startPage);
          switchMode("data");
        }
      },
    );
  }
  function treeAction(action: TreeAction, scope: string, r?: Relation) {
    if (locked) return;
    if (action === "refresh") return void perform("正在读取数据库", () => refresh());
    show(false);
    if (action === "backup" || action === "restore") return files(action);
    if (action === "sql" || action === "create") {
      if (action === "create") {
        if (text.trim()) {
          setError("SQL 编辑器中已有内容，请先保存或清空，再填入建表模板。");
        } else {
          const pg = profile.engine === "postgres";
          const quote = pg ? '"' : String.fromCharCode(96);
          const escaped = quote + scope.replaceAll(quote, quote + quote) + quote;
          const pk = pg ? "BIGINT GENERATED BY DEFAULT AS IDENTITY" : "BIGINT AUTO_INCREMENT";
          setText(
            "CREATE TABLE " +
              escaped +
              "." +
              quote +
              "new_table" +
              quote +
              " (\n  id " +
              pk +
              " PRIMARY KEY,\n  name VARCHAR(255) NOT NULL\n);",
          );
          message("已填入建表模板，请修改表名和字段。需要开启写入并确认 SQL 才会执行。");
        }
      }
      view("sql");
      return;
    }
    if (!r) return;
    const selected = { name: r.name, schema: r.schema };
    if (action === "definition") return definitionSQL(selected);
    if (action === "export" || action === "import" || action === "backup_table")
      return files(action, selected);
    if (action === "data") {
      void perform("正在读取数据", async () => {
        await fetchPage(selected, startPage);
        switchMode("data");
      });
    } else {
      void perform("正在读取表结构", () =>
        readStructure(selected, action === "structure" ? undefined : { op: action }),
      );
    }
  }
  function submit() {
    if (!data || !table) return;
    showReview(false);
    void perform("正在提交", async () => {
      const response = await run<{ message: string }>({
        kind: "apply",
        table,
        fields: data.schema.fields,
        edits,
      });
      message(response.message);
      change([]);
      setData(undefined);
      const removed = edits.filter((e) => !e.values).length;
      const next =
        page.offset && removed === data.grid.rows.length
          ? { ...page, offset: Math.max(0, page.offset - page.limit) }
          : page;
      await fetchPage(table, next);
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
      const at=new Date().toLocaleTimeString();
      attempted({statement,at});
      select(selection || undefined);
      const response = await run<Query>({ kind: "sql", text: statement, write });
      setResult({
        ...response,
        source: text, statement, database, at,
        time: Math.round(performance.now() - start),
        selection: !!selection,
      });
      if (write) {
        setData(undefined);
        setDefinition(undefined);
        await refresh();
      }
    });
  }
  function view(next: Mode) {
    if (next === "structure" && table) return void perform("正在读取表结构", () => readStructure(table));
    switchMode(next);
    if (next === "data" && table && !data) reload(page);
    if (mode!=="sql" && next === "sql") select(undefined);
  }
  const changed = result && (result.source!==text || result.statement!==(selected ?? text.trim()));
  const summary = result && (result.database+" · "+result.at+" · "+result.grid.rows.length+" 行"+
    (result.grid.more?"（已截断）":"")+" · "+queryLabel(result.statement));
  const query = schema ? "SELECT * FROM " + schema.qualified + " LIMIT 100;" : "SELECT 1;";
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
      <ObjectTree
        key={database}
        profile={profile}
        database={database}
        catalog={catalog}
        active={table}
        definition={schema}
        locked={locked}
        opened={opened}
        compact={compact}
        target={target}
        sessionName={sessionName}
        disconnect={disconnect}
        choose={(db) => void perform("正在切换数据库", () => refresh(db))}
        invoke={treeAction}
        copy={(name) => void perform("正在复制", () => copyText(name, "已复制 " + name))}
      />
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
              {env && <em className={"db-env " + profile.environment}>{env}</em>}
              <strong title={profile.name}>{profile.name}</strong>
              <ChevronRight />
              <b title={database}>{database}</b>
              {relation && (
                <>
                  <ChevronRight />
                  <span title={relation}>{relation}</span>
                </>
              )}
            </div>
            <small title={target}>
              <span>{sessionName}</span>
              {route && <em className="db-via">{route}</em>}
              {!profile.tunnel && !profile.tls && <em className="db-plaintext">未加密</em>}
            </small>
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
        {!busy && !form && (notice || error) && (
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
                  title={summary ? "仅导出上次已返回的结果 · "+summary : "执行查询后可导出已返回的行"}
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
                  select={(hasSelection)=> {
                    const field=input.current;
                    select(hasSelection && field ? field.value.slice(field.selectionStart,field.selectionEnd).trim() : undefined);
                  }}
                  change={value=>{select(undefined); setText(value);}}
                  run={sql}
                  limit={131072}
                  placeholder="输入一条 SQL，或选中一条运行…"
                />
                {result && <div className="sql-provenance" role="status">
                  <span title={summary}>上次执行 · {summary}</span>
                  {changed && <strong>{selected !== undefined ? "当前选区尚未运行" : "当前 SQL 尚未运行"} · 导出上次结果</strong>}
                </div>}
                {!result ? (
                  <p className="db-empty">{attempt
                    ? database+" · "+attempt.at+" · "+queryLabel(attempt.statement)+(busy?" · 等待结果":" · 未取得可导出的结果")
                    : "每次在独立连接上执行一条 SQL，最多显示 500 行。"}</p>
                ) : !result.grid.rows.length ? (
                  <p className="db-empty" role="status">
                    执行成功 · 返回 0 行 · 影响 {result.grid.affected} 行 · {result.time} ms
                  </p>
                ) : (
                  <DataGrid
                    key={result.token}
                    label="查询结果"
                    caption={
                      (changed ? "上次结果" : result.selection ? "选区结果" : "查询结果") +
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
          ) : mode === "structure" && definition && table ? (
            <Structure
              schema={definition}
              view={isView}
              busy={locked}
              design={(f) => {
                setError("");
                design(f);
              }}
              refresh={() => view("structure")}
              copy={() => definitionSQL(table)}
            />
          ) : !data ? (
            <div className="db-empty">
              <Table2 />
              {catalog.relations.length ? "选择表或视图查看数据" : "当前库没有可见的表或视图"}
              <button className="secondary" disabled={locked} onClick={() => view("sql")}>
                打开 SQL 控制台
              </button>
            </div>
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
              authorize={authorize}
              drafting={setDraft}
            />
          )}
        </div>
      </div>
      {form && table && (
        <Designer
          form={form}
          table={table.name}
          engine={profile.engine}
          target={destination}
          busy={!!busy}
          write={write}
          error={error}
          close={() => {
            design(undefined);
            setError("");
          }}
          submit={applyDesign}
        />
      )}
      {clipboard && <Definition {...clipboard} close={() => setClipboard(undefined)} />}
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
