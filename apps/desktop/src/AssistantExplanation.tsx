import { assistantModifier } from "./newTabShortcut";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { BookOpenText, LoaderCircle, X } from "lucide-react";
import { modelError, modelRequest, type Conclusion } from "./liveModel";
import type { Capture } from "./resultMemory";
import type { Terminal } from "@xterm/xterm";
import { emptyPrompt } from "./echoPrompt";
import { privateText, questionForExplanation, type Origin, type OutputExcerpt, type trackOutput } from "./explainOutput";

export function Thinking({ label }: { label: string }) {
  const [seconds, elapsed] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const timer = window.setInterval(() => elapsed(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <div className="ai-thinking" role="status">
    <LoaderCircle aria-hidden />
    <strong>{label}</strong>
    <span className="ai-pulse" aria-hidden><i /><i /><i /></span>
    <span aria-hidden className="ai-elapsed">{seconds} 秒</span>
    <small>Esc 收起</small>
  </div>;
}

export function ExplainAction({ onClick, expanded, left }: {
  onClick: () => void; expanded?: boolean; left?: number;
}) {
  return <button type="button" className="ai-explain" aria-label="解释命令" aria-keyshortcuts={assistantModifier==="⌘"?"Meta+E":"Control+Shift+E"}
    style={left !== undefined ? { position: "absolute", left } : undefined}
    aria-expanded={expanded} onMouseDown={event => event.preventDefault()} onClick={onClick}
    title={"了解这条命令的作用和影响 (" + assistantModifier + " E)"}>
    <BookOpenText aria-hidden />
    {expanded ? "收起解释" : "解释命令"}<kbd>{assistantModifier === "⌘" ? "⌘E" : assistantModifier + " E"}</kbd>
  </button>;
}

type Locate = ReturnType<typeof trackOutput>["actionPosition"];

// The hint, progress indicator and answer use the same comment and anchor.
// Keep all three outside xterm, including when a full line needs extra room.
export function OutputNote({ term, locate, scope, output, close, settings, explain, remember, quote, resume, locateFiles, capture }: {
  capture?: Capture;
  quote?: Conclusion; resume: () => void; locateFiles?: () => void;
  term: Terminal; locate: Locate; scope: () => string; output?: OutputExcerpt; close: () => void;
  settings: () => void; explain: () => void; remember: (value: Conclusion) => void;
}) {
  const note = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = note.current!;
    const pane = el.parentElement!;
    const terminal = term.element;
    const screen = terminal?.querySelector(".xterm-screen");
    if (!screen || !terminal) return;
    const hide = () => {
      el.style.visibility = "hidden";
      terminal.style.removeProperty("translate");
    };
    const place = () => {
      const position = locate();
      if (!output && !position) return hide();
      terminal.style.removeProperty("translate");
      const grid = screen.getBoundingClientRect();
      if (!grid.width || !grid.height) return hide();
      const bounds = pane.getBoundingClientRect();
      const height = grid.height / term.rows;
      const width = grid.width / term.cols;
      const b = term.buffer.active;
      const prompt = b.baseY - b.viewportY + b.cursorY;
      el.style.visibility = "visible";
      el.style.fontSize = (term.options.fontSize ?? 14) + "px";
      el.style.lineHeight = height + "px";
      el.style.maxWidth = grid.width + "px";
      el.style.maxHeight = Math.max(height, Math.floor(term.rows * .45) * height) + "px";
      let x = 0;
      let row = Math.min(term.rows, prompt + 1);
      if (position) {
        const { result } = position;
        const edge = Math.ceil(result.col * width + 14);
        if (edge + el.offsetWidth <= grid.width && el.scrollHeight <= height + 1) {
          row = result.row;
          x = edge;
        } else if (result.row + 1 + Math.ceil(el.offsetHeight / height) <= prompt) {
          row = result.row + 1;
        }
      }
      // On a full line, use the free space after the cursor on the next
      // prompt. An occupied prompt or a selection in scrollback stays intact.
      if (row > prompt && emptyPrompt(term)) {
        const edge = Math.ceil((b.cursorX + 2) * width);
        if (grid.width - edge >= Math.min(220, el.offsetWidth)) {
          row = prompt;
          x = edge;
          el.style.maxWidth = grid.width - x + "px";
        }
      }
      const lift = Math.ceil(Math.max(0, row * height + el.offsetHeight - grid.height));
      if (lift) terminal.style.translate = "0 -" + lift + "px";
      el.style.left = Math.round(grid.left - bounds.left + x) + "px";
      el.style.top = Math.round(grid.top - bounds.top + row * height - lift) + "px";
    };
    const handlers = output ? [] : [
      term.onRender(place), term.onScroll(place), term.onSelectionChange(place), term.onData(hide),
    ];
    const observer = new ResizeObserver(place);
    observer.observe(el);
    observer.observe(screen);
    place();
    return () => {
      observer.disconnect();
      handlers.forEach(handler => handler.dispose());
      terminal.style.removeProperty("translate");
    };
  }, [term, locate, output]);

  if (!output) return <div ref={note} className="ai-output-note ai-result-action">
    <button type="button" className="ai-comment ai-result-hint" aria-label="解读结果" aria-keyshortcuts="Tab"
      onMouseDown={event => event.preventDefault()} onClick={explain}
      onMouseEnter={e => { e.currentTarget.title = scope(); }}
      onFocus={e => { e.currentTarget.title = scope(); }}
      title="结合本次命令解读可见输出，也可以选中文字后按 Tab"><span>按 Tab 解读结果</span></button>
  </div>;

  const description = [output.origin?.question.replaceAll("\n", " · ") || output.title, output.note].join(" · ");
  return <div className="live-ai ai-output-note" ref={note} role="note" tabIndex={-1} aria-label={description} title={description}
    onClick={e => {
      // A pointer click on text or the disclosure keeps typing in xterm.
      // Leave actual selections and keyboard navigation alone.
      if (e.detail && !(e.target as Element).closest("button") && window.getSelection()?.isCollapsed) term.focus();
    }}
    onKeyDown={e => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    }}>
    <div className="ai-comment" aria-live="polite">
      {output.text && (output.sample === "tail" || output.sample === "selection") &&
        <small className="ai-sample">{output.note}</small>}
      {output.localAnswer ? <OutputAnswer text={output.localAnswer} /> : output.text
        ? <AssistantExplanation remember={remember} capture={capture} target="output" text={output.text} sample={output.sample} exitCode={output.exitCode} origin={output.origin} manualCommand={output.command} restore={output.restore} settings={settings} />
        : <div className="ai-detail" role="status">{output.note}</div>}
      {quote && <div className="ai-continue">
        <button title={"只发送原问题、退出码和这条脱敏结论，下一条命令仍需确认\n" + quote.text}
          onMouseDown={e=>e.preventDefault()} onClick={resume}>引用结论并继续排查{output.origin?.step ? " · 第 " + (output.origin.step+1) + " 步" : ""}</button>
        {locateFiles && <button onClick={locateFiles}>定位服务配置</button>}
      </div>}
    </div>
    <button onMouseDown={e => e.preventDefault()} onClick={close} title="收起解读 (Esc)" aria-label="收起解读"><X /></button>
  </div>;
}

function OutputAnswer({ text }: { text: string }) {
  // Providers sometimes ignore the brevity request. Keep the conclusion
  // visible and let the user expand the supporting detail.
  const sentence = text.match(/^[^\n]{1,120}?(?:[。！？!?]|\.(?=\s|$)|\n)/u)?.[0];
  const lead = sentence ?? Array.from(text).slice(0, 120).join("");
  const rest = text.slice(lead.length).trim();
  return <div className="ai-detail ai-result-text">
    <strong>{lead.trim()}{!sentence && rest ? "…" : ""}</strong>
    {rest && (text.length > 110 || rest.includes("\n")
      ? <details><summary>查看详情</summary>{rest}</details>
      : <span>{rest}</span>)}
  </div>;
}

type Props = {
  capture?: Capture;
  remember?: (value: Conclusion) => void;
  target: "command" | "output";
  text: string;
  revision?: string;
  exitCode?: number;
  manualCommand?: string;
  scriptQuestion?: string;
  sample?: OutputExcerpt["sample"];
  origin?: Origin;
  restore?: (answer: string) => string;
  settings: () => void;
};

// Explanation text never passes through the executable suggestion parser,
// enters recent turns, or replaces the current command.
export function AssistantExplanation({ target, text, revision, origin, manualCommand, scriptQuestion, sample, exitCode, restore, settings, remember, capture }: Props) {
  const question = origin?.question ?? scriptQuestion;
  const command = target === "output" ? origin?.command ?? manualCommand : undefined;
  const version = origin?.revision ?? revision;
  const startResult = useEffectEvent(() => {
    if (target !== "output" || !question || !version || !sample || sample === "selection" || origin?.diagnostic) return;
    return capture?.({ revision: version, at: Date.now(), question, command, output: text, sample, exit_code: exitCode });
  });
  const offer = useEffectEvent((answer: string, revision?: string) => {
    if (target !== "output" || !revision || !remember || privateText(answer)) return;
    // Quote only the short, masked conclusion, never restored IPs or raw output.
    const line = answer.split(/\n|(?<=[。！？])/,1)[0].slice(0,240);
    const text = questionForExplanation("", line);
    if (text) remember({text, revision, at: Date.now()});
  });
  const [answer, display] = useState("");
  const [error, fail] = useState("");
  const [retry, retrySelection] = useState<{revision: string}>();
  const [retryable, allowRetry] = useState<string>();
  useEffect(() => {
    let live = true;
    if (privateText(text) || (command && privateText(command))) {
      fail("内容可能包含凭据，已阻止发送。");
      return;
    }
    // StrictMode can synchronously mount, unmount and remount this component.
    queueMicrotask(async () => {
      if (!live) return;
      let bound = retry?.revision ?? version;
      const finish = startResult();
      try {
        // Manual results have no prior conversation. Bind the user's Tab
        // action to the saved model without authorizing automatic summaries.
        if ((command || sample === "selection") && !origin && !bound) {
          const saved = await modelRequest({ op: "read" });
          if (!live) return;
          if (saved.kind !== "settings" || !saved.revision) throw "model_missing";
          bound = saved.revision;
        }
        const reply = await modelRequest({
          op: "explain", target, text, revision: bound,
          ...(sample && { sample }),
          ...(exitCode !== undefined && { exit_code: exitCode }),
          ...(question && { question }), ...(command && { command }),
        });
        if (!live) return;
        if (reply.kind !== "explanation" || !reply.text.trim()) throw "model_response";
        if (reply.revision && reply.revision !== bound && finish) throw "model_changed";
        finish?.(reply.text.trim());
        display(reply.text.trim());
        offer(reply.text.trim(), reply.revision ?? bound);
      } catch (reason) {
        if (reason === "model_changed" || reason === "explanation_blocked") finish?.();
        if (!live) return;
        // Retry only a manual selection, never an automatically read result.
        // Pin the original model revision and the already filtered excerpt.
        if (sample === "selection" && bound && ["model_network", "model_timeout", "model_limit"].includes(String(reason)))
          allowRetry(bound);
        fail(modelError(reason));
      }
    });
    return () => { live = false; };
  }, [target, text, version, question, command, exitCode, sample, retry]);

  if (error) return <div className="ai-detail" role="alert">{error}
    {retryable && <button onMouseDown={e=>e.preventDefault()} onClick={() => {
      retrySelection({revision: retryable});
      allowRetry(undefined);
      fail("");
    }}>重试原选区</button>}
    <button onClick={settings}>模型设置</button>
  </div>;
  if (!answer) return <Thinking label={target === "command" ? "正在解释命令" : "正在解读输出"} />;
  return target === "output" ? <OutputAnswer text={restore ? restore(answer) : answer} /> : <div className="ai-detail">{answer}</div>;
}
