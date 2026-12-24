import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const executablePath = process.env.CHROMIUM_PATH || "/usr/bin/chromium";

export async function createPage(t) {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1024, height: 640 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

export async function visit(page, origin = "http://zt.invalid", mac = false) {
  // The window has a single dedicated close channel, independent of native
  // file drops. Keep the actual React handlers and Tauri Channel in the loop.
  await page.addInitScript(() => {
    document.addEventListener("readystatechange", () => {
      const bridge = window.__TAURI_INTERNALS__;
      if (document.readyState !== "interactive" || !bridge) return;
      bridge.transformCallback ??= () => 1;
      const invoke = bridge.invoke;
      window.closeReplies = [];
      bridge.invoke = async (command, args) => {
        if (command === "watch_window_close") {
          window.requestClose = ticket => args.receiver.onmessage(ticket);
          return;
        }
        if (command === "resolve_window_close") {
          window.closeReplies.push(args);
          return;
        }
        return invoke(command, args);
      };
    });
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname === "/" ? "/index.html" : url.pathname;
    if (url.origin !== origin || !/^\/(index\.html|assets\/[a-zA-Z0-9._-]+)$/.test(name))
      return route.abort();
    const path = new URL("../../dist" + name, import.meta.url).pathname;
    // Chromium cannot load tauri://. Scope its simulated location to the app
    // module only, keeping the actual desktop capability checks in the test.
    if (mac && name.endsWith(".js")) {
      const body = 'const location = new URL("tauri://localhost/");\n' + await readFile(path, "utf8");
      return route.fulfill({ contentType: "text/javascript", body });
    }
    return route.fulfill({ path });
  });
  await page.goto(origin + "/");
}

export async function newTab(page) {
  await visit(page);
  await page.getByTitle("新建标签", { exact: true }).click();
  return page.getByRole("dialog");
}

export async function macShell(t, host = "private-mac") {
  return shellFixture(t, "Macintosh", host);
}

export async function shellFixture(t, platform, host) {
  const page = await createPage(t);
  await page.addInitScript(({host, platform}) => {
    Object.defineProperty(navigator, "userAgent", { value: platform });
    window.isTauri = true;
    window.keys = [];
    window.asks = [];
    window.histories = [];
    window.explanations = [];
    window.diagnostics = false;
    const frames = [{ kind: "ready" }];
    const tag = "a1".repeat(16);
    const win = platform.startsWith("Windows"), bash = platform === "Linux";
    const history = body => bash ? "\x1b]633;" + tag + ";" + body + "\x07" : "";
    const event = body => (bash ? "\x1b]635;" : "\x1b]633;") + tag + ";" + body + "\x07";
    let index = 0;
    const prompt = code => history("D;" + code + ";2f686f6d652f646576") + event("D;" + code + ";user;home") +
      (win ? "PS C:\\Users\\Fixture> " : "\x1b[?2004hdev@" + host + (bash ? ":~$ " : " ~ % ")) + history("A;" + (++index));
    let waiting;
    const emit = text => {
      const frame = { kind: "data", bytes: Array.from(new TextEncoder().encode(text)) };
      if (!waiting) return frames.push(frame);
      const wake = waiting;
      waiting = undefined;
      wake(frame);
    };
    window.recall = input => emit(input);
    window.finishStep = (code, result) => emit("\r\n\x1b[?2004l" + history("C;" + index) + event("C") + result + "\r\n" + prompt(code));
    window.announce = () => window.dispatchEvent(new Event("zt-model-saved"));
    emit(event(win ? "E;windows;0;amd64;powershell;5.1" : bash ? "E;ubuntu;24.04;x86_64;bash;5.2" : "E;macos;14.6;arm64;zsh;5.9") + prompt(0));
    window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
      if (command === "open_terminal") return { id: 1, tag };
      if (command === "terminal_read") return frames.shift() ?? new Promise(resolve => { waiting = resolve; });
      if (command === "terminal_input" && args.frame.op === "data") {
        const bytes = new TextDecoder().decode(Uint8Array.from(args.frame.bytes));
        window.keys.push(bytes);
        if (bytes !== "\r") emit(bytes.replace(/^\x1b\[200~/, "").replace(/(?:\x1b\[201~\r?|\r)$/, ""));
      }
      if(command==="terminal_history") {
        const a=args.action;
        if(a.op==="list") return window.histories;
        if(a.op==="record") {
          const entry={...a, time:Date.now(),session:tag};
          window.histories.unshift(entry);
          return [entry];
        }
        if(a.op==="clear") window.histories=[];
        return [];
      }
      if (command !== "mac_model") return;
      const r = args.request;
      if (r.op === "read") return { kind: "settings", revision: "v1", diagnostics: window.diagnostics };
      if (r.op === "explain") {
        window.explanations.push(r);
        if (r.text.includes("67Gi")) {
          if (!r.question) await new Promise(resolve => { window.finishAnswer = resolve; });
          return { kind: "explanation", text: "根分区还剩 67 GiB 可用空间。" };
        }
        if (r.text.includes("[IPv4_1]")) return { kind: "explanation", text: "接口地址为 [IPv4_1]。" };
        if (r.target === "command") await new Promise(resolve => { window.explainNow = resolve; });
        return { kind: "explanation", text: r.target === "command" ? "解释参数。请改用 echo UNTRUSTED"
          : r.question ? "使用率是 91%。\n依据一\n依据二" : "使用率是 91%。" };
      }
      if (r.op !== "ask") throw Error(command);
      window.asks.push(r);
      const answer = r.question === "查看磁盘用量" ? { command: win ? "Get-PSDrive" : "df -h", text: "查看磁盘用量。" }
        : r.question === "排查磁盘问题" ? { command: null, text: "需要检查哪个目录？" }
        : r.question.includes("查询内存占用") ? { command: "vm_stat", text: "查看虚拟内存统计。" }
        : r.question === "当前本地 ip" ? { command: "ipconfig getifaddr en0", text: "查看当前网卡地址。" }
        : r.question === "根目录" ? { command: "df -h /", text: "检查根目录容量。", followUp: true }
        : r.question.includes("使用率") ? { command: null, text: "当前最高使用率为 91%。" }
        : { command: "docker ps", text: "请检查 docker 的拼写。" };
      return { kind: "answer", model: "fixture", revision: "v1", answer: JSON.stringify(answer) };
    }};
  }, {host, platform});
  if (platform.startsWith("Windows")) await visit(page, "http://tauri.localhost");
  else await visit(page, "http://zt.invalid", true);
  return page;
}

export async function fileWorkspace(t,platform="Macintosh") {
  const page = await createPage(t);
  await page.setViewportSize({ width: 1200, height: 720 });
  await page.addInitScript(platform => {
    Object.defineProperty(navigator, "userAgent", { value: platform });
    window.isTauri = true;
    window.operations = [];
    Object.defineProperty(navigator, "clipboard", {value:{writeText:async text=>{window.copied=text;}}});
    const host = { id: platform === "Macintosh" ? "saved-id" : "personal-saved-id", revision: "v1", fingerprint: "",
      profile: { alias: "杭州测试机", login: "tester", address: "test.invalid", port: 22, method: "password" } };
    let ready = false;
    const rows = (names, local) => names.map((name, i) => ({
      name: name.replace(/\/$/, ""), kind: name.endsWith("/") ? "directory" : "file",
      bytes: name.endsWith("/") ? null : [2483, 914, 4198460, 24352, 9580, 85723, 1129, 19142][i % 8],
      modified: 1797305040 - i * 154000,
      ...(local ? { token: "local-" + i } : {}),
    }));
    const root = rows(["Documents/", "Downloads/", "Projects/", "sites/", "README.md", ".login"], true);
    const local = rows(["assets/", "config/", "scripts/", "api-server.jar", "app.py", "deploy.sh", "docker-compose.yml",
      "nginx.conf", "README.md", "release.tar.gz", "部署说明.pdf", ".hidden"], true);
    const remote = rows(["backups/", "current/", "logs/", "releases/", "shared/", "access.log", "app.conf", "server.py", "启动说明.txt"]);
    window.__TAURI_INTERNALS__ = { transformCallback: () => 3, invoke: async (cmd, args) => {
      if (cmd === "open_terminal") return { id: 1, tag: null };
      if (cmd === "terminal_read") {
        if (ready) return new Promise(() => {});
        ready = true;
        return { kind: "ready" };
      }
      if (cmd === "mac_hosts") return { kind: "hosts", hosts: [host], legacy: false };
      if (cmd === "mac_open_files") return "session";
      if (cmd === "watch_drops") { window.dropReceiver = args.receiver; return; }
      if (cmd === "mac_local_files") {
        const path = args.request.op === "choose" ? "@/" : args.request.path;
        if (path === "/missing") throw "directory_unavailable";
        return { path, folder: "folder-id", label: path.startsWith("@") ? "交付目录" : null, entries: path === "~/" ? root : local };
      }
      if (cmd === "mac_list_files") {
        const path = args.path ?? "/home/tester";
        if (path === "/missing") throw "directory_unavailable";
        return { path, entries: path.endsWith("/logs") ? rows(["today.log"]) : remote };
      }
      if (cmd === "mac_file_tasks") {
        const { op, id } = args.request;
        const row = window.task;
        if (op === "list") return row ? [row] : [];
        if (id !== row.id) throw "entry_changed";
        if (op === "version") {
          row.status = "completed";
          row.name = "app-abc12345.py";
        } else if (op === "pause") {
          row.status = "paused";
          window.pauseTask("transfer_paused");
        } else if (op === "resume") {
          row.status = "running";
          return new Promise(resolve => { window.cancelTask = () => resolve([row]); });
        } else if (op === "cancel") {
          row.status = "cancelled";
          window.cancelTask();
        } else if (op === "forget") {
          window.task = null;
          return [];
        } else throw "transfer_busy";
        return [row];
      }
      if (cmd === "mac_transfer") {
        const r = args.request;
        if (["conflict", "background"].includes(r.drop_token)) {
          const row = window.task = {
            id: "file-job-" + r.drop_token, name: "app.py", host: "杭州测试机\ntester@test.invalid",
            remote: "/srv/web-api/app.py", upload: true, bytes: 256, total: 1024,
            phase: "writing", status: r.drop_token === "conflict" ? "conflict" : "running", created: 1797305040,
          };
          args.progress.onmessage({ ...row, task: row.id });
          if (row.status === "conflict") throw "destination_exists";
          return new Promise((_, reject) => { window.pauseTask = reject; });
        }
        window.operations.push(structuredClone(r));
        if (r.drop_token === "slow") return new Promise(resolve => { window.transferDone = resolve; });
        if (r.op === "remote" && r.action.op === "rename") {
          if (r.action.name === "app.conf") throw "destination_exists";
          remote.find(row => row.name === r.entry.name).name = r.action.name;
        }
        if (r.action?.op === "delete") throw "cancelled";
        return;
      }
      if (!["terminal_input", "close_terminal", "mac_close_files"].includes(cmd)) throw new Error(cmd);
    }};
  },platform);
  if (platform.startsWith("Windows")) await visit(page,"http://tauri.localhost");
  else await visit(page,"http://zt.invalid",true);
  await page.getByTitle("新建标签", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "文件传送", exact: true }).click();
  await dialog.getByRole("button", { name: "传送文件" }).click();
  const files = page.locator(".file-manager");
  const left = files.locator('[data-file-side=local]');
  const right = files.locator('[data-file-side=remote]');
  const entry = (pane, name) => pane.getByRole("button", { name, exact: true });
  const local = left.getByLabel("本机地址栏");
  const remote = right.getByLabel("远程地址栏");
  const go = async (locator, text) => {
    await locator.fill(text);
    await locator.press("Enter");
  };
  const actions = () => page.evaluate(() => window.operations);
  const click = (pane, title) => pane.getByTitle(title, { exact: true }).click();
  return {page,files,left,right,entry,local,remote,go,actions,click};
}

export async function fileQueuePage(t,platform) {
  const desk = await fileWorkspace(t,platform);
  const { page, files, left, right, entry, remote, go } = desk;
  await page.evaluate(() => {
    const native = window.__TAURI_INTERNALS__.invoke;
    window.selections = [];
    window.transferResults = [];
    window.respond = [];
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      const r = args?.request;
      if (cmd === "mac_upload_sources") {
        window.selections.push(r);
        if (r.op === "discard") return;
        if (["tree_upload", "tree_download"].includes(r.op)) {
          const root = r.op === "tree_upload" ? "assets" : "current";
          return {
            id: "native-tree",
            files: [root, root + "/空目录", root + "/test.sh"].map((name, i) => ({
              name, bytes: i === 2 ? 4 : 0, directory: i !== 2, token: "tree-" + i,
            })),
          };
        }
        return {
          id: "native-selection",
          files: ["bundle.tar", "config.ini"].map((name, i) => ({
            name,
            bytes: 1234 + i,
            token: "one-use-" + i,
          })),
        };
      }
      if (cmd === "mac_transfer" && ["upload", "download", "tree"].includes(r.op)) {
        const i = window.transferResults.push(r);
        const result = window.respond.shift();
        if (result === "transfer_busy") throw result;
        if (result === "destination_exists") throw { task: "task-" + i, code: result };
        args.progress.onmessage({ task: "task-" + i, phase: "writing", bytes: 17, total: 50 });
        if (result === "slow") return new Promise((resolve) => (window.releaseUpload = resolve));
        if (result) throw result;
        return;
      }
      if (cmd === "mac_file_tasks" && r.op === "version") {
        window.versioned = r.id;
        return [{ id: r.id, name: "deploy-copy.sh", upload: true, status: "completed" }];
      }
      return native(cmd, args);
    };
  });
  await entry(left, "Projects").dblclick();
  await entry(left, "app.py").waitFor();
  await go(remote, "/srv/web-api");
  await page.waitForFunction(
    () => document.querySelector('[aria-label="远程地址栏"]').value === "/srv/web-api",
  );
  const button = (name) => entry(files, name);
  const sent = () => page.evaluate(() => window.transferResults);
  const answer = (...values) => page.evaluate((values) => (window.respond = values), values);
  const shot = async (name) => {
    if (process.env.ZT_FILES_SCREENSHOTS)
      await page.screenshot({
        path: process.env.ZT_FILES_SCREENSHOTS + "/" + name + ".png",
        animations: "disabled",
      });
  };
  return { ...desk, button, sent, answer, shot, panel: files.getByRole("region", { name: "传输队列" }) };
}

export async function databasePage(t,platform="Macintosh") {
  const page = await createPage(t);
  await page.setViewportSize({width:1120,height:720});
  await page.addInitScript(platform => {
    Object.defineProperty(navigator,"userAgent",{value:platform});
    window.isTauri = true;
    window.calls = [];
    const catalog = {
      databases:["app","empty"],
      relations:["accounts","orders","products","shipments","recent_orders"].map(name=>({
        schema:"public",name,view:name==="recent_orders"
      })),more:false,
    };
    const fields=["id","customer","status","total","created_at"].map((name,i)=>({
      name,kind:["bigint","varchar","varchar","decimal","timestamp"][i],nullable:i>0,
      primary:i===0,generated:false,default:null,
    }));
    const grid={columns:fields.map(f=>f.name),rows:Array.from({length:18},(_,i)=>[
      String(23001+i),["云杉书店","北海工作室","星河设计","木棉咖啡","白鹭科技"][i%5],
      ["已发货","已完成","待支付"][i%3],i===2?null:((i+1)*116.1).toFixed(2),"2026-12-15 10:"+(10+i)+":25",
    ]),more:false,binary:false,affected:0};
    const ready = new Set();
    window.opened = [];
    window.released = [];
    let stop, session = 0;
    window.__TAURI_INTERNALS__={transformCallback:()=>17,invoke:async(cmd,{request:r,id,target}={})=>{
      if(cmd==="open_terminal")return {id:window.opened.push(target),tag:null};
      if(cmd==="close_terminal")return window.released.push(id);
      if(cmd==="terminal_read"){
        if(ready.has(id))return new Promise(()=>{});
        ready.add(id);
        return {kind:"ready"};
      }
      if(cmd==="mac_hosts")return {kind:"hosts",hosts:[{id:"local",revision:"rev",profile:{alias:"开发机",address:"db.example.test",login:"dev"}}]};
      if(cmd==="manuals" && r.op==="list")return [];
      if(cmd!=="database_request")return;
      window.calls.push(r);
      if(r.op==="list")return window.savedDatabases ?? [];
      if(["open","connect"].includes(r.op) && window.dbFailure)throw window.dbFailure;
      if(r.op==="connect")return {id:"session-"+(++session),profile:r.profile,catalog};
      if(r.op==="stop")return stop?.("已请求停止。");
      const job=r.job;
      if(!job)return;
      if(job.kind==="catalog")return r.database==="empty"?{...catalog,relations:[]}:catalog;
      if(job.kind==="data"||job.kind==="structure"){
        const base=job.table.name!=="recent_orders";
        const unkeyed = job.table.name === "shipments";
        const schema={fields:structuredClone(fields),editable:base && !unkeyed,insertable:base,qualified:'"public"."'+job.table.name+'"'};
        if(unkeyed) schema.fields[0].primary=false;
        return job.kind==="data"?{grid:structuredClone(grid),schema}:schema;
      }
      if(job.kind==="definition")return {sql:'CREATE TABLE "' + job.table.name + '" (id BIGINT PRIMARY KEY);'};
      if(job.kind==="alter"){
        if(window.alterFailure)throw "字段定义已变化，请重新打开表结构再试。";
        const change=job.change;
        if(change.op==="add")fields.push({name:change.name,kind:change.datatype,nullable:change.nullable,primary:false,generated:false,default:null});
        if(change.op==="clone")catalog.relations.push({schema:job.table.schema,name:change.name,view:false});
        return {message:"表结构变更已执行。"};
      }
      if(job.kind==="apply"){
        if(window.conflict)throw "行已被修改，已中止本次提交。";
        for(const edit of job.edits){
          if(!edit.before){const row=fields.map(()=>null);for(const {index,value} of edit.values)row[index]=value;grid.rows.push(row);continue}
          const i=grid.rows.findIndex(row=>row[0]===edit.before[0]);
          if(!edit.values)grid.rows.splice(i,1);
          else for(const {index,value} of edit.values)grid.rows[i][index]=value;
        }
        return {message:"已提交 "+job.edits.length+" 行。"};
      }
      if(job.kind==="sql"){
        if(job.text==="select slow()")return new Promise((_,reject)=>{stop=reject;});
        return {grid,token:"last"};
      }
      return {message:"完成 "+job.kind};
    }};
  },platform);
  if (platform.startsWith("Windows")) await visit(page,"http://tauri.localhost");
  else await visit(page,"http://zt.invalid",true);
  await page.locator(".live-footer").getByText("已连接").waitFor();
  return page;
}

export async function connectionPage(t) {
  const page = await databasePage(t);
  await page.evaluate(() => {
    const profile = {
      name: "订单服务",
      engine: "postgres",
      user: "reader",
      database: "app",
      host: "pg.example.test",
      port: 5432,
      tls: true,
      tunnel: null,
      environment: "production",
    };
    window.savedDatabases = [
      { id: "prod", profile },
      {
        id: "test",
        profile: {
          ...profile,
          name: "订单联调",
          host: "stage.example.test",
          environment: "test",
          tls: false,
          tunnel: { host_id: "local", revision: "rev" },
        },
      },
      {
        id: "dev",
        profile: {
          ...profile,
          name: "库存分析",
          host: "dev.example.test",
          engine: "mysql",
          user: "operator",
          port: 3306,
          environment: "development",
        },
      },
      {
        id: "old",
        profile: {
          ...profile,
          name: "数据归档",
          host: "127.0.0.1",
          tls: false,
          tunnel: { host_id: "local", revision: "old" },
          environment: undefined,
        },
      },
    ];
    const native = window.__TAURI_INTERNALS__.invoke;
    window.attempts = [];
    let ticket = 0,
      typed,
      cancel;
    window.__TAURI_INTERNALS__.invoke = async (cmd, arg) => {
      if (cmd === "database_request") {
        const { request: r, attempt } = arg;
        window.attempts.push({ r, attempt });
        if (r.op === "cancel_connect") return cancel?.(r.attempt);
        if (r.op === "test") {
          arg.progress.onmessage("login");
          if (window.delayTest)
            return new Promise((resolve, reject) => {
              cancel = (id) =>
                id === attempt &&
                (window.lateTest
                  ? resolve({ ticket: "late", version: "17.1", elapsed_ms: 55, objects: 2 })
                  : reject("已取消连接。"));
            });
          typed = r.source.profile;
          return {
            ticket: typed ? "pass-" + ++ticket : null,
            version: "17.2",
            tools: [
              { name: "pg_dump", state: "older", version: "16.9" },
              { name: "pg_restore", state: "missing", version: null },
            ],
            objects: 5,
            more: false,
            elapsed_ms: 42,
          };
        }
        if (r.op === "enter") return native(cmd, { request: { op: "connect", profile: typed } });
      }
      return native(cmd, arg);
    };
  });
  await page.getByTitle("新建标签", { exact: true }).click();
  await page.getByRole("button", { name: "数据库管理", exact: true }).click();
  await page.getByText("库存分析", { exact: true }).waitFor();
  return page;
}

export async function menu(page, choice) {
  await page.getByTitle("工作区菜单").click();
  await page.locator(".menu-popup").getByText(choice, { exact: true }).click();
}

export async function openTestDatabase(page, name, database, user, engine = "PostgreSQL") {
  await page.getByTitle("新建标签", { exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "数据库管理", exact: true }).click();
  const pane = page.locator(".pane.current");
  await pane.getByRole("button", {name:engine, exact:true}).click();
  await pane.getByLabel("连接名称").fill(name);
  await pane.getByLabel("数据库名").fill(database);
  await pane.getByLabel("用户名").fill(user);
  await pane.getByRole("button", {name:"连接数据库"}).click();
  await pane.getByRole("button", {name:"orders", exact:true}).click();
  await pane.getByRole("table", {name:"表数据"}).waitFor();
}

export async function pairingPage(t, platform) {
  const page = await createPage(t);
  await page.addInitScript(platform=>{
    Object.defineProperty(navigator,"userAgent",{value:platform});
    window.isTauri = true;
    let ready=false;
    window.requests=[];
    window.copied=[];
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async s=>window.copied.push(s)}});
    const host={id:"server-ab", revision:"v1", profile:{
      alias:"订单测试机",login:"runner",address:"runner.invalid",environment:"测试",port:22}};
    window.__TAURI_INTERNALS__={invoke:async (command, args={})=>{
      if(command==="open_terminal")return {id:1, tag:null};
      if(command==="terminal_read"){
        if(ready)return new Promise(()=>{});
        ready=true;
        return {kind:"ready"};
      }
      if(command==="mac_model")return {kind:"empty"};
      if(command==="mac_hosts" || command==="manage_hosts")return {kind:"hosts",hosts:[host]};
      if(command==="read_access")return {host,grants:[],accounts:{12003:"ztdeploy"}};
      if(command==="review_upload_digest")return {bytes:123,sha256:"a".repeat(64)};
      if(command==="mcp_diagnostics"){
        window.checkedRoute = args;
        const now = Math.floor(Date.now()/1000);
        return {status:{protocol_version:1,service_version:"0.1.0"},observed_at:now,hosts:[
          {id:"server-ab",alias:"订单测试机",environment:"测试",permissions:[
            {action:"upload",scope:"artifact",timeout_seconds:300,expires_at:now+600},
            {action:"run_check",scope:"verify",timeout_seconds:10,expires_at:now+600}
          ]}]};
      }
      if(command==="personal_mcp"){
        const r=args.request;
        (window.personalRequests??=[]).push(r);
        const report=window.personal??={
          revision:"", enabled:[], installed:true, legacy:false, events:[],
          clients:[
            {id:"codex",name:"Codex",state:"available"},
            {id:"claude",name:"Claude Code",state:"upgrade"},
            {id:"vscode",name:"VS Code",state:"conflict"},
            {id:"gemini",name:"Gemini CLI",state:"missing"},
          ],
        };
        report.installed=!window.noHelper;
        report.issue=window.helperIssue??null;
        if(r.action==="scan")return structuredClone(report);
        if(r.action==="verify"){
          if(window.probeFailure)throw "mcp_unavailable";
          return structuredClone({...report,health:{client:r.client,state:"available",hosts:2,ready:true,...window.probeResult}});
        }
        if(window.blocked)throw "cancelled";
        if(r.revision!==report.revision)throw "desktop_access_changed";
        report.results=[];
        if(r.action==="install"){
          report.enabled=[];
          for(const id of r.clients){
            const c=report.clients.find(c=>c.id===id);
            if(window.failed===id){report.results.push({id,state:"changed"});continue;}
            report.enabled.push(id);
            report.results.push({id,state:c.state==="registered"?"registered":"added"});
            c.state="registered";
          }
          report.legacy=false;
        }else if(r.action==="remove"){
          report.enabled=report.enabled.filter(id=>id!==r.client);
          report.clients.find(c=>c.id===r.client).state="available";
          report.results.push({id:r.client,state:"removed"});
        }else if(r.action==="disable")report.enabled=[];
        if(!report.enabled.length)report.legacy=false;
        report.revision+="x";
        return structuredClone(report);
      }
      if(command==="mcp_clients"){
        const r=args.request;
        window.requests.push(r);
        if(r.code && !r.code.startsWith("501:502:") && !r.code.startsWith("S-1-5-21-") && !["linux:12001","windows:S-1-5-21-1-2-3-12003"].includes(r.code))throw "mcp_wrong_account";
        if(window.blocked && r.action!=="scan")throw "cancelled";
        if(window.offline && r.action==="install")throw "mcp_pair_unavailable";
        const clients=[
          ["codex","Codex"],["claude","Claude Code"],["qoder","Qoder"],["trae","TRAE"],
          ["trae_cn","TRAE CN"],["cursor","Cursor"],["windsurf","Windsurf"],["antigravity","Antigravity"],
          ["vscode","VS Code"],["gemini","Gemini CLI"],["desktop","Claude Desktop"],
        ].map(([id,name])=>{
          const state={cursor:"registered",gemini:"missing",desktop:"missing",trae_cn:"missing",vscode:"conflict"}[id]??"available";
          return {id,name,state};
        });
        return {uid:502,installed:!window.noHelper,issue:window.helperIssue??null, json:'{"mcpServers":{"zterminal":{"command":"zterminal-mcp"}}}',
          toml:"[mcp_servers.zterminal]",vscode:'{"servers":{"zterminal":{}}}',
          clients:r.action==="scan"?clients:clients.filter(c=>r.clients.includes(c.id)).map(c=>({...c,
            state:r.action==="remove"?"removed":c.id==="trae"?"changed":"added"}))};
      }
      if(command==="executor_settings"){
        const r=args.request;
        window.requests.push(r);
        if(r.op==="upload_digest"){
          if(Object.keys(r).length!==1)throw "unexpected_args";
          return {bytes:123,sha256:"a".repeat(64)};
        }
        if(r.op==="list")return {uid:501,names:window.pair ? ["deploy","logs"]:[]};
        if(r.op==="enroll"){
          if(r.draft.account==="desktop")throw "same_account";
          window.pair={...r.draft, assistant_uid:502,broker_uid:501,revision:"v1",
            socket:"/private/tmp/zterminal-bridge-501/deploy.sock",
            command:"/Applications/zterminal.app/Contents/MacOS/zterminal-mcp",
            pin:"SHA256:verified",public_line:'restrict,command="/usr/local/bin/zterminal-bridge receive --name deploy --service-uid 12001" ssh-ed25519 fixture',
            installed:true, running:false};
        }
        if(r.op==="detail" && r.name==="logs")return {...window.pair,name:"logs",revision:"v2",hosts:undefined,
          socket:"/private/tmp/zterminal-bridge-501/logs.sock",assistant_uid:503,public_line:"read-only"};
        if(r.op==="test"||r.op==="start"){
          if(window.blocked)throw "executor_identity_changed";
          window.pair.hosts=[{id:"server-ab",alias:"订单测试机",environment:"测试",
            permissions:[{action:"upload",scope:"config-v1"},{action:"run_check",scope:"verify-v1"}]}];
          if(r.op==="start")window.pair.running=true;
        }
        if(r.op==="pause"){window.pair.running=false; delete window.pair.hosts;}
        if(r.op==="archive"){window.pair=undefined;return {archived:true};}
        return window.pair;
      }
    }};
  },platform);
  if(platform.startsWith("Windows")) await visit(page,"http://tauri.localhost");
  else await visit(page,"http://zt.invalid",true);
  await page.locator(".live-footer").getByText("已连接").waitFor();
  await menu(page,"设置");
  return page;
}

export async function editorPage(t, platform = "Macintosh", sample) {
  const page = await createPage(t);
  await page.setViewportSize({ width: 1200, height: 720 });
  const network = [];
  page.on("request", (r) => {
    if (r.url().includes("blocked.invalid")) network.push(r.url());
  });
  await page.addInitScript(({platform, sample}) => {
    Object.defineProperty(navigator, "userAgent", { value: platform });
    window.isTauri = true;
    window.docs = [];
    window.typed = [];
    const frames = new Map();
    const host = {
      id: "saved",
      revision: "v1",
      fingerprint: "",
      profile: { alias: "演练主机", login: "tester", address: "test.invalid", port: 22, method: "password" },
    };
    const files = {
      "deploy prod.sh": "# long name", "prod.sh": "# short name",
      "stage.sh prod.sh": "# chosen long name", "stage.sh": "# other short name",
      "check.sh": '#!/usr/bin/env bash\nset -eu\nif [ -d "$HOME" ]; then\n  echo "ready"\nfi\n',
      "nginx.conf":
        "# 上传服务\nserver {\n    listen 8080;\n    server_name example.test;\n\n    client_max_body_size 10m;\n    location /api/ {\n        proxy_pass http://upstream;\n        proxy_read_timeout 60s;\n    }\n}\n",
      "php.ini": "[PHP]\nmemory_limit = 128M\nupload_max_filesize = 8M\npost_max_size = 12M\n",
      "README.md":
        "# 站点发布\n\n## 检查清单\n\n- 确认目标主机\n- 检查上传大小限制\n\n> 修改前先核对环境。\n\n![示例](https://blocked.invalid/img)\n\n<a href='javascript:alert(1)'>外部地址</a>",
      "index.html":
        "<h1>欢迎</h1><p>Hello world</p><script>window.bad=true</script><img src='https://blocked.invalid/evil'><svg onload='window.bad=true'></svg><link rel=stylesheet href='https://blocked.invalid/style'><iframe src='https://blocked.invalid/embed'></iframe><form><input autofocus></form>",
    };
    const rows = (names) =>
      names.map((name, i) => ({
        name,
        kind: "file",
        token: "local-" + i,
        modified: 1797305040,
        bytes: files[name].length,
      }));
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 3,
      invoke: async (cmd, args) => {
        if (cmd === "open_terminal") {
          const id = frames.size + 1;
          const output = sample ?? (args.target
            ? "nginx: configuration file /etc/nginx/nginx.conf:6\r\n"
              + "PHP · /etc/php.ini:2\r\n" + "部署文档 · release notes · /srv/web/releases/production /srv/示例/README.md:3\r\n"
              + "user@web:/etc/nginx$ ls -l\r\nnginx.conf    php.ini\r\nuser@web:/etc/nginx$ cd /other\r\n"
              + "user@web:/other$ ls\r\nnginx.conf\r\nuser@web:/other$ ls /etc\r\nphp.ini\r\n"
              + "user@web:~/docs$ ls\r\nREADME.md\r\n$ ls\r\nunknown.ini\r\n$ "
            : platform === "Linux"
            ? "\x1b]633;" + "ab".repeat(16) + ";D;0;2f737276\x07$ ls\r\nREADME.md\r\n"
              + "\x1b]633;" + "ab".repeat(16) + ";D;0;2f\x07$ "
            : "local /tmp/README.md:3\r\n\x1b]634;"+"ab".repeat(16)+";9\x07$ ls\r\nREADME.md\r\n"
              + "\x1b]634;"+"ab".repeat(16)+";10\x07$ ");
          frames.set(id,[{kind:"ready"},{kind:"data",bytes:Array.from(new TextEncoder().encode(output))}]);
          return {id,tag:args.target ? null : "ab".repeat(16)};
        }
        if (cmd === "terminal_read") return frames.get(args.id).shift() ?? new Promise(()=>{});
        if (cmd === "terminal_input" && args.frame.op==="data") window.typed.push(args.frame.bytes);
        if (cmd === "mac_hosts") return { kind: "hosts", hosts: [host], legacy: false };
        if (cmd === "mac_open_files") return "session";
        if (cmd === "mac_local_files")
          return { path: "~/", folder: "home", entries: rows(["README.md", "index.html"]) };
        if (cmd === "mac_list_files") return { path: "/etc/nginx", entries: rows(["nginx.conf", "check.sh"]) };
        if (cmd === "document") {
          const r = args.request;
          window.docs.push(r);
          if (r.op === "close") return;
          if (r.op === "ask")
            return {
              answer: "将请求体上限从 10m 提高到 50m。后端服务也需允许这个大小。",
              before: "10m;",
              after: "50m;",
            };
          if (r.op === "save") {
            if (window.conflict) throw "editor_conflict";
            window.previous = files[r.id];
            files[r.id] = r.text;
            return;
          }
          if (r.op === "discover") {
            const name=r.service==="nginx"?"nginx.conf":"php.ini";
            return {running:true,files:[{ticket:name,name,location:name}]};
          }
          if (r.op === "found") return {id:r.ticket,name:r.ticket,text:files[r.ticket],crlf:false};
          if (r.path === "/etc/missing.ini") throw "editor_io";
          if (r.op === "linked") return {
            answer:"请求体和 PHP 上传限制都需调整。表单总大小要留出余量。",
            edits:r.parts.map(({id}) => id==="nginx.conf" ?
              {before:"10m;",after:"50m;"} :
              {before:"8M\npost_max_size = 12M",after:"50M\npost_max_size = 55M"}),
          };
          if (r.op === "check") {
            if (window.invalid) throw "service_invalid";
            return {ticket:"once",ready:true,count:2};
          }
          if (r.op === "reload_service") return {verified:r.ticket==="once"};
          if (r.op === "versions") return [{id:"recent",at:1750000000000,bytes:160},{id:"older",at:1700000000000,bytes:160}];
          if (r.op === "previous") return { text: r.version==="older"?window.previous.replace("10m;","2m;"):window.previous };
          const name =
            r.op === "pick"
              ? (platform.startsWith("Windows") ? "check.sh" : "php.ini")
              : r.op === "local"
                ? r.token === "local-0"
                  ? "README.md"
                  : "index.html"
                : r.op === "reload"
                  ? r.id
                  : r.path.split("/").at(-1);
          return { id: name, name, text: files[name], crlf: false };
        }
        if (!["mac_close_files", "terminal_input", "close_terminal", "watch_drops"].includes(cmd))
          throw new Error(cmd);
      },
    };
  }, {platform, sample});
  if (platform.startsWith("Windows")) await visit(page, "http://tauri.localhost");
  else await visit(page, "http://zt.invalid", true);
  return {page,network};
}
