import { accountLabel, localShell } from "./owner";
import { useEffect, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { actionNames, stateNames, manage, message, type AuditEntry, type AuditPage, type SavedHost } from "./owner";

const eventNames: Record<string, string> = {
  granted: "授予权限",
  revoked: "撤销权限",
  expired: "授权到期",
  host_changed: "更新主机后撤权",
  host_deleted: "移除主机后撤权",
  submitted: "提交任务",
  duplicate: "返回已有任务",
  denied: "拒绝请求",
  owner_cancel_requested: "维护者请求取消",
  fetch_started: "开始领取",
  delivered: "客户端已校验",
  cancel_requested: "请求取消",
  resumed: "开始续传",
  finished: "本次执行结束",
  recovered: "恢复任务状态",
  publish_started: "开始发布",
  review_requested:"提交手册审批",
  review_approved:"批准本次手册",
  review_rejected:"拒绝本次手册",
  review_expired:"手册审批过期",
};
function RecordRow({ row, alias }: { row: AuditEntry; alias?: string }) {
  const name = row.action ? actionNames[row.action] : "";
  const info = [
    alias || (row.host_id && row.host_id.slice(0, 8)),
    accountLabel(row.uid),
    row.exit_code != null && "退出码 " + row.exit_code,
    row.bytes != null && row.bytes.toLocaleString() + " B",
    row.elapsed_ms != null && row.elapsed_ms + " ms",
  ].filter(Boolean);
  return (
    <details className="audit-row">
      <summary>
        <time>{new Date(row.timestamp * 1000).toLocaleString("zh-CN", { hour12: false })}</time>
        <strong>{[name, eventNames[row.event] || row.event].filter(Boolean).join(" · ")}</strong>
        {row.state && <span data-state={row.state}>{stateNames[row.state] || row.state}</span>}
        <small>{info.join(" · ")}</small>
      </summary>
      <code>
        序号 #{row.sequence}
        {row.host_id && <div>主机 {row.host_id}</div>}
        {row.review_id && <div>审批 {row.review_id}</div>}
        {row.task_id && <div>任务 {row.task_id}</div>}
        {row.grant_id && <div>授权 {row.grant_id}</div>}
        {row.reason && <div>原因 {row.reason}</div>}
      </code>
    </details>
  );
}

type Filter = { archive: boolean; host_id?: string; uid?: number; task_id?: string };

export function OwnerAudit({ hosts, onBack }: { hosts: SavedHost[]; onBack: () => void }) {
  const [filter, search] = useState<Filter>({ archive: false });
  const [page, show] = useState<AuditPage>();
  const [error, fail] = useState("");
  const [notice, notify] = useState("");
  const [busy, wait] = useState(true);

  useEffect(() => {
    let active = true;
    show(undefined);
    fail("");
    wait(true);
    void manage({ op: "audit", query: { ...filter, before: Number.MAX_SAFE_INTEGER, limit: 20 } }).then(
      (reply) => {
        if (!active) return;
        if (reply.kind === "audit") show(reply.page);
        else fail(message(reply.kind === "error" ? reply.code : "owner_unavailable"));
        wait(false);
      },
    );
    return () => { active = false; };
  }, [filter]);

  async function sealArchive() {
    wait(true);
    const reply = await manage({ op: "archive" });
    if (reply.kind === "archived") {
      notify(reply.through ? "已归档至序号 #" + reply.through : "尚无可归档记录。");
      search({ ...filter, archive: true });
    } else {
      show(undefined);
      fail(message(reply.kind === "error" ? reply.code : "owner_unavailable"));
      wait(false);
    }
  }

  async function more() {
    if (!page) return;
    wait(true);
    const result = await manage({ op: "audit", query: { ...filter, before: page.next, limit: 20 } });
    if (result.kind === "audit") {
      show({ ...result.page, entries: [...page.entries, ...result.page.entries] });
    } else {
      show(undefined);
      fail(message(result.kind === "error" ? result.code : "owner_unavailable"));
    }
    wait(false);
  }

  return (
    <section className="owner-panel" aria-label="无头任务审计">
      <div className="owner-head">
        <button onClick={onBack}><ArrowLeft />返回</button>
        <strong>审计记录</strong>
        <button title="刷新审计记录" disabled={busy} onClick={() => search({ ...filter })}>
          <RefreshCw />
        </button>
      </div>
      <div className="audit-sources">
        <button disabled={busy} aria-pressed={!filter.archive} onClick={() => { notify(""); search({ ...filter, archive: false }); }}>近期</button>
        <button disabled={busy} aria-pressed={!!filter.archive} onClick={() => { notify(""); search({ ...filter, archive: true }); }}>长期归档</button>
        <button disabled={busy || !!error} onClick={() => void sealArchive()}>立即归档</button>
      </div>
      {notice && !error && <p role="status" className="success">{notice}</p>}
      {!error && <form className="audit-filter" onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        const data = new FormData(e.currentTarget);
        search({
          archive: filter.archive,
          host_id: String(data.get("host")) || undefined,
          uid: data.get("uid") ? Number(data.get("uid")) : undefined,
          task_id: String(data.get("task")).trim() || undefined,
        });
      }}>
        <select aria-label="审计主机" name="host">
          <option value="">全部主机</option>
          {hosts.map((h) => <option key={h.id} value={h.id}>{h.profile.alias}</option>)}
        </select>
        {localShell()==="PowerShell" ? <select name="uid" aria-label="账号">
          <option value="">所有账号</option><option value="1">维护者</option><option value="2">助手</option>
        </select> : <input name="uid" type="number" min={1} max={4294967294} placeholder="账号 UID" aria-label="账号 UID" />}
        <input name="task" maxLength={64} placeholder="任务 ID" aria-label="任务 ID" />
        <button type="submit" disabled={busy}>筛选</button>
      </form>}
      {error && <p role="alert">{error}</p>}
      {page && (
        <div className="host-picker audit-log">
          {page.entries.length === 0 && <p>未找到符合条件的记录。</p>}
          {page.entries.map((row) => (
            <RecordRow key={row.sequence} row={row} alias={hosts.find((h) => h.id === row.host_id)?.profile.alias} />
          ))}
          {page.has_more && <button disabled={busy} onClick={() => void more()}>加载更早的记录</button>}
        </div>
      )}
      {busy && <p role="status">正在读取审计记录…</p>}
      <p className="discovery-note">{filter.archive ? "保留最近 365 天的最多 128 批记录。每批最多 256 条。" : "最近 30 天内的最新 1024 条记录。展开可查看任务和授权 ID。"}</p>
    </section>
  );
}
