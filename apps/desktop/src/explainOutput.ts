import type { IMarker, Terminal } from "@xterm/xterm";
import { echoPrompt, emptyPrompt } from "./echoPrompt.ts";
import { maskAddresses, protectOutputAddresses } from "./outputAddresses.ts";

// Only AI suggestions can carry this link. Never recover an intent from
// arbitrary shell text or from the last conversation in the tab.
export type Origin = { revision: string; question: string; command: string; step?: number; diagnostic?: boolean };
export type Sample = "selection" | "tail" | "visible" | "silent";
export type OutputExcerpt = {
  sample?: Sample;
  title: string; text?: string; note: string; origin?: Origin; command?: string;
  exitCode?: number; localAnswer?: string; restore?: (answer: string) => string;
};
const select = "请选中要解读的内容，再按 Tab。";
const blocked = "包含可能的凭据或隐藏内容，未发送。请仅选中非敏感行。";
const tooLarge = "内容超过 80 行或 6 KiB，未发送。" + select;
const maxBytes = 6144;
const sensitive = [
  /-----\s*(?:BEGIN|END)\b|\.ssh\/|\/etc\/shadow\b/i,
  /(?:password|passwd|passphrase|db_pass|mysql_pwd|secret|token|api[ _-]?key|private[ _-]?key|access[ _-]?key|authorization|cookie|credential|密码|口令|密钥|验证码)\s*['"]?\s*[:：=]/i,
  /--(?:password|passwd|token|secret|api-key)\s+\S|(?:bearer|basic|ssh-rsa|ssh-ed25519)\s+\S+|:\/\/[^/\s]+:[^/\s]+@/i,
  /\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA)[\w-]{8,}|[A-Za-z0-9+/=_-]{48,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i,
  /[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u,
];

export function privateText(text: string) {
  // Long horizontal rules in tables and logs are not encoded secrets.
  const content = text.replace(/^[ \t]*[-=_+]{48,}[ \t]*$/gm, "");
  return sensitive.some(pattern => pattern.test(content));
}

function redactAccounts(text: string) {
  return text
    .replace(/([A-Za-z]:\\Users\\)[^\\\s]+/gi, "$1<用户>")
    .replace(/\/(Users|home)\/[^/\s]+/g, "/$1/<用户>")
    .replace(/\b[\w.+-]+@[\w.-]+\b/g, "<账号>");
}

// A command may print a bare secret even if the output itself looks harmless.
// Also check short credential flags which do not contain the word "password".
function unsafeSource(command: string) {
  // Only metadata queries with plain operands can safely name folders
  // such as ./history or ./set. Keep shell syntax and content readers strict.
  const listing = /^(?:ls|du|stat|Get-ChildItem|Get-Item)(?: +[-./\w\\\u3400-\u9fff]+)+$/i.test(command);
  const words = listing ? command.replace(/(?:^| )((?:[\w.-]+\/|\/)+)(?:history|set|token-count\.txt)(?=$| )/gi, " $1item") : command;
  if (privateText(command) ||
    /\b(?:env|cert|variable):|\b(?:get-credential|get-secret|convertfrom-securestring|read-host|cmdkey|doskey|vaultcmd|Get-History|Get-Variable)\b|\\(?:\.ssh|\.aws|\.env)\b/i.test(words) ||
    /(?:^|[\s/|;&(])(?:env|printenv|set|export|history|security|keychain|pass|op|gpg|sshpass)(?=$|[\s|;&)])/i.test(words) ||
    /\$\{?\w*(?:pass|secret|token|key)|(?:^|[\/\s])\.(?:env|ssh|aws|gnupg|kube)\b|\b(?:secrets?|id_rsa|id_ed25519)\b|\.pem\b/i.test(words) ||
    /(?:password|passwd|token|api.?key|credential|passphrase|cookie|authorization|private.?key|密钥|密码|口令|令牌|验证码)/i.test(words) ||
    /(?:^|\s)(?:--(?:user|proxy-user|pass|key|cert|identity-file)[ =]|-u\s*\S+:)/.test(words)) return true;
  // Short options are tool-specific and case-sensitive, e.g. MySQL -P is a port.
  return /\b(?:mysql\w*|mariadb\w*)\b.*\s-p\S/.test(command)
    || /\bredis-cli\b.*\s-a/.test(command)
    || /\b(?:ssh|scp|sftp)\b.*\s-i/.test(command)
    || /\bcurl\b.*\s-[bHuU]/.test(command);
}

// Keep only the user’s wording in the current open exchange. Later turns
// can narrow a question ("how much space?" → "root only").
export function questionForExplanation(previous: string, current: string) {
  const text = current.trim();
  if (!text || privateText(text)) return "";
  const next = maskAddresses(redactAccounts(text));
  if (previous.split("\n").at(-1) === next) return previous;
  const combined = previous ? previous + "\n" + next : next;
  const bytes = new TextEncoder();
  if (bytes.encode(combined).length <= 1024) return combined;
  return bytes.encode(next).length <= 1024 ? next : "";
}

export function suggestionOrigin(revision?: string, question?: string, command?: string): Origin | undefined {
  if (!revision || !question || !command || privateText(command) || new TextEncoder().encode(command).length > 1024) return;
  return { revision, question, command };
}

// Both manual and question-linked explanations use the same bounded filter.
// Do not silently truncate selections or send an arbitrary screenful.
export function excerpt(raw: string, selected: boolean, clipped = false): OutputExcerpt {
  const title = selected ? "选区解读" : "输出解读";
  const text = raw.replace(/\r\n/g, "\n").trim();
  if (!text) return { title, note: "没有可解读的文字。" + select };
  if (privateText(text)) return { title, note: blocked };
  const lines = text.split("\n").length;
  const encoder = new TextEncoder();
  if (lines > 80 || encoder.encode(text).length > maxBytes) return { title, note: tooLarge };
  const safe = protectOutputAddresses(redactAccounts(text));
  if (encoder.encode(safe.text).length > maxBytes) return { title, note: tooLarge };
  const sample: Sample = selected ? "selection" : clipped ? "tail" : "visible";
  const scope = selected ? "所选 " : clipped ? "仅可见的末尾 " : "最近一次输出 · ";
  const note = scope + lines + " 行";
  if (safe.localAnswer) return { title, sample, ...safe, note: note + " · 本地解读" };
  return { title, sample, ...safe, note: note + (safe.text === text ? "" : " · 已隐去部分标识") };
}

// Scripts have their own output stream, never the PTY transcript. Check
// the full capture before clipping. Do not reflect the script, user edits,
// or untrusted control sequences into an automatic model request.
export function scriptExcerpt(source: string, output: string, truncated: boolean): OutputExcerpt {
  const title = "脚本结果";
  const text = output.replace(/\r\n/g, "\n");
  // A strict-mode directive doesn't enumerate environment variables like bare "set".
  const body = source.replace(/^[ \t]*set[ \t]+-[eEu]+(?:o[ \t]+pipefail)?[ \t]*$/gm, "");
  if (unsafeSource(body) || privateText(text))
    return { title, note: "脚本或结果可能包含敏感内容，未发送。" };
  if (truncated) return { title, note: "本地输出已截断，未自动发送。" };
  if (!text.trim()) return { title, text: "没有可见的文本输出。", note: "没有文本输出", sample: "silent" };
  const lines = text.trim().split("\n");
  const tail = lines.slice(-80);
  const bytes = new TextEncoder();
  while (tail.length && bytes.encode(tail.join("\n")).length > maxBytes) tail.shift();
  if (!tail.length) return { title, note: "单行输出超过 6 KiB，未发送。" };
  const part = excerpt(tail.join("\n"), false, lines.length > tail.length);
  if (!part.text && !part.localAnswer) return { title, note: "没有合适的输出片段，未自动发送。" };
  return part;
}

function visibleRow(term: Terminal, row: number, trim = true) {
  const line = term.buffer.active.getLine(row);
  if (!line) return;
  for (let x = 0; x < term.cols; x++) if (line.getCell(x)?.isInvisible()) return;
  return line.translateToString(trim);
}

// Track positions, not a second PTY transcript. For a standard SSH shell
// without C/D markers, use a user-submitted prompt and its next empty prompt.
export function trackOutput(term: Terminal, expectsMarkers: () => boolean = () => false) {
  let submitted: IMarker | undefined;
  let prefix = "";
  let manual = false;
  let promptSign: string | undefined;
  const sign = (prompt: string) => prompt.startsWith("PS ") ? "PS>" : prompt.match(/[#$%❯➜]/u)?.[0];
  let start: IMarker | undefined;
  let end: IMarker | undefined;
  let origin: Origin | undefined;
  let exitCode: number | undefined;
  let automatic = false;
  let staged: { origin: Origin; expected: string } | undefined;
  function cancelSummary() { automatic = false; }
  function forget() { cancelSummary(); origin = undefined; staged = undefined; manual = false; }
  function reset() {
    forget();
    submitted?.dispose();
    start?.dispose();
    end?.dispose();
    submitted = start = end = undefined;
    exitCode = undefined;
  }
  function stage(value?: Origin) {
    reset();
    // Preserve only the count of leading spaces already on the prompt
    // when Tab was pressed. A later edit must still break the association.
    const line = echoPrompt(term);
    if (value && line && !line.text) {
      const prefix = " ".repeat(term.buffer.active.cursorX - line.positions[0]);
      staged = { origin: value, expected: prefix + value.command };
    }
  }
  function begin(direct?: Origin) {
    const b = term.buffer.active;
    let offset = 0;
    while (offset > -64 && b.getLine(b.baseY + b.cursorY + offset)?.isWrapped) offset--;
    const line = echoPrompt(term, offset);
    // Tab is editable. Link it only if the unmodified command actually
    // echoed at this prompt before the user pressed Return.
    const linked = direct ?? (offset === 0 && staged && line?.text === staged.expected ? staged.origin : undefined);
    reset();
    if (line) {
      submitted = term.registerMarker(offset);
      prefix = line.prompt;
      promptSign = sign(line.prompt);
      if (submitted) origin = linked;
      manual = !!submitted && !linked;
      automatic = !!origin;
    }
    return automatic;
  }
  function event(type: "C" | "D", code?: number) {
    if (!submitted || term.buffer.active.type !== "normal") return;
    if (end) return reset();
    if (type === "C") {
      if (start) return reset();
      start = term.registerMarker(0);
    } else {
      end = term.registerMarker(0);
      if (code !== undefined && Number.isInteger(code) && code >= -2147483648 && code <= 2147483647) exitCode = code;
    }
  }
  function echoedCommand() {
    if (!submitted || submitted.isDisposed) return;
    // Read the final echo, including late SSH packets and soft wraps. Never
    // recover a command from keystrokes, history, the prompt or nearby output.
    const b = term.buffer.active;
    const until = start?.line ?? end?.line ?? b.baseY + b.cursorY;
    let text = "";
    for (let row = submitted.line; row < until && row - submitted.line <= 64; row++) {
      const more = !!b.getLine(row + 1)?.isWrapped;
      const part = visibleRow(term, row, !more);
      if (part === undefined) return;
      text += part;
      if (!more) return text.startsWith(prefix) ? text.slice(prefix.length).trimEnd() : undefined;
      if (text.length > prefix.length + 1024) return;
    }
  }
  const parsed = term.onWriteParsed(() => {
    const b = term.buffer.active;
    // With shell integration wait for D, even if a program prints what
    // looks like a prompt. A regular SSH session has no markers.
    if (!submitted || start || end || expectsMarkers() || b.type !== "normal" ||
        b.baseY + b.cursorY <= submitted.line) return;
    // A progress line like "91% " isn't the return of a "$ " prompt.
    const line = echoPrompt(term);
    if (!line || sign(line.prompt) !== promptSign || !emptyPrompt(term)) return;
    // Only associate an AI question with the matching, visible command echo.
    if (origin && echoedCommand()?.trim() !== origin.command.trim()) forget();
    end = term.registerMarker(0);
  });
  const switchBuffer = term.buffer.onBufferChange(reset);
  // xterm moves markers along with logical lines. Only retain a completed
  // result when the command still ends exactly where the output starts.
  // Do not cache a copy of the PTY or re-arm an automatic explanation.
  const resize = term.onResize(() => {
    const b = term.buffer.active;
    const range = bounds();
    if (b.type !== "normal" || !submitted || submitted.isDisposed || !range ||
        submitted.line >= range.first || range.first > range.last ||
        b.baseY + b.cursorY !== range.last || !emptyPrompt(term) ||
        b.getLine(submitted.line)?.isWrapped || b.getLine(range.first)?.isWrapped) {
      reset();
      return;
    }
    const echo = echoedCommand();
    if (!echo || (origin && echo.trim() !== origin.command.trim())) return reset();
    for (let row = submitted.line + 1; row < range.first; row++) {
      if (!b.getLine(row)?.isWrapped) return reset();
    }
  });

  function bounds() {
    if (!submitted || !end || (start ?? submitted).isDisposed || end.isDisposed) return;
    let first = start ? start.line : submitted.line + 1;
    if (!start) while (first < end.line && term.buffer.active.getLine(first)?.isWrapped) first++;
    return { first, last: end.line };
  }
  function atResult() {
    const b = term.buffer.active;
    const range = bounds();
    if (range && b.type === "normal" && b.viewportY === b.baseY &&
        b.baseY + b.cursorY === range.last && emptyPrompt(term)) return range;
  }

  function firstVisibleRow(range: { first: number; last: number }) {
    const b = term.buffer.active;
    let from = Math.max(range.first, b.viewportY, range.last - 80);
    // Omit the tail of a wrapped command or a clipped logical line.
    while (from < range.last && b.getLine(from)?.isWrapped) from++;
    return from;
  }

  function finishedSilently() {
    // A prompt redraw or an empty Enter is not a completed command.
    return start ? exitCode !== undefined : !!echoedCommand();
  }

  // Keep the action after the last non-blank cell of the result. Inspect
  // cell geometry here, leaving extraction of the text to the user action.
  function actionPosition() {
    const range = atResult();
    if (!range || term.hasSelection()) return;
    const b = term.buffer.active;
    const first = firstVisibleRow(range);
    for (let row = range.last - 1; row >= first; row--) {
      const line = b.getLine(row);
      if (!line) return;
      for (let x = term.cols - 1; x >= 0; x--) {
        const cell = line.getCell(x);
        if (cell && cell.getChars()?.trim()) {
          return {
            result: { row: row - b.viewportY, col: x + cell.getWidth() },
            prompt: { row: b.cursorY, col: b.cursorX },
          };
        }
      }
    }
    if (finishedSilently()) {
      const prompt = { row: b.cursorY, col: b.cursorX };
      return { result: prompt, prompt };
    }
  }

  function withContext(value: OutputExcerpt): OutputExcerpt {
    if (!value.text) return value;
    if (!submitted || submitted.isDisposed) return { title: value.title, note: blocked };
    const echo = echoedCommand();
    if (echo === undefined || (origin && echo.trim() !== origin.command.trim()))
      return { title: value.title, note: "无法核对完整的命令回显，未发送。" + select };
    if (unsafeSource(echo) || (origin && unsafeSource(origin.command)))
      return { title: value.title, note: "命令或参数可能涉及凭据，未发送命令和输出。" };
    const context = exitCode === undefined ? value : { ...value, exitCode };
    if (origin) {
      const command = maskAddresses(redactAccounts(origin.command));
      return { ...context, origin: command === origin.command ? origin : { ...origin, command } };
    }
    if (!manual || !echo || /^\s|[\p{C}\p{Zl}\p{Zp}]/u.test(echo)) return context;
    const command = maskAddresses(redactAccounts(echo));
    if (new TextEncoder().encode(command).length > 1024) return context;
    return { ...context, command };
  }

  function read(): OutputExcerpt {
    const b = term.buffer.active;
    const title = "输出解读";
    if (b.type !== "normal") return { title, note: "请先退出全屏程序，再选择要解读的文字。" };
    const selection = term.getSelectionPosition();
    if (selection) {
      const title = "选区解读";
      const last = selection.end.y - Number(selection.end.x === 0);
      if (last - selection.start.y >= 80) return { title, note: tooLarge };
      // Inspect whole logical lines, including wraps outside the selection.
      // A credential label and its value can be on different screen rows.
      let first = selection.start.y;
      let through = last;
      while (b.getLine(first)?.isWrapped) {
        if (first === 0 || through - first >= 79) return { title, note: blocked };
        first--;
      }
      while (b.getLine(through + 1)?.isWrapped) {
        if (through - first >= 79) return { title, note: blocked };
        through++;
      }
      let line = "";
      for (let y = first; y <= through; y++) {
        const row = visibleRow(term, y);
        if (row === undefined) return { title, note: blocked };
        line += row;
        if (!b.getLine(y + 1)?.isWrapped) {
          if (privateText(line)) return { title, note: blocked };
          line = "";
        }
      }
      // Only xterm's exact selection leaves this check.
      const result = excerpt(term.getSelection(), true);
      const range = bounds();
      return range && first >= range.first && through < range.last ? withContext(result) : result;
    }
    const range = atResult();
    if (!submitted || !range) {
      return { title, note: "无法确定上一次输出的范围。" + select };
    }
    const from = firstVisibleRow(range);
    const clipped = from > range.first && (range.first < b.viewportY || range.first < range.last - 80);
    const rows: string[] = [];
    for (let y = from; y < range.last; y++) {
      const text = visibleRow(term, y);
      if (text === undefined) return { title, note: blocked };
      if (b.getLine(y)?.isWrapped && rows.length) rows[rows.length - 1] += text;
      else rows.push(text);
    }
    const text = rows.join("\n");
    const result = !text.trim() && !clipped && finishedSilently()
      ? { title, sample:"silent" as const, note: "没有文本输出 · " + (exitCode === undefined ? "退出码未知" : "退出码 " + exitCode),
          text: exitCode === undefined ? "没有可见的文本输出，退出码未知。" : "没有可见的文本输出。" }
      : excerpt(text, false, clipped);
    return withContext(result);
  }

  // Only the user's acceptance of this specific suggestion arms a single
  // summary. A selection is always a separate, explicit user action.
  function takeSummary(): OutputExcerpt | undefined {
    if (!automatic || !origin || !atResult()) return;
    cancelSummary();
    if (term.getSelectionPosition() || !submitted || submitted.isDisposed) return;
    const result = read();
    if (!result.text) return result;
    return result.origin ? result : undefined;
  }
  return {
    begin, stage, forget, event, read, reset, actionPosition, takeSummary, cancelSummary,
    scope() {
      const value = read();
      if (!value.text || value.localAnswer) return value.note;
      return value.note + (value.command || value.origin ? " · 包含本次命令" : "") +
        (value.exitCode !== undefined && value.sample !== "silent" ? " · 退出码 " + value.exitCode : "") +
        "。可选中文字后按 Tab，只解读选区。";
    },
    pendingSummary: () => automatic,
    hintPosition: () => automatic ? undefined : actionPosition(),
    dispose() { reset(); parsed.dispose(); switchBuffer.dispose(); resize.dispose(); },
  };
}
