// This catalog is shared by the explorer, the grid and the disposable SQL worker.
export type Engine = "PostgreSQL" | "MySQL";
export type Value = number | string | null;
export type Column = {
  name: string;
  type?: string;
  primary?: boolean;
  nullable?: boolean;
};
export type GridData = { columns: Column[]; rows: Value[][] };
export type Relation = GridData & { name: string; view?: string };
export type Catalog = { name: string; tables: Relation[] };

function column(name: string, type = "varchar", nullable = false): Column {
  return { name, type, primary: name === "id", nullable };
}
const id = column("id", "integer");
const service = column("service");
const status = column("status");
const region = column("region");
const services: Relation = {
  name: "services",
  columns: [
    id,
    service,
    status,
    column("port", "integer"),
    region,
    column("replicas", "integer"),
    column("updated_at", "timestamp"),
  ],
  rows: [
    [1, "nginx-proxy", "running", 443, "cn-east", 3, "2026-12-17 10:28:14"],
    [2, "web-app", "running", 3000, "cn-east", 6, "2026-12-17 10:24:50"],
    [3, "postgres-db", "running", 5432, "cn-north", 2, "2026-12-17 10:19:22"],
    [4, "redis-cache", "running", 6379, "cn-north", 3, "2026-12-17 10:12:07"],
    [5, "report-worker", "stopped", 9000, "cn-east", 0, "2026-12-17 09:56:10"],
    [6, "data-sync", "running", 9001, "cn-east", 2, "2026-12-17 09:49:23"],
    [7, "api-gateway", "running", 8080, "cn-south", 5, "2026-12-17 09:31:45"],
    [8, "auth-service", "running", 8001, "cn-east", 4, "2026-12-17 09:26:03"],
    [9, "job-scheduler", "starting", 9100, "cn-north", 1, "2026-12-17 09:19:08"],
    [10, "object-store", "running", 9200, "cn-south", 3, "2026-12-17 09:15:37"],
    [11, "order-service", "running", 8020, "cn-east", 4, "2026-12-17 09:04:59"],
    [12, "metrics-agent", "running", 9090, "cn-north", 2, "2026-12-17 08:51:27"],
    [13, "log-collector", "running", 5044, "cn-south", 2, "2026-12-17 08:45:18"],
    [14, "mail-worker", "stopped", 9400, "cn-south", 0, "2026-12-17 08:36:34"],
    [15, "search-index", "running", 9300, "cn-east", 3, "2026-12-17 08:22:05"],
    [16, "message-queue", "running", 5672, "cn-north", 3, "2026-12-17 08:17:09"],
    [17, "push-service", "running", 8010, "cn-south", 4, "2026-12-17 08:11:26"],
    [18, "image-proxy", "running", 8888, "cn-east", 2, "2026-12-17 07:59:11"],
    [19, "audit-stream", "running", 8120, "cn-north", 2, "2026-12-17 07:49:35"],
    [20, "snapshot-job", "stopped", 8510, "cn-east", 0, "2026-12-17 07:41:16"],
    [21, "billing-api", "running", 8110, "cn-south", 3, "2026-12-17 07:38:57"],
    [22, "trace-agent", "running", 9411, "cn-east", 2, "2026-12-17 07:32:06"],
  ],
};
const deployments: Relation = {
  name: "deployments",
  columns: [
    id,
    service,
    column("version"),
    status,
    column("duration"),
    column("deployed_at", "timestamp"),
  ],
  rows: [
    [301, "web-app", "v2.8.1", "success", "22s", "2026-12-16 12:43:17"],
    [302, "report-worker", "v1.6.0", "failed", "16s", "2026-12-16 13:12:58"],
    [303, "data-sync", "v2.0.1", "success", "31s", "2026-12-16 18:25:32"],
    [304, "web-app", "v2.8.2", "success", "18s", "2026-12-17 08:48:06"],
    [305, "auth-service", "v3.6.4", "success", "27s", "2026-12-17 09:02:27"],
    [306, "api-gateway", "v4.1.5", "success", "21s", "2026-12-17 09:17:12"],
    [307, "mail-worker", "v1.0.3", "failed", "14s", "2026-12-17 09:35:38"],
    [308, "order-service", "v2.4.1", "success", "25s", "2026-12-17 10:05:14"],
  ],
};
const hosts: Relation = {
  name: "hosts",
  columns: [id, column("hostname"), column("address"), region, column("os"), status],
  rows: [
    [1, "web-prod-01", "10.0.1.12", "cn-east", "Ubuntu", "online"],
    [2, "api-prod-02", "10.0.1.15", "cn-south", "Debian", "online"],
    [3, "db-primary", "10.0.1.20", "cn-north", "Rocky Linux", "online"],
    [4, "staging-01", "10.0.2.10", "cn-east", "Ubuntu", "online"],
    [5, "dev-sandbox", "10.0.2.18", "cn-north", "Debian", "offline"],
  ],
};
const incidents: Relation = {
  name: "incidents",
  columns: [id, service, column("severity"), column("summary"), column("resolved_at", "timestamp", true)],
  rows: [
    [81, "api-gateway", "warning", "接口延迟升高", "2026-12-16 11:49:07"],
    [82, "report-worker", "critical", "任务进程意外退出", null],
    [83, "postgres-db", "warning", "连接池使用率超过 85%", "2026-12-17 08:52:11"],
    [84, "mail-worker", "critical", "队列消费中断", null],
  ],
};
const running: Relation = {
  name: "running_services",
  view: "SELECT * FROM services WHERE status = 'running'",
  columns: services.columns.map((c) => ({ ...c, primary: false })),
  rows: services.rows.filter((row) => row[2] === "running"),
};
const events: Relation = {
  name: "events",
  columns: [id, column("actor"), column("action"), column("target"), column("created_at", "timestamp")],
  rows: [
    [501, "alex", "deploy", "web-app", "2026-12-17 08:48:06"],
    [502, "ops", "restart", "redis-cache", "2026-12-17 08:56:17"],
    [503, "ci-bot", "deploy", "auth-service", "2026-12-17 09:02:27"],
    [504, "alex", "deploy", "api-gateway", "2026-12-17 09:17:12"],
    [505, "ci-bot", "deploy", "mail-worker", "2026-12-17 09:35:38"],
  ],
};
const logins: Relation = {
  name: "logins",
  columns: [id, column("actor"), column("hostname"), status, column("created_at", "timestamp")],
  rows: [
    [911, "alex", "web-prod-01", "success", "2026-12-17 08:41:59"],
    [912, "ops", "db-primary", "success", "2026-12-17 08:55:33"],
    [913, "ci-bot", "staging-01", "failed", "2026-12-17 08:57:20"],
    [914, "alex", "api-prod-02", "success", "2026-12-17 09:12:43"],
  ],
};

export const catalogs: Catalog[] = [
  { name: "ops", tables: [services, deployments, hosts, incidents, running] },
  { name: "audit", tables: [events, logins] },
];

export function schemaName(engine: Engine, catalog: Catalog) {
  return engine === "PostgreSQL" ? "public" : catalog.name;
}

export function sampleQuery(engine: Engine, catalog: Catalog, table: Relation) {
  const from = schemaName(engine, catalog) + "." + table.name;
  if (table === services)
    return `SELECT service, port, region,
       replicas, updated_at
FROM ${from}
WHERE status = 'running'
ORDER BY replicas DESC, id
LIMIT 10;`;
  return `SELECT *
FROM ${from}
ORDER BY id DESC
LIMIT 100;`;
}

export type Sort = { index: number; descending: boolean };
export function displayRows(rows: Value[][], query: string, sort?: Sort) {
  const term = query.trim().toLowerCase();
  const matches = rows.filter(
    (row) => !term || row.some((value) => String(value).toLowerCase().includes(term)),
  );
  if (!sort) return matches;
  return matches.sort((a, b) => {
    const x = a[sort.index],
      y = b[sort.index];
    const order =
      x === y
        ? 0
        : x === null
          ? -1
          : y === null
            ? 1
            : typeof x === "number" && typeof y === "number"
              ? x - y
              : String(x).localeCompare(String(y), "zh-CN", { numeric: true });
    return sort.descending ? -order : order;
  });
}
