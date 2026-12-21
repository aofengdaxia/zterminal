import type { IMarker, Terminal } from "@xterm/xterm";
import type { DirectoryKey, DocumentAddress, DocumentLink } from "./paths";

type Directory = string | DirectoryKey;
type Context = { marker: IMarker; dir?: Directory };

function usable(dir: string) {
  return dir.length <= 4096 && !/[\p{Cc}\p{Cf}\uFFFD]/u.test(dir) &&
    !dir.split("/").some(part => part === ".." || part === ".") && !dir.includes("//");
}

// Plain SSH uses the user's login shell. Read only a visible path in the
// prompt, never the host name or an abbreviated basename such as [root@db etc].
function prompt(text: string) {
  const match = text.match(/^(.*?)[$#%❯](?:\s+|$)(.*)$/u);
  if (!match) return;
  const left = match[1].trim().replace(/^\[([^\]]+)\]$/u, "$1");
  const path = left.match(/^(?:[^\s/]+:|[^\s/]+ +)?(\/[^\r\n]*|~(?:\/[^\r\n]*)?)$/u)?.[1];
  return { dir: path && usable(path) ? path : undefined, command: match[2].trim() };
}

// Only literal paths in simple listings. Never evaluate the command.
function directoryOperand(operand?: string, name = "") {
  if (!operand || operand === "." || operand === "./" || operand === name) return "";
  if (name && /^\*\.[\w.-]+$/.test(operand) && name.endsWith(operand.slice(1))) return "";
  const value = operand.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))$/u);
  if (!value) return null;
  const dir = (value[1] ?? value[2] ?? value[3]).replace(/^\.\//, "");
  if (dir === name) return "";
  if (!usable(dir) || /[|&;$`*?<>\\()[\]{}]/u.test(dir) || dir.startsWith("-")) return null;
  return dir.endsWith("/") ? dir : dir + "/";
}

function listing(command: string, name: string) {
  const change = command.match(/^cd\s+(.+?)\s*&&\s*(.+)$/u);
  const list = (change?.[2] ?? command).match(/^(?:ls|ll|la|l)(?:\s+-[\w-]+(?:=[\w-]+)?)*(?:\s+(.+))?$/u);
  if (!list) return change ? null : "";
  const prefix = directoryOperand(list[1], name);
  if (prefix === null || !change || prefix.startsWith("/") || prefix.startsWith("~/")) return prefix;
  const dir = directoryOperand(change[1]);
  return dir === null ? null : dir + prefix;
}

export function resolveInDirectory(file: DocumentAddress, dir?: Directory, command = ""): DocumentAddress {
  const { path, line } = file;
  if (path.startsWith("/") || path.startsWith("~/")) return file;
  const prefix = listing(command, path);
  if (prefix === null) return file;
  const relative = prefix + path;
  if (relative.startsWith("/") || relative.startsWith("~/")) return { path: relative, line };
  if (!dir) return file;
  if (typeof dir !== "string") return { path: relative, line, base: dir };
  if (!usable(dir) || !(dir.startsWith("/") || dir === "~" || dir.startsWith("~/"))) return file;
  return { path: dir.replace(/\/$/, "") + "/" + relative, line };
}

// Markers follow scrollback trimming and reflow. Bind a click to the prompt
// preceding that specific row, even after cd or a later command in this pane.
export function shellDirectories(term: Terminal, session: number, tag: string | null, remote: boolean) {
  const rows: Context[] = [];
  function mark(dir?: Directory) {
    if (term.buffer.active.type !== "normal") return;
    const marker = term.registerMarker(0);
    if (!marker) return;
    rows.push({ marker, dir });
    while (rows.length > 1024 || rows[0]?.marker.isDisposed) rows.shift()?.marker.dispose();
  }
  const native = term.parser.registerOscHandler(634, data => {
    if (tag && data.startsWith(tag + ";")) {
      const value = data.slice(tag.length + 1);
      mark(/^[1-9]\d{0,14}$/.test(value) ? { session, directory: Number(value) } : undefined);
    }
    return true;
  });
  // A remote OSC 7 can describe a directory, never a different SSH target.
  const standard = term.parser.registerOscHandler(7, data => {
    if (!remote) return true;
    const raw = data.length <= 8192 && /^file:\/\/[^/]*(\/[^?#]*)$/u.exec(data)?.[1];
    if (raw) {
      try {
        const path = decodeURIComponent(raw);
        mark(usable(path) ? path : undefined);
      } catch { mark(); }
    } else mark();
    return true;
  });
  function resolve(link: DocumentLink): DocumentAddress {
    const { path, line } = link;
    const file = { path, line };
    if (path.startsWith("/") || path.startsWith("~/")) return file;
    const row = link.range.start.y - 1;
    let anchor: Context | undefined;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (!rows[i].marker.isDisposed && rows[i].marker.line <= row) {
        anchor = rows[i];
        break;
      }
    }
    const buffer = term.buffer.active;
    const start = Math.max(0, row - 256, anchor?.marker.line ?? 0);
    function visible(y: number) {
      const line = buffer.getLine(y);
      if (!line) return;
      for (let x = 0; x < term.cols; x++) if (line.getCell(x)?.isInvisible()) return;
      return line;
    }
    // Some login shells show only the last component of the working directory.
    // Accept an immediately preceding, visible pwd result or a matching cd.
    function previousDirectory(y: number, current: string) {
      if (!remote || y < 1) return;
      const previous = visible(y - 1)?.translateToString(true);
      if (!previous) return;
      if (previous.startsWith("/") && y >= 2 && prompt(visible(y - 2)?.translateToString(true) ?? "")?.command === "pwd")
        return previous;
      const command = prompt(previous)?.command;
      const cd = directoryOperand(command?.match(/^cd +(.+)$/u)?.[1]);
      if (cd && (cd.startsWith("/") || cd.startsWith("~/"))) {
        const last = cd.replace(/\/$/u, "").split("/").at(-1);
        if (last && current.includes(" " + last + "]")) return cd;
      }
    }
    let text = "";
    // Read at click time only. Do not persist the command or its output.
    for (let y = row; y >= start; y--) {
      const cells = visible(y);
      if (!cells) return file;
      text = cells.translateToString(!text) + text;
      if (text.length > 4096) break;
      if (cells.isWrapped) continue;
      const hint = prompt(text);
      if (hint) {
        const base = anchor?.dir ?? (remote ? hint.dir ?? previousDirectory(y, text) : undefined);
        return resolveInDirectory(file, base, y === row ? "" : hint.command);
      }
      text = "";
    }
    return resolveInDirectory(file, anchor?.dir);
  }
  return {
    mark, resolve,
    dispose() {
      native.dispose();
      standard.dispose();
      for (const entry of rows) entry.marker.dispose();
      rows.length = 0;
    },
  };
}
