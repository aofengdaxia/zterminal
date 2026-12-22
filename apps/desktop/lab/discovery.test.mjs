// Exercise the built UI with a real controlled daemon. Only the platform-specific
// Tauri invoke boundary is replaced in the headless browser.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { check, orders, supervisor } from "../../../scripts/discovery-lab.mjs";

const executablePath = process.env.CHROMIUM_PATH || "/usr/bin/chromium";

async function createPage(t) {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1024, height: 640 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

async function visit(page, origin = "http://zt.invalid", mac = false) {
  // The window has a single dedicated close channel, independent of native
  // file drops. Keep the actual React handlers and Tauri Channel in the loop.
  await page.addInitScript(() => {
    document.addEventListener("readystatechange", () => {
      const bridge = window.__TAURI_INTERNALS__;
      if (document.readyState !== "interactive" || !bridge) return;
      bridge.transformCallback ??= () => 1;
      const invoke = bridge.invoke;
      window.closeReplies = [];
      bridge.invoke = async (command, args) => {
        if (command === "watch_window_close") {
          window.requestClose = ticket => args.receiver.onmessage(ticket);
          return;
        }
        if (command === "resolve_window_close") {
          window.closeReplies.push(args);
          return;
        }
        return invoke(command, args);
      };
    });
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname === "/" ? "/index.html" : url.pathname;
    if (url.origin !== origin || !/^\/(index\.html|assets\/[a-zA-Z0-9._-]+)$/.test(name))
      return route.abort();
    const path = new URL("../dist" + name, import.meta.url).pathname;
    // Chromium cannot load tauri://. Scope its simulated location to the app
    // module only, keeping the actual desktop capability checks in the test.
    if (mac && name.endsWith(".js")) {
      const body = 'const location = new URL("tauri://localhost/");\n' + await readFile(path, "utf8");
      return route.fulfill({ contentType: "text/javascript", body });
    }
    return route.fulfill({ path });
  });
  await page.goto(origin + "/");
}

test("packaged desktop starts one local terminal, plus creates a second and connects Windows to real SSH and database bridges", async (t) => {
  const page = await createPage(t);
  // Chromium can serve the Windows packaged origin. Substitute only the native IPC calls.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "Windows NT 10.0" });
    window.isTauri = true;
    window.opened = [];
    window.closedSessions = [];
    const waiting = new Map();
    window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
      if (cmd === "mac_hosts" && args.request.op === "list") return { kind:"hosts", hosts:[] };
      if (cmd === "database_request" && args.request.op === "list") { window.realDb=true; return []; }
      if (cmd === "open_terminal") return { id: window.opened.push(args.target), tag: null };
      if (cmd === "terminal_read") {
        if (waiting.has(args.id)) return new Promise(() => {});
        waiting.set(args.id, true);
        return { kind: "ready" };
      }
      if (cmd === "close_terminal") return window.closedSessions.push(args.id);
      if (cmd !== "terminal_input") throw new Error(cmd);
    } };
  });
  await visit(page, "http://tauri.localhost");
  const ready = () => page.locator(".pane.current .live-footer").getByText("已连接").waitFor();
  await ready();
  assert.deepEqual(await page.locator(".tab-name").allTextContents(), ["本地 PowerShell"]);
  assert.deepEqual(await page.evaluate(() => window.opened), [null]);
  assert.equal(await page.getByRole("dialog").count(), 0);
  const plus = () => page.getByTitle("新建标签", { exact: true }).click();
  await plus();
  await page.getByRole("button", { name: "本地终端", exact: true }).click();
  await ready();
  assert.deepEqual(await page.evaluate(() => window.opened), [null, null]);
  assert.equal(await page.locator(".live-screen").count(), 2);
  assert.equal(await page.getByRole("dialog").count(), 0);
  await page.getByTitle("工作区菜单").click();
  await page.getByText("向右分屏", { exact: true }).click();
  assert.equal(await page.locator(".live-screen:visible").count(), 2);
  await page.getByTitle("关闭 本地 PowerShell · 2", { exact: true }).click();
  await page.waitForFunction(() => window.closedSessions.length === 1);
  assert.deepEqual(await page.evaluate(() => window.closedSessions), [2]);
  await plus();
  await page.getByText("还没有保存的 SSH 主机").waitFor();
  await page.getByRole("button", { name: "新建 SSH 主机" }).click();
  const address = page.getByLabel("服务器地址");
  const paste = value => address.evaluate((element, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    element.dispatchEvent(new ClipboardEvent("paste", {clipboardData:data, bubbles:true, cancelable:true}));
  }, value);
  await paste("ssh://user@[2001:db8::7]:2201");
  assert.equal(await address.inputValue(),"2001:db8::7");
  assert.equal(await page.getByLabel("端口",{exact:true}).inputValue(),"2201");
  assert.equal(await page.getByLabel("用户名",{exact:true}).inputValue(),"user");
  await paste("ssh://user:example@test.invalid");
  await page.getByText(/无法识别 SSH 地址/).waitFor();
  assert.equal(await address.inputValue(),"2001:db8::7");
  await paste("review@host.invalid:23");
  await page.getByRole("button",{name:"保留原值"}).click();
  assert.equal(await address.inputValue(),"2001:db8::7");
  await paste("review@host.invalid:23");
  assert.ok(await page.getByRole("button",{name:"仅保存"}).isDisabled());
  await page.getByRole("button",{name:"使用新地址"}).click();
  assert.equal(await address.inputValue(),"host.invalid");
  assert.equal(await page.getByLabel("用户名",{exact:true}).inputValue(),"review");
  assert.equal(await page.getByLabel("端口",{exact:true}).inputValue(),"23");
  await page.getByLabel("登录方式").selectOption("certificate");
  await page.getByText(/依次选择 SSH 私钥/).waitFor();
  await page.getByRole("button", { name: "主机列表" }).click();
  await page.getByRole("button", { name: "数据库管理" }).click();
  await page.locator(".demo-sign").getByText("真实数据库").waitFor();
  await page.waitForFunction(() => window.realDb);
  await page.getByText("直接连接", { exact:true }).first().waitFor({state:"attached"});
  assert.deepEqual(await page.evaluate(() => window.opened), [null, null]);
});

async function newTab(page) {
  await visit(page);
  await page.getByTitle("新建标签", { exact: true }).click();
  return page.getByRole("dialog");
}

test(
  "Linux settings show assistant permissions and refresh grants, revocation and disconnect",
  { skip: process.platform !== "linux", timeout: 30000 },
  async (t) => {
    const lab = supervisor(["uploader"]);
    t.after(lab.close);
    await lab.seed();
    const page = await createPage(t);
    const channel = lab.channels[0];
    const replies = createInterface({ input: channel })[Symbol.asyncIterator]();
    let denied = false;
    await page.exposeFunction("readDiscovery", async () => {
      if (denied) return "access_denied";
      if (channel.destroyed) return "service_unavailable";
      channel.write('{"protocol_version":1,"operation":"list_hosts"}\n');
      const { value, done } = await replies.next();
      return done ? "service_unavailable" : JSON.parse(value);
    });
    await page.addInitScript(() => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = {
        invoke: async (cmd, args) => {
          if (cmd !== "list_hosts" || Object.keys(args || {}).length)
            throw new Error("unexpected invocation");
          const reply = await window.readDiscovery();
          if (typeof reply === "string") throw reply;
          return reply;
        },
      };
    });
    await visit(page);
    await page.getByTitle("工作区菜单").click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "助手可访问的主机" }).click();
    const dialog = page.locator(".access-preferences");
    const visible = (text) => dialog.getByText(text, { exact: true }).waitFor();
    const refresh = () => dialog.getByTitle("刷新授权").click();
    await visible("orders-test");
    assert.match(await dialog.innerText(), /orders-inbox/);
    assert.match(await dialog.innerText(), /config-check/);
    assert.doesNotMatch(await dialog.innerText(), /logs-test|orders\.invalid|deploy|本地环境/);
    assert.equal(await dialog.locator(".host-row").count(), 0);
    await dialog.getByRole("button", { name: "助手可访问的主机" }).click();
    assert.doesNotMatch(await dialog.innerText(), /orders-test/);
    await dialog.getByRole("button", { name: "助手可访问的主机" }).click();
    await visible("orders-test");
    await lab.grant("uploader", orders.id, [check]);
    await refresh();
    await visible("config-check");
    assert.doesNotMatch(await dialog.innerText(), /orders-inbox/);
    await lab.grant("uploader", orders.id, []);
    await refresh();
    await dialog.getByText(/尚未获授/).waitFor();
    assert.equal(await dialog.locator(".authorized-host").count(), 0);
    denied = true;
    await refresh();
    await dialog.getByText(/未获授权/).waitFor();
    denied = false;
    await lab.grant("uploader", orders.id, [check]);
    await refresh();
    await visible("orders-test");
    const exited = once(lab.daemon, "exit");
    lab.daemon.kill();
    await exited;
    // The open view must re-check by itself, without a manual refresh.
    await dialog.getByText(/后台不可用/).waitFor();
    assert.equal(await dialog.locator(".authorized-host,.host-row").count(), 0);
  },
);

test("single-file HTML keeps demo connections and cannot invoke discovery", async (t) => {
  const page = await createPage(t);
  let requests = 0;
  await page.route("**/*", (route) => {
    requests++;
    return route.abort();
  });
  await page.setContent(await readFile(new URL("../dist-offline/index.html", import.meta.url), "utf8"));
  assert.equal(await page.locator("[data-tauri-drag-region]").count(), 0);
  await page.getByTitle("新建标签", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.locator(".host-row").first().waitFor();
  assert.doesNotMatch(await dialog.innerText(), /授权主机|SSH 主机|orders-test/);
  await dialog.getByText("文件传送", {exact:true}).click();
  await dialog.getByText("文档编辑示例").click();
  await dialog.getByText("README.md").click();
  await page.getByRole("button",{name:"预览",exact:true}).click();
  await page.locator(".doc-preview h1").getByText("发布手册").waitFor();
  assert.equal(await page.locator("#licenses").count(),1);
  assert.equal(requests, 0);
});
test(
  "Linux owner flow requires a fresh approval and leaves credential entry to the native dialog",
  { skip: process.platform !== "linux", timeout: 30000 },
  async (t) => {
    const page = await createPage(t);
    const calls = [];
    const fake = "SHA256:6iA1Dsh5Bc1P2oyylD6MYSMfquQ/+29auWvC7hPDrRU";
    let saved,
      pending,
      cancelled = true,
      locked = true;
    await page.exposeFunction("backend", async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "list_hosts") return { hosts: [] };
      if (cmd === "confirm_host") {
        if (cancelled) {
          cancelled = false;
          return { kind: "error", code: "cancelled" };
        }
        saved = pending;
        return { kind: "saved", id: saved.id };
      }
      const request = args.request;
      if (request.op === "list") return { kind: "hosts", hosts: saved ? [saved] : [] };
      if (request.op === "archive") return { kind: "archived", through: 2, segments: 1 };
      if (request.op === "audit") {
        const { before, uid } = request.query;
        if (uid === 12005) return { kind: "error", code: "credential_locked" };
        const sequence = before === 2 ? 1 : 2;
        const entry = {
          sequence, event: sequence === 1 ? "submitted" : "finished", action: "upload", uid: 12003,
          state: sequence === 1 ? "running" : "succeeded", bytes: 240,
          timestamp: 1700000000, host_id: "fixture", task_id: "example-job", grant_id: "grant-fixture",
        };
        return { kind: "audit", page: { entries: [entry], next: sequence, has_more: sequence === 2 } };
      }
      if (request.op === "inspect") {
        pending = {
          id: "fixture",
          profile: request.profile,
          fingerprint: saved ? "SHA256:changed" : fake,
        };
        return { kind: "challenge", host: pending, token: "once" };
      }
      if (request.op === "test") {
        if (locked) {
          locked = false;
          return { kind: "error", code: "credential_locked" };
        }
        return { kind: "error", code: "host_key_changed" };
      }
      if (request.op === "delete") {
        saved = undefined;
        return { kind: "deleted" };
      }
      throw new Error("unexpected invocation");
    });
    await page.addInitScript(() => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = { invoke: (cmd, args) => window.backend(cmd, args) };
    });
    const dialog = await newTab(page);
    const button = (name) => dialog.getByRole("button", { name, exact: true });
    await button("远程主机").click();
    await button("新建 SSH 主机").click();
    await dialog.getByLabel("主机名称").fill("orders-test");
    await dialog.getByLabel("服务器地址").fill("orders.invalid");
    await dialog.getByLabel("用户名").fill("tester");
    await dialog.getByLabel("登录方式").selectOption("password");
    assert.equal(await dialog.locator("input[type=password],input[type=file]").count(), 0);
    for (let i = 0; i < 2; i++) {
      assert.doesNotMatch(await dialog.innerText(), /核对指纹|读取主机指纹/);
      await button("验证并保存").click();
      if (i === 0) await dialog.getByText(/已取消/).waitFor();
    }
    await dialog.getByText(/主机已保存/).waitFor();
    assert.deepEqual(
      calls.filter((c) => c.cmd === "confirm_host").map((c) => c.args),
      [{ token: "once" }, { token: "once" }],
    );
    assert.equal(calls.filter((c) => c.args?.request?.op === "inspect").length, 2);
    await button("审计记录").click();
    await dialog.getByText("已完成", { exact: true }).waitFor();
    await dialog.getByText("上传 · 本次执行结束").click();
    await dialog.getByText("任务 example-job").waitFor();
    await button("加载更早的记录").click();
    await dialog.getByText("上传 · 提交任务").waitFor();
    await button("立即归档").click();
    await dialog.getByText(/已归档至序号 #2/).waitFor();
    assert.equal(calls.at(-1).args.request.query.archive, true);
    await button("近期").click();
    await dialog.getByLabel("审计主机").selectOption("fixture");
    await dialog.getByLabel("账号 UID").fill("12005");
    await dialog.getByLabel("任务 ID").fill("example-job");
    await button("筛选").click();
    await dialog.getByText(/系统密钥库已锁定/).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /上传 · 本次执行结束|orders-test/);
    assert.deepEqual(calls.at(-1).args.request.query, {
      archive: false, uid: 12005, task_id: "example-job", host_id: "fixture", limit: 20, before: Number.MAX_SAFE_INTEGER,
    });
    await button("返回").click();
    const search = dialog.getByLabel("搜索 SSH 主机");
    await search.fill("not-found");
    await dialog.getByText("没有匹配的 SSH 主机。").waitFor();
    await search.fill("ORDERS.invalid");
    await button("测试连接").click();
    await dialog.getByText(/系统密钥库已锁定/).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /orders.invalid|orders-test/);
    await dialog.getByTitle("刷新 SSH 主机").click();
    await button("测试连接").click();
    await dialog.getByText(/服务器身份与上次不同/).waitFor();
    await button("编辑").click();
    await dialog.getByText(/撤销这台主机的助手授权/).waitFor();
    await button("验证并保存").click();
    await dialog.getByText(/服务器身份与上次不同/).waitFor();
    assert.equal(calls.filter((c) => c.cmd === "confirm_host").length, 2);
    await button("主机列表").click();
    await button("删除").click();
    await dialog.getByText(/断开终端、删除凭据并撤销助手授权/).waitFor();
    await button("取消").click();
    await button("删除").click();
    await button("确认删除").click();
    await dialog.getByText(/已移除主机/).waitFor();
    assert.equal(saved, undefined);
    assert.doesNotMatch(
      await page.evaluate(() => JSON.stringify(localStorage)),
      /orders.invalid|fixture|SHA256/,
    );
  },
);
test("owner tasks separate live and demo data, page output, confirm cancellation and clear on lock",
  { skip: process.platform !== "linux", timeout: 30000 },
  async (t) => {
    const page = await createPage(t);
    let locked = false;
    let stopped = false;
    const cursors = [];
    const names = { h1: "orders-lab" };
    const job = {
      id: "job-test", host_id: "h1", scope: "config-check", uid: 12005,
      action: "run_check", state: "running", progress: null, created_at: 1700000000,
      elapsed_ms: null, exit_code: null, error: null,
    };
    await page.exposeFunction("backend", (cmd, args) => {
      if (cmd === "list_hosts") return { hosts: [] };
      assert.equal(cmd, "manage_hosts");
      const req = args.request;
      if (locked) return { kind: "error", code: "credential_locked" };
      if (req.op === "tasks") return {
        kind: "tasks", aliases: names, tasks: [
          { ...job, state: stopped ? "cancelled" : "running" },
          { ...job, id: "job-file", action: "download", scope: "config-copy",
            progress: { phase: "reading", total_bytes: 100, transferred_bytes: 40, verified_bytes: 0, resumed_from: 0 } },
        ],
      };
      assert.equal(req.task_id, job.id);
      if (req.op === "task_output") {
        cursors.push(req.after);
        const first = !req.after;
        return { kind: "task_output", page: {
          task_id: job.id, state: stopped ? "cancelled" : "running", lost: first, next: first ? 4 : 5,
          has_more: first, lines: req.after >= 5 ? [] : [
            { sequence: first ? 4 : 5, stream: first ? "stdout" : "stderr", text: first ? "sample ready\n" : "<script>unsafe</script>\n" },
          ],
        } };
      }
      assert.equal(req.op, "stop_task");
      assert.deepEqual(Object.keys(req).sort(), ["op", "task_id"]);
      stopped = true;
      return { kind: "stop_requested" };
    });
    await page.addInitScript(() => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = { invoke: (cmd, args) => window.backend(cmd, args) };
    });
    await visit(page);
    await page.getByTitle("工作区菜单").click();
    await page.locator(".menu-popup").getByText("任务记录").click();
    const area = page.locator(".task-workspace");
    const button = (name) => area.getByRole("button", { name, exact: true });
    assert.equal(await page.locator(".demo-sign").textContent(), "真实任务");
    await area.getByText(/<script>unsafe/).waitFor();
    await area.getByText(/超出保留范围/).waitFor();
    assert.deepEqual(cursors.slice(0, 2), [0, 4]);
    assert.equal(await area.locator("script").count(), 0);
    await button("取消任务").click();
    await button("继续执行").click();
    assert.equal(stopped, false);
    await button("取消任务").click();
    await button("确认取消").click();
    await area.getByText("已取消", { exact: true }).first().waitFor();
    await area.getByLabel("搜索后台任务").fill("config-copy");
    const progress = area.getByRole("progressbar");
    await progress.waitFor();
    assert.equal(await progress.getAttribute("value"), "40");
    await page.setViewportSize({ width: 420, height: 640 });
    assert.ok(await area.evaluate((node) => node.scrollWidth <= node.clientWidth));
    await button("演示记录").click();
    assert.equal(await page.locator(".demo-sign").textContent(), "演示模式");
    assert.doesNotMatch(await area.innerText(), /orders-lab/);
    locked = true;
    await button("后台任务").click();
    await area.getByText(/系统密钥库已锁定/).waitFor();
    assert.doesNotMatch(await area.innerText(), /orders-lab|sample ready/);
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /job-test|orders-lab|sample ready/);
  },
);
test("owner permissions use a native review, preserve UID and scope, and discard stale or locked data",
  { skip: process.platform !== "linux", timeout: 40000 },
  async (t) => {
    const page = await createPage(t);
    const host = { id: "orders", revision: "v1", fingerprint: "fake-test-pin", profile: {
      alias: "lab-test", address: "orders.invalid", login: "tester", port: 22, environment: "test", method: "ed25519",
    } };
    const file = { bytes: 1027, sha256: "ab".repeat(32) };
    const requests = [];
    const grants = [];
    const reviews = [];
    let locked = false;
    let error = "cancelled";
    let reviewed = 0;
    await page.exposeFunction("backend", (cmd, args) => {
      if (cmd === "list_hosts") return { hosts: [] };
      if (cmd === "manage_hosts") {
        assert.deepEqual(args.request, { op: "list" });
        return { kind: "hosts", hosts: [host] };
      }
      if (cmd === "review_local_file") {
        assert.deepEqual(args, {});
        reviewed++;
        return file;
      }
      assert.equal(args.hostId, host.id);
      if (cmd === "read_access") {
        if (locked) return { reject: "credential_locked" };
        return { host, grants, reviews, accounts: { 12003: "assistant" } };
      }
      assert.equal(cmd, "confirm_access");
      const request = args.request;
      requests.push(request);
      if (error) return { reject: error };
      if (request.op === "decide") {
        assert.equal(request.id, reviews[0].id);
        assert.equal(request.plan_id, reviews[0].plan_id);
        reviews.shift();
        return {kind:"decided"};
      }
      if (request.op === "revoke") {
        const index = grants.findIndex((g) => g.id === request.grant_id);
        assert.notEqual(index, -1);
        grants.splice(index, 1);
        return { kind: "revoked" };
      }
      assert.equal(request.op, "grant");
      const grant = { ...request, id: "grant-" + request.scope, expires_at: Math.floor(Date.now() / 1000) + 3600 };
      grants.push(grant);
      return { kind: "granted", grant };
    });
    await page.addInitScript(() => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
        const reply = await window.backend(cmd, args);
        if (reply.reject) throw reply.reject;
        return reply;
      } };
    });
    const dialog = await newTab(page);
    const button = (name) => dialog.getByRole("button", { name, exact: true });
    await button("远程主机").click();
    await button("助手授权").click();
    await button("新建授权").click();
    await dialog.getByLabel("助手账号").selectOption("12003");
    const scope = dialog.getByLabel(/操作标识/);
    const submit = button("核对并授权");
    await scope.fill("read-config");
    await dialog.getByLabel("检查脚本").fill("/bin/check;id");
    await submit.click();
    await dialog.getByText(/不能附带参数/).waitFor();
    assert.equal(requests.length, 0);
    await dialog.getByLabel("检查脚本").fill("/usr/local/bin/check");
    await submit.click();
    await dialog.getByText(/已取消，权限未变/).waitFor();
    assert.equal(requests.length, 1);
    assert.equal(grants.length, 0);
    assert.deepEqual(requests[0], { op: "grant", host_id: "orders", if_revision: "v1", uid: 12003,
      scope: "read-config", ttl_seconds: 3600, timeout_seconds: 30,
      rule: { kind: "check", program: "/usr/local/bin/check" } });
    error = "grant_exists";
    await submit.click();
    await dialog.getByText(/已有同名/).waitFor();
    error = "";
    await submit.click();
    await dialog.getByText("read-config", { exact: true }).waitFor();
    await dialog.getByText("查看授权范围").click();
    await dialog.getByText("/usr/local/bin/check", { exact: true }).waitFor();
    await button("撤销").click();
    await dialog.getByText(/已撤销授权/).waitFor();
    assert.deepEqual(requests.at(-1), { op: "revoke", grant_id: "grant-read-config" });
    assert.equal(grants.length, 0);

    await button("新建授权").click();
    await dialog.getByLabel("助手账号").selectOption("12003");
    await scope.fill("guarded");
    await dialog.getByLabel("执行方式").selectOption("review");
    await dialog.getByLabel("检查脚本").fill("/usr/local/bin/check");
    reviews.push({id:"review-a", uid:12003, plan_id:"a".repeat(64),
      expires_at:Math.floor(Date.now()/1000)+300, book:{run_id:"weekly",version:1,steps:[{action:"run_check",scope:"guarded"}]}});
    await submit.click();
    await dialog.getByText("待审批 · weekly").waitFor();
    assert.equal(requests.at(-1).review_required,true);
    assert.equal(requests.at(-1).op,"grant");
    await button("核对并批准").click();
    await dialog.getByText(/已批准本次计划/).waitFor();
    assert.deepEqual(requests.at(-1),{op:"decide",id:"review-a",plan_id:"a".repeat(64),approve:true});
    assert.equal(reviews.length,0);
    await button("撤销").click();
    await dialog.getByText(/已撤销授权/).waitFor();
    await button("新建授权").click();
    await dialog.getByLabel("助手账号").selectOption("manual");
    await dialog.getByLabel("助手 UID").fill("12005");
    await button("上传文件").click();
    await scope.fill("send");
    await dialog.getByLabel("远端目标文件").fill("/srv/orders/配置.conf");
    assert.equal(await dialog.locator('input[type="file"]').count(), 0);
    assert.ok(await submit.isDisabled());
    await button("选择已审核的本地副本").click();
    await dialog.getByText(file.sha256).waitFor();
    await submit.click();
    await dialog.getByText("send", { exact: true }).waitFor();
    assert.deepEqual(requests.at(-1).rule, { kind: "upload", destination: "/srv/orders/配置.conf", ...file });
    assert.equal(requests.at(-1).uid, 12005);
    assert.equal(reviewed, 1);

    await button("新建授权").click();
    await dialog.getByLabel("助手账号").selectOption("12003");
    await button("下载文件").click();
    await scope.fill("retrieve");
    await dialog.getByLabel("远端源文件").fill("/srv/orders/配置.conf");
    await dialog.getByLabel("文件字节数").fill("1027");
    await dialog.getByLabel("SHA-256").fill(file.sha256.toUpperCase());
    await dialog.getByLabel("有效期（分钟）").fill("15");
    await page.setViewportSize({ width: 420, height: 640 });
    assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth));
    await submit.click();
    await dialog.getByText("retrieve", { exact: true }).waitFor();
    assert.deepEqual(requests.at(-1).rule, { kind: "download", source: "/srv/orders/配置.conf", ...file });
    assert.equal(requests.at(-1).ttl_seconds, 900);
    assert.equal(requests.at(-1).timeout_seconds, 600);
    assert.equal(reviewed, 1);
    await button("新建授权").click();
    await dialog.getByLabel("助手账号").selectOption("12003");
    await button("读取日志").click();
    await scope.fill("orders-logs");
    await dialog.getByLabel("远端日志文件").fill("/srv/diagnostics/orders.log");
    await dialog.getByLabel(/末尾行数/).fill("25");
    assert.equal(await button("选择已审核的本地副本").count(), 0);
    await submit.click();
    await dialog.getByText("orders-logs", { exact: true }).waitFor();
    assert.deepEqual(requests.at(-1).rule, { kind: "read_logs", source: "/srv/diagnostics/orders.log", max_lines: 25 });
    assert.equal(requests.at(-1).timeout_seconds, 30);
    assert.equal(reviewed, 1);
    await button("新建授权").click();
    await scope.fill("unsubmitted");
    host.revision = "v2";
    grants.length = 0;
    await dialog.getByTitle("刷新助手授权").click();
    await dialog.getByText(/主机配置已更新/).waitFor();
    assert.equal(await scope.count(), 0);
    assert.doesNotMatch(await dialog.innerText(), /retrieve/);
    locked = true;
    await dialog.getByTitle("刷新助手授权").click();
    await dialog.getByText(/系统密钥库已锁定/).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /orders.invalid|lab-test|assistant/);
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /orders.invalid|配置.conf|read-config|retrieve/);
  },
);

test("model setting accepts a long paste, resets on server change and stores only demo state", async (t) => {
  const page = await createPage(t);
  await visit(page);
  await page.getByTitle("工作区菜单").click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const key = page.locator("#model-key");
  const value = "TEST-paste_" + "a1_B2.c3-".repeat(20);
  // Use the browser's regular paste path, without access to a system key.
  await page.evaluate((text) => {
    const source = document.body.appendChild(document.createElement("textarea"));
    source.id = "copy-sample";
    source.value = text;
    source.select();
  }, value);
  await page.keyboard.press("Control+c");
  await page.locator("#copy-sample").evaluate((node) => node.remove());
  const paste = async () => {
    await key.focus();
    await page.keyboard.press("Control+v");
    assert.equal(await key.inputValue(), value);
    assert.equal(await key.getAttribute("type"), "password");
    assert.equal(await key.getAttribute("value"), null);
  };
  await paste();
  await page.getByText(/已获取 .* 个模型/).waitFor();
  await page.locator("#model-provider").selectOption("anthropic");
  assert.equal(await key.inputValue(), "");
  await paste();
  await page.locator("#model-url").fill("https://gateway.example.com/v1");
  assert.equal(await key.inputValue(), "");
  await paste();
  await page.getByRole("button", { name: "测试连接" }).click();
  await page.getByText(/模拟通过/).waitFor();
  await page.getByRole("button", { name: "保存并使用" }).click();
  assert.equal(await key.inputValue(), "");
  assert.equal((await page.content()).includes(value), false);
  assert.equal(await page.evaluate((s) =>
    [localStorage, sessionStorage].every((store) => !JSON.stringify(store).includes(s)), value), true);
  await key.fill("  ");
  await page.getByRole("button", { name: "测试连接" }).click();
  await page.getByText(/非空的测试密钥/).waitFor();
});

test("Mac SSH and SFTP share named hosts, opaque targets and native credentials", async (t) => {
  const page = await createPage(t);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "Macintosh" });
    window.isTauri = true;
    window.targets = [];
    window.saves = [];
    window.uploads = [];
    const ready = new Set();
    let host;
    window.__TAURI_INTERNALS__ = { transformCallback: () => 7, invoke: async (cmd, args) => {
      if (cmd === "mac_hosts") {
        const r = args.request;
        if (r.op === "list") return { kind: "hosts", hosts: host ? [host] : [], legacy: host === undefined };
        if (r.op === "delete") { host = null; return { kind: "deleted" }; }
        if (r.profile.address.includes("@")) throw "invalid_profile";
        window.saves.push(r);
        host = { id: "saved-id", revision: "v" + window.saves.length, fingerprint: "", profile: r.profile };
        return { kind: "saved", id: host.id };
      }
      if (cmd === "mac_open_files") { window.targets.push(args.target); return "files-session"; }
      if (cmd === "mac_close_files") { window.closedFiles = args.id; return; }
      if (cmd === "watch_drops") return;
      if (cmd === "mac_local_files" && args.id === "files-session") return { path: "~/", folder: "home", entries: [] };
      if (cmd === "mac_list_files" && args.id === "files-session") return {
        kind: "directory", path: "/home/example", entries: [{ kind: "file", name: "example.txt", bytes: 4, modified: null }],
      };
      if (cmd === "mac_upload_sources" && args.request.op==="prepare") return {id:"selection",files:[{name:"test.log",token:"opaque",bytes:4}]};
      if (cmd === "mac_upload_sources" && args.request.op==="discard") return;
      if (cmd === "mac_transfer") { window.uploads.push(args.request); return; }
      if (cmd === "open_terminal") return { id: window.targets.push(args.target), tag: null };
      if (cmd === "terminal_read") {
        if (ready.has(args.id)) return new Promise(() => {});
        ready.add(args.id);
        if (args.id === 2) return { kind: "error", code: "cancelled" };
        return { kind: "ready" };
      }
      if (!["terminal_input", "close_terminal"].includes(cmd)) throw new Error(cmd);
    } };
  });
  await visit(page, "http://zt.invalid", true);
  await page.locator(".live-footer").getByText("已连接").waitFor();
  const plus = () => page.getByTitle("新建标签", { exact: true }).click();
  await plus();
  const dialog = page.getByRole("dialog");
  const button = name => dialog.getByRole("button", { name, exact: true });
  assert.deepEqual(await dialog.locator(".resource-types button").allTextContents(), ["本地终端", "远程主机", "文件传送", "数据库管理"]);
  assert.equal(await button("远程主机").getAttribute("aria-pressed"), "true");
  await dialog.getByText(/旧版主机文件已保留/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /授权主机|演示主机|核对指纹|钥匙串/);
  await button("新建 SSH 主机").click();
  assert.equal(await dialog.locator("input[type=password],input[type=file]").count(), 0);
  assert.equal(await dialog.getByLabel("端口").inputValue(), "22");
  await dialog.getByLabel("主机名称").fill("杭州主机");
  await dialog.getByLabel("用户名").fill("example");
  await dialog.getByLabel("服务器地址").fill("user@host:2222");
  await dialog.getByLabel("服务器地址").blur();
  await dialog.getByRole("group",{name:"确认 SSH 地址"}).waitFor();
  assert.ok(await button("保存并连接").isDisabled());
  await button("保留原值").click();
  assert.equal(await dialog.getByLabel("用户名").inputValue(),"example");
  await dialog.getByLabel("服务器地址").fill("user@host:70000");
  await dialog.getByLabel("登录方式").selectOption("certificate");
  await dialog.getByText(/依次选择 SSH 私钥/).waitFor();
  await dialog.getByLabel("登录方式").selectOption("key");
  await dialog.getByText(/私钥。如果设置了口令/).waitFor();
  await dialog.getByLabel("登录方式").selectOption("password");
  const connect = button("保存并连接");
  await page.setViewportSize({ width: 540, height: 400 });
  const buttonBox = await connect.boundingBox();
  const dialogBox = await dialog.boundingBox();
  assert.ok(buttonBox.y + buttonBox.height <= dialogBox.y + dialogBox.height);
  await connect.click();
  await dialog.getByRole("alert").waitFor();
  assert.deepEqual(await page.evaluate(() => window.targets), [null]);
  await dialog.getByLabel("服务器地址").fill("192.0.2.44");
  await dialog.getByLabel("端口").fill("2222");
  await connect.click();
  const footer = page.locator(".pane.current .live-footer");
  await footer.getByText("已取消登录").waitFor();
  await page.locator(".pane.current .ssh-notice").getByText("重新连接").click();
  await footer.getByText("已连接").waitFor();
  assert.match(await footer.innerText(), /杭州主机 · example@192\.0\.2\.44:2222/);
  const target = { host_id: "saved-id", revision: "v1" };
  assert.deepEqual(await page.evaluate(() => window.targets), [null, target, target]);
  await page.setViewportSize({ width: 1024, height: 640 });
  await plus();
  await button("文件传送").click();
  await button("新建 SSH 主机").click();
  await button("保存并打开文件").waitFor();
  await button("主机列表").click();
  await dialog.getByText("杭州主机", { exact: true }).waitFor();
  await button("传送文件").click();
  const files = page.locator(".remote-files");
  await files.getByText("example.txt", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.targets), [null, target, target, target]);
  await files.getByText("上传文件").click();
  await files.getByText("已校验并上传文件").waitFor();
  await files.getByText("下载", { exact: true }).click();
  await files.getByText("已校验并下载文件").waitFor();
  assert.deepEqual(await page.evaluate(() => window.uploads), [
    { op: "upload", directory: "/home/example", token:"opaque" },
    { op: "download", source: "/home/example/example.txt", bytes: 4,folder:"home" },
  ]);
  await page.getByTitle("关闭 文件 · 杭州主机", { exact: true }).click();
  await page.waitForFunction(() => window.closedFiles === "files-session");
  await plus();
  await button("编辑").click();
  await dialog.getByLabel("主机名称").fill("杭州测试机");
  assert.ok(await dialog.getByRole("checkbox").isChecked());
  await dialog.getByLabel("服务器地址").fill("192.0.2.45");
  assert.equal(await dialog.getByRole("checkbox").count(), 0);
  await dialog.getByLabel("服务器地址").fill("192.0.2.44");
  await button("仅保存").click();
  await dialog.getByText("杭州测试机", { exact: true }).waitFor();
  const saves = await page.evaluate(() => window.saves);
  assert.deepEqual(saves.map(s => s.keep_secret), [false, true]);
  assert.deepEqual(saves[1].previous, target);
  assert.deepEqual(Object.keys(saves[0].profile).sort(), ["address", "alias", "environment", "login", "method", "port"]);
  await button("删除").click();
  await dialog.getByText("还没有保存的 SSH 主机").waitFor();
  await button("文件传送").click();
  await button("新建 SSH 主机").click();
  await dialog.getByLabel("用户名").fill("tester");
  await dialog.getByLabel("服务器地址").fill("192.0.2.88");
  await button("保存并打开文件").click();
  await files.getByText("example.txt", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.targets.at(-1)), { host_id: "saved-id", revision: "v3" });
  await plus();
  await dialog.getByText("192.0.2.88", { exact: true }).waitFor();
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /192\.0\.2\.44|杭州主机|saved-id/);
});

test("Mac SSH shows each phase, times out visibly and retries without reviving cancelled sessions", async (t) => {
  const page = await createPage(t);
  await page.clock.install();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "Macintosh" });
    window.isTauri = true;
    window.readers = {};
    window.released = [];
    window.remoteInput = [];
    let id = 0;
    let local = true;
    window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
      if (cmd === "mac_hosts") return { kind: "hosts", hosts: [{
        id: "example", revision: "v1", fingerprint: "", profile: {
          alias: "测试服务器", address: "192.0.2.15", login: "ubuntu", method: "password", port: 22,
        },
      }] };
      if (cmd === "open_terminal") return { id: ++id, tag: null };
      if (cmd === "terminal_read") {
        if (local && args.id === 1) {
          local = false;
          return { kind: "ready" };
        }
        return new Promise(resolve => { window.readers[args.id] = resolve; });
      }
      if (cmd === "close_terminal") window.released.push(args.id);
      if (cmd === "terminal_input" && args.id !== 1) window.remoteInput.push(args.frame.op);
    } };
  });
  const pending = id => page.waitForFunction(id => !!window.readers[id], id);
  const send = async (id, frame) => {
    await pending(id);
    await page.evaluate(([id, frame]) => {
      const resolve = window.readers[id];
      delete window.readers[id];
      resolve(frame);
    }, [id, frame]);
  };
  await visit(page, "http://zt.invalid", true);
  await page.locator(".live-footer").getByText("已连接").waitFor();
  await page.getByTitle("新建标签", { exact: true }).click();
  await page.getByRole("button", { name: "连接", exact: true }).click();
  const pane = page.locator(".pane.current");
  const notice = pane.locator(".ssh-notice");
  const screen = pane.locator(".live-screen");
  const retry = () => notice.getByRole("button", { name: "重新连接" }).click();
  await send(2, { kind: "connecting", stage: "checking_host" });
  await notice.getByText("正在获取服务器身份").waitFor();
  assert.ok(await screen.isHidden());
  await page.keyboard.type("echo test");
  await page.setViewportSize({ width: 430, height: 340 });
  await send(2, { kind: "error", code: "ssh_timeout" });
  await notice.getByRole("alert").getByText("SSH 连接超时").waitFor();
  assert.match(await notice.innerText(), /白名单.*出口 IP/);
  assert.match(await notice.innerText(), /出错阶段.*获取服务器身份/);
  assert.ok(await screen.isHidden());
  await retry();
  await pending(3);
  await notice.getByRole("button", { name: "取消连接" }).click();
  await notice.getByText("已取消登录").waitFor();
  await retry();
  await pending(4);
  await send(3, { kind: "ready" }); // Late completion must not replace the retry.
  await page.clock.fastForward(26000);
  await notice.getByText("终端未响应").waitFor();
  assert.deepEqual(await page.evaluate(() => window.released), [2, 3, 4]);
  assert.deepEqual(await page.evaluate(() => window.remoteInput), []);
  await retry();
  for (const [stage, title] of [
    ["confirming", "等待确认连接"], ["connecting", "正在连接服务器"],
    ["authenticating", "正在验证登录信息"], ["starting_shell", "正在启动远程 Shell"],
  ]) {
    await send(5, { kind: "connecting", stage });
    await notice.getByText(title).waitFor();
    if (stage === "confirming") await page.clock.fastForward(30000);
  }
  await send(5, { kind: "ready" });
  await screen.waitFor();
  await page.clock.fastForward(30000);
  await pane.locator(".live-footer").getByText("已连接").waitFor();
  assert.equal(await notice.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.released), [2, 3, 4]);
  assert.ok((await page.evaluate(() => window.remoteInput)).every(op => op === "resize"));
});

test("Mac handshake retry is explicit, reuses the target and copies only fixed diagnostics", async (t) => {
  const page = await createPage(t);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "Macintosh" });
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async text => { window.copied = text; },
    } });
    window.isTauri = true;
    window.attempts = [];
    const reads = new Set();
    const errors = [null, null, "handshake_closed", "compat_handshake_failed", "invalid_signature",
      "host_key_changed", "unexpected-peer-text"];
    window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
      if (cmd === "mac_hosts") return { kind: "hosts", hosts: [{
        id: "opaque", revision: "revision", fingerprint: "", profile: {
          alias: "测试别名", address: "192.0.2.2", login: "private-account", method: "password", port: 22,
        },
      }] };
      if (cmd === "open_terminal") return { id: window.attempts.push(args), tag: null };
      if (cmd === "terminal_read") {
        if (args.id === 1) {
          if (reads.has(1)) return new Promise(() => {});
          reads.add(1);
          return { kind: "ready" };
        }
        if (reads.has(args.id)) return { kind: "error", code: errors[args.id] };
        reads.add(args.id);
        return { kind: "connecting", stage: "checking_host" };
      }
    } };
  });
  await visit(page, "http://zt.invalid", true);
  await page.locator(".live-footer").getByText("已连接").waitFor();
  await page.getByTitle("新建标签", { exact: true }).click();
  await page.getByRole("button", { name: "连接", exact: true }).click();
  const notice = page.locator(".pane.current .ssh-notice");
  const button = name => notice.getByRole("button", { name, exact: true });
  await button("兼容连接").waitFor();
  assert.equal(await page.evaluate(() => window.attempts.length), 2);
  await button("兼容连接").click();
  await notice.getByText("兼容握手失败").waitFor();
  assert.equal(await button("兼容连接").count(), 0);
  await button("复制诊断").click();
  await button("已复制").waitFor();
  const [normal, compat] = await page.evaluate(() => window.attempts.slice(1));
  assert.equal(normal.compatible, undefined);
  assert.equal(compat.compatible, true);
  assert.deepEqual(compat.target, { host_id: "opaque", revision: "revision" });
  assert.equal(await page.evaluate(() => window.copied),
    "russh / checking_host / handshake_closed\nlibssh2 / checking_host / compat_handshake_failed");
  await button("默认连接").click();
  for (const heading of ["服务器签名验证失败", "服务器身份发生变化"]) {
    await notice.getByText(heading, { exact: true }).waitFor();
    assert.equal(await button("兼容连接").count(), 0);
    await button("重新连接").click();
  }
  await notice.getByText("SSH 连接失败", { exact: true }).waitFor();
  assert.doesNotMatch(await notice.innerText(), /unexpected-peer-text/);
  await button("复制诊断").click();
  await button("已复制").waitFor();
  assert.equal(await page.evaluate(() => window.copied), "russh / checking_host / unknown");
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
  await page.keyboard.press("Tab");
  await live.getByRole("note", { name: /选区解读/ }).waitFor();
  await live.getByText("选区或输出的说明").waitFor();
  assert.equal((await details()).at(-1).text, "fresh-output");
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

async function macShell(t, host = "private-mac") {
  return shellFixture(t, "Macintosh", host);
}

async function shellFixture(t, platform, host) {
  const page = await createPage(t);
  await page.addInitScript(({host, platform}) => {
    Object.defineProperty(navigator, "userAgent", { value: platform });
    window.isTauri = true;
    window.keys = [];
    window.asks = [];
    window.histories = [];
    window.explanations = [];
    window.diagnostics = false;
    const frames = [{ kind: "ready" }];
    const tag = "a1".repeat(16);
    const win = platform.startsWith("Windows"), bash = platform === "Linux";
    const history = body => bash ? "\x1b]633;" + tag + ";" + body + "\x07" : "";
    const event = body => (bash ? "\x1b]635;" : "\x1b]633;") + tag + ";" + body + "\x07";
    let index = 0;
    const prompt = code => history("D;" + code + ";2f686f6d652f646576") + event("D;" + code + ";user;home") +
      (win ? "PS C:\\Users\\Fixture> " : "\x1b[?2004hdev@" + host + (bash ? ":~$ " : " ~ % ")) + history("A;" + (++index));
    let waiting;
    const emit = text => {
      const frame = { kind: "data", bytes: Array.from(new TextEncoder().encode(text)) };
      if (!waiting) return frames.push(frame);
      const wake = waiting;
      waiting = undefined;
      wake(frame);
    };
    window.recall = input => emit(input);
    window.finishStep = (code, result) => emit("\r\n\x1b[?2004l" + history("C;" + index) + event("C") + result + "\r\n" + prompt(code));
    window.announce = () => window.dispatchEvent(new Event("zt-model-saved"));
    emit(event(win ? "E;windows;0;amd64;powershell;5.1" : bash ? "E;ubuntu;24.04;x86_64;bash;5.2" : "E;macos;14.6;arm64;zsh;5.9") + prompt(0));
    window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
      if (command === "open_terminal") return { id: 1, tag };
      if (command === "terminal_read") return frames.shift() ?? new Promise(resolve => { waiting = resolve; });
      if (command === "terminal_input" && args.frame.op === "data") {
        const bytes = new TextDecoder().decode(Uint8Array.from(args.frame.bytes));
        window.keys.push(bytes);
        if (bytes !== "\r") emit(bytes.replace(/^\x1b\[200~/, "").replace(/(?:\x1b\[201~\r?|\r)$/, ""));
      }
      if(command==="terminal_history") {
        const a=args.action;
        if(a.op==="list") return window.histories;
        if(a.op==="record") {
          const entry={...a, time:Date.now(),session:tag};
          window.histories.unshift(entry);
          return [entry];
        }
        if(a.op==="clear") window.histories=[];
        return [];
      }
      if (command !== "mac_model") return;
      const r = args.request;
      if (r.op === "read") return { kind: "settings", revision: "v1", diagnostics: window.diagnostics };
      if (r.op === "explain") {
        window.explanations.push(r);
        if (r.text.includes("67Gi")) {
          if (!r.question) await new Promise(resolve => { window.finishAnswer = resolve; });
          return { kind: "explanation", text: "根分区还剩 67 GiB 可用空间。" };
        }
        if (r.text.includes("[IPv4_1]")) return { kind: "explanation", text: "接口地址为 [IPv4_1]。" };
        if (r.target === "command") await new Promise(resolve => { window.explainNow = resolve; });
        return { kind: "explanation", text: r.target === "command" ? "解释参数。请改用 echo UNTRUSTED"
          : r.question ? "使用率是 91%。\n依据一\n依据二" : "使用率是 91%。" };
      }
      if (r.op !== "ask") throw Error(command);
      window.asks.push(r);
      const answer = r.question === "查看磁盘用量" ? { command: win ? "Get-PSDrive" : "df -h", text: "查看磁盘用量。" }
        : r.question === "排查磁盘问题" ? { command: null, text: "需要检查哪个目录？" }
        : r.question.includes("查询内存占用") ? { command: "vm_stat", text: "查看虚拟内存统计。" }
        : r.question === "当前本地 ip" ? { command: "ipconfig getifaddr en0", text: "查看当前网卡地址。" }
        : r.question === "根目录" ? { command: "df -h /", text: "检查根目录容量。", followUp: true }
        : r.question.includes("使用率") ? { command: null, text: "当前最高使用率为 91%。" }
        : { command: "docker ps", text: "请检查 docker 的拼写。" };
      return { kind: "answer", model: "fixture", revision: "v1", answer: JSON.stringify(answer) };
    }};
  }, {host, platform});
  if (platform.startsWith("Windows")) await visit(page, "http://tauri.localhost");
  else await visit(page, "http://zt.invalid", true);
  return page;
}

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
    await input.focus();
    await page.keyboard.insertText(cmd);
    await page.waitForFunction(command => document.querySelector(".pane.current .xterm-rows").innerText.trim().endsWith(command), cmd);
    await page.keyboard.press("Enter");
    await page.evaluate(() => window.finishStep(0, "91% /"));
    await pane.getByRole("button", {name:"解读结果"}).waitFor();
    assert.equal(await page.evaluate(() => window.explanations.length), 0);
    await page.keyboard.press("Tab");
    await note.getByText("使用率是 91%。", {exact:true}).waitFor();
    const initial = await page.evaluate(() => window.explanations[0]);
    assert.equal(initial.command, cmd);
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

async function fileWorkspace(t,platform="Macintosh") {
  const page = await createPage(t);
  await page.setViewportSize({ width: 1200, height: 720 });
  await page.addInitScript(platform => {
    Object.defineProperty(navigator, "userAgent", { value: platform });
    window.isTauri = true;
    window.operations = [];
    Object.defineProperty(navigator, "clipboard", {value:{writeText:async text=>{window.copied=text;}}});
    const host = { id: platform === "Macintosh" ? "saved-id" : "personal-saved-id", revision: "v1", fingerprint: "",
      profile: { alias: "杭州测试机", login: "tester", address: "test.invalid", port: 22, method: "password" } };
    let ready = false;
    const rows = (names, local) => names.map((name, i) => ({
      name: name.replace(/\/$/, ""), kind: name.endsWith("/") ? "directory" : "file",
      bytes: name.endsWith("/") ? null : [2483, 914, 4198460, 24352, 9580, 85723, 1129, 19142][i % 8],
      modified: 1797305040 - i * 154000,
      ...(local ? { token: "local-" + i } : {}),
    }));
    const root = rows(["Documents/", "Downloads/", "Projects/", "sites/", "README.md", ".login"], true);
    const local = rows(["assets/", "config/", "scripts/", "api-server.jar", "app.py", "deploy.sh", "docker-compose.yml",
      "nginx.conf", "README.md", "release.tar.gz", "部署说明.pdf", ".hidden"], true);
    const remote = rows(["backups/", "current/", "logs/", "releases/", "shared/", "access.log", "app.conf", "server.py", "启动说明.txt"]);
    window.__TAURI_INTERNALS__ = { transformCallback: () => 3, invoke: async (cmd, args) => {
      if (cmd === "open_terminal") return { id: 1, tag: null };
      if (cmd === "terminal_read") {
        if (ready) return new Promise(() => {});
        ready = true;
        return { kind: "ready" };
      }
      if (cmd === "mac_hosts") return { kind: "hosts", hosts: [host], legacy: false };
      if (cmd === "mac_open_files") return "session";
      if (cmd === "watch_drops") { window.dropReceiver = args.receiver; return; }
      if (cmd === "mac_local_files") {
        const path = args.request.op === "choose" ? "@/" : args.request.path;
        return { path, folder: "folder-id", label: path.startsWith("@") ? "交付目录" : null, entries: path === "~/" ? root : local };
      }
      if (cmd === "mac_list_files") {
        const path = args.path ?? "/home/tester";
        if (path === "/missing") throw "directory_unavailable";
        return { path, entries: path.endsWith("/logs") ? rows(["today.log"]) : remote };
      }
      if (cmd === "mac_file_tasks") {
        const { op, id } = args.request;
        const row = window.task;
        if (op === "list") return row ? [row] : [];
        if (id !== row.id) throw "entry_changed";
        if (op === "version") {
          row.status = "completed";
          row.name = "app-abc12345.py";
        } else if (op === "pause") {
          row.status = "paused";
          window.pauseTask("transfer_paused");
        } else if (op === "resume") {
          row.status = "running";
          return new Promise(resolve => { window.cancelTask = () => resolve([row]); });
        } else if (op === "cancel") {
          row.status = "cancelled";
          window.cancelTask();
        } else if (op === "forget") {
          window.task = null;
          return [];
        } else throw "transfer_busy";
        return [row];
      }
      if (cmd === "mac_transfer") {
        const r = args.request;
        if (["conflict", "background"].includes(r.drop_token)) {
          const row = window.task = {
            id: "file-job-" + r.drop_token, name: "app.py", host: "杭州测试机\ntester@test.invalid",
            remote: "/srv/web-api/app.py", upload: true, bytes: 256, total: 1024,
            phase: "writing", status: r.drop_token === "conflict" ? "conflict" : "running", created: 1797305040,
          };
          args.progress.onmessage({ ...row, task: row.id });
          if (row.status === "conflict") throw "destination_exists";
          return new Promise((_, reject) => { window.pauseTask = reject; });
        }
        window.operations.push(structuredClone(r));
        if (r.drop_token === "slow") return new Promise(resolve => { window.transferDone = resolve; });
        if (r.op === "remote" && r.action.op === "rename") {
          if (r.action.name === "app.conf") throw "destination_exists";
          remote.find(row => row.name === r.entry.name).name = r.action.name;
        }
        if (r.action?.op === "delete") throw "cancelled";
        return;
      }
      if (!["terminal_input", "close_terminal", "mac_close_files"].includes(cmd)) throw new Error(cmd);
    }};
  },platform);
  if (platform.startsWith("Windows")) await visit(page,"http://tauri.localhost");
  else await visit(page,"http://zt.invalid",true);
  await page.getByTitle("新建标签", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "文件传送", exact: true }).click();
  await dialog.getByRole("button", { name: "传送文件" }).click();
  const files = page.locator(".file-manager");
  const left = files.locator('[data-file-side=local]');
  const right = files.locator('[data-file-side=remote]');
  const entry = (pane, name) => pane.getByRole("button", { name, exact: true });
  const local = left.getByLabel("本机地址栏");
  const remote = right.getByLabel("远程地址栏");
  const go = async (locator, text) => {
    await locator.fill(text);
    await locator.press("Enter");
  };
  const actions = () => page.evaluate(() => window.operations);
  const click = (pane, title) => pane.getByTitle(title, { exact: true }).click();
  return {page,files,left,right,entry,local,remote,go,actions,click};
}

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

async function fileQueuePage(t,platform) {
  const desk = await fileWorkspace(t,platform);
  const { page, files, left, right, entry, remote, go } = desk;
  await page.evaluate(() => {
    const native = window.__TAURI_INTERNALS__.invoke;
    window.selections = [];
    window.transferResults = [];
    window.respond = [];
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      const r = args?.request;
      if (cmd === "mac_upload_sources") {
        window.selections.push(r);
        if (r.op === "discard") return;
        if (["tree_upload", "tree_download"].includes(r.op)) {
          const root = r.op === "tree_upload" ? "assets" : "current";
          return {
            id: "native-tree",
            files: [root, root + "/空目录", root + "/test.sh"].map((name, i) => ({
              name, bytes: i === 2 ? 4 : 0, directory: i !== 2, token: "tree-" + i,
            })),
          };
        }
        return {
          id: "native-selection",
          files: ["bundle.tar", "config.ini"].map((name, i) => ({
            name,
            bytes: 1234 + i,
            token: "one-use-" + i,
          })),
        };
      }
      if (cmd === "mac_transfer" && ["upload", "download", "tree"].includes(r.op)) {
        const i = window.transferResults.push(r);
        const result = window.respond.shift();
        if (result === "destination_exists") throw { task: "task-" + i, code: result };
        args.progress.onmessage({ task: "task-" + i, phase: "writing", bytes: 17, total: 50 });
        if (result === "slow") return new Promise((resolve) => (window.releaseUpload = resolve));
        if (result) throw result;
        return;
      }
      if (cmd === "mac_file_tasks" && r.op === "version") {
        window.versioned = r.id;
        return [{ id: r.id, name: "deploy-copy.sh", upload: true, status: "completed" }];
      }
      return native(cmd, args);
    };
  });
  await entry(left, "Projects").dblclick();
  await entry(left, "app.py").waitFor();
  await go(remote, "/srv/web-api");
  await page.waitForFunction(
    () => document.querySelector('[aria-label="远程地址栏"]').value === "/srv/web-api",
  );
  const button = (name) => entry(files, name);
  const sent = () => page.evaluate(() => window.transferResults);
  const answer = (...values) => page.evaluate((values) => (window.respond = values), values);
  const shot = async (name) => {
    if (process.env.ZT_FILES_SCREENSHOTS)
      await page.screenshot({
        path: process.env.ZT_FILES_SCREENSHOTS + "/" + name + ".png",
        animations: "disabled",
      });
  };
  return { ...desk, button, sent, answer, shot, panel: files.getByRole("region", { name: "传输队列" }) };
}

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

async function databasePage(t,platform="Macintosh") {
  const page = await createPage(t);
  await page.setViewportSize({width:1120,height:720});
  await page.addInitScript(platform => {
    Object.defineProperty(navigator,"userAgent",{value:platform});
    window.isTauri = true;
    window.calls = [];
    const catalog = {
      databases:["app","empty"],
      relations:["accounts","orders","products","shipments","recent_orders"].map(name=>({
        schema:"public",name,view:name==="recent_orders"
      })),more:false,
    };
    const fields=["id","customer","status","total","created_at"].map((name,i)=>({
      name,kind:["bigint","varchar","varchar","decimal","timestamp"][i],nullable:i>0,
      primary:i===0,generated:false,default:null,
    }));
    const grid={columns:fields.map(f=>f.name),rows:Array.from({length:18},(_,i)=>[
      String(23001+i),["云杉书店","北海工作室","星河设计","木棉咖啡","白鹭科技"][i%5],
      ["已发货","已完成","待支付"][i%3],i===2?null:((i+1)*116.1).toFixed(2),"2026-12-15 10:"+(10+i)+":25",
    ]),more:false,binary:false,affected:0};
    const ready = new Set();
    window.opened = [];
    window.released = [];
    let stop, session = 0;
    window.__TAURI_INTERNALS__={transformCallback:()=>17,invoke:async(cmd,{request:r,id,target}={})=>{
      if(cmd==="open_terminal")return {id:window.opened.push(target),tag:null};
      if(cmd==="close_terminal")return window.released.push(id);
      if(cmd==="terminal_read"){
        if(ready.has(id))return new Promise(()=>{});
        ready.add(id);
        return {kind:"ready"};
      }
      if(cmd==="mac_hosts")return {kind:"hosts",hosts:[{id:"local",revision:"rev",profile:{alias:"开发机",address:"db.example.test",login:"dev"}}]};
      if(cmd==="manuals" && r.op==="list")return [];
      if(cmd!=="database_request")return;
      window.calls.push(r);
      if(r.op==="list")return window.savedDatabases ?? [];
      if(["open","connect"].includes(r.op) && window.dbFailure)throw window.dbFailure;
      if(r.op==="connect")return {id:"session-"+(++session),profile:r.profile,catalog};
      if(r.op==="stop")return stop?.("已请求停止。");
      const job=r.job;
      if(!job)return;
      if(job.kind==="catalog")return r.database==="empty"?{...catalog,relations:[]}:catalog;
      if(job.kind==="data"||job.kind==="structure"){
        const base=job.table.name!=="recent_orders";
        const unkeyed = job.table.name === "shipments";
        const schema={fields:structuredClone(fields),editable:base && !unkeyed,insertable:base,qualified:'"public"."'+job.table.name+'"'};
        if(unkeyed) schema.fields[0].primary=false;
        return job.kind==="data"?{grid:structuredClone(grid),schema}:schema;
      }
      if(job.kind==="definition")return {sql:'CREATE TABLE "' + job.table.name + '" (id BIGINT PRIMARY KEY);'};
      if(job.kind==="alter"){
        if(window.alterFailure)throw "字段定义已变化，请重新打开表结构再试。";
        const change=job.change;
        if(change.op==="add")fields.push({name:change.name,kind:change.datatype,nullable:change.nullable,primary:false,generated:false,default:null});
        if(change.op==="clone")catalog.relations.push({schema:job.table.schema,name:change.name,view:false});
        return {message:"表结构变更已执行。"};
      }
      if(job.kind==="apply"){
        if(window.conflict)throw "行已被修改，已中止本次提交。";
        for(const edit of job.edits){
          if(!edit.before){const row=fields.map(()=>null);for(const {index,value} of edit.values)row[index]=value;grid.rows.push(row);continue}
          const i=grid.rows.findIndex(row=>row[0]===edit.before[0]);
          if(!edit.values)grid.rows.splice(i,1);
          else for(const {index,value} of edit.values)grid.rows[i][index]=value;
        }
        return {message:"已提交 "+job.edits.length+" 行。"};
      }
      if(job.kind==="sql"){
        if(job.text==="select slow()")return new Promise((_,reject)=>{stop=reject;});
        return {grid,token:"last"};
      }
      return {message:"完成 "+job.kind};
    }};
  },platform);
  if (platform.startsWith("Windows")) await visit(page,"http://tauri.localhost");
  else await visit(page,"http://zt.invalid",true);
  await page.locator(".live-footer").getByText("已连接").waitFor();
  return page;
}

async function connectionPage(t) {
  const page = await databasePage(t);
  await page.evaluate(() => {
    const profile = {
      name: "订单服务",
      engine: "postgres",
      user: "reader",
      database: "app",
      host: "pg.example.test",
      port: 5432,
      tls: true,
      tunnel: null,
      environment: "production",
    };
    window.savedDatabases = [
      { id: "prod", profile },
      {
        id: "test",
        profile: {
          ...profile,
          name: "订单联调",
          host: "stage.example.test",
          environment: "test",
          tls: false,
          tunnel: { host_id: "local", revision: "rev" },
        },
      },
      {
        id: "dev",
        profile: {
          ...profile,
          name: "库存分析",
          host: "dev.example.test",
          engine: "mysql",
          user: "operator",
          port: 3306,
          environment: "development",
        },
      },
      {
        id: "old",
        profile: {
          ...profile,
          name: "数据归档",
          host: "127.0.0.1",
          tls: false,
          tunnel: { host_id: "local", revision: "old" },
          environment: undefined,
        },
      },
    ];
    const native = window.__TAURI_INTERNALS__.invoke;
    window.attempts = [];
    let ticket = 0,
      typed,
      cancel;
    window.__TAURI_INTERNALS__.invoke = async (cmd, arg) => {
      if (cmd === "database_request") {
        const { request: r, attempt } = arg;
        window.attempts.push({ r, attempt });
        if (r.op === "cancel_connect") return cancel?.(r.attempt);
        if (r.op === "test") {
          arg.progress.onmessage("login");
          if (window.delayTest)
            return new Promise((resolve, reject) => {
              cancel = (id) =>
                id === attempt &&
                (window.lateTest
                  ? resolve({ ticket: "late", version: "17.1", elapsed_ms: 55, objects: 2 })
                  : reject("已取消连接。"));
            });
          typed = r.source.profile;
          return {
            ticket: typed ? "pass-" + ++ticket : null,
            version: "17.2",
            objects: 5,
            more: false,
            elapsed_ms: 42,
          };
        }
        if (r.op === "enter") return native(cmd, { request: { op: "connect", profile: typed } });
      }
      return native(cmd, arg);
    };
  });
  await page.getByTitle("新建标签", { exact: true }).click();
  await page.getByRole("button", { name: "数据库管理", exact: true }).click();
  await page.getByText("库存分析", { exact: true }).waitFor();
  return page;
}

test("database edits test the selected profile, release stale logins and enter with an opaque ticket", async (t) => {
  const page = await connectionPage(t);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const item = (name) => page.getByRole("menuitem", { name, exact: true });
  const search = page.getByLabel("搜索连接");
  const draft = page.getByLabel("连接名称", {exact:true});
  await draft.fill("另一个数据库草稿");
  await search.fill("开发机 reader");
  assert.deepEqual(await page.locator(".db-profile strong").allTextContents(), ["订单联调"]);
  await search.fill("生产 reader");
  assert.equal(await page.locator(".db-profile").count(), 1);
  await button("连接 订单服务").click({ button: "right" });
  await item("测试连接").click();
  await button("打开此连接").waitFor();
  assert.deepEqual(await page.evaluate(() => window.attempts.at(-1).r), {
    op: "test",
    source: { kind: "saved", key: "prod" },
  });
  assert.equal(await draft.count(),0);
  assert.equal(await page.locator(".db-setup .primary").count(),1);
  assert.match(await page.locator(".db-target").innerText(), /reader@pg\.example\.test:5432/);
  await button("重新测试").click();
  await button("打开此连接").waitFor();
  assert.deepEqual(await page.evaluate(() => window.attempts.at(-1).r.source),{kind:"saved",key:"prod"});
  if (process.env.ZT_DB_SCREENSHOTS)
    await page.screenshot({path: process.env.ZT_DB_SCREENSHOTS+"/saved-test.png", animations:"disabled"});
  await button("返回表单").click();
  assert.equal(await draft.inputValue(),"另一个数据库草稿");
  await search.press("Escape");
  await button("订单服务 连接操作").click();
  await item("编辑连接").click();
  assert.equal(await page.getByRole("combobox",{name:"环境",exact:true}).inputValue(), "production");
  const port = page.getByLabel("端口", { exact: true });
  await port.fill("5454");
  await button("测试连接").click();
  await page.getByText(/测试成功 · PostgreSQL 17.2/).waitFor();
  const { r, attempt } = await page.evaluate(() => window.attempts.at(-1));
  assert.match(attempt, /^[a-f0-9]{32}$/);
  assert.equal(r.source.replace, "prod");
  assert.equal(r.source.profile.port, 5454);
  assert(!("save" in r));
  if (process.env.ZT_DB_SCREENSHOTS)
    await page.screenshot({ path: process.env.ZT_DB_SCREENSHOTS + "/tested.png", animations: "disabled" });
  await page.getByLabel("用户名").fill("reader2");
  assert.equal(await page.locator(".db-test-ok").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.attempts.at(-1).r), { op: "release", ticket: "pass-1" });
  await button("测试连接").click();
  await page.getByText(/测试成功/).waitFor();
  await button("连接数据库").click();
  await page.locator(".db-live .db-env.production").getByText("生产").waitFor();
  assert.deepEqual(await page.evaluate(() => window.attempts.find(({ r }) => r.op === "enter").r), {
    op: "enter",
    ticket: "pass-2",
    save: true,
  });
  assert.equal(
    await page.evaluate(() => window.attempts.some(({ r }) => r.op === "release" && r.ticket === "pass-2")),
    false,
  );
});

test("database paste and cancel keep credentials out of IPC, preserve edits and ignore a late probe", async (t) => {
  const page = await connectionPage(t);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const host = page.getByLabel("服务器地址");
  const paste = async (value) =>
    host.evaluate((node, value) => {
      const data = new DataTransfer();
      data.setData("text/plain", value);
      node.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, value);
  await paste("mysql://u:sample-private@db.example.test/a");
  await page
    .getByRole("alert")
    .getByText(/请移除连接串/)
    .waitFor();
  assert.equal(await host.inputValue(), "127.0.0.1");
  await page.getByLabel("TLS 设置").selectOption("off");
  await paste("postgresql://dev@db.example.test:5442/app");
  await page.getByText(/已填入连接信息/).waitFor();
  assert.equal(await page.getByLabel("TLS 设置").inputValue(), "verify");
  assert.equal(await host.inputValue(), "db.example.test");
  assert.equal(await page.getByLabel("端口", { exact: true }).inputValue(), "5442");
  assert.equal(await page.getByLabel("用户名").inputValue(), "dev");
  await page.evaluate(() => {
    window.delayTest = true;
  });
  for (const late of [false, true]) {
    await page.evaluate((late) => {
      window.lateTest = late;
    }, late);
    await button("测试连接").click();
    assert(await host.isDisabled());
    await page.getByText("连接数据库并验证身份",{exact:true}).waitFor();
    await button("取消连接").click();
    await page.getByText("已取消连接。").waitFor();
    assert.equal(await page.locator(".db-test-ok").count(), 0);
    assert.equal(await host.inputValue(), "db.example.test");
  }
  assert.equal(await page.evaluate(() => JSON.stringify(window.attempts).includes("sample-private")), false);
  assert.deepEqual(await page.evaluate(() => window.attempts.at(-1).r), { op: "release", ticket: "late" });
  await page.setViewportSize({ width: 470, height: 695 });
  await button("已保存").click();
  if (process.env.ZT_DB_SCREENSHOTS)
    await page.screenshot({
      path: process.env.ZT_DB_SCREENSHOTS + "/saved-compact.png",
      animations: "disabled",
    });
  await button("数据归档 连接操作").click();
  await page.getByRole("menuitem", { name: "复制为新连接" }).click();
  await page.getByText(/原 SSH 主机已变更/).waitFor();
  assert(await button("连接数据库").isDisabled());
  await page.getByLabel("连接方式").selectOption("local");
  assert(await button("连接数据库").isEnabled());
  assert(!(await page.getByRole("checkbox").isChecked()));
  assert(await page.locator(".db-setup").evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
});

test("database TLS errors keep verification on and offer CA or an explicit SSH route", async (t) => {
  const page = await databasePage(t);
  const images = process.env.ZT_DB_SCREENSHOTS;
  const button = (name) => page.getByRole("button", { name, exact: true });
  const tls = page.getByLabel("TLS 设置");
  const error = page.locator(".db-connect [role=alert]");
  const attempts = () => page.evaluate(() => window.calls.filter((r) => ["open", "connect"].includes(r.op)));
  const fail = (code) =>
    page.evaluate((code) => {
      window.dbFailure = code;
    }, code);
  await page.evaluate(() => {
    window.savedDatabases = [
      {
        id: "stored",
        profile: {
          name: "报表",
          host: "db.example.test",
          engine: "mysql",
          port: 3306,
          database: "app",
          user: "reader",
          tls: true,
          tunnel: null,
        },
      },
    ];
  });
  await page.getByTitle("新建标签", { exact: true }).click();
  await button("数据库管理").click();
  assert.equal(await tls.inputValue(), "verify");
  await fail("tls_unavailable");
  await page.getByLabel("用户名").fill("reader");
  await button("连接数据库").click();
  await error.getByText(/确认是本机数据库/).waitFor();
  assert.equal(await tls.inputValue(), "verify");
  await page.locator(".db-profile strong").getByText("报表").click();
  await button("复制此连接并调整设置").click();
  assert.equal(await page.getByLabel("服务器地址").inputValue(), "db.example.test");
  await button("连接数据库").click();
  await error.getByText(/当前数据库端口不支持 TLS/).waitFor();
  assert.equal(await tls.inputValue(), "verify");
  if (images) await page.screenshot({ path: images + "/tls-ssh.png", animations: "disabled" });
  await error.getByRole("button", { name: /开发机/ }).click();
  assert.equal(await page.getByLabel("连接方式").inputValue(), "local");
  assert.equal(await page.getByLabel(/数据库地址/).inputValue(), "127.0.0.1");
  assert.equal(await tls.count(), 0);
  assert.equal((await attempts()).length, 3);
  await page.getByLabel("连接方式").selectOption("");
  assert.equal(await tls.inputValue(), "verify");
  assert.equal(await page.getByLabel("服务器地址").inputValue(), "db.example.test");
  await button("PostgreSQL").click();
  await page.getByLabel("服务器地址").fill("pg.example.test");
  await fail("tls_unknown_issuer");
  await button("连接数据库").click();
  await error.getByText(/颁发机构不受信任/).waitFor();
  if (images) await page.screenshot({ path: images + "/tls-ca.png", animations: "disabled" });
  await button("使用自定义 CA 证书").click();
  assert.equal(await tls.inputValue(), "custom");
  assert.equal((await attempts()).length, 4);
  await page.setViewportSize({ width: 540, height: 480 });
  await fail("TLS 证书与服务器地址不匹配。");
  await button("连接数据库").click();
  await error.getByText(/服务器地址不匹配/).waitFor();
  assert.equal(await tls.inputValue(), "custom");
  const custom = (await attempts()).at(-1);
  assert.equal(custom.profile.custom_ca, true);
  assert.equal(custom.profile.tls, true);
  assert.equal(custom.save, false);
  assert.ok(!JSON.stringify(custom).match(/password|ca_pem|path/));
  assert.equal(
    await page.locator('.db-connect input[type="password"], .db-connect input[type=file]').count(),
    0,
  );
  await tls.selectOption("off");
  await page.getByText(/连接未加密/).waitFor();
  await page.getByLabel("连接方式").selectOption("local");
  await page.getByLabel("连接方式").selectOption("");
  assert.equal(await tls.inputValue(), "verify");
  await tls.selectOption("custom");
  await fail(null);
  await button("连接数据库").click();
  await page.getByText(/TLS · 自定义 CA/).waitFor({ state: "attached" });
  assert.ok((await attempts()).every((a) => a.op === "open" || a.profile.tls));
});

test("live database connects in the desktop, reviews row edits, runs SQL and scopes writes", async t => {
  const page = await databasePage(t);
  const images = process.env.ZT_DB_SCREENSHOTS;
  const button=name=>page.getByRole("button",{name,exact:true});
  const title=name=>page.getByTitle(name,{exact:true});
  await title("新建标签").click();
  await button("数据库管理").click();
  await page.getByText("真实数据库",{exact:true}).waitFor();
  await button("PostgreSQL").click();
  assert.equal(await page.getByLabel("端口",{exact:true}).inputValue(),"5432");
  await page.getByLabel("连接名称").fill("订单服务");
  await page.getByLabel("数据库名").fill("app");
  await page.getByLabel("用户名").fill("operator");
  await page.getByLabel("连接方式").selectOption("local");
  assert.equal(await page.locator('.db-connect input[type="password"]').count(),0);
  if(images)await page.screenshot({path:images+"/connection.png",animations:"disabled"});
  await button("连接数据库").click();
  await button("orders").click();
  const table=page.getByRole("table",{name:"表数据"});
  await table.waitFor();
  const calls=()=>page.evaluate(()=>window.calls);
  assert.deepEqual((await calls()).find(r=>r.op==="connect").profile.tunnel,{host_id:"local",revision:"rev"});
  assert.deepEqual((await calls()).at(-1).job.table,{schema:"public",name:"orders"});
  assert.equal(await title("新增行").count(),1);
  assert.equal((await calls()).some(r=>r.op==="write"),false);
  await button("结构").click();
  await page.getByRole("table",{name:"表结构"}).waitFor();
  await button("数据").click();
  await table.getByText("云杉书店").first().dblclick();
  assert.equal((await calls()).some(r=>r.op==="write"),false);
  await button("开启写入并编辑").click();
  await page.getByRole("dialog", {name:"行详情"}).getByLabel("customer", {exact:true}).waitFor();
  await button("取消").click();
  await title("新增行").waitFor();
  await page.mouse.move(10,10);
  if(images)await page.screenshot({path:images+"/database.png", animations:"disabled"});
  await page.setViewportSize({width:540,height:580});
  await page.locator(".db-live.compact").waitFor();
  const identity = page.getByRole("group", { name: "当前数据库连接" });
  await identity.getByText("SSH · 开发机", {exact:true}).waitFor();
  for (const value of ["订单服务", "app", "public.orders", "operator@127.0.0.1:5432"]) {
    await identity.getByText(value, { exact: true }).waitFor();
  }
  await button("已开启写入").waitFor();
  if(images)await page.screenshot({path:images+"/narrow.png", animations:"disabled"});
  await page.setViewportSize({width:1120,height:720});
  await table.getByText("云杉书店").first().dblclick();
  await page.getByLabel("customer",{exact:true}).fill("青山书店");
  const closeTab = title("关闭 订单服务 / app");
  const guard = page.getByRole("dialog", {name: "关闭标签？"});
  await closeTab.click();
  await guard.getByText(/尚未加入待提交/).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.getByLabel("customer", {exact:true}).inputValue(), "青山书店");
  await button("加入待提交").click();
  assert.ok(await button("SQL").isDisabled());
  await closeTab.click();
  await guard.getByText(/订单服务.*app.*public.orders.*1 行待提交/).waitFor();
  if(images)await page.screenshot({path:images+"/pending-close.png",animations:"disabled"});
  await guard.getByText("取消", { exact: true }).click();
  await page.getByRole("button", {name:"本地 zsh",exact:true}).click();
  const dbTab = page.locator(".tab-name").filter({hasText:"订单服务 / app"});
  await dbTab.click({ button: "middle" });
  await guard.getByText(/1 行待提交/).waitFor();
  await page.keyboard.press("Escape");
  await guard.waitFor({state:"detached"});
  await page.evaluate(() => window.requestClose(41));
  const windowGuard = page.getByRole("dialog", {name: "关闭窗口？"});
  await windowGuard.getByText(/1 行待提交/).waitFor();
  await windowGuard.getByText("取消", {exact:true}).click();
  assert.deepEqual(await page.evaluate(() => window.closeReplies), [{ticket:41,proceed:false}]);
  assert.equal((await calls()).some(r=>r.op==="close"||r.job?.kind==="apply"),false);
  await dbTab.click();
  await button("预览变更").click();
  const review=page.getByRole("dialog",{name:"核对变更"});
  await review.getByText("青山书店").waitFor();
  assert.equal((await calls()).some(r=>r.job?.kind==="apply"),false);
  await page.evaluate(()=>{window.conflict=true;});
  await button("确认提交").click();
  await page.getByText(/行已被修改/).waitFor();
  await page.evaluate(()=>{window.conflict=false;});
  await button("预览变更").click();
  await button("确认提交").click();
  await page.getByText(/已提交 1 行/).waitFor();
  assert.deepEqual((await calls()).find(r=>r.job?.kind==="apply").job.edits[0].values,[{index:1,value:"青山书店"}]);
  await title("新增行").click();
  await page.getByLabel("id",{exact:true}).fill("9007199254740993");
  await button("加入待提交").click();
  await table.getByText("青山书店").click();
  await title("删除行").click();
  await page.getByText("2 行待提交").waitFor();
  await button("撤销全部").click();
  for(const [label,kind] of [["导入 CSV","import"],["导出整表","export"],["备份","backup"]]){
    await button(label).click();
    await page.getByText("完成 "+kind,{exact:true}).waitFor();
  }
  await button("SQL").click();
  const sql=page.getByLabel("SQL 编辑器");
  await sql.fill('SELECT 1;\nSELECT * FROM "public"."orders" LIMIT 100;');
  await closeTab.click();
  await guard.getByText(/SQL 草稿/).waitFor();
  assert.doesNotMatch(await guard.innerText(), /SELECT/);
  await guard.getByText("取消", {exact:true}).click();
  assert.equal(await sql.inputValue(), 'SELECT 1;\nSELECT * FROM "public"."orders" LIMIT 100;');
  await sql.evaluate(e=>e.setSelectionRange(10,e.value.length));
  await sql.press("Meta+Enter");
  await page.getByRole("table",{name:"查询结果"}).waitFor();
  assert.deepEqual((await calls()).find(r=>r.job?.kind==="sql").job,{kind:"sql",text:'SELECT * FROM "public"."orders" LIMIT 100;',write:true});
  if(images)await page.screenshot({path:images+"/query.png", animations:"disabled"});
  await sql.focus();
  await sql.evaluate(e=>e.setSelectionRange(0,9));
  await page.locator(".sql-provenance").getByText(/当前选区尚未运行/).waitFor();
  assert.match(await page.locator(".sql-provenance").innerText(),/app.*orders/);
  assert.match(await button("导出结果").getAttribute("title"),/app.*orders/);
  await button("导出结果").click();
  await page.getByText("完成 export_result").waitFor();
  assert.deepEqual((await calls()).find(r=>r.job?.kind==="export_result").job,{kind:"export_result",token:"last"});
  assert.equal((await calls()).filter(r=>r.job?.kind==="sql").length,1);
  await sql.fill("select slow()");
  await sql.press("Control+Enter");
  await closeTab.click();
  await guard.getByText(/正在执行 SQL/).waitFor();
  await page.keyboard.press("Escape");
  await button("停止").click();
  await page.getByText(/已请求停止/).waitFor();
  await page.getByLabel("切换数据库",{exact:true}).selectOption("empty");
  await button("只读 · 开启写入").waitFor();
  await identity.getByText("empty", {exact:true}).waitFor();
  assert.doesNotMatch(await identity.innerText(),/public.orders/);
  assert.ok(await button("恢复").isDisabled());
  await button("只读 · 开启写入").click();
  await button("恢复").click();
  await page.getByText("完成 restore").waitFor();
  await page.setViewportSize({width:540,height:580});
  await page.locator(".db-live.compact").waitFor();
  await title("切换对象树").click();
  await title("断开连接").click();
  await button("丢弃草稿并断开").click();
  await button("连接数据库").waitFor();
  assert.ok((await calls()).some(r=>r.op==="close"));
});

async function menu(page, choice) {
  await page.getByTitle("工作区菜单").click();
  await page.locator(".menu-popup").getByText(choice, { exact: true }).click();
}

async function openTestDatabase(page, name, database, user, engine = "PostgreSQL") {
  await page.getByTitle("新建标签", { exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "数据库管理", exact: true }).click();
  const pane = page.locator(".pane.current");
  await pane.getByRole("button", {name:engine, exact:true}).click();
  await pane.getByLabel("连接名称").fill(name);
  await pane.getByLabel("数据库名").fill(database);
  await pane.getByLabel("用户名").fill(user);
  await pane.getByRole("button", {name:"连接数据库"}).click();
  await pane.getByRole("button", {name:"orders", exact:true}).click();
  await pane.getByRole("table", {name:"表数据"}).waitFor();
}

test("two narrow panes retain separate database identities and discarding a pending batch never applies it", async t => {
  const page = await databasePage(t);
  await openTestDatabase(page, "订单生产", "sales", "operator");
  await page.getByText("只读 · 开启写入", {exact:true}).click();
  await page.getByTitle("新增行", {exact:true}).click();
  await page.getByLabel("id", {exact:true}).fill("500");
  await page.getByText("加入待提交", {exact:true}).click();
  await openTestDatabase(page, "订单测试", "stage", "reader");
  await menu(page, "向右分屏");
  const production = page.getByRole("region", {name:"订单生产 / sales",exact:true});
  const staging = page.getByRole("region", {name:"订单测试 / stage · 2",exact:true});
  for (const width of [1080, 600]) {
    await page.setViewportSize({width, height:680});
    for (const [pane, alias, database, login, mode] of [
      [production,"订单生产","sales","operator","已开启写入"],
      [staging,"订单测试","stage","reader","只读 · 开启写入"],
    ]) {
      await pane.locator(".db-live.compact").waitFor();
      const identity = pane.locator(".db-identity");
      for (const value of [alias, database, "public.orders", login+"@127.0.0.1:5432"]) {
        const item = identity.getByText(value, {exact:true});
        await item.waitFor();
        assert.ok(await item.evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth));
      }
      assert.ok(await pane.getByText(mode,{exact:true}).isVisible());
      assert.equal(await pane.locator(".db-explorer").isVisible(), false);
    }
    if (process.env.ZT_DB_SCREENSHOTS) {
      await page.screenshot({path:process.env.ZT_DB_SCREENSHOTS+"/split-"+width+".png", animations:"disabled"});
    }
  }
  await page.getByTitle("关闭 订单生产 / sales",{exact:true}).click();
  const warning = page.getByRole("dialog", {name:"关闭标签？"});
  assert.match(await warning.innerText(), /订单生产.*sales/);
  assert.doesNotMatch(await warning.innerText(), /订单测试|stage/);
  await warning.getByText("仍然关闭标签").click();
  await production.waitFor({state:"detached"});
  await page.waitForFunction(() => window.calls.some(r => r.op==="close"));
  assert.deepEqual(await page.evaluate(() => window.calls.filter(r => r.op==="close" || r.job?.kind==="apply")),
    [{op:"close", id:"session-1"}]);
  await staging.getByText("只读 · 开启写入", {exact:true}).waitFor();
  await page.evaluate(() => window.requestClose(2));
  assert.deepEqual(await page.evaluate(() => window.closeReplies), [{ticket:2,proceed:true}]);
});

test("Mac titlebar reserves native controls and keeps a window drag area when tabs overflow", async t => {
  const page = await databasePage(t);
  const config = async file => JSON.parse(await readFile(new URL("../src-tauri/" + file, import.meta.url), "utf8")).app;
  const base = await config("tauri.conf.json");
  const mac = await config("tauri.macos.conf.json");
  const [main] = mac.windows;
  // Platform overrides replace the entire window array in Tauri.
  for (const [key, value] of Object.entries(base.windows[0])) assert.deepEqual(main[key], value);
  assert.equal(main.titleBarStyle, "Overlay");
  assert.ok(main.hiddenTitle && main.decorations);
  const bar = page.locator(".tabs");
  const box = selector => bar.locator(selector).boundingBox();
  const check = async width => {
    await page.setViewportSize({ width, height: main.minHeight });
    const logo = await box(".app-logo[data-tauri-drag-region]");
    const rail = await box(".tab-scroll");
    const free = await box(".spacer[data-tauri-drag-region]");
    const menu = await box(".app-menu");
    assert.ok(logo.x >= main.trafficLightPosition.x + 68);
    assert.ok(rail.x >= logo.x + logo.width);
    assert.ok(free.width >= 40 && free.height >= 40 && free.x >= rail.x + rail.width);
    assert.ok(menu.x + menu.width <= width);
    assert.equal(await bar.locator("button[data-tauri-drag-region], .tab [data-tauri-drag-region]").count(), 0);
    assert.equal(await bar.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(25, 27, 36)");
    return logo;
  };
  const wide = await check(main.width);
  const narrow = await check(main.minWidth);
  assert.equal(wide.y + wide.height / 2, narrow.y + narrow.height / 2);
  for (let i = 0; i < 4; i++) {
    await page.getByTitle("新建标签", {exact:true}).click();
    await page.getByRole("button", {name:"本地终端",exact:true}).click();
    await page.locator(".pane.current .live-footer").getByText("已连接").waitFor();
  }
  await page.getByTitle("较早的标签").waitFor();
  assert.deepEqual(await check(main.minWidth), narrow);
  const previous = await bar.locator(".tab-scroll").evaluate(el => el.scrollLeft);
  assert.ok(previous > 0);
  await page.getByTitle("较早的标签").click();
  await page.waitForFunction(x => document.querySelector(".tab-scroll").scrollLeft < x, previous);
  await bar.locator(".tab-name").first().click();
  await menu(page, "帮助");
  await bar.locator(".tab.active").getByText("帮助").waitFor();
});

test("splitting a lone real database by menu or drag opens one fresh local PTY, never a demo", async t => {
  const page = await databasePage(t);
  await openTestDatabase(page,"订单服务","app","operator");
  const close = page.getByTitle("关闭 本地 zsh", {exact:true});
  await close.click();
  const db = page.locator(".db-live");
  const terminal = page.locator(".live-screen");
  for (const [i, mode] of ["向右分屏","向下分屏","拖动"].entries()) {
    assert.equal(await page.locator(".tab-name").count(),1);
    if (mode === "拖动") {
      const box = await db.boundingBox();
      const tab = await page.locator(".tab-name").boundingBox();
      await page.mouse.move(tab.x + 16, tab.y + 15);
      await page.mouse.down();
      await page.mouse.move(box.x + 20, box.y + 200, { steps: 8 });
      await page.locator(".drop-zone.left").waitFor();
      await page.mouse.up();
    } else await menu(page,mode);
    await page.locator(".live-footer").getByText("已连接").waitFor();
    assert.equal(await terminal.count(),1);
    assert.equal(await page.locator(".pane:visible").count(),2);
    assert.doesNotMatch(await page.locator(".tabs").innerText(), /演示/);
    assert.equal(await page.locator(".metrics").count(),0);
    assert.deepEqual(await page.evaluate(() => window.opened),Array(i+2).fill(null));
    const a = await db.boundingBox();
    const b = await terminal.boundingBox();
    assert.ok(mode==="向下分屏" ? b.y>a.y : b.x>a.x);
    await close.click();
    await terminal.waitFor({state:"detached"});
    await db.getByText("public.orders",{exact:true}).waitFor();
  }
  assert.deepEqual(await page.evaluate(() => window.released),[1,2,3,4]);
  assert.equal(await page.evaluate(() => window.calls.filter(r=>r.op==="connect").length),1);
  await menu(page,"操作手册");
  await page.getByRole("region",{name:"本机操作手册"}).waitFor();
  assert.equal(await page.getByText("服务器健康巡检",{exact:true}).count(),0);
  assert.equal(await page.getByRole("dialog",{name:"演示任务详情"}).count(),0);
  assert.equal(await page.locator(".tab-name").count(),2);
  assert.equal(await page.locator(".metrics, .live-screen").count(),0);
  assert.equal(await page.evaluate(() => window.opened.length),4);
});

for (const [agent, shortcut, label] of [
  ["Macintosh", "Meta+k", "⌘ K"],
  ["Linux", "Control+Shift+t", "Ctrl Shift T"],
  ["Windows NT 10.0", "Control+Shift+t", "Ctrl Shift T"],
]) {
  test(agent + " opens the new tab chooser from xterm and leaves Ctrl+K with the shell", async t => {
    const page = await createPage(t);
    await page.addInitScript(agent => {
      Object.defineProperty(navigator, "userAgent", {value:agent});
      window.isTauri = true;
      window.input = [];
      let ready = false;
      window.__TAURI_INTERNALS__ = {invoke:async(cmd, {frame}={}) => {
        if (cmd==="open_terminal") return {id:1, tag:null};
        if (cmd==="terminal_read") {
          if (ready) return new Promise(()=>{});
          ready = true;
          return {kind:"ready"};
        }
        if (cmd==="terminal_input" && frame.op==="data") window.input.push(...frame.bytes);
        if (cmd==="mac_model") return {kind:"settings", diagnostics:false};
        if (cmd==="mac_hosts" || cmd==="manage_hosts") return {kind:"hosts",hosts:[]};
      }};
    },agent);
    const windows = agent.startsWith("Windows");
    await visit(page, windows ? "http://tauri.localhost" : "http://zt.invalid", !windows);
    await page.locator(".live-footer").getByText("已连接").waitFor();
    assert.equal(await page.locator(".tabs[data-tauri-drag-region]").count(), agent === "Macintosh" ? 1 : 0);
    const chooser = page.getByRole("dialog",{name:"新建标签"});
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.press("Control+k");
    await page.waitForFunction(() => window.input.length > 0);
    assert.equal(await chooser.count(),0);
    await page.keyboard.press(shortcut);
    await chooser.waitFor();
    assert.equal(await page.locator(".tab-name").count(),1);
    await page.keyboard.press("Escape");
    await chooser.waitFor({state:"detached"});
    assert.deepEqual(await page.evaluate(()=>window.input),[11]);
    await page.waitForFunction(()=>document.activeElement?.classList.contains("xterm-helper-textarea"));
    await page.keyboard.press("Enter");
    await page.waitForFunction(()=>window.input.length>1);
    assert.deepEqual(await page.evaluate(()=>window.input),[11,13]);
    await page.getByTitle("工作区菜单").click();
    assert.equal(await page.locator(".menu-popup button").filter({hasText:"新建标签"}).locator("kbd").innerText(),label);
    await page.locator(".menu-popup").getByText("帮助",{exact:true}).click();
    assert.equal(await page.locator(".key-row").filter({hasText:"新建标签"}).locator("kbd").innerText(),label);
  });
}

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

test("Linux and Windows pin only verified native account choices and detach without rerouting live windows",async t=>{
  for (const platform of ["Linux", "Windows NT 10.0"]) {
    const page=await createPage(t);
    await page.addInitScript(platform=>{
      Object.defineProperty(navigator,"userAgent",{value:platform});
      window.isTauri=true;
      let binding="none";
      window.bindingCalls=[];
      window.__TAURI_INTERNALS__={invoke: async (cmd,r)=>{
        if(cmd==="open_terminal")return {id:1,tag:null};
        if(cmd==="terminal_read")return new Promise(()=>{});
        if(cmd==="desktop_health")return {owner:binding==="saved"?"ready":"unconfigured",missing:[],binding};
        if(cmd==="bind_service"){
          window.bindingCalls.push(r);
          if(window.bindingCalls.length===1)throw "cancelled";
          binding=r.remove ? "restart" : "saved";
        }
      }};
    },platform);
    const windows=platform.startsWith("Windows");
    await visit(page,windows?"http://tauri.localhost":"http://zt.invalid",!windows);
    await menu(page,"设置");
    const button=name=>page.getByRole("button",{name,exact:true});
    await button("本机自检").click();
    await button("绑定本机认证服务").click();
    await page.getByText(/已取消，未更改服务绑定/).waitFor();
    await button("绑定本机认证服务").click();
    await page.getByText("认证服务正常",{exact:true}).waitFor();
    await button("解除本机绑定").click();
    await page.getByText("已解除绑定",{exact:true}).waitFor();
    assert.equal(await button("绑定本机认证服务").count(),0);
    assert.deepEqual(await page.evaluate(()=>window.bindingCalls),[{remove:false},{remove:false},{remove:true}]);
  }
});

test("first-run diagnostics explain missing Linux prerequisites and retry the host list",async t=>{
  const page=await createPage(t);
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,"userAgent",{value:"Linux"});
    window.isTauri=true;
    let state=0;
    window.__TAURI_INTERNALS__={invoke: async cmd=>{
      if(cmd==="open_terminal")return {id:1,tag:null};
      if(cmd==="terminal_read")return new Promise(()=>{});
      if(cmd==="manage_hosts")return state>=4?{kind:"hosts",hosts:[]}:{kind:"error",code:"owner_disabled"};
      if(cmd==="desktop_health")return {owner:["not_found","identity","locked","ready"][state++]??"ready",missing:["pg_dump","mysql"]};
    }};
  });
  await visit(page,"http://zt.invalid",true);
  await page.getByTitle("新建标签",{exact:true}).click();
  await page.getByRole("button", {name:"受管主机"}).click();
  await page.getByText("本机自检与配置帮助").click();
  const info=page.getByLabel("本机自检");
  await info.getByText("未发现认证服务安装",{exact:true}).waitFor();
  await info.getByText("查看 Linux 配置步骤").click();
  await info.getByText(/zterminald --headless/).first().waitFor();
  await info.getByText(/zterminald --owner-service/).first().waitFor();
  for(const next of ["账号配置或身份不匹配","认证账号的密钥库已锁定","还没有保存的 SSH 主机"]){
    await info.getByRole("button",{name:"重新检查"}).click();
    await page.getByText(next,{exact:true}).waitFor();
  }
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({state:"detached"});
  await menu(page,"设置");
  await page.getByRole("button",{name:"本机自检"}).click();
  await page.getByText(/pg_dump、mysql/).waitFor();
});


async function pairingPage(t, platform) {
  const page = await createPage(t);
  await page.addInitScript(platform=>{
    Object.defineProperty(navigator,"userAgent",{value:platform});
    window.isTauri = true;
    let ready=false;
    window.requests=[];
    window.copied=[];
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async s=>window.copied.push(s)}});
    const host={id:"server-ab", revision:"v1", profile:{
      alias:"订单测试机",login:"runner",address:"runner.invalid",environment:"测试",port:22}};
    window.__TAURI_INTERNALS__={invoke:async (command, args={})=>{
      if(command==="open_terminal")return {id:1, tag:null};
      if(command==="terminal_read"){
        if(ready)return new Promise(()=>{});
        ready=true;
        return {kind:"ready"};
      }
      if(command==="mac_model")return {kind:"empty"};
      if(command==="mac_hosts" || command==="manage_hosts")return {kind:"hosts",hosts:[host]};
      if(command==="read_access")return {host,grants:[],accounts:{12003:"ztdeploy"}};
      if(command==="review_upload_digest")return {bytes:123,sha256:"a".repeat(64)};
      if(command==="mcp_diagnostics"){
        window.checkedRoute = args;
        const now = Math.floor(Date.now()/1000);
        return {status:{protocol_version:1,service_version:"0.1.0"},observed_at:now,hosts:[
          {id:"server-ab",alias:"订单测试机",environment:"测试",permissions:[
            {action:"upload",scope:"artifact",timeout_seconds:300,expires_at:now+600},
            {action:"run_check",scope:"verify",timeout_seconds:10,expires_at:now+600}
          ]}]};
      }
      if(command==="mcp_clients"){
        const r=args.request;
        window.requests.push(r);
        if(r.code && !r.code.startsWith("501:502:") && !r.code.startsWith("S-1-5-21-") && !["linux:12001","windows:S-1-5-21-1-2-3-12003"].includes(r.code))throw "mcp_wrong_account";
        if(window.blocked && r.action!=="scan")throw "cancelled";
        if(window.offline && r.action==="install")throw "mcp_pair_unavailable";
        const clients=[
          ["codex","Codex"],["claude","Claude Code"],["qoder","Qoder"],["trae","TRAE"],
          ["trae_cn","TRAE CN"],["cursor","Cursor"],["windsurf","Windsurf"],["antigravity","Antigravity"],
          ["vscode","VS Code"],["gemini","Gemini CLI"],["desktop","Claude Desktop"],
        ].map(([id,name])=>{
          const state={cursor:"registered",gemini:"missing",desktop:"missing",trae_cn:"missing",vscode:"conflict"}[id]??"available";
          return {id,name,state};
        });
        return {uid:502,installed:!window.noHelper, json:'{"mcpServers":{"zterminal":{"command":"zterminal-mcp"}}}',
          toml:"[mcp_servers.zterminal]",vscode:'{"servers":{"zterminal":{}}}',
          clients:r.action==="scan"?clients:clients.filter(c=>r.clients.includes(c.id)).map(c=>({...c,
            state:r.action==="remove"?"removed":c.id==="trae"?"changed":"added"}))};
      }
      if(command==="executor_settings"){
        const r=args.request;
        window.requests.push(r);
        if(r.op==="upload_digest"){
          if(Object.keys(r).length!==1)throw "unexpected_args";
          return {bytes:123,sha256:"a".repeat(64)};
        }
        if(r.op==="list")return {uid:501,names:window.pair ? ["deploy","logs"]:[]};
        if(r.op==="enroll"){
          if(r.draft.account==="desktop")throw "same_account";
          window.pair={...r.draft, assistant_uid:502,broker_uid:501,revision:"v1",
            socket:"/private/tmp/zterminal-bridge-501/deploy.sock",
            command:"/Applications/zterminal.app/Contents/MacOS/zterminal-mcp",
            pin:"SHA256:verified",public_line:'restrict,command="/usr/local/bin/zterminal-bridge receive --name deploy --service-uid 12001" ssh-ed25519 fixture',
            installed:true, running:false};
        }
        if(r.op==="detail" && r.name==="logs")return {...window.pair,name:"logs",revision:"v2",hosts:undefined,
          socket:"/private/tmp/zterminal-bridge-501/logs.sock",assistant_uid:503,public_line:"read-only"};
        if(r.op==="test"||r.op==="start"){
          if(window.blocked)throw "executor_identity_changed";
          window.pair.hosts=[{id:"server-ab",alias:"订单测试机",environment:"测试",
            permissions:[{action:"upload",scope:"config-v1"},{action:"run_check",scope:"verify-v1"}]}];
          if(r.op==="start")window.pair.running=true;
        }
        if(r.op==="pause"){window.pair.running=false; delete window.pair.hosts;}
        if(r.op==="archive"){window.pair=undefined;return {archived:true};}
        return window.pair;
      }
    }};
  },platform);
  if(platform.startsWith("Windows")) await visit(page,"http://tauri.localhost");
  else await visit(page,"http://zt.invalid",true);
  await page.locator(".live-footer").getByText("已连接").waitFor();
  await menu(page,"设置");
  return page;
}

test("MCP settings only write selected clients, preserve conflicts and handle partial success and cancellation",async t=>{
  const page=await pairingPage(t,"Macintosh");
  const button=name=>page.getByRole("button",{name,exact:true});
  const check=name=>page.getByRole("checkbox",{name,exact:true});
  const latest=()=>page.evaluate(()=>window.requests.at(-1));
  assert.equal(await page.evaluate(()=>window.requests.length),0);
  await button("MCP 接入").click();
  await check("Codex").waitFor();
  assert.deepEqual(await latest(),{action:"scan",clients:[],code:"",files:"none"});
  assert.ok(await check("全选可注册项").isChecked());
  assert.equal(await check("Cursor").count(),0);
  assert.equal(await check("VS Code").count(),0);
  await page.getByText("已有不同的同名配置，已保留").waitFor();
  if(process.env.ZT_SCREEN_DIR){
    await page.setViewportSize({width:1100,height:800});
    await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/mcp.png"});
  }
  await check("全选可注册项").uncheck();
  assert.equal(await button("一键注册").isDisabled(),true);
  await check("Codex").check();
  await check("TRAE").check();
  await page.evaluate(()=>window.blocked=true);
  await button("一键注册（2）").click();
  await page.getByText("已取消，未修改配置。").waitFor();
  assert.ok(await check("Codex").isChecked());
  await page.evaluate(()=>window.blocked=false);
  await button("一键注册（2）").click();
  await page.getByText(/已注册 1 个客户端，跳过 1 项/).waitFor();
  assert.deepEqual(await latest(),{action:"install",clients:["codex","trae"],code:"",files:"none"});
  await page.getByText(/配置正在使用或已变化/).waitFor();
  await button("移除 Codex").click();
  await page.getByText("已移除",{exact:true}).waitFor();
  assert.deepEqual(await latest(),{action:"remove",clients:["codex"],code:"",files:"none"});
  assert.equal(await check("Codex").isChecked(),false);
  await page.setViewportSize({width:540,height:570});
  assert.ok(await page.locator(".preferences").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.getByText("其他客户端与手动配置").click();
  await button("复制MCP 配置").click();
  assert.ok(JSON.parse(await page.evaluate(()=>window.copied.at(-1))).mcpServers.zterminal);
  await button("VS Code").click();
  await button("复制MCP 配置").click();
  assert.ok(JSON.parse(await page.evaluate(()=>window.copied.at(-1))).servers.zterminal);
  await page.evaluate(()=>window.noHelper=true);
  await button("重新检测").click();
  await page.getByText(/未找到可信的 zterminal-mcp/).waitFor();
  assert.equal(await page.getByRole("button",{name:/一键注册/}).count(),0);
});

test("MCP paired mode requires a matching assistant and never falls back after a failed probe",async t=>{
  const page=await pairingPage(t,"Linux");
  const button=name=>page.getByRole("button",{name,exact:true});
  await button("MCP 接入").click();
  await button("已配对执行机").click();
  const code=page.getByLabel("MCP 接入码");
  await code.fill("501:503:deploy");
  await page.getByText(/接入码属于其他系统账号/).waitFor();
  assert.equal(await page.getByRole("button",{name:/一键注册/}).count(),0);
  await code.fill("501:502:deploy");
  await page.getByLabel("文件工具").selectOption("both");
  await page.getByText("可注册",{exact:true}).first().waitFor();
  await page.setViewportSize({width:540,height:780});
  assert.ok(await page.locator(".preferences").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  if(process.env.ZT_SCREEN_DIR)await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/mcp-narrow.png"});
  await page.evaluate(()=>window.offline=true);
  await button("一键注册（6）").click();
  await page.getByText(/执行机验证失败，尚未写入/).waitFor();
  const last=await page.evaluate(()=>window.requests.at(-1));
  assert.deepEqual(last,{action:"install",code:"501:502:deploy",files:"both",clients:["codex","claude","qoder","trae","windsurf","antigravity"]});
  assert.ok(await page.getByLabel("Codex",{exact:true}).isChecked());
  await button("本机服务").click();
  await page.getByText("可注册",{exact:true}).first().waitFor();
  assert.deepEqual(await page.evaluate(()=>window.requests.at(-1)),{action:"scan",clients:[],code:"",files:"none"});
});

test("paired executor settings test native trust, lifecycle, scoped visibility and MCP configuration", async t=>{
  const page=await pairingPage(t,"Macintosh");
  const button=name=>page.getByRole("button",{name,exact:true});
  assert.equal(await button("主机授权").count(),0);
  await button("执行机与助手").click();
  await page.getByText("配对 Linux 执行机",{exact:true}).waitFor();
  const platform = page.getByLabel("执行机系统");
  await platform.selectOption("windows");
  await page.getByText("配对 Windows 执行机",{exact:true}).waitFor();
  await page.getByLabel(/认证服务 SID/).fill("S-1-5-18");
  assert.ok(await page.getByRole("button",{name:"连接并核对身份"}).isDisabled());
  await page.getByLabel(/认证服务 SID/).fill("S-1-5-21-1-2-3-1040");
  assert.ok(await page.getByRole("button",{name:"连接并核对身份"}).isEnabled());
  await platform.selectOption("linux");

  const field=label=>page.getByLabel(label);
  await field("配对名").fill("deploy");
  await field("本机助手账号").fill("desktop");
  await field("执行机地址").fill("ops.invalid");
  await field("执行机登录账号").fill("ztdeploy");
  await button("连接并核对身份").click();
  await page.getByText(/助手与当前桌面使用了同一账号/).waitFor();
  await field("本机助手账号").fill("assistant");
  assert.equal(await page.getByText(/助手与当前桌面使用了同一账号/).count(),0);
  if(process.env.ZT_SCREEN_DIR) {
    await page.locator(".preferences").evaluate(el=>el.scrollTop=0);
    await page.setViewportSize({width:1100,height:840});
    await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/form.png"});
  }
  await button("连接并核对身份").click();
  assert.equal(await page.getByRole("textbox",{name:"MCP 接入码",exact:true}).inputValue(),"501:502:deploy");
  await button("复制受限公钥").click();
  assert.match(await page.evaluate(()=>window.copied[0]),/^restrict,command=/);
  const submitted=await page.evaluate(()=>window.requests.filter(r=>r.op==="enroll").at(-1));
  assert.deepEqual(submitted.draft,{name:"deploy",address:"ops.invalid",port:22,service_uid:12001,login:"ztdeploy",account:"assistant"});
  await button("测试连接").click();
  await page.getByText(/上传 · config-v1/).waitFor();
  await button("验证并启动代理").click();
  await page.getByText("本机代理运行中").waitFor();
  await field("文件工具").selectOption("both");
  await page.getByText("核对跨机上传文件",{exact:true}).click();
  await button("选择文件并计算摘要").click();
  await button("复制123 字节 · SHA-256").click();
  assert.equal(await page.evaluate(()=>window.copied.at(-1)),"a".repeat(64));
  await page.getByText("核对跨机上传文件",{exact:true}).click();
  await button("复制Codex 配置").click();
  const codex=await page.evaluate(()=>window.copied.at(-1));
  assert.match(codex,/ZTERMINAL_MCP_FILES = "both"/);
  assert.doesNotMatch(codex,/ops.invalid|ztdeploy|runner|ssh-ed25519|SHA256|12001|a{64}/);
  await button("Claude Code").click();
  await button("复制Claude Code 配置").click();
  const cfg=JSON.parse(await page.evaluate(()=>window.copied.at(-1)));
  assert.equal(cfg.mcpServers.zterminal.env.ZTERMINAL_BRIDGE_UID,"501");
  assert.equal(cfg.mcpServers.zterminal.env.ZTERMINAL_EXECUTOR,"deploy");
  if(process.env.ZT_SCREEN_DIR){
    await page.locator(".preferences").evaluate(el=>el.scrollTop=0);
    await page.setViewportSize({width:1100,height:920});
    await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/pair.png"});
  }
  await page.setViewportSize({width:540,height:560});
  const fits=()=>page.locator(".preferences").evaluate(el=>el.scrollWidth<=el.clientWidth+1);
  assert.ok(await fits());
  await page.evaluate(()=>window.blocked=true);
  await button("测试连接").click();
  await page.getByText(/指纹已变化/).waitFor();
  assert.equal(await page.getByText(/上传 · config-v1/).count(),0);
  await button("暂停代理").click();
  await page.getByText("本机代理未启动").waitFor();
  const pause=await page.evaluate(()=>window.requests.at(-1));
  assert.deepEqual(pause,{op:"pause",target:{name:"deploy",revision:"v1"}});
  await button("刷新配对列表").click();
  await field("当前配对").selectOption("logs");
  await page.getByText(/本机助手 UID 503/).waitFor();
  const logs=await field("Codex 配置").last().inputValue();
  assert.match(logs,/logs.sock/);
  assert.doesNotMatch(logs,/deploy|ZTERMINAL_MCP_FILES/);
  await button("停用并归档本机配对").click();
  await page.getByText("配对 Linux 执行机",{exact:true}).waitFor();
  assert.ok(await fits());
});

test("paired executor Linux settings open the existing native authorization flow",async t=>{
  const page=await pairingPage(t,"Linux");
  const button=name=>page.getByRole("button",{name,exact:true});
  await button("主机授权").click();
  await page.getByRole("button",{name:/订单测试机.*管理授权/}).click();
  await button("新建授权").click();
  await page.getByLabel("助手账号").selectOption("12003");
  await button("上传文件").click();
  assert.ok(await button("核对并授权").isDisabled());
  await button("核对异机文件摘要").click();
  await page.getByText("a".repeat(64),{exact:true}).waitFor();
  assert.ok(await button("核对并授权").isEnabled());
  await button("返回").click();
  await button("返回").click();
  await page.getByRole("button",{name:/订单测试机.*管理授权/}).waitFor();
  await button("模型与终端").click();
  await button("助手可访问的主机").waitFor();
});

test("real manuals collect opt-in AI and manual successes, review versions, stage without Enter and stop on failure", async t=>{
  const page=await macShell(t);
  await page.setViewportSize({width:1080,height:940});
  await page.evaluate(()=>{
    const prev=window.__TAURI_INTERNALS__.invoke;
    window.bookCalls=[];
    const catalog=[];
    let rows=[];
    window.__TAURI_INTERNALS__.invoke=async(command,args)=>{
      if(command==="mac_hosts")return {kind:"hosts",hosts:[]};
      if(command!=="manuals")return prev(command,args);
      const r=args.request;
      window.bookCalls.push(r);
      switch(r.op) {
        case "list":return catalog.slice();
        case "sources":
          rows=[...window.histories].reverse().map((e,i)=>({key:"source"+i,session:e.session,time:e.time,
            kind:e.source??"manual",command:e.command,cwd:null,bytes:null,sha256:null}));
          return {rows,session:r.session};
        case "save": {
          const record={...r.draft,id:"e".repeat(32),version:catalog.length+1,host:null,time:Date.now(),
            steps:r.draft.steps.map(edit=>({edit,source:rows.find(x=>x.key===edit.key)}))};
          catalog.push(record);
          return record;
        }
        case "plan":return {changed:false,commands:catalog.at(-1).steps.map(({edit,source},i)=>{
          const words=source.command.split(" ");
          if(edit.parameter!=null)words[edit.parameter]=r.values[i];
          return words.join(" ");
        })};
        case "delete":catalog.length=0;return null;
        default:throw Error(r.op);
      }
    };
  });
  const pane=page.locator(".pane.current");
  const field=pane.locator(".xterm-helper-textarea");
  const ask=pane.getByLabel("向 AI 提问",{exact:true});
  const question=async text=>{
    await field.focus();
    await page.keyboard.insertText(text);
    await ask.press("Enter");
  };
  const screenshot=async name=>{
    if(process.env.ZT_SCREEN_DIR)await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/"+name+".png"});
  };
  await pane.locator(".xterm-rows").getByText(/dev@private/).first().waitFor();
  await pane.getByTitle("命令历史",{exact:true}).click();
  await pane.getByText("启用本次历史").click();
  await pane.getByText(/zsh · 历史/).waitFor();
  await page.keyboard.press("Escape");
  await question("根目录");
  await pane.getByText("执行并解读").waitFor();
  await page.keyboard.press("Enter");
  await ask.waitFor({state:"detached"});
  await page.evaluate(()=>window.finishStep(0,"root-volume 67Gi unused"));
  await pane.getByRole("note").getByText(/根分区还剩/).waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(()=>window.histories.length===1);
  assert.equal(await page.evaluate(()=>window.histories[0].source),"assistant");
  await field.focus();
  await page.keyboard.insertText("uptime");
  await page.waitForFunction(()=>document.querySelector(".xterm-rows").innerText.trim().endsWith("uptime"));
  await page.keyboard.press("Enter");
  await page.evaluate(()=>window.finishStep(0,"10 days"));
  await page.waitForFunction(()=>window.histories.length===2);
  await question("保存为手册");
  const library=page.getByRole("region",{name:"本机操作手册"});
  await library.locator('.mb-rows button[aria-pressed="true"]').waitFor();
  const steps=library.locator(".mb-steps article");
  assert.equal(await steps.count(),1);
  await library.locator(".mb-rows button").filter({hasText:"uptime"}).click();
  assert.equal(await steps.count(),2);
  await library.getByLabel("手册名称").fill("检查磁盘和负载");
  await library.getByLabel("用途说明").fill("部署前查看根分区剩余空间和系统负载");
  await library.getByLabel("前置条件与权限").fill("确认需要检查的挂载点");
  await steps.first().getByLabel("目的").fill("检查可用空间");
  await steps.first().getByLabel("核验方法").fill("可用空间大于 20 GiB");
  await steps.first().getByLabel("失败处理").fill("确认目标目录是否存在");
  await library.getByLabel("每次运行时填写").selectOption("2");
  await screenshot("manual-draft");
  await library.getByRole("button",{name:"保存手册",exact:true}).click();
  await library.getByLabel("第 1 步 · 绝对路径").fill("/var");
  const payload=await page.evaluate(()=>window.bookCalls.find(c=>c.op==="save"));
  assert.doesNotMatch(JSON.stringify(payload),/root-volume|df -h|uptime|67Gi|10 days|根目录/);
  const before=await page.evaluate(()=>window.keys.length);
  await library.getByRole("button",{name:"核对目标与参数"}).click();
  await library.getByText("开始逐步指引").waitFor();
  await page.setViewportSize({width:1080,height:1120});
  await screenshot("manual-review");
  await page.setViewportSize({width:540,height:800});
  assert.ok(await library.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await page.setViewportSize({width:1080,height:940});
  await library.getByText("开始逐步指引").click();
  const guide=pane.getByLabel("逐步执行手册");
  await guide.waitFor();
  assert.equal(await page.evaluate(()=>window.keys.length),before);
  await guide.getByText("填入终端").click();
  await guide.getByText("已填入，请核对后按回车").waitFor();
  await page.waitForFunction(()=>document.querySelector(".xterm-rows").innerText.trim().endsWith("df -h /var"));
  assert.deepEqual(await page.evaluate(n=>window.keys.slice(n),before),["\x1b[200~df -h /var\x1b[201~"]);
  assert.equal(await page.evaluate(()=>window.bookCalls.filter(c=>c.op==="plan"&&c.terminal===1).length),2);
  await screenshot("manual-guide");
  await page.keyboard.press("Enter");
  await page.evaluate(()=>window.finishStep(7,"failed"));
  await guide.getByText(/退出码 7/).waitFor();
  await guide.getByText(/确认目标目录是否存在/).waitFor();
  await page.waitForFunction(()=>window.histories.length===3);
  assert.equal(await page.evaluate(()=>window.histories[0].source),"book");
  assert.deepEqual(await page.evaluate(n=>window.keys.slice(n+1),before),["\r"]);
  await guide.getByLabel("结束指引").click();
  await question("按上次的方法检查磁盘");
  await library.getByTitle("编辑手册").click();
  assert.equal(await page.evaluate(()=>window.asks.length),1);
  await library.getByLabel("手册名称").fill("检查磁盘与负载");
  await library.getByText("保存为 v2").click();
  await library.getByText(/标题已修改/).waitFor();
  await library.getByLabel("手册版本").selectOption("1");
  await library.getByText(/历史版本仅供阅读/).waitFor();
  assert.equal(await library.getByText("核对目标与参数").count(),0);
  await library.getByLabel("手册版本").selectOption("2");
  await library.getByTitle("删除手册").click();
  await library.getByRole("button",{name:"确认删除"}).click();
  await library.getByText("从一次成功的操作开始").waitFor();
  assert.equal(await page.evaluate(()=>window.histories.length),3);
});

test("manual transfer receipts remain metadata and switching SSH machines requires fresh review", async t=>{
  const page=await createPage(t);
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,"userAgent",{value:"Macintosh"});
    window.isTauri=true;
    const host=(id,alias)=>({id,revision:"v1",fingerprint:"pin",profile:{
      alias,environment:"test",login:"ops",address:id+".invalid",port:22,method:"password",
    }});
    const targets=[host("new","备用机"),host("old","原主机")];
    const ready=new Set();
    let next=0;
    window.invocations=[];
    const receipt={key:"task_fixture",kind:"upload",session:"",time:12340,bytes:24,
      sha256:"c".repeat(64),command:null,cwd:null};
    window.__TAURI_INTERNALS__={invoke:async(cmd,args)=>{
      if(cmd==="mac_hosts")return {kind:"hosts",hosts:targets};
      if(cmd==="open_terminal")return {id:++next,tag:"b1".repeat(16)};
      if(cmd==="terminal_read"){
        if(ready.has(args.id))return new Promise(()=>{});
        ready.add(args.id);return {kind:"ready"};
      }
      if(cmd==="mac_file_tasks")return [{host_id:"old",id:"fixture",name:"fixture.bin",remote:"/srv/fixture.bin",
        host:"原主机\nops@old.invalid",status:"completed",upload:true,phase:"complete",bytes:24,total:24,created:12}];
      if(cmd==="manuals"){
        const r=args.request;
        window.invocations.push(r);
        if(r.op==="list")return [];
        if(r.op==="sources")return {rows:[receipt],session:null};
        if(r.op==="save")return {...r.draft,host:"old",time:12345,id:"a".repeat(32),version:1,
          steps:r.draft.steps.map(edit=>({edit,source:receipt}))};
        if(r.op==="plan")return {changed:true,commands:[null]};
      }
      if(cmd==="mac_transfer"||cmd==="mac_model"&&args.request.op!=="read"||cmd==="terminal_input"&&args.frame.op==="data")
        window.invocations.push({op:"unexpected_side_effect"});
    }};
  });
  await visit(page,"http://zt.invalid",true);
  await page.locator(".live-footer").getByText("已连接").waitFor();
  await page.getByTitle("新建标签",{exact:true}).click();
  await page.getByRole("button",{name:"连接",exact:true}).first().click();
  await page.locator(".pane.current .live-footer").getByText("已连接").waitFor();
  await menu(page,"任务记录");
  await page.getByRole("button",{name:"整理为手册",exact:true}).click();
  const library=page.getByRole("region",{name:"本机操作手册"});
  await library.locator(".mb-editor").getByText(/SHA-256/).waitFor();
  assert.doesNotMatch(await library.innerText(),/fixture\.bin/);
  await library.getByLabel("手册名称").fill("核对制品");
  await library.getByText("保存手册",{exact:true}).click();
  const target=library.locator(".mb-run select");
  await target.waitFor();
  assert.equal(await target.inputValue(),"");
  assert.match(await target.innerText(),/备用机/);
  assert.doesNotMatch(await target.innerText(),/本地/);
  await target.selectOption({index:1});
  await library.getByText("核对目标与参数").click();
  const start=library.getByText("开始逐步指引");
  await start.waitFor();
  assert.ok(await start.isDisabled());
  await library.getByRole("checkbox",{name:/已换主机/}).check();
  await start.click();
  const guide=page.getByLabel("逐步执行手册");
  await guide.getByText("已人工核对").click();
  await guide.getByText(/指引结束/).waitFor();
  const calls=await page.evaluate(()=>window.invocations);
  assert.deepEqual(calls.find(r=>r.op==="sources").target,{host_id:"old",revision:"v1"});
  const plans=calls.filter(r=>r.op==="plan");
  assert.equal(plans.length,2);
  assert.ok(plans.every(r=>r.target.host_id==="new"&&r.terminal===2));
  assert.doesNotMatch(JSON.stringify(calls),/unexpected_side_effect|fixture\.bin|ops@|\.invalid/);
});

async function editorPage(t, platform = "Macintosh") {
  const page = await createPage(t);
  await page.setViewportSize({ width: 1200, height: 720 });
  const network = [];
  page.on("request", (r) => {
    if (r.url().includes("blocked.invalid")) network.push(r.url());
  });
  await page.addInitScript((platform) => {
    Object.defineProperty(navigator, "userAgent", { value: platform });
    window.isTauri = true;
    window.docs = [];
    window.typed = [];
    const frames = new Map();
    const host = {
      id: "saved",
      revision: "v1",
      fingerprint: "",
      profile: { alias: "演练主机", login: "tester", address: "test.invalid", port: 22, method: "password" },
    };
    const files = {
      "check.sh": '#!/usr/bin/env bash\nset -eu\nif [ -d "$HOME" ]; then\n  echo "ready"\nfi\n',
      "nginx.conf":
        "# 上传服务\nserver {\n    listen 8080;\n    server_name example.test;\n\n    client_max_body_size 10m;\n    location /api/ {\n        proxy_pass http://upstream;\n        proxy_read_timeout 60s;\n    }\n}\n",
      "php.ini": "[PHP]\nmemory_limit = 128M\nupload_max_filesize = 8M\npost_max_size = 12M\n",
      "README.md":
        "# 站点发布\n\n## 检查清单\n\n- 确认目标主机\n- 检查上传大小限制\n\n> 修改前先核对环境。\n\n![示例](https://blocked.invalid/img)\n\n<a href='javascript:alert(1)'>外部地址</a>",
      "index.html":
        "<h1>欢迎</h1><p>Hello world</p><script>window.bad=true</script><img src='https://blocked.invalid/evil'><svg onload='window.bad=true'></svg><link rel=stylesheet href='https://blocked.invalid/style'><iframe src='https://blocked.invalid/embed'></iframe><form><input autofocus></form>",
    };
    const rows = (names) =>
      names.map((name, i) => ({
        name,
        kind: "file",
        token: "local-" + i,
        modified: 1797305040,
        bytes: files[name].length,
      }));
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 3,
      invoke: async (cmd, args) => {
        if (cmd === "open_terminal") {
          const id = frames.size + 1;
          const output = args.target
            ? "nginx: configuration file /etc/nginx/nginx.conf:6\r\n"
              + "PHP · /etc/php.ini:2\r\n" + "部署文档 · release notes · /srv/web/releases/production /srv/示例/README.md:3\r\n"
              + "user@web:/etc/nginx$ ls -l\r\nnginx.conf    php.ini\r\nuser@web:/etc/nginx$ cd /other\r\n"
              + "user@web:/other$ ls\r\nnginx.conf\r\nuser@web:/other$ ls /etc\r\nphp.ini\r\n"
              + "user@web:~/docs$ ls\r\nREADME.md\r\n$ ls\r\nunknown.ini\r\n$ "
            : platform === "Linux"
            ? "\x1b]633;" + "ab".repeat(16) + ";D;0;2f737276\x07$ ls\r\nREADME.md\r\n"
              + "\x1b]633;" + "ab".repeat(16) + ";D;0;2f\x07$ "
            : "local /tmp/README.md:3\r\n\x1b]634;"+"ab".repeat(16)+";9\x07$ ls\r\nREADME.md\r\n"
              + "\x1b]634;"+"ab".repeat(16)+";10\x07$ ";
          frames.set(id,[{kind:"ready"},{kind:"data",bytes:Array.from(new TextEncoder().encode(output))}]);
          return {id,tag:args.target ? null : "ab".repeat(16)};
        }
        if (cmd === "terminal_read") return frames.get(args.id).shift() ?? new Promise(()=>{});
        if (cmd === "terminal_input" && args.frame.op==="data") window.typed.push(args.frame.bytes);
        if (cmd === "mac_hosts") return { kind: "hosts", hosts: [host], legacy: false };
        if (cmd === "mac_open_files") return "session";
        if (cmd === "mac_local_files")
          return { path: "~/", folder: "home", entries: rows(["README.md", "index.html"]) };
        if (cmd === "mac_list_files") return { path: "/etc/nginx", entries: rows(["nginx.conf", "check.sh"]) };
        if (cmd === "document") {
          const r = args.request;
          window.docs.push(r);
          if (r.op === "close") return;
          if (r.op === "ask")
            return {
              answer: "将请求体上限从 10m 提高到 50m。后端服务也需允许这个大小。",
              before: "10m;",
              after: "50m;",
            };
          if (r.op === "save") {
            if (window.conflict) throw "editor_conflict";
            window.previous = files[r.id];
            files[r.id] = r.text;
            return;
          }
          if (r.op === "discover") {
            const name=r.service==="nginx"?"nginx.conf":"php.ini";
            return {running:true,files:[{ticket:name,name,location:name}]};
          }
          if (r.op === "found") return {id:r.ticket,name:r.ticket,text:files[r.ticket],crlf:false};
          if (r.path === "/etc/missing.ini") throw "editor_io";
          if (r.op === "linked") return {
            answer:"请求体和 PHP 上传限制都需调整。表单总大小要留出余量。",
            edits:r.parts.map(({id}) => id==="nginx.conf" ?
              {before:"10m;",after:"50m;"} :
              {before:"8M\npost_max_size = 12M",after:"50M\npost_max_size = 55M"}),
          };
          if (r.op === "check") {
            if (window.invalid) throw "service_invalid";
            return {ticket:"once",ready:true,count:2};
          }
          if (r.op === "reload_service") return {verified:r.ticket==="once"};
          if (r.op === "versions") return [{id:"recent",at:1750000000000,bytes:160},{id:"older",at:1700000000000,bytes:160}];
          if (r.op === "previous") return { text: r.version==="older"?window.previous.replace("10m;","2m;"):window.previous };
          const name =
            r.op === "pick"
              ? (platform.startsWith("Windows") ? "check.sh" : "php.ini")
              : r.op === "local"
                ? r.token === "local-0"
                  ? "README.md"
                  : "index.html"
                : r.op === "reload"
                  ? r.id
                  : r.path.split("/").at(-1);
          return { id: name, name, text: files[name], crlf: false };
        }
        if (!["mac_close_files", "terminal_input", "close_terminal", "watch_drops"].includes(cmd))
          throw new Error(cmd);
      },
    };
  }, platform);
  if (platform.startsWith("Windows")) await visit(page, "http://tauri.localhost");
  else await visit(page, "http://zt.invalid", true);
  return {page,network};
}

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

test("database tree targets the clicked object for structure, DDL, table backup and database commands", async (t) => {
  const page = await databasePage(t);
  const images = process.env.ZT_DB_SCREENSHOTS;
  await openTestDatabase(page, "订单服务", "app", "operator");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const item = (name) => page.getByRole("menuitem", { name, exact: true });
  const right = async (name) => {
    await button(name).click({ button: "right" });
    await page.getByRole("menu").waitFor();
  };
  const calls = () => page.evaluate(() => window.calls);
  const dialog = page.getByRole("dialog");
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value) => {
          window.copied = value;
        },
      },
    }),
  );
  await right("products");
  if (images) await page.screenshot({ path: images + "/tree.png", animations: "disabled" });
  await item("备份表 · 结构和数据").click();
  await page.getByText("完成 backup_table", { exact: true }).waitFor();
  assert.deepEqual((await calls()).at(-1).job, {
    kind: "backup_table",
    table: { schema: "public", name: "products" },
  });
  await right("accounts");
  await item("导出整表 CSV").click();
  await page.getByText("完成 export", { exact: true }).waitFor();
  assert.equal((await calls()).at(-1).job.table.name, "accounts");
  await right("products");
  await item("复制表结构 · SQL").click();
  await page.getByText(/已复制 public.products/).waitFor();
  assert.match(await page.evaluate(() => window.copied), /CREATE TABLE "products"/);
  await right("recent_orders");
  assert.equal(await item("修改表结构").count(), 0);
  assert.equal(await item("备份表 · 结构和数据").count(), 0);
  await item("查看视图数据").click();
  await page.getByText("public.recent_orders", { exact: true }).waitFor();
  assert.ok(await button("新增行").isDisabled());
  await button("products").focus();
  await page.keyboard.press("Shift+F10");
  await item("修改表结构").click();
  const schema = page.getByRole("table", { name: "表结构" });
  await schema.waitFor();
  assert.deepEqual((await calls()).at(-1).job, {
    kind: "structure",
    table: { schema: "public", name: "products" },
  });
  assert.equal(
    (await calls()).some((r) => r.op === "write"),
    false,
  );
  assert.ok(await button("删除字段 id").isDisabled());
  if (images) await page.screenshot({ path: images + "/structure.png", animations: "disabled" });
  await button("新增字段").click();
  await dialog.getByLabel("字段名称").fill("notes");
  await dialog.getByLabel("长度").fill("120");
  if (images) await page.screenshot({ path: images + "/field.png", animations: "disabled" });
  await page.evaluate(() => (window.alterFailure = true));
  await button("核对 SQL").click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.getByLabel("字段名称").inputValue(), "notes");
  await page.evaluate(() => (window.alterFailure = false));
  await button("核对 SQL").click();
  await schema.getByText("notes", { exact: true }).waitFor();
  const alter = (await calls()).filter((r) => r.job?.kind === "alter").at(-1);
  assert.deepEqual(alter.job.change, { op: "add", name: "notes", datatype: "VARCHAR(120)", nullable: true });
  assert.equal(alter.job.table.name, "products");
  assert.equal(alter.job.fields.length, 5);
  assert.equal((await calls()).filter((r) => r.op === "write").length, 1);
  await button("修改字段 total").click();
  assert.equal(await dialog.getByLabel("字段类型").inputValue(), "unchanged");
  await dialog.getByLabel("允许 NULL").uncheck();
  await button("核对 SQL").click();
  await dialog.waitFor({ state: "hidden" });
  const nullableChange = (await calls()).filter((r) => r.job?.kind === "alter").at(-1);
  assert.deepEqual(nullableChange.job.change, { op: "modify", column: "total", datatype: null, nullable: false });
  await button("复制为新表").click();
  await dialog.getByLabel("新表名称").fill("product_catalog");
  await button("核对 SQL").click();
  await page.getByText("public.product_catalog", { exact: true }).waitFor();
  await page.getByLabel("切换数据库").click({ button: "right" });
  await item("备份数据库").click();
  await page.getByText("完成 backup", { exact: true }).waitFor();
  await button("数据库操作").click();
  await item("新建表 · SQL 模板").click();
  assert.match(await page.getByLabel("SQL 编辑器").inputValue(), /CREATE TABLE "public"."new_table"/);
  assert.equal(
    (await calls()).some((r) => r.job?.kind === "sql"),
    false,
  );
  await page.setViewportSize({ width: 490, height: 400 });
  await page.locator(".db-live.compact").waitFor();
  await page.getByTitle("切换对象树").click();
  await button("accounts 操作").click();
  const rect = await page.getByRole("menu").boundingBox();
  assert.ok(rect.x >= 0 && rect.x + rect.width <= 490 && rect.y + rect.height <= 400);
  await item("查看表数据").click();
  await page.getByText("public.accounts", { exact: true }).waitFor();
});

test("MySQL unkeyed grids allow new records, protect stored rows and only prepare the quoted create template", async (t) => {
  const page = await databasePage(t);
  await openTestDatabase(page, "发货服务", "store`log", "operator", "MySQL");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const calls = () => page.evaluate(() => window.calls);
  await button("shipments").click();
  await page.getByText("无主键 · 只可新增").waitFor();
  await page.getByRole("checkbox", { name: "选择第 1 行", exact: true }).click();
  assert.ok(await button("编辑行").isDisabled());
  assert.ok(await button("删除行").isDisabled());
  await button("新增行").click();
  await dialog.getByLabel("customer", { exact: true }).fill("新增客户");
  await button("加入待提交").click();
  await page.getByRole("table", { name: "表数据" }).getByText("新增客户").click();
  await button("删除行").click();
  await button("预览变更").waitFor({ state: "hidden" });
  assert.equal((await calls()).some((r) => r.job?.kind === "apply"), false);
  await button("新增行").click();
  await dialog.getByLabel("customer", { exact: true }).fill("第二次新增");
  await button("加入待提交").click();
  await button("预览变更").click();
  await button("确认提交").click();
  await page.getByText("已提交 1 行。").waitFor();
  const applied = (await calls()).filter((r) => r.job?.kind === "apply");
  assert.equal(applied.length, 1);
  assert.deepEqual(applied[0].job.edits, [{ before: null, values: [{ index: 1, value: "第二次新增" }] }]);
  await button("数据库操作").click();
  await page.getByRole("menuitem", { name: "新建表 · SQL 模板" }).click();
  const sql = await page.getByLabel("SQL 编辑器").inputValue();
  assert.ok(sql.includes("CREATE TABLE `store``log`.`new_table`"));
  assert.ok(sql.includes("AUTO_INCREMENT"));
  assert.equal((await calls()).some((r) => r.job?.kind === "sql"), false);
});

test("grid batches merge staged edits, remove only checked records, and keep conflicts for review", async (t) => {
  const page = await databasePage(t);
  const images = process.env.ZT_DB_SCREENSHOTS;
  await openTestDatabase(page, "订单服务", "app", "operator");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const row = (n) => page.getByRole("checkbox", { name: "选择第 " + n + " 行", exact: true });
  const dialog = page.getByRole("dialog");
  const table = page.getByRole("table", { name: "表数据" });
  const calls = () => page.evaluate(() => window.calls);
  await row(2).click();
  await table.getByText("23001").click({ button: "right", modifiers: ["Control"] });
  await page.getByRole("menu").waitFor();
  assert.equal(await row(1).isChecked(), true);
  assert.equal(await row(2).isChecked(), false);
  await page.keyboard.press("Escape");
  await row(3).click({ modifiers: ["Shift"] });
  await page.getByText("已选 3 行").waitFor();
  await button("批量修改").click();
  await dialog.getByLabel("要更新的字段").selectOption("2");
  await dialog.getByLabel("批量新值").fill("已退款");
  if (images) await page.screenshot({ path: images + "/batch.png", animations: "disabled" });
  await button("加入待提交").click();
  assert.equal((await calls()).filter((r) => r.op === "write").length, 1);
  assert.equal(await table.getByText("已退款").count(), 3);
  await table.getByText("云杉书店").first().dblclick();
  const input = table.getByLabel("customer", { exact: true });
  await input.fill("临时编辑");
  await input.press("Escape");
  assert.equal(await table.getByText("临时编辑").count(), 0);
  await table.getByText("云杉书店").first().dblclick();
  await input.fill("新客户");
  await input.press("Enter");
  await row(5).click();
  await row(7).click();
  if (images) await page.screenshot({ path: images + "/selection.png", animations: "disabled" });
  await table.getByText("23005").click({ button: "right" });
  await page.getByRole("menuitem", { name: "批量删除" }).click();
  assert.equal(await table.locator("tr.removed").count(), 2);
  await row(5).click();
  await button("撤销所选").click();
  assert.equal(await table.locator("tr.removed").count(), 1);
  await button("新增行").click();
  await dialog.getByLabel("id", { exact: true }).fill("30001");
  await button("加入待提交").click();
  await page.getByText("5 行待提交").waitFor();
  assert.equal(
    (await calls()).some((r) => r.job?.kind === "apply"),
    false,
  );
  assert.ok(await button("products").isDisabled());
  await button("预览变更").click();
  await dialog.getByText("新增 1 · 修改 3 · 删除 1").waitFor();
  if (images) await page.screenshot({ path: images + "/review.png", animations: "disabled" });
  await page.evaluate(() => (window.conflict = true));
  await button("确认提交").click();
  await page.getByText(/行已被修改/).waitFor();
  await page.getByText("5 行待提交").waitFor();
  await page.evaluate(() => (window.conflict = false));
  await button("预览变更").click();
  await dialog.getByText("新增 1 · 修改 3 · 删除 1").waitFor();
  await button("确认提交").click();
  await page.getByText("已提交 5 行。").waitFor();
  const batches = (await calls()).filter((r) => r.job?.kind === "apply");
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0].job, batches[1].job);
  const changes = batches[1].job.edits;
  assert.deepEqual(
    changes.map((e) => e.before?.[0]),
    ["23001", "23002", "23003", "23007", undefined],
  );
  assert.deepEqual(changes[0].values, [
    { index: 2, value: "已退款" },
    { index: 1, value: "新客户" },
  ]);
  assert.equal(changes[3].values, null);
  await page.setViewportSize({ width: 505, height: 525 });
  await page.getByLabel("全选当前页").click();
  await page.getByText("已选 18 行").waitFor();
  if (images) await page.screenshot({ path: images + "/compact.png", animations: "disabled" });
  await button("批量删除").click();
  await page.getByText("18 行待提交").waitFor();
  await button("撤销全部").click();
  assert.equal((await calls()).filter((r) => r.job?.kind === "apply").length, 2);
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

test("Linux and Windows local and paired MCP inspection builds only scoped CLI and MCP manual previews",async t=>{
  for (const [platform,paired] of [["Linux",false],["Windows NT 10.0",true],["Windows NT 10.0",false]]) {
    const page=await pairingPage(t,platform);
    const linux=platform==="Linux";
    const button=name=>page.getByRole("button",{name,exact:true});
    await button("MCP 接入").click();
    const code=linux?"linux:12001":paired?"S-1-5-21-1-2-3-501:S-1-5-21-1-2-3-502:deploy":"windows:S-1-5-21-1-2-3-12003";
    await button(paired?"已配对执行机":"本机受管").click();
    await page.getByLabel(linux?"服务 UID":paired?"MCP 接入码":"服务 SID",{exact:true}).fill(paired?code:code.split(":")[1]);
    await page.getByLabel("文件工具").selectOption("both");
    await button("检查可用权限").click();
    await button("添加步骤 verify").click();
    await button("添加步骤 artifact").click();
    const guard = page.getByLabel("将首步用作前置检查");
    await guard.check();
    await page.getByPlaceholder("只填写文件名").fill("verified.conf");
    await button("复制zterminal_runbook 预览参数").click();
    assert.equal(JSON.parse(await page.evaluate(()=>window.copied.at(-1))).manual.preflight,true);
    await button("上移第 2 步").click();
    assert.equal(await guard.count(),0);
    const source=page.getByPlaceholder("只填写文件名");
    await source.fill("../unsafe");
    assert.equal(await button("复制zterminal_runbook 预览参数").count(),0);
    await source.fill("配置 样例.conf");
    await button("复制zterminal_runbook 预览参数").click();
    const preview=JSON.parse(await page.evaluate(()=>window.copied.at(-1)));
    assert.equal(preview.mode,"preview");
    assert.equal(preview.manual.host_id,"server-ab");
    assert.equal(preview.manual.preflight,undefined);
    assert.deepEqual(preview.manual.steps,[{action:"upload",scope:"artifact",file:"配置 样例.conf"},{action:"run_check",scope:"verify"}]);
    await button("CLI").click();
    await button("复制手册 JSON").click();
    assert.deepEqual(JSON.parse(await page.evaluate(()=>window.copied.at(-1))),preview.manual);
    assert.deepEqual(await page.evaluate(()=>window.checkedRoute),{code});
    assert.ok((await page.evaluate(()=>window.requests)).every(x=>x.action==="scan"));
    await button("本机服务").click();
    assert.equal(await button("复制手册 JSON").count(),0);
  }
});

test("database drafts survive a switch, a disconnect and reconnect without retaining results, write access or another identity's SQL",async t=>{
  const page=await databasePage(t);
  const button=name=>page.getByRole("button",{name,exact:true});
  const switchDb=db=>page.getByLabel("切换数据库",{exact:true}).selectOption(db);
  const sql=page.getByLabel("SQL 编辑器");
  await openTestDatabase(page,"订单生产","app","operator");
  await button("SQL").click();
  await sql.fill("select 'private-draft';");
  await switchDb("empty");
  await button("SQL").click();
  assert.equal(await sql.inputValue(),"");
  await sql.fill("select 2;");
  await switchDb("app");
  await page.locator(".db-identity").getByText("app",{exact:true}).waitFor();
  assert.equal(await sql.inputValue(),"select 'private-draft';");
  assert.equal(await button("导出结果").isEnabled(),false);
  await page.getByTitle("断开连接").click();
  const dialog=page.getByRole("dialog",{name:"断开数据库连接？"});
  assert.match(await dialog.innerText(),/2 份 SQL 草稿/);
  assert.doesNotMatch(await dialog.innerText(),/private-draft/);
  await dialog.getByRole("button",{name:"取消"}).click();
  assert.equal(await sql.inputValue(),"select 'private-draft';");
  await page.getByTitle("断开连接").click();
  await button("保留草稿并断开").click();
  await page.getByTitle("关闭 数据库管理",{exact:true}).click();
  await page.getByRole("dialog").getByText(/2 份 SQL 草稿/).waitFor();
  await page.keyboard.press("Escape");
  async function login(user){
    await button("PostgreSQL").click();
    await page.getByLabel("连接名称").fill("订单生产");
    await page.getByLabel("数据库名").fill("app");
    await page.getByLabel("用户名").fill(user);
    await button("连接数据库").click();
    await button("只读 · 开启写入").waitFor();
  }
  await login("reader");
  await button("SQL").click();
  assert.equal(await sql.inputValue(),"");
  await page.getByTitle("断开连接").click();
  await button("保留草稿并断开").click();
  await login("operator");
  assert.equal(await sql.inputValue(),"select 'private-draft';");
  await page.getByTitle("断开连接").click();
  await button("丢弃草稿并断开").click();
  await login("operator");
  await button("SQL").click();
  assert.equal(await sql.inputValue(),"");
  assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes("private-draft")||window.calls.some(r=>r.job?.kind==="sql")),false);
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
