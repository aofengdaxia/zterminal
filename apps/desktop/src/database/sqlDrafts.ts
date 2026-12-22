import type { Profile } from "./client";

// Lifetime is exactly one database tab. Do not save SQL to WebView storage,
// diagnostics, model conversations or a connection profile.
export type Drafts = Map<string, { text: string; dirty: boolean; label: string }>;
export function draftKey(p: Profile, database: string) {
  return JSON.stringify([p.engine, p.name, p.host, p.port, p.user, p.environment, p.tls, !!p.custom_ca,
    p.tunnel?.host_id, p.tunnel?.revision, database]);
}

export function draftNotice(drafts: Drafts) {
  const pending = [...drafts.values()].filter(d => d.dirty);
  if (!pending.length) return;
  const names = pending.slice(0, 3).map(d => d.label).join("、");
  return names + (pending.length > 3 ? " 等" : "") + " 有 " + pending.length + " 份 SQL 草稿，关闭将丢弃草稿。";
}

export function queryLabel(statement: string) {
  const compact = statement.replace(/\s+/g," ").trim();
  return compact.length <= 100 ? compact : compact.slice(0,99) + "…";
}
