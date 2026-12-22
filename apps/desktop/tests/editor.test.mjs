import assert from "node:assert/strict";
import { test } from "node:test";
import { describe, detect, locateSettings, replacement } from "../src/editor/understand.ts";
import { documentAddress, documentIntent, documentPaths, documentLinks, openPath } from "../src/editor/paths.ts";
import { resolveInDirectory, shellDirectories } from "../src/editor/shellDirectory.ts";
import {
  activate, closeTab, connectFiles, dock, fileEditor, measure, openDocument,
  resizeSplit, toggleFileEditor, workspace,
} from "../src/preview/layout.ts";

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

test("Shell scripts open as source, with local explanations and no execution intent", () => {
  const script = "#!/bin/sh\nset -eu\n# 检查\ntarget=.\nif test -d \"$target\"; then\n  df -h \"$target\"\nfi\n";
  assert.equal(detect("deploy.SH", script), "Shell");
  assert.match(describe("Shell", script), /解释器 \/bin\/sh.*\n.*set.*\n.*赋值.*\n.*分支.*\n.*不会执行/s);
  assert.deepEqual(documentAddress('"/srv/日常 检查.sh":6'), {path: "/srv/日常 检查.sh", line: 6});
  assert.equal(documentPaths("  ./deploy.sh  ", true)[0].path, "deploy.sh");
  assert.deepEqual(documentPaths("deploy.sh*   /opt/检查.SH*", true).map(l => [l.path, l.index]),
    [["deploy.sh", 0], ["/opt/检查.SH", 13]]);
  assert.equal(documentAddress("/opt/deploy.sh*"), undefined);
  assert.equal(documentIntent("打开 /opt/deploy.sh*"), undefined);
  assert.equal(documentIntent("帮我修改/opt/deploy.sh超时时间")?.path, "/opt/deploy.sh");
  assert.equal(documentIntent("sh /opt/deploy.sh"), undefined);
  assert.equal(documentAddress("/srv/deploy.sh.bak"), undefined);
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

test("file browser reuses its right slot, remembers the divider and keeps collapsed editors alive", () => {
  const host = { id: "one", revision: "1" };
  const file = name => ({ kind: "editor", target: host, location: "/srv/" + name,
    file: { id: name, name, text: "", crlf: false } });
  let ws = connectFiles(workspace(true), host);
  const browser = ws.active;
  ws = openDocument(ws, file("one.sh"), true);
  const first = ws.active;
  assert.equal(fileEditor(ws, browser).expanded, true);
  ws = { ...ws, tree: resizeSplit(ws.tree, "", 0.33) };
  ws = toggleFileEditor(ws, browser);
  assert.equal(ws.tree, browser);
  assert.equal(ws.active, browser);
  assert.equal(fileEditor(ws, browser).expanded, false);
  ws = activate(ws, first);
  assert.equal(ws.tree.ratio, 0.33);
  ws = openDocument(activate(ws, browser), file("two.sh"), true);
  const second = ws.active;
  assert.equal(ws.tree.ratio, 0.33);
  assert.deepEqual([...measure(ws.tree).panes.keys()], [browser, second]);
  assert.equal(ws.tabs.filter(t => t.kind === "editor").length, 2);
  ws = openDocument(activate(ws, browser), file("one.sh"), true);
  assert.equal(ws.active, first);
  assert.equal(ws.tabs.filter(t => t.kind === "editor").length, 2);
  assert.equal(fileEditor(ws, browser).editor.id, first);
  const custom = dock(ws, first, browser, "bottom");
  assert.equal(fileEditor(custom, browser), undefined);
  assert.equal(toggleFileEditor(custom, browser), custom);
  ws = closeTab(ws, first);
  assert.equal(ws.tree, browser);
  assert.equal(fileEditor(ws, browser), undefined);
  assert.ok(ws.tabs.some(t => t.id === second));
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

test("quoted paths accept spaces and line numbers, unknown directories fall back to browsing", () => {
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
    "/etc/file.exe",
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

test("single-directory listings keep the command's own base, line and file name", () => {
  const file = { path: "站点.conf", line: 18 };
  const base = { session: 7, directory: 3 };
  const at = (command, dir = base) => resolveInDirectory(file, dir, command);
  assert.deepEqual(at("ls -la"), { ...file, base });
  assert.deepEqual(at("ls -l ./conf.d/"), { ...file, path: "conf.d/站点.conf", base });
  assert.equal(at("ll /etc/nginx/", "/root").path, "/etc/nginx/站点.conf");
  assert.equal(at("ls '/srv/站点 1'", "/").path, "/srv/站点 1/站点.conf");
  assert.equal(at("cd /opt/app && ls -la config", "/etc").path, "/opt/app/config/站点.conf");
  assert.equal(at("ls -l *.conf", "/etc").path, "/etc/站点.conf");
  assert.equal(at("ls ~/web").path, "~/web/站点.conf");
  assert.equal(at("ls ./站点.conf", "/").path, "/站点.conf");
  assert.equal(at("ls", "~").path, "~/站点.conf");
  for (const command of ["ls /etc /srv", "ls ../", "ls $(pwd)", "ll /foo && ls /other", "ls foo/*"]) {
    assert.deepEqual(at(command), file);
  }
  const paths = documentPaths('./site/app.yaml:5 ~/doc/readme.md "版本 1.md" ../a.ini https://example.com/foo.txt', true);
  assert.deepEqual(paths.map(({ path }) => path), ["site/app.yaml", "~/doc/readme.md", "版本 1.md"]);
  assert.equal(resolveInDirectory(paths[0], "/usr").line, 5);
  assert.equal(resolveInDirectory(paths[1], "/usr").path, "~/doc/readme.md");
  const calls = [];
  const host = { id: "saved", revision: "v2" };
  openPath((...args) => calls.push(args), host, at("ls"), true);
  assert.deepEqual(calls, [[{ op: "shell", host, ...base, path: file.path }, { line: 18, beside: true }]]);
});

test("plain SSH reads visible prompt context and never substitutes another row's directory", () => {
  const lines = [
    "root@web:/etc/nginx# ls", "nginx.conf",
    "[root@host ~]# ll", "nginx.conf",
    "[root@host ~]# cd /opt/nginx", "[root@host nginx]# ls", "nginx.conf",
    "$ pwd", "/srv/项目 一", "$ ls", "nginx.conf",
    "$ ls /opt/app", "nginx.conf",
    "user@host:/hidden$ ls", "nginx.conf",
    "$ ls", "nginx.conf",
  ];
  const handlers = new Map();
  let line = 0;
  const term = {
    cols: 40,
    registerMarker: () => ({ line, dispose() { this.isDisposed = true; } }),
    parser: { registerOscHandler(n, cb) {
      handlers.set(n, cb);
      return { dispose() { handlers.delete(n); } };
    } },
    buffer: { active: { type: "normal", getLine(y) {
      return { getCell: (x) => ({ isInvisible: () => y === 13 && x === 12 }), translateToString: () => lines[y] };
    } } },
  };
  const tracker = shellDirectories(term, 25, "tag", true);
  const at = (y) => tracker.resolve({ path: "nginx.conf", line: 4, range: { start: { y: y + 1 } } });
  assert.equal(at(1).path, "/etc/nginx/nginx.conf");
  assert.equal(at(3).path, "~/nginx.conf");
  assert.equal(at(6).path, "/opt/nginx/nginx.conf");
  assert.equal(at(10).path, "/srv/项目 一/nginx.conf");
  assert.equal(at(12).path, "/opt/app/nginx.conf");
  assert.equal(at(14).path, "nginx.conf");
  assert.equal(at(16).path, "nginx.conf");
  line = 15;
  handlers.get(7)("file://ignored/srv/dir%201");
  assert.equal(at(16).path, "/srv/dir 1/nginx.conf");
  handlers.get(7)("file://ignored/%ZZ");
  assert.equal(at(16).path, "nginx.conf");
  handlers.get(634)("other;11");
  assert.equal(at(16).base, undefined);
  handlers.get(634)("tag;8");
  line = 17;
  handlers.get(634)("tag;9");
  assert.deepEqual(at(16).base, { session: 25, directory: 8 });
  assert.equal(at(1).path, "/etc/nginx/nginx.conf");
  tracker.dispose();
  assert.equal(handlers.size, 0);
});

test("shell paths keep an expanded or escaped filename together even beside a shorter script", () => {
  for (const [printed, path] of [
    ["deploy prod.sh", "deploy prod.sh"],
    ["部署 脚本.sh", "部署 脚本.sh"],
    ["deploy stage prod.sh", "deploy stage prod.sh"],
    ["./deploy prod.sh", "deploy prod.sh"],
    ["./测试 站点/发布 脚本.sh", "测试 站点/发布 脚本.sh"],
    ["/tmp/部署 生产.sh", "/tmp/部署 生产.sh"],
    [String.raw`./deploy\ prod.sh`, "deploy prod.sh"],
    [String.raw`build\ dir/deploy\ qa.sh`, "build dir/deploy qa.sh"],
    ["~/test 2/应用.sh", "~/test 2/应用.sh"],
  ]) {
    assert.deepEqual(documentPaths("  " + printed + ":21  ", true), [{path,index:2,text:printed+":21",line:21}]);
  }
  assert.deepEqual(documentPaths("../deploy prod.sh", true), []);
  const listing = "-rwxr-xr-x  1 operator staff  582 Dec 22 09:01 ";
  assert.deepEqual(documentPaths(listing + "deploy prod.sh*", true),
    [{path:"deploy prod.sh", line:1, text:"deploy prod.sh", index:listing.length}]);
  assert.deepEqual(documentPaths("app.sh  部署 测试.sh   ./prod.sh",true).map(p=>p.path),
    ["app.sh","部署 测试.sh","prod.sh"]);
  assert.deepEqual(documentPaths("./qa prod.sh  ./prod.sh", true).map(p=>p.path), ["qa prod.sh","prod.sh"]);
  const lines = ["./deploy", " prod.sh"].map((text,i)=>({isWrapped:i===1,getCell:x=>({
    getWidth:()=>1,isInvisible:()=>false,getChars:()=>text[x],
  })}));
  const term={cols:8,buffer:{active:{type:"normal",getLine:i=>lines[i]}},modes:{mouseTrackingMode:"none"}};
  assert.deepEqual(documentLinks(term,2),[{path:"deploy prod.sh",text:"./deploy prod.sh",line:1,
    range:{start:{x:1,y:1},end:{x:8,y:2}}}]);
});
