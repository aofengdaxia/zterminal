import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { clipboardText, Filter } from "../preview/DataGrid";
import { useCloseWarning } from "../CloseGuard";
import type { Data, Edit, Field, Page } from "./client";

export const startPage: Page = { offset: 0, limit: 50, sort: null, descending: false, filter: "" };

function value(v: string | null | undefined) {
  if (v === undefined) return <i>默认值</i>;
  if (v === null) return <i>NULL</i>;
  if (!v.length) return <i>空字符串</i>;
  return v;
}
export function Structure({ fields }: { fields: Field[] }) {
  return (
    <div className="db-scroll db-structure">
      <table aria-label="表结构">
        <thead>
          <tr>
            {["字段", "类型", "主键", "可空", "生成列", "默认值"].map((label) => (
              <th key={label}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {fields.map((f) => (
            <tr key={f.name}>
              <td>{f.name}</td>
              <td>{f.kind}</td>
              <td>{f.primary && <KeyRound className="db-key" aria-label="主键" />}</td>
              <td>{f.nullable ? "是" : "否"}</td>
              <td>{f.generated ? "是" : "否"}</td>
              <td title={f.default ?? ""}>{f.default ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function changed(edit: Edit, index: number) {
  const cell = edit.values?.find((c) => c.index === index);
  return cell ? cell.value : edit.before?.[index];
}
function RowEditor({
  target,
  fields,
  edit,
  writable,
  close,
  stage,
}: {
  target: string;
  fields: Field[];
  edit: Edit;
  writable: boolean;
  close: () => void;
  stage: (edit: Edit) => void;
}) {
  const { before } = edit;
  const [draft, set] = useState(() => fields.map((_, i) => changed(edit, i)));
  const dirty = writable && draft.some((v, i) => v !== changed(edit, i));
  useCloseWarning(dirty ? target + " 有尚未加入待提交的行编辑。关闭将丢弃这次编辑。" : undefined);
  function update(index: number, next: string | null | undefined) {
    set((old) => old.map((v, i) => (index === i ? next : v)));
  }
  const values = draft.flatMap((v, index) =>
    v === undefined || v === before?.[index] ? [] : [{ index, value: v }],
  );
  return (
    <div
      className="db-overlay"
      onKeyDown={(e) => {
        if (e.key === "Escape") close();
      }}
    >
      <div className="db-dialog" role="dialog" aria-label="行详情">
        <header>
          <strong>{!writable ? "行详情" : before ? "编辑行" : "新增行"}</strong>
          <div className="spacer" />
          <button className="icon-btn" aria-label="关闭详情" onClick={close}>
            <X />
          </button>
        </header>
        <div className="db-fields">
          <p>{target}</p>
          {fields.map((field, i) => {
            const v = draft[i];
            const locked = !writable || field.generated || (before && field.primary);
            return (
              <div key={i}>
                <div title={field.name}>
                  <b>
                    {field.primary && <KeyRound className="db-key" />}
                    {field.name}
                  </b>
                  <small>
                    {field.kind}
                    {field.generated && " · 自动生成"}
                  </small>
                </div>
                {locked ? (
                  <code>{value(v)}</code>
                ) : (
                  <>
                    <textarea
                      aria-label={field.name}
                      value={v ?? ""}
                      rows={1}
                      spellCheck={false}
                      placeholder={
                        v === null ? "NULL" : v === undefined ? (field.default ?? "默认值") : "空字符串"
                      }
                      onChange={(e) => update(i, e.target.value)}
                    />
                    <select
                      aria-label={field.name + " 的值类型"}
                      value={v === undefined ? "default" : v === null ? "null" : "text"}
                      onChange={(e) =>
                        update(
                          i,
                          e.target.value === "default"
                            ? undefined
                            : e.target.value === "null"
                              ? null
                              : (before?.[i] ?? ""),
                        )
                      }
                    >
                      {!before && <option value="default">默认</option>}
                      <option value="text">值</option>
                      {field.nullable && <option value="null">NULL</option>}
                    </select>
                  </>
                )}
              </div>
            );
          })}
        </div>
        <footer>
          <button className="secondary" onClick={close}>
            {writable ? "取消" : "关闭"}
          </button>
          {writable && (
            <button className="primary" disabled={!values.length} onClick={() => stage({ before, values })}>
              加入待提交
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}

export function Review({
  edits,
  fields,
  target,
  busy,
  back,
  submit,
}: {
  edits: Edit[];
  fields: Field[];
  target: string;
  busy: boolean;
  back: () => void;
  submit: () => void;
}) {
  return (
    <div className="db-overlay">
      <div className="db-dialog" role="dialog" aria-label="核对变更">
        <header>
          <strong>核对变更 · {edits.length} 行</strong>
        </header>
        <div className="db-diff">
          <p>{target}</p>
          {edits.map(({ before, values }, i) => (
            <section key={i}>
              <strong className={values ? "" : "db-danger"}>
                {!before ? "新增" : values ? "修改" : "删除"}
              </strong>
              {before &&
                fields.map(
                  (f, j) =>
                    f.primary && (
                      <code key={j}>
                        {f.name} = {value(before[j])}
                      </code>
                    ),
                )}
              {values?.map((c) => (
                <p key={c.index}>
                  {fields[c.index].name}　
                  {before && (
                    <>
                      <del>{value(before[c.index])}</del> →{" "}
                    </>
                  )}
                  <ins>{value(c.value)}</ins>
                </p>
              ))}
            </section>
          ))}
          <p>确认后写入数据库，任一行冲突将回滚本批变更。</p>
        </div>
        <footer>
          <button className="secondary" disabled={busy} onClick={back}>
            返回
          </button>
          <button className="primary" disabled={busy} onClick={submit}>
            确认提交
          </button>
        </footer>
      </div>
    </div>
  );
}

export function TableView({
  target,
  data,
  page,
  load,
  busy,
  write,
  edits,
  change,
  review,
  transfer,
}: {
  target: string;
  data: Data;
  page: Page;
  load: (page: Page) => void;
  busy: boolean;
  write: boolean;
  edits: Edit[];
  change: (edits: Edit[]) => void;
  review: () => void;
  transfer: (kind: "import" | "export") => void;
}) {
  const { grid, schema } = data;
  const [copied, feedback] = useState("");
  const [term, filter] = useState(page.filter);
  const [selected, select] = useState<number>();
  const [editing, edit] = useState<number>();
  const writable = write && schema.editable && !grid.binary;
  const locked = busy || !!edits.length;
  // One draft per existing row, then append any new rows to this page.
  const changes = new Map(edits.filter((e) => e.before).map((e) => [e.before, e]));
  const rows: Edit[] = grid.rows.map((before) => changes.get(before) ?? { before, values: [] });
  rows.push(...edits.filter((e) => !e.before));
  const current = selected === undefined ? undefined : rows[selected];
  const full = edits.length >= 200;
  const draft = editing !== undefined ? rows[editing] : undefined;
  async function copy() {
    const records = current ? [current] : rows;
    const values = records.map((row) => schema.fields.map((_, i) => changed(row, i) ?? null));
    try {
      await navigator.clipboard.writeText(clipboardText([schema.fields.map((f) => f.name), ...values]));
      feedback("已复制 " + values.length + " 行");
    } catch {
      feedback("复制失败");
    }
    window.setTimeout(() => feedback(""), 1800);
  }
  function stage(next?: Edit) {
    const others = edits.filter((e) => e !== draft);
    change(next ? [...others, next] : others);
    edit(undefined);
    select(undefined);
  }
  return (
    <div className="db-grid db-live-grid">
      <div className="db-tools">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!locked) load({ ...page, offset: 0, filter: term });
          }}
        >
          <Filter label="筛选全表，回车查询" value={term} change={filter} />
        </form>
        <button className="icon-btn" title="刷新表数据" disabled={locked} onClick={() => load(page)}>
          <RefreshCw />
        </button>
        <button
          className="icon-btn"
          title={current ? "复制选中行和列名" : "复制本页数据和列名"}
          disabled={!rows.length || !!edits.length || busy}
          onClick={copy}
        >
          <Copy />
        </button>
        {copied && (
          <span className="db-copy-feedback" role="status">
            {copied}
          </span>
        )}
        <div className="spacer" />
        {writable && (
          <>
            <button disabled={busy || edits.length >= 200} title="新增行" onClick={() => edit(rows.length)}>
              <Plus />
              <span>新增</span>
            </button>
            <button
              disabled={busy || !current?.values || (full && !current.values.length)}
              title="编辑行"
              onClick={() => edit(selected)}
            >
              <Pencil />
              <span>编辑</span>
            </button>
            <button
              disabled={busy || !current?.values || (full && !current.values.length)}
              title="删除行"
              onClick={() => {
                if (!current) return;
                const remaining = edits.filter((e) => e !== current);
                change(current.before ? [...remaining, { before: current.before, values: null }] : remaining);
                select(undefined);
              }}
            >
              <Trash2 />
              <span>删除</span>
            </button>
            <span className="divider" />
          </>
        )}
        <button
          disabled={locked || !writable}
          title={writable ? "导入 CSV，追加至此表" : "需要开启写入并选择可编辑的表"}
          onClick={() => transfer("import")}
        >
          <Upload />
          <span>导入 CSV</span>
        </button>
        <button
          disabled={locked || grid.binary}
          title="导出整表 CSV，包含未筛选的数据"
          onClick={() => transfer("export")}
        >
          <Download />
          <span>导出整表</span>
        </button>
      </div>
      {edits.length > 0 && (
        <div className="db-pending">
          <span>{edits.length} 行待提交</span>
          <div className="spacer" />
          <button
            disabled={busy}
            onClick={() => {
              change([]);
              select(undefined);
            }}
          >
            <Undo2 />
            撤销全部
          </button>
          <button className="primary" disabled={busy} onClick={review}>
            <Check />
            预览变更
          </button>
        </div>
      )}
      <div className="db-scroll">
        <table aria-label="表数据">
          <thead>
            <tr>
              <th className="db-order">#</th>
              {schema.fields.map((f, i) => {
                const active = page.sort === i;
                const Icon = !active ? ArrowUpDown : page.descending ? ArrowDown : ArrowUp;
                return (
                  <th key={i} aria-sort={active ? (page.descending ? "descending" : "ascending") : "none"}>
                    <button
                      disabled={locked}
                      title={f.kind}
                      onClick={() =>
                        load({
                          ...page,
                          offset: 0,
                          sort: active && page.descending ? null : i,
                          descending: active && !page.descending,
                        })
                      }
                    >
                      {f.primary && <KeyRound className="db-key" />}
                      <span>{f.name}</span>
                      <small>{f.kind}</small>
                      <Icon className="db-sort" />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, n) => (
              <tr
                key={n}
                tabIndex={0}
                aria-selected={selected === n}
                className={!row.values ? "removed" : row.values.length ? "modified" : ""}
                onClick={() => select(selected === n ? undefined : n)}
                onDoubleClick={() => {
                  if (!busy && row.values && (!full || row.values.length)) edit(n);
                }}
                onKeyDown={(e) => {
                  if (!busy && row.values && (!full || row.values.length) && e.key === "Enter") edit(n);
                }}
              >
                <th className="db-order">{row.before ? page.offset + n + 1 : "+"}</th>
                {schema.fields.map((_, i) => {
                  const v = changed(row, i);
                  return (
                    <td
                      key={i}
                      title={v ?? ""}
                      className={row.before && row.before[i] !== v ? "changed" : ""}
                    >
                      {value(v)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <p className="db-empty">{page.filter ? "没有匹配的行" : "当前页没有数据"}</p>}
      </div>
      <footer className="db-foot">
        <span>
          {!schema.editable || grid.binary ? "此对象仅支持浏览" : writable ? "双击编辑" : "双击查看行"}
        </span>
        <div className="spacer" />
        <span>{grid.rows.length ? page.offset + 1 + "–" + (page.offset + grid.rows.length) : 0} 行</span>
        <button
          className="icon-btn"
          aria-label="上一页"
          disabled={locked || !page.offset}
          onClick={() => load({ ...page, offset: Math.max(0, page.offset - page.limit) })}
        >
          <ChevronLeft />
        </button>
        <button
          className="icon-btn"
          aria-label="下一页"
          disabled={locked || !grid.more}
          onClick={() => load({ ...page, offset: page.offset + grid.rows.length })}
        >
          <ChevronRight />
        </button>
        <select
          value={page.limit}
          aria-label="每页行数"
          disabled={locked}
          onChange={(e) => load({ ...page, limit: Number(e.target.value), offset: 0 })}
        >
          {[20, 50, 100, 200].map((n) => (
            <option key={n} value={n}>
              {n} 行 / 页
            </option>
          ))}
        </select>
      </footer>
      {editing !== undefined && (
        <RowEditor
          target={target}
          fields={schema.fields}
          writable={writable}
          edit={draft ?? { before: null, values: [] }}
          close={() => edit(undefined)}
          stage={stage}
        />
      )}
    </div>
  );
}
