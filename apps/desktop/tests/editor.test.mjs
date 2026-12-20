import assert from "node:assert/strict";
import { test } from "node:test";
import { describe, detect, locateSettings, replacement } from "../src/editor/understand.ts";
import { documentIntent, documentPaths } from "../src/editor/paths.ts";
import { workspace, openDocument, measure } from "../src/preview/layout.ts";

test("recognizes common configuration settings and document structure offline", () => {
  const nginx = "server {\nlisten 80;\nclient_max_body_size 4m;\n}";
  assert.equal(detect("web.conf", nginx), "Nginx");
  assert.match(describe("Nginx", nginx), /413/);
  assert.match(describe("INI", "memory_limit=128M"), /单个 PHP/);
  assert.match(describe("INI", ";memory_limit=128M"), /注释/);
  assert.match(describe("INI", "upload_max_filesize=8M"), /post_max_size/);
  assert.match(describe("Markdown", "# 发布\n## 准备\n- one\n- two"), /发布 → 准备/);
  assert.match(describe("HTML", "<img src=x>"), /图片/);
  assert.equal(detect("HELP.Markdown", ""), "Markdown");
  assert.equal(detect("a.HTM", ""), "HTML");
  assert.equal(detect("db.conf", "[db]\nport=1"), "INI");
  assert.doesNotThrow(() => describe("CONF", "constructor a\ntoString b"));
});

test("only explicit absolute document references carry line numbers or draft questions", () => {
  const [link] = documentPaths("错误 in /etc/nginx/conf.d/站点.conf:27:9");
  assert.equal(link.line, 27);
  assert.equal(link.path, "/etc/nginx/conf.d/站点.conf");
  assert.deepEqual(documentPaths("https://example.org/x.html ./a.md /x/../a.ini /x/a.ini.bak"), []);
  assert.equal(documentIntent("帮我修改/etc/php.ini内存上限")?.path, "/etc/php.ini");
  assert.equal(documentIntent("请打开 /etc/php.ini")?.path, "/etc/php.ini");
  assert.equal(documentIntent("修改 /etc/php.ini 上传上限为 8M")?.question, "修改 当前文档 上传上限为 8M");
  assert.equal(documentIntent("cp /etc/php.ini /tmp/file"), undefined);
  assert.equal(documentIntent("打开 /etc/php.ini 和 /etc/other.ini"), undefined);
});

test("finds active settings in large files without guessing between repeated sections", () => {
  const text = ";upload_max_filesize = 3M\n".repeat(100) + "upload_max_filesize = 4M\npost_max_size = 5M";
  const range = locateSettings("INI", text, "上传限制改成 50M");
  assert.equal(range.firstLine, 101);
  assert.equal(range.lastLine, 102);
  assert.equal(text.slice(range.from, range.to), "upload_max_filesize = 4M\npost_max_size = 5M");
  assert.equal(locateSettings("Nginx", "listen 80;\nlisten 81;", "端口改成 83"), undefined);
});

test("replacements cannot escape the selected range or silently pick an ambiguous match", () => {
  const edit = { answer: "改动", before: "10M", after: "20M" };
  assert.equal(replacement("10M:10M", { from: 4, to: 7 }, edit), "10M:20M");
  for (const value of ["10M:10M", "no match"]) {
    assert.throws(() => replacement(value, { from: 0, to: value.length }, edit));
  }
  assert.throws(() => replacement("ooo", { from: 0, to: 3 }, { ...edit, before: "oo" }));
});

test("opening beside a terminal keeps the original session and activating it twice reuses the document", () => {
  const ws = workspace(true);
  const doc = {
    kind: "editor",
    file: { id: "opaque", name: "php.ini", text: "", crlf: false },
    location: "php.ini",
    target: null,
  };
  const next = openDocument(ws, doc, true);
  assert.deepEqual([...measure(next.tree).panes.keys()], [ws.active, next.active]);
  assert.equal(openDocument(next, doc).tabs.length, 2);
});
