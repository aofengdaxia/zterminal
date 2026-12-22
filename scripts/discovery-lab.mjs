// Linux-only development supervisor. All targets are fictional. No application
// secrets, role selection flags or reusable credentials go to the clients.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const tools = process.env.ZTERMINAL_TEST_BIN_DIR
  ? resolve(process.env.ZTERMINAL_TEST_BIN_DIR)
  : resolve(root, process.env.CARGO_TARGET_DIR || "target", "debug");
export const orders = {
  id: "h-orders",
  alias: "orders-test",
  environment: "test",
  address: "orders.invalid",
  port: 22,
  login: "deploy",
};
const logs = {
  ...orders,
  id: "h-logs",
  alias: "logs-test",
  address: "logs.invalid",
  login: "log-reader",
};
export const upload = { action: "upload", scope: "orders-inbox" };
export const check = { action: "run_check", scope: "config-check" };
export const readLogs = { action: "read_logs", scope: "service-log" };

export function supervisor(bindings) {
  if (process.platform !== "linux") throw new Error("This supervised-channel experiment requires Linux.");
  const dir = mkdtempSync(join(tmpdir(), "zt-lab-"));
  const base = { ZTERMINAL_RUNTIME_DIR: dir, LANG: "C.UTF-8", PATH: "/usr/bin:/bin" };
  const daemon = spawn(join(tools, "zterminald"), ["--controlled", ...bindings], {
    env: { ...base, LISTEN_FDS: String(bindings.length + 1) },
    stdio: ["ignore", "ignore", "pipe", "pipe", ...bindings.map(() => "pipe")],
  });
  const children = [daemon];
  const control = daemon.stdio[3];
  const replies = createInterface({ input: control })[Symbol.asyncIterator]();
  const channels = daemon.stdio.slice(4);
  const audit = [];
  daemon.stderr.on("data", (data) => audit.push(data.toString()));
  async function provision(command) {
    control.write(JSON.stringify(command) + "\n");
    const { value, done } = await replies.next();
    if (done || value !== "true") throw new Error("Policy update rejected");
  }
  const put = (host) => provision({ op: "put_host", host });
  const grant = (principal, host_id, permissions, expires_at = Math.floor(Date.now() / 1000) + 3600) =>
    provision({ op: "set_grant", principal, host_id, permissions, expires_at });
  async function seed() {
    await put(orders);
    await put(logs);
    await grant("uploader", orders.id, [upload, check]);
    for (const host of [orders, logs]) await grant("reader", host.id, [readLogs]);
  }
  function start(index, client) {
    const socket = channels[index];
    if (!socket || socket.destroyed) throw new Error("Channel already transferred");
    const env = { ...base, LISTEN_FDS: "1", ZTERMINAL_CHANNEL: "1" };
    const desktop = client === "desktop";
    if (desktop) {
      for (const name of [
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
        "HOME",
        "LD_LIBRARY_PATH",
        "XAUTHORITY",
      ]) {
        if (process.env[name]) env[name] = process.env[name];
      }
    }
    const binary = desktop
      ? join(root, "apps/desktop/src-tauri/target/debug/zterminal-desktop")
      : join(tools, client === "mcp" ? "zterminal-mcp" : "zterminal");
    const child = spawn(binary, client === "cli" ? ["hosts", "list", "--json"] : [], {
      env,
      stdio: ["pipe", "pipe", "inherit", socket],
    });
    children.push(child);
    socket.destroy();
    return child;
  }
  async function close() {
    for (const child of children.reverse()) {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
  return { daemon, dir, channels, audit, seed, start, put, grant, close };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const desktop = process.argv[2] === "--desktop";
  const lab = supervisor(["uploader", "reader", ...(desktop ? ["uploader"] : [])]);
  try {
    await lab.seed();
    for (const [i, role] of ["uploader", "reader"].entries()) {
      const child = lab.start(i, "cli");
      const exit = once(child, "exit");
      const data = await child.stdout.toArray();
      if ((await exit)[0] !== 0) throw new Error("Host discovery failed");
      console.log(role, Buffer.concat(data).toString().trim());
    }
    if (desktop) {
      const [code] = await once(lab.start(2, "desktop"), "exit");
      if (code !== 0) process.exitCode = 1;
    }
  } finally {
    await lab.close();
  }
}
