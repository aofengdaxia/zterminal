// Display-only tokenization for one shell prompt. Never use this to route or run input.
type Kind =
  | "command"
  | "subcommand"
  | "keyword"
  | "option"
  | "operator"
  | "variable"
  | "string"
  | "number"
  | "path"
  | "comment"
  | "plain";
export type ShellToken = { kind: Kind; text: string };

const controls = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "while",
  "until",
  "for",
  "do",
  "done",
  "case",
  "esac",
  "function",
  "select",
  "!",
  "{",
  "}",
  "[",
  "]",
  "[[",
  "]]",
]);
const wrappers = new Set(["sudo", "env", "exec", "command", "time", "nohup"]);
const groups = new Set([
  "docker",
  "git",
  "npm",
  "pnpm",
  "yarn",
  "cargo",
  "pip",
  "kubectl",
  "systemctl",
  "apt",
  "brew",
  "ip",
  "podman",
]);
const optionWithValue = new Map([
  ["sudo", new Set(["-u", "-g", "--user", "--group"])],
  ["env", new Set(["-u", "--unset", "-C", "--chdir"])],
  ["git", new Set(["-C", "-c", "--git-dir", "--work-tree"])],
  ["docker", new Set(["-H", "--host", "--context", "--config"])],
  ["kubectl", new Set(["-n", "--namespace", "--context", "--kubeconfig"])],
]);
const operators = new Set(["&&", "||", "|&", "|", ";", "&", "(", ")", "$("]);

function valueKind(word: string): Kind {
  if (/^\d+(?:\.\d+)?$/.test(word)) return "number";
  if (/^(?:~|\.{1,2})$/.test(word) || word.includes("/")) return "path";
  return "plain";
}

export function shellTokens(line: string): ShellToken[] {
  // Bound the number of spans when large blocks are pasted into the preview.
  if (line.length > 8192) return [{ kind: "plain", text: line }];
  const result: ShellToken[] = [];
  function emit(kind: Kind, text: string) {
    if (text) result.push({ kind, text });
  }
  let expectCommand = true,
    newWord = true,
    expectValue = false,
    options = true;
  let group = "",
    loop = false;
  // Quoted chunks precede words, so pipes and comments inside strings stay literal.
  // The last alternative keeps incomplete input (including a lone backslash) intact.
  const pieces =
    /\s+|'[^']*'?|"(?:\\[\s\S]|[^"\\])*"?|\$\(|\$(?:\{[^}]*\}?|[A-Za-z_]\w*|[\d@*#?$!-])|&>>?|\d*(?:[<>]&|<>|>>?|<<<?)|&&|\|\||\|&|[|&;()]|(?:\\[\s\S]|[^\s\\'"$|&;()<>])+|./gu;
  for (const match of line.matchAll(pieces)) {
    let word = match[0];
    if (/^\s/.test(word)) {
      emit("plain", word);
      newWord = true;
      continue;
    }
    if (newWord && word.startsWith("#")) {
      emit("comment", line.slice(match.index));
      break;
    }
    if (operators.has(word)) {
      emit("operator", word);
      expectCommand = options = newWord = true;
      expectValue = loop = false;
      group = "";
      continue;
    }
    if (/^(?:\d*[<>]|&>)/.test(word)) {
      emit("operator", word);
      expectValue = newWord = true;
      continue;
    }
    const first = newWord;
    newWord = false;
    const target = expectValue;
    expectValue = false;
    if (word.startsWith('"') || word.startsWith("'") || word.startsWith("$")) {
      if (word.startsWith('"')) {
        // Double quotes interpolate variables, single quotes do not.
        for (const part of word.matchAll(
          /\\[\s\S]|\$(?:\{[^}]*\}?|[A-Za-z_]\w*|[\d@*#?$!-])|[^\\$]+|./gu,
        )) {
          emit(part[0].startsWith("$") && part[0].length > 1 ? "variable" : "string", part[0]);
        }
      } else emit(word.startsWith("$") ? "variable" : "string", word);
      if (first && !target) expectCommand = false;
      continue;
    }
    if (target || !first) {
      emit(valueKind(word), word);
      continue;
    }
    const assignment = word.match(/^([A-Za-z_]\w*)=/);
    if (assignment) {
      emit("variable", assignment[1]);
      emit("operator", "=");
      word = word.slice(assignment[0].length);
      emit(valueKind(word), word);
    } else if (options && /^--?\w/.test(word)) {
      const eq = word.indexOf("=");
      if (eq < 0) emit("option", word);
      else {
        emit("option", word.slice(0, eq));
        emit("operator", "=");
        emit(valueKind(word.slice(eq + 1)), word.slice(eq + 1));
      }
      expectValue = optionWithValue.get(group)?.has(word) ?? false;
      if (!wrappers.has(group)) expectCommand = false;
    } else if (options && word === "--") {
      emit("option", word);
      options = false;
    } else if (
      (expectCommand && controls.has(word)) ||
      (loop && word === "in") ||
      word === "]]" ||
      word === "]"
    ) {
      emit("keyword", word);
      loop = word === "for" || word === "case" || word === "select";
      expectCommand = !loop && !["in", "[", "[["].includes(word);
    } else if (expectCommand) {
      emit(word === "…" ? "plain" : "command", word);
      group = word.split("/").at(-1)!;
      expectCommand = wrappers.has(group);
      options = true;
    } else if (groups.has(group)) {
      emit("subcommand", word);
      if (!(group === "docker" && ["compose", "container", "image", "network", "volume"].includes(word)))
        group = "";
    } else emit(group === "cd" ? "path" : valueKind(word), word);
  }
  return result;
}
