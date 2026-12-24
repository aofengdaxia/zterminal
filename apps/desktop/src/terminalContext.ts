import type { IMarker, Terminal } from "@xterm/xterm";
import type { Completed } from "./bashPrompt";
import { echoPrompt, emptyPrompt } from "./echoPrompt.ts";

// Data from a PTY, including OSC markers, is untrusted. Automatic error
// diagnostics are limited to categories. Accepted suggestions are tracked
// separately for a one-shot answer in explainOutput.ts.
const operatingSystems = new Set("macos windows linux ubuntu debian centos fedora rhel rockylinux rocky almalinux alpine opensuse arch amzn ol opencloudos anolis".split(" "));
const architectures = new Set("arm64 aarch64 arm armv7l x86_64 amd64 i386 i686 ppc64le riscv64 s390x".split(" "));
const locations = new Map([["root", "根目录"], ["home", "主目录"], ["workspace", "主目录下"], ["logs", "日志目录"],
  ["config", "系统配置目录"], ["temp", "临时目录"], ["other", "其他目录"]]);

function macShellArchitecture([id, , arch, shell]: string[]) {
  if (id !== "macos" || shell !== "zsh") return "";
  if (arch === "x86_64_rosetta") return "x86_64 (Rosetta 2)";
  return arch === "arm64" || arch === "x86_64" ? arch : "";
}

export function platform(fields: string[]) {
  const [id, version, arch, shell, release] = fields;
  const numeric = /^(?:\d{1,4}\.){0,3}\d{1,4}$/;
  if (fields.length !== 5 || !["bash", "zsh", "powershell"].includes(shell) || !numeric.test(release)) return;
  const os = operatingSystems.has(id) ? id : "Linux";
  const suffix = numeric.test(version) && version !== "0" ? " " + version : "";
  const mac = macShellArchitecture(fields);
  const architecture = mac ? "Shell " + mac : architectures.has(arch) ? arch : "";
  return [os + suffix, architecture, shell + " " + release].filter(Boolean).join(" · ");
}

// No arbitrary arguments (including filenames, hostnames or values of flags).
// A close misspelling is normalized to a known utility, not sent verbatim.
const programs = new Set(("ls cd pwd cat which type df du free top lsof ss ip dig ping netstat uptime ps mkdir cp mv rm chmod chown " +
  "docker docker-compose podman kubectl systemctl journalctl service git nginx curl wget ssh tar find grep head tail awk sed " +
  "apt apt-get yum dnf brew pip pip3 java python python3 node npm pnpm cargo rustc go uname date diskutil launchctl " +
  "htop btop vm_stat memory_pressure ifconfig ipconfig iostat vmstat tree rg jq tmux vim zsh bash " +
  "Get-Process Get-Service Get-ChildItem Get-Location Get-Date Get-PSDrive Get-ComputerInfo Get-CimInstance " +
  "Get-NetAdapter Get-NetIPAddress Get-NetTCPConnection Get-Volume").split(" "));
const words = new Set(("ps images image compose logs version start stop restart status reload enable disable pull build run up down inspect network " +
  "get pods services describe info list list-units show install update upgrade add commit branch diff checkout config nginx docker " +
  "mysql postgresql redis sshd ssh apache2 httpd / /tmp /etc/os-release /var/log . .. ~ -h -a -l -la -al -lh -lah -n -f " +
  "-t -v -V -u -x -r -p -s -m -k -i -e -b -g -d --version --help --all --no-pager").split(" "));
const sensitive = /(?:passw|passwd|password|token|secret|api.?key|credential|\.ssh|\/shadow|\.env|\.pem|bearer|cookie|authorization|private.key|密码|密钥|口令|凭据|验证码|令牌|证书|私钥|:\/\/[^ ]+@)/i;

const excluded = new Set(["export", "set", "source", "env", "read", "echo", "printf", "history", "sudo", "eval"]);

export function describeCommand(command: string) {
  if (!command || command.length > 1024 || /^[ \t]|[\p{C}]/u.test(command) || sensitive.test(command)) return;
  const args = command.trimEnd().split(/ +/);
  const name = args.shift()!;
  if (excluded.has(name)) return;
  if (!programs.has(name)) {
    if (!/^[a-z\p{Script=Han}][a-z0-9\p{Script=Han}_.+-]{0,62}$/iu.test(name)) return;
    const likely = [...programs].find(p => p.length > 3 && p.length === name.length + 1 &&
      [...p].some((_, i) => p.slice(0, i) + p.slice(i + 1) === name));
    return likely ? "疑似拼写有误，可能想用 " + [likely, ...args.map(a => words.has(a) ? a : "…")].slice(0, 6).join(" ") : "未识别的程序";
  }
  return [name, ...args.slice(0, 10).map(a => words.has(a) ? a : "…")].join(" ");
}

// Only emit fixed categories. A failed command can contain a hostname,
// a credential or arbitrary terminal output masquerading as a question.
const missing = /command not found|not recognized|无法将.{1,80}识别为|未找到命令|找不到命令/i;
const topics: [RegExp, string][] = [
  [/内存|\b(?:ram|memory)\b/i, "内存占用"],
  [/磁盘|硬盘|存储空间|\bdisk\b/i, "磁盘空间"],
  [/处理器|负载|cpu/i, "CPU 使用率与负载"],
  [/端口|\bports?\b/i, "端口占用"],
  [/网络|网卡|ip地址|\b(?:ip|network)\b/i, "网络与 IP 地址"],
  [/进程|\bprocess(?:es)?\b/i, "进程状态"],
  [/系统版本|操作系统|\bos version\b/i, "操作系统版本"],
];

// A missed natural-language question is different from a misspelled tool.
// Restrict this fallback to a simple query, never a shell expression.
function questionTopic(input: string) {
  if (input.length > 160 || sensitive.test(input) ||
      !/^[\p{Script=Han}a-z0-9 　，,？?。]+$/iu.test(input) ||
      !/(?:多少|占用|查询|查看|检查|怎么|如何|帮我|看看|什么|[?？]|^(?:how |what |show |check |list ))/iu.test(input.trim())) return;
  const first = input.trim().split(/ +/, 1)[0];
  if (excluded.has(first) || programs.has(first)) return;
  const matches = topics.filter(([regex]) => regex.test(input)).map(([, topic]) => topic);
  if (matches.length) return "查询" + matches.slice(0, 3).join("、");
}

const patterns: [RegExp, string][] = [
  [missing, "未找到命令"],
  [/permission denied|operation not permitted|权限不够|拒绝访问|不允许的操作/i, "权限不足"],
  [/no such file|not a directory|没有那个文件|不存在/i, "文件或目录不存在"],
  [/unit .* (?:not found|could not be found)|unknown service/i, "服务不存在"],
  [/no space left|磁盘空间不足/i, "磁盘空间不足"],
  [/read-only file system/i, "文件系统只读"],
  [/address already in use/i, "端口被占用"],
  [/connection refused|拒绝连接/i, "连接被拒绝"],
  [/timed out|超时/i, "连接超时"],
  [/cannot connect to the docker daemon|docker daemon is not running/i, "Docker 服务不可用"],
  [/could not resolve|name or service not known/i, "域名解析失败"],
  [/invalid option|unknown flag|unknown option|unrecognized option|无效的选项/i, "选项无效"],
  [/syntax error|parse error|语法错误/i, "语法错误"],
  [/active:\s+active\b/i, "服务运行中"],
  [/active:\s+(?:inactive|failed)\b/i, "服务未运行"],
];

export function summarize(program: string | undefined, code: number, output: string, followUp: boolean) {
  if (!Number.isInteger(code) || code < 0 || code > 255 || code >= 128 || code === 0 && !followUp) return;
  if (!program || (program === "未识别的程序" && code !== 127)) return;
  if (code === 1 && /^(?:grep|diff|test|git diff)\b/.test(program)) return;
  const facts = patterns.filter(([regex]) => regex.test(output)).map(([, label]) => label);
  if (code === 127 && !facts.includes("未找到命令")) facts.push("命令不可用");
  if (code === 0 && /^df(?: |$)/.test(program)) {
    const percentages = [...output.matchAll(/\s(\d{1,3})%\s/g)].map(m => +m[1]).filter(n => n <= 100);
    if (percentages.length) facts.push("最高磁盘使用率 " + Math.max(...percentages) + "%");
  }
  const reason = facts.length ? "，" + facts.slice(0, 3).join("，") : "";
  return "刚才的命令摘要为「" + program + "」，退出码 " + code + reason +
    (code ? "。请诊断失败原因，必要时提供修正建议。" : "。请判断任务是否完成，必要时继续下一步。");
}

// PowerShell reports the signed Int32 exit value of the native process.
// Keep the Unix protocol at its existing byte range.
export function parseExitCode(value: string, powershell: boolean) {
  if (!(powershell ? /^-?\d{1,10}$/ : /^\d{1,3}$/).test(value)) return;
  const n = Number(value);
  if (powershell ? n >= -2147483648 && n <= 2147483647 : n <= 255) return n;
}

type Attempt = {
  marker: IMarker;
  column: number;
  followUp: boolean;
  description?: string;
  intent?: string;
  start?: IMarker;
};

// Arm only on a user's Enter. Reading the displayed line at C also covers
// the final characters of a command whose SSH echo arrived after Enter.
export function monitorShell(term: Terminal, tag: string, remote: boolean, report: (question: string, intent?: string) => void,
  boundary?: (type: "C" | "D", exitCode?: number) => void, completed?: (entry: Completed) => void, bashHistory = false) {
  let system: string | undefined, role = "", place = "", hasStart = true;
  let macArchitecture = "";
  let powershell = false;
  let attempt: Attempt | undefined;
  let timer: number | undefined;
  let running = false;
  // Record a visible command only after a user submission AND a matching
  // preexec/exit pair. No keystrokes, hidden input or terminal output.
  let submitted: { marker: IMarker; column: number; expected?:string } | undefined;
  let assistant = false;
  let echoed: string | undefined;
  let index = 0;
  function dropSubmission() {
    submitted?.marker.dispose();
    submitted = undefined;
    echoed = undefined;
    assistant = false;
  }
  function takeEcho() {
    if (!submitted || submitted.marker.isDisposed) return;
    const { marker, column } = submitted;
    const b = term.buffer.active;
    const line = b.getLine(marker.line);
    if (!line || line.isWrapped || b.getLine(marker.line + 1)?.isWrapped) return;
    for (let x = column; x < term.cols; x++) if (line.getCell(x)?.isInvisible()) return;
    const value = line.translateToString(true, column);
    if (value && value.length <= 512 && !/^\s/u.test(value)) return value;
  }
  function reset() {
    window.clearTimeout(timer);
    attempt?.marker.dispose();
    attempt?.start?.dispose();
    attempt = undefined;
  }
  function describeAttempt(a: Attempt) {
    if (a.marker.isDisposed) return;
    const line = term.buffer.active.getLine(a.marker.line);
    if (!line || line.isWrapped || term.buffer.active.getLine(a.marker.line + 1)?.isWrapped) return;
    for (let x = a.column; x < term.cols; x++) if (line.getCell(x)?.isInvisible()) return;
    const command = line.translateToString(true, a.column);
    a.description = describeCommand(command);
    a.intent = questionTopic(command);
  }
  function complete(code: number) {
    const job = attempt;
    if (!job || (hasStart && !job.start)) return reset();
    if (!job.start) describeAttempt(job);
    const b = term.buffer.active;
    const end = b.baseY + b.cursorY;
    const first = job.start ?? job.marker;
    if ((!job.description && !job.intent) || first.isDisposed || first.line > end) return reset();
    const rows: string[] = [];
    for (let i = Math.max(first.line, end - 24); i <= end; i++) {
      rows.push(b.getLine(i)?.translateToString(true, 0, 256) ?? "");
    }
    const output = rows.join("\n");
    const intent = code === 127 && missing.test(output) ? job.intent : undefined;
    const summary = intent
      ? "未找到命令（退出码 127）。输入可能是自然语言提问，意图摘要为「" + intent +
        "」。请结合上文回应这个问题，目标不清时先追问。"
      : summarize(job.description, code, output, job.followUp);
    reset();
    // D can precede the prompt itself by one or more network packets.
    if (summary) {
      let retries = 0;
      const ready = () => {
        if (running) return;
        if (emptyPrompt(term) && b.viewportY === b.baseY) report(summary, intent);
        else if (++retries < 12) timer = window.setTimeout(ready, 100);
      };
      timer = window.setTimeout(ready, 120);
    }
  }
  const osc = term.parser.registerOscHandler(bashHistory ? 635 : 633, data => {
    if (data.length > 196 || !data.startsWith(tag + ";") || term.buffer.active.type !== "normal") return true;
    const [, type, ...parts] = data.split(";");
    if (type === "E") {
      system = platform(parts);
      macArchitecture = !remote && system ? macShellArchitecture(parts) : "";
      powershell = parts[0] === "windows" && parts[3] === "powershell";
      hasStart = parts[3] !== "bash" || !/^(?:3\.|4\.[0-3]$)/.test(parts[4]);
    } else if (type === "C" && !parts.length) {
      const line = !running && hasStart ? takeEcho() : undefined;
      const expected=submitted?.expected;
      dropSubmission();
      assistant=!!expected && expected===line;
      echoed = line;
      running = true;
      boundary?.("C");
      if (attempt && !attempt.start) {
        if (!attempt.description) describeAttempt(attempt);
        attempt.start = term.registerMarker(0);
      } else reset();
    } else if (type === "D" && system && parts.length === 3 &&
        ["root", "user"].includes(parts[1]) && locations.has(parts[2])) {
      const code = parseExitCode(parts[0], powershell);
      if (running && echoed && code !== undefined) {
        completed?.({index: ++index, command: echoed, cwd: "…", code, ...(assistant && {source:"assistant" as const})});
      }
      dropSubmission();
      running = false;
      boundary?.("D", code);
      role = parts[1];
      place = locations.get(parts[2])!;
      if (code === undefined) reset();
      else if (attempt) complete(code);
    } else reset();
    return true;
  });
  function invalidate() { reset(); dropSubmission(); }
  const switched = term.buffer.onBufferChange(invalidate);
  const resized = term.onResize(() => {reset(); if (submitted) dropSubmission();});
  return {
    macArchitecture: () => macArchitecture,
    context() {
      return [remote ? "SSH" : "本机", system, role, place].filter(Boolean).join(" · ");
    },
    submitted(expected?:string) {
      if (!system || !role || running || !hasStart) return;
      dropSubmission();
      const line = echoPrompt(term);
      const marker = line && term.registerMarker(0);
      if (line && marker) submitted = {marker, column: line.positions[0], expected};
    },
    atShell: () => !running,
    integrated: () => !!system,
    arm(followUp = false, command?: string) {
      reset();
      if (!system || running || !role) return;
      const line = echoPrompt(term);
      if (!line) return;
      const marker = term.registerMarker(0);
      if (marker) attempt = { marker, column: line.positions[0], followUp, description: command && describeCommand(command) };
    },
    reset,
    dispose() { invalidate(); osc.dispose(); switched.dispose(); resized.dispose(); },
  };
}
