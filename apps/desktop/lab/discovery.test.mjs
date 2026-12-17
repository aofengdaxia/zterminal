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

async function visit(page) {
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname === "/" ? "/index.html" : url.pathname;
    if (url.origin !== "http://zt.invalid" || !/^\/(index\.html|assets\/[a-zA-Z0-9._-]+)$/.test(name))
      return route.abort();
    return route.fulfill({ path: new URL("../dist" + name, import.meta.url).pathname });
  });
  await page.goto("http://zt.invalid/");
}

async function newTab(page) {
  await visit(page);
  await page.getByTitle("新建标签", { exact: true }).click();
  return page.getByRole("dialog");
}

test(
  "desktop ＋ keeps demo data separate and refreshes grants, revocation and disconnect",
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
    const dialog = await newTab(page);
    const visible = (text) => dialog.getByText(text, { exact: true }).waitFor();
    const refresh = () => dialog.getByTitle("刷新授权").click();
    await visible("orders-test");
    assert.match(await dialog.innerText(), /orders-inbox/);
    assert.match(await dialog.innerText(), /config-check/);
    assert.doesNotMatch(await dialog.innerText(), /logs-test|orders\.invalid|deploy|本地环境/);
    assert.equal(await dialog.locator(".host-row").count(), 0);
    await dialog.getByRole("button", { name: "演示主机" }).click();
    await dialog.locator(".host-row").first().waitFor();
    assert.doesNotMatch(await dialog.innerText(), /orders-test/);
    await dialog.getByRole("button", { name: "授权主机" }).click();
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
  await page.getByTitle("新建标签", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.locator(".host-row").first().waitFor();
  assert.doesNotMatch(await dialog.innerText(), /授权主机|SSH 主机|orders-test/);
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
    await button("SSH 主机").click();
    await button("新建 SSH 主机").click();
    await dialog.getByLabel("主机名称").fill("orders-test");
    await dialog.getByLabel("服务器地址").fill("orders.invalid");
    await dialog.getByLabel("登录账号").fill("tester");
    await dialog.getByLabel("认证方式").selectOption("password");
    assert.equal(await dialog.locator("input[type=password],input[type=file]").count(), 0);
    for (let i = 0; i < 2; i++) {
      await button("读取主机指纹").click();
      await dialog.getByText(fake).waitFor();
      assert.ok(await button("继续验证登录").isDisabled());
      await dialog.getByRole("checkbox").check();
      await button("继续验证登录").click();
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
    await dialog.getByText(/主机指纹不匹配/).waitFor();
    await button("编辑").click();
    await dialog.getByText(/撤销这台主机的助手授权/).waitFor();
    await button("读取主机指纹").click();
    await dialog.getByText(/与上次保存的不同/).waitFor();
    await button("返回").click();
    await button("返回").click();
    await button("删除").click();
    await dialog.getByText(/同时删除凭据并撤销助手授权/).waitFor();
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
        return { host, grants, accounts: { 12003: "assistant" } };
      }
      assert.equal(cmd, "confirm_access");
      const request = args.request;
      requests.push(request);
      if (error) return { reject: error };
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
    await button("SSH 主机").click();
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
