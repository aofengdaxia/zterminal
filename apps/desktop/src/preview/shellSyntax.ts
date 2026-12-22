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
  | "address"
  | "port"
  | "pattern"
  | "value"
  | "unit"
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
  "podman", "docker-compose", "podman-compose", "apt-get", "dnf", "yum",
  "pip3", "helm", "go", "rustup", "svn", "gh", "service", "firewall-cmd",
  "launchctl", "pm2", "tmux", "conda", "aws", "gcloud", "ufw", "diskutil", "nvm",
]);
const optionWithValue = new Map([
  ["sudo", new Set(["-u", "-g", "--user", "--group"])],
  ["env", new Set(["-u", "--unset", "-C", "--chdir"])],
  ["git", new Set(["-C", "-c", "--git-dir", "--work-tree"])],
  ["docker", new Set(["-H", "-f", "--file", "-p", "--project-name", "--host", "--context", "--config"])],
  ["kubectl", new Set(["-n", "--namespace", "--context", "--kubeconfig"])],
  ["ssh", new Set(["-p", "-i", "-F", "-o", "-J"])],
  ["curl", new Set(["-o", "-H", "--header", "-X", "--request"])],
  ["journalctl", new Set(["-u", "--unit", "-n", "--lines"])],
]);
const operators = new Set(["&&", "||", "|&", "|", ";", "&", "(", ")", "$("]);

const nested = new Set(["docker", "podman", "git", "kubectl", "ip", "brew", "aws", "cargo"]);
const namespaces = new Set(["compose", "container", "image", "network", "volume", "system", "builder",
  "remote", "stash", "config", "service", "context", "stack", "buildx", "cluster", "rollout", "worktree", "addr", "link"]);

function valueKind(word: string): Kind {
  if (/^\d+(?:\.\d+)?$/.test(word)) return "number";
  if (/^\d+(?:\.\d+)?(?:ms|[smhd]|[KMGT]i?B?|%)$/i.test(word)) return "unit";
  if (/^(?:[a-z]+:\/\/|[^@\s/]+@[^@/]+|\d{1,3}(?:\.\d{1,3}){3}\b|\[[\da-f:]+\])|^[\w.-]+:\d+$/i.test(word)) return "address";
  if (/[*?]|\[[^\]]+\]/.test(word)) return "pattern";
  if (/^(?:~|\.{1,2})$|^[^=\s]*\.[a-z][\w.-]*$/i.test(word) || word.includes("/")) return "path";
  return "value";
}

// The PowerShell grammar for display differs from POSIX shells. In particular
// a backslash is a path separator, not a quoting character. Keep every UTF-16
// offset intact, even halfway through typing an expression.
function powershellTokens(line: string): ShellToken[] {
  const result: ShellToken[] = [];
  const pieces = /\s+|#.*|'(?:''|[^'])*'?|"(?:`[\s\S]|[^`"])*"?|\$(?:\{[^}]*\}?|(?:[a-z]+:)?[\w?^$]+)|\|\||&&|(?:\d+)?>>?|[;|&{}(),=+]|(?:`[\s\S]|[^\s`'"$;|&{}(),=+>])+|./giu;
  let command = true;
  for (const [text] of line.matchAll(pieces)) {
    let kind: Kind;
    if (/^\s/.test(text)) {
      result.push({ kind:"plain", text });
      continue;
    }
    if (text.startsWith("#")) kind = "comment";
    else if (/^["']/.test(text)) kind = "string";
    else if (text.startsWith("$")) kind = "variable";
    else if (/^(?:[;|&{}(),=+]|&&|\|\||\d*>>?|-c?(?:eq|ne|lt|le|gt|ge|like|match|contains|in)|-(?:and|or|not|is|as|join|split|replace))$/i.test(text)) kind = "operator";
    else if (/^(?:if|elseif|else|while|do|until|foreach|for|in|try|catch|finally|function|return|throw|switch|param|begin|process|end|break|continue)$/i.test(text)) kind = "keyword";
    else if (/^--?[a-z]/i.test(text)) kind = "option";
    else if (/^-?\d+(?:\.\d+)?$/.test(text)) kind = "number";
    else if (command) kind = "command";
    else if (/^(?:[a-z]+:|~|\.\.?)?\\/i.test(text)) kind = "path";
    else kind = valueKind(text);
    result.push({kind,text});
    command = /^(?:[|;&({=]|&&|\|\|)$/.test(text);
  }
  return result;
}

export function shellTokens(line: string, powershell = false): ShellToken[] {
  // Bound the number of spans when large blocks are pasted into the preview.
  if (line.length > 8192) return [{ kind: "plain", text: line }];
  if (powershell) return powershellTokens(line);
  const result: ShellToken[] = [];
  function emit(kind: Kind, text: string) {
    if (text) result.push({ kind, text });
  }
  function value(word: string) {
    const port = /^((?:[\w.@-]+|\[[\da-f:]+\])):(\d{1,5})(\/.*)?$/i.exec(word);
    if (port) {
      emit(/^\d+$/.test(port[1]) ? "port" : "address", port[1]);
      emit("operator", ":");
      emit("port", port[2]);
      if (port[3]) emit("path", port[3]);
    } else emit(valueKind(word), word);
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
      value(word);
      continue;
    }
    const assignment = word.match(/^([A-Za-z_]\w*)=/);
    if (assignment) {
      emit("variable", assignment[1]);
      emit("operator", "=");
      word = word.slice(assignment[0].length);
      value(word);
    } else if (options && /^--?\w/.test(word)) {
      const eq = word.indexOf("=");
      if (eq < 0) emit("option", word);
      else {
        emit("option", word.slice(0, eq));
        emit("operator", "=");
        value(word.slice(eq + 1));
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
      if (!(nested.has(group) && namespaces.has(word))) group = "";
    } else if (group === "cd") emit("path", word);
    else value(word);
  }
  return result;
}
