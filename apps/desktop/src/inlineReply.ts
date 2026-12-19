// Model text is untrusted. Parsing determines presentation only. The user
// must still press Enter to run a suggestion or Tab to edit it in the PTY.
export type InlineReply = { text: string; command?: string; followUp?: boolean };
const clarify = "回复包含多个步骤或格式不清。可以追问「只给我下一步」。";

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

export function inlineReply(answer: string): InlineReply {
  const value = answer.trim();
  const json = /^\x60{3}(?:json)?[ \t]*\r?\n(\{[\s\S]*\})\r?\n\x60{3}$/i.exec(value)?.[1] ?? value;
  if (/^\[\s*\{/.test(json)) return { text: clarify };
  if (json.startsWith("{")) {
    try {
      const item = JSON.parse(json);
      if (typeof item.text === "string" && (item.command == null || typeof item.command === "string")
        && (item.followUp === undefined || typeof item.followUp === "boolean")
        && Object.keys(item).every(k => ["text", "command", "followUp"].includes(k))) {
        const parsed = result(item.text, item.command);
        if (parsed.command && item.followUp) parsed.followUp = true;
        return parsed;
      }
    } catch { /* No best-effort command extraction from broken JSON. */ }
    return { text: clarify };
  }

  // Compatible servers can ignore the JSON instruction. Only a single
  // complete, single-line shell fence qualifies. Never guess from prose.
  if (!value.includes("\x60\x60\x60")) return result(value);
  const block = /^\x60{3}(?:bash|sh|shell|zsh)?[ \t]*\r?\n([^\r\n]+)\r?\n\x60{3}[ \t]*$/im.exec(value);
  if (!block || value.split("\x60\x60\x60").length !== 3) return { text: clarify };
  return result(value.replace(block[0], "").trim(), block[1]);
}
