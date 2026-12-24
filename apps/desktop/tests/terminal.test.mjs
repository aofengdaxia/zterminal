import assert from "node:assert/strict";
import test from "node:test";
import { inlineReply, singleLine } from "../src/inlineReply.ts";
import { emptyPrompt, questionDraft } from "../src/echoPrompt.ts";
import { describeCommand, parseExitCode, summarize, platform } from "../src/terminalContext.ts";
import { statusSpans } from "../src/outputColors.ts";
import { shellTokens } from "../src/preview/shellSyntax.ts";

import { scriptExcerpt, excerpt, privateText, trackOutput, questionForExplanation, suggestionOrigin } from "../src/explainOutput.ts";
import { candidate } from "../src/bashPrompt.ts";
import { shellForAgent } from "../src/owner.ts";

test("accept signed native exit codes only for PowerShell", () => {
  for (const code of [0, 1, 42, 127, 255]) {
    for (const powershell of [false, true]) assert.equal(parseExitCode(String(code), powershell), code);
  }
  for (const code of [-2147483648, -1073741819, 3010, 2147483647]) {
    assert.equal(parseExitCode(String(code), true), code);
    assert.equal(parseExitCode(String(code), false), undefined);
  }
  for (const value of ["", "NaN", "3.0", "0x20", "1e2", "2147483648", "-2147483649", " ", "123a"])
    assert.equal(parseExitCode(value, true), undefined);
});

test("only single-line prompt candidates and conservative argument previews reach history", () => {
  for (const text of ["", " pwd", "\tpwd", "ls\npwd", "echo\u001b[2J", "ls /\u202espoof"])
    assert.equal(candidate(text), undefined);
  for (const text of [
    "echo private", "read -rs value", "curl --header X", "cat /tmp/.env",
    "ls /tmp/credentials", "mysql -pvalue", "export A=abc", "sudo -S",
    "cat /tmp/token", "ssh host", "ls /" + "a".repeat(512),
  ]) assert.equal(candidate(text), text.split(" ")[0] + " …");
  assert.equal(candidate("ls -lah ./项目"), "ls -lah ./项目");
  assert.equal(candidate("pwd"), "pwd");
});

test("local shell labels reflect supported desktop WebViews", () => {
  assert.equal(shellForAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "PowerShell");
  assert.equal(shellForAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X)"), "zsh");
  assert.equal(shellForAgent("Mozilla/5.0 (X11; Linux x86_64)"), "Bash");
  assert.equal(shellForAgent("other"), undefined);
});

test("inline AI starts locally at a visible empty prompt, including single Han commits and pasted questions", () => {
  function prompt(row, overrides = {}) {
    const line = { getCell: x => ({ getChars: () => row[x], getWidth: () => 1, isInvisible: () => false }) };
    return { cols: 60, buffer: { active: {
      type: "normal", baseY: 0, cursorY: 0, viewportY: 0, cursorX: row.length, getLine: () => line, ...overrides,
    } } };
  }
  const mac = prompt("dev@mac ~ % ");
  assert.equal(questionDraft(mac, "看"), "看");
  assert.equal(questionDraft(mac, "？"), "");
  assert.equal(questionDraft(mac, "? explain df -h"), "explain df -h");
  assert.equal(questionDraft(prompt("root@vm:~# "), "\x1b[200~? 看\r\n磁盘\x1b[201~"), "看 磁盘");
  const memory = "占用了多少内存";
  for (const prefix of [" ", "   ", "\t", "\u3000", "\u00a0"]) {
    assert.equal(questionDraft(mac, prefix + memory), memory);
    assert.equal(questionDraft(mac, "\x1b[200~" + prefix + memory + "\x1b[201~"), memory);
    assert.equal(questionDraft(mac, prefix + "cd 中文"), undefined);
    assert.equal(questionDraft(mac, prefix + "./工具"), undefined);
  }
  assert.equal(questionDraft(prompt("dev@mac ~ %  "), "占"), "占");
  assert.equal(questionDraft(prompt("dev@mac ~ %  "), "？"), "");
  assert.equal(questionDraft(prompt("$   "), " " + memory), memory);
  assert.ok(emptyPrompt(prompt("$   ")));
  assert.ok(!emptyPrompt(prompt("$ ", { cursorX: 4 })));
  assert.ok(!emptyPrompt(prompt("$ \u3000")));
  for (const input of ["ls", " ", "q", "cd 中文", "./项目", "\x1b[A", "\r"])
    assert.equal(questionDraft(mac, input), undefined);
  for (const term of [prompt("$ echo "), prompt("$   echo "), prompt("$ ls", { cursorX: 2 }), prompt("Password: "),
    prompt("密码 # "), prompt("$ ", { type: "alternate" }), prompt("$ ", { baseY: 1 })]) {
    assert.equal(questionDraft(term, "?"), undefined);
    assert.equal(questionDraft(term, "看"), undefined);
  }
});

test("one editable suggestion or just an explanation, including compatible single fences", () => {
  const result = { text: "展示挂载点。", command: "df -h | head" };
  assert.deepEqual(inlineReply(JSON.stringify(result)), result);
  assert.deepEqual(inlineReply("\x60\x60\x60json\n" + JSON.stringify(result) + "\n\x60\x60\x60"), result);
  assert.deepEqual(inlineReply("展示挂载点。\n\x60\x60\x60sh\ndf -h | head\n\x60\x60\x60"), result);
  assert.deepEqual(inlineReply('{"command":null,"text":"解释。"}'), { text: "解释。" });
  assert.deepEqual(inlineReply("df -h"), { text: "df -h" });
  assert.ok(singleLine("printf '%s; %s' 'x&&y' \"|\""));
  assert.ok(singleLine("ls -al 2>&1 | head -n 5"));
});

test("a missing closing fence can display only a complete plain answer, never a suggestion", () => {
  const prefix = "```json\n";
  assert.deepEqual(inlineReply(prefix + '{"text":"120 GiB"}'), {text:"120 GiB"});
  for (const body of ['{"text":"120 GiB"', '{"text":"查磁盘","command":"df"}',
    '{"text":"汇总","script":"df -h\\nuname"}','{"command":"pwd"}','{"text":"说明"}\npwd']) {
    assert.deepEqual(inlineReply(prefix+body),inlineReply("{"));
  }
});

test("ambiguous, multiline, hidden or chained model output has no fill action", () => {
  for (const command of ["df -h\npwd", "df\x00", "ls\r", "echo a\u202e", "pwd\u2028id", "ls\x1b[201~",
    "ls ; pwd", "ls && pwd", "ls || pwd", "ls &", "ls | ", "echo 'missing", "echo \\", "x".repeat(1025)]) {
    assert.equal(singleLine(command), false);
    assert.equal(inlineReply(JSON.stringify({ text: "示例", command })).command, undefined);
  }
  for (const bad of ['{"text":"示例","command":["a","b"]}', '{"text":"","command":"ls","steps":[]}', '{',
    '[{"command":"df"},{"command":"ls"}]', "\x60\x60\x60sh\nls\npwd\n\x60\x60\x60",
    "\x60\x60\x60sh\nls\n\x60\x60\x60\n\x60\x60\x60sh\npwd\n\x60\x60\x60"])
    assert.deepEqual(inlineReply(bad), inlineReply("{"));
});

test("only an explicit bounded script with a plan opens a separate review", () => {
  const text = "逐个统计。";
  const script = "set -euo pipefail\nfor f in a b; do\n\techo \"$f\"\ndone\n";
  assert.deepEqual(inlineReply(JSON.stringify({text, script:script.replaceAll("\n","\r\n"), command:null})), {text, script});
  assert.deepEqual(inlineReply(JSON.stringify({text, script:null, command:"pwd"})), {text, command:"pwd"});
  const denied = inlineReply("{");
  for (const item of [
    {text, command:"ls", script}, {text, command:script}, {text, script, followUp:true},
    {text:"", script}, {text, script, shell:"zsh"}, {text, script:[script]}, {text, script, cwd:"/"},
    ...["", " \t\n", "a\0b", "a\rb", "a\u202eb", "a\u2029b", "a\u200bb", "a\x1bb", "三".repeat(8193)].map(script=>({text,script})),
  ]) assert.deepEqual(inlineReply(JSON.stringify(item)), denied);
  assert.deepEqual(inlineReply(JSON.stringify({text,script}).slice(0,-1)),denied);
  assert.deepEqual(inlineReply("```sh\n"+script+"```"),denied);
});

test("compatible providers need a plan and one complete multiline block for the current interpreter", () => {
  const text = "只读检查两个目录。";
  const script = 'for p in /etc /var; do\n  ls -ld "$p"\ndone\n';
  const reply = text + "\n\n```bash\n" + script + "```";
  assert.deepEqual(inlineReply(reply.replaceAll("\n", "\r\n"), "bash"), { text, script });
  const win = "foreach ($i in 1..3) {\n  Write-Output $i\n}\n";
  assert.deepEqual(inlineReply(text + "\n```PowerShell\n"+win+"```", "powershell"), {text, script:win});
  const denied = inlineReply("{");
  for (const bad of [reply.slice(0,-1), reply+"\nthen reboot", reply+reply,
    reply.replace(text,""), reply.replace("bash","python"), reply.replace("bash","pwsh"),
    reply.replace("ls","\x1bls"), reply.replace(text, "hidden\u202e")]) {
    assert.deepEqual(inlineReply(bad, "bash"), denied);
  }
  assert.deepEqual(inlineReply(reply, "powershell"), denied);
  assert.deepEqual(inlineReply(reply), denied);
});

test("script summaries check both source and full output before sending a small tail", () => {
  const src = "set -euo pipefail\nfor i in 1 2; do echo \"$i\"; done";
  const long = Array.from({length:160}, (_,i)=>"value "+i).join("\n");
  const result=scriptExcerpt(src, long, false);
  assert.equal(result.sample, "tail");
  assert.equal(result.text.split("\n").length,80);
  assert.ok(result.text.endsWith("value 159"));
  assert.equal(scriptExcerpt(src, "", false).sample, "silent");
  for (const [body,out,truncated] of [
    [src, "password=fixture-value\n" + long, false], [src, "\x1b[8mhidden", false],
    [src, long, true], [src, "文".repeat(3000), false],
    ["set\necho ok", "result", false],["cat .env\npwd","result",false],
    ["curl -H 'Authorization: Bearer x' example.test","ok",false]
  ]) assert.equal(scriptExcerpt(body,out,truncated).text, undefined);
  assert.doesNotMatch(scriptExcerpt(src,"/home/tester/dir 10.0.0.1",false).text,/tester|10\.0\.0\.1/);
});

test("diagnostics use only coarse environment fields, known tools, option categories and numeric facts", () => {
  assert.equal(platform(["ubuntu", "22.04", "aarch64", "bash", "5.1"]), "ubuntu 22.04 · aarch64 · bash 5.1");
  assert.equal(platform(["private", "host", "private", "bash", "4.4"]), "Linux · bash 4.4");
  assert.equal(platform(["macos", "14", "x86_64", "bad", "5.9"]), undefined);
  assert.equal(platform(["linux", "0", "x86_64", "bash", "5.1", "bad"]), undefined);
  assert.equal(describeCommand("systemctl status nginx"), "systemctl status nginx");
  assert.equal(describeCommand("ssh demo@example.com -p 12345"), "ssh … -p …");
  assert.equal(describeCommand("doker ps"), "疑似拼写有误，可能想用 docker ps");
  assert.equal(describeCommand("ls /Users/somebody/projects"), "ls …");
  const detail = summarize(describeCommand("ls ~/tmp/file.txt"), 1, "private-text: permission denied:/home/path", false);
  assert.match(detail, /权限不足/);
  assert.doesNotMatch(detail, /path|home|private|txt/);
  assert.match(summarize("df -h", 0, "dev-private 10G 93% /private", true), /使用率 93%/);
  assert.equal(summarize("df -h", 0, "", false), undefined);
  assert.equal(summarize("grep …", 1, "", false), undefined);
  assert.equal(summarize("docker ps", 130, "", true), undefined);
  for (const secret of [" sudo docker ps", "env", "echo demo", "cat ~/.ssh/id_rsa", "ssh -i any.pem demo",
    "ls .env", "curl -H 'Authorization: Bearer fixture'", "export TOKEN=example", "cat /etc/shadow", "ls ab\ncd"])
    assert.equal(describeCommand(secret), undefined);
});

test("missing programs use a category and cannot inject arguments or terminal output", () => {
  for (const input of ["fixture-tool2 --flag private-option", "占用了多少内存", "Q"]) {
    const program = describeCommand(input);
    assert.equal(program, "未识别的程序");
    assert.equal(summarize(program, 0, "command not found", false), undefined);
    assert.equal(summarize(program, 1, "command not found", false), undefined);
    const summary = summarize(program, 127, "zsh: command not found: private-output", false);
    assert.match(summary, /127.*未找到命令/);
    assert.doesNotMatch(summary, /fixture|private|占用了多少内存/);
  }
  for (const secret of ["密码占用了多少内存", "demo --token secret", "密钥", "cat ~/.ssh/key"]) {
    assert.equal(describeCommand(secret), undefined);
  }
});

test("only an explicitly requested result can continue the current step", () => {
  assert.deepEqual(inlineReply('{"text":"检查","command":"df -h","followUp":true}'),
    { text: "检查", command: "df -h", followUp: true });
  assert.deepEqual(inlineReply('{"text":"哪个服务？","command":null,"followUp":true}'), { text: "哪个服务？" });
  for (const command of ["echo $(date)", "echo \x60date\x60", 'echo "$(date)"'])
    assert.equal(singleLine(command), false);
  assert.equal(singleLine("echo '$(date)'"), true);
});

test("highlight tokens cover nested commands, addresses, ports, globs, units and output without coloring a prompt as a log", () => {
  const line = "docker compose -f ./config.yml ps --all; curl -m 20s localhost:8080 *.log";
  const tokens = shellTokens(line);
  assert.equal(tokens.map(t => t.text).join(""), line);
  for (const [kind, text] of [["subcommand", "ps"], ["path", "./config.yml"], ["pattern", "*.log"],
    ["address", "localhost"], ["port", "8080"], ["unit", "20s"]])
    assert.ok(tokens.some(t => t.kind === kind && t.text === text), kind);
  const text = "文件 09:00:00 ERROR 127.0.0.1:8080 已用 91%";
  const found = statusSpans(text).map(s => text.slice(s.index, s.index + s.length));
  assert.deepEqual(found.sort(), ["09:00:00", "127.0.0.1:8080", "91%", "ERROR"]);
  assert.deepEqual(statusSpans("root@vm # echo ERROR"), []);
  assert.deepEqual(statusSpans("Password: ERROR"), []);
  assert.equal(statusSpans("OK ".repeat(100)).length, 12);
});

test("manual output explanation bounds the excerpt and masks identifiers", () => {
  const selected = excerpt("目录 /Users/demo/data\r\nuser@machine 192.0.2.123:22", true);
  assert.equal(selected.text, "目录 /Users/<用户>/data\n<账号> [IPv4_1]:22");
  assert.match(selected.note, /所选 2 行.*隐去/);
  assert.ok(excerpt("-".repeat(80) + "\nusage 91%", false).text);
  assert.equal(excerpt("Usage: 91%\n", false, true).text, "Usage: 91%");
  assert.equal(excerpt("ok\n".repeat(80), false).text.split("\n").length, 80);
  for (const value of ["  ", "a\n".repeat(81), "大".repeat(2050)]) assert.equal(excerpt(value, false).text, undefined);
});

test("IP-only results and selections can be answered locally without guessing an interface", () => {
  for (const ip of ["192.0.2.27", "2001:db8::1", "fe80::1%en0", "::ffff:192.0.2.4"]) {
    const result = excerpt(ip + "\r\n", false);
    assert.ok(result.localAnswer.includes(ip));
    assert.match(result.note, /本地解读/);
    assert.ok(!result.text.includes(ip));
  }
  const list = excerpt("192.0.2.9 192.0.2.10\n192.0.2.9", false);
  assert.equal(list.localAnswer, "IP 地址是 192.0.2.9、192.0.2.10。");
  assert.equal(excerpt("IP 地址： 192.0.2.3", true).localAnswer, "IPv4 地址是 192.0.2.3。");
  assert.equal(excerpt("192.0.2.3\nAPI_KEY=fixture", false).localAnswer, undefined);
  for (const value of ["999.0.0.1", "10:00:00", "std::io", "[IPv4_1]", "ERR 192.0.2.3"]) {
    assert.equal(excerpt(value, false).localAnswer, undefined);
  }
});

test("mixed terminal output keeps references distinct and resolves only this excerpt's addresses", () => {
  const result = excerpt("std::io 09:12:11 192.0.2.8:22 -> [2001:db8::42]:80\nretry 192.0.2.8", true);
  assert.equal(result.text, "std::io 09:12:11 [IPv4_2]:22 -> [[IPv6_1]]:80\nretry [IPv4_2]");
  assert.doesNotMatch(JSON.stringify(result), /192\.0\.2\.8|2001:db8/);
  assert.equal(result.restore("连接 [IPv4_2] 到 [IPv6_1]。"), "连接 192.0.2.8 到 2001:db8::42。");
  const other = excerpt("literal [IPv4_1], gateway 192.0.2.2", false);
  assert.equal(other.restore("[IPv4_1] [IPv4_2] [IPv6_1]"), "[IPv4_1] 192.0.2.2 [IPv6_1]");
  assert.equal(questionForExplanation("", "查询 fe80::42%en0"), "查询 <地址>");
});

test("possible credentials, invisible controls and private keys stop explanation before IPC", () => {
  for (const value of ["PASSWORD=fixture", "MYSQL_PWD=fixture", "API_KEY:example", "token = dummy", "Authorization: Bearer fixture",
    '  "client_secret": "fixture"', "Cookie: a=b", "x https://u:pw@example.invalid",
    "-----BEGIN OPENSSH PRIVATE KEY-----", "a".repeat(100), "test\u202ehidden", "\x1b[2J",
    "/Users/project/.ssh/config", "连接密码：fixture", "program --password test", "API Key: fixture"]) {
    assert.equal(privateText(value), true, value);
    assert.equal(excerpt("line one\n" + value, true).text, undefined, value);
  }
});

test("output markers survive valid reflow, never a lost command or alternate screen", () => {
  let parsed, resize, switched, selection, hidden = -1, wrapped = -1;
  const rows = ["earlier", "dev@host ~ % test"];
  const b = {
    type: "normal", baseY: 0, viewportY: 0,
    get cursorY() { return rows.length - 1; },
    get cursorX() { return rows.at(-1).length; },
    getLine: y => rows[y] === undefined ? undefined : ({
      isWrapped: y === wrapped,
      getCell: x => ({ isInvisible: () => hidden === y, getChars: () => rows[y][x], getWidth: () => 1 }),
      translateToString: () => rows[y],
    }),
  };
  const disposable = { dispose() {} };
  const output = trackOutput({
    cols: 80, buffer: { active: b, onBufferChange(fn) { switched = fn; return disposable; } },
    registerMarker: () => ({ line: b.cursorY, dispose() { this.isDisposed = true; } }),
    getSelectionPosition: () => selection,
    getSelection: () => "fixture",
    onWriteParsed(fn) { parsed = fn; return disposable; },
    onResize(fn) { resize = fn; return disposable; },
  });
  output.begin();
  rows.push("hidden continuation of command", "one", "two", "dev@host ~ % ");
  wrapped = 2;
  parsed();
  assert.equal(output.read().text, "one\ntwo");
  hidden = 3;
  assert.equal(output.read().text, undefined);
  hidden = -1;
  resize();
  assert.equal(output.read().text, "one\ntwo");
  hidden = 1;
  resize();
  hidden = -1;
  assert.equal(output.read().text, undefined);
  rows[5] += "df -h";
  output.begin();
  rows.push("new");
  output.event("C");
  rows.push("dev@host ~ % ");
  output.event("D");
  resize();
  assert.equal(output.read().text, "new");
  b.type = "alternate";
  switched();
  assert.equal(output.read().text, undefined);
  b.type = "normal";
  rows[7] += "printenv";
  output.begin();
  rows.push("unlabeled-secret", "dev@host ~ % ");
  parsed();
  assert.equal(output.read().text, undefined);
  rows.push("MYSQL_PWD=", "fixture");
  wrapped = rows.length - 1;
  selection = { start: { y: wrapped, x: 0 }, end: { y: wrapped, x: 7 } };
  assert.equal(output.read().text, undefined);
  rows[wrapped - 1] = "some label: ";
  assert.equal(output.read().text, "fixture");
  output.dispose();
});

test("only a bounded, filtered question and a known suggestion are linked", () => {
  const question = questionForExplanation("", "空间还剩多少？");
  const refined = questionForExplanation(question, "只看根目录");
  assert.equal(refined, "空间还剩多少？\n只看根目录");
  assert.equal(questionForExplanation(refined, "只看根目录"), refined);
  assert.equal(questionForExplanation(refined, "API_KEY=fixture"), "");
  assert.equal(questionForExplanation("", "查一下 /Users/name/a 和 192.0.2.34"), "查一下 /Users/<用户>/a 和 <地址>");
  assert.equal(questionForExplanation("", "大".repeat(350)), "");
  assert.equal(suggestionOrigin(undefined, refined, "ls"), undefined);
  assert.equal(suggestionOrigin("v1", refined, "echo token=fixture"), undefined);
  assert.deepEqual(suggestionOrigin("v1", refined, "df -h /"), {
    revision: "v1", question: refined, command: "df -h /",
  });
});

function resultFixture(integrated = false) {
  let parsed, selection;
  const wrapped = new Set(), hidden = new Set();
  const rows = ["older output", "$ "];
  const buffer = {
    type: "normal", baseY: 0, viewportY: 0,
    get cursorY() { return rows.length - 1; },
    get cursorX() { return rows.at(-1).length; },
    getLine: y => rows[y] === undefined ? undefined : ({
      isWrapped: wrapped.has(y),
      getCell: x => ({ isInvisible: () => hidden.has(y), getChars: () => rows[y][x] ?? "", getWidth: () => 1 }),
      translateToString: () => rows[y],
    }),
  };
  const disposable = { dispose() {} };
  const output = trackOutput({
    cols: 80, buffer: { active: buffer, onBufferChange: () => disposable },
    registerMarker: (offset = 0) => ({ line: buffer.cursorY + offset, dispose() { this.isDisposed = true; } }),
    hasSelection: () => !!selection,
    getSelectionPosition: () => selection, getSelection: () => rows[selection.start.y],
    onWriteParsed(fn) { parsed = fn; return disposable; }, onResize: () => disposable,
  }, () => integrated);

  return { buffer, rows, output, parsed, wrapped, hidden, select(y) {
    selection = y === undefined ? undefined : { start: { y, x: 0 }, end: { y, x: 3 } };
  } };
}

test("manual Tab uses the final SSH echo and associates only selections inside that result", () => {
  const { rows, output, parsed, select } = resultFixture();
  rows[1] += "df";
  assert.equal(output.begin(), false);
  rows[1] += " -h / | tail -n 1";
  rows.push("disk 70%", "$ ");
  parsed();
  assert.equal(output.takeSummary(), undefined);
  assert.equal(output.read().command, "df -h / | tail -n 1");
  assert.equal(output.read().origin, undefined);
  select(2);
  assert.equal(output.read().command, "df -h / | tail -n 1");
  select(0);
  assert.equal(output.read().command, undefined);
  select();
  output.forget();
  assert.equal(output.read().command, undefined);
  rows[3] += "ping 192.0.2.1";
  output.begin();
  rows.push("ok", "$ ");
  parsed();
  assert.equal(output.read().command, "ping <地址>");
  select(2);
  assert.equal(output.read().command, undefined);
  output.dispose();
});

test("wrapped, hidden, private and history-suppressed command echoes cannot leak into a summary", () => {
  const { rows, output, parsed, select, wrapped, hidden } = resultFixture();
  rows[1] += "ls -l ";
  rows.push("/Users/example/test");
  wrapped.add(2);
  output.begin();
  rows.push("ok", "$ ");
  parsed();
  assert.equal(output.read().command, "ls -l /Users/<用户>/test");
  assert.equal(output.read().text, "ok");
  hidden.add(2);
  assert.equal(output.read().text, undefined);
  select(3);
  assert.equal(output.read().text, undefined);
  select();
  for (const command of ["printenv", "echo $API_KEY", "mysql -udb -pprivate", "cat ~/.ssh/config",
    "curl -u user:private https://test.invalid", "curl -H 'X-Auth: fixture' https://test.invalid",
    "ssh -i /tmp/host demo", "redis-cli -afixture", "echo --token private", "security find-generic-password"]) {
    rows[rows.length - 1] += command;
    output.begin();
    rows.push("unlabelled", "$ ");
    parsed();
    assert.equal(output.read().text, undefined, command);
    select(rows.length - 2);
    assert.equal(output.read().text, undefined, command);
    select();
  }
  rows[rows.length - 1] += " df -h";
  output.begin();
  rows.push("ok", "$ ");
  parsed();
  assert.equal(output.read().command, undefined);
  assert.equal(output.read().text, "ok");
  output.dispose();
});

test("safe option case is preserved and changing the original prompt invalidates the command", () => {
  const { rows, output, parsed } = resultFixture();
  const command = "mysql -P3306 -e 'select 1'";
  rows[1] += command;
  output.begin();
  rows.push("1", "$ ");
  parsed();
  assert.equal(output.read().command, command);
  rows[1] = "# unexpected";
  assert.equal(output.read().text, undefined);
  output.dispose();
});

test("the result action and question belong only to their submitted command and its rows", () => {
  const { buffer, rows, output, parsed, select } = resultFixture();
  const origin = { revision: "v1", question: "还剩多少空间？", command: "df -h" };
  output.begin(origin);
  assert.equal(output.actionPosition(), undefined);
  rows[1] += "df -h";
  rows.push("Avail", "42G", "$ ");
  parsed();
  assert.deepEqual(output.actionPosition().result, { row: 3, col: 3 });
  assert.equal(output.read().origin, origin);
  select(3);
  assert.equal(output.actionPosition(), undefined);
  assert.equal(output.read().origin, origin);
  select(0);
  assert.equal(output.read().origin, undefined);
  select();
  output.forget();
  assert.equal(output.read().origin, undefined);
  for (const [padding, command] of [["", "df -h"], ["", "df -i"], ["  ", "df -h"], ["  ", " df -h"]]) {
    rows[rows.length - 1] += padding;
    output.stage(origin);
    rows[rows.length - 1] += command;
    output.begin();
    rows.push("result", "$ ");
    parsed();
    assert.equal(output.read().origin, command === origin.command ? origin : undefined);
    if (command === "df -i") assert.equal(output.read().command, command);
  }
  output.begin();
  rows.push("first", "last     ", "   ", "$ ");
  parsed();
  const last = rows.length - 3;
  assert.deepEqual(output.actionPosition().result, { row: last, col: 4 });
  // Scrollback can contain the command while the result is still visible.
  buffer.baseY = buffer.viewportY = last - 1;
  Object.defineProperty(buffer, "cursorY", { get: () => rows.length - 1 - buffer.baseY });
  assert.deepEqual(output.actionPosition().result, { row: 1, col: 4 });
  buffer.baseY = buffer.viewportY = 0;
  output.begin();
  rows.push("     ", "$ ");
  parsed();
  assert.equal(output.actionPosition(), undefined);
  output.begin();
  rows.push("$ ");
  parsed();
  assert.equal(output.actionPosition(), undefined);
  assert.equal(output.read().origin, undefined);
  output.dispose();
});

test("a summary is consumed once, after the real shell boundary and prompt, including silent failures", () => {
  const { rows, output, parsed } = resultFixture(true);
  const origin = { revision: "v1", question: "有日志吗？", command: "test -f app.log" };
  assert.equal(output.begin(origin), true);
  rows[1] += origin.command;
  rows.push("$ ");
  parsed();
  assert.equal(output.takeSummary(), undefined);
  rows[2] = "";
  output.event("C");
  parsed();
  assert.equal(output.takeSummary(), undefined);
  output.event("D", 1);
  assert.equal(output.takeSummary(), undefined);
  rows[2] = "$ ";
  parsed();
  assert.equal(output.hintPosition(), undefined);
  const result = output.takeSummary();
  assert.equal(result.origin, origin);
  assert.equal(result.exitCode, 1);
  assert.match(result.text, /没有可见/);
  assert.equal(output.takeSummary(), undefined);
  assert.ok(output.hintPosition());
  // No old exit status or question should survive the next Enter.
  rows[2] += "ls";
  assert.equal(output.begin(), false);
  rows.push("foo");
  output.event("C");
  rows.push("$ ");
  output.event("D", 0);
  assert.equal(output.read().text, "foo");
  assert.equal(output.read().command, "ls");
  assert.equal(output.read().exitCode, 0);
  assert.equal(output.read().origin, undefined);
  assert.equal(output.takeSummary(), undefined);
  output.dispose();
});

test("SSH summaries never borrow other echoes, selections, secret output or a cancelled intent", () => {
  const { rows, output, parsed, select } = resultFixture();
  const origin = { revision: "v1", question: "查看容量", command: "df -h" };
  function finish(echo, answer) {
    output.begin(origin);
    rows[rows.length - 1] += echo;
    rows.push(answer);
    parsed();
    assert.equal(output.takeSummary(), undefined);
    rows.push("$ ");
    parsed();
  }
  finish("different command", "unrelated");
  assert.equal(output.takeSummary(), undefined);
  assert.equal(output.read().origin, undefined);
  assert.ok(output.hintPosition());
  finish("df -h", "one");
  select(0);
  assert.equal(output.takeSummary(), undefined);
  select();
  assert.equal(output.takeSummary(), undefined);
  finish("df -h", "two");
  output.forget();
  assert.equal(output.takeSummary(), undefined);
  assert.equal(output.read().origin, undefined);
  finish("df -h", "API_KEY=fixture");
  const blocked = output.takeSummary();
  assert.equal(blocked.text, undefined);
  assert.match(blocked.note, /未发送/);
  finish("df -h", "91% ");
  assert.equal(output.hintPosition(), undefined);
  const result = output.takeSummary();
  assert.equal(result.text, "91%");
  assert.equal(result.origin, origin);
  assert.equal(result.exitCode, undefined);
  assert.equal(output.takeSummary(), undefined);
  output.dispose();
});

test("ordinary metadata paths are allowed and sensitive command sources remain blocked",()=>{
  for(const command of ["du -sh ./history","ls -l ./set","ls docs/token-count.txt",
    "ls ./set | history", "cat docs/token-count.txt","Get-ChildItem Env:", "Get-History", "Get-Credential",
    "echo $env:PRIVATE","Read-Host", "Get-Variable"]) {
    const {rows,output,parsed}=resultFixture();
    rows[1]+=command;
    output.begin();
    rows.push("plain","$ ");
    parsed();
    assert.equal(output.read().text,["du -sh ./history","ls -l ./set","ls docs/token-count.txt"].includes(command)?"plain":undefined,command);
    output.dispose();
  }
});

test("PowerShell prompt colors paths, scoped variables and pipelines without changing typed text", () => {
  const line = "Get-ChildItem -Path C:\\部署\\bin | Where-Object { $_.Length -ge 5MB } ; $env:TMP # files";
  const tokens = shellTokens(line,true);
  for (const [kind,word] of [["command","Get-ChildItem"],["command","Where-Object"],["path","C:\\部署\\bin"],
    ["option","-Path"],["variable","$env:TMP"],["operator","-ge"],["unit","5MB"],["comment","# files"]])
    assert.ok(tokens.some((t)=>t.kind===kind && t.text===word),word);
  for (let i=0;i<=line.length;i++)
    assert.equal(shellTokens(line.slice(0,i),true).map(t=>t.text).join(""),line.slice(0,i));
});
