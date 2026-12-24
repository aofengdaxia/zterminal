import { assistantShortcut } from "./newTabShortcut";
import { nextQuestion,serviceGoal } from "./editor/workflow";
import { documentIntent } from "./editor/paths";
import { bookIntent, type ManualRequest } from "./manuals";
import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { Check, Copy, History, Settings, X } from "lucide-react";
import { modelError, modelRequest, type Conclusion, type Turn } from "./liveModel";
import { currentResults, type useResultMemory } from "./resultMemory";
import { AssistantExplanation, ExplainAction, Thinking } from "./AssistantExplanation";
import { questionForExplanation, suggestionOrigin, type Origin } from "./explainOutput";
import { inlineReply } from "./inlineReply";
import { emptyPrompt } from "./echoPrompt";
import { CommandText } from "./preview/CommandText";
import type { ScriptSession } from "./ScriptPreview";
import "./live-assistant.css";

const ScriptPreview = lazy(() => import("./ScriptPreview"));

type Resume = {quote: Conclusion; goal:string; code?:number; step:number};
export type Ask = { resume?: Resume; initial?: string; diagnostic?: { question: string; revision: string; intent?: string } };
type Props = {
  results: ReturnType<typeof useResultMemory>;
  open?: Ask;
  conclusion?: Conclusion;
  term?: Terminal;
  canSuggest?: () => boolean;
  focused: boolean;
  session: ScriptSession | null;
  scriptBusy: boolean;
  activity: (value: boolean) => void;
  close: () => void;
  settings: () => void;
  manuals: (intent:ManualRequest)=>void;
  locateFiles?: (question:string) => void;
  openFile?: (intent: NonNullable<ReturnType<typeof documentIntent>>) => void;
  context?: () => string;
  forgetOrigin: () => void;
  insert: (text: string, run: boolean, followUp: boolean, origin?: Origin) => boolean;
};

// Align the local editor with the visible cursor. Never put questions, status
// text or answers into the terminal buffer, even when there is no room below it.
function anchor(node: HTMLElement, term: Terminal) {
  const screen = term.element?.querySelector(".xterm-screen");
  const pane = node.parentElement;
  if (!screen || !pane || !pane.clientWidth) return;
  // Keep suggestions and their comments together even at the last row.
  // Translate only the display, never resize or write to the PTY.
  term.element?.style.removeProperty("translate");
  const box = screen.getBoundingClientRect();
  const bounds = pane.getBoundingClientRect();
  const b = term.buffer.active;
  const height = box.height / term.rows;
  const y = box.top - bounds.top + (b.baseY - b.viewportY + b.cursorY) * height;
  const x = box.left - bounds.left + b.cursorX * box.width / term.cols;
  const bottom = box.bottom - bounds.top;
  const row = Math.max(22, Math.round(height));
  const inline = node.dataset.review !== "true" && emptyPrompt(term) && bounds.width - x > 315 && y < bottom;
  const left = inline ? x : box.left - bounds.left;
  const top = inline ? y + (height - row) / 2 : Math.min(y + height, bottom);
  node.style.left = Math.round(left) + "px";
  node.style.setProperty("--ai-row", row + "px");
  node.style.setProperty("--ai-space", Math.floor(Math.max(54, box.height - row * 2)) + "px");
  node.style.fontSize = (term.options.fontSize ?? 14) + "px";
  const notes = node.querySelector(".ai-response")!.getBoundingClientRect().height;
  const lift = Math.ceil(Math.max(0, top + row + notes + 4 - bottom));
  if (lift && term.element) term.element.style.translate = "0 -" + lift + "px";
  node.style.top = Math.max(0, Math.round(top - lift)) + "px";
}

export function LiveAssistant({ results, conclusion, open, term, canSuggest, focused, session, scriptBusy, activity, close, settings, manuals, openFile, locateFiles, context, insert, forgetOrigin }: Props) {
  const [attached, attach] = useState<Conclusion>();
  const [draft, edit] = useState("");
  const [review, toggleReview] = useState(false);
  const [history, remember] = useState<Turn[]>([]);
  const [revision, update] = useState<string>();
  const [model, identify] = useState("");
  const [pending, wait] = useState<"ask" | "diagnose">();
  const [error, fail] = useState("");
  const [detail, expand] = useState<"open" | "closed">();
  const [showPast, browse] = useState(false);
  const [latest, display] = useState<Turn>();
  const [question, setQuestion] = useState("");
  const [actionLeft, setActionLeft] = useState<number>();
  const [available, allow] = useState(false);
  const [note, inform] = useState("");
  const line = useRef<HTMLElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const reply = latest && inlineReply(latest.answer, session?.engine);
  const command = reply?.command;
  const script = reply?.script;
  const origin = suggestionOrigin(revision, question, command);
  if (origin && open?.resume) origin.step = open.resume.step;
  if (origin && open?.diagnostic) origin.diagnostic = true;
  const preview = useRef<HTMLElement>(null);
  const [fits, measure] = useState(false);
  const showing = !!command && !draft && !pending && !showPast;
  const runnable = showing && fits && available && focused;

  useLayoutEffect(() => {
    const element = preview.current;
    if (!showing || !element) return;
    const text = element.querySelector(".shell-code")!;
    const refresh = () => {
      const width = element.clientWidth;
      measure(width > 0 && element.scrollWidth <= width + 1);
      // Don't take width away from a command or change Enter eligibility.
      const left = Math.ceil(text.getBoundingClientRect().width) + 14;
      setActionLeft(left + 128 <= width ? left : undefined);
    };
    refresh();
    const observer = new ResizeObserver(refresh);
    observer.observe(element);
    observer.observe(text);
    return () => observer.disconnect();
  }, [showing, command]);

  useLayoutEffect(() => {
    attach(undefined);
    edit(open?.initial ?? "");
    setQuestion("");
    expand(undefined);
    display(undefined);
    toggleReview(false);
    browse(false);
    wait(undefined);
    fail("");
    inform("");
    const diagnostic = open?.diagnostic;
    const resume = open?.resume;
    if (resume) {
      const id = request.current;
      queueMicrotask(() => {
        if (request.current === id) void submit(nextQuestion(resume.goal,resume.code),undefined,resume);
      });
    } else if (diagnostic) {
      const id = request.current;
      queueMicrotask(() => {
        if (request.current === id) void submit(diagnostic.question, diagnostic.revision);
      });
    }
    return () => { request.current++; activity(false); };
  }, [open]);

  useLayoutEffect(() => {
    const node = line.current;
    if (!node || !term || !open) return;
    const position = () => anchor(node, term);
    position();
    allow(canSuggest?.() ?? false);
    // An asynchronous answer must not be pasted into a different prompt.
    const changed = () => { allow(false); position(); };
    const handlers = [term.onWriteParsed(changed), term.onResize(changed), term.onScroll(position)];
    const observer = new ResizeObserver(position);
    observer.observe(node.parentElement!);
    observer.observe(node.querySelector(".ai-response")!);
    return () => {
      observer.disconnect();
      term.element?.style.removeProperty("translate");
      handlers.forEach(h => h.dispose());
    };
  }, [open, term, canSuggest]);

  useLayoutEffect(() => {
    if (open && focused) field.current?.focus({ preventScroll: true });
  }, [open, focused, pending, showPast, detail, scriptBusy]);

  function clear() {
    request.current++;
    attach(undefined);
    remember([]);
    results.clear();
    forgetOrigin();
    setQuestion("");
    update(undefined);
    identify("");
    expand(undefined);
    display(undefined);
    toggleReview(false);
    browse(false);
    wait(undefined);
    fail("");
    inform("");
    field.current?.focus();
  }

  async function submit(text = draft, automatic?: string, resume?: Resume) {
    const question = text.trim();
    if (!question || scriptBusy || (pending && !automatic)) return;
    if (resume && (resume.quote !== conclusion || Date.now()-resume.quote.at >= 900000 ||
        (revision && revision !== resume.quote.revision))) return fail("结论已失效，请重新解读。");
    const document = !resume && !automatic && documentIntent(question);
    if (openFile && document) { close(); openFile(document); return; }
    const intent = !resume && !automatic && bookIntent(question);
    if(intent){ close(); manuals(intent); return; }
    const current = ++request.current;
    wait(automatic ? "diagnose" : "ask");
    expand(undefined);
    display(undefined);
    toggleReview(false);
    browse(false);
    fail("");
    inform("");
    try {
      // An automatic diagnostic must not inherit answers that discussed
      // earlier results, even with the same model configuration.
      const previous = resume || automatic ? [] : history.slice(-6);
      const quote = resume?.quote ?? (!automatic && attached === conclusion ? attached : undefined);
      const observations = automatic || open?.diagnostic || quote ? [] : currentResults(results.items, revision);
      if (resume || quote) results.clear();
      const response = await modelRequest({ op: "ask", question, history: previous, revision: automatic ?? revision ?? quote?.revision,
        ...(observations.length && { results: observations }),
        ...(quote && {quote}),
        automatic: !!automatic, context: context?.() });
      if (request.current !== current) return;
      if (response.kind !== "answer") throw "model_response";
      attach(undefined);
      const turn = { question, answer: response.answer };
      // A recovered question carries only its fixed topic. Never reuse
      // raw terminal text or an unrelated diagnostic as a question.
      setQuestion(previous => resume ? resume.goal : automatic ? open?.diagnostic?.intent ?? "" : questionForExplanation(
        revision === response.revision ? previous || observations.at(-1)?.question || "" : "", question));
      identify(response.model);
      update(response.revision);
      const priorTurns = automatic && revision === response.revision ? history : previous;
      remember([...priorTurns.slice(-5), turn]);
      display(turn);
      edit("");
    } catch (reason) {
      if (request.current === current) fail(modelError(reason));
    } finally {
      if (request.current === current) wait(undefined);
    }
  }

  async function copy() {
    if (!command) return;
    const current = request.current;
    let message = "已复制";
    try { await navigator.clipboard.writeText(command); }
    catch { message = "请选中命令后复制"; }
    if (request.current === current) {
      inform(message);
      field.current?.focus();
    }
  }

  function accept(run = false) {
    if (!command || !showing || !focused) return;
    if (run) {
      const code = preview.current;
      if (!runnable || !code || code.scrollWidth > code.clientWidth + 1 || !code.clientWidth || !document.hasFocus()) return;
    }
    if (!available) return void copy();
    if (insert(command, run, !!reply?.followUp, origin)) return close();
    allow(false);
    inform("提示符已变化，请复制后核对");
    field.current?.focus();
  }

  function toggleExplanation() {
    if (showing) expand(value => value === "open" ? "closed" : "open");
  }

  if (!open) return null;
  const linked = attached && attached === conclusion || open.diagnostic ? [] : currentResults(results.items, revision);
  const explain = showing && <ExplainAction left={actionLeft} expanded={detail === "open"} onClick={toggleExplanation} />;
  // xterm stays inert through mouse-up. Only a click that starts and ends
  // outside this panel dismisses it. Never discard an unsent question.
  const backdrop = <div className="ai-backdrop" aria-hidden="true"
    onMouseDown={event => event.preventDefault()} onClick={scriptBusy || review || draft && !pending ? undefined : close} />;
  const panel = <section className="live-ai" data-review={!!script && review} aria-label="终端 AI" ref={line} tabIndex={-1}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.ctrlKey && e.code === "KeyC" && (e.target as Element).closest(".script-preview")) return;
      if (assistantShortcut(e) && e.code === "KeyE") {
        e.preventDefault();
        if (!e.repeat) toggleExplanation();
        return;
      }
      if (e.key === "Escape" || (assistantShortcut(e) && e.code === "KeyI") ||
          (e.ctrlKey && e.code === "KeyC")) {
        e.preventDefault();
        if (scriptBusy) return;
        if (showPast) browse(false);
        else if (e.key === "Escape" && script && review) { toggleReview(false); field.current?.focus(); }
        else if (e.key === "Escape" && showing && detail === "open") expand("closed");
        else close();
      }
    }}>
    <div className="ai-prompt" data-suggestion={showing}>
      <input ref={field} value={draft} onChange={e => { edit(e.target.value); browse(false); inform(""); }}
        readOnly={!!pending || scriptBusy} maxLength={8192} aria-label="向 AI 提问" autoComplete="off" spellCheck={false}
        aria-description={showing ? command : undefined}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            if (scriptBusy) return;
            if (showing) accept(true);
            else if (script && !draft && !showPast) toggleReview(true);
            else if (!showPast) void submit();
          } else if (e.key === "Tab" && !e.shiftKey && showing) {
            e.preventDefault();
            if (!e.repeat) accept();
          } else if (e.key === "ArrowUp" && !draft && !pending && history.length) {
            e.preventDefault();
            edit(history[history.length - 1].question);
            browse(false);
          }
        }}
        placeholder={showing ? "" : scriptBusy ? "脚本执行中…" : pending ? "已提交" : latest ? "继续提问…" : "输入你的问题…"} />
      {showing && <code className="ai-command" ref={preview} dir="ltr"><CommandText text={command!} /></code>}
      {actionLeft !== undefined && explain}
      {!pending && !showing && <button className="ai-send" aria-label="发送问题" disabled={!draft || scriptBusy} onClick={() => void submit()}>✦ 提问 ↵</button>}
      {!!history.length && !pending &&
        <button disabled={scriptBusy} title="最近问答" aria-label="最近问答" aria-expanded={showPast} onClick={() => browse(!showPast)}><History /></button>}
      <button disabled={scriptBusy} onClick={close} title="返回终端 (Esc)" aria-label="收起 AI"><X /></button>
    </div>
    <div className="ai-response" data-script={!!script && !showPast} aria-live="polite" data-notes={!!reply && !showPast && !pending && !error}>
      {!!linked.length && !pending && !showPast && !showing && !scriptBusy && (!latest || !!draft || !!error) &&
        <div className="ai-results">
          <details>
            <summary>追问将带上 {linked.length} 次执行结果</summary>
            {linked.map((item, index) => <div key={index}>
              <strong>{item.question}</strong>
              {item.command && <code>{item.command}</code>}
              <small>{new Date(item.at).toLocaleTimeString()} · {item.sample === "tail" ? "末尾片段" : "本次片段"}
                {item.exit_code !== undefined && " · 退出码 " + item.exit_code}</small>
              <pre>{item.output}</pre>
              {item.interpretation && <span>{item.interpretation}</span>}
            </div>)}
          </details>
          <button onClick={() => { results.clear(); setQuestion(""); field.current?.focus(); }}>移除结果</button>
        </div>}
      {locateFiles && !pending && serviceGoal(draft) && !documentIntent(draft) && !showPast && <div className="ai-quote">
        <button onClick={()=>locateFiles(draft)}>定位服务配置</button>
        <span>在当前主机检查 Nginx 或 PHP-FPM · 回车仍向 AI 提问</span>
      </div>}
      {conclusion && (!revision || revision === conclusion.revision) && !pending && !showPast && !open.diagnostic &&
        !showing && !latest && <div className="ai-quote">
          <button aria-pressed={attached === conclusion} title="只随这一次提问发送结论，不附带执行结果"
            onClick={() => {attach(attached === conclusion ? undefined : conclusion); field.current?.focus();}}>
            {attached === conclusion ? "已引用 · 移除" : "引用刚才的结论"}
          </button>
          <span>{new Date(conclusion.at).toLocaleTimeString()} · {conclusion.text}</span>
        </div>}
      {/* Keep the same, already requested explanation when switching views. */}
      {command && detail && <div className="ai-command-detail" hidden={!showing || detail === "closed"}>
        <div className="ai-comment" onClick={e => {
          if (e.detail && !(e.target as Element).closest("button") && window.getSelection()?.isCollapsed) field.current?.focus();
        }}>
          <AssistantExplanation target="command" text={command} revision={revision} origin={origin} settings={settings} />
        </div>
      </div>}
      {pending ? <Thinking label={pending === "diagnose" ? "正在分析执行结果" : "AI 正在思考"} />
        : showPast ? <>
        <div className="ai-past-head"><span>{model} · 最近问答</span><button onClick={clear}>清空对话</button></div>
        {[...history].reverse().map(({question, answer}, index) => {
          const previous = inlineReply(answer, session?.engine);
          return <div key={index} className="ai-past">
            <strong>{question}</strong>
            {previous.command && <code><CommandText text={previous.command} /></code>}
            {previous.script && <details><summary>查看原脚本</summary><code>{previous.script}</code></details>}
            {previous.text}
          </div>;
        })}
      </> : error ? <div role="alert">{error}
        {!!history.length && <button onClick={clear}>清空对话</button>}
        <button onClick={settings}><Settings />打开设置</button>
      </div> : reply ? <>
        {reply.text && !(showing && detail === "open") &&
          <div className="ai-answer ai-comment" title={[model, context?.()].filter(Boolean).join(" · ")}>
            <div><span>{reply.text}</span>{!command && !script && <small className="ai-text-only">本次未执行命令</small>}</div>
          </div>}
        {showing && <div className="ai-advice">
          {runnable && <button onClick={() => accept(true)} className="ai-run" aria-label="执行建议"
            title={origin ? "当前模型会解读筛选过的输出，15 分钟内可追问" : "执行这一条命令"}>
            <kbd>↵</kbd>{origin ? "执行并解读" : "执行"}
          </button>}
          <button className="ai-use" onClick={() => accept()} aria-label={available ? "填入" : "复制到剪贴板"}
            title={available ? "填入提示符，继续编辑" : "提示符已变化或不支持括号粘贴，请复制后核对"}>
            <kbd>Tab</kbd>{available ? "编辑" : "复制"}
          </button>
          {actionLeft === undefined && explain}
          <small>{!available ? "当前仅可复制" : !fits ? "命令较长，请先编辑核对" : "直接打字追问"}</small>
          {available && <button aria-label="复制命令" title="复制命令" onClick={copy}>
            {note === "已复制" ? <Check /> : <Copy />}
          </button>}
        </div>}
        {note && <small role="status">{note}</small>}
      </> : null}
      {script && session && revision && <div hidden={showPast}>
        <Suspense fallback={<Thinking label="正在准备脚本"/>}>
          <ScriptPreview original={script} revision={revision} question={question} session={session}
            capture={open.diagnostic ? undefined : results.capture}
            expanded={review} expand={toggleReview} activity={activity} focused={focused && !showPast && !draft} settings={settings}/>
        </Suspense>
      </div>}
    </div>
  </section>;
  return <>{backdrop}{panel}</>;
}
