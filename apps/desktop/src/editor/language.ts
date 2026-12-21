import { html } from "@codemirror/lang-html";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { yaml } from "@codemirror/lang-yaml";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { EditorView } from "@codemirror/view";
import type { Format } from "./understand";

// Many .conf files are directive/value pairs without an equals sign. Keep
// semicolons as terminators in nginx and as comments in INI.
function config(ini: boolean) {
  return StreamLanguage.define({
    name: ini ? "ini" : "conf",
    startState: () => ({ key: true }),
    token(s, state) {
      if (s.sol()) state.key = true;
      if (s.eatSpace()) return null;
      if (s.peek() === "#" || (ini && s.peek() === ";")) {
        s.skipToEnd();
        return "comment";
      }
      if (s.match(/^\[[^\]]+\]/)) return "heading";
      if (s.match(/^(?:"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?)/)) return "string";
      if (s.match(/^[{};]/)) {
        state.key = true;
        return "punctuation";
      }
      if (s.match(/^[=:]/)) return "operator";
      if (s.match(/^\$[\w{}]+/)) return "variableName";
      if (state.key && s.match(/^[\w.-]+/)) {
        state.key = false;
        return /^(?:http|server|events|location|upstream|if|map)$/.test(s.current())
          ? "controlKeyword"
          : "propertyName";
      }
      if (s.match(/^(?:on|off|yes|no|true|false|auto|null)\b/i)) return "bool";
      if (s.match(/^[+-]?\d+(?:\.\d+)?(?:ms|[kmg]b?|[shd])?\b/i)) return "number";
      if (s.match(/^[^\s$#;{}"']+/)) return "string";
      s.next();
      return null;
    },
  });
}
export function language(format: Format) {
  switch (format) {
    case "HTML":
      return html();
    case "Markdown":
      return markdown();
    case "YAML":
      return yaml();
    case "JSON":
      return json();
    case "TOML":
      return StreamLanguage.define(toml);
    case "Shell":
      return StreamLanguage.define(shell);
    case "INI":
      return config(true);
    case "Nginx":
    case "CONF":
      return config(false);
    default:
      return [];
  }
}
export const colors = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.controlKeyword, t.tagName], color: "#c6a1ff" },
    { tag: [t.name, t.propertyName, t.attributeName, t.labelName], color: "#81c6fa" },
    { tag: [t.variableName, t.special(t.variableName)], color: "#f0a5bb" },
    { tag: [t.string, t.attributeValue, t.url, t.regexp], color: "#9fdbba" },
    { tag: [t.number, t.bool, t.null, t.unit], color: "#ffc588" },
    { tag: [t.heading, t.meta], color: "#bdadff", fontWeight: "650" },
    { tag: t.strong, fontWeight: "700", color: "#ffd399" },
    { tag: t.emphasis, fontStyle: "italic", color: "#92cbfb" },
    { tag: [t.link, t.monospace], color: "#6edec7" },
    { tag: [t.comment, t.quote], color: "#849e9a", fontStyle: "italic" },
    { tag: [t.operator, t.punctuation], color: "#aaaec8" },
    { tag: t.invalid, color: "#ff858e" },
  ]),
);
export const theme = EditorView.theme(
  {
    "&": { height: "100%", fontSize: "var(--terminal-size)", color: "#dcddec", backgroundColor: "var(--page)" },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.78", overflow: "auto" },
    ".cm-content": { padding: "14px 0", caretColor: "#d5caff" },
    ".cm-line": { padding: "0 16px" },
    ".cm-cursor": { borderLeftColor: "#d5caff", borderLeftWidth: "2px" },
    ".cm-gutters": { backgroundColor: "var(--page)", borderRight: "1px solid #202331", color: "#70768e" },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 7px 0 14px" },
    ".cm-activeLine,.cm-activeLineGutter": { backgroundColor: "#191c2a" },
    ".cm-activeLineGutter": { color: "#b9aaff" },
    "&.cm-focused .cm-selectionBackground,.cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "#403966",
    },
    ".cm-panels": { backgroundColor: "var(--surface)", color: "var(--text)", border: "none" },
    ".cm-panel.cm-search": { padding: "8px" },
    ".cm-panel.cm-search input": {
      color: "var(--text)",
      background: "var(--page)",
      border: "1px solid var(--stroke)",
      borderRadius: "5px",
      padding: "4px",
    },
    ".cm-panel.cm-search button": {
      backgroundImage: "none",
      backgroundColor: "var(--raised)",
      color: "var(--sub)",
      border: "none",
      padding: "5px",
      borderRadius: "5px",
    },
  },
  { dark: true },
);
