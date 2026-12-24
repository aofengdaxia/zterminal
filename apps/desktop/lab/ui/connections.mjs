import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { check, orders, supervisor } from "../../../../scripts/discovery-lab.mjs";
import { createPage, visit, newTab, menu } from "./fixtures.mjs";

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
      if (cmd === "host_password") return args.request.op === "open" ? "win-field" : null;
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
  const saveOnly = page.getByRole("button", { name:"仅保存" });
  const saveConnect = page.getByRole("button", { name:"保存并连接" });
  assert.ok(await saveOnly.isDisabled());
  await page.getByLabel("主机名称").fill("新的测试环境");
  assert.ok(await saveConnect.isDisabled());
  await page.getByRole("button", { name:"继续使用原地址" }).click();
  assert.ok(await saveConnect.isEnabled());
  await paste("new.invalid:70000");
  await address.press("Enter");
  assert.ok(await saveOnly.isDisabled());
  assert.ok(await saveConnect.isDisabled());
  await address.fill("correct.invalid");
  assert.ok(await saveOnly.isEnabled());
  await address.fill("2001:db8::7");
  await paste("new.invalid:70000");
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
    await page.getByRole("button", { name: "受管助手可访问的主机" }).click();
    const dialog = page.locator(".access-preferences");
    const visible = (text) => dialog.getByText(text, { exact: true }).waitFor();
    const refresh = () => dialog.getByTitle("刷新授权").click();
    await visible("orders-test");
    assert.match(await dialog.innerText(), /orders-inbox/);
    assert.match(await dialog.innerText(), /config-check/);
    assert.doesNotMatch(await dialog.innerText(), /logs-test|orders\.invalid|deploy|本地环境/);
    assert.equal(await dialog.locator(".host-row").count(), 0);
    await dialog.getByRole("button", { name: "受管助手可访问的主机" }).click();
    assert.doesNotMatch(await dialog.innerText(), /orders-test/);
    await dialog.getByRole("button", { name: "受管助手可访问的主机" }).click();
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
  await page.setContent(await readFile(new URL("../../dist-offline/index.html", import.meta.url), "utf8"));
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
  "Linux owner flow uses a native inline password and requires a fresh server approval",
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
      if (cmd === "host_password") return args.request.op === "open" ? "owner-field" : null;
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
    await button("显示密码").click();
    await button("隐藏密码").click();
    for (let i = 0; i < 2; i++) {
      assert.doesNotMatch(await dialog.innerText(), /核对指纹|读取主机指纹/);
      await button("验证并保存").click();
      if (i === 0) await dialog.getByText(/已取消/).waitFor();
    }
    await dialog.getByText(/主机已保存/).waitFor();
    assert.deepEqual(
      calls.filter((c) => c.cmd === "confirm_host").map((c) => c.args),
      [{ token: "once", field: "owner-field" }, { token: "once", field: "owner-field" }],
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
    const fields = calls.filter(c => c.cmd === "host_password" && c.args.request.op === "open");
    assert.equal(fields.length, 2);
    assert.ok(fields.every(c => c.args.request.managed && c.args.request.saved === null));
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
          { ...job, id: "job-ready", action: "download", scope: "ready-file", state: "succeeded", download_available: true },
          { ...job, id: "job-claimed", action: "download", scope: "claimed-file", state: "succeeded", download_available: false },
          { ...job, id: "job-paused", action: "upload", scope: "paused-file", state: "interrupted" },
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
    await area.getByLabel("搜索后台任务").fill("ready-file");
    await area.getByText(/等待领取.*zterminal_fetch/).waitFor();
    await area.getByLabel("搜索后台任务").fill("claimed-file");
    await area.getByText(/当前没有可领取的暂存/).waitFor();
    assert.doesNotMatch(await area.innerText(), /等待领取|zterminal_fetch/);
    await area.getByLabel("搜索后台任务").fill("paused-file");
    await area.getByText(/原账号和任务 ID.*zterminal_resume/).waitFor();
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
    window.passwordCalls = [];
    window.uploads = [];
    const ready = new Set();
    let host;
    window.__TAURI_INTERNALS__ = { transformCallback: () => 7, invoke: async (cmd, args) => {
      if (cmd === "host_password") {
        const { request } = args;
        window.passwordCalls.push(request);
        return request.op === "open" ? "field-" + window.passwordCalls.length : null;
      }
      if (cmd === "mac_hosts") {
        const r = args.request;
        if (r.op === "list") return { kind: "hosts", hosts: host ? [host] : [], legacy: host === undefined };
        if (r.op === "delete") { host = null; return { kind: "deleted" }; }
        if (r.profile.address.includes("@")) throw "invalid_profile";
        if (window.rejectPassword) throw "invalid_credential";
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
  await page.waitForFunction(() => window.passwordCalls.some(r => r.op === "place" && r.frame && !r.reveal));
  await button("显示密码").click();
  await page.waitForFunction(() => window.passwordCalls.at(-1)?.reveal);
  await button("隐藏密码").click();
  await page.waitForFunction(() => !window.passwordCalls.at(-1)?.reveal);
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
  const accessibleFooter = async () => {
    const buttonBox = await connect.boundingBox();
    const dialogBox = await dialog.boundingBox();
    assert.ok(buttonBox.y >= dialogBox.y && buttonBox.y + buttonBox.height <= dialogBox.y + dialogBox.height);
    assert.ok(await connect.evaluate(b => {
      const { x, y, width, height } = b.getBoundingClientRect();
      return b.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }));
  };
  await accessibleFooter();
  await button("凭据安全").click();
  await dialog.getByText(/同一系统账号下的程序/).waitFor();
  const noteBox = await dialog.locator(".host-security").boundingBox();
  assert.ok(noteBox.y >= 0 && noteBox.y + noteBox.height <= (await connect.boundingBox()).y);
  await accessibleFooter();
  await button("收起说明").click();
  await dialog.getByLabel("登录方式").selectOption("certificate");
  await accessibleFooter();
  await dialog.getByLabel("登录方式").selectOption("password");
  await connect.click();
  await dialog.getByRole("alert").waitFor();
  await accessibleFooter();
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
  await dialog.getByText(/下次列出主机.*无需重新登记/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /重新勾选|MCP 访问权限会失效/);
  await page.waitForFunction(() => window.passwordCalls.some(c => c.saved?.revision === "v1"));
  assert.equal(await button("显示密码").count(), 1);
  await dialog.getByLabel("服务器地址").fill("192.0.2.45");
  await page.waitForFunction(() => window.passwordCalls.filter(c => c.op === "open").at(-1).saved === null);
  await dialog.getByLabel("服务器地址").fill("192.0.2.44");
  await button("仅保存").click();
  await dialog.getByText("杭州测试机", { exact: true }).waitFor();
  const saves = await page.evaluate(() => window.saves);
  assert.deepEqual(saves.map(s => s.keep_secret), [false, false]);
  assert.ok(saves.every(s => /^field-\d+$/.test(s.field)));
  assert.notEqual(saves[0].field, saves[1].field);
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
  await page.keyboard.press("Escape");
  await page.getByTitle("工作区菜单").click();
  const action = name => page.getByRole("button", { name, exact: true });
  await action("设置").click();
  await action("服务器").click();
  const settings = page.locator(".server-settings");
  await settings.getByText("192.0.2.88", { exact: true }).waitFor();
  await settings.getByTitle("编辑", { exact: true }).click();
  await settings.getByLabel("主机名称").fill("设置中改名");
  await action("显示密码").click();
  await page.waitForFunction(() => window.passwordCalls.at(-1)?.reveal);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.waitForFunction(() => !window.passwordCalls.at(-1)?.reveal);
  const field = await page.evaluate(() => {
    window.rejectPassword = true;
    return window.passwordCalls.at(-1).id;
  });
  await action("保存").click();
  await settings.getByText(/请填写有效的服务器密码/).waitFor();
  await action("显示密码").click();
  await page.waitForFunction(id => {
    const last = window.passwordCalls.at(-1);
    return last.id === id && last.frame && last.reveal;
  }, field);
  await action("隐藏密码").click();
  await page.evaluate(() => { window.rejectPassword = false; });
  await action("保存").click();
  await settings.getByText("设置中改名").waitFor();
  assert.equal(await page.evaluate(() => window.targets.length), 5);
  await plus();
  await button("远程主机").click();
  await dialog.getByText("设置中改名").waitFor();
  const calls = await page.evaluate(() => window.passwordCalls);
  assert.ok(calls.every(c => ["open", "place", "close"].includes(c.op) && !("value" in c)));
  assert.ok(calls.filter(c => c.op === "open").every((c) => !c.managed));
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
