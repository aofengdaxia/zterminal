import type { IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { decorateLine } from "./bashPrompt.ts";

// Read only the current visible row. Never inject a bootstrap script, assume
// Bash, retain keystrokes, or treat screen contents as an authorization signal.
export function echoPrompt(term: Terminal, offset = 0) {
  const buffer = term.buffer.active;
  if (buffer.type !== "normal" || (!offset && !buffer.cursorX)) return;
  const row = buffer.baseY + buffer.cursorY + offset;
  const line = buffer.getLine(row);
  if (!line || line.isWrapped) return;
  const columns = [0];
  let text = "";
  for (let x = 0; x < term.cols; x++) {
    const cell = line.getCell(x);
    if (!cell || !cell.getWidth()) continue;
    if (cell.isInvisible()) return;
    const chars = cell.getChars() || " ";
    text += chars;
    for (let i = 0; i < chars.length; i++) columns.push(x + cell.getWidth());
  }
  // root@vm:~# , [user@vm ~]$ , macOS zsh, PowerShell and simple one-glyph prompts.
  const prompt = /^(?:PS (?:[A-Za-z]:[\\/]|\/)[^>\r\n]{0,215}> |[^#$%❯➜\r\n]{0,220}[#$%❯] |➜ +\S+ )/u.exec(text)?.[0];
  if (!prompt || /password|passphrase|verification code|密码|口令|验证码/i.test(prompt)) return;
  const positions = columns.slice(prompt.length);
  if (!offset && positions[0] > buffer.cursorX) return;
  return { row, prompt, columns, positions, text: text.slice(prompt.length).trimEnd() };
}

export function emptyPrompt(term: Terminal) {
  const line = echoPrompt(term);
  if (!line || line.text) return false;
  // Only literal, echoed ASCII spaces may precede an inserted command.
  // Reject cursor jumps over unused cells and other Unicode whitespace.
  const buffer = term.buffer.active;
  const row = buffer.getLine(line.row);
  for (let x = line.positions[0]; x < buffer.cursorX; x++) {
    if (row?.getCell(x)?.getChars() !== " ") return false;
  }
  return true;
}

export function attachEchoColors(term: Terminal) {
  let current: { marker: IMarker; decorations: IDisposable[] } | undefined;
  const previous: IMarker[] = [];
  function reset() {
    current?.marker.dispose();
    current = undefined;
    previous.splice(0).forEach(marker => marker.dispose());
  }
  function paint() {
    const line = echoPrompt(term);
    if (current && (current.marker.isDisposed || current.marker.line !== line?.row)) {
      if (!current.marker.isDisposed && current.marker.line < term.buffer.active.baseY + term.buffer.active.cursorY) {
        previous.push(current.marker);
        if (previous.length > 48) previous.shift()?.dispose();
      } else current.marker.dispose();
      current = undefined;
    }
    if (!line) return;
    if (current) current.decorations.splice(0).forEach(item => item.dispose());
    if (!line.text) return;
    if (!current) {
      const marker = term.registerMarker(0);
      if (!marker) return;
      current = { marker, decorations: [] };
    }
    decorateLine(term, current, line);
  }
  const handlers = [term.onWriteParsed(paint), term.onResize(reset), term.buffer.onBufferChange(reset)];
  return () => { handlers.forEach(h => h.dispose()); reset(); };
}

// A question starts in the editor. Even a pasted question needs an explicit
// submit. Shell arguments, hidden input and full-screen applications pass through.
export function questionDraft(term: Terminal, input: string) {
  // Normalize only the candidate. Ordinary commands retain their exact
  // leading whitespace, including the history suppression prefix.
  const text = input.replace(/^\x1b\[200~([\s\S]*)\x1b\[201~$/, "$1").trimStart();
  const explicit = /^[?？]/.test(text);
  // IMEs can commit the first Han character separately. Starting a local
  // draft is reversible, forwarding that character to a remote shell isn't.
  if (term.buffer.active.baseY !== term.buffer.active.viewportY) return;
  // Understand pasted questions too. Never divert Chinese shell arguments
  // based on a lone character after the user has started a command.
  const explain = /(?:是什么意思|什么意思|是做什么的|怎么用|有什么用|为什么报错)[?？。]?$/u.test(text);
  const english = /^(?:how (?:do|can|to)|what (?:is|does)|show me|please explain) /i.test(text);
  if (!explicit && !explain && !english && !/^\p{Script=Han}/u.test(text)) return;
  const line = echoPrompt(term);
  if (!line) return;
  if (line.text) {
    if (explain && line.positions[line.text.length] <= term.buffer.active.cursorX &&
        /^[a-z][a-z0-9.-]*(?: +[a-z-]+){0,4}$/i.test(line.text) && !/token|secret|password|key/i.test(line.text))
      return line.text + " " + text;
    return;
  }
  return (explicit ? text.slice(1) : text).replace(/[\x00-\x1f\x7f]+/g, " ").trimStart();
}
