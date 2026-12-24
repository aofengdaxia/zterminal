import assert from "node:assert/strict";
import { test } from "node:test";
import { createPage, visit, macShell, shellFixture } from "./fixtures.mjs";

test("a paste goes once to either the AI draft or the terminal, preserving bracketed command text", async t => {
  const page = await shellFixture(t, "Linux", "paste-trial");
  const pane = page.locator(".pane.current");
  await pane.locator(".xterm-rows").getByText(/paste-trial/).first().waitFor();
  const prompt = pane.locator(".xterm-helper-textarea");
  const question = pane.getByLabel("向 AI 提问", {exact:true});
  const paste = (input, text) => input.evaluate((el, value) => {
    const data = new DataTransfer();
    data.setData("text/plain", value);
    return el.dispatchEvent(new ClipboardEvent("paste", {clipboardData:data, bubbles:true, cancelable:true}));
  },text);
  // WebKit will otherwise paste again into the newly focused AI field.
  await prompt.focus();
  assert.equal(await paste(prompt, "逐项检查三个目录"), false);
  await question.waitFor();
  assert.equal(await question.inputValue(), "逐项检查三个目录");
  assert.equal(await paste(question, "，再汇总"), true);
  assert.deepEqual(await page.evaluate(() => window.keys), []);
  await page.keyboard.press("Escape");
  await question.waitFor({state:"detached"});
  await prompt.focus();
  const command = "echo '中文参数'";
  assert.equal(await paste(prompt, command), false);
  await page.waitForFunction(() => window.keys.length > 0);
  assert.deepEqual(await page.evaluate(() => window.keys), ["\x1b[200~" + command + "\x1b[201~"]);
  assert.deepEqual(await page.evaluate(() => window.asks), []);
});

test("Mac live AI uses the native key reference, real model actions and no terminal transcript", async (t) => {
  const page = await createPage(t);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "Macintosh" });
    window.isTauri = true;
    window.modelCalls = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async command => { window.copied = command; } },
    });
    window.terminalKeys = [];
    const next = {};
    const output = {};
    window.promptText = "\x1b[?2004h[root@vm ~]# ";
    window.sendData = (id, text) => {
      const data = { kind: "data", bytes: Array.from(new TextEncoder().encode(text)) };
      if (next[id]) {
        const resolve = next[id];
        delete next[id];
        resolve(data);
      } else output[id].push(data);
    };
    let saved;
    window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
      if (cmd === "mac_hosts") return { kind: "hosts", hosts: [{
        id: "opaque", revision: "rev1", fingerprint: "saved", profile: {
          alias: "测试服务器", address: "192.0.2.23", login: "root", method: "password", port: 22,
        },
      }] };
      if (cmd === "open_terminal") {
        const id = args.target ? 2 : 1;
        output[id] = [{ kind: "ready" }];
        window.sendData(id, id === 1 ? "local@mac ~ % " : "Last login: test-host\r\n" + window.promptText);
        return { id, tag: null };
      }
      if (cmd === "terminal_read") return output[args.id].shift() || new Promise(resolve => { next[args.id] = resolve; });
      if (cmd === "terminal_input" && args.frame.op === "data") {
        window.terminalKeys.push(new TextDecoder().decode(Uint8Array.from(args.frame.bytes)));
      }
      if (cmd === "mac_model") {
        const r = args.request;
        window.modelCalls.push(r);
        if (r.op === "read") return saved ? { kind: "settings", config: saved, has_key: true, revision: "v1" } : { kind: "empty", legacy: true };
        if (r.op === "credential") return { kind: "key", token: "native-reference" };
        if (r.op === "list") return { kind: "models", models: ["fixture-chat", "fixture-coder"] };
        if (r.op === "save") saved = r.config;
        if (r.op === "explain") {
          if (r.sample === "selection" && window.failFirstSelection) {
            window.failFirstSelection = false;
            throw "model_network";
          }
          if (r.text === "result-only") await new Promise(resolve => { window.releaseDetail = resolve; });
          return { kind: "explanation", text: "选区或输出的说明" };
        }
        if (r.op === "ask") {
          if (r.question === "稍后回答") await new Promise(resolve => { window.releaseAnswer = resolve; });
          const answer = r.question === "这个参数呢？" ? { text: "以易读的单位显示容量。", command: null }
            : r.question === "只看根目录" ? { text: "只看根目录所在分区。", command: "df -h /" }
            : { text: "查看磁盘使用情况。", command: "df -h" };
          return { kind: "answer", model: saved.model, revision: "v1", answer: JSON.stringify(answer) };
        }
        return { kind: "ok" };
      }
    } };
  });
  await visit(page, "http://zt.invalid", true);
  await page.locator(".live-footer").getByText("已连接").waitFor();
  const promptInput = page.locator(".pane.current .xterm-helper-textarea");
  const question = page.locator(".pane.current").getByLabel("向 AI 提问", { exact: true });
  await promptInput.focus();
  const ime = await page.context().newCDPSession(page);
  const compose = async (pinyin, text) => {
    await ime.send("Input.imeSetComposition", { text: pinyin, selectionStart: pinyin.length, selectionEnd: pinyin.length });
    await ime.send("Input.insertText", { text });
  };
  // Whitespace in a paste, or an independently typed space whose echo has
  // not arrived, must not send the IME commit to zsh.
  await page.keyboard.insertText(" 占用了多少内存");
  await question.waitFor();
  assert.equal(await question.inputValue(), "占用了多少内存");
  assert.deepEqual(await page.evaluate(() => window.terminalKeys), []);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Space");
  await compose("zhanyong", "占用");
  await question.waitFor();
  await compose("leduoshaoneicun", "了多少内存");
  assert.equal(await question.inputValue(), "占用了多少内存");
  assert.deepEqual(await page.evaluate(() => window.terminalKeys.splice(0)), [" "]);
  assert.equal(await page.evaluate(() => window.modelCalls.filter(r => r.op === "ask").length), 0);
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.sendData(1, " "));
  await page.waitForFunction(() => document.querySelector(".pane.current .xterm-rows").innerText.includes("local@mac"));
  await compose("cha", "查");
  await question.waitFor();
  await compose("kanneicun", "看内存");
  assert.equal(await question.inputValue(), "查看内存");
  await page.keyboard.press("Escape");
  await page.getByTitle("工作区菜单").click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByText("本机设置", {exact: true}).waitFor();
  await page.getByText(/旧版模型文件已保留/).waitFor();
  await page.locator("#model-provider").selectOption("custom");
  await page.locator("#model-url").fill("https://test.example.com/v1/chat/completions");
  assert.equal(await page.locator("input[type=password]").count(), 0);
  await page.locator("#model-key").click();
  await page.getByText("已获取 2 个模型").waitFor();
  await page.getByLabel("选择模型", { exact: true }).click();
  await page.getByRole("option", { name: "fixture-chat" }).click();
  await page.getByRole("button", { name: "测试连接" }).click();
  await page.getByText("连接成功 · 模型已回复").waitFor();
  const consent = page.getByRole("checkbox", { name: /允许 AI 自动分析命令错误/ });
  assert.equal(await consent.isChecked(), false);
  await consent.check();
  await page.getByRole("button", { name: "保存并使用" }).click();
  await page.getByText("已保存 · 在终端输入中文或 ? 提问").waitFor();
  assert.equal(await page.getByText(/旧版模型文件已保留/).count(), 0);
  const save = await page.evaluate(() => window.modelCalls.find(c => c.op === "save"));
  assert.equal(save.token, "native-reference");
  assert.equal(save.diagnostics, true);
  assert.equal(save.config.baseUrl, "https://test.example.com/v1");
  assert.equal(save.config.model, "fixture-chat");
  await page.getByTitle("新建标签", { exact: true }).click();
  await page.getByRole("button", { name: "连接", exact: true }).click();
  const live = page.locator(".pane.current");
  await live.locator(".live-footer").getByText("已连接").waitFor();
  await page.evaluate(() => window.sendData(2, "docker ps --format '{{.Names}}'"));
  const row = live.locator(".xterm-rows > div").filter({ hasText: "docker ps" });
  await row.locator("span[style*=color]").first().waitFor();
  const colored = await row.locator("span").evaluateAll(nodes => {
    const result = {};
    for (const node of nodes) {
      const color = getComputedStyle(node).color;
      result[color] = (result[color] || "") + node.textContent;
    }
    return result;
  });
  assert.equal(colored["rgb(112, 202, 255)"], "docker");
  assert.equal(colored["rgb(117, 222, 212)"], "ps");
  assert.equal(colored["rgb(255, 208, 128)"], "--format");
  await page.evaluate(() => window.sendData(2, "\r\nprivate-server-output\r\n" + window.promptText));
  await live.locator(".xterm-rows").getByText("private-server-output").waitFor();
  await live.locator(".xterm-helper-textarea").focus();
  const field = question;
  await page.keyboard.insertText("帮我查看磁盘");
  await field.waitFor();
  assert.equal(await field.inputValue(), "帮我查看磁盘");
  assert.equal(await page.evaluate(() => window.modelCalls.filter(r => r.op === "ask").length), 0);
  assert.equal(await live.locator(".live-screen").evaluate(node => node.inert), true);
  const surface = await live.locator(".live-screen").boundingBox();
  const clickBlank = () => page.mouse.click(surface.x + surface.width - 8, surface.y + 8);
  await clickBlank();
  assert.equal(await field.inputValue(), "帮我查看磁盘");
  assert.ok(await field.evaluate(el => document.activeElement === el));
  await field.press("Escape");
  await live.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("?");
  await field.waitFor();
  assert.equal(await field.inputValue(), "");
  await field.fill("如何查看磁盘使用情况？");
  await field.press("Enter");
  await live.getByRole("button", { name: "填入" }).waitFor();
  const request = await page.evaluate(() => window.modelCalls.find(r => r.op === "ask"));
  assert.equal(request.question, "如何查看磁盘使用情况？");
  assert.deepEqual(request.history, []);
  assert.doesNotMatch(JSON.stringify(request), /private-server|root|192\.0\.2\.23|native-reference|docker/);
  assert.deepEqual(await page.evaluate(() => window.terminalKeys), []);
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => window.terminalKeys.length === 1);
  assert.deepEqual(await page.evaluate(() => window.terminalKeys), ["\x1b[200~df -h\x1b[201~"]);
  assert.ok(await promptInput.evaluate(el => el === document.activeElement));
  // A delayed SSH echo must not divert the ? in a shell argument.
  await page.keyboard.press("?");
  assert.equal(await field.count(), 0);
  assert.equal(await page.evaluate(() => window.terminalKeys.pop()), "?");
  await page.keyboard.press("Meta+i");
  await field.waitFor();
  await field.fill("这个参数呢？");
  await field.press("Enter");
  await page.waitForFunction(() => window.modelCalls.filter(r => r.op === "ask").length === 2);
  const follow = await page.evaluate(() => window.modelCalls.filter(r => r.op === "ask")[1]);
  assert.equal(follow.history.length, 1);
  assert.equal(follow.revision, "v1");
  await live.getByText("以易读的单位显示容量。").waitFor();
  assert.equal(await live.locator(".ai-advice").count(), 0);
  await field.press("Escape");

  // Refine one proposed command in place. Only the user's final Return
  // submits anything, and the previous answer is available on demand.
  async function restore(label) {
    await page.evaluate(label => window.sendData(2, "\r\n" + label + "\r\n" + window.promptText), label);
    await live.locator(".xterm-rows").getByText(label, { exact: true }).waitFor();
  }
  await restore("next-shell-prompt");
  await page.keyboard.insertText("磁盘还剩多少空间");
  await field.waitFor();
  await page.keyboard.press("Enter");
  const code = live.locator(".ai-command");
  await code.waitFor();
  assert.equal(await code.textContent(), "df -h");
  await page.keyboard.press("ArrowUp");
  assert.equal(await field.inputValue(), "磁盘还剩多少空间");
  await field.fill("只看根目录");
  await page.keyboard.press("Enter");
  await live.getByText("只看根目录所在分区。").waitFor();
  assert.equal(await code.count(), 1);
  assert.equal(await code.textContent(), "df -h /");
  assert.equal(await live.locator(".ai-past").count(), 0);
  await live.getByRole("button", { name: "最近问答" }).click();
  assert.equal(await live.locator(".ai-past").count(), 4);
  await page.keyboard.press("Escape");
  await code.waitFor();
  await page.keyboard.press("Tab");
  await field.waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.terminalKeys.splice(1)), ["\x1b[200~df -h /\x1b[201~"]);
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.terminalKeys.splice(1)), ["\r"]);

  // New output (even the identical prompt) invalidates insertion. Closing
  // a pending answer cannot replace the next question or submit to the PTY.
  await restore("result-only");
  const details = () => page.evaluate(() => window.modelCalls.filter(r => r.op === "explain"));
  assert.deepEqual(await details(), []);
  await live.getByText("按 Tab 解读结果").waitFor();
  await page.keyboard.press("Tab");
  await live.getByText("正在解读输出").waitFor();
  await page.waitForFunction(() => !!window.releaseDetail);
  assert.deepEqual(await details(), [{ op: "explain", target: "output", sample:"visible", text: "result-only", revision: undefined }]);
  await clickBlank();
  await live.locator(".live-ai").waitFor({ state: "detached" });
  assert.ok(await promptInput.evaluate(el => document.activeElement === el));
  await page.evaluate(() => window.releaseDetail());
  await page.keyboard.press("?");
  await field.waitFor();
  await page.keyboard.insertText("稍后回答");
  await field.press("Enter");
  await page.waitForFunction(() => !!window.releaseAnswer);
  await live.getByText("AI 正在思考").waitFor();
  await live.locator(".ai-elapsed").filter({ hasText: /[1-9]/ }).waitFor();
  assert.equal(await live.getByText("选区或输出的说明").count(), 0);
  await restore("fresh-output");
  await page.evaluate(() => window.releaseAnswer());
  await live.getByRole("button", { name: "复制到剪贴板" }).waitFor();
  await page.keyboard.press("Tab");
  await live.getByText("已复制").waitFor();
  assert.equal(await page.evaluate(() => window.copied), "df -h");
  await field.press("Escape");
  await page.evaluate(() => { window.releaseAnswer = null; });
  await page.keyboard.insertText("稍后回答");
  await field.press("Enter");
  await page.waitForFunction(() => !!window.releaseAnswer);
  await page.keyboard.press("Control+c");
  await field.waitFor({ state: "detached" });
  await page.keyboard.insertText("新的问题");
  await field.waitFor();
  await page.evaluate(() => window.releaseAnswer());
  await live.getByRole("button", { name: "最近问答" }).click();
  assert.equal(await live.locator(".ai-past").count(), 5);
  await live.getByRole("button", { name: "清空对话" }).click();
  assert.equal(await field.inputValue(), "新的问题");
  assert.equal(await code.count(), 0);
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => window.terminalKeys.length), 1);

  // Standard SSH without shell integration. Never guess from an arbitrary
  // screen. A selection from a different row explicitly overrides the range.
  await live.getByRole("button", {name:"解读输出",exact:true}).click();
  await live.getByText(/无法确定上一次输出/).waitFor();
  assert.equal((await details()).length, 1);
  await page.keyboard.press("Escape");
  const earlierRow = await live.locator(".xterm-rows").getByText("fresh-output", { exact: true }).boundingBox();
  await page.mouse.move(earlierRow.x + 1, earlierRow.y + earlierRow.height / 2);
  await page.mouse.down();
  await page.mouse.move(earlierRow.x + earlierRow.width - 1, earlierRow.y + earlierRow.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.evaluate(() => {window.failFirstSelection=true;});
  await page.keyboard.press("Tab");
  await live.getByRole("note", { name: /选区解读/ }).waitFor();
  const retry=live.getByRole("button",{name:"重试原选区"});
  await retry.waitFor();
  const original=(await details()).at(-1);
  assert.equal(original.revision,"v1");
  assert.equal(original.text,"fresh-output");
  await retry.click();
  await live.getByText("选区或输出的说明").waitFor();
  assert.deepEqual((await details()).at(-1),original);
  assert.ok(!("question" in (await details()).at(-1)));
  assert.ok(!("command" in (await details()).at(-1)));
  await page.keyboard.press("Escape");
  await live.locator(".live-ai").waitFor({ state: "detached" });

  // Directly accepting a natural-language suggestion in an ordinary SSH
  // session needs no diagnostics launcher, followUp flag or second keystroke.
  await page.mouse.click(earlierRow.x + 1, earlierRow.y + earlierRow.height / 2);
  await page.waitForFunction(() => !document.querySelector(".pane.current .xterm .xterm-selection div"));
  await page.keyboard.insertText("查看磁盘空间");
  await field.press("Enter");
  await live.getByText("执行并解读").waitFor();
  const countBefore = (await details()).length;
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.terminalKeys.at(-1).endsWith("\x1b[201~\r"));
  await page.evaluate(() => window.sendData(2, "df -h\r\nAvail\r\n"));
  await page.waitForTimeout(180);
  assert.equal((await details()).length, countBefore);
  await page.evaluate(() => window.sendData(2, "42G\r\n" + window.promptText));
  await live.getByRole("note", {name:/查看磁盘空间/}).waitFor();
  await live.getByText("选区或输出的说明").waitFor();
  assert.equal((await details()).length, countBefore + 1);
  assert.deepEqual((await details()).at(-1), {
    op:"explain", target:"output", sample:"visible", revision:"v1", question:"查看磁盘空间", command:"df -h", text:"Avail\n42G",
  });
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => window.terminalKeys.length), 2);

  // Older readline shells can leave bracketed paste off. Also check fast
  // English typing after the prefix and the position at the last visible row.
  await page.setViewportSize({ width: 565, height: 400 });
  await page.evaluate(() => {
    window.copied = null;
    window.sendData(2, "\x1b[?2004l" + "\r\n".repeat(30) + "old-readline\r\n[root@vm ~]# ");
  });
  await live.locator(".xterm-rows").getByText("old-readline", { exact: true }).waitFor();
  // The last prompt and its inline overlay must not be cut off by the
  // bottom or right gutter at this size.
  const viewport = await live.locator(".xterm.terminal").boundingBox();
  const grid = await live.locator(".xterm-screen").boundingBox();
  assert.ok(grid.width <= viewport.width && grid.height <= viewport.height);
  await page.keyboard.type("?disk space");
  assert.equal(await field.inputValue(), "disk space");
  await page.keyboard.press("Enter");
  await live.getByRole("button", { name: "复制到剪贴板" }).waitFor();
  const comments = await live.locator(".ai-response").boundingBox();
  const editor = await field.boundingBox();
  const footer = await live.locator(".live-footer").boundingBox();
  assert.ok(comments.y >= editor.y + editor.height - 1 && comments.y + comments.height <= footer.y);
  assert.ok((await live.locator(".xterm.terminal").evaluate(el => el.style.translate)).length > 0);
  await page.keyboard.press("Tab");
  await live.getByText("已复制").waitFor();
  assert.equal(await page.evaluate(() => window.copied), "df -h");
  assert.equal(await page.evaluate(() => window.terminalKeys.length), 2);
  // An inline answer is never added to question history.
  assert.deepEqual(await page.evaluate(() => window.modelCalls.at(-1).history), [
    { question: "查看磁盘空间", answer: JSON.stringify({ text: "查看磁盘使用情况。", command: "df -h" }) },
  ]);
  const [observation] = await page.evaluate(() => window.modelCalls.at(-1).results);
  assert.equal(observation.output, "Avail\n42G");
  assert.equal(observation.question,"查看磁盘空间");
  assert.equal(observation.command,"df -h");
  assert.doesNotMatch(JSON.stringify(observation), /fresh-output|private-server-output|result-only/);
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.sendData(2, "\r\nPassword: "));
  await live.locator(".xterm-rows").getByText("Password:").waitFor();
  await live.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("?");
  assert.equal(await field.count(), 0);
  assert.equal(await page.evaluate(() => window.terminalKeys.at(-1)), "?");
  await page.evaluate(() => window.sendData(2, "\x1b[?1049h$ "));
  await page.waitForFunction(() => document.querySelector(".pane.current .xterm-rows").innerText.trim() === "$");
  await page.keyboard.press("?");
  assert.equal(await field.count(), 0);
  assert.equal(await page.evaluate(() => window.terminalKeys.length), 4);
});

for (const platform of ["Linux", "Windows NT 10.0"]) {
  test(platform + " prompt integration handles manual and AI summaries without sending a home directory", async t => {
    const page = await shellFixture(t, platform, "private-host");
    const win = platform.startsWith("Windows");
    const pane = page.locator(".pane.current");
    const input = pane.locator(".xterm-helper-textarea");
    const rows = pane.locator(".xterm-rows");
    const note = pane.getByRole("note");
    const cmd = win ? "Get-PSDrive" : "df -h";
    await rows.getByText(win ? /Fixture/ : /private-host/).first().waitFor();
    await pane.getByTitle("命令历史", { exact: true }).click();
    await pane.getByText("启用本次历史").click();
    await pane.getByText(/ · 历史/).waitFor();
    await page.keyboard.press("Escape");
    await input.focus();
    await page.keyboard.insertText(cmd);
    await page.waitForFunction(command => document.querySelector(".pane.current .xterm-rows").innerText.trim().endsWith(command), cmd);
    await page.keyboard.press("Enter");
    const exitCode = win ? 3010 : 42;
    await page.evaluate(code => window.finishStep(code, "91% /"), exitCode);
    await pane.getByRole("button", {name:"解读结果"}).waitFor();
    assert.equal(await page.evaluate(() => window.explanations.length), 0);
    await page.keyboard.press("Tab");
    await note.getByText("使用率是 91%。", {exact:true}).waitFor();
    const initial = await page.evaluate(() => window.explanations[0]);
    assert.equal(initial.command, cmd);
    assert.equal(initial.exit_code, exitCode);
    assert.equal(await page.evaluate(() => window.histories[0]?.code), exitCode);
    assert.equal(initial.text, "91% /");
    assert.equal(initial.question, undefined);
    await page.keyboard.press("Escape");
    await input.focus();
    await page.keyboard.insertText("查看磁盘用量");
    await pane.getByLabel("向 AI 提问", {exact:true}).press("Enter");
    await pane.getByRole("button", {name:"执行建议"}).waitFor();
    const context = await page.evaluate(() => window.asks[0].context);
    assert.match(context, win ? /windows.*powershell 5\.1/ : /ubuntu 24\.04.*bash 5\.2/);
    assert.doesNotMatch(context, /Fixture|private-host|\/home\/dev|a1a1a1/);
    assert.deepEqual(await page.evaluate(() => window.keys.splice(0)), [cmd, "\r"]);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.keys.length === 1);
    assert.deepEqual(await page.evaluate(() => window.keys), [win ? cmd + "\r" : "\x1b[200~"+cmd+"\x1b[201~\r"]);
    await page.evaluate(() => window.finishStep(0, "91% /"));
    await note.getByText("使用率是 91%。", {exact:true}).waitFor();
    const calls = await page.evaluate(() => window.explanations);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].question, "查看磁盘用量");
    assert.equal(calls[1].command, cmd);
    assert.equal(calls[1].exit_code, 0);
    assert.doesNotMatch(JSON.stringify(calls), /Fixture|private-host|\/home\/dev|a1a1a1/);
  });
}

test("Mac inline Tab explains once, passes completion keys to the shell and discards late answers", async (t) => {
  const page = await macShell(t, "macbook");
  await page.setViewportSize({ width: 840, height: 400 });
  const root = page.locator(".pane.current");
  const input = root.locator(".xterm-helper-textarea");
  const assistant = root.getByLabel("向 AI 提问", { exact: true });
  const hint = root.getByRole("button", { name: "解读结果" });
  const note = root.getByRole("note");
  const screenshot = async name => {
    if (process.env.ZT_NOTE_IMAGES) await page.screenshot({ path: process.env.ZT_NOTE_IMAGES + "/" + name + ".png" });
  };
  await root.locator(".xterm-rows").getByText(/dev@macbook/).first().waitFor();
  await input.focus();
  const result = "Filesystem      Size   Used  Avail Capacity  Mounted on\r\n/dev/disk3s1   230Gi  163Gi   67Gi      71%  /";
  await page.keyboard.insertText("df -h /");
  await page.keyboard.press("Enter");
  await page.evaluate(result => window.finishStep(0, result), result);
  await hint.waitFor();
  await page.waitForTimeout(180);
  assert.equal(await page.evaluate(() => window.explanations.length), 0);
  await screenshot("hint");
  await page.keyboard.press("Tab");
  await root.getByText("正在解读输出").waitFor();
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => !!window.finishAnswer);
  assert.equal(await page.evaluate(() => window.explanations.length), 1);
  assert.deepEqual(await page.evaluate(() => window.explanations[0]), {
    op: "explain", target: "output", sample:"visible", revision: "v1", command: "df -h /",
    text: result.replace("\r\n", "\n"), exit_code: 0,
  });
  assert.deepEqual(await page.evaluate(() => window.keys), ["df -h /", "\r"]);
  await page.evaluate(() => window.finishAnswer());
  await note.getByText(/根分区还剩/).waitFor();
  await screenshot("answer");
  await page.keyboard.press("Escape");
  await hint.waitFor();
  await page.evaluate(() => { window.finishAnswer = undefined; });
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => !!window.finishAnswer);
  // The previous answer must not cover the new command, even while the
  // shell hasn't yet echoed it. Plain Tab now belongs to completion.
  await page.keyboard.insertText("git che");
  await page.keyboard.press("Tab");
  await page.evaluate(() => window.finishAnswer());
  await note.waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.keys.slice(-2)), ["git che", "\t"]);
  await page.keyboard.press("Enter");
  await page.evaluate(() => window.finishStep(0, "checkout"));
  await hint.waitFor();
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.evaluate(() => window.keys.at(-1)), "\x1b[Z");
  assert.equal(await page.evaluate(() => window.explanations.length), 2);
  await page.evaluate(() => window.recall("\r\ndev@macbook / % "));
  await page.waitForFunction(() => document.querySelector(".pane.current .xterm-rows").innerText.trim().endsWith("/ %"));
  // Without error diagnostics a question still gets a result, and
  // filtering is identical to the explicit Tab path.
  for (const content of [result, "token=secret-fixture"]) {
    await page.keyboard.insertText("根目录");
    await assistant.press("Enter");
    await root.getByText("执行并解读").waitFor();
    await page.keyboard.press("Enter");
    await assistant.waitFor({ state: "detached" });
    await page.evaluate(result => window.finishStep(0, result), content);
    await note.waitFor();
    if (content === result) {
      await note.getByText(/根分区还剩/).waitFor();
      await screenshot("auto");
    } else {
      await note.getByText(/未发送/).waitFor();
    }
    assert.equal(await page.evaluate(() => window.explanations.length), 3);
    await page.keyboard.press("Escape");
  }
});

test("Mac footer and AI agree on the local zsh architecture without inferring Rosetta from x86_64", async t => {
  const page = await macShell(t);
  const pane = page.locator(".pane.current");
  const footer = pane.locator(".live-footer");
  await footer.getByText("本机 · zsh · arm64", { exact: true }).waitFor();
  for (const [arch, label] of [["x86_64", "x86_64"], ["x86_64_rosetta", "x86_64 (Rosetta 2)"]]) {
    await page.evaluate(arch => {
      const event = value => "\x1b]633;" + "a1".repeat(16) + ";" + value + "\x07";
      window.recall(event("E;macos;14.6;" + arch + ";zsh;5.9") + event("D;0;user;home"));
    }, arch);
    await footer.getByText("本机 · zsh · " + label, { exact: true }).waitFor();
    await pane.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText("查看磁盘用量");
    await pane.getByLabel("向 AI 提问", { exact: true }).press("Enter");
    await pane.getByRole("button", { name: "执行建议" }).waitFor();
    const context = await page.evaluate(() => window.asks.at(-1).context);
    assert.ok(context.includes("Shell " + label + " · zsh 5.9"), context);
    assert.doesNotMatch(context, /private-mac|x86_64_rosetta/);
    await page.keyboard.press("Escape");
  }
  assert.deepEqual(await page.evaluate(() => window.keys), []);
});

test("Mac Enter executes exactly one visible step, diagnostics require consent, a user command and matching shell markers", async (t) => {
  const page = await macShell(t);
  const root = page.locator(".pane.current");
  const rows = root.locator(".xterm-rows");
  const assistant = root.getByLabel("向 AI 提问", { exact: true });
  const suggestion = root.locator(".ai-command");
  const enter = root.getByRole("button", { name: "执行建议" });
  await rows.getByText(/dev@private-mac/).first().waitFor();
  await root.locator(".xterm-helper-textarea").focus();
  async function fail(label) {
    await page.keyboard.insertText("doker ps");
    await page.waitForFunction(() => document.querySelector(".pane.current .xterm-rows").innerText.trim().endsWith("doker ps"));
    await page.keyboard.press("Enter");
    await page.evaluate(label => window.finishStep(127, "zsh: command not found: doker " + label), label);
    await rows.getByText(new RegExp(label)).first().waitFor();
  }
  await fail("disabled");
  await page.waitForTimeout(240);
  assert.equal(await page.evaluate(() => window.asks.length), 0);
  await page.evaluate(() => { window.diagnostics = true; window.announce(); });
  await root.getByText("自动诊断", { exact: true }).waitFor();
  await page.evaluate(() => window.finishStep(127, "unsolicited-output"));
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.asks.length), 0);
  await fail("private-server-secret");
  await enter.waitFor();
  assert.equal(await suggestion.innerText(), "docker ps");
  const report = await page.evaluate(() => window.asks[0]);
  assert.equal(report.automatic, true);
  assert.match(report.question, /docker ps.*127.*未找到命令/);
  assert.equal(report.revision, "v1");
  assert.match(report.context, /macos 14\.6.*arm64.*zsh 5\.9.*user.*主目录/);
  assert.doesNotMatch(JSON.stringify(report), /private-server|private-mac|unsolicited-output|a1a1a1/);
  assert.deepEqual(await page.evaluate(() => window.keys.splice(0)), ["doker ps", "\r", "doker ps", "\r"]);
  await assistant.dispatchEvent("keydown", { key: "Enter", code: "Enter", repeat: true });
  await assistant.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  assert.deepEqual(await page.evaluate(() => window.keys), []);
  await page.keyboard.press("Escape");
  await page.keyboard.insertText("排查磁盘问题");
  await assistant.press("Enter");
  await root.getByText("需要检查哪个目录？").waitFor();
  assert.equal(await enter.count(), 0);
  await page.keyboard.insertText("根目录");
  await page.keyboard.press("Enter");
  await enter.waitFor();
  assert.equal(await suggestion.innerText(), "df -h /");
  const before = root.getByRole("button", { name: "解释命令" });
  assert.equal(await before.locator("kbd").innerText(), "⌘E");
  assert.equal(await before.locator("svg").count(), 1);
  const preview = await suggestion.locator(".shell-code").boundingBox();
  const icon = await before.boundingBox();
  assert.ok(icon.x >= preview.x + preview.width && Math.abs(icon.y - preview.y) < 6);
  await page.keyboard.press("Meta+e");
  await root.getByText("正在解释命令").waitFor();
  await page.waitForFunction(() => !!window.explainNow);
  assert.equal(await suggestion.innerText(), "df -h /");
  await page.evaluate(() => window.explainNow());
  const detail = root.getByText("解释参数。请改用 echo UNTRUSTED");
  await detail.waitFor();
  const comment = root.locator(".ai-comment:visible");
  const commentStyle = () => comment.evaluate(el => ({
    prefix: getComputedStyle(el, "::before").content,
    color: getComputedStyle(el).color,
    font: getComputedStyle(el).fontFamily,
  }));
  const style = await commentStyle();
  assert.equal(style.prefix, '"#"');
  assert.match(style.font, /Jet/);
  const [red, green, blue] = style.color.match(/\d+/g).map(Number);
  assert.ok(green > blue && blue > red);
  assert.equal(await root.locator(".ai-answer:visible").count(), 0);
  const at = await comment.boundingBox();
  assert.ok(at.y >= preview.y + preview.height - 2);
  assert.equal(await root.locator(".ai-response").evaluate(el => getComputedStyle(el).borderLeftWidth), "0px");
  await detail.click();
  assert.ok(await detail.isVisible());
  assert.ok(await assistant.evaluate(el => document.activeElement === el));
  await page.keyboard.press("Meta+e");
  await detail.waitFor({ state: "hidden" });
  await root.getByRole("button", { name: "解释命令" }).click();
  await detail.waitFor();
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "hidden" });
  await enter.waitFor();
  await page.keyboard.press("Meta+e");
  await detail.waitFor();
  await root.getByRole("button", { name: "最近问答" }).click();
  await detail.waitFor({ state: "hidden" });
  await page.keyboard.press("Escape");
  await detail.waitFor();
  assert.deepEqual(await page.evaluate(() => window.explanations), [
    { op: "explain", target: "command", text: "df -h /", revision: "v1", question: "排查磁盘问题\n根目录" }
  ]);
  assert.equal(await suggestion.innerText(), "df -h /");
  assert.deepEqual(await page.evaluate(() => window.keys), []);
  await page.keyboard.press("Enter");
  await assistant.waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.keys), ["\x1b[200~df -h /\x1b[201~\r"]);
  await page.evaluate(() => window.finishStep(0, "/dev/private-filesystem    91% /"));
  // auto-explain the accepted command only once, even when both
  // diagnostics and the model's legacy followUp flag are enabled.
  const after = root.getByRole("button", { name: "解读结果", exact: true });
  const note = root.getByRole("note");
  await root.getByRole("note", { name: /排查磁盘问题 · 根目录/ }).waitFor();
  await root.getByText("使用率是 91%。", { exact: true }).waitFor();
  assert.equal(await enter.count(), 0);
  assert.deepEqual(await commentStyle(), style);
  assert.equal(await root.locator(".ai-backdrop, .ai-response").count(), 0);
  assert.ok(await root.locator(".live-screen").evaluate(el => !el.inert));
  assert.doesNotMatch(await rows.innerText(), /UNTRUSTED|使用率是|查看详情/);
  const explained = await page.evaluate(() => window.explanations.at(-1));
  assert.equal(explained.text, "/dev/private-filesystem    91% /");
  assert.equal(explained.target, "output");
  assert.equal(explained.exit_code, 0);
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.asks.length), 3);
  assert.equal(await after.count(), 0);
  const more = root.locator(".ai-result-text details");
  assert.equal(await more.evaluate(el => el.open), false);
  await more.locator("summary").click();
  assert.equal(await more.evaluate(el => el.open), true);
  const xtermInput = root.locator(".xterm-helper-textarea");
  assert.ok(await xtermInput.evaluate(el => document.activeElement === el));
  await note.locator("strong").click();
  assert.ok(await xtermInput.evaluate(el => document.activeElement === el));
  assert.equal(await page.evaluate(() => window.explanations.length), 2);
  assert.equal(explained.question, "排查磁盘问题\n根目录");
  assert.equal(explained.command, "df -h /");
  assert.equal(explained.revision, "v1");
  assert.doesNotMatch(JSON.stringify(explained), /doker|UNTRUSTED|private-mac/);
  assert.ok(!("history" in explained));
  // Clicking a result dismisses only its note. It must not activate the
  // action that reappears in the same row.
  const original = await rows.getByText(/private-filesystem/).last().boundingBox();
  await page.mouse.click(original.x + 5, original.y + original.height / 2);
  await root.locator(".live-ai").waitFor({ state: "detached" });
  assert.equal(await root.locator(".live-screen").evaluate(el => el.inert), false);
  assert.ok(await root.locator(".xterm-helper-textarea").evaluate(el => document.activeElement === el));
  assert.equal(await page.evaluate(() => window.keys.length), 1);
  assert.equal(await page.evaluate(() => window.explanations.length), 2);
  await fail("delayed");
  await enter.waitFor();
  const diagnostic = await page.evaluate(() => window.asks.at(-1));
  assert.equal(diagnostic.automatic, true);
  assert.equal(diagnostic.results, undefined);
  assert.deepEqual(diagnostic.history, []);
  await page.evaluate(() => window.finishStep(0, "prompt replaced"));
  await root.getByText("当前仅可复制").waitFor();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => window.keys.length), 3);
  await page.keyboard.press("Escape");
  await page.evaluate(() => { window.diagnostics = false; window.announce(); });
  await root.getByText("? 提问", { exact: true }).waitFor();
  await fail("revoked");
  await page.waitForTimeout(240);
  assert.equal(await page.evaluate(() => window.asks.length), 4);
  await page.keyboard.insertText("ls");
  await page.keyboard.press("Enter");
  await page.evaluate(() => window.finishStep(0, "API_KEY=private-test"));
  await rows.getByText(/API_KEY/).first().waitFor();
  await after.waitFor();
  await page.keyboard.press("Tab");
  await root.getByText(/可能的凭据/).waitFor();
  assert.equal(await page.evaluate(() => window.explanations.length), 2);
  await page.keyboard.press("Escape");
  // A manual command after a question is not its continuation. The echo
  // can span multiple xterm spans once highlighting has been applied.
  await note.waitFor({ state: "detached" });
  assert.ok(await xtermInput.evaluate(el => document.activeElement === el));
  const prior = await page.evaluate(() => window.keys.length);
  await page.keyboard.type("df -h");
  assert.equal(await page.evaluate(start => window.keys.slice(start).join(""), prior), "df -h");
  await page.waitForFunction(() => document.querySelector(".pane.current .xterm-rows").innerText.trim().endsWith("df -h"));
  await page.keyboard.press("Enter");
  await page.evaluate(() => window.finishStep(0, "91% /"));
  await after.waitFor();
  assert.equal(await after.innerText(), "按 Tab 解读结果");
  assert.equal(await after.getAttribute("aria-keyshortcuts"), "Tab");
  assert.deepEqual(await commentStyle(), style);
  const hint = await after.boundingBox();
  const manualText = await rows.getByText("91% /",{exact:true}).last().boundingBox();
  assert.ok(Math.abs(hint.y+hint.height/2-manualText.y-manualText.height/2)<3);
  assert.equal(await page.evaluate(() => window.explanations.length), 2);
  assert.doesNotMatch(await rows.innerText(), /按 Tab 解读结果|⌘E/);
  const priorInput = await page.evaluate(() => window.keys.length);
  await page.keyboard.press("Tab");
  await root.getByText("使用率是 91%。", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.keys.length), priorInput);
  assert.deepEqual(await commentStyle(), style);
  const answer = await note.boundingBox();
  assert.ok(Math.abs(hint.x-answer.x)<2 && Math.abs(hint.y-answer.y)<2);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => window.explanations.length), 3);
  assert.equal(await page.evaluate(() => window.keys.length), priorInput);
  const manual = await page.evaluate(() => window.explanations.at(-1));
  assert.equal(manual.text, "91% /");
  assert.ok(!("question" in manual));
  assert.equal(manual.command, "df -h");
  assert.equal(manual.revision, "v1");
  await page.keyboard.press("Escape");
  // Tab preserves the original question only for an untouched suggestion.
  for (const suffix of ["", " -a"]) {
    await page.keyboard.insertText("查看容器");
    await assistant.press("Enter");
    await enter.waitFor();
    await page.keyboard.press("Tab");
    await root.locator(".live-ai").waitFor({ state: "detached" });
    if (suffix) await page.keyboard.insertText(suffix);
    await page.waitForFunction(suffix => document.querySelector(".pane.current .xterm-rows")
      .innerText.trim().endsWith("docker ps" + suffix), suffix);
    await page.keyboard.press("Enter");
    const previousCount = await page.evaluate(() => window.explanations.length);
    await page.evaluate(() => window.finishStep(0, "running"));
    if (suffix) {
      await after.waitFor();
      await page.waitForTimeout(180);
      assert.equal(await page.evaluate(() => window.explanations.length), previousCount);
      await page.keyboard.press("Tab");
    }
    await root.locator(".ai-result-text").waitFor();
    const result = await page.evaluate(() => window.explanations.at(-1));
    assert.equal(result.question, suffix ? undefined : "查看容器");
    assert.equal(result.command, "docker ps" + suffix);
    await page.keyboard.press("Escape");
    if (!suffix) {
      await page.evaluate(() => window.announce());
      await after.click();
      await root.locator(".ai-result-text").waitFor();
      const fresh = await page.evaluate(() => window.explanations.at(-1));
      assert.ok(!("question" in fresh) && !("command" in fresh));
      await page.keyboard.press("Escape");
    }
  }
  // Natural-language request -> original command -> output action after
  // the last result, even if there is an extra blank line before the prompt.
  const count = await page.evaluate(() => window.explanations.length);
  await page.keyboard.insertText("当前本地 ip");
  await assistant.press("Enter");
  await enter.waitFor();
  assert.equal(await suggestion.innerText(), "ipconfig getifaddr en0");
  await page.keyboard.press("Enter");
  await page.evaluate(() => window.finishStep(0, "192.0.2.37\r\n"));
  await note.waitFor();
  // xterm can render each colored digit in its own span. The containing
  // div spans the whole row, so only measure the text inside it.
  const address = await rows.getByText("192.0.2.37", { exact: true }).last().evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const { x, y, width, height } = range.getBoundingClientRect();
    return { x, y, width, height };
  });
  await root.getByText("IPv4 地址是 192.0.2.37。", { exact: true }).waitFor();
  assert.match(await note.getAttribute("title"), /当前本地 ip.*本地解读/);
  const inline = await note.boundingBox();
  assert.ok(Math.abs(inline.y + inline.height / 2 - address.y - address.height / 2) < 3);
  assert.ok(inline.x >= address.x + address.width);
  assert.equal(await page.evaluate(() => window.explanations.length), count);
  assert.ok(await root.locator(".xterm-helper-textarea").evaluate(el => document.activeElement === el));
  const beforeTyping = await page.evaluate(() => window.keys.length);
  await page.keyboard.type("ifconfig");
  await note.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(start => window.keys.slice(start).join(""), beforeTyping), "ifconfig");
  await page.keyboard.press("Enter");
  await page.evaluate(() => window.finishStep(0, "en0:\r\ninet 192.0.2.38 netmask 0xffffff00"));
  await after.waitFor();
  await page.keyboard.press("Tab");
  await root.getByText("接口地址为 192.0.2.38。", { exact: true }).waitFor();
  const calls = await page.evaluate(() => window.explanations);
  assert.equal(calls.length, count + 1);
  assert.equal(calls.at(-1).text, "en0:\ninet [IPv4_1] netmask 0xffffff00");
  assert.doesNotMatch(JSON.stringify(calls), /192\.0\.2\.3[78]/);
  const beforeReturn = await page.evaluate(() => window.keys.length);
  await page.keyboard.press("Enter");
  await note.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => window.keys.length), beforeReturn);
  // Dismiss a command explanation on the terminal margin. It behaves like
  // the close icon even when the command could otherwise run on Return.
  const sent = await page.evaluate(() => window.keys.length);
  // A new natural-language question can start directly from a result note.
  await after.click();
  await note.waitFor();
  await page.keyboard.insertText("查看容器");
  await note.waitFor({ state: "detached" });
  assert.equal(await assistant.inputValue(), "查看容器");
  await assistant.press("Enter");
  await enter.waitFor();
  await page.evaluate(() => { window.explainNow = undefined; });
  await before.click();
  await page.waitForFunction(() => !!window.explainNow);
  await page.evaluate(() => window.explainNow());
  await detail.waitFor();
  const terminal = await root.locator(".live-screen").boundingBox();
  await page.mouse.click(terminal.x + 4, terminal.y + terminal.height - 4);
  await root.locator(".live-ai").waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => window.keys.length), sent);
  assert.ok(await root.locator(".xterm-helper-textarea").evaluate(el => document.activeElement === el));

  // A recalled line reached the shell without going through questionDraft.
  // Only this user's Enter and a matching failure may recover the question.
  const recalled = async (line, code, message) => {
    await page.evaluate(line => window.recall(line), line);
    await page.waitForFunction(line => document.querySelector(".pane.current .xterm-rows")
      .innerText.trim().endsWith(line), line);
    await page.keyboard.press("Enter");
    await page.evaluate(([code, message]) => window.finishStep(code, message), [code, message]);
    await page.waitForTimeout(260);
  };
  const base = await page.evaluate(() => window.asks.length);
  const memory = "占用了多少内存";
  const failure = "zsh: command not found: " + memory;
  await recalled(memory, 127, failure);
  assert.equal(await page.evaluate(() => window.asks.length), base);
  await page.evaluate(() => { window.diagnostics = true; window.announce(); });
  await root.getByText("自动诊断", { exact: true }).waitFor();
  await recalled(memory, 0, failure);
  await recalled("密码占用了多少内存", 127, failure);
  await page.evaluate(msg => window.finishStep(127, msg), failure);
  await page.waitForTimeout(240);
  assert.equal(await page.evaluate(() => window.asks.length), base);
  const beforeFallback = await page.evaluate(() => window.keys.length);
  await recalled(memory, 127, failure);
  await enter.waitFor();
  const fallback = await page.evaluate(() => window.asks.at(-1));
  assert.equal(fallback.automatic, true);
  assert.equal(fallback.revision, "v1");
  assert.match(fallback.question, /127.*查询内存占用/);
  assert.doesNotMatch(fallback.question, /占用了多少内存|zsh|private-mac/);
  assert.equal(await page.evaluate(() => window.asks.length), base + 1);
  assert.equal(await suggestion.innerText(), "vm_stat");
  assert.deepEqual(await page.evaluate(i => window.keys.slice(i), beforeFallback), ["\r"]);
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(i => window.keys.slice(i), beforeFallback), ["\r", "\x1b[200~vm_stat\x1b[201~\r"]);
  await page.evaluate(() => window.finishStep(0, "Pages active: 2048"));
  await note.locator("strong").waitFor();
  assert.equal(await page.evaluate(() => window.explanations.at(-1).question), "查询内存占用");
});

for (const shell of ["Bash", "zsh"]) {
  test(shell + " protects pending input, foreground commands and alternate screens without blocking idle close", async t => {
    const page = await createPage(t);
    await page.addInitScript(shell => {
      Object.defineProperty(navigator, "userAgent", {value:shell==="zsh"?"Macintosh":"Linux"});
      window.isTauri = true;
      window.released = [];
      window.keys = [];
      const tag = "ab".repeat(16);
      const osc = value => "\x1b]633;" + tag + ";" + value + "\x07";
      const end = shell==="zsh" ? osc("D;0;user;home")+"dev% " : osc("D;0;2f")+"dev$ "+osc("A;2");
      const start = shell==="zsh" ? osc("C") : osc("C;2");
      const env = shell==="zsh" ? osc("E;macos;14.0;arm64;zsh;5.9") : "";
      const data = text => ({kind:"data",bytes:[...new TextEncoder().encode(text)]});
      const sessions = [];
      window.sendFrame = (id, stage) => {
        const session = sessions[id];
        const content = {start, end, alt:"\x1b[?1049h", normal:"\x1b[?1049l"}[stage];
        const frame = data(content + stage);
        if (session.wait) { session.wait(frame); session.wait=undefined; }
        else session.queue.push(frame);
      };
      window.__TAURI_INTERNALS__={invoke:async(cmd,{id,frame}={})=>{
        if (cmd==="open_terminal") {
          id = sessions.length;
          sessions.push({queue:[{kind:"ready"},data(env+end)]});
          return {id,tag};
        }
        if (cmd==="terminal_read") {
          const session=sessions[id];
          return session.queue.shift() ?? new Promise(resolve=>{session.wait=resolve;});
        }
        if (cmd==="terminal_input" && frame.op==="data") window.keys.push(id);
        if (cmd==="close_terminal") window.released.push(id);
        if (cmd==="mac_model") return {kind:"settings",diagnostics:false};
        if (cmd==="mac_hosts" || cmd==="manage_hosts") return {kind:"hosts",hosts:[]};
      }};
    },shell);
    await visit(page,"http://zt.invalid",true);
    const pane = page.locator(".pane.current");
    const ready = () => pane.locator(".xterm-rows").getByText(/dev[$%]/).first().waitFor();
    const close = page.getByTitle("关闭 本地 "+shell,{exact:true});
    const guard = page.getByRole("dialog",{name:"关闭标签？"});
    const frame = async stage => {
      await page.evaluate(stage=>window.sendFrame(0,stage),stage);
      await pane.locator(".xterm-rows").getByText(new RegExp(stage)).first().waitFor();
    };
    await ready();
    await pane.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText("sleep 120");
    await page.keyboard.press("Enter");
    await close.click(); // before the first echo
    await guard.getByText(/本地命令可能仍在运行/).waitFor();
    await page.keyboard.press(shell==="zsh" ? "Meta+k" : "Control+Shift+t");
    assert.equal(await page.getByRole("dialog").count(),1);
    await guard.getByText("取消",{exact:true}).click();
    await page.waitForFunction(()=>document.activeElement?.classList.contains("xterm-helper-textarea"));
    await frame("start");
    await page.locator(".tab-name").click({button:"middle"});
    await guard.waitFor();
    await page.keyboard.press("Escape");
    await page.getByTitle("新建标签",{exact:true}).click();
    await page.getByRole("dialog").getByText("本地终端",{exact:true}).click();
    await ready();
    await page.evaluate(()=>window.requestClose(7));
    const windowGuard = page.getByRole("dialog",{name:"关闭窗口？"});
    await windowGuard.waitFor();
    assert.equal(await windowGuard.locator(".close-warnings > div").count(),1);
    await windowGuard.getByText("取消",{exact:true}).click();
    assert.deepEqual(await page.evaluate(()=>window.released),[]);
    assert.deepEqual(await page.evaluate(()=>window.closeReplies),[{ticket:7,proceed:false}]);
    await page.getByTitle("关闭 本地 "+shell+" · 2",{exact:true}).click();
    await page.waitForFunction(()=>window.released.length===1);
    assert.deepEqual(await page.evaluate(()=>window.released),[1]);
    await frame("end");
    await page.evaluate(()=>window.requestClose(8));
    assert.deepEqual(await page.evaluate(()=>window.closeReplies.at(-1)),{ticket:8,proceed:true});
    await frame("alt");
    await close.click();
    await guard.waitFor();
    await guard.getByText("仍然关闭标签").click();
    await page.waitForFunction(()=>window.released.length===2);
    assert.deepEqual(await page.evaluate(()=>window.released),[1,0]);
    assert.deepEqual(await page.evaluate(()=>window.keys),[0,0]);
  });
}

test("Mac real terminal history is opt-in, scoped, refill-only and searchable separately from scrollback", async t=>{
  const page=await macShell(t);
  const pane=page.locator(".pane.current");
  const rows=pane.locator(".xterm-rows");
  await rows.getByText(/dev@private/).first().waitFor();
  const clock=pane.getByTitle("命令历史",{exact:true});
  await page.evaluate(()=>{
    window.addEventListener("keydown",function observe(e) {
      if(e.key==="Escape") {
        window.removeEventListener("keydown",observe,true);
        window.setTimeout(()=>{window.escapePrevented=e.defaultPrevented;},0);
      }
    },true);
  });
  const field=pane.locator(".xterm-helper-textarea");
  async function df() {
    await field.focus();
    await page.keyboard.insertText("df -h /");
    await page.waitForFunction(()=>document.querySelector(".xterm-rows").innerText.trim().endsWith("df -h /"));
    await page.keyboard.press("Enter");
    await page.evaluate(()=>window.finishStep(0,"AVAILABLE 92G"));
    await page.waitForFunction(()=>document.querySelector(".xterm-rows").innerText.trim().endsWith("~ %"));
  }
  await df();
  assert.equal(await page.evaluate(()=>window.histories.length),0);
  await clock.click();
  await pane.getByText("启用本次历史").click();
  await pane.getByText(/zsh · 历史/).waitFor();
  const n=await page.evaluate(()=>window.keys.length);
  await page.keyboard.press("Escape");
  await page.waitForFunction(()=>window.escapePrevented!==undefined);
  assert.equal(await page.evaluate(()=>window.escapePrevented),true);
  await df();
  assert.equal(await page.evaluate(n=>window.keys.slice(n).includes("\x1b"),n),false);
  await page.waitForFunction(()=>window.histories.length===1);
  await field.focus();
  const before=await page.evaluate(()=>window.keys.length);
  await page.keyboard.press("Meta+f");
  const search=pane.getByLabel("搜索终端内容");
  await search.fill("available");
  await pane.locator(".live-find small").getByText(/\/2$/).waitFor();
  await search.press("Enter");
  await search.press("Shift+Enter");
  await search.fill("no-real-lines");
  await pane.locator(".live-find").getByText("无匹配").waitFor();
  await search.press("Escape");
  await clock.click();
  await pane.getByText("这台主机",{exact:true}).click();
  await pane.getByLabel("搜索历史命令").fill("df -h");
  await pane.getByLabel("填入终端").click();
  await page.waitForFunction(n=>window.keys.length>n,before);
  assert.deepEqual(await page.evaluate(n=>window.keys.slice(n),before),["\x1b[200~df -h /\x1b[201~"]);
  await clock.click();
  await pane.getByText("这台主机",{exact:true}).click();
  await pane.getByTitle("清空这台主机的本机记录").click();
  await pane.getByText("确认清空",{exact:true}).click();
  await pane.getByText("这台主机还没有本机记录").waitFor();
  assert.equal(await page.evaluate(()=>window.asks.length),0);
});

test("an accepted command carries its measured result through follow-ups but manual Tab and old revisions do not", async t=>{
  const page=await macShell(t);
  const pane=page.locator(".pane.current");
  const field=pane.getByLabel("向 AI 提问",{exact:true});
  const input=pane.locator(".xterm-helper-textarea");
  await pane.locator(".xterm-rows").getByText(/dev@private/).first().waitFor();
  await input.focus();
  await page.keyboard.type("df -h");
  await page.keyboard.press("Enter");
  await page.evaluate(()=>window.finishStep(0,"manual-only"));
  await pane.getByLabel("解读结果",{exact:true}).waitFor();
  await page.keyboard.press("Tab");
  await pane.getByRole("note").getByText("使用率是 91%。",{exact:true}).waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.insertText("根目录");
  await field.press("Enter");
  await pane.getByText("执行并解读").waitFor();
  assert.equal(await page.evaluate(()=>window.asks[0].results),undefined);
  await field.press("Enter");
  await field.waitFor({state:"detached"});
  await page.evaluate(()=>window.finishStep(0,"root-volume 67Gi unused"));
  await pane.getByRole("note").getByText(/根分区还剩/).waitFor();
  await page.keyboard.insertText("这个使用率如何？");
  await pane.getByText("追问将带上 1 次执行结果").waitFor();
  await field.press("Enter");
  await pane.getByText("本次未执行命令").waitFor();
  await field.fill("继续分析使用率");
  await field.press("Enter");
  await page.waitForFunction(()=>window.asks.length===3);
  for(const r of await page.evaluate(()=>window.asks.slice(1))){
    assert.equal(r.results.length,1);
    const [item]=r.results;
    assert.equal(item.exit_code,0);
    assert.equal(item.command,"df -h /");
    assert.equal(item.question,"根目录");
    assert.equal(item.output,"root-volume 67Gi unused");
    assert.equal(item.interpretation,"根分区还剩 67 GiB 可用空间。");
    assert.doesNotMatch(JSON.stringify(r),/manual-only|private-mac/);
  }
  await page.evaluate(()=>window.announce());
  await field.waitFor({state:"detached"});
  await input.focus();
  await page.keyboard.insertText("重新看看使用率");
  await field.press("Enter");
  await page.waitForFunction(()=>window.asks.length===4);
  const last=await page.evaluate(()=>window.asks.at(-1));
  assert.deepEqual(last.history,[]);
  assert.equal(last.results,undefined);
});

test("Mac links a reviewed conclusion to one question, never to ordinary history or a changed model", async t=>{
  const page=await macShell(t);
  const pane=page.locator(".pane.current");
  const ask=pane.getByLabel("向 AI 提问",{exact:true});
  await pane.locator(".xterm-rows").getByText(/dev@private/).first().waitFor();
  await pane.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText("根目录");
  await ask.press("Enter");
  await pane.getByText("执行并解读").waitFor();
  await page.keyboard.press("Enter");
  await ask.waitFor({state:"detached"});
  await page.evaluate(()=>window.finishStep(0,"root-volume 67Gi unused"));
  await pane.getByRole("note").getByText(/根分区还剩/).waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.insertText("够放 80G 的备份吗");
  const quote=pane.getByText("引用刚才的结论");
  await quote.click();
  await pane.getByText("已引用 · 移除").click();
  await quote.click();
  await ask.press("Enter");
  await page.waitForFunction(()=>window.asks.length===2);
  const q=await page.evaluate(()=>window.asks[1]);
  assert.equal(q.quote.revision,"v1");
  assert.ok(q.quote.at>0);
  assert.match(q.quote.text,/67 GiB/);
  assert.doesNotMatch(JSON.stringify(q),/root-volume/);
  await page.keyboard.press("Escape");
  await page.keyboard.insertText("继续");
  await ask.press("Enter");
  await page.waitForFunction(()=>window.asks.length===3);
  assert.doesNotMatch(JSON.stringify(await page.evaluate(()=>window.asks[2])),/67 GiB|quote/);
  await page.evaluate(()=>window.announce());
  await ask.waitFor({state:"detached"});
  await page.keyboard.press("Meta+i");
  await ask.waitFor();
  assert.equal(await quote.count(),0);
});

test("continue diagnosis only quotes a reviewed conclusion and waits for a new Enter", async (t) => {
  const page = await macShell(t);
  const pane = page.locator(".pane.current");
  const ask = pane.getByLabel("向 AI 提问", {exact:true});
  await pane.locator(".xterm-rows").getByText(/dev@private/).first().waitFor();
  await pane.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText("根目录");
  await ask.press("Enter");
  await pane.getByText("执行并解读").waitFor();
  await page.keyboard.press("Enter");
  await ask.waitFor({state:"detached"});
  await page.evaluate(()=>window.finishStep(1,"root-volume 67Gi unused"));
  const next = pane.getByRole("button",{name:"引用结论并继续排查",exact:true});
  await next.waitFor();
  const before = await page.evaluate(()=>window.keys);
  if (process.env.ZT_SCREEN_DIR) await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/continue.png"});
  await next.click();
  await pane.getByText("执行并解读").waitFor();
  const {asks,keys} = await page.evaluate(()=>({asks:window.asks,keys:window.keys}));
  assert.equal(asks.length,2);
  assert.deepEqual(keys,before);
  assert.deepEqual(asks[1].history,[]);
  assert.equal(asks[1].automatic,false);
  assert.equal(asks[1].revision,"v1");
  assert.match(asks[1].quote.text,/67 GiB/);
  assert.match(asks[1].question,/根目录.*退出码 1/);
  assert.doesNotMatch(JSON.stringify(asks[1]),/root-volume|private-mac|df -h/);
  await ask.press("Enter");
  await ask.waitFor({state:"detached"});
  await page.evaluate(()=>window.finishStep(0,"running"));
  await pane.getByText(/继续排查 · 第 3 步/).waitFor();
  assert.equal(await page.evaluate(()=>window.explanations.at(-1).question),"根目录");
  assert.equal(await page.evaluate(()=>window.asks.length),2);
});

test("long-output notes show the bounded visible tail, stay through resize and never resubmit",async t=>{
  const page=await macShell(t, "macbook");
  await page.setViewportSize({width:856,height:435});
  const root=page.locator(".pane.current");
  await root.locator(".xterm-rows").getByText(/dev@macbook/).first().waitFor();
  await root.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText("cat service.log");
  await page.keyboard.press("Enter");
  await page.evaluate(()=>window.finishStep(0,["failed first",...Array.from({length:43},(_,i)=>"ready "+i),"space 67Gi"].join("\r\n")));
  await root.getByRole("button",{name:"解读结果"}).waitFor();
  await page.keyboard.press("Tab");
  await page.waitForFunction(()=>!!window.finishAnswer);
  const sample = await page.evaluate(()=>window.explanations[0]);
  assert.equal(sample.command,"cat service.log");
  assert.equal(sample.sample,"tail");
  assert.doesNotMatch(sample.text,/failed first/);
  const summary=root.getByRole("note");
  await summary.getByText(new RegExp("仅可见的末尾 "+sample.text.split("\n").length+" 行")).waitFor();
  await page.setViewportSize({width:690,height:492});
  await summary.getByText("正在解读输出").waitFor();
  await page.evaluate(()=>window.finishAnswer());
  await summary.getByText(/根分区还剩/).waitFor();
  await page.setViewportSize({width:710,height:400});
  await summary.getByText(/根分区还剩/).waitFor();
  assert.equal(await page.evaluate(()=>window.explanations.length),1);
  await page.keyboard.press("Escape");
  await summary.waitFor({state:"hidden"});
});

for (const platform of ["Linux","Windows NT 10.0"]) {
  test("M3 " + platform + " a completed command is still explainable after reflow before Tab", async t => {
    const page = await shellFixture(t, platform, "private-host");
    const win = platform.startsWith("Windows");
    const pane = page.locator(".pane.current");
    const input = pane.locator(".xterm-helper-textarea");
    const rows = pane.locator(".xterm-rows");
    const hint = pane.getByRole("button", {name:"解读结果",exact:true});
    const command = win ? "Get-PSDrive" : "df -h";
    await rows.getByText(win ? /Fixture/ : /private-host/).first().waitFor();
    await input.focus();
    await page.keyboard.insertText(command);
    await page.waitForFunction(cmd => document.querySelector(".pane.current .xterm-rows").innerText.trim().endsWith(cmd),command);
    await page.keyboard.press("Enter");
    await page.evaluate(() => window.finishStep(0, "91% /"));
    await hint.waitFor();
    const size = await pane.locator(".live-footer").innerText();
    await page.setViewportSize({width:850,height:520});
    await page.waitForFunction(old => document.querySelector(".pane.current .live-footer").innerText !== old, size);
    await page.waitForTimeout(150);
    assert.ok(await hint.isVisible());
    await hint.hover();
    assert.match(await hint.getAttribute("title"), /最近一次输出 · 1 行 · 包含本次命令 · 退出码 0/);
    assert.equal(await page.evaluate(()=>window.explanations.length),0);
    await input.focus();
    await page.keyboard.press("Tab");
    await pane.getByRole("note").getByText("使用率是 91%。",{exact:true}).waitFor();
    const requests = await page.evaluate(() => window.explanations);
    assert.equal(requests.length,1);
    assert.equal(requests[0].text,"91% /");
    assert.equal(requests[0].command,command);
    assert.deepEqual(await page.evaluate(()=>window.keys),[command,"\r"]);
  });
}
