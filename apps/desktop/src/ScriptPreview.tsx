import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { basicSetup } from "codemirror";
import { EditorView } from "@codemirror/view";
import { StreamLanguage } from "@codemirror/language";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { Check, ChevronDown, ChevronRight, Copy, Play, RotateCcw, Square } from "lucide-react";
import { AssistantExplanation, Thinking } from "./AssistantExplanation";
import { useCloseWarning } from "./CloseGuard";
import { colors, language, theme } from "./editor/language";
import { scriptExcerpt } from "./explainOutput";
import type { Capture } from "./resultMemory";
import { validScript } from "./inlineReply";
import { macShortcuts } from "./owner";
import "./script-preview.css";

type Engine = "bash" | "powershell";
export type ScriptSession = {
  current: (checkFocus?: boolean) => number | undefined;
  label: string;
  remote: boolean;
  engine: Engine;
};
type Ticket = { engine: Engine; directory: number | null; remote: boolean; job: number };
type Frame = { output: string; truncated: boolean; exit_code: number | null };
type Props = {
  capture?: Capture;
  original: string;
  session: ScriptSession;
  revision: string;
  question: string;
  focused: boolean;
  expanded: boolean;
  expand: (value: boolean) => void;
  activity: (busy: boolean) => void;
  settings: () => void;
};

const errors: Record<string, string> = {
  script_unsupported: "此连接仅可查看和复制脚本，未执行任何操作。",
  script_busy: "当前终端已有脚本正在执行。",
  script_invalid: "请检查脚本长度和不可见字符。",
  script_changed: "执行目录或会话已变化，请重新提问。",
  script_unavailable: "无法启动脚本，请检查解释器是否可用，或服务器是否允许打开新通道。",
  script_stopped: "已请求停止。已完成的操作不会撤销，请核对运行状态。",
  script_timeout: "执行超过 3 分钟，已停止等待。请核对运行状态，避免重复执行。",
  model_changed: "模型已变更，请重新提问。",
  session_closed: "会话已关闭，请在原主机核对执行结果。",
  not_trusted: "主机身份已变更，请重新连接。",
};

function call<T>(id: number, request: object, progress = new Channel<Frame>()) {
  return invoke<T>("terminal_script", { id, request, progress });
}

function ScriptCode({ source, engine, change }: {
  source: string; engine: Engine; change: (text: string) => void;
}) {
  const node = useRef<HTMLDivElement>(null);
  const start = useRef(source);
  const view = useRef<EditorView | null>(null);
  useLayoutEffect(() => {
    const editor = new EditorView({
      doc: start.current, parent: node.current!,
      extensions: [
        basicSetup, colors, theme, EditorView.lineWrapping,
        engine === "bash" ? language("Shell") : StreamLanguage.define(powerShell),
        EditorView.contentAttributes.of({ "aria-label": "脚本内容", spellcheck: "false" }),
        EditorView.updateListener.of(event => {
          if (event.docChanged) change(event.state.doc.toString());
        }),
      ],
    });
    view.current = editor;
    editor.focus();
    return () => { view.current = null; editor.destroy(); };
  }, [engine, change]);
  useLayoutEffect(() => {
    const editor = view.current;
    if (editor && source !== editor.state.doc.toString()) {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: source } });
      editor.focus();
    }
  }, [source]);
  return <div className="script-code" ref={node} />;
}

function Summary({ source, changed, frame, revision, question, settings, capture }: {
  capture?: Capture;
  source: string; changed: boolean; frame: Frame; revision: string; question: string; settings: () => void;
}) {
  const sample = useMemo(() => scriptExcerpt(source, frame.output, frame.truncated), [source, frame]);
  if (changed || !question) return <small>{changed ? "脚本已编辑，未自动发送结果。" : "本次没有可关联的提问，未自动发送结果。"}</small>;
  if (sample.localAnswer) return <div className="ai-comment"><span>{sample.localAnswer}</span></div>;
  if (!sample.text) return <small>{sample.note}</small>;
  return <div className="ai-comment" title={sample.note}>
    <AssistantExplanation capture={capture} target="output" text={sample.text} sample={sample.sample} revision={revision}
      scriptQuestion={question} exitCode={frame.exit_code ?? undefined} restore={sample.restore} settings={settings} />
  </div>;
}

export default function ScriptPreview({ original, revision, session, question, focused, expanded, expand, activity, settings, capture }: Props) {
  const [source, change] = useState(original);
  const [ticket, prepare] = useState<Ticket>();
  const [error, fail] = useState("");
  const [phase, mark] = useState<"review" | "running" | "stopping" | "finished">("review");
  const [frame, display] = useState<Frame>();
  const [note, inform] = useState("");
  const [id] = useState(session.current);
  const active = useRef<number | null>(null);
  const live = useRef(false);
  const output = useRef<HTMLPreElement>(null);
  const changed = source !== original;
  const valid = validScript(source);
  const busy = phase === "running" || phase === "stopping";
  const reviewing = phase === "review";
  const engine = session.engine === "bash" ? "Bash" : "PowerShell";
  const lines = source.replace(/\n$/, "").split("\n").length;
  const enabled = expanded && reviewing && valid && !!ticket && !error && focused;

  useCloseWarning(busy ? "脚本正在执行，关闭会话可能会中断任务。请先核对结果。" :
    changed && reviewing ? "脚本有未执行的修改，关闭后将丢失。" : undefined);

  useEffect(() => {
    live.current = true;
    let ignore = false;
    if (id === undefined) fail("请回到空提示符重新提问。当前仅可复制。");
    else void call<Ticket>(id, { op: "inspect" }).then(value => {
      if (ignore) return;
      if (value?.engine !== session.engine || value.remote !== session.remote || !Number.isInteger(value.job)) {
        return fail(errors.script_changed);
      }
      prepare(value);
    }).catch(reason => {
      if (!ignore) fail(errors[String(reason)] ?? "无法核对当前终端，仅可复制。");
    });
    return () => {
      ignore = true;
      live.current = false;
      if (id !== undefined && active.current !== null)
        void call(id, {op:"stop", job:active.current}).catch(() => {});
    };
  }, [id, session.engine, session.remote]);

  useLayoutEffect(() => {
    const el = output.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [frame]);

  async function execute() {
    if (!enabled || id === undefined || !ticket || active.current !== null || !document.hasFocus()) return;
    if (session.current(true) !== id) return fail(errors.script_changed);
    active.current = ticket.job;
    activity(true);
    mark("running");
    inform("");
    expand(false);
    const progress = new Channel<Frame>();
    progress.onmessage = value => {
      if (live.current && active.current === ticket.job) display(value);
    };
    try {
      const result = await call<Frame>(id, {
        op:"run", job:ticket.job, engine:ticket.engine, directory:ticket.directory, revision, script:source,
      }, progress);
      if (live.current) display(result);
    } catch (reason) {
      if (live.current) fail(errors[String(reason)] ?? "结果未知，请核对目标主机后再操作。");
    } finally {
      active.current = null;
      if (live.current) { activity(false); mark("finished"); }
    }
  }

  async function stop() {
    if (id === undefined || active.current === null || phase !== "running") return;
    mark("stopping");
    try { await call(id, { op:"stop", job:active.current }); }
    catch {
      if (live.current && active.current !== null) {
        mark("running");
        inform("未能确认停止，请重试。");
      }
    }
  }

  async function copy() {
    try { await navigator.clipboard.writeText(source); inform("已复制"); }
    catch { inform("请展开脚本后手动复制"); }
  }

  return <div className="script-preview" onKeyDownCapture={e => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && (macShortcuts() ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) void execute();
    }
  }}>
    <div className="script-head">
      <button className="script-toggle" onClick={() => expand(!expanded)} aria-expanded={expanded}>
        {expanded ? <ChevronDown/> : <ChevronRight/>}{expanded ? "收起" : "查看"} {engine} 脚本
        <span>{lines} 行{changed && " · 已编辑"}</span>
        {!expanded && reviewing && <kbd>↵</kbd>}
      </button>
      <button onClick={copy} aria-label="复制脚本" title="复制脚本">{note === "已复制" ? <Check/> : <Copy/>}</button>
      {changed && reviewing && <button onClick={() => change(original)}><RotateCcw/>还原</button>}
      {busy && <button className="script-stop" onClick={stop} disabled={phase === "stopping"}>
        <Square/>{phase === "stopping" ? "正在停止" : "停止"}
      </button>}
    </div>
    {(expanded || !reviewing) && <div className="script-scope">
      <strong>{session.label}</strong>
      {ticket && <span>{ticket.directory != null ? "当前目录" : session.remote ? "SSH 登录目录" : "本机主目录"} · 独立进程，不继承临时变量</span>}
    </div>}
    {expanded && (reviewing ? <ScriptCode engine={session.engine} source={source} change={change} /> :
      <pre className="script-readonly">{source}</pre>)}
    {expanded && reviewing && ticket && !error && <div className="script-actions">
      <button className="script-run" disabled={!enabled} onClick={execute}>
        <Play/>执行脚本<kbd>{macShortcuts() ? "⌘" : "Ctrl"} ↵</kbd>
      </button>
      <small>{!valid ? "请输入有效脚本，最多 24 KiB，不含隐藏字符。" :
        changed || !question ? "仅执行，不自动解读" : capture ? "自动解读筛选后的结果，15 分钟内可追问" : "执行后自动解读筛选过的结果"}</small>
    </div>}
    {note && <small role="status">{note}</small>}
    {busy && <Thinking label={phase === "stopping" ? "正在停止脚本" : "正在执行脚本"} />}
    {frame && <>
      {frame.output && <pre ref={output} className="script-output" aria-label="脚本输出">{frame.output}</pre>}
      {frame.truncated && <small>仅显示末尾 64 KiB</small>}
      {phase === "finished" && !error && frame.exit_code !== null && <>
        <small className="script-status" data-ok={frame.exit_code === 0}>
          {frame.exit_code === 0 ? "执行完成" : "执行失败"} · 退出码 {frame.exit_code}
        </small>
        <Summary frame={frame} source={source} changed={changed} revision={revision} question={question} settings={settings} capture={capture}/>
      </>}
    </>}
    {error && <div role="alert">{error}</div>}
  </div>;
}
