import { useEffect, useRef, useState } from "react";
import { ArrowLeft, FileCheck2, Plus, RefreshCw, ShieldCheck, UserCheck } from "lucide-react";
import { buildGrant, newDraft, type Draft } from "./accessForm";
import { accountLabel, actionNames, localShell, manage, message, type Access, type AccessChange, type Grant, type Rule } from "./owner";
import "./owner-access.css";

const kinds = { check: "固定检查", read_logs: "读取日志", upload: "上传文件", download: "下载文件" };
const paths = { check: "检查脚本", read_logs: "远端日志文件", upload: "远端目标文件", download: "远端源文件" };
const placeholders = {
  read_logs: "/srv/diagnostics/app.log",
  check: "/usr/local/bin/config-check",
  upload: "/srv/inbox/release.tar.gz",
  download: "/srv/export/report.csv",
};

function GrantRow({ grant, name, busy, revoke }: {
  grant: Grant;
  name?: string;
  busy: boolean;
  revoke: () => void;
}) {
  const r = grant.rule;
  const path = r.kind === "check" ? r.program : r.kind === "upload" ? r.destination : r.source;
  return (
    <article className="grant-row">
      <header>
        <strong>{grant.scope}</strong>
        <span>{kinds[r.kind]}{grant.review_required?" · 逐次审批":""}</span>
        <button className="danger" disabled={busy} onClick={revoke}>撤销</button>
      </header>
      <div>{name && name + " · "}{accountLabel(grant.uid)} · {new Date(grant.expires_at * 1000).toLocaleString("zh-CN", { hour12: false })} 到期</div>
      <details>
        <summary>查看授权范围</summary>
        <dl>
          <dt>{paths[r.kind]}</dt><dd><code>{path}</code></dd>
          {r.kind === "check" && r.cwd && <><dt>工作目录</dt><dd><code>{r.cwd}</code></dd></>}
          {r.kind === "check" && !!r.args?.length && <><dt>固定参数</dt><dd><code>{JSON.stringify(r.args)}</code></dd></>}
          {r.kind === "read_logs" && <><dt>末尾行数</dt><dd>最多 {r.max_lines} 行</dd></>}
          {(r.kind === "download" || r.kind === "upload") && <>
            <dt>字节数</dt><dd>{r.bytes.toLocaleString()}</dd>
            <dt>SHA-256</dt><dd><code>{r.sha256}</code></dd>
          </>}
          <dt>单次超时</dt><dd>{grant.timeout_seconds} 秒</dd>
          <dt>授权 ID</dt><dd><code>{grant.id}</code></dd>
        </dl>
      </details>
    </article>
  );
}

export function OwnerAccess({ hostId, onBack }: { hostId: string; onBack: () => void }) {
  const windows = localShell() === "PowerShell";
  const [access, display] = useState<Access>();
  const [editor, edit] = useState<Draft>();
  const [busy, wait] = useState("");
  const [notice, notify] = useState("");
  const [error, fail] = useState("");
  const [reload, refresh] = useState(0);
  const revision = useRef<string>(undefined);

  function reset() {
    edit(undefined);
    notify("");
    fail("");
  }
  function closeOnError(code: string) {
    display(undefined);
    reset();
    fail(message(code));
  }
  useEffect(() => {
    if (busy) return;
    let closed = false;
    let timer: number | undefined;
    async function read() {
      const reply = await manage({ op: "read_access", hostId });
      if (closed) return;
      if (reply.kind !== "access" || reply.access.host.id !== hostId) {
        closeOnError(reply.kind === "error" ? reply.code : "owner_unavailable");
        return;
      }
      const current = reply.access.host.revision;
      if (revision.current !== undefined && current !== revision.current) {
        reset();
        fail(message("authorization_changed"));
      }
      revision.current = current;
      display(reply.access);
      timer = window.setTimeout(read, 5000);
    }
    void read();
    return () => { closed = true; window.clearTimeout(timer); };
  }, [hostId, reload, busy]);

  function patch(update: Partial<Draft>) {
    fail("");
    notify("");
    edit((d) => d && { ...d, ...update });
  }

  async function chooseFile(byDigest = false) {
    fail("");
    patch({ bytes: "", sha256: "" });
    wait(byDigest ? "请在系统窗口核对已审核文件的字节数和 SHA-256…" : "请在系统窗口选择文件，等待本地校验…");
    const result = await manage({ op: byDigest ? "review_upload_digest" : "review_local_file" });
    if (result.kind === "reviewed") {
      patch({ bytes: String(result.file.bytes), sha256: result.file.sha256 });
    } else if (result.kind === "error") {
      if (result.code === "invalid_local_file" || result.code === "invalid_file_digest") fail(message(result.code));
      else if (result.code !== "cancelled") closeOnError(result.code);
    } else closeOnError("owner_unavailable");
    wait("");
  }

  async function change(request: AccessChange) {
    fail("");
    notify("");
    wait("请在系统窗口核对本次操作…");
    const result = await manage({ op: "confirm_access", hostId, request });
    if (result.kind === "revoked" || result.kind === "granted" || result.kind==="decided") {
      reset();
      display(undefined);
      refresh((n) => n + 1);
      notify(request.op === "decide" ? (request.approve?"已批准本次计划，等待助手提交。":"已拒绝本次计划。")
        : request.op==="grant" && request.review_required?"范围已保存，助手每次运行都需单独审批。"
        : result.kind === "revoked" ? "已撤销授权。请核查仍在运行的远程进程。" : "授权已生效，助手可在有效期内调用此操作。");
    } else if (result.kind === "error") {
      if (["grant_exists", "invalid_assistant", "invalid_grant", "capacity_reached", "review_required"].includes(result.code))
        fail(message(result.code));
      else if (result.code === "cancelled") notify("已取消，权限未变。");
      else closeOnError(result.code);
    } else closeOnError("owner_unavailable");
    wait("");
  }

  const profile = access?.host.profile;
  const manual = editor?.account === "manual";
  return (
    <section className="owner-panel access-panel" aria-label="管理助手授权">
      <div className="owner-head">
        <button disabled={!!busy} onClick={editor ? reset : onBack}><ArrowLeft />返回</button>
        <h2>{editor ? "新建授权" : "助手授权"}</h2>
        <button disabled={!!busy} title="刷新助手授权" onClick={() => {
          fail("");
          notify("");
          refresh((n) => n + 1);
        }}><RefreshCw /></button>
      </div>
      {profile && <header className="access-target">
        <ShieldCheck />
        <div><strong>{profile.alias}</strong> · {profile.environment}
          <code>{profile.login}@{profile.address} · {profile.port}</code>
        </div>
      </header>}
      {access && !editor && <>
        <div className="access-tools">
          <span>有效授权 · {access.grants.length}</span>
          <button className="primary" disabled={!!busy} onClick={() => {
            reset();
            edit({ ...newDraft(), account: windows ? Object.keys(access.accounts)[0] ?? "" : Object.keys(access.accounts).length ? "" : "manual" });
          }}><Plus />新建授权</button>
        </div>
        <div className="host-picker grant-list">
          {access.reviews?.map(row=><article key={row.id} className="grant-row pending-review">
            <header>
              <strong>待审批 · {row.book.run_id}</strong>
              <button disabled={!!busy} onClick={()=>void change({op:"decide",id:row.id,plan_id:row.plan_id,approve:false})}>拒绝</button>
              <button className="primary" disabled={!!busy} onClick={()=>void change({op:"decide",id:row.id,plan_id:row.plan_id,approve:true})}>核对并批准</button>
            </header>
            <div>{accountLabel(row.uid)} · 版本 {row.book.version} · {new Date(row.expires_at*1000).toLocaleString("zh-CN",{hour12:false})} 到期</div>
            <ol>{row.book.steps.map((step,i)=><li key={i}>{actionNames[step.action]} · {step.scope}</li>)}</ol>
            <small>只批准这次运行，助手仍需提交同一份计划。</small>
          </article>)}
          {access.grants.map((g) => <GrantRow key={g.id} grant={g} name={access.accounts[g.uid]}
            busy={!!busy} revoke={() => void change({ op: "revoke", grant_id: g.id })} />)}
          {!access.grants.length && <p>这台主机尚未向助手开放任何操作。</p>}
        </div>
        <p className="discovery-note">{windows ? "当前服务只接受启动时绑定的助手 SID。同一助手账号下的客户端共享权限。" : "同一 UID 下的客户端共享权限。请为需要分权的助手使用不同的 Linux 账号。"}</p>
      </>}
      {access && editor && (
        <form className="grant-editor" autoComplete="off" onSubmit={(e) => {
          e.preventDefault();
          if (busy) return;
          const request = buildGrant(access.host, editor);
          if (typeof request === "string") fail(request);
          else void change(request);
        }}>
          <fieldset disabled={!!busy}>
            <label className={manual ? "" : "full"}>助手账号
              <select required value={editor.account} onChange={(e) => patch({account: e.target.value, uid: ""})}>
                <option value="" disabled>选择独立的助手账号</option>
                {Object.entries(access.accounts).map(([id, name]) => <option key={id} value={id}>{windows ? name : name + " · UID " + id}</option>)}
                {!windows && <option value="manual">手动填写 UID</option>}
              </select>
            </label>
            {manual && <label>助手 UID
              <input required inputMode="numeric" maxLength={10} placeholder="例如 12003"
                value={editor.uid} onChange={(e) => patch({uid: e.target.value})} />
            </label>}
            <div className="grant-kinds full" role="group" aria-label="授权操作">
              {(Object.keys(kinds) as Rule["kind"][]).map((kind) =>
                <button type="button" key={kind} aria-pressed={editor.kind === kind}
                  onClick={() => {
                    if (kind === editor.kind) return;
                    const { account, uid, minutes } = editor;
                    patch({ ...newDraft(kind), account, uid, minutes });
                  }}>{kinds[kind]}</button>)}
            </div>
            <label className="full">操作标识 <small>供 CLI 和 MCP 使用</small>
              <input required maxLength={64} spellCheck={false} value={editor.scope}
                placeholder={editor.kind === "read_logs" ? "orders-logs" : editor.kind === "check" ? "config-check" : editor.kind === "upload" ? "release-upload" : "report-download"}
                onChange={(e) => patch({scope: e.target.value})} />
            </label>
            <label className="full">{paths[editor.kind]}
              <input required maxLength={512} spellCheck={false} value={editor.path} placeholder={placeholders[editor.kind]}
                onChange={(e) => patch({path: e.target.value})} />
            </label>
            {editor.kind === "check" && <>
              <label className="full">工作目录 <small>可选</small>
                <input placeholder="默认使用登录目录" maxLength={256} spellCheck={false} value={editor.cwd}
                  onChange={e=>patch({cwd:e.target.value})}/>
              </label>
              <label className="full">固定参数 <small>每行一个，不加引号，不要填写凭据</small>
                <textarea className="grant-args" rows={2} maxLength={1040} spellCheck={false} value={editor.args}
                  placeholder={"--name\n示例站点"} onChange={e=>patch({args:e.target.value})}/>
              </label>
            </>}
            {editor.kind === "read_logs" && <label className="full">末尾行数（1–100）
              <input type="number" required min={1} max={100} value={editor.lines}
                onChange={(e) => patch({lines: e.target.value})} />
            </label>}
            {(editor.kind === "download" || editor.kind === "upload") && <>
              <button type="button" className="full secondary" onClick={() => void chooseFile()}>
                <FileCheck2 />选择已审核的本地副本
              </button>
              {editor.kind === "upload" && <button type="button" className="full secondary" onClick={() => void chooseFile(true)}>
                <FileCheck2 />核对异机文件摘要
              </button>}
              {editor.kind === "download" ? <>
                <label className="full">文件字节数
                  <input required inputMode="numeric" value={editor.bytes} maxLength={10} placeholder="也可手动填写大小与摘要"
                    onChange={(e) => patch({bytes: e.target.value})} />
                </label>
                <label className="full">SHA-256
                  <textarea className="file-hash" rows={2} required maxLength={64} spellCheck={false} value={editor.sha256} placeholder="可信来源的 64 位十六进制摘要"
                    onChange={(e) => patch({sha256: e.target.value})} />
                </label>
              </> : editor.sha256 && <div className="full reviewed-file">
                {Number(editor.bytes).toLocaleString()} 字节 · SHA-256<code>{editor.sha256}</code>
              </div>}
            </>}
            <label className="full">执行方式
              <select value={editor.review?"review":"unattended"} onChange={e=>patch({review:e.target.value==="review"})}>
                <option value="unattended">预先授权 · 有效期内允许重复执行</option>
                <option value="review">逐次审批 · 仅通过手册提交，每次单独核对</option>
              </select>
            </label>
            <label>有效期（分钟）
              <input type="number" required min={1} max={1440} value={editor.minutes}
                onChange={(e) => patch({minutes: e.target.value})} />
            </label>
            <label>单次超时（秒）
              <input type="number" required min={1} max={editor.kind === "check" || editor.kind === "read_logs" ? 300 : 3600} value={editor.timeout}
                onChange={(e) => patch({timeout: e.target.value})} />
            </label>
          </fieldset>
          <p>{editor.kind === "check" ? "助手只能按核对的程序、目录和参数执行。请确认脚本不可被助手修改，输出可以公开。"
            : editor.kind === "read_logs" ? "仅授权已脱敏的诊断日志。每次最多返回 8 KiB。"
            : editor.kind === "upload" ? "只授权匹配的内容。请另行将同一文件放入助手的上传目录。"
            : "文件内容必须与批准的摘要一致。助手领取后可读取本地副本。"}</p>
          <button type="submit" className="primary" disabled={!!busy || (editor.kind === "upload" && !editor.sha256)}>
            <UserCheck />核对并授权
          </button>
        </form>
      )}
      {(busy || (!access && !error)) && <p role="status">{busy || "正在读取授权…"}</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status" className="success">{notice}</p>}
    </section>
  );
}
