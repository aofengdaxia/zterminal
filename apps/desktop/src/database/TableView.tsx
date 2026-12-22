import { useEffect, useRef, useState } from "react";
import { ActionMenu, type MenuPoint } from "../ActionMenu";
import { batchLimit, cellValue, rowsWithDrafts, markedRows, selection, setCell } from "./rowEdits";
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
function RowEditor({
  target,
  fields,
  edit,
  writable,
  enable,
  close,
  stage,
}: {
  target: string;
  fields: Field[];
  edit: Edit;
  writable: boolean;
  enable?: () => void;
  close: () => void;
  stage: (edit: Edit) => void;
}) {
  const { before } = edit;
  const [draft, set] = useState(() => fields.map((_, i) => cellValue(edit, i)));
  const dirty = writable && draft.some((v, i) => v !== cellValue(edit, i));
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
          {enable && (
            <button className="primary" onClick={enable}>
              开启写入并编辑
            </button>
          )}
          {writable && (
            <button
              className="primary"
              disabled={!values.length && !(before && edit.values?.length)}
              onClick={() => stage({ before, values })}
            >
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
          <p className="db-stat">
            新增 {edits.filter((row) => !row.before).length} · 修改{" "}
            {edits.filter((row) => row.before && row.values).length} · 删除{" "}
            {edits.filter((row) => !row.values).length}
          </p>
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
                  <span className="db-field-name">{fields[c.index].name}</span>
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

function BatchEditor({
  fields,
  count,
  target,
  close,
  submit,
}: {
  fields: Field[];
  count: number;
  target: string;
  close: () => void;
  submit: (index: number, value: string | null) => void;
}) {
  const editable = fields
    .map((field, index) => ({ field, index }))
    .filter(({ field }) => !field.primary && !field.generated);
  const [index, choose] = useState(editable[0].index);
  const [kind, type] = useState("text");
  const [text, input] = useState("");
  const field = fields[index];
  useCloseWarning(text || kind !== "text" ? target + " 有尚未加入待提交的批量修改。" : undefined);
  return (
    <div
      className="db-overlay"
      onKeyDown={(e) => {
        if (e.key === "Escape") close();
      }}
    >
      <div className="db-dialog db-form" role="dialog" aria-label="批量修改">
        <header>
          <strong>批量修改 · {count} 行</strong>
          <div className="spacer" />
          <button className="icon-btn" aria-label="取消批量修改" onClick={close}>
            <X />
          </button>
        </header>
        <div className="db-form-body">
          <small>{target}</small>
          <label>
            要更新的字段
            <select
              value={index}
              onChange={(e) => {
                choose(Number(e.target.value));
                type("text");
                input("");
              }}
            >
              {editable.map(({ field, index }) => (
                <option key={index} value={index}>
                  {field.name} · {field.kind}
                </option>
              ))}
            </select>
          </label>
          <label>
            设置为
            <select value={kind} onChange={(e) => type(e.target.value)}>
              <option value="text">指定值</option>
              <option value="empty">空字符串</option>
              {field.nullable && <option value="null">NULL</option>}
            </select>
          </label>
          {kind === "text" && (
            <textarea
              rows={3}
              aria-label="批量新值"
              autoFocus
              placeholder="输入这批记录的新值"
              value={text}
              onChange={(e) => input(e.target.value)}
            />
          )}
          <p>
            仅更新所选 {count} 行的 <b>{field.name}</b> 字段，其他字段的待提交修改会保留。
          </p>
        </div>
        <footer>
          <button className="secondary" onClick={close}>
            取消
          </button>
          <button
            className="primary"
            disabled={kind === "text" && !text}
            onClick={() => submit(index, kind === "null" ? null : kind === "empty" ? "" : text)}
          >
            加入待提交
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
  authorize,
  drafting,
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
  authorize: (action?: () => void) => void;
  drafting: (active: boolean) => void;
}) {
  const { grid, schema } = data;
  const [copied, feedback] = useState("");
  const [term, filter] = useState(page.filter);
  const [selected, select] = useState(new Set<number>());
  const anchor = useRef<number | undefined>(undefined);
  const [editing, edit] = useState<number>();
  const [batch, setBatch] = useState(false);
  const [inline, setInline] = useState<{ row: number; col: number; text: string }>();
  const [menu, setMenu] = useState<MenuPoint>();
  const rows = rowsWithDrafts(grid.rows, edits);
  const indices = Array.from(selected).sort((a, b) => a - b);
  const count = indices.length;
  const draft = editing !== undefined ? rows[editing] : undefined;
  const editable = schema.editable && !grid.binary;
  const insertable = schema.insertable && !grid.binary;
  const inEditor = editing !== undefined || batch || !!inline;
  const filterPending = term !== page.filter;
  const filterLocked = busy || inEditor || !!edits.length;
  // A failed or unsubmitted filter leaves the previous page on screen.
  // Never apply a bulk action to that page under a different search term.
  const frozen = busy || inEditor || filterPending;
  const locked = filterLocked || filterPending;
  const canEdit = (r: Edit) => r.values && (r.before ? editable : insertable);
  const revisable =
    count > 0 &&
    indices.every((i) => canEdit(rows[i])) &&
    (count === 1 || schema.fields.some((f) => !f.generated && !f.primary));
  const canUndo = indices.some((i) => edits.includes(rows[i]));
  const changedCount = indices.filter((i) => !edits.includes(rows[i])).length;
  const full = edits.length + changedCount > batchLimit;
  const hasNew = edits.length < batchLimit;
  const all = rows.length > 0 && count === rows.length;
  const hasInput = !!inline && inline.text !== (cellValue(rows[inline.row], inline.col) ?? "");
  useCloseWarning(hasInput ? target + " 有尚未加入待提交的单元格修改。" : undefined);
  useEffect(() => {
    drafting(inEditor);
    return () => drafting(false);
  }, [inEditor, drafting]);

  function reset() {
    select(new Set());
    anchor.current = undefined;
  }
  function pick(n: number, e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }, toggle = false) {
    if (frozen) return;
    select(selection(selected, n, anchor.current, e.shiftKey, toggle || e.metaKey || e.ctrlKey));
    if (!e.shiftKey || anchor.current === undefined) anchor.current = n;
  }
  function toggleAll() {
    if (frozen) return;
    select(all ? new Set() : new Set(rows.map((_, i) => i)));
    anchor.current = undefined;
  }
  function stage(next: Edit) {
    const add = editing === rows.length;
    const updated = add ? [...edits, next] : markedRows(rows, new Set([editing!]), () => next);
    change(updated);
    edit(undefined);
    reset();
  }
  function update(marked: Set<number>, column: number, text: string | null) {
    change(markedRows(rows, marked, (row) => setCell(row, column, text)));
    setBatch(false);
    setInline(undefined);
    reset();
  }
  function begin(n: number, col?: number) {
    const row = rows[n];
    if (frozen || !row?.values) return;
    if (!write || !canEdit(row)) {
      edit(n);
      return;
    }
    if (!hasNew && !edits.includes(row)) return;
    const f = col === undefined ? undefined : schema.fields[col];
    const text = col === undefined ? undefined : cellValue(row, col);
    if (
      col !== undefined &&
      f &&
      !f.generated &&
      !(row.before && f.primary) &&
      typeof text === "string" &&
      !/[\r\n]/.test(text)
    )
      setInline({ row: n, col, text });
    else edit(n);
  }
  function modify() {
    if (!revisable || full || frozen) return;
    authorize(() => (count > 1 ? setBatch(true) : edit(indices[0])));
  }
  function remove() {
    if (!count || frozen || full || !indices.every((n) => canEdit(rows[n]))) return;
    authorize(() => {
      change(markedRows(rows, selected, "remove"));
      reset();
    });
  }
  function undo() {
    change(markedRows(rows, selected, "undo"));
    reset();
  }
  const deletable = !!count && !full && indices.every((i) => canEdit(rows[i]));
  function add() {
    if (!frozen && hasNew && insertable) authorize(() => edit(rows.length));
  }
  async function copy() {
    const records = count ? indices.map((i) => rows[i]) : rows;
    const values = records.map((row) => schema.fields.map((_, i) => cellValue(row, i) ?? null));
    try {
      await navigator.clipboard.writeText(clipboardText([schema.fields.map((f) => f.name), ...values]));
      feedback("已复制 " + values.length + " 行");
    } catch {
      feedback("复制失败");
    }
    window.setTimeout(() => feedback(""), 1800);
  }
  const editLabel = count > 1 ? "批量修改" : "编辑行";
  const deleteLabel = count > 1 ? "批量删除" : "删除行";
  const hint =
    grid.binary || !insertable
      ? "此对象仅支持浏览"
      : !editable
        ? "无主键 · 只可新增"
        : write
          ? "双击改单元格 · Shift 连选"
          : "双击查看 · 编辑时确认写入";
  return (
    <div className="db-grid db-live-grid">
      <div className="db-tools">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!filterLocked) load({ ...page, offset: 0, filter: term });
          }}
        >
          <Filter label="筛选全表，回车查询" value={term} change={filter} query={{
            disabled: filterLocked,
            applied: page.filter,
            clear() {
              filter("");
              if (page.filter) load({ ...page, offset: 0, filter: "" });
            },
          }}/>
        </form>
        <button className="icon-btn" title="刷新表数据" disabled={locked} onClick={() => load(page)}>
          <RefreshCw />
        </button>
        <button
          className="icon-btn"
          title={count ? "复制选中行和列名" : "复制本页数据和列名"}
          disabled={!rows.length || frozen}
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
        <button disabled={frozen || !hasNew || !insertable} title="新增行" aria-label="新增行" onClick={add}>
          <Plus />
          <span>新增</span>
        </button>
        <button
          disabled={frozen || !revisable || full}
          title={editLabel}
          aria-label={editLabel}
          onClick={modify}
        >
          <Pencil />
          <span>{count > 1 ? "批量修改" : "编辑"}</span>
        </button>
        <button
          className="db-danger"
          disabled={frozen || !deletable}
          title={deleteLabel}
          aria-label={deleteLabel}
          onClick={remove}
        >
          <Trash2 />
          <span>{count > 1 ? "批量删除" : "删除"}</span>
        </button>
        <span className="divider" />
        <button
          disabled={locked || !editable}
          title="导入 CSV，追加至此表"
          aria-label="导入 CSV"
          onClick={() => transfer("import")}
        >
          <Upload />
          <span>导入 CSV</span>
        </button>
        <button
          disabled={locked || grid.binary}
          title="导出整表 CSV，包含未筛选的数据"
          aria-label="导出整表"
          onClick={() => transfer("export")}
        >
          <Download />
          <span>导出整表</span>
        </button>
      </div>
      {filterPending && <div className="db-filter-pending" role="status">
        <span>筛选尚未生效 · 当前显示{page.filter ? "“" + page.filter + "”的结果" : "未筛选的数据"}</span>
        <button disabled={busy} onClick={() => filter(page.filter)}>恢复条件 <kbd>Esc</kbd></button>
      </div>}
      {edits.length > 0 && (
        <div className="db-pending">
          <span>{edits.length} 行待提交</span>
          <div className="spacer" />
          {canUndo && (
            <button disabled={frozen} onClick={undo}>
              <Undo2 />
              撤销所选
            </button>
          )}
          <button
            disabled={frozen}
            onClick={() => {
              change([]);
              reset();
            }}
          >
            <Undo2 />
            撤销全部
          </button>
          <button className="primary" disabled={frozen} onClick={review}>
            <Check />
            预览变更
          </button>
        </div>
      )}
      <div className="db-scroll">
        <table aria-label="表数据">
          <thead>
            <tr>
              <th className="db-order">
                <div>
                  <input
                    type="checkbox"
                    aria-label="全选当前页"
                    title="仅选择本页"
                    checked={all}
                    ref={(node) => {
                      if (node) node.indeterminate = count > 0 && !all;
                    }}
                    disabled={!rows.length || frozen}
                    onChange={toggleAll}
                  />
                  <span>#</span>
                </div>
              </th>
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
                aria-selected={selected.has(n)}
                className={!row.values ? "removed" : row.values.length ? "modified" : ""}
                onClick={(e) => pick(n, e)}
                onDoubleClick={() => begin(n)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (frozen) return;
                  if (!selected.has(n)) {
                    select(new Set([n]));
                    anchor.current = n;
                  }
                  setMenu({ x: e.clientX, y: e.clientY, trigger: e.currentTarget });
                }}
                onKeyDown={(e) => {
                  if (frozen || e.target !== e.currentTarget) return;
                  if (e.key === "Enter") begin(n);
                  if (e.key === " ") {
                    e.preventDefault();
                    pick(n, e, true);
                  }
                  if (e.key === "Escape") reset();
                }}
              >
                <th
                  className="db-order"
                  onClick={(e) => {
                    e.stopPropagation();
                    pick(n, e, true);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <div>
                    <input
                      type="checkbox"
                      aria-label={"选择第 " + (n + 1) + " 行"}
                      disabled={frozen}
                      checked={selected.has(n)}
                      onChange={() => {}}
                    />
                    <span>{row.before ? page.offset + n + 1 : "+"}</span>
                  </div>
                </th>
                {schema.fields.map((field, i) => {
                  const v = cellValue(row, i);
                  const active = inline?.row === n && inline.col === i;
                  return (
                    <td
                      key={i}
                      title={v ?? ""}
                      className={active ? "editing" : row.before && row.before[i] !== v ? "changed" : ""}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        begin(n, i);
                      }}
                    >
                      {active ? (
                        <form
                          className="db-cell"
                          onClick={(e) => e.stopPropagation()}
                          onSubmit={(e) => {
                            e.preventDefault();
                            update(new Set([n]), i, inline.text);
                          }}
                        >
                          <input
                            autoFocus
                            aria-label={field.name}
                            value={inline.text}
                            onFocus={(e) => e.target.select()}
                            onChange={(e) => setInline({ ...inline, text: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing) return;
                              if (e.key === "Escape") {
                                e.preventDefault();
                                setInline(undefined);
                              }
                            }}
                          />
                          <button type="submit" aria-label="加入待提交" title="加入待提交 · Enter">
                            <Check />
                          </button>
                          <button
                            type="button"
                            aria-label="取消编辑"
                            title="取消 · Esc"
                            onClick={() => setInline(undefined)}
                          >
                            <X />
                          </button>
                        </form>
                      ) : (
                        value(v)
                      )}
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
          {count ? (
            <button onClick={reset} disabled={frozen} title="清空选择">
              已选 {count} 行 <X />
            </button>
          ) : (
            <span className="db-help">{hint}</span>
          )}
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
          writable={write && (draft?.before ? editable : insertable)}
          enable={!busy && !write && editable && draft?.before ? () => authorize() : undefined}
          edit={draft ?? { before: null, values: [] }}
          close={() => edit(undefined)}
          stage={stage}
        />
      )}
      {batch && (
        <BatchEditor
          fields={schema.fields}
          count={count}
          target={target}
          close={() => setBatch(false)}
          submit={(index, next) => update(selected, index, next)}
        />
      )}
      {menu && (
        <ActionMenu
          at={menu}
          title={count + " 行 · " + schema.qualified}
          close={() => setMenu(undefined)}
          actions={[
            { label: "复制选中行", icon: Copy, run: () => void copy() },
            { label: "新增行", icon: Plus, run: add, disabled: !hasNew || !insertable, separate: true },
            { label: editLabel, icon: Pencil, run: modify, disabled: !revisable || full },
            { label: deleteLabel, icon: Trash2, run: remove, disabled: !deletable, danger: true },
            { label: "撤销所选", icon: Undo2, run: undo, disabled: !canUndo, separate: true },
          ]}
        />
      )}
    </div>
  );
}
