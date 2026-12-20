import { attachPrompt, type Completed } from "../src/bashPrompt";
import { ManualSession, type Run } from "../src/manualRuntime";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./terminal.css";

type Frame =
  { op: "input"; data: number[] } | { op: "resize"; cols: number; rows: number } | { op: "close" };

// Only the developer launcher holds the returned object. No service URL or
// global API accepting keystrokes is installed by the application.
export function openTerminal(integration = false) {
  const viewport = document.querySelector<HTMLElement>("main")!;
  const dimensions = document.querySelector<HTMLElement>("output")!;
  const close = document.querySelector("button")!;
  const term = new Terminal({
    fontFamily: '"JetBrains Mono", "DejaVu Sans Mono", monospace',
    fontSize: 15,
    lineHeight: 1.18,
    cursorBlink: true,
    allowProposedApi: true,
    theme: {
      background: "#11131a",
      foreground: "#e2e6f0",
      cursor: "#aa94ff",
      selectionBackground: "#473c79",
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(viewport);
  const entries: Completed[] = [];
  let recording = integration;
  let guide: ManualSession | undefined;
  let staging=false;
  const prompt = integration ? attachPrompt(term, "01".repeat(16), (entry) => {
    guide?.completed(entry);
    entries.push(entry);
  }, () => {}, () => recording, running=>{if(!running)guide?.ended();}) : undefined;
  const pending: Frame[] = [];
  let receiver: ((frame: Frame) => void) | undefined;
  let active = true;
  function send(frame: Frame) {
    if (!active) return;
    if (receiver) {
      const resolve = receiver;
      receiver = undefined;
      resolve(frame);
    } else {
      pending.push(frame);
    }
  }
  function input(bytes: Uint8Array) {
    for (let i = 0; i < bytes.length; i += 4096)
      send({ op: "input", data: Array.from(bytes.subarray(i, i + 4096)) });
  }
  const encoder = new TextEncoder();
  term.onData((data) => {
    if(!staging)guide?.input(data);
    input(encoder.encode(data));
  });
  term.onBinary((data) => input(Uint8Array.from(data, (c) => c.charCodeAt(0))));
  term.onResize(({ cols, rows }) => {
    dimensions.textContent = `${cols} × ${rows}`;
    send({ op: "resize", cols, rows });
  });
  const observer = new ResizeObserver(() => fit.fit());
  observer.observe(viewport);
  fit.fit();
  term.focus();
  close.onclick = () => send({ op: "close" });

  return {
    terminal: term,
    entries,
    setRecording(enabled: boolean) { recording = enabled; },
    fill: (text: string) => prompt?.fill(text),
    // The test supplies a fixed review result. Input, echo, exit markers and
    // terminal editing go through the same xterm.js and Bash as normal use.
    startGuide(run:Run) {
      if(!prompt||!recording)return;
      guide=new ManualSession("lab",1,null,text=>{
        staging=true;
        try {return prompt.fill(text);} finally {staging=false;}
      },()=>active);
      guide.preview=async()=>run.plan;
      return guide.start(run);
    },
    apply:()=>guide?.apply(),
    confirm:()=>guide?.confirm(),
    progress:()=>guide?.read(),
    next() {
      return (
        pending.shift() ??
        new Promise<Frame>((resolve) => {
          receiver = resolve;
        })
      );
    },
    write(bytes: number[]) {
      return new Promise<void>((resolve) => term.write(new Uint8Array(bytes), ()=>{guide?.flushed();resolve();}));
    },
    finish(code: number | null) {
      send({ op: "close" });
      guide?.dispose();
      active = false;
      pending.length = 0;
      observer.disconnect();
      term.options.disableStdin = true;
      close.disabled = true;
      dimensions.textContent = code === null ? "会话异常结束" : `会话结束 · 退出码 ${code}`;
    },
  };
}
