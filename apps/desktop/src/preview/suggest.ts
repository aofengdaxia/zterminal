import { systems, type Host, type Book, type Session, type Reply } from "./model";

export function suggest(question: string, host: Host, session: Session, books: Book[]): Reply {
  const last = session.history.at(-1) ?? "";
  const q = question.toLowerCase();
  const answer = (text: string, command?: string) => ({ text, command });
  const book = books.find((b) => q.includes(b.name.toLowerCase()));
  if (book || /手册|上次|教程|巡检/.test(q)) {
    const match =
      book ??
      books.find((b) =>
        /docker|容器/.test(q)
          ? b.id === "docker"
          : /nginx/.test(q)
            ? b.id === "nginx"
            : b.id === "health",
      );
    return {
      text: "找到一份可复用的手册。请先查看步骤和目标主机，再决定是否模拟运行。",
      book: match,
    };
  }
  if (
    /解释|意思|上[一]?条|什么用|作用|含义|干嘛|干什么|\b(explain|meaning|what does|what is)\b/.test(q)
  ) {
    const cmd =
      question
        .match(/docker ps|df -h|ls -la|free -h|pwd|fastfetch|uptime|htop|whoami|hostname|ls\b/i)?.[0]
        .toLowerCase() ||
      (!q.includes("上一条") && session.reply?.command) ||
      last;
    const meanings: Record<string, string> = {
      htop: "交互式查看 CPU、内存和进程。这里用静态快照模拟，实际运行时按 q 可退出。",
      whoami: "显示当前执行命令的用户名。",
      hostname: "显示当前主机名。",
      ls: "列出当前目录下的文件和子目录。",
      "tail -n 6 ~/logs/access.log":
        "查看访问日志末尾 6 行，不会修改文件。加上 -f 可以持续跟踪新增日志。",
      "docker ps":
        "列出正在运行的 Docker 容器，包括名称、镜像、运行状态和端口。加上 -a 还可以查看已停止的容器。",
      "df -h": "以易读单位显示各文件系统的容量、已用空间、可用空间与挂载点。",
      "free -h": "以易读单位查看内存和交换空间。",
      fastfetch: "汇总系统、内核、运行时间和硬件信息。",
      pwd: "显示当前工作目录。",
      uptime: "查看开机时长和最近 1、5、15 分钟的平均负载。",
      "ls -la": "以详细格式列出当前目录下的文件，包括隐藏文件。",
    };
    return answer(
      cmd
        ? "「" + cmd + "」" + (meanings[cmd] ?? " 暂时没有这条命令的模拟解释，可以试试 df -h。")
        : "当前会话还没有历史命令。",
    );
  }
  if (/日志|access.log|logs?\b/.test(q))
    return answer("可以查看最近 6 条访问记录，关注响应状态码和耗时。", "tail -n 6 ~/logs/access.log");
  if (/磁盘|存储|空间|硬盘|disk|df/.test(q))
    return answer(
      "示例主机的根分区已使用 " +
        host.disk +
        "%，还剩 " +
        (100 - host.disk) +
        " GB。可以用下面的只读命令查看各挂载点。",
      "df -h",
    );
  if (/容器|docker|containers?/.test(q))
    return answer("可以先列出正在运行的容器，检查镜像版本、状态和端口。", "docker ps");
  if (/内存|memory/.test(q))
    return answer("模拟内存占用为 " + host.memory + "%。可以用下面的命令检查可用内存。", "free -h");
  if (/负载|进程|cpu|process/.test(q))
    return answer("查看当前占用 CPU 和内存较高的进程。这里展示的是模拟快照。", "top");
  if (/nginx/.test(q)) return answer("先校验 Nginx 配置文件，暂不重载服务。", "nginx -t");
  if (/文件|目录|\bls\b|files?/.test(q)) return answer("列出当前目录的详细内容和隐藏文件。", "ls -la");
  if (/环境|状态|服务器|主机|系统|配置|server|system/.test(q))
    return answer(
      "示例主机 " +
        host.name +
        " 使用 " +
        systems[host.os] +
        "，内存 8 GiB，当前 CPU 占用 " +
        host.cpu +
        "%。可用以下命令查看完整概览。",
      "fastfetch",
    );
  return answer(
    "这里是本地模拟助手。你可以问我磁盘、内存、容器和 Nginx 的情况，或输入“运行服务器健康巡检”体验操作手册。",
  );
}
