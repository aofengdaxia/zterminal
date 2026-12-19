import { invoke } from "@tauri-apps/api/core";
import { macHostsSupported, terminalSupported } from "../owner";

export const liveDatabases = () => macHostsSupported() || terminalSupported();
export const engines = { mysql: "MySQL", postgres: "PostgreSQL" };
export type Profile = {
  engine: keyof typeof engines;
  name: string;
  host: string;
  port: number;
  database: string;
  user: string;
  tls: boolean;
  tunnel: { host_id: string; revision: string } | null;
};
export type Connection = { id: string; profile: Profile };
export type Table = { schema: string; name: string };
export type Relation = Table & { view: boolean };
export type Catalog = { databases: string[]; relations: Relation[]; more: boolean };
export type Session = Connection & { catalog: Catalog };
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
export type Data = { grid: Grid; schema: { fields: Field[]; editable: boolean; qualified: string } };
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
  | { kind: "apply"; table: Table; fields: string[]; edits: Edit[] }
  | { kind: "sql"; text: string; write: boolean }
  | { kind: "export_result"; token: string }
  | { kind: "export" | "import"; table: Table };
export type Connect = { op: "connect"; profile: Profile; save: boolean } | { op: "open"; key: string };
type Request =
  | Connect
  | { op: "list" }
  | { op: "forget"; key: string }
  | { op: "close" | "stop"; id: string }
  | { op: "write"; id: string; database: string; enable: boolean }
  | { op: "run"; id: string; database: string; job: Job };

export function request<T = void>(request: Request) {
  return invoke<T>("database_request", { request });
}
export function errorText(reason: unknown) {
  return typeof reason === "string" ? reason : "数据库操作失败，请检查连接后重试。";
}
export function closeSession(id: string) {
  void request({ op: "close", id }).catch(() => {});
}
