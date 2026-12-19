import { echoPrompt } from "./echoPrompt.ts";
import type { IMarker, Terminal } from "@xterm/xterm";

const highlights: [RegExp, string][] = [
  [/\b(?:FATAL|CRITICAL|ERROR|FAIL(?:ED|URE)?|PANIC|DENIED|UNHEALTHY|EXITED|INACTIVE|COMMAND NOT FOUND|NOT FOUND|NO SUCH FILE OR DIRECTORY|PERMISSION DENIED|TIMED OUT|REFUSED)\b|失败|错误|权限不足|拒绝连接/gi, "#ff828f"],
  [/\b(?:WARN(?:ING)?|PENDING|RESTARTING|DEPRECATED|STOPPED)\b|警告/gi, "#ffcb75"],
  [/\b(?:OK|PASSED|READY|RUNNING|ACTIVE|HEALTHY|SUCCESS(?:FUL)?|UP(?= \d))\b|成功/gi, "#62dbad"],
  [/\b(?:INFO|NOTICE|LISTEN|ESTABLISHED|CONNECTED)\b/gi, "#67c7ff"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, "#80d5ea"],
  [/\b\d+(?:\.\d+)?(?:%|[KMGT]i?B?\b|ms\b)/g, "#f2b28c"],
  [/\b(?:\d{4}-\d\d-\d\d[ T])?\d\d:\d\d:\d\d\b/g, "#a5a7c8"],
];

export function statusSpans(line: string) {
  const spans: { index: number; length: number; color: string }[] = [];
  if (!line || line.length > 1024 || /^(?:[^#$%❯\r\n]{0,220}[#$%❯] |➜ )|password|passphrase|密码|验证码/i.test(line)) return spans;
  for (const [pattern, color] of highlights) {
    for (const match of line.matchAll(pattern)) {
      spans.push({ index: match.index, length: match[0].length, color });
      if (spans.length === 12) return spans;
    }
  }
  return spans;
}

// Finish only recently printed rows. Preserve application colors, TUI screens,
// wide glyphs and the original terminal buffer, including copied text.
export function attachOutputColors(term: Terminal) {
  const painted: IMarker[] = [];
  let current: IMarker | undefined;
  function paintPrompt() {
    const b = term.buffer.active;
    if (current?.line === b.baseY + b.cursorY && !current.isDisposed) return;
    const prompt = echoPrompt(term);
    if (!prompt) return;
    const parts = /^(\[?)([\w.-]+)(@)([\w.-]+)([: ])?([^\]\r\n]*)(\]?)([#$%❯]) $/.exec(prompt.prompt);
    if (!parts) return;
    const line = b.getLine(prompt.row);
    if (!line) return;
    for (let x = 0; x < prompt.positions[0]; x++) {
      const cell = line.getCell(x);
      if (!cell?.isFgDefault() || !cell.isBgDefault() || cell.isInverse()) return;
    }
    current = term.registerMarker(0);
    if (!current) return;
    const root = parts[8] === "#" || parts[2] === "root";
    const muted = "#8692ae", accent = root ? "#ffab84" : "#6fdcb1";
    const colors = [muted, accent, muted, "#83c7ff", muted, "#bbb1fa", muted, accent];
    let at = 0;
    for (const [i, text] of parts.slice(1).entries()) {
      if (!text) continue;
      const x = prompt.columns[at];
      at += text.length;
      const width = prompt.columns[at] - x;
      if (width) term.registerDecoration({ marker: current, x, width, foregroundColor: colors[i] });
    }
    painted.push(current);
    if (painted.length > 96) painted.shift()?.dispose();
  }
  let count = 0;
  const feed = term.onLineFeed(() => { count = Math.min(16, count + 1); });
  function reset() {
    count = 0;
    current = undefined;
    painted.splice(0).forEach(marker => marker.dispose());
  }
  const paint = term.onWriteParsed(() => {
    const b = term.buffer.active;
    const recent = count;
    count = 0;
    if (b.type !== "normal" || term.cols > 1024) return;
    paintPrompt();
    for (let n = recent; n > 0; n--) {
      const line = b.getLine(b.baseY + b.cursorY - n);
      if (!line || line.isWrapped) continue;
      const spans = statusSpans(line.translateToString(true));
      if (!spans.length) continue;
      const columns: number[] = [0];
      let hidden = false;
      for (let col = 0; col < term.cols; col++) {
        const cell = line.getCell(col);
        if (!cell || !cell.getWidth()) continue;
        if (cell.isInvisible()) { hidden = true; break; }
        for (let i = 0; i < (cell.getChars().length || 1); i++) columns.push(col + cell.getWidth());
      }
      if (hidden) continue;
      const marker = term.registerMarker(-n);
      if (!marker) continue;
      for (const span of spans) {
        const x = columns[span.index], end = columns[span.index + span.length];
        if (!(end > x)) continue;
        let plain = true;
        for (let col = x; col < end; col++) {
          const cell = line.getCell(col);
          if (!cell?.isFgDefault() || !cell.isBgDefault() || cell.isInverse()) { plain = false; break; }
        }
        if (plain) term.registerDecoration({ marker, x, width: end - x, foregroundColor: span.color });
      }
      painted.push(marker);
      if (painted.length > 96) painted.shift()?.dispose();
    }
  });
  const change = term.buffer.onBufferChange(reset);
  const resize = term.onResize(reset);
  return () => { feed.dispose(); paint.dispose(); change.dispose(); resize.dispose(); reset(); };
}
