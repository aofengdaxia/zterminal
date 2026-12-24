import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { platform } from "../src/terminalContext.ts";

const marker = "ab".repeat(16);
const startup = readFileSync(new URL("../src-tauri/src/terminal/highlight.zsh", import.meta.url), "utf8");

test("macOS distinguishes the running shell from the hardware and ignores unrecognized markers", () => {
  const mac = arch => platform(["macos", "15.4", arch, "zsh", "5.9"]);
  assert.equal(mac("arm64"), "macos 15.4 · Shell arm64 · zsh 5.9");
  assert.equal(mac("x86_64"), "macos 15.4 · Shell x86_64 · zsh 5.9");
  assert.equal(mac("x86_64_rosetta"), "macos 15.4 · Shell x86_64 (Rosetta 2) · zsh 5.9");
  assert.equal(mac("x86_64_rosetta-private"), "macos 15.4 · zsh 5.9");
  assert.equal(platform(["linux", "0", "x86_64_rosetta", "bash", "5.1"]), "linux · bash 5.1");
});

test("zsh reads the session architecture once and requires a successful Rosetta probe", {
  skip: !existsSync("/bin/zsh"),
}, t => {
  const home = mkdtempSync(join(tmpdir(), "zterminal-arch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Run the actual bootstrap with deterministic stand-ins for macOS utilities.
  // The production code must never resolve these tools through the user's PATH.
  const fixture = startup
    .replace("/usr/bin/uname", '/bin/sh "$HOME/uname"')
    .replace("/usr/sbin/sysctl", '/bin/sh "$HOME/sysctl"');
  writeFileSync(join(home, "uname"), '[ "$*" = "-m" ] || exit 2\nprintf "%s\\n" "$MACHINE"\n');
  writeFileSync(join(home, "sysctl"), '[ "$*" = "-n sysctl.proc_translated" ] || exit 2\nprintf "%s\\n" "$TRANSLATED"\nexit "$RESULT"\n');
  for (const [machine, translated, status, expected] of [
    ["arm64", "1", "0", "arm64"], ["x86_64", "1", "0", "x86_64_rosetta"],
    ["x86_64", "0", "0", "x86_64"], ["x86_64", "", "1", "x86_64"],
    ["x86_64", "1", "1", "x86_64"], ["private;value", "1", "0", "unknown"],
  ]) {
    const output = execFileSync("/bin/zsh", ["-df"], {
      cwd: home, encoding: "utf8",
      env: { HOME: home, PATH: "/usr/bin:/bin", ZTERMINAL_STATUS_TAG: marker,
        MACHINE: machine, TRANSLATED: translated, RESULT: status },
      input: fixture + "\n_zterminal_install\n_zt_status\n",
    });
    const reports = output.split("\x07").filter(part => part.includes(";E;macos;"));
    assert.equal(reports.length, 1);
    assert.equal(reports[0].split(";")[5], expected);
    assert.doesNotMatch(output, /private;value/);
  }
});
