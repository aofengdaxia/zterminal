// Model text is untrusted. Only single-line suggestions can go to the PTY.
// Script previews require a separate review and an explicit run action.
export type InlineReply = { text: string; command?: string; script?: string; followUp?: boolean };
const clarify = "没有收到完整、明确的建议。可追问「请重新生成完整的命令或脚本」。";

// A script is never a PTY completion. Keep its exact indentation,
// heredoc terminators and final newline, including user edits.
export function validScript(value: string) {
  return !!value.trim() && new TextEncoder().encode(value).length <= 24 * 1024
    && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value.replace(/[\n\t]/g, ""));
}

// Limit the completion to one visible line. Allow pipelines and quoted
// arguments, but don't offer a chain of steps as a single completion.
// This is not a shell parser or a safety classification.
export function singleLine(value: string) {
  if (!value.trim() || value.length > 1024 || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return false;
  let quote = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === "\\" && quote !== "'") {
      if (++i === value.length) return false;
    } else if (quote !== "'" && (char === "\x60" || (char === "$" && value[i+1] === "("))) {
      return false;
    } else if (quote) {
      if (char === quote) quote = "";
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === ";" || (char === "&" && value[i-1] !== ">") || (char === "|" && value[i+1] === "|")) {
      return false;
    }
  }
  return !quote && !value.trimEnd().endsWith("|");
}

function result(text: string, command?: string | null): InlineReply {
  if (command && !singleLine(command)) return { text: clarify };
  return command ? { text: text.trim(), command: command.trim() } : { text: text.trim() || clarify };
}

function scriptResult(plan: string, body: string): InlineReply {
  const text = plan.trim();
  const script = body.replace(/\r\n/g, "\n");
  if (!text || /[\p{C}\p{Zl}\p{Zp}]/u.test(text.replace(/\n/g, "")) || !validScript(script))
    return { text: clarify };
  return { text, script };
}

export function inlineReply(answer: string, engine?: "bash" | "powershell"): InlineReply {
  const value = answer.trim();
  // Some models omit the closing Markdown fence after a complete JSON
  // answer. Only a solitary text field is safe to display in that case.
  const unclosed = /^\x60{3}json[ \t]*\r?\n(\{[\s\S]*\})$/i.exec(value)?.[1];
  const json = unclosed ?? /^\x60{3}(?:json)?[ \t]*\r?\n(\{[\s\S]*\})\r?\n\x60{3}$/i.exec(value)?.[1] ?? value;
  if (/^\[\s*\{/.test(json)) return { text: clarify };
  if (json.startsWith("{")) {
    try {
      const item = JSON.parse(json);
      if (unclosed && Object.keys(item).length !== 1) return { text: clarify };
      if (typeof item.text === "string" && (item.command == null || typeof item.command === "string")
        && (item.followUp === undefined || typeof item.followUp === "boolean")
        && Object.keys(item).every(k => ["text", "command", "script", "followUp"].includes(k))) {
        if (item.script != null) {
          if (item.command != null || item.followUp || typeof item.script !== "string") return { text: clarify };
          return scriptResult(item.text, item.script);
        }
        const parsed = result(item.text, item.command);
        if (parsed.command && item.followUp) parsed.followUp = true;
        return parsed;
      }
    } catch { /* No best-effort command extraction from broken JSON. */ }
    return { text: clarify };
  }

  // Some compatible servers ignore the JSON instruction. Never infer a
  // script from prose, a bare block, a list of options or an unknown shell.
  if (!value.includes("\x60\x60\x60")) return result(value);
  if (value.split("\x60\x60\x60").length !== 3) return { text: clarify };
  const fenced = /^([^\r\n]{1,512})\r?\n(?:\r?\n)?\x60{3}(sh|bash|powershell|pwsh)[ \t]*\r?\n([\s\S]+?\r?\n)\x60{3}$/i.exec(value);
  if (fenced) {
    const lang = /^(pwsh|powershell)$/i.test(fenced[2]) ? "powershell" : "bash";
    if (engine && engine !== lang) return { text: clarify };
    if (engine && fenced[3].trim().includes("\n")) return scriptResult(fenced[1], fenced[3]);
  }
  const block = /^\x60{3}(?:bash|sh|shell|zsh)?[ \t]*\r?\n([^\r\n]+)\r?\n\x60{3}[ \t]*$/im.exec(value);
  if (!block) return { text: clarify };
  return result(value.replace(block[0], "").trim(), block[1]);
}
