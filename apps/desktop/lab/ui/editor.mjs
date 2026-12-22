import assert from "node:assert/strict";
import { test } from "node:test";
import { editorPage } from "./fixtures.mjs";

test("Windows opens local scripts through the picker, edits, saves and restores without sending paths or terminal input", async t => {
  const { page } = await editorPage(t, "Windows NT 10.0");
  const docs = () => page.evaluate(() => window.docs);
  const pane = page.locator(".pane.current .doc-editor");
  const source = pane.locator(".cm-content");
  await page.locator(".live-footer").getByText("已连接").waitFor();
  assert.equal(await page.getByLabel("定位服务配置").count(), 0);
  await page.getByRole("button", {name:"打开文件", exact:true}).click();
  await pane.locator(".doc-format").getByText("Shell", {exact:true}).waitFor();
  assert.deepEqual(await docs(), [{op:"pick"}]);
  await pane.getByRole("button", {name:"AI 问答与修改"}).waitFor();
  await source.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("# test the draft");
  await pane.getByLabel("未保存", {exact:true}).waitFor();
  await page.keyboard.press("Control+s");
  await pane.getByText("已保存并核验").waitFor();
  const saved = (await docs()).at(-1);
  assert.deepEqual(saved, {op:"save", id:"check.sh", text:saved.text});
  assert.match(saved.text, /test the draft/);
  await pane.getByTitle("恢复上一版").click();
  await pane.getByRole("button", {name:"应用到草稿", exact:true}).click();
  assert.doesNotMatch(await source.innerText(), /test the draft/);
  await page.locator(".tab-name").getByText("本地 PowerShell").click();
  await page.keyboard.press("Control+Shift+o");
  await source.waitFor();
  assert.deepEqual((await docs()).at(-1), {op:"pick"});
  assert.doesNotMatch(await source.innerText(), /test the draft/);
  assert.deepEqual(await page.evaluate(() => window.typed), []);
});

test("document editor opens via SFTP, protects dirty files, limits AI edits and isolates markup previews", async (t) => {
  const {page,network} = await editorPage(t);
  await page.getByTitle("新建标签", { exact: true }).click();
  await page.getByRole("button", { name: "文件传送", exact: true }).click();
  await page.getByRole("button", { name: "传送文件" }).click();
  const shot = async (name) => {
    if (process.env.ZT_SCREEN_DIR) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: process.env.ZT_SCREEN_DIR + "/" + name + ".png" });
    }
  };
  const docs = () => page.evaluate(() => window.docs);
  const pane = page.locator(".pane.current .doc-editor");
  const button = (name) => pane.getByRole("button", { name, exact: true });
  const source = pane.locator(".cm-content");
  const file = (name) => page.locator(".fm-entry").getByText(name, { exact: true });
  await file("nginx.conf").dblclick({ modifiers: ["Alt"] });
  await source.waitFor();
  assert.deepEqual((await docs())[0], {
    op: "remote",
    target: { host_id: "saved", revision: "v1" },
    path: "/etc/nginx/nginx.conf",
  });
  assert.ok(await page.locator(".file-manager").isVisible());
  await button("解读").click();
  await pane.getByText(/通常返回 413/).waitFor();
  assert.equal((await docs()).length, 1);
  await shot("editor-split");
  await page.locator(".tab-name").filter({ hasText: "nginx.conf" }).dblclick();
  await button("AI 问答与修改").click();
  await pane.getByLabel("文档问题或修改要求").fill("把上传限制改成 50m");
  await pane.getByRole("button", { name: /选中相关配置/ }).click();
  await button("发送文档问题").click();
  await pane.locator(".doc-diff .added").getByText(/50m/).waitFor();
  assert.match(await source.innerText(), /10m;/);
  assert.equal((await docs()).at(-1).excerpt, "    client_max_body_size 10m;");
  assert.equal((await docs()).filter((r) => r.op === "save").length, 0);
  await shot("editor-diff");
  await button("应用到草稿").click();
  assert.match(await source.innerText(), /50m;/);
  await page.locator(".tab.active .tab-x").click();
  await page
    .getByRole("dialog")
    .getByText(/未保存/)
    .waitFor();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.keyboard.press("Meta+s");
  await pane.getByText("远程文件已保存并核验").waitFor();
  assert.match((await docs()).at(-1).text, /50m;/);
  await pane.getByTitle("恢复上一版").click();
  await button("应用到草稿").click();
  assert.match(await source.innerText(), /10m;/);
  await page.evaluate(() => {
    window.conflict = true;
  });
  await button("保存").click();
  await pane
    .getByRole("alert")
    .getByText(/原文件已被改动/)
    .waitFor();
  assert.match(await source.innerText(), /10m;/);
  await pane.getByTitle("重新载入文件").click();
  await button("放弃并重新载入").click();
  await pane.getByText("已重新载入").waitFor();
  assert.match(await source.innerText(), /50m;/);
  await page.locator(".tab.active .tab-x").click();
  for (const name of ["README.md", "index.html"]) {
    await file(name).dblclick();
    await button("预览").click();
    await pane.locator(".doc-preview h1").waitFor();
    assert.equal(
      await pane
        .locator(
          ".doc-preview script, .doc-preview a, .doc-preview iframe, .doc-preview img, .doc-preview style, .doc-preview input, .doc-preview svg",
        )
        .count(),
      0,
    );
    assert.equal(await page.evaluate(() => window.bad), undefined);
    assert.equal(network.length, 0);
    if (name.endsWith("md")) {
      assert.deepEqual((await docs()).at(-1), { op: "local", session: "session", token: "local-0" });
      await shot("editor-md");
    }
    await page.locator(".tab.active .tab-x").click();
  }
  await page.keyboard.press("Meta+o");
  await source.getByText("memory_limit", { exact: true }).waitFor();
  await source.getByText("memory_limit", { exact: true }).click();
  await pane.getByLabel("解读范围").selectOption("line");
  await button("解读").click();
  await pane.getByText(/单个 PHP/).waitFor();
  await page.setViewportSize({ width: 540, height: 400 });
  await shot("editor-ini");
  await pane.getByTitle(/查找与替换/).click();
  await pane.locator(".cm-search input").first().waitFor();
  assert.equal((await docs()).filter((d) => d.op === "ask").length, 1);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1120, height: 700 });
  await source.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("; local draft");
  await page.locator(".tab-name").filter({ hasText: "本地 zsh" }).click();
  await page.locator(".live-ai-toggle").click();
  const prompt = page.getByLabel("向 AI 提问", { exact: true });
  await prompt.fill("帮我修改 /etc/php.ini:2 的内存上限");
  await prompt.press("Enter");
  await pane.getByLabel("文档问题或修改要求").waitFor();
  assert.deepEqual((await docs()).at(-1), { op: "path", path: "/etc/php.ini" });
  assert.match(await source.innerText(), /local draft/);
  assert.equal(await pane.getByLabel("解读范围").inputValue(), "line");
  assert.equal(await pane.getByLabel("文档问题或修改要求").inputValue(), "帮我修改 当前文档 的内存上限");
  assert.equal((await docs()).filter((d) => d.op === "ask").length, 1);
});

test("service workflow links two drafts and requires save, check and explicit reload", async (t) => {
  const {page} = await editorPage(t);
  const pane = page.locator(".pane.current .doc-editor");
  const button = name => pane.getByRole("button",{name,exact:true});
  const docs = op => page.evaluate(op=>window.docs.filter(d=>d.op===op),op);
  const shot = async name => {
    if (process.env.ZT_SCREEN_DIR) await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/"+name+".png"});
  };
  await page.locator(".live-footer").getByLabel("定位服务配置").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("排查目标").fill("网站上传失败，把上传限制改到 50M");
  await dialog.getByText("定位 Nginx").click();
  await dialog.getByText("定位 PHP-FPM").click();
  await dialog.getByLabel("nginx.conf").check();
  await dialog.getByLabel("php.ini").check();
  await shot("finder");
  await dialog.getByText(/打开所选文档/).click();
  await pane.getByLabel("nginx.conf").check();
  assert.equal((await docs("linked")).length,0);
  assert.deepEqual((await docs("found")).map(d=>d.target),[null,null]);
  await button("发送文档问题").click();
  await button("全部应用到草稿").waitFor();
  assert.equal(await pane.locator(".doc-change").count(),2);
  const linked = (await docs("linked"))[0];
  assert.equal(linked.parts.length,2);
  assert.doesNotMatch(JSON.stringify(linked),/server_name|memory_limit|upstream/);
  await shot("linked");
  await button("全部应用到草稿").click();
  assert.match(await pane.locator(".cm-content").innerText(),/55M/);
  assert.equal((await docs("save")).length,0);
  await button("保存").click();
  await button("检查配置").click();
  await pane.getByText(/其他关联文档尚未保存/).waitFor();
  assert.equal(await button("确认重载").isDisabled(),true);
  await page.locator(".tab-name").filter({hasText:"nginx.conf"}).click();
  assert.match(await pane.locator(".cm-content").innerText(),/50m;/);
  await button("保存").click();
  await page.evaluate(()=>{window.invalid=true;});
  await button("检查配置").click();
  await pane.getByText(/重载已阻止/).waitFor();
  assert.equal(await button("确认重载").isDisabled(),true);
  await page.evaluate(()=>{window.invalid=false;});
  await button("检查配置").click();
  await pane.getByText(/已核对 2 个文件/).waitFor();
  assert.equal((await docs("reload_service")).length,0);
  await shot("check");
  await button("确认重载").click();
  await pane.getByText(/新的工作进程/).waitFor();
  assert.equal((await docs("reload_service")).length,1);
  assert.equal(await button("确认重载").isDisabled(),true);
  await button("对比并回退").click();
  await pane.getByRole("combobox",{name:"历史版本"}).selectOption("older");
  await pane.locator(".doc-diff .added").getByText(/2m;/).waitFor();
  await button("应用到草稿").click();
  assert.match(await pane.locator(".cm-content").innerText(),/2m;/);
  assert.equal((await docs("save")).length,2);
});

test("Linux shell documents reuse the directory from Bash at the time of the listing", async (t) => {
  const { page } = await editorPage(t, "Linux");
  const pane = page.locator(".pane.current");
  await pane.locator(".xterm-rows").getByText(/README/).waitFor();
  const screen = pane.locator(".xterm-screen");
  const { width, height } = await screen.boundingBox();
  const [, cols, rows] = (await pane.locator(".live-footer").innerText()).match(/(\d+) × (\d+)/);
  await screen.click({ position: { x: 3.5 * width / cols, y: 1.5 * height / rows } });
  await pane.locator(".doc-coords").waitFor();
  assert.deepEqual(await page.evaluate(() => window.docs), [{ op: "path", path: "/srv/README.md" }]);
  assert.deepEqual(await page.evaluate(() => window.typed), []);
});

test("shell documents use the printed path and current host without writing to the PTY", async (t) => {
  const { page } = await editorPage(t);
  const pane = page.locator(".pane.current");
  const shell = pane.locator(".xterm-screen");
  const dialog = page.getByRole("dialog");
  const field = dialog.getByLabel("文件绝对路径");
  const fileButton = pane.locator(".live-footer").getByLabel("打开文件");
  const closeDoc = async () => {
    await page.locator(".tab.active .tab-x").click();
    await shell.waitFor();
  };
  const opens = () => page.evaluate(() => window.docs.filter((d) => d.op !== "close"));
  const point = async (x, y) => {
    const { width, height } = await shell.boundingBox();
    const [, cols, rows] = (await pane.locator(".live-footer").innerText()).match(/(\d+) × (\d+)/);
    return { x: ((x + 0.5) * width) / cols, y: ((y + 0.5) * height) / rows };
  };
  await pane
    .locator(".xterm-rows")
    .getByText(/README/)
    .first()
    .waitFor();
  const start = await point(8, 0), end = await point(15, 0);
  const bounds = await shell.boundingBox();
  await page.mouse.move(bounds.x + start.x, bounds.y + start.y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + end.x, bounds.y + end.y, { steps: 6 });
  await page.mouse.up();
  assert.equal((await opens()).length, 0);
  await shell.click({ position: await point(10, 0) });
  await pane.locator(".doc-coords").getByText(/3 行/).waitFor();
  assert.deepEqual((await opens())[0], { op: "path", path: "/tmp/README.md" });
  await closeDoc();
  await shell.click({ position: await point(3, 2) });
  await pane.locator(".doc-coords").waitFor();
  assert.deepEqual((await opens()).at(-1), { op: "shell", target: null, session: 1, directory: 9, path:"README.md" });
  await closeDoc();
  await fileButton.click();
  await field.fill("nginx.conf");
  assert.equal(await dialog.getByRole("button", { name: "打开", exact: true }).isDisabled(), true);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await page.getByTitle("新建标签", { exact: true }).click();
  await dialog.getByRole("button", { name: "连接", exact: true }).click();
  await pane.locator(".xterm-rows").getByText(/nginx/).first().waitFor();
  const target = { host_id: "saved", revision: "v1" };
  await shell.hover({position: await point(3,4)});
  if (process.env.ZT_SCREEN_DIR) await page.screenshot({path: process.env.ZT_SCREEN_DIR + "/click-file.png"});
  for (const [row, path] of [[4, "/etc/nginx/nginx.conf"], [7, "/other/nginx.conf"], [9, "/etc/php.ini"], [11, "~/docs/README.md"]]) {
    const count = (await opens()).length;
    await shell.click({ position: await point(3, row) });
    await pane.locator(".doc-coords").waitFor();
    assert.equal(await dialog.count(), 0);
    assert.equal((await opens()).length, count + 1);
    assert.deepEqual((await opens()).at(-1), { op: "remote", target, path });
    await closeDoc();
  }
  const count = (await opens()).length;
  await shell.click({ position: await point(3, 13) });
  await dialog.getByText(/没有可识别的目录/).waitFor();
  assert.equal(await field.inputValue(), "unknown.ini");
  assert.equal(await dialog.getByRole("alert").count(), 0);
  assert.equal((await opens()).length, count);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await shell.click({ position: await point(34, 0) });
  await pane.locator(".doc-coords").getByText(/6 行/).waitFor();
  assert.deepEqual((await opens()).at(-1), { op: "remote", target, path: "/etc/nginx/nginx.conf" });
  await closeDoc();
  await shell.click({ position: await point(10, 1), modifiers: ["Meta"] });
  await pane.locator(".doc-coords").getByText(/2 行/).waitFor();
  await closeDoc();
  await shell.click({ position: await point(10, 1), button: "right" });
  const menu = page.getByRole("menu");
  await menu.getByText("php.ini").waitFor();
  if (process.env.ZT_SCREEN_DIR) await page.screenshot({ path: process.env.ZT_SCREEN_DIR + "/shell-menu.png" });
  await menu.getByRole("menuitem", { name: "在右侧打开" }).click();
  await pane.locator(".doc-coords").getByText(/2 行/).waitFor();
  assert.ok(await page.locator(".xterm-screen:visible").count());
  await closeDoc();
  await page.keyboard.press("Meta+o");
  await field.fill("/etc/missing.ini");
  await field.press("Enter");
  await dialog
    .getByRole("alert")
    .getByText(/未能读写/)
    .waitFor();
  await field.fill("/srv/站点 1/php.ini:4");
  if (process.env.ZT_SCREEN_DIR) await page.screenshot({ path: process.env.ZT_SCREEN_DIR + "/shell-open.png" });
  await field.press("Enter");
  await pane.locator(".doc-coords").getByText(/4 行/).waitFor();
  assert.deepEqual((await opens()).at(-1), { op: "remote", target, path: "/srv/站点 1/php.ini" });
  await closeDoc();
  await page.setViewportSize({ width: 540, height: 510 });
  await page.waitForFunction(() =>
    document.querySelector(".pane.current .xterm-rows").children[3]?.innerText.includes("md:3"),
  );
  await shell.click({ position: await point(4, 3), modifiers: ["Alt"] });
  await pane.locator(".doc-coords").getByText(/3 行/).waitFor({ state: "attached" });
  assert.deepEqual((await opens()).at(-1), { op: "remote", target, path: "/srv/示例/README.md" });
  await closeDoc();
  await fileButton.click();
  await dialog.getByText("浏览远程文件").click();
  await pane.locator('[data-file-side="remote"]').getByText("nginx.conf", { exact: true }).click({ button: "right" });
  await menu.getByRole("menuitem", { name: "打开", exact: true }).click();
  await pane.locator(".doc-place").getByText("/etc/nginx/nginx.conf").waitFor();
  assert.deepEqual((await opens()).at(-1), { op: "remote", target, path: "/etc/nginx/nginx.conf" });
  assert.deepEqual(await page.evaluate(() => window.typed), []);
});

test("a slow remote document opens in the background after switching to a terminal",async t=>{
  const {page}=await editorPage(t);
  await page.getByTitle("新建标签",{exact:true}).click();
  await page.getByRole("button",{name:"文件传送",exact:true}).click();
  await page.getByRole("button",{name:"传送文件"}).click();
  await page.evaluate(()=>{
    const api=window.__TAURI_INTERNALS__, invoke=api.invoke;
    api.invoke=async (cmd,args)=>{
      if(cmd==="document") await new Promise(resolve=>window.continueFile=resolve);
      return invoke(cmd,args);
    };
  });
  await page.getByRole("button",{name:"check.sh",exact:true}).dblclick();
  await page.waitForFunction(()=>!!window.continueFile);
  await page.locator(".tab-name").filter({hasText:"本地 zsh"}).click();
  await page.evaluate(()=>window.continueFile());
  await page.locator(".tab-name").filter({hasText:"check.sh · 演练主机"}).waitFor();
  assert.match(await page.locator(".tab.active").innerText(),/本地 zsh/);
  assert.equal(await page.locator(".pane:visible .doc-editor").count(),0);
});

test("H1 clicking the tail of a bare script with spaces opens only the full file in its original directory", async t => {
  const sample = "\x1b]633;" + "ab".repeat(16) + ";D;0;2f737276\x07$ echo deploy*\r\ndeploy prod.sh\r\n$ ";
  const { page } = await editorPage(t, "Linux", sample);
  const pane = page.locator(".pane.current");
  const screen = pane.locator(".xterm-screen");
  await pane.locator(".xterm-rows").getByText(/deploy prod.sh/).first().waitFor();
  const [, cols, rows] = (await pane.innerText()).match(/(\d+)\s*×\s*(\d+)/);
  const {width, height} = await screen.boundingBox();
  await screen.click({ position: { x: 10.5 * width / cols, y: 1.5 * height / rows } });
  await pane.locator(".doc-coords").waitFor();
  assert.deepEqual(await page.evaluate(() => window.docs), [
    { op: "path", path: "/srv/deploy prod.sh" },
  ]);
  assert.deepEqual(await page.evaluate(() => window.typed), []);
});

test("H1 an ambiguous pair of bare script names requires a choice before opening either file", async t => {
  const sample = "\x1b]633;" + "ab".repeat(16) + ";D;0;2f737276\x07$ echo stage*\r\nstage.sh prod.sh\r\n$ ";
  const { page } = await editorPage(t, "Linux", sample);
  const pane = page.locator(".pane.current");
  const screen = pane.locator(".xterm-screen");
  await pane.locator(".xterm-rows").getByText(/stage.sh prod.sh/).first().waitFor();
  const [,cols,rows]=(await pane.innerText()).match(/(\d+)\s*×\s*(\d+)/);
  const {width,height}=await screen.boundingBox();
  await screen.click({position:{x:12.5*width/cols,y:1.5*height/rows}});
  const chooser = page.getByRole("menu",{name:"请选择完整文件名"});
  await chooser.waitFor();
  assert.deepEqual(await page.evaluate(()=>window.docs),[]);
  await chooser.getByRole("menuitem",{name:"/srv/prod.sh",exact:true}).waitFor();
  await chooser.getByRole("menuitem",{name:"/srv/stage.sh prod.sh",exact:true}).click();
  await pane.locator(".doc-coords").waitFor();
  assert.deepEqual(await page.evaluate(()=>window.docs),[{op:"path",path:"/srv/stage.sh prod.sh"}]);
  await pane.locator(".cm-content").getByText(/chosen long name/).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.typed),[]);
});
