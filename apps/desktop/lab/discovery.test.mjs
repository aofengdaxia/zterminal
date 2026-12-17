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

async function newTab(page) {
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname === "/" ? "/index.html" : url.pathname;
    if (url.origin !== "http://zt.invalid" || !/^\/(index\.html|assets\/[a-zA-Z0-9._-]+)$/.test(name))
      return route.abort();
    return route.fulfill({ path: new URL("../dist" + name, import.meta.url).pathname });
  });
  await page.goto("http://zt.invalid/");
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
