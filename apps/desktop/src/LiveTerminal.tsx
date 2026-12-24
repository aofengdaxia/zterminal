import { assistantModifier, assistantShortcut } from "./newTabShortcut";
import { OpenDocument, shortcut, supported as documentsSupported } from "./editor/client";
import { serviceGoal } from "./editor/workflow";
import { documentAddress, documentUnderPointer, openPath, registerDocuments, type DocumentAddress } from "./editor/paths";
import { shellDirectories } from "./editor/shellDirectory";
import { ActionMenu, type MenuPoint } from "./ActionMenu";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ManualGuide } from "./ManualGuide";
import { ManualSession } from "./manualRuntime";
import type { ManualRequest } from "./manuals";
import { useCloseWarning } from "./CloseGuard";
import { trackOutput, type Origin, type OutputExcerpt } from "./explainOutput";
import { OutputNote } from "./AssistantExplanation";
import { attachOutputColors } from "./outputColors";
import { monitorShell } from "./terminalContext";
import { modelRequest, type Conclusion } from "./liveModel";
import { useResultMemory } from "./resultMemory";
import { singleLine } from "./inlineReply";
import { invoke } from "@tauri-apps/api/core";
import { TerminalFind } from "./TerminalFind";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { BookOpenText, Columns2, Copy, FileCode2, FileSearch, FolderOpen, GripVertical, RefreshCw, Sparkles, Unplug } from "lucide-react";
import { attachPrompt, type Completed } from "./bashPrompt";
import { useLiveHistory } from "./LiveHistory";
import { ConnectionStatus, failureTitle, phases, type ConnectionNotice, type Phase } from "./ConnectionStatus";
import { LiveAssistant, type Ask } from "./LiveAssistant";
import { attachEchoColors, emptyPrompt, questionDraft } from "./echoPrompt";
import { localShell, localTerminalSupported, macShortcuts, personalHost, message, terminalSupported, type SavedHost } from "./owner";
import type { BeginDrag } from "./preview/Docking";
import "@xterm/xterm/css/xterm.css";
import "./live-terminal.css";

type Size = { cols: number; rows: number };
type Input = { op: "data"; bytes: number[] } | { op: "resize"; size: Size };
type Frame = { kind: "connecting"; stage: Phase } | { kind: "ready" } | { kind: "data"; bytes: number[] }
  | { kind: "error"; code: string } | { kind: "exit"; code: number | null };
type Props = {
  target: SavedHost | null;
  fontSize: number;
  focus: number;
  begin: BeginDrag;
  tabId: string;
  historyShell?: boolean;
  newBash: () => void;
  search: boolean;
  closeSearch: () => void;
  settings: () => void;
  manuals:(intent:ManualRequest)=>void;
};

export default function LiveTerminal({ target, fontSize, focus, begin, tabId, settings, manuals, historyShell, newBash, search, closeSearch }: Props) {
  const [guide,bindGuide]=useState<ManualSession>();
  const [nearTop,positionGuide]=useState(false);
  const screen = useRef<HTMLDivElement>(null);
  const view = useRef<{ term: Terminal; fit: () => void; fill: (text: string) => boolean; canSuggest: () => boolean; scriptSession: (checkFocus?: boolean) => number | undefined; suggest: (text: string, run: boolean, followUp: boolean, origin?: Origin) => boolean; output?: ReturnType<typeof trackOutput>; context: () => string; explainOutput: () => void; stop: () => void } | null>(null);
  const [attempt, retry] = useState<{ compatible: boolean; previous?: string }>({ compatible: false });
  const [status, show] = useState("正在启动");
  const [notice, display] = useState<ConnectionNotice | null>(target ? { phase: "preparing" } : null);
  const [dimensions, measure] = useState("");
  const [done, ended] = useState(false);
  const [connected, connect] = useState(false);
  const [scriptBusy, scriptActivity] = useState(false);
  const assistant = localTerminalSupported();
  const personal = personalHost(target);
  const powershell = !target && localShell() === "PowerShell";
  const bashHistory = terminalSupported() && !powershell && (!target || !personal);
  const [asking, ask] = useState<Ask & { output?: OutputExcerpt; accepted?: boolean }>();
  const results = useResultMemory();
  const [conclusion, remember] = useState<Conclusion>();
  const [modelGeneration, resetModel] = useState(0);
  const note = asking?.output;
  useEffect(() => {
    if (note) remember(undefined);
  }, [note]);
  useEffect(() => {
    if (!conclusion) return;
    const timer = window.setTimeout(() => remember(undefined), Math.max(0, conclusion.at + 900000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [conclusion]);
  const editor = note ? undefined : asking;
  const askingNow = useRef(asking);
  askingNow.current = asking;
  const [diagnosing, setDiagnosing] = useState(false);
  const [integrated, detect] = useState(false);
  const [macArchitecture, setMacArchitecture] = useState("");
  const [disconnecting, confirm] = useState(false);
  const history = useLiveHistory(target);
  function books(intent:ManualRequest){
    manuals({...intent,host:target?.id,session:history.session});
  }
  const browsing = useRef(false);
  browsing.current = history.visible || search;
  const openFile = useContext(OpenDocument);
  const canPick = documentsSupported() && (!target || personal);
  const canOpen = canPick && !powershell;
  const directories = useRef<ReturnType<typeof shellDirectories> | null>(null);
  type Candidate = DocumentAddress & { choices?: DocumentAddress[] };
  const pressed = useRef<{ x: number; y: number; file: Candidate } | null>(null);
  const [pathMenu, setPathMenu] = useState<{ at: MenuPoint; address: Candidate; beside?: boolean }>();
  useEffect(() => {
    if (!connected || focus < 0 || search || editor) setPathMenu(undefined);
  }, [connected, focus, search, editor]);
  function pathAt(event: { clientX: number; clientY: number }): Candidate | undefined {
    const term = view.current?.term;
    if (!canOpen || !connected || !term) return;
    const link = documentUnderPointer(term, event);
    if (!link) return;
    const address = directories.current?.resolve(link) ?? link;
    if (!link.alternatives) return address;
    const choices = link.alternatives.map(path =>
      directories.current?.resolve({ ...link, path }) ?? { path, line: link.line });
    return { ...address, choices: [address, ...choices] };
  }
  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
    } catch {
      show("复制失败");
    }
  }
  function enterPath() {
    if (!canOpen) return openFile({ op: "pick" });
    const selected = view.current?.term.getSelection() ?? "";
    openFile({ op: "address", host: target, initial: documentAddress(selected) ? selected.trim() : undefined });
  }
  const locateFiles = (question = "") => {
    ask(undefined);
    openFile({op:"locate",host:target},{question});
  };
  const resume = () => {
    if (!note || !conclusion || !connected || focus < 0 || Date.now()-conclusion.at >= 900000 ||
        note.origin && note.origin.revision !== conclusion.revision) return;
    ask({resume:{quote:conclusion,goal:note.origin?.question || "分析最近一次命令的结果",
      code:note.exitCode,step:(note.origin?.step ?? 1) + 1}});
  };
  const p = target?.profile;
  const name = p ? [p.alias, p.login + "@" + p.address + ":" + p.port].join(" · ")
    : "本机 · " + localShell();
  const inFlight = useRef(false);
  useCloseWarning(() => {
    if (done || (!inFlight.current && view.current?.term.buffer.active.type !== "alternate")) return;
    return target
      ? "远程命令可能仍在运行。关闭会断开 SSH，远端执行结果可能未知，请先核对。"
      : "本地命令可能仍在运行。关闭会结束会话，前台程序可能被中断。";
  });

  useEffect(() => {
    const node = screen.current!;
    inFlight.current = false;
    const term = new Terminal({
      fontSize, fontFamily: 'Jet, "DejaVu Sans Mono", monospace',
      allowProposedApi: true, cursorBlink: true, lineHeight: 1.2, scrollback: 5000, disableStdin: true,
      theme: {
        background: "#0e1016", foreground: "#edeef7", cursor: "#ab9aff",
        selectionBackground: "#473c79", green: "#62d9af", blue: "#8fafff", red: "#ff7882",
        yellow: "#ffcd79", magenta: "#dba6ff", cyan: "#56d6e5", brightBlue: "#80cfff",
        brightRed: "#ff927e", brightGreen: "#87eaaa", brightYellow: "#ffe09e", brightCyan: "#88e5fc",
      },
    });
    const addon = new FitAddon();
    term.loadAddon(addon);
    term.open(node);
    let monitor: ReturnType<typeof monitorShell> | undefined;
    const output = assistant ? trackOutput(term, () => monitor?.integrated() ?? false) : undefined;
    const clearOutput = assistant ? attachOutputColors(term) : undefined;
    const clearColors = assistant && (powershell || target && !bashHistory) ? attachEchoColors(term) : undefined;
    // The terminal peer cannot write the desktop clipboard or add clickable links.
    if (canOpen) registerDocuments(term, macShortcuts());
    term.parser.registerOscHandler(52, () => true);
    term.parser.registerOscHandler(8, () => true);
    let closed = false;
    let ready = false;
    let phase: Phase = "preparing";
    let watchdog: number | undefined;
    let id: number | undefined;
    let writing = false;
    // Until the server answers, an apparently empty row may already have
    // part of a command in flight. Never divert its arguments to the editor.
    let awaitingEcho: false | "spaces" | "input" = false;
    let inserting = false;
    let stagedAI:string|undefined;
    let guideSession:ManualSession|undefined;
    let staging=false;
    let summaryTimer: number | undefined;
    let diagnostics: string | undefined;
    let settingsCheck = 0;
    const readPolicy = async () => {
      const check = ++settingsCheck;
      diagnostics = undefined;
      setDiagnosing(false);
      monitor?.reset();
      if (!monitor || closed) return;
      try {
        const saved = await modelRequest({ op: "read" });
        if (closed || check !== settingsCheck || saved.kind !== "settings" || !saved.diagnostics) return;
        diagnostics = saved.revision;
        setDiagnosing(!!diagnostics);
      } catch { /* A missing profile must never prevent normal shell use. */ }
    };
    const changed = () => { remember(undefined); results.clear(); resetModel(g => g+1); output?.forget(); ask(undefined); void readPolicy(); };
    if (assistant) window.addEventListener("zt-model-saved", changed);
    const pending: Input[] = [];
    const encoder = new TextEncoder();
    const fit = () => {
      if (node.clientWidth && node.clientHeight) addon.fit();
    };
    let prompt: ReturnType<typeof attachPrompt> | undefined;
    const completed: Completed[] = [];
    const atPrompt = () => ready && !closed && !writing && !pending.length && !awaitingEcho
      && (!monitor || monitor.atShell()) && term.buffer.active.baseY === term.buffer.active.viewportY && emptyPrompt(term);
    const canSuggest = () => atPrompt() && (term.modes.bracketedPasteMode || powershell && monitor?.integrated() === true);
    const dismissNote = () => { if (askingNow.current?.output) ask(undefined); };
    function cancelSummary() {
      window.clearTimeout(summaryTimer);
      output?.cancelSummary();
    }
    function explainOutput() {
      if (!output || !ready || closed || !node.closest(".pane.current")) return;
      if (askingNow.current) return dismissNote();
      cancelSummary();
      monitor?.reset();
      ask({ output: output.read() });
    }
    function scheduleSummary() {
      if (!output?.pendingSummary()) return;
      // The exit marker, bracketed paste flag and prompt can arrive separately.
      // Debounce repaints. Only the accepting terminal can claim this result.
      window.clearTimeout(summaryTimer);
      summaryTimer = window.setTimeout(() => {
        if (closed || !output.pendingSummary()) return;
        if (askingNow.current || browsing.current || !node.closest(".pane.current") ||
            term.hasSelection() || term.buffer.active.viewportY !== term.buffer.active.baseY) {
          cancelSummary();
          term.refresh(0, term.rows - 1);
          return;
        }
        // Pasting and summarizing have different requirements. A shell may
        // turn off bracketed paste after the command, and PTY output can beat
        // the input acknowledgement. Neither prevents a read-only summary.
        if (!ready || awaitingEcho || (monitor && !monitor.atShell())) return;
        const summary = output.takeSummary();
        if (summary) ask({ output: summary, accepted: true });
      }, 110);
    }
    view.current = {
      term, fit, canSuggest, explainOutput, output,
      scriptSession: (checkFocus = false) => !closed && ready &&
        (!checkFocus || (!inserting && atPrompt() && !browsing.current && node.closest(".pane.current"))) ? id : undefined,
      fill: (text) => {
        if (prompt) return ready && !writing && !pending.length && !!prompt?.fill(text);
        if (inFlight.current || !canSuggest() || !singleLine(text) || askingNow.current ||
            !node.closest(".pane.current")) return false;
        inserting = true;
        try { term.paste(text); } finally { inserting = false; }
        return true;
      },
      context: () => (monitor?.context() ?? (target ? "SSH · 系统未知" : "本机 · " + localShell()))
        + " · 脚本解释器 " + (powershell ? "Windows PowerShell 5.1" : localShell() === "zsh" && !target ? "Bash 3.2" : "Bash"),
      suggest(command, run, followUp, origin) {
        if (!canSuggest() || !singleLine(command) || !node.closest(".pane.current")) return false;
        if (run) {
          // One user Enter, one frame, no replay. Never use this path in a
          // response callback, on a PTY event, or after the prompt changes.
          stagedAI=undefined;
          if (bashHistory) prompt?.submitted(origin?.command);
          else if (history.recording()) monitor?.submitted(origin?.command);
          const linked = output?.begin(origin);
          // A question-linked explanation replaces the optional diagnostic
          // follow-up. One accepted command should cause only one request.
          if (diagnostics && !linked) monitor?.arm(followUp, command);
          else monitor?.reset();
          awaitingEcho = "input";
          // PSReadLine on Windows PowerShell can omit bracketed paste. An
          // integrated, empty prompt and a single control-free line are required.
          input(encoder.encode(term.modes.bracketedPasteMode
            ? "\x1b[200~" + command + "\x1b[201~\r" : command + "\r"));
        } else {
          inserting = true;
          try { term.paste(command); } finally { inserting = false; }
          output?.stage(origin);
          stagedAI=origin?.command;
        }
        return true;
      },
      stop: () => ready ? finish("已断开 · 请核对未完成的操作") : fail("cancelled"),
    };
    const observer = new ResizeObserver(fit);
    observer.observe(node);

    function progress(next: Phase) {
      if (!target || closed || ready) return;
      phase = next;
      display({ phase });
      window.clearTimeout(watchdog);
      // Native network deadlines are 15s. Cover lost IPC replies separately.
      // GTK asks for confirmation during open_terminal. AppKit reports that
      // phase explicitly, so a user reading the fingerprint is never timed out.
      if (phase === "confirming" || (phase === "preparing" && terminalSupported() && (!personal || localShell() === "Bash"))) return;
      watchdog = window.setTimeout(() => fail("startup_timeout"), 25_000);
    }
    function fail(code: string) {
      if (closed) return;
      if (target && !ready) {
        // Linux uses the general timeout code for the initial SSH login.
        if (code === "timeout" && id !== undefined) code = "ssh_timeout";
        display({ phase, code });
        finish(failureTitle(code));
      } else {
        finish(code === "cancelled" ? "已取消打开终端" : message(code));
      }
    }
    function release() {
      directories.current?.dispose();
      directories.current = null;
      pressed.current = null;
      guideSession?.dispose();
      inFlight.current = false;
      window.clearTimeout(watchdog);
      cancelSummary();
      output?.dispose();
      monitor?.dispose();
      monitor = undefined;
      prompt?.dispose();
      prompt = undefined;
      completed.length = 0;
      pending.length = 0;
      ready = false;
      if (id !== undefined) void invoke("close_terminal", { id }).catch(() => {});
      id = undefined;
    }
    function finish(text: string) {
      if (closed) return;
      closed = true;
      term.options.disableStdin = true;
      release();
      show(text);
      connect(false);
      confirm(false);
      ended(true);
      remember(undefined);
      results.clear();
      ask(undefined);
    }
    async function flush() {
      if (writing) return;
      writing = true;
      try {
        while (ready && pending.length) {
          await invoke("terminal_input", { id, frame: pending.shift() });
        }
      } catch {
        finish(message("session_closed"));
      } finally {
        writing = false;
      }
    }
    function send(frame: Input) {
      if (!ready || closed) return;
      if (frame.op === "resize" && pending.at(-1)?.op === "resize") pending.pop();
      if (pending.length >= 256) return finish("输入过快，已断开。请核对执行结果。");
      pending.push(frame);
      void flush();
    }
    function input(bytes: Uint8Array) {
      if (!ready || closed) return;
      if (bytes.length > 1024 * 1024) {
        show("已忽略超过 1 MiB 的输入");
        return;
      }
      // Cover the interval before the first output, including AI submissions.
      // Without integration there is no reliable end marker. Stay cautious
      // until disconnect instead of trusting arbitrary prompt-looking output.
      if (bytes.includes(13) || bytes.includes(10)) inFlight.current = true;
      for (let at = 0; at < bytes.length; at += 8192)
        send({ op: "data", bytes: Array.from(bytes.subarray(at, at + 8192)) });
    }
    // A result comment is a read-only annotation. Leave xterm focused so
    // the first new character follows the normal Shell/AI routing below.
    if (assistant) {
      // Reflow can move the viewport and invalidates future xterm ranges.
      // Keep an already captured excerpt and its in-flight request intact.
      term.onScroll(()=>{if (term.buffer.active.viewportY !== term.buffer.active.baseY) dismissNote();});
    }
    term.onData((s) => {
      if(!staging)guideSession?.input(s);
      dismissNote();
      cancelSummary();
      // If the only unacknowledged input is whitespace at the very start
      // of a prompt, a fast IME commit may still start a local question.
      const canAsk = assistant && ready && !closed && !inserting && awaitingEcho !== "input" &&
        (!monitor || monitor.atShell());
      if (canAsk) {
        const initial = questionDraft(term, s);
        if (initial !== undefined) { output?.reset(); monitor?.reset(); ask({ initial }); return; }
      }
      if (s === "\r" && !askingNow.current && node.contains(document.activeElement)) {
        const linked = output?.begin();
        if (bashHistory) prompt?.submitted(linked ? stagedAI : undefined);
        else if (history.recording()) monitor?.submitted(linked ? stagedAI : undefined);
        stagedAI=undefined;
        if (diagnostics && !linked) monitor?.arm();
        else monitor?.reset();
      } else {
        stagedAI=undefined;
        prompt?.submitted();
        // Any intervening keystroke, even before SSH echoes it, revokes
        // an editable suggestion and the previous result's Tab shortcut.
        output?.reset();
        monitor?.reset();
      }
      awaitingEcho = canAsk && /^ +$/.test(s) && emptyPrompt(term) ? "spaces" : "input";
      input(encoder.encode(s));
    });
    term.onBinary((s) => {
      output?.reset();
      input(Uint8Array.from(s, (c) => c.charCodeAt(0)));
    });
    term.onResize(({ cols, rows }) => {
      measure(`${cols} × ${rows}`);
      send({ op: "resize", size: { cols, rows } });
    });
    term.attachCustomKeyEventHandler((e) => {
      if (askingNow.current?.output && !e.isComposing && (e.key === "Escape" || (e.ctrlKey && e.code === "KeyC") || e.key === "Enter")) {
        // Return while reviewing a result must not submit an existing input.
        e.preventDefault();
        if (e.type === "keydown" && !e.repeat) dismissNote();
        return false;
      }
      if (output && ready && e.key === "Tab" && !e.isComposing && e.keyCode !== 229 &&
          !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey &&
          node.contains(document.activeElement) && node.closest(".pane.current") &&
          !browsing.current && !awaitingEcho && (!monitor || monitor.atShell()) && emptyPrompt(term) &&
          (askingNow.current?.output || output.hintPosition() || term.hasSelection())) {
        e.preventDefault();
        if (e.type === "keydown" && !e.repeat && !askingNow.current) explainOutput();
        return false;
      }
      if (assistant && ready && e.type === "keydown" && !e.isComposing && assistantShortcut(e) && e.code === "KeyI") {
        e.preventDefault();
        cancelSummary();
        monitor?.reset();
        ask({});
        return false;
      }
      if (((e.ctrlKey && e.shiftKey) || e.metaKey) && e.code === "KeyC" && term.hasSelection()) {
        if (e.type === "keydown") void navigator.clipboard?.writeText(term.getSelection()).catch(() => show("复制失败"));
        return false;
      }
      return true;
    });

    async function start() {
      if (closed) return;
      if (target) progress("preparing");
      else show("正在启动");
      ended(false);
      detect(false);
      results.clear();
      setMacArchitecture("");
      history.begin(null);
      fit();
      try {
        const size = { cols: term.cols, rows: term.rows };
        measure(`${size.cols} × ${size.rows}`);
        const opened = await invoke<{ id: number; tag: string | null }>("open_terminal", {
          target: target && { host_id: target.id, revision: target.revision },
          ...(historyShell && {historyShell: true}),
          ...(attempt.compatible && { compatible: true }),
          size,
        });
        id = opened.id;
        if (closed) return release();
        const tag = opened.tag;
        if (canOpen) directories.current = shellDirectories(term, opened.id, bashHistory ? null : tag, !!target);
        if (assistant && tag) {
          history.begin(tag, target && !personal ? undefined : opened.id);
          monitor = monitorShell(term, tag, !!target, (question, intent) => {
            if (!diagnostics || closed || !ready || askingNow.current || awaitingEcho ||
                !node.contains(document.activeElement) || !node.closest(".pane.current")) return;
            ask({ diagnostic: { question, intent, revision: diagnostics } });
          }, (type, code) => {
            inFlight.current = type === "C";
            output?.event(type, code);
            if (type === "D" && !bashHistory) {
              detect(true);
              if (!target && localShell() === "zsh") setMacArchitecture(monitor?.macArchitecture() ?? "");
              guideSession?.ended();
            }
          }, bashHistory ? undefined : entry => completed.push(entry), bashHistory);
          void readPolicy();
        }
        if (tag && bashHistory) {
          prompt = attachPrompt(term, tag, (entry) => completed.push(entry), () => detect(true),
            history.recording, running => { inFlight.current = running; if(!running)guideSession?.ended(); },
            cwd => directories.current?.mark(cwd || undefined));
        }
        if (target) progress("connecting");
        while (!closed) {
          const frame: Frame = await invoke("terminal_read", { id });
          if (closed) return;
          switch (frame.kind) {
            case "connecting":
              if (!Object.hasOwn(phases, frame.stage)) return fail("session_closed");
              progress(frame.stage);
              break;
            case "ready":
              window.clearTimeout(watchdog);
              display(null);
              ready = true;
              if(tag){
                guideSession=new ManualSession(tabId,opened.id,target,(text)=>{
                  if(!history.recording() || inFlight.current || browsing.current || askingNow.current ||
                     awaitingEcho || !ready || closed)return false;
                  staging=true;
                  try {
                    term.focus();
                    return view.current?.fill(text) ?? false;
                  } finally {staging=false;}
                },()=>!closed && ready && !!node.closest(".pane.current") && !document.querySelector('[role="dialog"]'));
                bindGuide(guideSession);
              }
              connect(true);
              if (assistant && historyShell && tag) void history.enableLocal();
              term.options.disableStdin = false;
              show("已连接");
              fit();
              send({ op: "resize", size: { cols: term.cols, rows: term.rows } });
              if (!browsing.current && node.closest(".pane.current")) term.focus();
              break;
            case "data":
              if (!ready) return fail("session_closed");
              dismissNote();
              await new Promise<void>((resolve) => term.write(new Uint8Array(frame.bytes), resolve));
              awaitingEcho = false;
              scheduleSummary();
              // Finish the bounded batch in order, before releasing this session.
              for (const entry of completed.splice(0)) {
                guideSession?.completed(entry);
                if (!closed && tag) await history.record(opened.id, tag, entry);
              }
              guideSession?.flushed();
              if (guideSession?.read()) positionGuide(term.buffer.active.cursorY>=term.rows/2);
              break;
            case "exit":
              if (!ready) return fail("session_closed");
              return finish(frame.code === null ? "连接中断 · 结果未知，请核对后再操作" : `会话结束 · 退出码 ${frame.code}`);
            case "error":
              return fail(frame.code);
            default:
              return fail("session_closed");
          }
        }
      } catch (reason) {
        fail(typeof reason === "string" ? reason : "session_closed");
      }
    }
    // StrictMode may immediately remount this view. Never open two real shells.
    const init = requestAnimationFrame(() => void start());
    return () => {
      closed = true;
      cancelAnimationFrame(init);
      window.removeEventListener("zt-model-saved", changed);
      observer.disconnect();
      release();
      view.current = null;
      clearColors?.();
      clearOutput?.();
      term.dispose();
    };
  }, [target, attempt, assistant, historyShell]);

  useLayoutEffect(() => {
    if (!view.current) return;
    view.current.term.options.fontSize = fontSize;
    view.current.fit();
  }, [fontSize, attempt, target]);

  useLayoutEffect(() => {
    if (!view.current) return;
    if (focus >= 0 && !search && !history.visible && !notice && !done && !editor) view.current.term.focus();
    else view.current.term.blur();
  }, [fontSize, focus, search, attempt, history.visible, notice, done, asking]);

  const label = notice && !notice.code ? phases[notice.phase] : status;
  const terminalName = connected && macArchitecture ? name + " · " + macArchitecture : name;
  function reconnect(compatible = attempt.compatible, previous = attempt.previous) {
    if (target) display({ phase: "preparing" });
    retry({ compatible, previous: compatible ? previous : undefined });
  }
  return (
    <>
      <div ref={screen} className="live-screen" inert={!!editor} aria-hidden={notice ? true : undefined}
        onPasteCapture={e => {
          // xterm consumes the data itself. WebKit can otherwise perform a
          // second, native paste in the AI field focused by term.onData.
          if (e.clipboardData?.types.includes("text/plain")) e.preventDefault();
        }}
        onMouseDownCapture={e=>{
          pressed.current = null;
          if (e.button !== 0 || e.detail > 1 || e.shiftKey || (macShortcuts() && e.ctrlKey)) return;
          const file = pathAt(e);
          if (!file) return;
          pressed.current = { x: e.clientX, y: e.clientY, file };
          // Do not let xterm's Alt-click cursor movement write into the PTY.
          if (e.altKey) e.stopPropagation();
        }}
        onMouseMoveCapture={e=>{
          const down = pressed.current;
          if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) pressed.current = null;
        }}
        onClick={e=>{
          if (note) ask(undefined);
          const down = pressed.current;
          pressed.current = null;
          if (!down || e.button !== 0 || e.detail > 1 || e.shiftKey || view.current?.term.hasSelection() ||
              Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
          const file = pathAt(e);
          if (file && file.path === down.file.path && file.line === down.file.line &&
              file.base?.directory === down.file.base?.directory && file.base?.session === down.file.base?.session) {
            if (file.choices) setPathMenu({at:{x:e.clientX, y:e.clientY, trigger:view.current?.term.textarea ?? e.currentTarget},address:file,beside:e.altKey});
            else if (!down.file.choices) openPath(openFile, target, file, e.altKey);
          }
        }}
        onContextMenuCapture={e=>{
          const term=view.current?.term;
          const address=pathAt(e);
          if(!term||!address)return;
          e.preventDefault();
          e.stopPropagation();
          setPathMenu({at:{x:e.clientX,y:e.clientY,trigger:term.textarea ?? e.currentTarget},address});
        }} />
      {pathMenu?.address.choices ? <ActionMenu at={pathMenu.at} title="请选择完整文件名"
        close={()=>setPathMenu(undefined)} actions={pathMenu.address.choices.map(address => ({
          label: address.path, icon: FileCode2, run: () => openPath(openFile, target, address, pathMenu.beside),
        }))}/> : pathMenu && <ActionMenu at={pathMenu.at} title={pathMenu.address.path.split("/").at(-1)!}
        close={()=>setPathMenu(undefined)} actions={pathMenu.address.base || pathMenu.address.path.startsWith("/") || pathMenu.address.path.startsWith("~/") ? [
          {label:"打开文件",icon:FileCode2,run:()=>openPath(openFile,target,pathMenu.address)},
          {label:"在右侧打开",icon:Columns2,run:()=>openPath(openFile,target,pathMenu.address,true)},
          {label:pathMenu.address.base?"复制相对路径":"复制路径",icon:Copy,separate:true,run:()=>void copyPath(pathMenu.address.path)}
        ] : [
          {label:"补全路径并打开",icon:FileCode2,run:()=>openPath(openFile,target,pathMenu.address)},
          {label:"复制名称",icon:Copy,run:()=>void copyPath(pathMenu.address.path)},
        ]}/>}

      {notice && <ConnectionStatus key={notice.phase} notice={notice} name={name}
        attempt={attempt} personal={personal} cancel={() => view.current?.stop()} retry={reconnect} />}
      {search && view.current && <TerminalFind key={tabId + attempt.compatible} term={view.current.term} close={closeSearch} />}
      {!search && !editor && (terminalSupported() || assistant) && history.button(name, (text) => view.current?.fill(text) ?? false,
        () => view.current?.term.focus(), connected && integrated, ()=>books({draft:true}),
        personal && connected && target && !integrated && !historyShell ? newBash : undefined)}
      {connected && !editor && !search && (note || focus >= 0) && view.current?.output &&
        <OutputNote remember={remember} quote={note ? conclusion : undefined} resume={resume}
          capture={asking?.accepted ? results.capture : undefined}
          locateFiles={canOpen && note && serviceGoal((note.origin?.question ?? "")+" "+(conclusion?.text ?? "")) ?
            ()=>locateFiles(note.origin?.question) : undefined} term={view.current.term} output={note} settings={settings}
          locate={note ? view.current.output.actionPosition : view.current.output.hintPosition}
          scope={view.current.output.scope}
          explain={view.current.explainOutput} close={() => ask(undefined)} />}
      {connected && !asking && guide && !history.visible && !search && <ManualGuide session={guide} top={nearTop}/>}
      {assistant && connected && <LiveAssistant results={results} manuals={books} locateFiles={canOpen ? locateFiles : undefined}
        openFile={canOpen ? ({path,line,question})=>openFile(target ? {op:"remote",host:target,path} : {op:"path",path}, {line,question}) : undefined} key={modelGeneration} conclusion={conclusion} open={editor} term={view.current?.term} canSuggest={view.current?.canSuggest} focused={focus >= 0}
        close={() => ask(undefined)} settings={settings}
        context={view.current?.context} scriptBusy={scriptBusy} activity={scriptActivity}
        session={view.current && {current:view.current.scriptSession, remote:!!target, label:target ? "SSH · " + name : "本机", engine:powershell ? "powershell" : "bash"}}
        forgetOrigin={() => {remember(undefined); view.current?.output?.forget();}}
        insert={(command, run, followUp, origin) => view.current?.suggest(command, run, followUp, origin) ?? false} />}
      {disconnecting && <div className="live-disconnect" role="dialog" aria-label="确认断开">
        <span>断开与 {name} 的连接？{target ? "远端作业可能继续运行，结果需要核对。" : "前台程序可能被中断。"}重连会新建会话。</span>
        <button onClick={() => confirm(false)}>取消</button>
        <button onClick={() => view.current?.stop()}>确认断开</button>
      </div>}
      <footer className="live-footer" onPointerDown={(event) => {
        if (!(event.target as Element).closest("button")) begin(event, tabId);
      }}>
        <GripVertical />
        <strong>{attempt.compatible ? "SSH · 兼容" : p ? "SSH" : "PTY"}</strong>
        <span title={terminalName}>{terminalName}</span>
        {connected && integrated && <small>{(target ? "Bash" : localShell()) + (history.enabled ? " · 历史" : " · 高亮")}</small>}
        <small>{dimensions}</small>
        <span role="status" data-ended={done} data-pending={!!notice && !notice.code} title={label}>{label}</span>
        {connected && !asking && canPick && <button className="live-explain" aria-label="打开文件"
          title={!canOpen ? "选择本机脚本或文档 · Ctrl Shift O" :
            target ? "打开远程文件 · " + shortcut + " · 也可单击文件名" : "输入路径或选择本机文件 · 也可单击文件名"}
          onMouseDown={e=>e.preventDefault()} onClick={enterPath}><FolderOpen/><small>打开文件</small></button>}
        {connected && !asking && canOpen &&
          <button className="live-explain" aria-label="定位服务配置" title="定位服务配置 · Nginx / PHP-FPM"
            onClick={()=>locateFiles()}><FileSearch/><small>配置</small></button>}
        {assistant && connected && !asking && <button className="live-explain" aria-label="解读输出"
          onMouseEnter={e => { e.currentTarget.title = view.current?.output?.scope() || "选择需要解读的文字"; }}
          title="结合对应命令解读选区或最近一次可见输出，空提示符下可按 Tab"
          onMouseDown={e => e.preventDefault()} onClick={() => view.current?.explainOutput()}>
          <BookOpenText /><small>解读</small>
        </button>}
        {assistant && connected && <button className="live-ai-toggle" disabled={scriptBusy} aria-pressed={!!asking}
          title={(diagnosing ? "自动诊断已开启 · " : "") + "在空提示符直接输入中文或 ? 提问 (" + assistantModifier + " I)"} onClick={() => ask(asking ? undefined : {})}>
          <Sparkles />AI <small>{scriptBusy ? "执行中" : asking ? "Esc 返回" : diagnosing ? "自动诊断" : "? 提问"}</small>
        </button>}
        {connected && <button title="断开当前会话" aria-label="断开当前会话" onClick={() => confirm(true)}><Unplug /></button>}
        {done && !notice && <button title="新建会话，不重放命令" onClick={() => reconnect()}>
          <RefreshCw />{p ? "重新连接" : "重新打开"}
        </button>}
      </footer>
    </>
  );
}
