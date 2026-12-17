import type { SqlJsStatic } from "sql.js";
import { catalogs, schemaName, type Engine, type GridData, type Value } from "./database.ts";

export type QueryRequest = { engine: Engine; database: string; sql: string };
export type QueryResult = GridData & { truncated: boolean };
export type QueryOutcome = { data: QueryResult } | { error: string };
const readOnly = "示例库只读，只能运行 SELECT 或 WITH 查询。";
export const maxSqlLength = 12000;
const maxRows = 500;

// Ignore only complete leading comments. SQLite itself finds the statement boundary.
function skipComments(text: string) {
  return text.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, "");
}

export function querySample(SQL: SqlJsStatic, { engine, database, sql }: QueryRequest): QueryOutcome {
  const catalog = catalogs.find((item) => item.name === database);
  if (!catalog) return { error: "请选择一个示例库。" };
  if (sql.length > maxSqlLength || sql.includes("\0")) return { error: "SQL 过长或包含无效字符。" };
  const source = skipComments(sql);
  if (!source) return { error: "请先输入 SQL 查询。" };
  if (!/^(select|with)\b/i.test(source)) return { error: readOnly };

  const db = new SQL.Database();
  try {
    // Only identifiers from the static catalog enter the setup statements.
    const schema = schemaName(engine, catalog);
    db.run("PRAGMA hard_heap_limit = 16777216");
    db.run(`ATTACH DATABASE ':memory:' AS ${schema}`);
    for (const table of catalog.tables) {
      const name = schema + "." + table.name;
      if (table.view) {
        db.run(`CREATE VIEW ${name} AS ${table.view}`);
        continue;
      }
      const fields = table.columns.map(
        (c) => c.name + " " + c.type + (c.primary ? " PRIMARY KEY" : c.nullable ? "" : " NOT NULL"),
      );
      db.run(`CREATE TABLE ${name} (${fields.join(", ")})`);
      const insert = db.prepare(`INSERT INTO ${name} VALUES (${fields.map(() => "?").join(",")})`);
      try {
        for (const row of table.rows) insert.run(row);
      } finally {
        insert.free();
      }
    }
    db.run("PRAGMA query_only = ON");
    const statements = db.iterateStatements(source);
    for (const statement of statements) {
      if (skipComments(statements.getRemainingSQL()))
        return { error: "一次只能运行一条查询，请选中要运行的 SQL。" };
      const names = statement.getColumnNames();
      if (!names.length) return { error: readOnly };
      if (names.length > 64) return { error: "结果超过 64 列，请指定需要的字段。" };
      const rows: Value[][] = [];
      let size = 0;
      let truncated = false;
      while (statement.step()) {
        if (rows.length === maxRows) {
          truncated = true;
          break;
        }
        const row = statement
          .get()
          .map((value) => (value instanceof Uint8Array ? `[BLOB · ${value.length} B]` : value));
        size += row.reduce<number>((count, value) => count + String(value).length, 0);
        if (size > 1_000_000 || row.some((value) => typeof value === "string" && value.length > 4096))
          return { error: "结果内容过长，请减少字段或行数。" };
        rows.push(row);
      }
      return { data: { columns: names.map((name) => ({ name })), rows, truncated } };
    }
    return { error: "请先输入 SQL 查询。" };
  } catch (e) {
    const detail = e instanceof Error ? e.message : "请检查语法和表名。";
    return { error: /readonly/i.test(detail) ? readOnly : detail };
  } finally {
    db.close();
  }
}
