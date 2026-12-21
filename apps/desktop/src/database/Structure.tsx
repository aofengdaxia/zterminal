import { useRef, useState } from "react";
import {
  Copy,
  CopyPlus,
  FileCode2,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  TextCursorInput,
  Trash2,
  X,
} from "lucide-react";
import type { Alter, Field, Profile, Schema } from "./client";
import { useCloseWarning } from "../CloseGuard";

export type Design =
  { op: "add" | "clone" | "rename_table" } | { op: "rename" | "drop" | "modify"; field: Field };
const titles = {
  add: "新增字段",
  clone: "复制为新表",
  rename_table: "重命名表",
  rename: "重命名字段",
  modify: "修改字段",
  drop: "删除字段",
};

export function Structure({
  schema,
  view,
  busy,
  design,
  copy,
  refresh,
}: {
  schema: Schema;
  view: boolean;
  busy: boolean;
  design: (form: Design) => void;
  copy: () => void;
  refresh: () => void;
}) {
  return (
    <div className="db-grid">
      <div className="db-structure-tools">
        <button title="刷新字段" aria-label="刷新字段" disabled={busy} onClick={refresh}>
          <RefreshCw />
        </button>
        <strong>{schema.fields.length} 个字段</strong>
        <div className="spacer" />
        {!view && (
          <>
            <button disabled={busy} onClick={copy}>
              <Copy />
              复制建表 SQL
            </button>
            <button disabled={busy} onClick={() => design({ op: "clone" })}>
              <CopyPlus />
              复制为新表
            </button>
            <button className="primary" disabled={busy} onClick={() => design({ op: "add" })}>
              <Plus />
              新增字段
            </button>
          </>
        )}
      </div>
      <div className="db-scroll db-structure">
        <table aria-label="表结构">
          <thead>
            <tr>
              {["字段", "类型", "主键", "可空", "生成列", "默认值"].map((label) => (
                <th key={label}>{label}</th>
              ))}
              {!view && <th className="db-row-actions">操作</th>}
            </tr>
          </thead>
          <tbody>
            {schema.fields.map((field) => {
              const { name, kind, primary, nullable, generated } = field;
              return (
                <tr key={name}>
                  <td title={name}>{name}</td>
                  <td title={kind}>{kind}</td>
                  <td>{primary && <KeyRound className="db-key" aria-label="主键" />}</td>
                  <td>{nullable ? "是" : "否"}</td>
                  <td>{generated ? "是" : "否"}</td>
                  <td title={field.default ?? ""}>{field.default ?? "—"}</td>
                  {!view && (
                    <td className="db-row-actions">
                      <div>
                        <button
                          disabled={busy || primary || generated}
                          title="修改类型和可空性"
                          aria-label={"修改字段 " + name}
                          onClick={() => design({ op: "modify", field })}
                        >
                          <Pencil />
                          修改
                        </button>
                        <button
                          disabled={busy}
                          aria-label={"重命名字段 " + name}
                          title="重命名字段"
                          onClick={() => design({ op: "rename", field })}
                        >
                          <TextCursorInput />
                        </button>
                        <button
                          className="db-danger"
                          disabled={busy || primary || schema.fields.length === 1}
                          title="删除字段"
                          aria-label={"删除字段 " + name}
                          onClick={() => design({ op: "drop", field })}
                        >
                          <Trash2 />
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function Designer({
  form,
  table,
  target,
  engine,
  write,
  busy,
  error,
  close,
  submit,
}: {
  form: Design;
  table: string;
  target: string;
  engine: Profile["engine"];
  write: boolean;
  busy: boolean;
  error: string;
  close: () => void;
  submit: (change: Alter) => void;
}) {
  const pg = engine === "postgres";
  const { op } = form;
  const field = "field" in form ? form.field : undefined;
  const original = field?.name ?? table;
  const initial = op === "add" ? "" : op === "clone" ? table + "_copy" : original;
  const [name, setName] = useState(initial);
  const types = [
    "VARCHAR",
    "TEXT",
    "INTEGER",
    "BIGINT",
    "SMALLINT",
    "DECIMAL",
    "BOOLEAN",
    "DATE",
    "TIMESTAMP",
    "JSON",
    ...(pg ? ["TIMESTAMPTZ", "UUID", "JSONB"] : ["DATETIME"]),
  ];
  const current = field?.kind
    .toUpperCase()
    .replace("CHARACTER VARYING", "VARCHAR")
    .replace("TIMESTAMP WITHOUT TIME ZONE", "TIMESTAMP")
    .replace("TIMESTAMP WITH TIME ZONE", "TIMESTAMPTZ")
    .replace("NUMERIC", "DECIMAL")
    .replace(/^INT$/, "INTEGER");
  const base = current?.split("(")[0] ?? "VARCHAR";
  // Only prefill a type when the form can display it without losing attributes.
  // PostgreSQL can change nullability without specifying a type at all.
  const representable =
    !current ||
    (types.includes(current) && current !== "VARCHAR" && current !== "DECIMAL") ||
    /^(VARCHAR\(\d+\)|DECIMAL\(\d+,\s*\d+\))$/.test(current);
  const initialKind = representable ? base : pg ? "unchanged" : "";
  const [kind, setKind] = useState(initialKind);
  const initialSize =
    current?.match(/\(([\d, ]+)\)/)?.[1]?.replaceAll(" ", "") ?? (base === "DECIMAL" ? "18,2" : "255");
  const [size, setSize] = useState(initialSize);
  const [nullable, allowNull] = useState(field?.nullable ?? true);
  const sized = kind === "VARCHAR" || kind === "DECIMAL";
  const typed = op === "add" || op === "modify";
  const named = op !== "modify" && op !== "drop";
  const datatype = sized ? kind + "(" + size + ")" : kind;
  const validName =
    name.trim() === name &&
    !!name &&
    (op === "add" || name !== original) &&
    !/[\p{Cc}\p{Cf}]/u.test(name) &&
    (pg ? new TextEncoder().encode(name).length <= 63 : [...name].length <= 64);
  const validType =
    !!kind &&
    (!sized ||
      (kind === "VARCHAR"
        ? /^[1-9]\d{0,4}$/.test(size) && Number(size) <= 16383
        : /^[1-9]\d?,\d{1,2}$/.test(size) &&
          Number(size.split(",")[0]) <= 65 &&
          Number(size.split(",")[1]) <= Math.min(30, Number(size.split(",")[0]))));
  const typeChanged = kind !== initialKind || (sized && size !== initialSize);
  const changed = name !== initial || typeChanged || nullable !== (field?.nullable ?? true);
  useCloseWarning(changed ? target + " 有尚未执行的表结构修改。" : undefined);
  const enabled = (!named || validName) && (!typed || validType) && (op !== "modify" || changed);
  function confirm() {
    if (!enabled || busy) return;
    switch (form.op) {
      case "add":
        return submit({ op: "add", name, datatype, nullable });
      case "modify":
        return submit({
          op: "modify",
          column: form.field.name,
          datatype: pg && !typeChanged ? null : datatype,
          nullable,
        });
      case "rename":
        return submit({ op: "rename", column: form.field.name, name });
      case "drop":
        return submit({ op: "drop", column: form.field.name });
      default:
        return submit({ op: form.op, name });
    }
  }
  return (
    <div
      className="db-overlay"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) close();
      }}
    >
      <form
        className="db-dialog db-form"
        role="dialog"
        aria-label={titles[op]}
        onSubmit={(e) => {
          e.preventDefault();
          confirm();
        }}
      >
        <header>
          <strong>{titles[op]}</strong>
          <div className="spacer" />
          <button
            type="button"
            className="icon-btn"
            onClick={close}
            disabled={busy}
            aria-label="关闭结构编辑"
          >
            <X />
          </button>
        </header>
        <div className="db-form-body">
          <small>{target}</small>
          {field && (
            <code>
              {field.name} · {field.kind} · {field.nullable ? "可空" : "非空"}
            </code>
          )}
          {named && (
            <label>
              {op === "add" ? "字段名称" : op === "rename" ? "新字段名" : "新表名称"}
              <input
                autoFocus
                onFocus={(e) => e.target.select()}
                autoComplete="off"
                spellCheck={false}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          )}
          {typed && (
            <>
              <div className="db-pair">
                <label>
                  字段类型
                  <select
                    aria-label="字段类型"
                    value={kind}
                    onChange={(e) => {
                      setKind(e.target.value);
                      setSize(e.target.value === "DECIMAL" ? "18,2" : "255");
                    }}
                  >
                    {initialKind === "unchanged" && <option value="unchanged">保留原类型</option>}
                    {!kind && <option value="">选择新类型</option>}
                    {types.map((t) => (
                      <option key={t}>{t}</option>
                    ))}
                  </select>
                </label>
                {sized && (
                  <label>
                    {kind === "DECIMAL" ? "精度,小数位" : "长度"}
                    <input value={size} onChange={(e) => setSize(e.target.value)} />
                  </label>
                )}
              </div>
              <label className="db-null">
                <input type="checkbox" checked={nullable} onChange={(e) => allowNull(e.target.checked)} />
                允许 NULL
              </label>
              {sized && !validType && (
                <p className="db-danger">
                  {kind === "DECIMAL" ? "例如 18,2，精度不超过 65，小数位不超过 30" : "长度应在 1–16383 之间"}
                </p>
              )}
              {op === "add" && !nullable && <p>已有数据的表建议先增加可空列，填入数据后再改为非空。</p>}
            </>
          )}
          {op === "clone" && (
            <p>
              在同一模式下使用 LIKE 新建空表，不含数据、外键和触发器。
              {pg && "序列默认值可能继续引用原表的序列。"}
            </p>
          )}
          {op === "drop" && <p className="db-danger">将永久删除此字段及所有行中对应的值。建议先备份表。</p>}
          {op === "modify" && <p>类型转换可能锁表或丢失精度。复杂的列属性请在 SQL 控制台中修改。</p>}
          <p>{!write && "将先请求开启写入。"}请在系统窗口核对实际 SQL，确认后立即执行。</p>
          {error && <p role="alert">{error}</p>}
        </div>
        <footer>
          <button type="button" className="secondary" disabled={busy} onClick={close}>
            取消
          </button>
          <button className="primary" disabled={!enabled || busy}>
            <FileCode2 />
            {busy ? "正在处理…" : "核对 SQL"}
          </button>
        </footer>
      </form>
    </div>
  );
}

export function Definition({ sql, target, close }: { sql: string; target: string; close: () => void }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [failed, set] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(sql);
      close();
    } catch {
      set(true);
      input.current?.select();
    }
  }
  return (
    <div
      className="db-overlay"
      onKeyDown={(e) => {
        if (e.key === "Escape") close();
      }}
    >
      <div className="db-dialog db-form" role="dialog" aria-label="建表 SQL">
        <header>
          建表 SQL
          <div className="spacer" />
          <button className="icon-btn" onClick={close} aria-label="关闭">
            <X />
          </button>
        </header>
        <div className="db-form-body">
          <small>{target}</small>
          <textarea
            ref={input}
            aria-label="建表 SQL"
            autoFocus
            onFocus={(e) => e.target.select()}
            readOnly
            rows={12}
            value={sql}
          />
          {failed && <p>已选中全文，请按 ⌘ C 或 Ctrl C 复制。</p>}
        </div>
        <footer>
          <button className="secondary" onClick={close}>
            关闭
          </button>
          <button className="primary" onClick={copy}>
            <Copy />
            复制 SQL
          </button>
        </footer>
      </div>
    </div>
  );
}
