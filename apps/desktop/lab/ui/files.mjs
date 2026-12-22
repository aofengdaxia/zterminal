import assert from "node:assert/strict";
import { test } from "node:test";
import { createPage, visit, fileWorkspace, fileQueuePage, databasePage, menu, editorPage } from "./fixtures.mjs";

test("Mac file manager scopes typed paths, preview, edit and both drag directions to the displayed folders", async t => {
  const {page,files,left,right,entry,local,remote,go,actions,click}=await fileWorkspace(t);
  const dialog=page.getByRole("dialog");
  await entry(left, "Projects").dblclick();
  await entry(left, "app.py").waitFor();
  assert.equal(await local.inputValue(), "~/Projects");
  await go(local, "~/Projects/web-api/");
  await go(remote, "/srv/web-api/");
  await page.waitForFunction(() => [...document.querySelectorAll(".file-address input")].every(i => i.value.endsWith("web-api")));
  await go(remote, "/missing");
  await right.getByRole("alert").waitFor();
  assert.equal(await remote.inputValue(), "/missing");
  assert(await entry(right,"上传文件").isDisabled());
  await click(right, "保留当前目录 /srv/web-api");
  assert.equal(await remote.inputValue(), "/srv/web-api");
  await entry(right, "logs").dblclick();
  await entry(right, "today.log").waitFor();
  assert.equal(await remote.inputValue(), "/srv/web-api/logs");
  await click(right, "上一级");
  await entry(right, "access.log").dblclick();
  await files.getByText(/已打开只读副本/).waitFor();
  await entry(left, "app.py").dblclick();
  assert.deepEqual((await actions()).map(a => [a.op, a.action.op]), [["remote", "preview"], ["local", "preview"]]);
  assert.deepEqual((await actions())[1], { op: "local", token: "local-4", action: { op: "preview" } });
  await click(files, "关闭提示");
  const drag = async (source, target) => {
    const box = await source.boundingBox();
    const dest = await target.boundingBox();
    await page.mouse.move(box.x + 32, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(dest.x + dest.width / 2, dest.y + dest.height * 0.65, { steps: 7 });
    await target.locator(".file-drop").waitFor();
  };
  if (process.env.ZT_FILES_SCREENSHOTS) {
    await page.screenshot({ path: process.env.ZT_FILES_SCREENSHOTS + "/files.png" });
  }
  await drag(entry(left, "app.py"), right);
  if (process.env.ZT_FILES_SCREENSHOTS) await page.screenshot({ path: process.env.ZT_FILES_SCREENSHOTS + "/drag.png" });
  await page.mouse.up();
  await files.getByText("已校验并上传文件").waitFor();
  assert.deepEqual((await actions()).at(-1), { op: "upload", directory: "/srv/web-api", token: "local-4" });
  await drag(entry(right, "access.log"), left);
  await page.mouse.up();
  await files.getByText("已校验并下载文件").waitFor();
  assert.deepEqual((await actions()).at(-1), {
    op: "download", source: "/srv/web-api/access.log", folder: "folder-id", bytes: 85723,
  });
  // Context actions always address the clicked item, not an older selection.
  const contextMenu = page.getByRole("menu");
  const item = (label) => contextMenu.getByRole("menuitem", { name: label, exact: true });
  const rightClick = (pane, name) => entry(pane, name).click({ button: "right" });
  await entry(left, "nginx.conf").click();
  await rightClick(left, "app.py");
  assert.equal(await entry(left, "app.py").getAttribute("aria-pressed"), "true");
  await item("上传").waitFor();
  assert.equal(await item("复制远程路径").count(), 0);
  await item("重命名").click();
  const localName = left.getByLabel("新名称");
  assert.equal(await localName.inputValue(), "app.py");
  await localName.press("Escape");
  await entry(left, "app.py").press("Shift+F10");
  await item("快速查看").waitFor();
  await page.keyboard.press("End");
  assert.ok(await item("删除").evaluate((el) => el === document.activeElement));
  await page.keyboard.press("Escape");
  await contextMenu.waitFor({ state: "detached" });
  assert.ok(await entry(left, "app.py").evaluate((el) => el === document.activeElement));
  await entry(right, "server.py").click();
  await rightClick(right, "app.conf");
  await item("在右侧打开").waitFor();
  assert.ok(await item("下载").isEnabled());
  await item("复制远程路径").waitFor();
  if (process.env.ZT_FILES_SCREENSHOTS)
    await page.screenshot({ path: process.env.ZT_FILES_SCREENSHOTS + "/file-menu.png" });
  await item("复制远程路径").click();
  assert.equal(await page.evaluate(() => window.copied), "/srv/web-api/app.conf");
  await rightClick(left, "app.py");
  await page.mouse.click(28, 100);
  await contextMenu.waitFor({ state: "detached" });
  assert.equal((await actions()).length, 4);
  const external = async (pane, kind, token) => {
    const box = await pane.boundingBox();
    await page.evaluate(event => window.dropReceiver.onmessage(event),
      { kind, token, x: box.x + 40, y: box.y + 210 });
  };
  await external(left, "drop", "bad-side");
  await external(right, "drop", null);
  await files.getByRole("alert").getByText(/每次从 Finder/).waitFor();
  assert.equal((await actions()).length, 4);
  await external(right, "hover");
  await right.locator(".file-drop").waitFor();
  await external(right, "drop", "once");
  await files.getByText("已校验并上传文件").waitFor();
  assert.deepEqual((await actions()).at(-1), { op: "upload", directory: "/srv/web-api", drop_token: "once" });
  await rightClick(right, "server.py");
  await item("重命名").click();
  const name = right.getByLabel("新名称");
  await name.fill("../outside");
  assert.ok(await right.getByTitle("保存名称").isDisabled());
  await go(name, "app.conf");
  await files
    .getByRole("alert")
    .getByText(/目标已存在/)
    .waitFor();
  await go(name, "worker.py");
  await entry(right, "app.conf").click();
  await rightClick(right, "worker.py");
  await item("删除").click();
  assert.equal((await actions()).at(-1).entry.name, "worker.py");
  await files.getByText("已取消操作").waitFor();
  assert.equal((await actions()).at(-1).action.op, "delete");
  await entry(right, "worker.py").waitFor();
  await click(left, "选择本机目录");
  await page.waitForFunction(() => document.querySelector('[aria-label="本机地址栏"]').value === "@/");
  assert.equal(await remote.inputValue(), "/srv/web-api");
  await left.getByText("本机 · 交付目录").waitFor();
  await entry(left, "app.py").press("F2");
  await go(left.getByLabel("新名称"), "local.py");
  assert.deepEqual((await actions()).at(-1), {
    op: "local",
    token: "local-4",
    action: { op: "rename", name: "local.py" },
  });
  await rightClick(left, "app.py");
  await item("删除").click();
  await files.getByText("已取消操作").waitFor();
  assert.deepEqual((await actions()).at(-1), { op: "local", token: "local-4", action: { op: "delete" } });
  await page.setViewportSize({ width: 540, height: 400 });
  for (const pane of [left, right]) {
    assert.ok(await pane.evaluate(n => n.scrollWidth <= n.clientWidth));
    assert.ok(await pane.locator(".fm-head").evaluate(head => {
      const rect = head.getBoundingClientRect();
      return [...head.querySelectorAll("button")].every(btn => {
        const item = btn.getBoundingClientRect();
        return !item.height || (item.top >= rect.top - 1 && item.bottom <= rect.bottom + 1);
      });
    }), "compact sort controls fit the sticky header");
  }
  await rightClick(right, "启动说明.txt");
  const bounds = await contextMenu.boundingBox();
  assert.ok(
    bounds && bounds.x >= 0 && bounds.x + bounds.width <= 540 && bounds.y >= 0 && bounds.y + bounds.height <= 400,
  );
  await page.keyboard.press("Escape");
  await right.locator(".fm-head").click({ button: "right" });
  await item("刷新目录").waitFor();
  assert.equal(await item("删除").count(), 0);
  await page.keyboard.press("Escape");
  if (process.env.ZT_FILES_SCREENSHOTS)
    await page.screenshot({ path: process.env.ZT_FILES_SCREENSHOTS + "/compact.png" });
  await external(right, "drop", "slow");
  await files.getByText(/正在上传/).waitFor();
  await page.getByTitle("关闭 文件 · 杭州测试机", { exact: true }).click();
  await dialog.getByText(/关闭可能中断文件操作/).waitFor();
  await dialog.getByText("取消", { exact: true }).click();
  await page.evaluate(() => window.transferDone());
  await files.getByText("已校验并上传文件").waitFor();
  await external(right, "drop", "conflict");
  await entry(files, "另存版本").click();
  await files.getByText(/已另存为 app-abc12345.py/).waitFor();
  await external(right, "drop", "background");
  await entry(files, "暂停").waitFor();
  await page.getByTitle("关闭 文件 · 杭州测试机", { exact: true }).click();
  await files.waitFor({ state: "detached" });
  await page.evaluate(() => window.requestClose(21));
  await dialog.getByText(/退出应用可能中断传输/).waitFor();
  await entry(dialog, "取消").click();
  await page.setViewportSize({ width: 1090, height: 690 });
  await menu(page, "任务记录");
  const jobs = page.locator(".live-tasks");
  const detail = jobs.locator(".job-details");
  await detail.getByText("file-job-background").waitFor();
  await page.getByText("真实任务", { exact: true }).waitFor();
  await entry(detail, "暂停").click();
  await entry(detail, "继续传输").click();
  await entry(detail, "取消传输").click();
  await entry(detail, "确认取消").click();
  await detail.locator("header").first().getByText("已取消").waitFor();
  await jobs.getByLabel("搜索传输任务").fill("找不到");
  await jobs.getByText("没有匹配的任务").waitFor();
  await jobs.getByLabel("搜索传输任务").fill("tester");
  await detail.getByText("/srv/web-api/app.py").waitFor();
  await page.evaluate(() => {
    window.task.status = "unknown";
  });
  await jobs.getByTitle("刷新传输任务").click();
  await detail.getByText(/不会重试/).waitFor();
  assert.equal(await entry(detail, "继续传输").count(), 0);
  await entry(detail, "仅移除记录").click();
  await entry(detail, "确认移除").click();
  await jobs.getByText("暂无传输任务").waitFor();
});

test("Mac file browser keeps independent histories on errors, creates safe folders, sorts and supports explicit save locations", async (t) => {
  const { page, files, left, right, entry, remote, local, go, click, actions, sent } = await fileQueuePage(t);
  await go(remote, "/missing");
  await right
    .getByRole("alert")
    .getByText(/missing/)
    .waitFor();
  await entry(right, "重试").click();
  await right.getByText(/无法打开/).waitFor();
  await click(right, "后退");
  await page.waitForFunction(
    () => document.querySelector('[aria-label="远程地址栏"]').value === "/home/tester",
  );
  assert.equal(await local.inputValue(), "~/Projects");
  await click(right, "前进");
  await entry(left, "app.py").press("Alt+ArrowLeft");
  await entry(left, "Projects").waitFor();
  await entry(left, "Projects").press("Alt+ArrowRight");
  await entry(left, "app.py").waitFor();
  assert.equal(await remote.inputValue(), "/srv/web-api");
  await click(left, "新建文件夹");
  const name = left.getByLabel("文件夹名称");
  await name.fill("../bad");
  assert(await left.getByTitle("创建文件夹").isDisabled());
  await go(name, "本地包");
  await files.getByText("已新建文件夹 本地包").waitFor();
  await right.locator(".fm-head").click({ button: "right" });
  await page.getByRole("menuitem", { name: "新建文件夹" }).click();
  await go(right.getByLabel("文件夹名称"), "部署包");
  await files.getByText("已新建文件夹 部署包").waitFor();
  assert.deepEqual(await actions(), [
    { op: "create_local", folder: "folder-id", name: "本地包" },
    { op: "create_remote", directory: "/srv/web-api", name: "部署包" },
  ]);
  await entry(right, "按大小排序").click();
  assert.equal(await right.locator(".fm-row:has(.fm-send) .fm-name").first().innerText(), "access.log");
  await entry(right, "access.log").click({ button: "right" });
  await page.getByRole("menuitem", { name: "下载到其他目录…" }).click();
  await files.getByText("已校验并下载文件").waitFor();
  assert.equal((await sent())[0].folder, undefined);
  await entry(right, "app.conf").click({ button: "right" });
  await page.getByRole("menuitem", { name: "下载", exact: true }).click();
  await page.waitForFunction(() => window.transferResults.length === 2);
  assert.equal((await sent())[1].folder, "folder-id");
  await go(remote, "/missing");
  await entry(right, "重新连接").click();
  await entry(right, "access.log").waitFor();
  assert.equal(await remote.inputValue(), "/srv/web-api");
});

test("Mac file queue isolates conflicts, stops on unclear results and never resubmits past requests", async (t) => {
  const { page, files, left, right, entry, button, sent, answer, shot, panel } = await fileQueuePage(t);
  assert.equal(await files.getByRole("checkbox").count(), 0);
  await entry(left, "app.py").click();
  await entry(left, "nginx.conf").click({ modifiers: ["Shift"] });
  assert.equal(await left.locator(".fm-row.selected").count(), 4);
  await entry(left, "deploy.sh").click({ button: "right" });
  await page.getByRole("menuitem", { name: "上传所选" }).waitFor();
  assert.equal(await page.getByRole("menuitem", { name: "删除" }).count(), 0);
  await page.keyboard.press("Escape");
  await shot("selected");
  const source = await entry(left, "app.py").boundingBox();
  const dest = await right.boundingBox();
  await page.mouse.move(source.x + 25, source.y + 12);
  await page.mouse.down();
  await page.mouse.move(dest.x + 90, dest.y + 135, { steps: 8 });
  await page.mouse.up();
  await panel.getByText("确认上传 4 项").waitFor();
  await panel.getByText(/杭州测试机.*\/srv\/web-api/).waitFor();
  assert.equal((await sent()).length, 0);
  assert(await right.getByLabel("远程地址栏").isDisabled());
  await shot("queue-review");
  await answer(null, "destination_exists", "publication_unknown", null);
  await button("开始上传").click();
  await button("继续剩余 1 项").waitFor();
  assert.equal((await sent()).length, 3);
  assert.equal(await panel.locator(".unknown").count(), 1);
  assert.equal(await panel.locator(".conflict").count(), 1);
  await button("继续剩余 1 项").click();
  await panel.getByText("完成 2 / 4 · 重名 1 · 需核对 1").waitFor();
  assert.deepEqual(
    (await sent()).map((r) => r.token),
    ["local-4", "local-5", "local-6", "local-7"],
  );
  assert((await sent()).every((r) => r.directory === "/srv/web-api"));
  await shot("queue-done");
  await button("另存版本").click();
  await files
    .getByText(/已另存为 deploy-copy/)
    .first()
    .waitFor();
  assert.equal(await page.evaluate(() => window.versioned), "task-2");
  assert.equal((await sent()).length, 4);
  await panel.getByTitle("关闭队列").click();
  await left.getByTitle("筛选本页").click();
  await left.getByLabel("筛选本机文件").fill("conf");
  assert.equal(await left.locator(".fm-row.selected").count(), 0);
  assert.deepEqual(await left.locator(".fm-row .fm-name").allTextContents(), ["config","nginx.conf"]);
});

test("Mac file queue handles Finder, native picker, pausing after current, skipping, and downloads to displayed folder", async (t) => {
  const { page, files, right, entry, button, sent, answer, shot, panel } = await fileQueuePage(t);
  const selections = () => page.evaluate(() => window.selections);
  const dest = await right.boundingBox();
  await page.evaluate(
    (dest) =>
      window.dropReceiver.onmessage({
        kind: "drop",
        token: "finder-source",
        count: 2,
        x: dest.x + 40,
        y: dest.y + 100,
      }),
    dest,
  );
  await panel.getByText("确认上传 2 项").waitFor();
  await button("取消").click();
  assert.equal((await sent()).length, 0);
  assert.deepEqual(await selections(), [
    { op: "prepare", drop_token: "finder-source", directory: "/srv/web-api" },
    { op: "discard", batch: "native-selection" },
  ]);
  await button("上传文件").click();
  await panel.getByText("bundle.tar").waitFor();
  await answer("slow");
  await button("开始上传").click();
  await button("暂停后续").click();
  await page.evaluate(() => window.releaseUpload());
  await button("继续剩余 1 项").waitFor();
  assert.equal((await sent()).length, 1);
  await button("跳过剩余").click();
  await panel.getByText(/未发送 1/).waitFor();
  assert.deepEqual((await selections()).at(-1), { op: "discard", batch: "native-selection" });
  await panel.getByTitle("关闭队列").click();
  await right.getByRole("button", { name: "多选文件" }).click();
  await right.getByRole("checkbox", { name: "全选本页可传输文件" }).check();
  assert.equal(await right.locator(".fm-row.selected").count(), 4);
  await button("下载所选").click();
  await panel.getByText("确认下载 4 项").waitFor();
  await panel.getByText("本机 ~/Projects").waitFor();
  await page.setViewportSize({ width: 540, height: 400 });
  await shot("queue-compact");
  assert(await panel.evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
  await button("开始下载").click();
  await panel.getByText(/完成 4 \/ 4/).waitFor({ state: "attached" });
  const calls = await sent();
  assert.equal(calls.length, 5);
  assert.equal(calls[0].token, "one-use-0");
  assert(
    calls
      .slice(1)
      .every((r) => r.op === "download" && r.folder === "folder-id" && r.source.startsWith("/srv/web-api/")),
  );
  await panel.getByTitle("关闭队列").click();
  await page.setViewportSize({ width: 1100, height: 700 });
  await entry(right, "access.log").press("Control+a");
  assert.equal(await right.locator(".fm-row.selected").count(), 4);
  await entry(right, "access.log").press("Escape");
  assert.equal(await right.locator(".fm-row.selected").count(), 0);
  assert.equal(await files.getByRole("alert").count(), 0);
});

test("Mac file queue review can exclude individual files before sending any native request", async (t) => {
  const { button, sent, panel, shot } = await fileQueuePage(t);
  await button("上传文件").click();
  const include = (name) => panel.getByRole("checkbox",{ name: "本次传送 " + name });
  await include("bundle.tar").uncheck();
  await include("config.ini").uncheck();
  assert(await button("开始上传").isDisabled());
  await include("config.ini").check();
  await panel.getByText("确认上传 1 项").waitFor();
  assert.equal((await sent()).length, 0);
  await shot("queue-exclude");
  await button("开始上传").click();
  await panel.getByText("完成 1 / 1").waitFor();
  assert.deepEqual((await sent()).map((r) => r.token), ["one-use-1"]);
  assert.equal(await panel.locator("li").count(), 1);
});

test("SFTP folder queues review relative paths and stop before entering an existing directory", async (t) => {
  const {page,left,right,entry,panel,sent,answer} = await fileQueuePage(t, "Linux");
  await entry(left, "assets").click({ button: "right" });
  await page.getByRole("menuitem", { name: "上传文件夹…" }).click();
  await panel.getByText("assets/空目录").waitFor();
  assert.equal((await sent()).length, 0);
  assert.ok(await panel.getByLabel("本次传送 assets/空目录").isDisabled());
  assert.deepEqual(await page.evaluate(()=>window.selections.at(-1)),{
    op:"tree_upload", directory:"/srv/web-api", token:"local-0",
  });
  await answer("tree_exists");
  await panel.getByText("开始上传").click();
  await panel.getByText(/未发送 2/).waitFor();
  assert.deepEqual(await sent(), [{op:"tree", batch:"native-tree",token:"tree-0"}]);
  await panel.getByTitle("关闭队列").click();
  await entry(right, "current").click({ button: "right" });
  await page.getByRole("menuitem", { name: "下载文件夹…" }).click();
  await panel.getByText("current/test.sh").waitFor();
  assert.deepEqual(await page.evaluate(()=>window.selections.at(-1)), {
    op:"tree_download", source:"/srv/web-api/current", folder:"folder-id",
  });
  await panel.getByText("开始下载").click();
  await panel.getByText(/完成 3 \/ 3/).waitFor();
  assert.deepEqual((await sent()).slice(1).map(r=>r.token),["tree-0","tree-1","tree-2"]);
});

test("Mac file queue closing the tab stops sending the remaining files", async (t) => {
  const { page, files, left, button, sent, answer } = await fileQueuePage(t);
  await left.getByRole("button", { name: "多选文件" }).click();
  await left.getByRole("checkbox", { name: "全选本页可传输文件" }).check();
  await button("上传所选").click();
  await answer("slow");
  await button("开始上传").click();
  await button("暂停后续").waitFor();
  await page.getByTitle("关闭 文件 · 杭州测试机", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/尚未开始的文件/).waitFor();
  await dialog.getByRole("button", { name: /关闭/ }).last().click();
  await files.waitFor({ state: "detached" });
  await page.evaluate(() => window.releaseUpload());
  assert.equal((await sent()).length, 1);
});

test("Linux remote address submits only a directory request and preserves the native upload flow", async t => {
  const page = await createPage(t);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "Linux" });
    window.isTauri = true;
    window.fileRequests = [];
    const host = { id: "linux-id", revision: "version", fingerprint: "",
      profile: { alias: "应用测试机", login: "ops", environment: "测试", address: "test.invalid", port: 22, method: "password" } };
    let ready = false;
    window.__TAURI_INTERNALS__ = { transformCallback: () => 5, invoke: async (cmd, args) => {
      if (cmd === "open_terminal") return { id: 1, tag: null };
      if (cmd === "terminal_read") {
        if (ready) return new Promise(() => {});
        ready = true;
        return { kind: "ready" };
      }
      if (cmd === "watch_drops") { window.dropReceiver = args.receiver; return; }
      if (cmd === "manage_hosts" && args.request.op === "list") return { kind: "hosts", hosts: [host] };
      if (cmd === "manage_hosts" && args.request.op === "directory") {
        window.fileRequests.push(args.request);
        if (args.request.path === "/missing") return {kind:"error",code:"directory_unavailable"};
        const rows = ["20.txt","3.txt"].map((name,index)=>({name,kind:"file",bytes:5+index,modified:null}));
        const entries = args.request.path === "/srv/临时 文件" ? rows : [];
        return { kind: "directory", path: args.request.path ?? "/home/ops", entries, truncated: false };
      }
      if (cmd === "desktop_transfer") { window.fileRequests.push(args.request); throw "cancelled"; }
      if (!["terminal_input", "close_terminal", "terminal_history"].includes(cmd)) throw new Error(cmd);
    }};
  });
  await visit(page, "http://zt.invalid", true);
  await page.getByTitle("新建标签", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "文件传送", exact: true }).click();
  await dialog.getByRole("button", { name: "受管主机" }).click();
  await dialog.getByRole("button", { name: "传送文件" }).click();
  const files = page.locator(".linux-files");
  const input = files.getByLabel("远程地址栏");
  await files.getByText("目录为空").waitFor();
  await input.fill("/srv/临时 文件/");
  await input.press("Enter");
  await page.waitForFunction(() => window.fileRequests.length === 2);
  const target = { host_id: "linux-id", revision: "version" };
  assert.deepEqual(await page.evaluate(() => window.fileRequests.at(-1)), { op: "directory", target, path: "/srv/临时 文件", after: undefined });
  await input.fill("/wrong");
  await input.press("Escape");
  assert.equal(await input.inputValue(), "/srv/临时 文件");
  const { x, y } = await files.boundingBox();
  await page.evaluate(p => window.dropReceiver.onmessage(p), { kind: "drop", token: "ticket", x: x + 40, y: y + 100 });
  await files.getByText("已取消操作。").waitFor();
  assert.deepEqual(await page.evaluate(() => window.fileRequests.at(-1)),
    { op: "upload", target, directory: "/srv/临时 文件", drop_token: "ticket" });
  await input.fill("/missing");
  await input.press("Enter");
  await files.getByText(/无法打开.*missing/).waitFor();
  assert.equal(await input.inputValue(), "/missing");
  assert(await files.getByRole("button",{name:"上传文件"}).isDisabled());
  await files.getByTitle("后退").click();
  await files.getByText("目录为空").waitFor();
  await files.getByTitle("前进").click();
  await files.getByRole("button",{name:"按大小排序"}).click();
  assert.equal(await files.locator(".remote-name").first().innerText(),"3.txt");
  await files.locator(".remote-entry").filter({hasText:"20.txt"}).click({button:"right"});
  await page.getByRole("menuitem",{name:"下载并校验…"}).click();
  const submit = files.getByRole("button",{name:"校验并暂存"});
  assert(await submit.isDisabled());
  const checksum = files.getByPlaceholder("填入可信来源提供的 SHA-256");
  await checksum.fill("ab".repeat(32));
  assert(await submit.isEnabled());
  if(process.env.ZT_FILES_SCREENSHOTS)await page.screenshot({path:process.env.ZT_FILES_SCREENSHOTS+"/linux-files.png"});
  for(const width of [1024,390]){
    await page.setViewportSize({width,height:630});
    assert(await files.locator("nav").evaluate(nav =>
      nav.scrollWidth <= nav.clientWidth && [...nav.querySelectorAll("label")].every(label =>
        label.clientWidth > 0 && label.scrollWidth <= label.clientWidth)));
    if(width===390&&process.env.ZT_FILES_SCREENSHOTS)
      await page.screenshot({path:process.env.ZT_FILES_SCREENSHOTS+"/linux-narrow.png"});
  }
  await submit.click();
  assert.deepEqual(await page.evaluate(()=>window.fileRequests.at(-1)),{op:"download",target,source:"/srv/临时 文件/20.txt",bytes:5,sha256:"ab".repeat(32)});
});

test("Mac file selections work without checkboxes and survive local collapse and restore", async t => {
  const { page, files, left, right, entry, sent, shot } = await fileQueuePage(t);
  const checks = files.getByRole("checkbox");
  const toggle = left.getByRole("button", { name: "多选文件" });
  assert.equal(await checks.count(), 0);
  await entry(left, "app.py").click();
  await entry(left, "nginx.conf").click({ modifiers: ["Meta"] });
  assert.equal(await left.locator(".fm-row.selected").count(), 2);
  assert.equal(await checks.count(), 0);
  await left.getByTitle("筛选本页").click();
  assert.equal(await left.locator(".fm-row.selected").count(),2);
  await left.getByTitle("关闭筛选").click();
  assert.equal(await left.locator(".fm-row.selected").count(),2);
  await toggle.click();
  assert.ok(await left.getByLabel("选择 app.py").isChecked());
  await left.getByLabel("选择 deploy.sh").check();
  await toggle.click();
  assert.equal(await left.locator(".fm-row.selected").count(), 3);
  assert.equal(await checks.count(), 0);
  await left.getByLabel("折叠本机栏").click();
  await left.waitFor({state:"hidden"});
  await right.locator(".fm-destination").getByText("~/Projects").waitFor();
  await shot("remote-only");
  await entry(right, "access.log").click();
  await entry(right, "server.py").click({ modifiers: ["Control"] });
  await right.getByRole("button", {name:"下载所选", exact:true}).waitFor();
  await right.getByLabel("展开本机栏").click();
  await left.waitFor();
  assert.equal(await left.locator(".fm-row.selected").count(), 3);
  assert.equal(await right.locator(".fm-row.selected").count(), 2);
  await entry(left, "app.py").press("Escape");
  assert.equal(await left.locator(".fm-row.selected").count(), 0);
  assert.deepEqual(await sent(), []);
});

test("Mac file side editor opens a highlighted Shell script, folds without discarding, and closes through the guard", async t => {
  const { page } = await editorPage(t);
  await page.setViewportSize({ width: 1230, height: 680 });
  await page.getByTitle("新建标签", {exact:true}).click();
  await page.getByRole("button", {name:"文件传送",exact:true}).click();
  await page.getByRole("button", {name:"传送文件"}).click();
  const remote = page.locator('[data-file-side="remote"]');
  const local = page.locator('[data-file-side="local"]');
  const button = (root, name) => root.getByRole("button", {name,exact:true});
  const editor = page.locator(".pane:visible .doc-editor");
  const source = editor.locator(".cm-content");
  const open = name => button(remote, name).dblclick();
  await open("check.sh");
  await editor.locator(".doc-format").getByText("Shell", {exact:true}).waitFor();
  assert.ok(await remote.isVisible());
  assert.ok(!await local.isVisible());
  assert.equal((await page.evaluate(() => window.docs[0])).path, "/etc/nginx/check.sh");
  assert.ok(await source.locator(".cm-line span").evaluateAll(nodes => new Set(nodes.map(n => getComputedStyle(n).color)).size >= 3));
  if (process.env.ZT_SCREEN_DIR) await page.screenshot({ path: process.env.ZT_SCREEN_DIR + "/script-side.png" });
  await button(remote, "展开本机栏").click();
  await local.waitFor();
  await button(local, "折叠本机栏").click();
  await source.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("# keep this draft");
  await editor.getByLabel("未保存", {exact:true}).waitFor();
  await button(editor, "折叠右侧编辑器").click();
  await local.waitFor();
  await editor.waitFor({state:"hidden"});
  assert.equal(await page.evaluate(() => window.docs.length), 1);
  await button(remote, "展开右侧编辑器").click();
  await source.getByText(/keep this draft/).waitFor();
  await open("nginx.conf");
  await editor.locator(".doc-place").getByText(/nginx.conf/).waitFor();
  assert.equal(await page.locator(".pane:visible").count(), 2);
  await open("check.sh");
  await source.getByText(/keep this draft/).waitFor();
  assert.equal(await page.locator(".pane:visible").count(), 2);
  await button(editor, "关闭右侧编辑器").click();
  await page.getByRole("dialog").getByText(/未保存/).waitFor();
  await button(page, "取消").click();
  await button(editor, "保存").click();
  await editor.getByText("远程文件已保存并核验").waitFor();
  for(const width of [560,540]){
    await page.setViewportSize({ width, height: 400 });
    assert.ok(await editor.locator(".doc-tools").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    for (const key of ["折叠右侧编辑器","关闭右侧编辑器"]) {
      const box=await button(editor,key).boundingBox();
      assert.ok(box.x>=0 && box.x+box.width<=width && box.y+box.height<=400,JSON.stringify({key,box,width,
        geometry:await editor.evaluate(el=>[el.closest(".pane"),el,el.querySelector(".doc-tools"),el.querySelector(".doc-buttons")].map(n=>[n.className,n.getBoundingClientRect().x,n.clientWidth,n.scrollWidth]))}));
    }
  }
  await button(editor, "关闭右侧编辑器").click();
  await local.waitFor();
  await editor.waitFor({state:"hidden"});
  assert.equal(await button(remote, "展开右侧编辑器").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.typed), []);
  assert.deepEqual(await page.evaluate(() => window.docs.filter(r => r.op === "close")), [{ op:"close",id:"check.sh" }]);
});

test("file address drafts, failed navigation, drag and batch transfers never retain an implicit old destination", async t=>{
  const {page,files,left,right,remote,entry,go,sent}=await fileQueuePage(t);
  const upload=left.locator(".fm-row").filter({hasText:"app.py"}).locator(".fm-send");
  await remote.fill("/not-submitted");
  await remote.blur();
  assert.ok(await upload.isDisabled());
  assert.ok(await entry(right,"上传文件").isDisabled());
  const dest=await right.boundingBox();
  await page.evaluate(pos=>window.dropReceiver.onmessage({kind:"drop",token:"drop-ignored",count:1,
    x:pos.x+40,y:pos.y+100}),dest);
  assert.equal(await remote.inputValue(),"/not-submitted");
  await remote.press("Escape");
  assert.ok(await upload.isEnabled());
  await entry(left,"app.py").click();
  await entry(left,"nginx.conf").click({modifiers:["Control"]});
  await go(remote,"/missing");
  await right.getByRole("alert").waitFor();
  assert.ok(await left.getByRole("button",{name:"上传所选",exact:true}).isDisabled());
  assert.deepEqual(await sent(),[]);
  assert.deepEqual(await page.evaluate(()=>window.selections),[]);
  await go(remote, "/home/tester");
  await entry(left,"app.py").press("Escape");
  await upload.click();
  await page.waitForFunction(()=>window.transferResults.length===1);
  assert.equal((await sent())[0].directory,"/home/tester");
  assert.equal(await files.locator(".fm-row.selected").count(),0);
});

for (const platform of ["Linux", "Windows NT 10.0"]) {
  test(platform + " personal hosts use both file panes, navigate, upload and keep paths native", async t=>{
    const {left,right,files,page,sent,remote,go,entry}=await fileQueuePage(t,platform);
    await entry(right,"app.conf").waitFor();
    assert.equal(await files.locator('[data-file-side]').count(),2);
    await go(remote,"/srv/web-api/logs");
    await entry(right,"today.log").waitFor();
    await left.locator(".fm-row").filter({hasText:"app.py"}).locator(".fm-send").click();
    await page.waitForFunction(()=>window.transferResults.length===1);
    assert.equal((await sent())[0].directory,"/srv/web-api/logs");
    assert.doesNotMatch(JSON.stringify(await sent()), /Users|[a-z]:\\\\|\/home\//i);
    await entry(left, "app.py").click();
    await entry(left, "nginx.conf").click({modifiers:["Control"]});
    assert.equal(await left.locator(".fm-row.selected").count(),2);
  });

  test(platform + " database can use the saved SSH tunnel and return table data", async t=>{
    const page = await databasePage(t,platform);
    const button=name=>page.getByRole("button",{name,exact:true});
    await page.getByTitle("新建标签",{exact:true}).click();
    await button("数据库管理").click();
    await button("PostgreSQL").click();
    await page.getByLabel("连接名称").fill("订单服务");
    await page.getByLabel("数据库名").fill("app");
    await page.getByLabel("用户名").fill("operator");
    await page.getByLabel("连接方式").selectOption("local");
    await button("连接数据库").click();
    await button("orders").click();
    await page.getByRole("table",{name:"表数据"}).waitFor();
    const calls=await page.evaluate(()=>window.calls);
    assert.deepEqual(calls.find(r=>r.op==="connect").profile.tunnel,{host_id:"local",revision:"rev"});
    assert.equal(calls.at(-1).job.table.name,"orders");
    assert.ok(!calls.some(r=>r.op==="write"));
  });
}

test("M2 filtering keeps hidden selections without silently including them in a transfer", async t => {
  const {page, left, entry, sent} = await fileQueuePage(t, "Linux");
  for (const name of ["app.py", "nginx.conf", "deploy.sh"]) {
    await entry(left, name).click({modifiers:["Control"]});
  }
  const selected = left.locator(".fm-row.selected");
  assert.equal(await selected.count(), 3);
  await left.getByTitle("筛选本页").click();
  const input = left.getByPlaceholder("输入名称筛选本页");
  await input.fill("app");
  assert.equal(await selected.count(), 1);
  const hidden = left.getByText(/2 项已选.*隐藏/);
  assert.equal(await hidden.count(), 1);
  await left.getByTitle("关闭筛选").click();
  assert.equal(await selected.count(), 3);
  await left.getByTitle("筛选本页").click();
  await input.fill("app");
  await entry(left,"app.py").locator("..").locator(".fm-send").click();
  await page.waitForFunction(() => window.transferResults.length === 1);
  assert.equal((await sent()).length, 1);
  assert.equal((await sent())[0].token, "local-4");
});

test("L1 unresolved paths disable both the remote download and local fold without replaying clicks", async t => {
  const {page, left, right, local, entry, go, sent} = await fileQueuePage(t, "Linux");
  const fold = left.getByLabel("折叠本机栏");
  const download = entry(right, "server.py").locator("..").locator(".fm-send");
  await local.fill("~/Projects/next");
  assert.ok(await download.isDisabled());
  assert.ok(await fold.isDisabled());
  await local.press("Escape");
  assert.ok(await left.isVisible());
  assert.ok(await download.isEnabled());
  assert.ok(await fold.isEnabled());
  await go(local, "/missing");
  await left.getByRole("alert").waitFor();
  assert.ok(await download.isDisabled());
  assert.ok(await fold.isDisabled());
  assert.deepEqual(await sent(), []);
  await go(local, "~/Projects");
  await download.click();
  await page.waitForFunction(() => window.transferResults.length === 1);
  assert.equal((await sent())[0].op, "download");
});

test("batch review offers only unsubmitted files and waits for explicit confirmation", async t=>{
  const {page,left,entry,answer,button,panel,sent}=await fileQueuePage(t,"Linux");
  for(const row of ["app.py","deploy.sh","nginx.conf"]) await entry(left,row).click({modifiers:["Control"]});
  await entry(left,"app.py").locator("..").locator(".fm-send").click();
  await answer(null,"transfer_busy");
  await button("开始上传").click();
  await button("跳过剩余").click();
  const earlier=await sent();
  assert.equal(earlier.length,2);
  await button("仅看未完成 2 项").click();
  assert.equal(await panel.locator("li.completed").count(),0);
  await button("复核未发送 2 项").click();
  await panel.getByText("确认上传 2 项").waitFor();
  assert.equal(await panel.locator("li").count(),2);
  assert.deepEqual(await sent(),earlier);
  await button("开始上传").click();
  await panel.getByText("完成 2 / 2").waitFor();
  const all=await sent();
  assert.deepEqual(all.map(r=>r.token),["local-4","local-5","local-5","local-7"]);
  assert.ok(all.every(r=>r.directory==="/srv/web-api"));
  await button("关闭队列").click();
  await entry(left,"app.py").click();
  await entry(left,"deploy.sh").click({modifiers:["Control"]});
  await entry(left,"deploy.sh").locator("..").locator(".fm-send").click();
  await answer(null,"publication_unknown");
  await button("开始上传").click();
  await panel.locator("li.unknown").waitFor();
  assert.equal(await panel.getByText(/复核未发送/).count(),0);
  assert.equal((await sent()).length,6);
});
