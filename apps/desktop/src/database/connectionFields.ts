import type { Profile } from "./client";
import type { SavedHost } from "../owner";

export function sshHost(profile: Profile, hosts: SavedHost[]) {
  const tunnel = profile.tunnel;
  return tunnel
    ? hosts.find((host) => host.id === tunnel.host_id && host.revision === tunnel.revision)?.profile
    : undefined;
}

export function defaults(engine: Profile["engine"]): Profile {
  const pg = engine === "postgres";
  return {
    name: "",
    engine,
    port: pg ? 5432 : 3306,
    host: "127.0.0.1",
    user: pg ? "postgres" : "",
    database: pg ? "postgres" : "",
    tls: true,
    tunnel: null,
  };
}

export const endpoint = (p: Profile) =>
  p.user + "@" + (p.host.includes(":") ? "[" + p.host + "]" : p.host) + ":" + p.port;

export function changeEngine(profile: Profile, engine: Profile["engine"]) {
  const old = defaults(profile.engine);
  const next = defaults(engine);
  return {
    ...profile,
    engine,
    port: profile.port === old.port ? next.port : profile.port,
    database: profile.database === old.database ? next.database : profile.database,
    user: profile.user === old.user ? next.user : profile.user,
  };
}

const label = (s: string) =>
  s.length > 0 && new TextEncoder().encode(s).length <= 255 && !/[\p{Cc}\p{Cf}]/u.test(s);
function validHost(host: string) {
  if (host.includes(":")) {
    if (!/^[\da-f:._]+$/i.test(host)) return false;
    try {
      new URL("http://[" + host + "]");
      return true;
    } catch {
      return false;
    }
  }
  return label(host) && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(host);
}
export function normalized(profile: Profile): Profile {
  const host = profile.host.trim().replace(/^\[([a-f0-9:.]+)\]$/i, "$1");
  const user = profile.user.trim();
  const database =
    profile.database.trim() || (profile.engine === "postgres" ? "postgres" : "information_schema");
  const name = profile.name.trim() || (profile.database.trim() ? database + " @ " : "") + host;
  if (!validHost(host)) throw "请填写主机名或 IP 地址，也可以粘贴主机名和端口。";
  if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535)
    throw "端口应在 1 到 65535 之间。";
  if (!label(database) || database.startsWith("-") || database.includes("=") || database.includes("://"))
    throw "请检查数据库名称。";
  if (!label(user)) throw "请填写有效的用户名。";
  if (!label(name)) throw "连接名称过长或含有无效字符。";
  return { ...profile, host, user, database, name };
}

// Handle an explicit paste only. Never keep the raw text, interpret options
// (notably TLS overrides), or forward password-bearing URLs to native IPC.
export function parseAddress(input: string, original: Profile): Profile | undefined {
  const v = input.trim();
  if (!v) return;
  const reject = "请移除连接串中的密码和参数。密码只在系统窗口输入，TLS 等选项请单独设置。";
  if (v.includes("?") || v.includes("#") || /\s/.test(v)) throw reject;
  const uri = /^(?:jdbc:)?(mysql|postgres|postgresql):\/\/(.*)$/i.exec(v);
  if (!uri && !v.includes(":") && !v.includes("@") && !v.includes("/")) return;
  const raw = uri ? uri[2] : v;
  const authority = raw.split("/");
  if (authority.length > 2 || (!uri && authority.length > 1)) throw reject;
  const parts = authority[0].split("@");
  if (parts.length > 2 || (parts.length === 2 && (!uri || !/^[\p{L}\d_.+-]+$/u.test(parts[0])))) throw reject;
  const server = parts.at(-1)!;
  const pair = /^(?:\[([a-f0-9:.]+)\]|([^:]+))(?::(\d+))?$/i.exec(server);
  const host = pair?.[1] ?? pair?.[2] ?? server;
  if (!validHost(host)) throw "无法识别服务器地址。请粘贴主机名、主机名和端口，或不含密码的数据库连接串。";
  const profile = uri
    ? changeEngine(original, uri[1].toLowerCase() === "mysql" ? "mysql" : "postgres")
    : original;
  const port = pair?.[3] ? Number(pair[3]) : uri ? defaults(profile.engine).port : profile.port;
  if (!(port > 0 && port <= 65535)) throw "端口应在 1 到 65535 之间。";
  let database = profile.database;
  if (uri) {
    try {
      database = decodeURIComponent(authority[1] || defaults(profile.engine).database);
    } catch {
      throw reject;
    }
    if (/[/\\\p{Cc}\p{Cf}?#@=:]/u.test(database)) throw reject;
  }
  return { ...profile, host, port, database, user: parts.length === 2 ? parts[0] : profile.user };
}
