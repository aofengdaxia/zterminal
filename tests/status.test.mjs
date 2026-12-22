// Run after "cargo build --locked". No SSH host, credentials or GUI are used.
import { supervisor, orders, readLogs, upload, check } from "../scripts/discovery-lab.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const bin = (name) =>
  resolve(
    process.env.ZTERMINAL_TEST_BIN_DIR || resolve(process.env.CARGO_TARGET_DIR || "target", "debug"),
    process.platform === "win32" ? name + ".exe" : name,
  );

const listCall = { name: "zterminal_list_hosts", arguments: {} };
async function mcp(server, clientName = "smoke") {
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  const send = (message) => server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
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
    clientInfo: { name: clientName, version: "1" },
  });
  assert.ok(init.capabilities.tools);
  send({ method: "notifications/initialized" });
  return request;
}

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

  function publicList() {
    const result = spawnSync(bin("zterminal"), ["hosts", "list", "--json"], {
      env,
      encoding: "utf8",
      timeout: 4000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    return JSON.parse(result.stderr).error;
  }
  assert.equal(publicList(), "service_unavailable");
  const offline = cli();
  assert.equal(offline.status, 1, String(offline.error ?? offline.stderr));
  assert.equal(offline.stdout, "");

  const server = start("zterminal-mcp");
  const request = await mcp(server);
  const { tools } = await request(2, "tools/list", {});
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["zterminal_list_hosts", "zterminal_status"]);
  const call = { name: "zterminal_status", arguments: {} };
  assert.equal((await request(3, "tools/call", call)).isError, true);

  const unavailable = await request(5, "tools/call", listCall);
  assert.equal(unavailable.isError, true);
  assert.equal(unavailable.content[0].text, "service_unavailable");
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

  assert.equal(publicList(), "access_denied");
  const denied = await request(6, "tools/call", listCall);
  assert.equal(denied.isError, true);
  assert.equal(denied.content[0].text, "access_denied");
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
const controlled = { skip: process.platform !== "linux", timeout: 15000 };
async function listCli(child) {
  const exit = once(child, "exit");
  const data = Buffer.concat(await child.stdout.toArray());
  assert.equal((await exit)[0], 0);
  return JSON.parse(data);
}

test(
  "supervised clients cannot switch identities and recheck permissions on every call",
  controlled,
  async (t) => {
    const lab = supervisor(["uploader", "reader", "uploader", "unassigned", "reader", "reader"]);
    t.after(lab.close);
    await lab.seed();
    const [uploader, reader] = await Promise.all([
      mcp(lab.start(0, "mcp"), "reader"),
      mcp(lab.start(1, "mcp"), "uploader"),
    ]);
    let id = 50;
    const view = async (client) => {
      const result = await client(++id, "tools/call", listCall);
      assert.ok(!result.isError);
      assert.doesNotMatch(
        JSON.stringify(result),
        /orders\.invalid|logs\.invalid|deploy|log-reader|credential|login|address|principal/,
      );
      return result.structuredContent;
    };
    const visible = await view(uploader);
    const forgedRole = await uploader(++id, "tools/call", {
      ...listCall,
      arguments: { principal: "reader" },
    });
    assert.equal(forgedRole.isError, true);
    assert.equal(forgedRole.structuredContent, undefined);
    assert.deepEqual(await view(uploader), visible);
    assert.deepEqual(visible, {
      hosts: [
        {
          id: orders.id,
          alias: orders.alias,
          environment: orders.environment,
          permissions: [upload, check],
        },
      ],
    });
    const logs = await view(reader);
    assert.deepEqual(
      logs.hosts.map((h) => h.alias),
      ["logs-test", "orders-test"],
    );
    assert.ok(
      logs.hosts.every((h) => h.permissions.length === 1 && h.permissions[0].action === "read_logs"),
    );
    assert.deepEqual(await listCli(lab.start(2, "cli")), visible);
    assert.deepEqual(await listCli(lab.start(3, "cli")), { hosts: [] });

    // The untrusted side gets neither a role selector nor the supervisor's update protocol.
    for (const [i, forged] of [
      [4, { protocol_version: 1, operation: "list_hosts", principal: "uploader" }],
      [
        5,
        {
          op: "set_grant",
          principal: "reader",
          host_id: orders.id,
          permissions: [upload],
          expires_at: 9999999999,
        },
      ],
    ]) {
      const channel = lab.channels[i];
      const bytes = [];
      channel.on("data", (chunk) => bytes.push(chunk));
      const closed = once(channel, "end");
      channel.write(JSON.stringify(forged) + "\n");
      await closed;
      assert.equal(bytes.length, 0);
    }
    await lab.grant("uploader", orders.id, [check]);
    assert.deepEqual((await view(uploader)).hosts[0].permissions, [check]);
    assert.deepEqual(await view(reader), logs);
    await lab.put({ ...orders, alias: "新名称" });
    assert.deepEqual((await view(uploader)).hosts[0], {
      ...visible.hosts[0],
      alias: "新名称",
      permissions: [check],
    });
    await lab.put({ ...orders, login: "other" });
    await lab.put(orders);
    assert.deepEqual(await view(uploader), { hosts: [] });
    assert.deepEqual((await view(reader)).hosts, [logs.hosts[0]]);
    await lab.grant("reader", orders.id, [readLogs], 1);
    assert.deepEqual((await view(reader)).hosts, [logs.hosts[0]]);
    const audit = lab.audit.join("");
    assert.match(audit, /caller=uploader result=allowed/);
    assert.doesNotMatch(audit, /orders\.invalid|logs\.invalid|deploy|log-reader|other|新名称/);
    const exit = once(lab.daemon, "exit");
    lab.daemon.kill();
    await exit;
    assert.equal((await uploader(++id, "tools/call", listCall)).content[0].text, "service_unavailable");
  },
);

const pairedWindows = (sid) => ({
  ZTERMINAL_EXECUTOR: "lab",
  ZTERMINAL_BRIDGE_SID: sid,
  ZTERMINAL_BRIDGE_SOCKET: `\\\\.\\pipe\\zterminal-v1-${sid}-tasks-lab`,
});
const fixtureSid = "S-1-5-21-101-102-103-4001";

test("paired MCP exposes only opted-in file directions and reports the same missing executor as the CLI",
  { skip: !["linux", "darwin", "win32"].includes(process.platform), timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "zt-no-bridge-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const route = process.platform === "win32" ? pairedWindows(fixtureSid) : {
      ZTERMINAL_EXECUTOR: "lab",
      ZTERMINAL_BRIDGE_SOCKET: join(dir, "absent.sock"),
      ZTERMINAL_BRIDGE_UID: process.getuid() === 12002 ? "12003" : "12002",
    };
    const doctor = spawnSync(bin("zterminal"), ["doctor", "--json"], {
      env: route, encoding: "utf8", timeout: 4000,
    });
    assert.equal(doctor.status, 1);
    assert.equal(doctor.stdout, "");
    assert.deepEqual(JSON.parse(doctor.stderr), { error: "bridge_unavailable" });
    for (const [upload, download] of [[false, false], [true, false], [false, true], [true, true]]) {
      const env = { ...route };
      if (upload) env.ZTERMINAL_UPLOAD_DIR = join(dir, "out");
      if (download) env.ZTERMINAL_DOWNLOAD_DIR = join(dir, "in");
      const server = spawn(bin("zterminal-mcp"), [], { env, stdio: ["pipe", "pipe", "inherit"] });
      try {
        const request = await mcp(server);
        const { tools } = await request(2, "tools/list", {});
        const expected = [
          "zterminal_status", "zterminal_list_hosts", "zterminal_inspect", "zterminal_runbook",
          "zterminal_run_check", "zterminal_read_logs", "zterminal_output", "zterminal_task", "zterminal_cancel",
        ];
        if (upload) expected.push("zterminal_upload", "zterminal_resume", "zterminal_deliver");
        if (download) expected.push("zterminal_download", "zterminal_resume_download", "zterminal_fetch");
        assert.deepEqual(tools.map((tool) => tool.name).sort(), expected.sort());
        const result = await request(3, "tools/call", { name: "zterminal_inspect", arguments: {} });
        assert.equal(result.isError, true);
        assert.equal(result.content[0].text, "bridge_unavailable");
        const exit = once(server, "exit");
        server.stdin.end();
        assert.equal((await exit)[0], 0);
      } finally {
        if (server.exitCode === null && server.signalCode === null) server.kill();
      }
    }
  },
);

test("partial, conflicting and unsafe executor settings never fall back to another service",
  { skip: !["linux", "darwin", "win32"].includes(process.platform) }, () => {
    const windows = process.platform === "win32";
    const route = windows ? pairedWindows(fixtureSid) : {
      ZTERMINAL_EXECUTOR: "lab",
      ZTERMINAL_BRIDGE_SOCKET: "/run/zt-test.sock",
      ZTERMINAL_BRIDGE_UID: "12002",
    };
    const cases = [
      { ZTERMINAL_EXECUTOR: "lab" },
      { ZTERMINAL_BRIDGE_SOCKET: route.ZTERMINAL_BRIDGE_SOCKET },
      { ...route, ZTERMINAL_TASK_UID: "12001" },
      { ...route, ZTERMINAL_TASK_SID: fixtureSid },
      { ...route, ZTERMINAL_BRIDGE_SOCKET: "relative.sock" },
      { ...route, ZTERMINAL_EXECUTOR: "../../other" },
      { ...route, ZTERMINAL_BRIDGE_UID: "0" },
      { ...route, ZTERMINAL_BRIDGE_UID: "12002", ZTERMINAL_BRIDGE_SID: fixtureSid },
    ];
    if (windows) {
      const identity = spawnSync(bin("zterminal-bridge"), ["identity"], { encoding: "utf8", timeout: 3000 });
      assert.equal(identity.status, 0, identity.stderr);
      const sid = identity.stdout.trim();
      assert.match(sid, /^S-1-/);
      cases.push(
        pairedWindows(sid),
        pairedWindows("BA"),
        { ...route, ZTERMINAL_BRIDGE_SOCKET: "\\\\.\\pipe\\other" },
        { ZTERMINAL_TASK_UID: "12001" },
        { ZTERMINAL_TASK_SID: sid },
      );
    } else {
      cases.push({ ...route, ZTERMINAL_BRIDGE_UID: String(process.getuid()) }, { ZTERMINAL_TASK_SID: fixtureSid });
    }
    for (const env of cases) {
      for (const args of [["hosts", "list"], ["status"], ["tasks", "lookup", "test"]]) {
        const cli = spawnSync(bin("zterminal"), [...args, "--json"], { env, encoding: "utf8", timeout: 3000 });
        assert.equal(cli.status, 1);
        assert.equal(cli.stdout, "");
        assert.deepEqual(JSON.parse(cli.stderr), { error: "invalid_task_client" });
      }
      const mcp = spawnSync(bin("zterminal-mcp"), [], { env, encoding: "utf8", timeout: 3000 });
      assert.equal(mcp.status, 1);
      assert.equal(mcp.stdout, "");
    }
  },
);

test("copying launcher flags without a connected channel fails closed", controlled, () => {
  const failed = spawnSync(bin("zterminal"), ["hosts", "list", "--json"], {
    env: { LISTEN_FDS: "1", ZTERMINAL_CHANNEL: "1" },
    encoding: "utf8",
    timeout: 3000,
  });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
});

test("large results fail explicitly without dropping the authorized channel", controlled, async (t) => {
  const lab = supervisor(["reader"]);
  t.after(lab.close);
  await lab.seed();
  const request = await mcp(lab.start(0, "mcp"));
  for (let i = 0; i < 30; i++) {
    await lab.put({ ...orders, id: "large-" + i, alias: "x".repeat(92) });
    await lab.grant("reader", "large-" + i, [readLogs]);
  }
  const result = await request(2, "tools/call", listCall);
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "result_too_large");
  for (let i = 0; i < 30; i++) await lab.grant("reader", "large-" + i, []);
  assert.equal((await request(3, "tools/call", listCall)).structuredContent.hosts.length, 2);
});
test("loss of the provisioning channel invalidates open MCP sessions", controlled, async (t) => {
  const lab = supervisor(["reader"]);
  t.after(lab.close);
  await lab.seed();
  const request = await mcp(lab.start(0, "mcp"));
  assert.equal((await request(2, "tools/call", listCall)).structuredContent.hosts.length, 2);
  assert.throws(() => lab.start(0, "cli"), /already transferred/);
  const stopped = once(lab.daemon, "exit");
  lab.daemon.stdio[3].end();
  assert.equal((await stopped)[0], 0);
  const result = await request(3, "tools/call", listCall);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  assert.equal(result.content[0].text, "service_unavailable");
});

test("a public endpoint cannot supply a client with a host list", controlled, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zt-public-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = createServer((socket) => socket.once("data", () => socket.end('{"hosts":[]}\n')));
  server.listen(join(dir, "service.sock"));
  t.after(() => server.close());
  await once(server, "listening");
  const child = spawn(bin("zterminal"), ["hosts", "list", "--json"], {
    env: { ZTERMINAL_RUNTIME_DIR: dir },
  });
  const exit = once(child, "exit");
  const [out, err] = await Promise.all([child.stdout.toArray(), child.stderr.toArray()]);
  assert.equal((await exit)[0], 1);
  assert.equal(out.length, 0);
  assert.equal(JSON.parse(Buffer.concat(err)).error, "incompatible_protocol");
});
