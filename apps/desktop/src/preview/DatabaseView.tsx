import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronRight,
  Columns3,
  Database,
  Folder,
  FolderOpen,
  KeyRound,
  Layers,
  LockKeyhole,
  PanelLeftClose,
  PanelLeftOpen,
  Server,
  SquareTerminal,
  Table2,
  TableProperties,
  X,
} from "lucide-react";
import type { Host } from "./model";
import { catalogs, sampleQuery, type Catalog, type Engine, type Relation } from "./database";
import { DataGrid, Filter } from "./DataGrid";
import { DatabaseDivider } from "./DatabaseDivider";
import { SqlConsole, type Worksheet } from "./SqlConsole";

const modes = [
  { id: "data", title: "数据", Icon: Table2 },
  { id: "schema", title: "结构", Icon: Columns3 },
  { id: "sql", title: "SQL 控制台", Icon: SquareTerminal },
] as const;
type Mode = (typeof modes)[number]["id"];

function Explorer({
  host,
  engine,
  setEngine,
  selected,
  open,
  close,
  compact,
}: {
  host: Host;
  engine: Engine;
  setEngine: (value: Engine) => void;
  selected: Relation;
  open: (catalog: Catalog, table: Relation) => void;
  close: () => void;
  compact: boolean;
}) {
  const [term, filter] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const query = term.trim().toLowerCase();
  const matches = (name: string) => name.toLowerCase().includes(query);
  const [searchExpanded, setSearchExpanded] = useState<Record<string, boolean>>({});
  const isOpen = (key: string, initial: boolean) =>
    query ? (searchExpanded[key] ?? true) : (expanded[key] ?? initial);
  function toggle(key: string, initial: boolean) {
    const update = query ? setSearchExpanded : setExpanded;
    update((current) => ({ ...current, [key]: !isOpen(key, initial) }));
  }
  function branch(key: string, label: string, icon: ReactNode, children: ReactNode, count?: number) {
    const expandedNow = isOpen(key, key !== "audit");
    return (
      <div key={key}>
        <button
          className="db-branch"
          aria-label={label}
          aria-expanded={expandedNow}
          onClick={() => {
            toggle(key, key !== "audit");
          }}
        >
          {expandedNow ? <ChevronDown /> : <ChevronRight />}
          {icon ??
            (expandedNow ? <FolderOpen className="db-folder" /> : <Folder className="db-folder" />)}
          <span>{label}</span>
          {count !== undefined && <small>{count}</small>}
        </button>
        {expandedNow && <div className="db-level">{children}</div>}
      </div>
    );
  }
  function relation(catalog: Catalog, table: Relation) {
    const key = catalog.name + "." + table.name;
    const isCurrent = table === selected;
    const columns =
      query && !matches(table.name) && !matches(catalog.name)
        ? table.columns.filter((c) => matches(c.name))
        : table.columns;
    const fields = isOpen(key, table === catalogs[0].tables[0]);
    const Icon = table.view ? TableProperties : Table2;
    return (
      <Fragment key={key}>
        <div className={"db-object" + (isCurrent ? " chosen" : "")}>
          <button
            aria-label={table.name + " 的字段"}
            aria-expanded={fields}
            onClick={() => toggle(key, table === catalogs[0].tables[0])}
          >
            {fields ? <ChevronDown /> : <ChevronRight />}
          </button>
          <button
            className="db-name"
            aria-label={table.name}
            aria-current={isCurrent ? "true" : undefined}
            title={key}
            onClick={() => {
              if (query)
                setExpanded((current) => ({
                  ...current,
                  host: true,
                  [catalog.name]: true,
                  [catalog.name + "-schema"]: true,
                  [catalog.name + (table.view ? "-views" : "-tables")]: true,
                }));
              open(catalog, table);
            }}
          >
            <Icon className={table.view ? "db-view-icon" : "db-table-icon"} />
            <span>{table.name}</span>
          </button>
        </div>
        {fields && (
          <div className="db-columns">
            {columns.map((c) => (
              <div key={c.name} title={c.name + " · " + c.type}>
                {c.primary ? <KeyRound className="db-key" aria-label="主键" /> : <Columns3 />}
                <span>{c.name}</span>
                <small>{c.type}</small>
              </div>
            ))}
          </div>
        )}
      </Fragment>
    );
  }

  const databases = catalogs.map((db) => {
    const objects = db.tables.filter(
      (table) => matches(db.name) || matches(table.name) || table.columns.some((c) => matches(c.name)),
    );
    if (!objects.length) return null;
    const groups = [false, true].map((views) => {
      const items = objects.filter((table) => !!table.view === views);
      return items.length
        ? branch(
            db.name + (views ? "-views" : "-tables"),
            views ? "视图" : "表",
            null,
            items.map((table) => relation(db, table)),
            items.length,
          )
        : null;
    });
    return branch(
      db.name,
      db.name,
      <Database className="db-catalog" />,
      engine === "PostgreSQL"
        ? branch(db.name + "-schema", "public", <Layers className="db-schema" />, groups)
        : groups,
    );
  });
  return (
    <>
      <header className="db-heading">
        <Database />
        <h2>数据库</h2>
        <div className="spacer" />
        <label className="db-engine">
          <select
            aria-label="数据库类型"
            value={engine}
            onChange={(e) => setEngine(e.target.value as Engine)}
          >
            <option>PostgreSQL</option>
            <option>MySQL</option>
          </select>
          <ChevronDown aria-hidden />
        </label>
        {compact && (
          <button className="icon-btn" aria-label="关闭对象树" onClick={close}>
            <X />
          </button>
        )}
      </header>
      <Filter
        label="搜索库、表或字段"
        value={term}
        change={(value) => {
          filter(value);
          setSearchExpanded({});
        }}
      />
      <div className="db-tree">
        {databases.some(Boolean) ? (
          branch("host", host.id === "local" ? "本地示例库" : host.name, <Server className="db-server" />, databases)
        ) : (
          <p className="db-empty">没有匹配的对象</p>
        )}
      </div>
      <footer className="db-foot">
        <LockKeyhole />
        只读示例
        <div className="spacer" />
        {catalogs.length} 个数据库
      </footer>
    </>
  );
}

function Structure({ table }: { table: Relation }) {
  return (
    <DataGrid
      label="表结构"
      data={{
        columns: ["字段名", "数据类型", "允许为空", "约束"].map((name) => ({ name })),
        rows: table.columns.map((c) => [
          c.name,
          c.type!,
          c.nullable ? "是" : "否",
          c.primary ? "PRIMARY KEY" : "—",
        ]),
      }}
    />
  );
}

export function DatabaseView({ host }: { host: Host }) {
  const [engine, setEngine] = useState<Engine>("PostgreSQL");
  const [catalog, setCatalog] = useState(catalogs[0]);
  const [table, setTable] = useState(catalog.tables[0]);
  const [mode, switchMode] = useState<Mode>("data");
  const [sheets, setSheets] = useState<Record<string, Worksheet>>({});
  const [width, resize] = useState(260);
  const [collapsed, collapse] = useState(false);
  const [compact, setCompact] = useState(false);
  const [overlay, show] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggleButton = useRef<HTMLButtonElement>(null);
  const explorer = useRef<HTMLElement>(null);
  const example = sampleQuery(engine, catalog, table);
  const key = [engine, catalog.name, table.name].join(".");
  const opened = compact ? overlay : !collapsed;
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (!entry.contentRect.width) return;
      const small = entry.contentRect.width < 680;
      setCompact(small);
      if (!small) show(false);
    });
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (overlay) explorer.current?.focus();
  }, [overlay]);
  function dismiss() {
    show(false);
    requestAnimationFrame(() => toggleButton.current?.focus());
  }
  function open(db: Catalog, next: Relation) {
    setCatalog(db);
    setTable(next);
    switchMode(mode === "schema" ? "schema" : "data");
    if (compact) dismiss();
  }
  return (
    <div
      className={"database" + (compact ? " compact" : "")}
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape" && overlay) {
          e.stopPropagation();
          dismiss();
        }
      }}
    >
      {overlay && <div className="db-shade" onClick={dismiss} />}
      <aside
        className="db-explorer"
        ref={explorer}
        tabIndex={-1}
        style={{ width }}
        aria-label="数据库对象树"
        hidden={!opened}
      >
        <Explorer
          host={host}
          selected={table}
          open={open}
          engine={engine}
          setEngine={setEngine}
          close={dismiss}
          compact={compact}
        />
        {!compact && (
          <DatabaseDivider
            vertical
            label="调整对象树宽度"
            size={width}
            resize={resize}
            initial={260}
            min={212}
            max={420}
          />
        )}
      </aside>
      <div className="db-main" inert={overlay}>
        <header className="db-heading">
          <button
            className="icon-btn db-toggle"
            ref={toggleButton}
            aria-expanded={opened}
            title={opened ? "收起对象树" : "展开对象树"}
            aria-label={opened ? "收起对象树" : "展开对象树"}
            onClick={() => (compact ? show(!opened) : collapse(opened))}
          >
            {opened ? <PanelLeftClose /> : <PanelLeftOpen />}
          </button>
          <div className="db-path" title={key}>
            <span>{catalog.name}</span>
            <ChevronRight />
            {engine === "PostgreSQL" && (
              <>
                <span>public</span>
                <ChevronRight />
              </>
            )}
            <strong>{table.name}</strong>
          </div>
          <div className="db-modes" role="group" aria-label="数据库视图">
            {modes.map(({ id, title, Icon }) => (
              <button
                key={id}
                aria-label={title}
                aria-pressed={mode === id}
                onClick={() => switchMode(id)}
              >
                <Icon />
                {id === "sql" ? (
                  <>
                    SQL<span>控制台</span>
                  </>
                ) : (
                  title
                )}
              </button>
            ))}
          </div>
        </header>
        <div className="db-content" key={key}>
          {mode === "data" ? (
            <DataGrid label={table.name} data={table} />
          ) : mode === "schema" ? (
            <Structure table={table} />
          ) : (
            <SqlConsole
              engine={engine}
              database={catalog.name}
              example={example}
              sheet={sheets[key] ?? { text: example }}
              change={(next) => setSheets((old) => ({ ...old, [key]: next }))}
            />
          )}
        </div>
      </div>
    </div>
  );
}
