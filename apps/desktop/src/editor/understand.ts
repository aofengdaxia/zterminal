export type Format = "INI" | "CONF" | "Nginx" | "Markdown" | "HTML" | "JSON" | "YAML" | "TOML" | "Shell" | "Text";

export function detect(name: string, text: string): Format {
  switch (name.split(".").pop()?.toLowerCase()) {
    case "sh":
      return "Shell";
    case "ini":
    case "properties":
      return "INI";
    case "conf":
    case "config":
      if (
        /nginx\.conf$/i.test(name) ||
        /^\s*(?:(?:http|server|events|upstream\s+\S+)\s*\{|(?:server_name|proxy_pass|client_max_body_size|worker_connections)\s+\S+)/m.test(
          text,
        )
      )
        return "Nginx";
      return /^\s*\[[^\]]+\]\s*$/m.test(text) ? "INI" : "CONF";
    case "md":
    case "markdown":
      return "Markdown";
    case "html":
    case "htm":
      return "HTML";
    case "json":
      return "JSON";
    case "yml":
    case "yaml":
      return "YAML";
    case "toml":
      return "TOML";
    default:
      return "Text";
  }
}

const directives: Record<string, string> = {
  listen: "监听地址和端口。修改前确认端口未被占用，安全组也允许访问。",
  server_name: "匹配请求的主机名，决定请求落在哪个虚拟主机。",
  server: "虚拟主机配置块，通常按监听端口和主机名匹配。在 upstream 中则表示一个后端节点。",
  location: "按 URI 匹配一组请求。更具体的规则可能覆盖上层配置。",
  http: "HTTP 服务的公共配置，内部的 server 和 location 可覆盖部分指令。",
  upstream: "定义一组后端节点，供反向代理按名称引用。",
  root: "静态文件根目录，通常拼接请求 URI 得到文件路径。",
  alias: "将匹配的路径前缀替换为文件系统路径，留意结尾的斜杠。",
  include: "在此位置引入其他配置。本次没有读取被引用的文件。",
  proxy_pass: "将请求转发给后端。地址后是否带 URI 会影响转发时的路径。",
  proxy_set_header: "设置发送给后端的请求头，常用于传递原始主机名或客户端地址。",
  proxy_read_timeout: "从上游连续两次读取之间允许等待的时间，超时可能导致 504。",
  client_max_body_size: "请求体大小上限。超过上限通常返回 413。上传还受后端和应用自身限制。",
  ssl_certificate: "指定 TLS 证书链文件。这里只解读指令，不读取证书。",
  gzip: "控制响应压缩。压缩能减少传输量，也会消耗 CPU。",
  worker_processes: "工作进程数量，auto 表示由服务探测可用核心数。",
  worker_connections: "单个工作进程的连接上限，包含连接后端的开销。",
  access_log: "记录访问请求。日志量过大时要考虑轮转和磁盘容量。",
  error_log: "指定错误日志位置及记录级别。",
  memory_limit: "单个 PHP 脚本可分配的内存上限。并发进程会分别占用内存，-1 表示不限制。",
  max_execution_time: "PHP 脚本的执行时间限制，单位为秒。网关仍可能提前超时。",
  max_input_time: "PHP 解析请求输入数据所允许的时间，单位为秒。",
  upload_max_filesize: "单个上传文件的大小上限。post_max_size 还需容纳表单和其他文件。",
  post_max_size: "整个 POST 请求的数据上限，通常应大于 upload_max_filesize。",
  display_errors: "控制 PHP 是否把错误直接输出给用户。生产环境开启可能泄露内部信息。",
  file_uploads: "控制 PHP 是否允许通过 HTTP 上传文件。",
  "date.timezone": "PHP 日期和时间函数使用的默认时区。",
  port: "服务端口，需与客户端和网络访问规则一致。",
  "bind-address": "限制数据库监听的网卡地址。绑定所有接口会扩大网络暴露范围。",
  max_connections: "并发连接上限，需要同时考虑内存和文件描述符。",
  host: "指定目标主机或监听地址，具体作用取决于所在服务和配置段。",
  execstart: "systemd 启动服务时调用的程序和参数。",
  restart: "在服务退出时决定是否重启以及哪些退出原因会触发重启。",
};

const tags: Record<string, string> = {
  html: "页面的根元素，lang 指定文档语言。",
  head: "页面元数据，包括标题、编码和资源声明。",
  body: "页面的可见内容区域。",
  title: "浏览器标签或书签中的页面标题。",
  a: "超链接。预览只显示文字，不会打开地址。",
  img: "图片引用。安全预览只展示替代文字。",
  script: "可执行脚本，安全预览不会运行。",
  style: "页面样式声明，安全预览忽略自定义样式。",
  link: "外部资源引用，预览不会联网加载。",
  form: "收集并提交输入，安全预览禁止交互。",
  div: "通用块级容器，用于组织页面区块。",
  p: "一个文本段落。",
  meta: "描述文档编码、视口或其他元数据。",
  main: "页面主要内容。",
  nav: "导航链接区域。",
  section: "按主题划分的文档区块。",
  table: "表格，用行和单元格组织信息。",
};

export function describe(format: Format, fragment: string): string {
  const lines = fragment
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!lines.length) return "当前没有文字。可以先选择一段内容再解读。";
  if (format === "Shell") {
    // Describe visible syntax only. No expansion, sourcing or execution.
    const facts: string[] = [];
    if (lines[0].startsWith("#!")) facts.push("首行指定了脚本解释器 " + lines[0].slice(2).trim() + "。");
    const code = lines.filter((line) => !line.startsWith("#"));
    if (!code.length) return facts[0] ?? "这是 Shell 注释，用于说明脚本。";
    if (code.some((s) => /^set\s+-/.test(s))) facts.push("set 设置 Shell 的运行选项，可能改变出错时的处理方式。");
    if (code.some((s) => /^(?:export\s+)?[a-zA-Z_]\w*=/.test(s))) facts.push("包含变量赋值，export 会把变量传给子进程。");
    if (code.some((s) => /^(?:if|elif|case)\s/.test(s))) facts.push("按条件选择执行的分支。");
    if (code.some((s) => /^(?:for|until|while)\s/.test(s))) facts.push("包含循环，可能重复执行同一组命令。");
    return (facts.join("\n") || "Shell 脚本片段，共 " + code.length + " 行非注释内容。") + "\n编辑和保存不会执行脚本。";
  }
  if (format === "Markdown") {
    const titles = lines.filter((s) => /^#{1,6}\s/.test(s));
    if (lines.length > 1) {
      const list = lines.filter((s) => /^(?:[-*+]|\d+\.)\s/.test(s)).length;
      return (
        [
          titles.length
            ? "章节顺序为 " +
              titles
                .slice(0, 5)
                .map((s) => s.replace(/^#+\s/, ""))
                .join(" → ")
            : "",
          list ? "包含 " + list + " 个列表项" : "",
          lines.some((s) => s.startsWith("```")) ? "围栏中的代码仅用于展示" : "",
          "可切换预览检查排版",
        ]
          .filter(Boolean)
          .join("。") + "。"
      );
    }
    const line = lines[0];
    if (titles.length) return "这是 " + line.match(/^#+/)![0].length + " 级标题，用于划分文档层次。";
    if (/^>\s/.test(line)) return "引用块，用于强调说明或引用原文。";
    if (/^```/.test(line)) return "代码块围栏，开头的语言名用于语法标注。";
    if (/^[-*+]\s\[[ xX]\]/.test(line)) return "任务列表项，方括号中的 x 表示已完成。";
    if (/^(?:[-*+]|\d+\.)\s/.test(line)) return "列表项，缩进可建立子层级。";
    if (/\]\(/.test(line)) return "方括号内是显示文字或图片说明，圆括号内是目标地址。预览不会访问地址。";
    return "Markdown 正文。空行分隔段落，双星号加粗，反引号标记行内代码。";
  }
  if (format === "HTML") {
    const names = [...new Set([...fragment.matchAll(/<([a-z]\w*)\b/gi)].map((m) => m[1].toLowerCase()))];
    if (!names.length)
      return /<\//.test(fragment) ? "结束标签关闭相应的元素。" : "文档中的文字或声明。可切换安全预览查看正文。";
    const facts = names
      .slice(0, 6)
      .map(
        (name) =>
          "<" +
          name +
          "> " +
          (Object.hasOwn(tags, name) ? tags[name] : /^h[1-6]$/.test(name) ? name[1] + " 级标题。" : "页面元素。"),
      );
    return (
      facts.join("\n") + (names.length > 6 ? "\n另有 " + (names.length - 6) + " 种元素，可选中后单独解读。" : "")
    );
  }
  if (format === "JSON") {
    try {
      const value = JSON.parse(fragment);
      if (Array.isArray(value)) return "JSON 数组，包含 " + value.length + " 项。";
      if (value && typeof value === "object")
        return "JSON 对象。首层字段有 " + (Object.keys(value).slice(0, 8).join("、") || "0 个") + "。";
      return "一个独立的 JSON 值。";
    } catch {
      return "这段内容不是完整的 JSON 值。如果选中的是整个文件，请检查引号、括号和末尾逗号。";
    }
  }
  if (format === "Text") return "所选文字包含 " + lines.length + " 个非空行。";
  const entries = lines.filter((line) => !/^[#;]/.test(line));
  if (!entries.length) return "这是注释，通常用于说明配置或临时停用某个选项。";
  const facts: string[] = [];
  const keys = new Set<string>();
  for (const line of entries) {
    const group = line.match(/^\[([^\]]+)\]/);
    if (group) {
      if (entries.length === 1) return "配置段 " + group[1] + "，后续键值归入这一段，直到下一个段名。";
      continue;
    }
    const match = line.match(/^([\w.-]+)(?:\s*[:=]\s*|\s+)(.*)/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2]
      .replace(/(?:[;#].*|\s*\{)\s*$/, "")
      .trim()
      .slice(0, 64);
    if (keys.has(key)) continue;
    keys.add(key);
    if (Object.hasOwn(directives, key) && facts.length < 5)
      facts.push(match[1] + (value ? " " + value : "") + "  ·  " + directives[key]);
    else if (entries.length === 1)
      return match[1] + " 的当前值为 " + (value || "空") + "。具体作用取决于读取它的程序。";
  }
  const intro =
    entries.length > 1
      ? (format === "Nginx" ? "Nginx 配置" : format + " 配置") +
        "，识别出 " +
        keys.size +
        " 种配置项。以下仅依据当前片段。"
      : "";
  if (!facts.length && keys.size) facts.push("可见字段有 " + [...keys].slice(0, 8).join("、") + "。");
  return [intro, ...facts].filter(Boolean).join("\n") || "这里是配置结构或分隔符，请选中完整配置项再解读。";
}

// Resolve a small contiguous scope locally. If a setting is repeated across
// virtual hosts or sections, let the user choose rather than guessing a target.
export function locateSettings(format: Format, text: string, question: string) {
  if (!["INI", "Nginx", "CONF", "TOML", "YAML", "JSON"].includes(format) || !question.trim()) return;
  const terms = new Set(question.toLowerCase().match(/[a-z][a-z0-9_.-]{2,}/g));
  const topics: [RegExp, string[]][] = [
    [/上传|请求体|413/, ["client_max_body_size", "upload_max_filesize", "post_max_size"]],
    [/内存/, ["memory_limit"]],
    [/超时/, ["proxy_read_timeout", "max_execution_time"]],
    [/端口|监听/, ["listen", "port"]],
    [/域名/, ["server_name"]],
    [/时区/, ["date.timezone"]],
    [/反向代理|转发/, ["proxy_pass"]],
    [/进程数/, ["worker_processes"]],
    [/压缩/, ["gzip"]],
  ];
  topics.forEach(([pattern, keys]) => {
    if (pattern.test(question)) keys.forEach((key) => terms.add(key));
  });
  if (!terms.size) return;
  const hits = new Set<string>();
  let from = -1,
    to = 0,
    firstLine = 0,
    lastLine = 0,
    pos = 0;
  const lines = text.split("\n");
  for (const [idx, line] of lines.entries()) {
    const key = line.match(/^\s*["']?([\w.-]+)["']?(?:\s*[:=]|\s+)/)?.[1].toLowerCase();
    if (key && terms.has(key)) {
      if (hits.has(key)) return;
      hits.add(key);
      if (from < 0) {
        from = pos;
        firstLine = idx + 1;
      }
      lastLine = idx + 1;
      to = pos + line.length;
    }
    pos += line.length + 1;
  }
  if (from < 0 || lastLine - firstLine > 20 || new TextEncoder().encode(text.slice(from, to)).length > 6144) return;
  return { from, to, firstLine, lastLine };
}

export type Selection = { from: number; to: number };
export type Suggestion = { answer: string; before: string | null; after: string | null };

export function replacement(text: string, scope: Selection, reply: Suggestion) {
  const { before, after } = reply;
  if (before === null && after === null) return;
  if (!before?.trim() || typeof after !== "string" || after === before) throw "editor_reply";
  const excerpt = text.slice(scope.from, scope.to);
  const index = excerpt.indexOf(before);
  if (index < 0 || excerpt.lastIndexOf(before) !== index) throw "editor_reply";
  const from = scope.from + index;
  return text.slice(0, from) + after + text.slice(from + before.length);
}
