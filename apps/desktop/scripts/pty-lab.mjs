// Explicit developer entry point. No web server, service socket or Tauri command.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { build } from "vite";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(desktop, "../..");
const probe = resolve(root, process.env.CARGO_TARGET_DIR || "target", "debug/examples/pty_probe");
export const executablePath = process.env.CHROMIUM_PATH || "/usr/bin/chromium";

async function mount(page, integration) {
  const bundle = await build({
    root: desktop,
    configFile: false,
    envFile: false,
    logLevel: "error",
    build: {
      write: false,
      lib: { entry: resolve(desktop, "lab/terminal.ts"), name: "PtyLab", formats: ["iife"] },
    },
  });
  const files = (Array.isArray(bundle) ? bundle : [bundle]).flatMap((b) => b.output);
  const script = files.find((file) => file.type === "chunk" && file.isEntry);
  const css = files.find((file) => file.fileName.endsWith(".css"));
  await page.route("**/*", (route) => route.abort());
  await page.setContent(`<!doctype html><html lang="zh-CN"><head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
    <title>zterminal · 本地终端实验</title></head><body>
    <header><strong>本地实验 · 真实 Bash</strong><span>临时目录 · 当前用户权限 · 未接入 AI 和命令记录</span>
    <output></output><button>结束会话</button></header>
    <main></main></body></html>`);
  await page.addStyleTag({ content: css.source });
  await page.addScriptTag({ content: script.code });
  // A navigation destroys this handle. Never make the input bridge available
  // to any URL, iframe or other window.
  return page.evaluateHandle((enabled) => window.PtyLab.openTerminal(enabled), integration);
}

export async function connect(page, integration = false) {
  if (process.platform !== "linux") throw new Error("The PTY lab requires Linux.");
  await access(probe);
  const view = await mount(page, integration);
  const child = spawn(probe, integration ? ["--integration"] : [], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
  });
  const exited = once(child, "close");
  child.stdin.on("error", () => child.stdin.destroy());
  async function input() {
    while (child.stdin.writable) {
      const frame = await view.evaluate((lab) => lab.next());
      if (!child.stdin.writable) break;
      child.stdin.write(JSON.stringify(frame) + "\n");
      if (frame.op === "close") break;
      if (child.stdin.writableNeedDrain) await once(child.stdin, "drain");
    }
  }
  async function output() {
    for await (const bytes of child.stdout) {
      await view.evaluate((lab, data) => lab.write(data), Array.from(bytes));
    }
    const [code] = await exited;
    await view.evaluate((lab, value) => lab.finish(value), code);
    return code;
  }
  const done = Promise.all([input(), output()])
    .then(([, code]) => code)
    .catch((error) => {
      if (!page.isClosed()) throw error;
      return null;
    })
    .finally(async () => {
      // Normal close, navigation and renderer failure all relinquish the PTY.
      child.stdin.end();
      const timeout = setTimeout(() => child.kill(), 2000);
      try {
        await exited;
      } finally {
        clearTimeout(timeout);
      }
    });
  return { view, done };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const browser = await chromium.launch({ executablePath, headless: false, chromiumSandbox: true });
  try {
    const page = await browser.newPage({ viewport: null, offline: true });
    const closed = page.waitForEvent("close", { timeout: 0 });
    const { done } = await connect(page);
    await done;
    await closed;
  } finally {
    await browser.close();
  }
}
