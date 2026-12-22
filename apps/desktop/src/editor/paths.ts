import type { Terminal, ILink, IBufferCellPosition } from "@xterm/xterm";
import type { Open } from "./client";
import type { SavedHost } from "../owner";

export type DirectoryKey = { session: number; directory: number };
export type DocumentAddress = { path: string; line: number; base?: DirectoryKey };
const extension = /\.(?:ini|conf|config|properties|json|toml|ya?ml|md|markdown|html?|txt|sh)/i;
const supportedName = new RegExp(extension.source + "$", "i");
const beforeChinese = new RegExp(extension.source + "(?=[\\u3400-\\u9fff])", "i");
export const editable = (name: string) => supportedName.test(name);

// Explicitly submitted paths can contain spaces. Do not expand anything
// (including ~, environment variables or shell escapes) in the live shell.
export function documentAddress(input: string): DocumentAddress | undefined {
  if (/[\p{Cc}\p{Cf}]/u.test(input)) return;
  const value = input.trim().replace(/^(["'])(.*)\1$/u, "$2");
  const match = value.match(/^(.*?):([1-9]\d{0,5})(?::\d+)?$/u);
  const path = (match?.[1] ?? value).replace(/^(["'])(.*)\1$/u, "$2");
  if (
    !path.startsWith("/") ||
    !editable(path) ||
    path.length > 4096 ||
    path
      .slice(1)
      .split("/")
      .some((s) => !s || s === "." || s === "..")
  )
    return;
  return { path, line: Number(match?.[2] ?? 1) };
}

// Relative names are for terminal links only. AI intents still require absolute paths.
export function documentPaths(text: string, includeNames = false) {
  // ls -F adds '*' to executable script names. Preserve the cell offsets
  // and never interpret wildcards in a path entered by the user.
  if (includeNames) {
    text = text.replace(/(\.sh)\*(?=$|\s)/gi, "$1 ");
    // Drop the metadata of a long ls listing, retaining the exact cell
    // offsets. Otherwise the size, date or owner can become part of a name.
    const listing = /^\s*[-bcdlps][rwxStTs-]{9}[.+@]?\s+\d+\s+\S+\s+\S+\s+\S+\s+(?:\S+\s+\d+\s+(?:\d\d?:\d\d|\d{4})|\d{4}-\d\d-\d\d\s+\d\d?:\d\d(?::\d\d(?:\.\d+)?\s+[+-]\d{4})?)\s+/u;
    text = text.replace(listing, prefix => " ".repeat(prefix.length));
  }
  const pattern =
    /(?:^|[\s(\x60=，：（])("[^"\r\n]+"|'[^'\r\n]+'|(?:~\/)?(?:[\/\p{L}\p{N}_.@+-]|\\ )+)(:[1-9]\d{0,5}(?::\d+)?)?(?=$|[\s)\x60,;:，。；）])/gu;
  // A printed wildcard expansion can be a single path split by spaces.
  // Never offer its final component as a separate link. Quoted and escaped
  // names keep their original cell ranges even when decoded for opening.
  let start: number | undefined;
  let previousEnd = 0;
  const links: (DocumentAddress & { index: number; text: string })[] = [];
  for (const match of text.matchAll(pattern)) {
    const number = match[2] ?? "";
    const suffix = match[1];
    const end = match.index! + match[0].length;
    const offset = end - suffix.length - number.length;
    const quoted = /^["']/.test(suffix);
    const rooted = /^(?:\.{1,2}\/|~?\/)/.test(suffix);
    if (quoted || rooted || !/^ +$/.test(text.slice(previousEnd,offset))) start = undefined;
    previousEnd = end;
    const index = start ?? offset;
    const token = text.slice(index, end);
    const name = quoted ? suffix : text.slice(index, end - number.length).replace(/\\ /g, " ");
    const absolute = documentAddress(name + number);
    const relative =
      includeNames && !absolute && !name.startsWith("/")
        ? documentAddress("/" + name.replace(/^(["'])(.*)\1$/u, "$2").replace(/^\.\//, "") + number)
        : undefined;
    if (absolute || relative) {
      const address = absolute ?? { path: relative!.path.slice(1), line: relative!.line };
      links.push({ ...address, index, text: token });
      start = undefined;
    } else if (includeNames && !quoted && !number) {
      // Bare names from echo, ls -1 and glob expansions can contain spaces
      // just like ./name. Never retry a final component on its own. A
      // complete filename, a quoted token or a new rooted path is a boundary.
      start = index;
    }
  }
  return links;
}

export function documentIntent(question: string) {
  if (
    !/^(?:请|帮我|麻烦|能否|可以|直接|把|\s)*(?:打开|修改|编辑|解读|解释|看看|查看|调整|改下|改一下|open\b|edit\b|explain\b)/i.test(
      question,
    )
  )
    return;
  const links = documentPaths(
    question
      .replace(/^([^/]*[\u3400-\u9fff])\//, "$1 /")
      .replace(beforeChinese, "$& "),
  );
  if (links.length !== 1) return;
  const { path, line, text } = links[0];
  const prompt = question.replace(text, "当前文档");
  return {
    path,
    line,
    question: /^(?:请|帮我|\s)*(?:打开|open)\s*当前文档[。！]?$/i.test(prompt) ? undefined : prompt,
  };
}

export type DocumentLink = DocumentAddress & { text: string; range: ILink["range"]; alternatives?: string[] };

// xterm reports one-based physical coordinates, while a printed path can
// wrap to the next row. Keep the cell map for wide characters and scrollback.
export function documentLinks(term: Terminal, y: number): DocumentLink[] {
  const buffer = term.buffer.active;
  if (buffer.type !== "normal" || term.modes.mouseTrackingMode !== "none") return [];
  const limit = Math.min(64, Math.ceil(4096 / term.cols) + 2);
  let first = y - 1;
  while (first > 0 && buffer.getLine(first)?.isWrapped && y - first <= limit) first--;
  if (first < 0 || buffer.getLine(first)?.isWrapped) return [];
  const positions: IBufferCellPosition[] = [];
  let text = "";
  for (let row = first; row < first + limit; row++) {
    const line = buffer.getLine(row);
    if (!line) return [];
    const next = buffer.getLine(row + 1);
    for (let x = 0; x < term.cols; x++) {
      const cell = line.getCell(x);
      if (!cell?.getWidth()) continue;
      if (cell.isInvisible()) return [];
      // A CJK character may wrap before the final empty cell.
      if (x === term.cols - 1 && !cell.getChars() && next?.isWrapped && next.getCell(0)?.getWidth() === 2) continue;
      const chars = cell.getChars() || " ";
      for (let j = 0; j < chars.length; j++) positions.push({ x: x + 1, y: row + 1 });
      text += chars;
    }
    if (!next?.isWrapped) break;
    if (row === first + limit - 1) return [];
  }
  const links = documentPaths(text, true);
  const bare = (n: number) => !!links[n] && links[n].text === links[n].path && !links[n].path.includes("/");
  const adjacent = (n: number) => bare(n) && bare(n + 1) &&
    text.slice(links[n].index + links[n].text.length, links[n + 1].index) === " ";
  return links.flatMap(({ path, index, text: token, line }, i) => {
    const start = positions[index],
      end = positions[index + token.length - 1];
    if (!start || !end || start.y > y || end.y < y) return [];
    // "stage.sh prod.sh" might be a single name or two glob results. A
    // quote, a slash, a line number or a real column gap breaks the group.
    const alternatives: string[] = [];
    if (adjacent(i - 1)) alternatives.push(links[i - 1].path + " " + path);
    if (adjacent(i)) alternatives.push(path + " " + links[i + 1].path);
    return [{ path, line, text: token, range: { start, end },
      ...(alternatives.length ? { alternatives: [...new Set(alternatives)] } : {}) }];
  });
}

export function documentUnderPointer(term: Terminal, event: { clientX: number; clientY: number }) {
  const grid = term.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
  if (!grid || !grid.width || !grid.height) return;
  const x = Math.floor(((event.clientX - grid.left) * term.cols) / grid.width) + 1;
  const row = Math.floor(((event.clientY - grid.top) * term.rows) / grid.height);
  if (x < 1 || x > term.cols || row < 0 || row >= term.rows) return;
  const y = term.buffer.active.viewportY + row + 1;
  return documentLinks(term, y).find(
    ({ range }) => (y > range.start.y || x >= range.start.x) && (y < range.end.y || x <= range.end.x),
  );
}

export function openPath(open: Open, host: SavedHost | null, address: DocumentAddress, beside = false) {
  const { path, line } = address;
  if (address.base) {
    open({ op: "shell", host, path, ...address.base }, { line, beside });
    return;
  }
  if (!path.startsWith("/") && !path.startsWith("~/")) {
    open({ op: "address", host, initial: path + (line > 1 ? ":" + line : "") });
    return;
  }
  open(host ? { op: "remote", host, path } : { op: "path", path }, { line, beside });
}

export function registerDocuments(term: Terminal, mac: boolean) {
  return term.registerLinkProvider({
    provideLinks(y, callback) {
      callback(
        documentLinks(term, y).map(({ text, range }): ILink => ({
          text,
          range,
          hover() {
            if (term.element)
              term.element.title = "单击打开文件 · " + (mac ? "⌥" : "Alt") + " 单击在右侧打开 · 拖动选中文字";
          },
          leave() {
            term.element?.removeAttribute("title");
          },
          // The React click handler checks pointer movement and selection.
          // xterm's mouseup would also fire after selecting part of this link.
          activate() {},
        })),
      );
    },
  });
}
