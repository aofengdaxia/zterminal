import assert from "node:assert/strict";
import test from "node:test";
import initSqlJs from "sql.js";
import { catalogs, displayRows, sampleQuery, schemaName } from "../src/preview/database.ts";
import { maxSqlLength, querySample } from "../src/preview/query.ts";

const SQL = await initSqlJs();
function run(sql, database = "ops", engine = "PostgreSQL") {
  return querySample(SQL, { engine, database, sql });
}

test("each object matches its SQL rows, fields and sample query in both explorers", () => {
  for (const engine of ["PostgreSQL", "MySQL"])
    for (const catalog of catalogs) {
      for (const table of catalog.tables) {
        const ref = schemaName(engine, catalog) + "." + table.name;
        const { data } = run("SELECT * FROM " + ref, catalog.name, engine);
        assert.deepEqual(
          data.columns.map((c) => c.name),
          table.columns.map((c) => c.name),
        );
        assert.deepEqual(data.rows, table.rows);
        assert.ok(run(sampleQuery(engine, catalog, table), catalog.name, engine).data.rows.length);
      }
    }
});

test("SQL joins, filtering, aggregation and sorting use the selected catalog", () => {
  const result = run(`-- 每个服务的部署数
    SELECT d.service, COUNT(*) AS deployments
    FROM public.deployments d JOIN services s ON s.service=d.service
    WHERE s.status='running'
    GROUP BY d.service ORDER BY deployments DESC LIMIT 1; -- end`);
  assert.deepEqual(result.data.rows, [["web-app", 2]]);
  assert.deepEqual(
    run("WITH t AS (SELECT * FROM incidents) SELECT count(*) FROM t WHERE resolved_at IS NULL").data.rows,
    [[2]],
  );
  assert.deepEqual(run("select actor from audit.events where id=501", "audit", "MySQL").data.rows, [
    ["alex"],
  ]);
  assert.match(run("SELECT * FROM events").error, /no such table/);
  assert.match(run("SELECT * FROM services", "audit").error, /no such table/);
  assert.match(run("SELECT * FROM services", "bad").error, /示例库/);
});

test("empty queries and SQL errors have defined outcomes; empty results retain their headers", () => {
  assert.match(run("  /* empty */ -- test").error, /输入/);
  assert.match(run("SELECT invalid FROM services").error, /no such column/);
  const result = run("SELECT id AS service_id FROM services WHERE 1=0");
  assert.deepEqual(result.data, { columns: [{ name: "service_id" }], rows: [], truncated: false });
  assert.deepEqual(run("SELECT 'one;two' as items; /* ok */").data.rows, [["one;two"]]);
});

test("reject writes, changes via WITH, multiple statements, pragmas and attachment", () => {
  for (const sql of [
    "DELETE FROM services",
    "/* read */ UPDATE services SET status='stopped'",
    "INSERT INTO services (id) VALUES (5)",
    "DROP TABLE services",
    "WITH t AS (SELECT 1) DELETE FROM services RETURNING id",
    "PRAGMA query_only = OFF",
    "ATTACH ':memory:' AS extra",
  ])
    assert.match(run(sql).error, /只读/, sql);
  for (const suffix of ["SELECT 2", "/* ok */ DELETE FROM services", "-- test\nPRAGMA query_only=OFF"])
    assert.match(run("SELECT 1; " + suffix).error, /一条/);
  assert.deepEqual(run("SELECT status FROM services where id=1").data.rows, [["running"]]);
});

test("limit query text, result size and columns before rendering", () => {
  assert.match(run("select 1" + " ".repeat(maxSqlLength)).error, /过长/);
  assert.match(run("SELECT 1\0;SELECT 2").error, /无效/);
  assert.match(run("select " + Array(65).fill(1).join(",")).error, /列/);
  assert.match(run("select hex(zeroblob(4096))").error, /内容过长/);
  const result = run("select 1 from services a, services b, services c");
  assert.equal(result.data.rows.length, 500);
  assert.ok(result.data.truncated);
});

test("grid filtering, sorting numbers and nullable values do not change catalog order", () => {
  const rows = [
    [9, "Web-app"],
    [20, null],
    [3, "web-2"],
    [1, "api"],
  ];
  assert.deepEqual(displayRows(rows, " Web ", { index: 0, descending: false }), [rows[2], rows[0]]);
  assert.deepEqual(
    displayRows(rows, "", { index: 0, descending: true }).map((r) => r[0]),
    [20, 9, 3, 1],
  );
  assert.deepEqual(displayRows(rows, "", { index: 1, descending: false })[0], rows[1]);
  assert.equal(rows[0][0], 9);
});
