import type { Terminal, ILink } from "@xterm/xterm";
import type { Open } from "./client";
import type { SavedHost } from "../owner";

// Match absolute Unix paths only. Do not guess a shell cwd from its prompt or
// turn URL components, relative paths or terminal control sequences into links.
export function documentPaths(text: string) {
  const pattern =
    /(?:^|[\s("'\x60=，：（])((?:\/[\p{L}\p{N}_.@+-]+)+\.(?:ini|conf|config|properties|json|toml|ya?ml|md|markdown|html?|txt))(?::([1-9]\d{0,5})(?::\d+)?)?(?=$|[\s)"'\x60,;:，。；）])/giu;
  return [...text.matchAll(pattern)].flatMap((match) => {
    const path = match[1];
    if (path.split("/").some((p) => p === ".." || p === ".")) return [];
    const offset = match[0].indexOf("/");
    return [{ path, line: Number(match[2]) || 1, index: match.index! + offset, text: match[0].slice(offset) }];
  });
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
      .replace(/(\.(?:ini|conf|config|properties|json|toml|ya?ml|md|markdown|html?|txt))(?=[\u3400-\u9fff])/i, "$1 "),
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

export function registerDocuments(term: Terminal, host: SavedHost | null, open: Open) {
  return term.registerLinkProvider({
    provideLinks(y, callback) {
      const row = term.buffer.active.getLine(y - 1);
      if (!row) return callback(undefined);
      // xterm cells, unlike string offsets, account for double-width CJK.
      let text = "";
      const positions: number[] = [];
      for (let i = 0; i < row.length; i++) {
        const cell = row.getCell(i);
        if (!cell?.getWidth()) continue;
        const ch = cell.getChars() || " ";
        for (let j = 0; j < ch.length; j++) positions.push(i + 1);
        text += ch;
      }
      callback(
        documentPaths(text).map(({ path, index, text, line }): ILink => ({
          text,
          range: { start: { x: positions[index], y }, end: { x: positions[index + text.length - 1], y } },
          activate(event) {
            if (!(event.metaKey || event.ctrlKey)) return;
            open(host ? { op: "remote", host, path } : { op: "path", path }, { line, beside: event.altKey });
          },
        })),
      );
    },
  });
}
