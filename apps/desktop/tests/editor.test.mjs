import assert from "node:assert/strict";
import { test } from "node:test";
import { describe, detect, locateSettings, replacement } from "../src/editor/understand.ts";
import { documentAddress, documentIntent, documentPaths, documentLinks, openPath } from "../src/editor/paths.ts";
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

import { collect, proposals, reviewBatch } from "../src/editor/linked.ts";
import { nextQuestion, sameTarget, serviceGoal, wireTarget } from "../src/editor/workflow.ts";

test("service shortcuts select a single host revision and never supply shell commands", () => {
  const a = {id:"a", revision:"1"};
  assert.equal(serviceGoal("网站上传大文件失败了"),true);
  assert.equal(serviceGoal("查看空闲磁盘"),false);
  assert.equal(sameTarget(null, null),true);
  assert.equal(sameTarget(null, a),false);
  assert.equal(sameTarget(a, {...a,revision:"2"}),false);
  assert.equal(sameTarget(a, {...a,id:"b"}),false);
  assert.deepEqual(wireTarget({...a,profile:{alias:"private"}}), {host_id:"a",revision:"1"});
  assert.match(nextQuestion("上传失败",7),/上传失败.*退出码 7.*只读/);
  assert.doesNotMatch(nextQuestion("检查"),/undefined/);
});

test("linked edits are scoped to unique directives, and a stale participant blocks all edits", () => {
  const applied = [];
  const tabs = ["nginx.conf","php.ini"].map(name=>({file:{name,id:name},location:name}));
  const docs = ["# only a test\nclient_max_body_size 10m;\n","[PHP]\nupload_max_filesize = 8M\n"];
  const fields = docs.map(text=>({text,range:{from:0,to:text.length},busy:false}));
  const bindings = new Map(tabs.map(({file},i)=>[file.id,{read:()=>fields[i],apply:v=>applied.push(v)}]));
  const src = collect(tabs,bindings,"调整上传限制");
  assert.deepEqual(src.map(s=>s.excerpt),["client_max_body_size 10m;","upload_max_filesize = 8M"]);
  assert.throws(()=>proposals(src,{edits:[{before:"test",after:"x"},null]}));
  assert.throws(()=>proposals(src,{edits:[null]}));
  const batch = proposals(src,{edits:[{before:"10m",after:"50m"},{before:"8M",after:"50M"}]});
  fields[1].text = "updated";
  assert.throws(()=>reviewBatch(batch,bindings,true));
  fields[1].text = docs[1];
  fields[1].busy = true;
  assert.throws(()=>reviewBatch(batch,bindings,true));
  fields[1].busy = false;
  reviewBatch(batch,bindings);
  assert.deepEqual(applied,[]);
  reviewBatch(batch,bindings,true);
  assert.deepEqual(applied,[docs[0].replace("10m","50m"),docs[1].replace("8M","50M")]);
  bindings.delete("php.ini");
  assert.throws(()=>reviewBatch(batch,bindings,true));
  assert.equal(applied.length,2);
});

test("explicit paths accept quoted spaces and line numbers, ls entries only prefill a dialog", () => {
  const path = "/srv/测试 目录/php.ini";
  assert.deepEqual(documentAddress('"' + path + '":14:2'), { path, line: 14 });
  assert.deepEqual(documentAddress(path + ":2"), { path, line: 2 });
  for (const bad of [
    "php.ini",
    "https://example.org/x.md",
    "/etc/../x.md",
    "/etc/./x.conf",
    "//x.ini",
    "/etc/a\nfile.md",
    "/etc/file.sh",
  ]) {
    assert.equal(documentAddress(bad), undefined);
  }
  const links = documentPaths('quoted "' + path + '":12   php.ini   ./nginx.conf   https://example.org/x.html', true);
  assert.deepEqual(
    links.map((d) => d.path),
    [path, "php.ini", "nginx.conf"],
  );
  assert.equal(links[0].line, 12);
  const calls = [];
  const host = { id: "saved", revision: "v2" };
  openPath((...args) => calls.push(args), host, links[1]);
  assert.deepEqual(calls, [[{ op: "address", host, initial: "php.ini" }]]);
  assert.equal(documentIntent("打开 php.ini"), undefined);
});

test("terminal link detection excludes hidden cells, mouse-driven programs and alternate screens", () => {
  const text = "/etc/php.ini";
  let hidden = false;
  const line = {
    getCell: (i) => ({ isInvisible: () => hidden && i === 3, getWidth: () => 1, getChars: () => text[i] }),
  };
  const buffer = { type: "normal", getLine: (i) => (i === 0 ? line : undefined) };
  const term = { cols: text.length, buffer: { active: buffer }, modes: { mouseTrackingMode: "none" } };
  assert.equal(documentLinks(term, 1)[0].path, text);
  hidden = true;
  assert.deepEqual(documentLinks(term, 1), []);
  hidden = false;
  buffer.type = "alternate";
  assert.deepEqual(documentLinks(term, 1), []);
  buffer.type = "normal";
  term.modes.mouseTrackingMode = "vt200";
  assert.deepEqual(documentLinks(term, 1), []);
});
