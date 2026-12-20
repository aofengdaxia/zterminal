import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { connect, executablePath } from "../scripts/pty-lab.mjs";

const linux = { skip: process.platform !== "linux", timeout: 30000 };

async function terminal(t, integration = false) {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 1000, height: 640 } });
  const { view, done } = await connect(page, integration);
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
test("opt-in Bash integration follows committed prompts only and never executes a history fill", linux, async (t) => {
  const { page, view, command, waitFor, line, done, lines } = await terminal(t, true);
  const records = () => view.evaluate((lab) => lab.entries);
  const fill = (s) => view.evaluate((lab, text) => lab.fill(text), s);
  await view.evaluate((lab) => lab.setRecording(false));
  await page.keyboard.type("ls -lah");
  await waitFor(async () => (await lines()).includes("zt-lab$ ls -lah"), "no echo");
  await waitFor(async () => page.locator(".xterm-decoration").count().then((n) => n >= 2), "missing syntax decorations");
  assert.equal(await fill("pwd"), false);
  assert.deepEqual(await records(), []);
  await page.keyboard.press("Enter");
  await line("zt-lab$");
  assert.deepEqual(await records(), []);
  await view.evaluate((lab) => lab.setRecording(true));
  await page.keyboard.type("whoami");
  await page.keyboard.press("Control+c");
  await command("false");
  await waitFor(async () => (await records()).length === 1, "no completed command");
  const [failed] = await records();
  assert.equal(failed.command, "false");
  assert.equal(failed.code, 1);
  assert.ok(failed.cwd.includes("zt-pty-"));
  assert.equal(await fill("pwd\nid"), false);
  // The completion marker and the following Readline prompt may arrive separately.
  await waitFor(() => fill("pwd"), "prompt did not accept a history fill");
  await waitFor(async () => (await lines()).includes("zt-lab$ pwd"), "command wasn't filled");
  assert.equal((await records()).length, 1);
  await page.keyboard.press("Enter");
  await line(failed.cwd);
  await command(" whoami");
  await command("read -rs -p 'hidden> ' value; echo; unset value");
  await line("hidden>");
  assert.equal(await fill("pwd"), false);
  await command("private-input");
  await command("echo token=private-value");
  await command("id");
  await waitFor(async () => (await records()).at(-1)?.command === "id", "missing id");
  assert.deepEqual((await records()).map((r) => r.command), ["false", "pwd", "read …", "echo …", "id"]);
  if (existsSync("/usr/bin/vim.tiny")) {
    await command("vim.tiny -Nu NONE -i NONE -n");
    const buffer = () => view.evaluate(({ terminal: t }) => t.buffer.active.type);
    await waitFor(async () => (await buffer()) === "alternate", "Vim did not start");
    assert.equal(await fill("pwd"), false);
    await page.keyboard.type("iinsert-private");
    await page.keyboard.press("Escape");
    await command(":q!");
    await waitFor(async () => (await buffer()) === "normal", "Vim did not exit");
    assert.doesNotMatch(JSON.stringify(await records()), /insert-private|:q!/);
  }
  await command("set +o history");
  await command("uname -r");
  await command("echo disabled-done");
  await line("disabled-done");
  assert.ok(!(await records()).some((row) => row.command === "uname -r"));
  await command("exit 0");
  assert.equal(await done, 0);
});

test("a manual on a real Bash PTY requires Enter and verification, then stops at a failed step", linux, async t=>{
  const {page,view,waitFor,command,done,line}=await terminal(t,true);
  const progress=()=>view.evaluate(lab=>lab.progress());
  const records=()=>view.evaluate(lab=>lab.entries);
  const apply=()=>view.evaluate(lab=>lab.apply());
  const commands=["pwd","ls ./missing","uptime"];
  const run={book:{steps:commands.map((command,i)=>({source:{command},edit:{verify:i===0?"检查目录":""}}))},
    plan:{changed:false,commands},values:commands.map(()=>null)};
  assert.equal(await view.evaluate((lab,r)=>lab.startGuide(r),run),true);
  await waitFor(async()=>{await apply();return (await progress()).phase==="filled";},"empty prompt unavailable");
  await line("zt-lab$ pwd");
  assert.deepEqual(await records(),[]);
  await page.keyboard.press("Enter");
  await waitFor(async()=>(await progress()).phase==="verify","successful step missing");
  const first=(await records())[0];
  assert.deepEqual([first.command,first.code,first.source],["pwd",0,"book"]);
  await line(first.cwd);
  await apply();
  assert.equal((await progress()).step,0);
  await view.evaluate(lab=>lab.confirm());
  assert.equal((await progress()).step,1);
  await waitFor(async()=>{await apply();return (await progress()).phase==="filled";},"next prompt unavailable");
  await line("zt-lab$ ls ./missing");
  assert.equal((await records()).length,1);
  await page.keyboard.press("Enter");
  await waitFor(async()=>(await progress()).phase==="failed","nonzero exit did not stop guide");
  await apply();
  assert.equal((await progress()).step,1);
  assert.equal((await records()).length,2);
  assert.equal((await records())[1].source,"book");
  assert.notEqual((await records())[1].code,0);
  await command("exit 0");
  assert.equal(await done,0);
});
