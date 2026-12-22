import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  KeyRound,
  Search,
  X,
} from "lucide-react";
import { displayRows, type Value, type GridData, type Sort } from "./database";

export function Filter({
  label,
  value,
  change,
  query,
}: {
  label: string;
  value: string;
  change: (value: string) => void;
  query?: { applied: string; disabled: boolean; clear: () => void };
}) {
  const field = useRef<HTMLInputElement>(null);
  return (
    <div className="db-filter">
      {query ? <button type="submit" title="查询全表" aria-label="查询全表" disabled={query.disabled}>
        <Search aria-hidden />
      </button> : <Search aria-hidden />}
      <input
        ref={field}
        placeholder={label}
        aria-label={label}
        value={value}
        disabled={query?.disabled}
        spellCheck={false}
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.nativeEvent.isComposing && (value || query?.applied)) {
            e.preventDefault();
            e.stopPropagation();
            change(query?.applied ?? "");
          }
        }}
      />
      {value && (
        <button
          type="button"
          disabled={query?.disabled}
          aria-label={`清空${label}`}
          onClick={() => {
            if (query) query.clear();
            else change("");
            field.current?.focus();
          }}
        >
          <X />
        </button>
      )}
    </div>
  );
}

const statusColors: Record<string, string> = {
  running: "green",
  online: "green",
  success: "green",
  starting: "yellow",
  stopped: "red",
  offline: "red",
  failed: "red",
};
function cell(column: string, value: Value) {
  if (value === null) return <i>NULL</i>;
  if (typeof value === "number") return <span className="db-number">{value}</span>;
  if (column === "status" && Object.hasOwn(statusColors, value))
    return <span className={"db-state " + statusColors[value]}>{value}</span>;
  return value;
}

export function clipboardText(records: Value[][]) {
  return records
    .map((row) =>
      row.map((value) => (value === null ? "NULL" : String(value).replace(/[\t\r\n]/g, " "))).join("\t"),
    )
    .join("\n");
}

export function DataGrid({
  data,
  label,
  caption,
  truncated,
}: {
  data: GridData;
  label: string;
  caption?: string;
  truncated?: boolean;
}) {
  const [term, filter] = useState("");
  const [sort, order] = useState<Sort>();
  const [page, go] = useState(0);
  const [size, setSize] = useState(20);
  const [copied, setCopied] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const { columns, rows } = data;
  const matches = displayRows(rows, term, sort);
  const start = page * size;
  const end = Math.min(start + size, matches.length);
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [sort, page, size, term]);
  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(""), 1800);
    return () => clearTimeout(timeout);
  }, [copied]);

  async function copy() {
    const records = [columns.map((c) => c.name), ...matches];
    try {
      await navigator.clipboard.writeText(clipboardText(records));
      setCopied("已复制");
    } catch {
      setCopied("复制失败");
    }
  }

  return (
    <div className="db-grid">
      <div className="db-tools">
        {caption && (
          <span className="db-caption" role="status">
            {caption}
          </span>
        )}
        <Filter
          label="筛选行"
          value={term}
          change={(value) => {
            filter(value);
            go(0);
          }}
        />
        <div className="spacer" />
        <button
          className="icon-btn"
          title="复制全部筛选结果（含列名）"
          aria-label="复制筛选结果"
          disabled={!matches.length}
          onClick={copy}
        >
          {copied === "已复制" ? <Check className="success" /> : <Copy />}
        </button>
        {copied && (
          <span className="db-copy-feedback" role="status">
            {copied}
          </span>
        )}
        <span className="divider" />
        <span className="db-range">
          {matches.length ? `${start + 1}–${end} / ` : ""}
          {matches.length}
          {truncated ? "+" : ""} 行
        </span>
        <button className="icon-btn" aria-label="上一页" onClick={() => go(page - 1)} disabled={!page}>
          <ChevronLeft />
        </button>
        <button
          className="icon-btn"
          aria-label="下一页"
          onClick={() => go(page + 1)}
          disabled={end === matches.length}
        >
          <ChevronRight />
        </button>
      </div>
      <div className="db-scroll" ref={scroll}>
        <table aria-label={label}>
          <thead>
            <tr>
              <th className="db-order" scope="col">
                #
              </th>
              {columns.map(({ name, type, primary }, i) => {
                const current = sort?.index === i;
                const Icon = !current ? ArrowUpDown : sort.descending ? ArrowDown : ArrowUp;
                return (
                  <th
                    key={i}
                    scope="col"
                    aria-sort={current ? (sort.descending ? "descending" : "ascending") : "none"}
                  >
                    <button
                      title={name + (type ? " · " + type : "")}
                      onClick={() => {
                        order(current && sort.descending ? undefined : { index: i, descending: current });
                        go(0);
                      }}
                    >
                      {primary && <KeyRound className="db-key" aria-label="主键" />}
                      <span>{name}</span>
                      {type && <small>{type}</small>}
                      <Icon className="db-sort" aria-hidden />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {matches.slice(start, end).map((row, n) => (
              <tr key={n}>
                <th className="db-order" scope="row">
                  {start + n + 1}
                </th>
                {row.map((value, i) => (
                  <td key={i} title={String(value)}>
                    {cell(columns[i].name, value)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {!matches.length && <p className="db-empty">{term ? "没有匹配的行" : "查询返回 0 行"}</p>}
      </div>
      <footer className="db-foot">
        <span>
          {truncated
            ? "结果已截断，显示前 " + rows.length + " 行"
            : `${rows.length} 行 · ${columns.length} 列`}
        </span>
        <div className="spacer" />
        <select
          value={size}
          aria-label="每页行数"
          onChange={(e) => {
            setSize(Number(e.target.value));
            go(0);
          }}
        >
          {[10, 20, 50, 100].map((n) => (
            <option key={n} value={n}>
              {n} 行 / 页
            </option>
          ))}
        </select>
      </footer>
    </div>
  );
}
