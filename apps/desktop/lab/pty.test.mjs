import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { connect, executablePath } from "../scripts/pty-lab.mjs";

const linux = { skip: process.platform !== "linux", timeout: 30000 };

async function terminal(t) {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 1000, height: 640 } });
  const { view, done } = await connect(page);
  const lines = () =>
    view.evaluate(({ terminal: t }) => {
      const buffer = t.buffer.active;
      return Array.from({ length: buffer.length }, (_, i) =>
        buffer.getLine(i).translateToString(true).trimEnd(),
      );
    });
  async function waitFor(check, message) {
    for (let i = 0; i < 120; i++) {
      if (await check()) return;
      await delay(30);
    }
    assert.fail(message);
  }
  async function line(text) {
    await waitFor(async () => (await lines()).includes(text), "Expected line missing: " + text);
  }
  async function command(text) {
    await page.keyboard.type(text);
    await page.keyboard.press("Enter");
  }
  await line("zt-lab$");
  return { page, view, done, lines, waitFor, line, command };
}

test(
  "xterm.js ↔ Bash: real TTY, Unicode, resize, hidden input, interrupt and exit status",
  linux,
  async (t) => {
    const { page, view, done, lines, waitFor, line, command } = await terminal(t);
    await command(
      'test -t 0 && test -t 1 && test "$PWD" = "$HOME" && test "$HISTFILE" = /dev/null && test -z "$SSH_AUTH_SOCK$ZTERMINAL_CHANNEL" && echo private-tty',
    );
    await line("private-tty");
    await page.keyboard.type("printf '");
    await page.keyboard.insertText("你好，终端");
    await page.keyboard.type("\\n'");
    await page.keyboard.press("Enter");
    await line("你好，终端");
    // Each part of a multibyte character may arrive in a different PTY read.
    await command(String.raw`printf '\344'; sleep 0.1; printf '\270\255\n'`);
    await line("中");
    const size = () => view.evaluate(({ terminal: t }) => t.rows + " " + t.cols);
    const initial = await size();
    await command("stty size");
    await line(initial);
    await page.setViewportSize({ width: 770, height: 480 });
    await waitFor(async () => (await size()) !== initial, "xterm size did not change");
    await command("stty size");
    await line(await size());

    await command('read -rs -p "hidden> " value; echo; echo "length=${#value}"; unset value');
    await line("hidden>");
    await command("probe-xyz");
    await line("length=9");
    assert.ok(!(await lines()).join("\n").includes("probe-xyz"));

    await command("echo interrupt-ready; sleep 30");
    await line("interrupt-ready");
    await page.keyboard.press("Control+c");
    await command('echo "interrupted=$?"');
    await line("interrupted=130");
    await command("echo still-running");
    await line("still-running");
    await command("exit 7");
    assert.equal(await done, 7);
    assert.match(await page.locator("output").innerText(), /退出码 7/);
  },
);

test(
  "Vim alternate screen returns to the shell",
  { ...linux, skip: linux.skip || !existsSync("/usr/bin/vim.tiny") },
  async (t) => {
    const { page, command, view, line, waitFor, done } = await terminal(t);
    await command("vim.tiny -Nu NONE -i NONE -n");
    const buffer = () => view.evaluate(({ terminal: t }) => t.buffer.active.type);
    await waitFor(async () => (await buffer()) === "alternate", "Vim did not enter alternate screen");
    await page.keyboard.type("ihello");
    await page.keyboard.press("Escape");
    await command(":q!");
    await waitFor(async () => (await buffer()) === "normal", "normal buffer was not restored");
    await command("echo after-vim");
    await line("after-vim");
    await page.getByRole("button", { name: "结束会话" }).click();
    assert.equal(await done, 0);
  },
);

test("closing the page stops an active foreground session", linux, async (t) => {
  const { page, command, lines, waitFor, done } = await terminal(t);
  await command("bash -c 'echo foreground-$$; exec sleep 30'");
  let pid;
  await waitFor(async () => {
    pid = (await lines()).find((line) => /^foreground-\d+$/.test(line))?.split("-")[1];
    return pid;
  }, "foreground process did not start");
  await page.close();
  await done;
  assert.ok(!existsSync("/proc/" + pid), "foreground job was not reaped");
});
test("ending a session never submits the partially typed command", linux, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zt-no-enter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mark = join(dir, "unexpected");
  const { page, lines, waitFor, done } = await terminal(t);
  await page.keyboard.type("touch '" + mark.replaceAll("'", "'\\''") + "'");
  await waitFor(async () => (await lines()).join("").includes("unexpected'"), "missing partial input");
  await page.getByRole("button", { name: "结束会话" }).click();
  assert.equal(await done, 0);
  assert.equal(existsSync(mark), false);
});
