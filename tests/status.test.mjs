// Run after "cargo build --locked". No SSH host, credentials or GUI are used.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const bin = (name) =>
  resolve(
    process.env.CARGO_TARGET_DIR || "target",
    "debug",
    process.platform === "win32" ? name + ".exe" : name,
  );

test("CLI and MCP observe the same independent service", { timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zt-"));
  const env = { ...process.env, ZTERMINAL_RUNTIME_DIR: dir };
  const children = [];
  const start = (name) => {
    const child = spawn(bin(name), [], { env, stdio: ["pipe", "pipe", "inherit"] });
    children.push(child);
    return child;
  };
  const cli = () =>
    spawnSync(bin("zterminal"), ["status", "--json"], { env, encoding: "utf8", timeout: 4000 });
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const offline = cli();
  assert.equal(offline.status, 1, String(offline.error ?? offline.stderr));
  assert.equal(offline.stdout, "");

  const server = start("zterminal-mcp");
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  const send = (message) =>
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  async function request(id, method, params) {
    send({ id, method, params });
    const { value, done } = await lines.next();
    assert.equal(done, false, "unexpected end of MCP stream");
    const reply = JSON.parse(value);
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result;
  }

  const init = await request(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke", version: "1" },
  });
  assert.ok(init.capabilities.tools);
  send({ method: "notifications/initialized" });
  const { tools } = await request(2, "tools/list", {});
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["zterminal_status"],
  );
  const call = { name: "zterminal_status", arguments: {} };
  assert.equal((await request(3, "tools/call", call)).isError, true);

  const daemon = start("zterminald");
  let online;
  for (let i = 0; i < 50; i++) {
    await delay(40);
    assert.equal(daemon.exitCode, null);
    online = cli();
    if (online.status === 0) break;
  }
  assert.equal(online.status, 0, online.stderr);
  const info = JSON.parse(online.stdout);
  assert.equal(info.protocol_version, 1);
  assert.match(info.service_version, /^\d+\.\d+\.\d+/);
  const result = await request(4, "tools/call", call);
  assert.ok(!result.isError);
  assert.deepEqual(result.structuredContent, info);

  const closed = once(server, "exit");
  server.stdin.end();
  await closed;
  assert.equal(cli().status, 0, "closing the MCP client stopped the daemon");
});

test(
  "Unix daemon rejects a runtime directory accessible to other users",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "zt-public-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    chmodSync(dir, 0o755);
    const result = spawnSync(bin("zterminald"), [], {
      env: { ...process.env, ZTERMINAL_RUNTIME_DIR: dir },
      encoding: "utf8",
      timeout: 3000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /private runtime directory/);
  },
);
