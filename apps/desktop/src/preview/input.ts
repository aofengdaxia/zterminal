export type InputMode = "auto" | "command" | "ask";
export type Route = Exclude<InputMode, "auto">;

// This local heuristic routes preview input only. It is neither a shell parser nor authorization.
const programs = new Set(
  (
    "fastfetch neofetch ls ll pwd cd whoami hostname uptime docker df free top htop ps uname date clear help " +
    "echo printf tail head cat nginx systemctl git npm node cargo python python3 java ssh scp sftp curl wget " +
    "which type find grep rg sed awk less more man vim nano vi touch mkdir rm rmdir cp mv du chmod chown sudo " +
    "journalctl kubectl ping ip ss netstat env export history exit bash sh zsh tar watch apt brew"
  ).split(" "),
);
const question =
  /解释|什么意思|什么(是|用)|作用|含义|干嘛|干什么|怎么|如何|为何|为什么|一下|帮我|还有多少|吗$|[？?。]$|\b(?:explain|meaning|what|how|why|can you|show me)\b/i;
export function routeInput(input: string, mode: InputMode = "auto"): Route {
  if (mode !== "auto") return mode;
  const line = input.trim();
  const [program, next] = line.split(/\s+/, 2);
  if (/^(?:echo|printf)\s+["']/.test(line)) return "command";
  if (question.test(line)) return "ask";
  if (/^(?:\.{0,2}\/|~\/)\S+/.test(line)) return "command";
  // Recognize common compound commands without treating every English "if" as shell input.
  if (
    /^(?:if|elif)\s+.+;\s*then\b/.test(line) ||
    /^(?:for|while|until|select)\s+.+;\s*do\b/.test(line) ||
    /^case\s+.+\s+in\b/.test(line) ||
    (/^[A-Za-z_]\w*=\S+\s+/.test(line) && programs.has(next))
  )
    return "command";
  if (!programs.has(program)) return "ask";
  if (/[\u3400-\u9fff]/.test(line) && !/^(?:echo|printf|cd|ls|cat|mkdir|touch|cp|mv|tail)\s/.test(line))
    return "ask";
  return "command";
}

// A leading question mark explicitly addresses the assistant, even for a literal command.
export function interpret(draft: string, mode: InputMode = "auto") {
  const raw = draft.trim();
  const explicit = mode !== "command" && /^[?？]/.test(raw);
  return {
    route: explicit ? ("ask" as const) : routeInput(raw, mode),
    text: explicit ? raw.slice(1).trimStart() : raw,
  };
}
