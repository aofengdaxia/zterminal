import { invoke } from "@tauri-apps/api/core";
import { Check, CircleAlert, Plug, RefreshCw, Unplug } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { CopyBlock, FileTools } from "./ExecutorSettings";
import type { Toolset } from "./executorConfig";
import { RunbookBuilder } from "./RunbookBuilder";
import { localShell } from "./owner";
import { PersonalMcp } from "./PersonalMcp";
import { MacMcpNotice } from "./MacMcpNotice";
import "./mcpSettings.css";

const captions = {
  available: "可注册", registered: "已注册", added: "注册成功", removed: "已移除", missing: "未检测到",
  conflict: "已有不同的同名配置，已保留", invalid: "配置格式异常，请先在客户端修复",
  unsafe: "路径或权限不安全，请检查链接和文件权限", large: "配置超过 2 MB，请手动合并",
  changed: "配置正在使用或已变化，请重新检测", failed: "写入未确认，请重新检测",
};
type Client = { id: string; name: string; state: keyof typeof captions };
type Report = { clients: Client[]; uid: number | string; installed: boolean; issue?: string|null; json: string; toml: string; vscode: string };
type Action = "scan" | "install" | "remove";
const ready = (c: Client) => c.state === "available" || c.state === "removed";
const registered = (c: Client) => c.state === "registered" || c.state === "added";
const errors: Record<string, string> = {
  invalid_mcp_request: "接入码格式不正确。请从「执行机与助手」复制完整的 MCP 接入码。",
  mcp_wrong_account: "接入码属于其他系统账号。请用接入码指定的助手账号打开 zterminal 和 IDE。",
  mcp_scan_changed: "检测到的客户端已变化，请重新检测。",
  mcp_unavailable: "未能启动或验证 zterminal-mcp。请重新检测，若检测正常，请检查系统是否阻止了组件启动。",
  mcp_pair_unavailable: "执行机验证失败，尚未写入。请核对接入码，并检查代理和执行机是否在线。",
  executor_busy: "另一项注册操作尚未结束，请稍后重新检测。",
  dedicated_non_root_account_required: "请使用运行 IDE 的普通系统账号打开 zterminal。",
};

function send(action: Action, clients: string[], code: string, files: Toolset) {
  return invoke<Report>("mcp_clients", { request: { action, clients, code, files } });
}

export default function McpSettings() {
  const [advanced, showAdvanced] = useState(false);
  return advanced ? <>
    <button className="secondary personal-back" onClick={() => showAdvanced(false)}>返回个人主机接入</button>
    <AdvancedMcp/>
  </> : <PersonalMcp advanced={() => showAdvanced(true)}/>;
}

function AdvancedMcp() {
  const [mode, connect] = useState<"public" | "managed" | "paired">("public");
  const [uid, setUid] = useState("");
  const managed = mode === "managed";
  const paired = mode === "paired";
  const [input, setInput] = useState("");
  const [tools, setTools] = useState<Toolset>("none");
  const [scan, setScan] = useState<{ key: string; report: Report }>();
  // Only the first successful scan selects all. An explicit empty list is
  // meaningful, including after registration or removing a client.
  const [selection, setSelected] = useState<string[]>();
  const selected = selection ?? [];
  const [scanning, setScanning] = useState(false);
  const [pending, setPending] = useState(false);
  const [revision, refresh] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [format, setFormat] = useState<"toml" | "json" | "vscode">("json");
  const selectAll = useRef<HTMLInputElement>(null);
  const windows = localShell() === "PowerShell";
  const identity = windows ? "SID" : "UID";
  const code = managed ? (windows ? "windows:" : "linux:") + uid : paired ? input.trim() : "";
  const files = paired || managed ? tools : "none";
  const scanKey = JSON.stringify([code, files, revision]);
  const report = scan?.key === scanKey ? scan.report : undefined;
  const valid = managed ? (windows ? /^S-1-(?:5-21|12-1)(?:-\d{1,10}){4}$/.test(uid) : /^[1-9]\d{0,9}$/.test(uid) && Number(uid) < 4294967295) : !paired || (windows ?
    /^(?:S-1-(?:5-21|12-1)(?:-\d{1,10}){4}:){2}[A-Za-z0-9][\w.-]{0,47}$/.test(code) :
    /^\d{1,10}:\d{1,10}:[A-Za-z0-9][\w.-]{0,47}$/.test(code));
  const visible = report?.clients.filter(c => c.state !== "missing") ?? [];
  const available = visible.filter(ready);
  const missing = report?.clients.filter(c => c.state === "missing") ?? [];

  useEffect(() => {
    let current = true;
    setScan(undefined); setNotice("");
    setError(!valid && code && !code.endsWith(":") ? managed ? "请填写有效的服务 " + identity + "。" : errors.invalid_mcp_request : "");
    setScanning(valid);
    if (valid) {
      void send("scan", [], code, files).then(result => {
        if (!current) return;
        setScan({ key: scanKey, report: result });
        const eligible = result.clients.filter(ready).map(c => c.id);
        setSelected(old => old === undefined ? eligible : old.filter(id => eligible.includes(id)));
      }).catch(e => {
        if (current) setError(errors[String(e)] ?? "检测失败，请稍后重试。");
      }).finally(() => { if (current) setScanning(false); });
    }
    return () => { current = false; };
  }, [code, files, scanKey, valid, managed, identity]);

  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = selected.length > 0 && selected.length < available.length;
  }, [selected.length, available.length, report]);

  async function change(action: "install" | "remove", ids: string[]) {
    if (!report || !valid || !ids.length || scanning || pending) return;
    setPending(true); setError(""); setNotice("");
    try {
      const result = await send(action, ids, code, files);
      const updated = new Map(result.clients.map(c => [c.id, c]));
      setScan({ key: scanKey, report: { ...result, clients: report.clients.map(c => updated.get(c.id) ?? c) } });
      setSelected(old => old?.filter(id => !updated.has(id)));
      const changed = result.clients.filter(c => c.state === "added" || c.state === "removed").length;
      const skipped = result.clients.length - changed;
      const summary = action === "install" ? `已注册 ${changed} 个客户端` : `已移除 ${changed} 项注册`;
      setNotice(summary + (skipped ? `，跳过 ${skipped} 项，请查看列表` : "") + (changed ? "。请重启相应客户端或重新加载 MCP。" : "。"));
    } catch (e) {
      if (e === "cancelled") setNotice("已取消，未修改配置。");
      else if (managed && e==="mcp_pair_unavailable") setError("未能读取受管服务，请核对服务 " + identity + " 和运行账号。尚未写入。");
      else setError(errors[String(e)] ?? "无法完成操作，请重新检测配置。");
    } finally { setPending(false); }
  }

  return <section className="exec-panel mcp-panel" aria-label="MCP 客户端注册">
    <section className="exec-card">
      <div className="exec-row">
        <h3><Plug/>高级接入</h3>
        <div className="exec-choices" role="group" aria-label="MCP 连接方式">
          <button disabled={pending} aria-pressed={mode==="public"} onClick={()=>connect("public")}>本机服务</button>
          {localShell()!=="zsh" && <button disabled={pending} aria-pressed={managed} onClick={()=>connect("managed")}>本机受管</button>}
          <button disabled={pending} aria-pressed={paired} onClick={()=>connect("paired")}>已配对执行机</button>
        </div>
      </div>
      {managed ? <>
        <p>在独立的助手账号下注册。填写运行本机认证服务的账号 {identity}。权限由维护者在受管主机中授予。</p>
        <div className="exec-row mcp-pair">
          <label>服务 {identity}<input value={uid} inputMode={windows?"text":"numeric"} maxLength={windows?68:10} placeholder={windows?"例如 S-1-5-21-…":"例如 12001"} autoComplete="off"
            disabled={pending} onChange={e=>setUid(e.target.value.trim())}/></label>
          <FileTools value={tools} change={setTools} disabled={pending}/>
        </div>
      </> : paired ? <>
        <p>从「执行机与助手」复制接入码，在运行 IDE 的独立助手账号下注册。写入前会验证执行机，访问范围由执行机授权决定。</p>
        <div className="exec-row mcp-pair">
          <label>MCP 接入码<input value={input} placeholder={windows?"粘贴包含两个 SID 的接入码":"例如 501:502:deploy"} spellCheck={false} autoComplete="off"
            maxLength={windows ? 180 : 72} disabled={pending} onChange={e=>setInput(e.target.value)}/></label>
          <FileTools value={tools} change={setTools} disabled={pending}/>
        </div>
      </> : <p>此入口只查询独立后台的状态。使用已保存的个人主机请返回个人主机接入。独立授权请选{localShell()!=="zsh" && "「本机受管」或"}「已配对执行机」。</p>}
    </section>
    {valid && !!code && <RunbookBuilder key={code} code={code} files={files}
      registered={visible.filter(registered).length} installed={!!report?.installed} disabled={pending || scanning}/>}
    {valid && <section className="exec-card">
      <div className="exec-row">
        <h3>本机客户端{report && <span className="mcp-count">{visible.length}</span>}</h3>
        <button className="mcp-refresh" disabled={pending || scanning} onClick={()=>refresh(n=>n+1)}><RefreshCw/>重新检测</button>
      </div>
      {scanning && <p role="status">正在检测已安装的客户端…</p>}
      {report && <>
        {!report.installed && (localShell()==="zsh" ? <MacMcpNotice issue={report.issue}/> :
          <p className="exec-warning">未找到可信的 zterminal-mcp。
            {windows ? "请用同一安装包中的 zterminal-mcp.exe，检查程序目录写入权限。" : "请将同版 zterminal-mcp 安装到 /usr/local/bin 或 /opt/zterminal/bin。"}
          </p>)}
        {visible.length === 0 ? <p>没有检测到已支持的客户端。请先启动一次 IDE 后重新检测，或在下方复制配置。</p> :
          <div className="mcp-list">
            {visible.map(c => <div key={c.id} className="mcp-client">
              <label>
                {ready(c) ? <input type="checkbox" aria-label={c.name} checked={selected.includes(c.id)}
                  disabled={pending || !report.installed}
                  onChange={e=>setSelected(e.target.checked ? [...selected,c.id] : selected.filter(id=>id!==c.id))}/>
                  : registered(c) ? <Check className="exec-live"/> : <CircleAlert className="exec-warning"/>}
                {c.name}
              </label>
              <span className={registered(c) ? "exec-live" : ready(c) ? "exec-muted" : "exec-warning"}>
                {ready(c) && !report.installed ? "等待 MCP 恢复" : captions[c.state]}</span>
              {registered(c) && <button className="mcp-remove" disabled={pending} aria-label={"移除 "+c.name}
                onClick={()=>void change("remove",[c.id])}><Unplug/>移除</button>}
            </div>)}
          </div>}
        {available.length>0 && report.installed && <div className="exec-row">
          <label className="mcp-all"><input ref={selectAll} type="checkbox" disabled={pending} checked={selected.length===available.length}
            onChange={e=>setSelected(e.target.checked?available.map(c=>c.id):[])}/>全选可注册项</label>
          <button className="primary" disabled={pending || !selected.length} onClick={()=>void change("install",selected)}>
            <Plug/>一键注册{selected.length ? `（${selected.length}）` : ""}
          </button>
        </div>}
        {report.installed && selected.length > 0 && <p className="mcp-selection">
          将注册 {available.filter(c => selected.includes(c.id)).map(c => c.name).join("、")}
        </p>}
        <p className="mcp-scope">仅修改当前账号（{windows ? "SID" : "UID"} {report.uid}）的用户配置，保留其他 MCP 和同名冲突项。不会写入 SSH 密码、私钥或模型密钥。</p>
      </>}
      {pending && <p role="status">请在系统窗口确认，等待操作完成…</p>}
      {notice && <p role="status" className="exec-live">{notice}</p>}
    </section>}
    {error && <p role="alert">{error}</p>}
    {valid && report && <details className="exec-card mcp-more">
      <summary>其他客户端与手动配置</summary>
      {localShell()==="zsh" && <p>如示例中的 command 只有 zterminal-mcp，手动配置时请填写当前应用内 Contents/MacOS/zterminal-mcp 的完整路径。一键注册会自动填写。</p>}
      {localShell()==="Bash" && <p>解压版手动配置时，将 command 改为助手账号可访问的 zterminal-mcp 绝对路径。一键注册会使用经校验的本机程序。</p>}
      {windows && <p>手动配置时将 command 替换为已安装 zterminal-mcp.exe 的绝对路径。一键注册会自动写入安装路径。</p>}
      {missing.length>0 && <p>未检测到 {missing.map(c=>c.name).join("、")}。</p>}
      <p>使用自定义配置目录或其他兼容客户端时，请将下面的 zterminal 条目合并到相应配置。切换接入方式前，请在原模式移除旧条目。</p>
      <div className="exec-choices" role="group" aria-label="配置格式">
        {(["json","toml","vscode"] as const).map(f=><button key={f} aria-pressed={format===f}
          onClick={()=>setFormat(f)}>{f==="json"?"通用 JSON":f==="toml"?"Codex":"VS Code"}</button>)}
      </div>
      <CopyBlock key={code+files+format} label="MCP 配置" text={report[format]}/>
    </details>}
  </section>;
}
