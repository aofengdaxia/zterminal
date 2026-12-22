import type { IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { shellTokens, type ShellToken } from "./preview/shellSyntax.ts";

const colors: Partial<Record<ShellToken["kind"], string>> = {
  command: "#70caff", subcommand: "#75ded4", keyword: "#f0a1db", option: "#ffd080",
  variable: "#c3adff", operator: "#ff90ae", string: "#a4df94", number: "#ffab86",
  path: "#a8b7ff", comment: "#949eb6", address: "#66ddff", port: "#ffad6b",
  pattern: "#ef96e0", value: "#b8e5ef", unit: "#ffb28a",
};

type Prompt = { marker: IMarker; col: number; index: number; decorations: IDisposable[] };
export function decorateLine(term: Terminal, p: Pick<Prompt, "marker" | "decorations">,
  line: { text: string; positions: number[]; prompt?: string }) {
  let at = 0;
  for (const { kind, text } of shellTokens(line.text, line.prompt?.startsWith("PS "))) {
    const x = line.positions[at];
    at += text.length;
    const width = line.positions[at] - x;
    if (!colors[kind] || !width || p.decorations.length >= 64) continue;
    const elevated = kind === "command" && /^(?:sudo|doas|su)$/.test(text);
    const decoration = term.registerDecoration({ marker: p.marker, x, width, foregroundColor: elevated ? "#ff987e" : colors[kind] });
    if (decoration) p.decorations.push(decoration);
  }
}

type Submitted = { command: string; cwd: string; index: number; source?: "manual" | "assistant" | "book" };
export type Completed = Submitted & { code: number };

function decodePath(hex: string) {
  if (!/^(?:[a-f0-9]{2}){1,512}$/.test(hex)) return "";
  const bytes = Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
  return new TextDecoder().decode(bytes);
}

// Discard private-looking arguments before queuing anything for the native
// history command. Its own, stricter allowlist decides which lines can be saved.
export function candidate(text: string) {
  if (!text || /^\s|[\p{C}]/u.test(text)) return;
  const program = /^[a-z]+(?= |$)/.exec(text)?.[0];
  if (!program) return "…";
  if (text.length > 512 || /[^ \p{L}\p{N}._~/\-]|token|password|secret|auth|key|\.env|\.ssh|cookie|credential|bearer/iu.test(text)
    || /^(echo|printf|export|read|sudo|ssh|scp|mysql|psql|curl|env|bash|vim|vi|tmux|grep|python|java)$/.test(program))
    return program + " …";
  return text;
}

// Only look at a single, echoed Readline line between Bash's A and C markers.
// No onData listener, input shadow buffer, output transcript or screen scraping
// outside this prompt. An SSH peer controls its own display, including markers.
// These events must never cause execution, authorization or automatic replay.
export function attachPrompt(term: Terminal, tag: string, complete: (entry: Completed) => void,
  detected: () => void, recording: () => boolean, activity?: (running: boolean) => void, directory?: (path: string) => void) {
  let prompt: Prompt | undefined;
  let expected: string | undefined;
  let submitted: Submitted | undefined;
  let cwd = "";
  let initialized = false;
  const retained: IMarker[] = [];
  const buffer = () => term.buffer.active;
  const row = () => buffer().baseY + buffer().cursorY;
  const regular = () => buffer().type === "normal";
  function reset() {
    expected = undefined;
    prompt?.marker.dispose();
    prompt = undefined;
  }
  function cancel() {
    reset();
    submitted = undefined;
  }
  function read(p: Prompt, accepted: boolean) {
    if (!regular() || p.marker.isDisposed || p.marker.line + Number(accepted) !== row()) return;
    const line = buffer().getLine(p.marker.line);
    if (!line || p.col >= term.cols) return;
    const positions = [p.col];
    let text = "";
    for (let x = p.col; x < term.cols; x++) {
      const cell = line.getCell(x);
      if (cell?.isInvisible()) return;
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || " ";
      text += chars;
      for (let i = 0; i < chars.length; i++) positions.push(x + cell.getWidth());
    }
    return { text: text.trimEnd(), positions };
  }
  function paint(p: Prompt, accepted: boolean) {
    for (const decoration of p.decorations.splice(0)) decoration.dispose();
    const line = read(p, accepted);
    if (!line?.text) return;
    decorateLine(term, p, line);
    return line.text;
  }

  const handler = term.parser.registerOscHandler(633, (data) => {
    if (data.length > 1100 || !data.startsWith(tag + ";")) return true;
    const [, type, value, path, extra] = data.split(";");
    if (!regular() || extra !== undefined || !/^\d{1,10}$/.test(value)) {
      cancel();
      return true;
    }
    const n = Number(value);
    if (type === "D" && path !== undefined && n <= 255) {
      activity?.(false);
      if (submitted) complete({ ...submitted, code: n });
      cancel();
      cwd = decodePath(path);
      directory?.(cwd);
      initialized = true;
    } else if (type === "A" && initialized && path === undefined) {
      cancel();
      const marker = term.registerMarker(0);
      if (marker) {
        prompt = { marker, index: n, col: buffer().cursorX, decorations: [] };
        detected();
      }
    } else if (type === "C" && path === undefined) {
      // A resize can invalidate highlighting coordinates, not the command.
      activity?.(true);
      if (!prompt || prompt.index !== n) {
        cancel();
        return true;
      }
      const line = paint(prompt, true);
      const command = recording() && line && candidate(line);
      if (command && cwd.startsWith("/")) submitted = { command, cwd, index: n,
        ...(command === expected && command === line ? { source: "assistant" as const } : {}) };
      expected = undefined;
      retained.push(prompt.marker);
      if (retained.length > 60) retained.shift()?.dispose();
      prompt = undefined;
    } else cancel();
    return true;
  });
  const parsed = term.onWriteParsed(() => { if (prompt) paint(prompt, false); });
  const switched = term.buffer.onBufferChange(reset);
  const resized = term.onResize(() => {
    // Resizing may reflow the prompt. Only accept coordinates from a fresh marker.
    reset();
    retained.splice(0).forEach((marker) => marker.dispose());
  });
  return {
    // Only an unchanged, visible echo in this very prompt can be classified
    // as an accepted assistant suggestion. Never record the suggestion itself.
    submitted(suggestion?: string) {
      expected = prompt && recording() ? suggestion : undefined;
    },
    fill(text: string) {
      if (!prompt || !term.modes.bracketedPasteMode || term.options.disableStdin
        || buffer().cursorX !== prompt.col || read(prompt, false)?.text !== ""
        || !/^[\p{L}\p{N}./_~ \-]{1,512}$/u.test(text)) return false;
      term.paste(text);
      return true;
    },
    dispose() {
      handler.dispose();
      parsed.dispose();
      switched.dispose();
      resized.dispose();
      cancel();
      retained.forEach((marker) => marker.dispose());
    },
  };
}
