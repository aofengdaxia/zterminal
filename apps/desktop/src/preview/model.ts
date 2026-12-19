// In-memory fixtures only. No shell, network, credential store or OS file access.
export const hosts = [
  {
    id: "web",
    name: "web-prod-01",
    address: "10.0.1.12",
    user: "deploy",
    os: "Ubuntu",
    group: "生产环境",
    latency: 12,
    cpu: 18,
    memory: 42,
    disk: 36,
  },
  {
    id: "api",
    name: "api-prod-02",
    address: "10.0.1.15",
    user: "ops",
    os: "Debian",
    group: "生产环境",
    latency: 19,
    cpu: 35,
    memory: 58,
    disk: 48,
  },
  {
    id: "db",
    name: "db-primary",
    address: "10.0.1.20",
    user: "admin",
    os: "Rocky Linux",
    group: "生产环境",
    latency: 8,
    cpu: 14,
    memory: 61,
    disk: 53,
  },
  {
    id: "stage",
    name: "staging-01",
    address: "10.0.2.10",
    user: "dev",
    os: "Ubuntu",
    group: "开发与测试",
    latency: 24,
    cpu: 6,
    memory: 22,
    disk: 31,
  },
  {
    id: "dev",
    name: "dev-sandbox",
    address: "10.0.2.18",
    user: "dev",
    os: "Fedora",
    group: "开发与测试",
    latency: 16,
    cpu: 11,
    memory: 32,
    disk: 18,
  },
  {
    id: "local",
    name: "本地终端",
    address: "127.0.0.1",
    user: "alex",
    os: "macOS",
    group: "本地",
    latency: 0,
    cpu: 23,
    memory: 38,
    disk: 55,
  },
];
export type Host = (typeof hosts)[number];
export const localHost = hosts.at(-1)!;
export const home = (host: Host) => (host.id === "local" ? "/Users/alex" : "/home/" + host.user);
export const hostname = (host: Host) => (host.id === "local" ? "macbook" : host.name);
export const systems: Record<string, string> = {
  Ubuntu: "Ubuntu 24.04.2 LTS",
  Debian: "Debian 12",
  "Rocky Linux": "Rocky Linux 9.5",
  Fedora: "Fedora 41",
  macOS: "macOS 15.3",
};
export const directories = ["projects", "logs", "backups"];
export type Item = { name: string; size: string; folder?: boolean };
export type Files = Record<string, Item[]>;
export const key = (id: string, path: string) => id + ":" + path;
export function listFiles(files: Files, id: string, path: string): Item[] {
  const local = id === "local";
  return (
    files[key(id, path)] ??
    (path === "~"
      ? [
          ...directories.map((name) => ({ name, size: "—", folder: true })),
          ...(local
            ? [
                { name: "app.tar.gz", size: "4.8 MB" },
                { name: "nginx.conf", size: "2.3 KB" },
                { name: "healthcheck.sh", size: "826 B" },
              ]
            : [
                { name: "docker-compose.yml", size: "1.6 KB" },
                { name: "README.md", size: "3.4 KB" },
                { name: "start.sh", size: "524 B" },
              ]),
        ]
      : path === "~/projects"
        ? [{ name: local ? "web-app.zip" : "server.js", size: local ? "8.2 MB" : "13 KB" }]
        : path === "~/logs"
          ? [
              { name: "access.log", size: "142 KB" },
              { name: "error.log", size: "2.4 KB" },
            ]
          : path === "~/backups"
            ? [{ name: "snapshot.tar.gz", size: "14 MB" }]
            : [])
  );
}
export type Step =
  | { type: "command"; command: string }
  | { type: "file"; direction: "上传" | "下载"; item: Item; from: string; to: string };
export const describe = (step: Step) =>
  step.type === "command" ? step.command : step.direction + " " + step.item.name + " → " + step.to;
export type Book = { id: string; name: string; description: string; steps: Step[] };
function sample(id: string, name: string, description: string, commands: string[]): Book {
  return { id, name, description, steps: commands.map((command) => ({ type: "command", command })) };
}
export const examples: Book[] = [
  sample("health", "服务器健康巡检", "检查运行时间、磁盘和内存使用情况。", [
    "uptime",
    "df -h",
    "free -h",
  ]),
  sample("docker", "Docker 容器检查", "查看 Docker 版本及当前运行的容器。", [
    "docker --version",
    "docker ps",
  ]),
  sample("nginx", "Nginx 配置检查", "确认配置文件语法和服务状态。", [
    "nginx -t",
    "systemctl status nginx",
  ]),
];
export type Entry = { cwd: string; command: string; output: string; error?: boolean };
export type Session = {
  cwd: string;
  history: string[];
  entries: Entry[];
  draft: string;
  mode?: import("./input").InputMode;
  reply?: Reply;
  inserted?: string;
};
export type Reply = { text: string; command?: string; book?: Book; modelLabel?: string };
export type Task = {
  id: number;
  host: string;
  session: string;
  time: string;
  label: string;
  kind: "命令" | "传输" | "手册";
  failed: boolean;
  details: string[];
  reusable?: Step;
  fromAssistant: boolean;
};
export type Draft = { session: string; host: string; steps: Step[] };
export type CommandRecord = {
  code?: number;
  session?: string;
  time: number;
  cwd: string;
  command: string;
  source: "manual" | "assistant" | "book";
  failed: boolean;
};
export type CommandLog = Record<string, CommandRecord[]>;
export const historyLimit = 300;
export type Demo = {
  commandLog: CommandLog;
  sessions: Record<string, Session>;
  files: Files;
  tasks: Task[];
  drafts: Record<string, Draft>;
};

export const commands = [
  "fastfetch",
  "ls",
  "ls -la",
  "pwd",
  "cd projects",
  "cd ..",
  "whoami",
  "hostname",
  "uptime",
  "docker ps",
  "df -h",
  "free -h",
  "top",
  "htop",
  "tail -n 6 ~/logs/access.log",
  "uname -a",
  "date",
  "clear",
  "help",
  "history",
];
export const containers = [
  ["nginx-proxy", "nginx:1.27", "Up 18 days", "80, 443"],
  ["web-app", "node:22-alpine", "Up 5 days", "3000"],
  ["postgres-db", "postgres:16", "Up 18 days", "5432"],
  ["redis-cache", "redis:7-alpine", "Up 18 days", "6379"],
];
export const processes = [
  ["1256", "node", "18.4", "6.2", "node server.js"],
  ["863", "www-data", "8.6", "2.4", "nginx: worker process"],
  ["1721", "postgres", "4.2", "8.1", "postgres: checkpointer"],
  ["1084", "redis", "2.1", "1.5", "redis-server *:6379"],
  ["2130", "ops", "0.5", "0.2", "htop"],
];
export const accessLog = [
  ["14:32:01", "GET", "/api/v1/users", "200", "12ms"],
  ["14:32:02", "POST", "/api/v1/orders", "201", "38ms"],
  ["14:32:03", "GET", "/health", "200", "2ms"],
  ["14:32:05", "GET", "/api/v1/products", "200", "18ms"],
  ["14:32:06", "GET", "/favicon.ico", "404", "3ms"],
  ["14:32:08", "GET", "/api/v1/orders/42", "200", "24ms"],
];
export const shortPath = (host: Host, path: string) => path.replace(/^~/, home(host));
function execute(host: Host, session: Session, files: Files, raw: string) {
  const command = raw.trim();
  const parts = command.split(/\s+/);
  let cwd = session.cwd;
  const local = host.id === "local";
  let output = "";
  let error = false;
  const disk = host.disk;
  const memory = ((host.memory * 8) / 100).toFixed(1);
  const fail = (message: string) => {
    output = message;
    error = true;
  };
  switch (parts[0]) {
    case "fastfetch":
    case "neofetch":
      output = systems[host.os] + " · " + hostname(host);
      break;
    case "help":
      output =
        "可体验的命令\n" +
        commands.join("   ") +
        "\n↑ ↓ 命令历史    Tab 补全    Ctrl + L 清屏    ? 向 AI 提问\n当前为本地模拟环境，不会执行真实命令。";
      break;
    case "history":
      output = session.history.map((cmd, index) => String(index + 1).padStart(4) + "  " + cmd).join("\n");
      break;
    case "pwd":
      output = shortPath(host, cwd);
      break;
    case "ls":
    case "ll": {
      const filesHere = listFiles(files, host.id, cwd);
      output =
        filesHere
          .map(
            (f) =>
              (command.includes("-l") || command === "ll"
                ? (f.folder ? "drwxr-xr-x" : "-rw-r--r--") +
                  "  " +
                  host.user +
                  "  " +
                  f.size.padStart(9) +
                  "  "
                : "") +
              f.name +
              (f.folder ? "/" : ""),
          )
          .join(command.includes("-l") || command === "ll" ? "\n" : "   ") || "（空目录）";
      break;
    }
    case "cd": {
      const arg = (parts[1] || "~").replace(/\/$/, "").replace(home(host), "~");
      const dest =
        arg === ".." || arg === "~"
          ? "~"
          : arg === "."
            ? cwd
            : arg.startsWith("~/")
              ? arg
              : cwd + "/" + arg;
      if (dest === "~" || directories.some((dir) => "~/" + dir === dest)) cwd = dest;
      else fail("模拟目录不存在，可用 ls 查看当前目录。");
      break;
    }
    case "date":
      output = new Date().toLocaleString();
      break;
    case "whoami":
      output = host.user;
      break;
    case "hostname":
      output = hostname(host);
      break;
    case "uname":
      output =
        (local ? "Darwin " : "Linux ") +
        hostname(host) +
        (local ? " 24.3.0 arm64" : " 6.8.0-55-generic x86_64 GNU/Linux");
      break;
    case "uptime":
      output = "up 18 days, 6:32,  1 user,  load average: 0.18, 0.21, 0.12";
      break;
    case "df":
      output = `Filesystem      Size   Used  Avail  Use%  Mounted on
${local ? "/dev/disk1s1" : "/dev/vda1   "}    100G    ${disk}G    ${100 - disk}G   ${disk}%  /
tmpfs           4.0G     0B   4.0G    0%  /run`;
      break;
    case "free":
      output = `        total     used     available
Mem:    8.0Gi    ${memory}Gi     ${(8 - Number(memory)).toFixed(1)}Gi
Swap:   2.0Gi       0B        2.0Gi`;
      break;
    case "docker":
      if (parts[1] === "ps") output = containers.map((c) => c.join(" ")).join("\n");
      else if (parts[1] === "--version") output = "Docker version 27.5.1, build 9f9e405";
      else fail("可以试试 docker ps 或 docker --version。");
      break;
    case "tail":
      if (command.endsWith("access.log")) output = accessLog.map((row) => row.join(" ")).join("\n");
      else fail("可模拟 tail -n 6 ~/logs/access.log");
      break;
    case "htop":
      output = processes.map((row) => row.join(" ")).join("\n");
      break;
    case "top":
    case "ps":
      output =
        " PID    USER       %CPU   %MEM  COMMAND\n 821    nginx       6.2    2.1  nginx\n1350    deploy      5.8    3.7  node\n1501    redis       1.1    2.3  redis-server";
      break;
    case "nginx":
      if (parts[1] === "-t")
        output = "nginx: configuration file /etc/nginx/nginx.conf test is successful";
      else fail("可模拟 nginx -t");
      break;
    case "systemctl":
      if (command === "systemctl status nginx")
        output = "● nginx.service — HTTP server\n  Active: active (running)";
      else fail("仅支持模拟 systemctl status nginx");
      break;
    case "echo":
      output = command.slice(5);
      break;
    case "clear":
    case "":
      break;
    default:
      fail("演示环境暂未模拟这条命令。输入 help 查看示例。");
  }
  const entry: Entry = { cwd: session.cwd, command, output, error };
  const next: Session = {
    cwd,
    draft: "",
    history: command ? [...session.history, command].slice(-100) : session.history,
    entries: command === "clear" ? [] : [...session.entries, entry].slice(-100),
  };
  return { next, entry };
}
export function initial(host: Host, seedExamples = true): Session {
  let session: Session = { cwd: "~", history: [], entries: [], draft: "" };
  if (!seedExamples) return session;
  const seed: Record<string, string[]> = {
    web: ["fastfetch", "docker ps"],
    api: ["htop", "tail -n 6 ~/logs/access.log"],
    stage: ["uptime", "df -h", "free -h"],
    local: ["pwd", "ls -la"],
  };
  for (const command of seed[host.id] ?? ["fastfetch"]) {
    session = execute(host, session, {}, command).next;
  }
  return session;
}
export const startDemo = (commandLog: CommandLog = {}, seedSessions = true): Demo => ({
  commandLog,
  sessions: seedSessions ? Object.fromEntries(hosts.map((host) => [host.id, initial(host)])) : {},
  files: {},
  tasks: [],
  drafts: {},
});
export function transferPaths(host: Host, step: Extract<Step, { type: "file" }>) {
  return step.direction === "上传"
    ? { source: "local", dest: host.id }
    : { source: host.id, dest: "local" };
}
const reusableCommands = new Set(
  [...commands, "nginx -t", "docker --version", "systemctl status nginx"].filter(
    (c) => !["clear", "help", "history"].includes(c),
  ),
);
// Never persist arbitrary command arguments, user-supplied paths or command output.
// The complete command set is deliberately small in the offline prototype.
const completeCommands = new Set([
  ...commands,
  ...reusableCommands,
  "ll",
  "ls -l",
  "ls -a",
  "ls -lh",
  "ls -lah",
  "ls -al",
  "neofetch",
  "df",
  "free",
  "ps",
  "ps aux",
  "uname",
  "uname -r",
  "docker ps -a",
  "git status",
  "cd",
  "cd ~",
  "cd .",
  ...directories.flatMap((dir) => ["cd " + dir, "cd ~/" + dir]),
]);
const familiarPrograms = new Set([
  ...Array.from(completeCommands, (c) => c.split(" ")[0]),
  "echo",
  "printf",
  "cat",
  "ssh",
  "scp",
  "sftp",
  "curl",
  "wget",
  "npm",
  "python",
  "python3",
  "java",
  "mysql",
  "psql",
  "sudo",
  "export",
  "env",
  "grep",
  "find",
  "mkdir",
  "touch",
  "rm",
  "cp",
  "mv",
]);
export function safeCommand(input: string) {
  const normalized = input.trim().replace(/\s+/g, " ");
  if (completeCommands.has(normalized)) return normalized;
  const program = normalized.split(" ")[0];
  return familiarPrograms.has(program) ? program + " …" : "…";
}

export function runSteps(
  state: Demo,
  host: Host,
  steps: Step[],
  bookName?: string,
  sessionId = host.id,
  source: "manual" | "assistant" = "manual",
): Demo {
  let files = state.files;
  let session = state.sessions[sessionId] ?? initial(host);
  let failed = false;
  const details: string[] = [];
  const records: CommandRecord[] = [];

  for (const step of steps) {
    if (step.type === "command") {
      const { next, entry } = execute(host, session, files, step.command);
      session = next;
      failed = !!entry.error;
      if (entry.command)
        records.push({
          session: sessionId,
          time: Date.now(),
          cwd: entry.cwd,
          command: safeCommand(entry.command),
          source: bookName ? "book" : source,
          failed,
        });
      details.push("$ " + entry.command + "\n" + entry.output);
    } else {
      const { source, dest } = transferPaths(host, step);
      const items = listFiles(files, dest, step.to);
      const existing = listFiles(files, source, step.from).find(
        (i) => !i.folder && i.name === step.item.name,
      );
      if (source === dest || !existing || items.some((i) => i.name === step.item.name)) {
        failed = true;
        details.push("模拟传输已停止。请确认来源存在、两端不同且目标无同名文件。");
      } else {
        files = { ...files, [key(dest, step.to)]: [...items, existing] };
        details.push(describe(step) + " · " + existing.size + " · 模拟完成");
      }
    }
    if (failed) break;
  }
  // Store only known, argument-safe fixtures as reusable steps. Never infer consent from a prompt.
  const step = steps[0];
  const reusable =
    !failed &&
    !bookName &&
    steps.length === 1 &&
    (step.type === "file" || reusableCommands.has(step.command))
      ? step
      : undefined;
  let drafts = state.drafts;
  const fromAssistant = source === "assistant" && !bookName;
  if (fromAssistant && reusable) {
    const previous = drafts[sessionId]?.steps ?? [];
    drafts = {
      ...drafts,
      [sessionId]: { host: host.id, session: sessionId, steps: [...previous, reusable] },
    };
  }
  const task: Task = {
    id: (state.tasks[0]?.id ?? 0) + 1,
    host: host.id,
    session: sessionId,
    time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
    label: bookName ?? describe(steps[0]),
    kind: bookName ? "手册" : steps[0].type === "file" ? "传输" : "命令",
    details,
    failed,
    reusable,
    fromAssistant,
  };
  return {
    files,
    sessions:
      bookName || step.type === "command" ? { ...state.sessions, [sessionId]: session } : state.sessions,
    drafts,
    tasks: [task, ...state.tasks].slice(0, 100),
    commandLog: records.length
      ? {
          ...state.commandLog,
          [host.id]: [...records.reverse(), ...(state.commandLog[host.id] ?? [])].slice(0, historyLimit),
        }
      : state.commandLog,
  };
}
