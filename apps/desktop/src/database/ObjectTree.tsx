import { useState, type MouseEvent, type KeyboardEvent } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  Columns3,
  Copy,
  CopyPlus,
  Database,
  Download,
  Ellipsis,
  Eye,
  FileCode2,
  KeyRound,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  SquareTerminal,
  Table2,
  Upload,
} from "lucide-react";
import { ActionMenu, type MenuPoint, type MenuAction } from "../ActionMenu";
import { DatabaseDivider } from "../preview/DatabaseDivider";
import { Filter } from "../preview/DataGrid";
import { engines, type Catalog, type Relation, type Table, type Schema, type Profile } from "./client";

export type TreeAction =
  | "refresh"
  | "backup"
  | "restore"
  | "create"
  | "sql"
  | "data"
  | "structure"
  | "definition"
  | "clone"
  | "export"
  | "import"
  | "backup_table"
  | "rename_table";
type Context = { at: MenuPoint; scope: string; relation?: Relation };
export function ObjectTree({
  profile,
  database,
  catalog,
  active,
  definition,
  locked,
  opened,
  compact,
  target,
  sessionName,
  disconnect,
  choose,
  invoke,
  copy,
}: {
  profile: Profile;
  database: string;
  catalog: Catalog;
  active?: Table;
  definition?: Schema;
  locked: boolean;
  opened: boolean;
  compact: boolean;
  target: string;
  sessionName: string;
  disconnect: () => void;
  choose: (db: string) => void;
  invoke: (action: TreeAction, scope: string, table?: Relation) => void;
  copy: (name: string) => void;
}) {
  const [width, resize] = useState(244);
  const [term, filter] = useState("");
  const [menu, setMenu] = useState<Context>();
  const grouped = new Map<string, Relation[]>();
  for (const r of catalog.relations) {
    if (!(r.schema + "." + r.name).toLowerCase().includes(term.trim().toLowerCase())) continue;
    if (!grouped.has(r.schema)) grouped.set(r.schema, []);
    grouped.get(r.schema)!.push(r);
  }
  const scope = profile.engine === "mysql" ? database : "public";
  function bind(name: string, relation?: Relation) {
    function open(trigger: HTMLElement, x?: number, y?: number) {
      if (locked) return;
      const rect = trigger.getBoundingClientRect();
      setMenu({ scope: name, relation, at: { x: x ?? rect.left + 12, y: y ?? rect.bottom, trigger } });
    }
    return {
      popup: {
        onContextMenu: (e: MouseEvent<HTMLElement>) => {
          e.preventDefault();
          e.stopPropagation();
          open(e.currentTarget, e.clientX, e.clientY);
        },
        onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
          if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
            e.preventDefault();
            e.stopPropagation();
            open(e.target as HTMLElement);
          }
        },
      },
      more: (e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        open(e.currentTarget);
      },
    };
  }
  function actions({ scope, relation: r }: Context): MenuAction[] {
    const run = (action: TreeAction) => () => invoke(action, scope, r);
    if (!r)
      return [
        { label: "打开 SQL 控制台", icon: SquareTerminal, run: run("sql") },
        { label: "新建表 · SQL 模板", icon: Plus, run: run("create") },
        { label: "刷新对象树", icon: RefreshCw, run: run("refresh") },
        { label: "复制数据库名", icon: Copy, run: () => copy(database) },
        { label: "备份数据库", icon: Archive, separate: true, run: run("backup") },
        {
          label: "恢复到空库",
          icon: ArchiveRestore,
          disabled: !!catalog.relations.length,
          run: run("restore"),
        },
      ];
    const result: MenuAction[] = [
      { label: r.view ? "查看视图数据" : "查看表数据", icon: Table2, run: run("data") },
      {
        label: r.view ? "查看视图结构" : "修改表结构",
        icon: r.view ? Columns3 : Pencil,
        run: run("structure"),
      },
      { label: r.view ? "复制视图名" : "复制表名", icon: Copy, run: () => copy(r.name) },
    ];
    if (!r.view)
      result.push(
        { label: "复制表结构 · SQL", icon: FileCode2, run: run("definition") },
        { label: "复制为新表", icon: CopyPlus, run: run("clone") },
        { label: "重命名表", icon: Pencil, run: run("rename_table") },
      );
    result.push({ label: "导出整表 CSV", icon: Download, separate: true, run: run("export") });
    if (!r.view)
      result.push(
        { label: "导入 CSV", icon: Upload, run: run("import") },
        { label: "备份表 · 结构和数据", icon: Archive, run: run("backup_table") },
      );
    return result;
  }
  const db = bind(scope);
  return (
    <aside hidden={!opened} className="db-explorer" style={{ width }} aria-label="数据库对象">
      <div className="db-heading" {...db.popup}>
        <Database />
        <strong title={target}>{profile.name}</strong>
        <div className="spacer" />
        <button
          className="icon-btn"
          title="刷新对象树"
          disabled={locked}
          onClick={() => invoke("refresh", scope)}
        >
          <RefreshCw />
        </button>
        <button className="icon-btn" title="断开连接" disabled={locked} onClick={disconnect}>
          <Power />
        </button>
      </div>
      <div className="db-server-info" {...db.popup}>
        <span className={!profile.tunnel && !profile.tls ? "db-plaintext" : undefined}>
          {engines[profile.engine]} ·{" "}
          {profile.tunnel
            ? "SSH 隧道"
            : profile.custom_ca
              ? "TLS · 自定义 CA"
              : profile.tls
                ? "TLS"
                : "未加密"}
        </span>
        <small title={sessionName}>{sessionName}</small>
        <div className="db-picker">
          <label className="db-engine">
            <Database className="db-catalog" />
            <select
              aria-label="切换数据库"
              disabled={locked}
              value={database}
              onChange={(e) => choose(e.target.value)}
            >
              {[...new Set([database, ...catalog.databases])].map((db) => (
                <option key={db}>{db}</option>
              ))}
            </select>
            <ChevronDown />
          </label>
          <button
            className="icon-btn"
            disabled={locked}
            title="数据库操作"
            aria-label="数据库操作"
            onClick={db.more}
          >
            <Ellipsis />
          </button>
        </div>
      </div>
      <Filter label="查找表或视图" value={term} change={filter} />
      <div className="db-tree">
        {Array.from(grouped, ([schema, items]) => (
          <details key={schema} open>
            <summary {...bind(schema).popup}>
              <span>{schema}</span>
              <small>{items.length}</small>
            </summary>
            {items.map((r) => {
              const isActive = active?.name === r.name && active.schema === r.schema;
              const Icon = r.view ? Eye : Table2;
              const item = bind(schema, r);
              return (
                <div key={r.name} {...item.popup}>
                  <div
                    className={
                      "db-object" +
                      (isActive ? " chosen" : "") +
                      (menu?.relation === r ? " db-menu-anchor" : "")
                    }
                  >
                    <button
                      className="db-name"
                      title={r.name}
                      disabled={locked}
                      onClick={() => invoke("data", schema, r)}
                    >
                      <Icon className={r.view ? "db-view-icon" : "db-table-icon"} />
                      <span>{r.name}</span>
                    </button>
                    <button
                      className="icon-btn db-object-more"
                      aria-label={r.name + " 操作"}
                      title="更多操作 · 右键"
                      disabled={locked}
                      onClick={item.more}
                    >
                      <Ellipsis />
                    </button>
                  </div>
                  {isActive && definition && (
                    <div className="db-columns">
                      {definition.fields.map((f) => (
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
      {menu && !locked && opened && (
        <ActionMenu
          at={menu.at}
          title={menu.relation ? menu.scope + "." + menu.relation.name : database}
          actions={actions(menu)}
          close={() => setMenu(undefined)}
        />
      )}
    </aside>
  );
}
