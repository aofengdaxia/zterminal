import { type Channel, invoke } from "@tauri-apps/api/core";
import { localTerminalSupported } from "../owner";

export const liveDatabases = () => localTerminalSupported();
export const engines = { mysql: "MySQL", postgres: "PostgreSQL" };
export const environments = { development: "开发", test: "测试", production: "生产" } as const;
export type Profile = {
  environment?: keyof typeof environments;
  engine: keyof typeof engines;
  name: string;
  host: string;
  port: number;
  database: string;
  user: string;
  tls: boolean;
  custom_ca?: boolean;
  tunnel: { host_id: string; revision: string } | null;
};
export type Connection = { id: string; profile: Profile };
export type Table = { schema: string; name: string };
export type Relation = Table & { view: boolean };
export type Catalog = { databases: string[]; relations: Relation[]; more: boolean };
export type Session = Connection & { catalog: Catalog; via?: string };
export type Field = {
  name: string;
  kind: string;
  primary: boolean;
  generated: boolean;
  nullable: boolean;
  default: string | null;
};
export type Row = (string | null)[];
export type Grid = { columns: string[]; rows: Row[]; more: boolean; affected: number; binary: boolean };
export type Schema = { fields: Field[]; editable: boolean; insertable: boolean; qualified: string };
export type Data = { grid: Grid; schema: Schema };
export type Alter =
  | { op: "add"; name: string; datatype: string; nullable: boolean }
  | { op: "rename"; column: string; name: string }
  | { op: "modify"; column: string; datatype: string | null; nullable: boolean }
  | { op: "drop"; column: string }
  | { op: "clone" | "rename_table"; name: string };
export type Page = {
  limit: number;
  offset: number;
  filter: string;
  sort: number | null;
  descending: boolean;
};
export type Edit = { before: Row | null; values: { index: number; value: string | null }[] | null };
export type Query = { grid: Grid; token: string };
export type Job =
  | { kind: "catalog" | "backup" | "restore" }
  | { kind: "data"; table: Table; page: Page }
  | { kind: "apply"; table: Table; fields: Field[]; edits: Edit[] }
  | { kind: "structure" | "definition" | "backup_table"; table: Table }
  | { kind: "alter"; table: Table; fields: Field[]; change: Alter }
  | { kind: "sql"; text: string; write: boolean }
  | { kind: "export_result"; token: string }
  | { kind: "export" | "import"; table: Table };
export type Connect =
  | { op: "connect"; profile: Profile; save: boolean; replace?: string }
  | { op: "open"; key: string }
  | { op: "enter"; ticket: string; save: boolean };
export type Probe = {
  ticket: string | null;
  version: string;
  tools?: {
    name: "pg_dump" | "pg_restore" | "mysqldump" | "mysql";
    version: string | null;
    state: "detected" | "older" | "mysql_required" | "unknown" | "missing";
  }[];
  elapsed_ms: number;
  objects: number;
  more: boolean;
};
export type TestConnection = {
  op: "test";
  source: { kind: "draft"; profile: Profile; replace?: string } | { kind: "saved"; key: string };
};
type Request =
  | Connect
  | TestConnection
  | { op: "release"; ticket: string }
  | { op: "cancel_connect"; attempt: string }
  | { op: "list" }
  | { op: "forget"; key: string }
  | { op: "close" | "stop"; id: string }
  | { op: "write"; id: string; database: string; enable: boolean }
  | { op: "run"; id: string; database: string; job: Job };

export const stages = {
  certificate: "选择 CA 证书",
  password: "在系统窗口输入密码",
  confirm: "确认保存",
  tunnel: "建立 SSH 隧道",
  login: "连接数据库并验证身份",
  catalog: "读取数据库和表",
  tools: "检查本机备份与恢复工具",
  saving: "加密保存到本机",
};
export type Stage = keyof typeof stages;
export function request<T = void>(request: Request, attempt?: string, progress?: Channel<Stage>) {
  return invoke<T>("database_request", { request, attempt, progress });
}
export function errorText(reason: unknown) {
  if (reason === "tls_unavailable")
    return "当前数据库端口不支持 TLS。请核对端口或在服务端开启 TLS，连接已停止。";
  if (reason === "tls_unknown_issuer")
    return "TLS 证书颁发机构不受信任。请检查服务器证书链，或使用数据库提供方的 CA 证书。";
  return typeof reason === "string" ? reason : "数据库操作失败，请检查连接后重试。";
}
export function closeSession(id: string) {
  void request({ op: "close", id }).catch(() => {});
}
