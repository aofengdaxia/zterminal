import test from "node:test";
import assert from "node:assert/strict";
import { joinPath, resolveAddress, validName } from "../src/filePaths.ts";

test("file addresses support absolute, home, selected root, and relative navigation without shell expansion", () => {
  assert.equal(resolveAddress("/srv/中文 目录//logs/", "/tmp", "/home/ops"), "/srv/中文 目录/logs");
  assert.equal(resolveAddress("~/../config", "/var/log", "/home/ops"), "/home/config");
  assert.equal(resolveAddress("~/Downloads", "@/tmp", "~/"), "~/Downloads");
  assert.equal(resolveAddress("../../child", "@/tmp", "~/"), "@/child");
  assert.equal(resolveAddress("../logs", "/srv/uploads", "/home/ops"), "/srv/logs");
  assert.equal(resolveAddress("", "~/", "~/"), "~/");
  assert.equal(resolveAddress("$HOME", "/", "/home/ops"), "/$HOME");
  assert.equal(joinPath("~/", "dir"), "~/dir");
  assert.equal(joinPath("/", "tmp"), "/tmp");
});

test("rename accepts exactly one bounded filename", () => {
  assert.equal(validName("说明 文档.md"), true);
  for (const value of ["", " ", ".", "..", "/bad", "foo/bar", "a\nb", "a\u202eb", "名".repeat(86)])
    assert.equal(validName(value), false);
});
