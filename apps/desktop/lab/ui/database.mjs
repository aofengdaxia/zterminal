import assert from "node:assert/strict";
import { test } from "node:test";
import { databasePage, connectionPage, menu, openTestDatabase } from "./fixtures.mjs";

test("database edits test the selected profile, release stale logins and enter with an opaque ticket", async (t) => {
  const page = await connectionPage(t);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const item = (name) => page.getByRole("menuitem", { name, exact: true });
  const search = page.getByLabel("搜索连接");
  const draft = page.getByLabel("连接名称", {exact:true});
  await draft.fill("另一个数据库草稿");
  await search.fill("开发机 reader");
  assert.deepEqual(await page.locator(".db-profile strong").allTextContents(), ["订单联调"]);
  await search.fill("生产 reader");
  assert.equal(await page.locator(".db-profile").count(), 1);
  await button("连接 订单服务").click({ button: "right" });
  await item("测试连接").click();
  await button("打开此连接").waitFor();
  assert.deepEqual(await page.evaluate(() => window.attempts.at(-1).r), {
    op: "test",
    source: { kind: "saved", key: "prod" },
  });
  assert.equal(await draft.count(),0);
  assert.equal(await page.locator(".db-setup .primary").count(),1);
  assert.match(await page.locator(".db-target").innerText(), /reader@pg\.example\.test:5432/);
  await button("重新测试").click();
  await button("打开此连接").waitFor();
  assert.deepEqual(await page.evaluate(() => window.attempts.at(-1).r.source),{kind:"saved",key:"prod"});
  if (process.env.ZT_DB_SCREENSHOTS)
    await page.screenshot({path: process.env.ZT_DB_SCREENSHOTS+"/saved-test.png", animations:"disabled"});
  await button("返回表单").click();
  assert.equal(await draft.inputValue(),"另一个数据库草稿");
  await search.press("Escape");
  await button("订单服务 连接操作").click();
  await item("编辑连接").click();
  assert.equal(await page.getByRole("combobox",{name:"环境",exact:true}).inputValue(), "production");
  const port = page.getByLabel("端口", { exact: true });
  await port.fill("5454");
  await button("测试连接").click();
  await page.getByText(/测试成功 · PostgreSQL 17.2/).waitFor();
  await page.getByText(/备份 · pg_dump 16.9 · 版本低于服务器/).waitFor();
  await page.getByText(/恢复 · pg_restore\s+· 未找到/).waitFor();
  const { r, attempt } = await page.evaluate(() => window.attempts.at(-1));
  assert.match(attempt, /^[a-f0-9]{32}$/);
  assert.equal(r.source.replace, "prod");
  assert.equal(r.source.profile.port, 5454);
  assert(!("save" in r));
  if (process.env.ZT_DB_SCREENSHOTS)
    await page.screenshot({ path: process.env.ZT_DB_SCREENSHOTS + "/tested.png", animations: "disabled" });
  await page.getByLabel("用户名").fill("reader2");
  assert.equal(await page.locator(".db-test-ok").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.attempts.at(-1).r), { op: "release", ticket: "pass-1" });
  await button("测试连接").click();
  await page.getByText(/测试成功/).waitFor();
  await button("连接数据库").click();
  await page.locator(".db-live .db-env.production").getByText("生产").waitFor();
  assert.deepEqual(await page.evaluate(() => window.attempts.find(({ r }) => r.op === "enter").r), {
    op: "enter",
    ticket: "pass-2",
    save: true,
  });
  assert.equal(
    await page.evaluate(() => window.attempts.some(({ r }) => r.op === "release" && r.ticket === "pass-2")),
    false,
  );
});

test("database paste and cancel keep credentials out of IPC, preserve edits and ignore a late probe", async (t) => {
  const page = await connectionPage(t);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const host = page.getByLabel("服务器地址");
  const paste = async (value) =>
    host.evaluate((node, value) => {
      const data = new DataTransfer();
      data.setData("text/plain", value);
      node.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, value);
  await paste("mysql://u:sample-private@db.example.test/a");
  await page
    .getByRole("alert")
    .getByText(/请移除连接串/)
    .waitFor();
  assert.equal(await host.inputValue(), "127.0.0.1");
  await page.getByLabel("TLS 设置").selectOption("off");
  await paste("postgresql://dev@db.example.test:5442/app");
  await page.getByText(/已填入连接信息/).waitFor();
  assert.equal(await page.getByLabel("TLS 设置").inputValue(), "verify");
  assert.equal(await host.inputValue(), "db.example.test");
  assert.equal(await page.getByLabel("端口", { exact: true }).inputValue(), "5442");
  assert.equal(await page.getByLabel("用户名").inputValue(), "dev");
  await page.evaluate(() => {
    window.delayTest = true;
  });
  for (const late of [false, true]) {
    await page.evaluate((late) => {
      window.lateTest = late;
    }, late);
    await button("测试连接").click();
    assert(await host.isDisabled());
    await page.getByText("连接数据库并验证身份",{exact:true}).waitFor();
    await button("取消连接").click();
    await page.getByText("已取消连接。").waitFor();
    assert.equal(await page.locator(".db-test-ok").count(), 0);
    assert.equal(await host.inputValue(), "db.example.test");
  }
  assert.equal(await page.evaluate(() => JSON.stringify(window.attempts).includes("sample-private")), false);
  assert.deepEqual(await page.evaluate(() => window.attempts.at(-1).r), { op: "release", ticket: "late" });
  await page.setViewportSize({ width: 470, height: 695 });
  await button("已保存").click();
  if (process.env.ZT_DB_SCREENSHOTS)
    await page.screenshot({
      path: process.env.ZT_DB_SCREENSHOTS + "/saved-compact.png",
      animations: "disabled",
    });
  await button("数据归档 连接操作").click();
  await page.getByRole("menuitem", { name: "复制为新连接" }).click();
  await page.getByText(/原 SSH 主机已变更/).waitFor();
  assert(await button("连接数据库").isDisabled());
  await page.getByLabel("连接方式").selectOption("local");
  assert(await button("连接数据库").isEnabled());
  assert(!(await page.getByRole("checkbox").isChecked()));
  assert(await page.locator(".db-setup").evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
});

test("database TLS errors keep verification on and offer CA or an explicit SSH route", async (t) => {
  const page = await databasePage(t);
  const images = process.env.ZT_DB_SCREENSHOTS;
  const button = (name) => page.getByRole("button", { name, exact: true });
  const tls = page.getByLabel("TLS 设置");
  const error = page.locator(".db-connect [role=alert]");
  const attempts = () => page.evaluate(() => window.calls.filter((r) => ["open", "connect"].includes(r.op)));
  const fail = (code) =>
    page.evaluate((code) => {
      window.dbFailure = code;
    }, code);
  await page.evaluate(() => {
    window.savedDatabases = [
      {
        id: "stored",
        profile: {
          name: "报表",
          host: "db.example.test",
          engine: "mysql",
          port: 3306,
          database: "app",
          user: "reader",
          tls: true,
          tunnel: null,
        },
      },
    ];
  });
  await page.getByTitle("新建标签", { exact: true }).click();
  await button("数据库管理").click();
  assert.equal(await tls.inputValue(), "verify");
  await fail("tls_unavailable");
  await page.getByLabel("用户名").fill("reader");
  await button("连接数据库").click();
  await error.getByText(/确认是本机数据库/).waitFor();
  assert.equal(await tls.inputValue(), "verify");
  await page.locator(".db-profile strong").getByText("报表").click();
  await button("复制此连接并调整设置").click();
  assert.equal(await page.getByLabel("服务器地址").inputValue(), "db.example.test");
  await button("连接数据库").click();
  await error.getByText(/当前数据库端口不支持 TLS/).waitFor();
  assert.equal(await tls.inputValue(), "verify");
  if (images) await page.screenshot({ path: images + "/tls-ssh.png", animations: "disabled" });
  await error.getByRole("button", { name: /开发机/ }).click();
  assert.equal(await page.getByLabel("连接方式").inputValue(), "local");
  assert.equal(await page.getByLabel(/数据库地址/).inputValue(), "127.0.0.1");
  assert.equal(await tls.count(), 0);
  assert.equal((await attempts()).length, 3);
  await page.getByLabel("连接方式").selectOption("");
  assert.equal(await tls.inputValue(), "verify");
  assert.equal(await page.getByLabel("服务器地址").inputValue(), "db.example.test");
  await button("PostgreSQL").click();
  await page.getByLabel("服务器地址").fill("pg.example.test");
  await fail("tls_unknown_issuer");
  await button("连接数据库").click();
  await error.getByText(/颁发机构不受信任/).waitFor();
  if (images) await page.screenshot({ path: images + "/tls-ca.png", animations: "disabled" });
  await button("使用自定义 CA 证书").click();
  assert.equal(await tls.inputValue(), "custom");
  assert.equal((await attempts()).length, 4);
  await page.setViewportSize({ width: 540, height: 480 });
  await fail("TLS 证书与服务器地址不匹配。");
  await button("连接数据库").click();
  await error.getByText(/服务器地址不匹配/).waitFor();
  assert.equal(await tls.inputValue(), "custom");
  const custom = (await attempts()).at(-1);
  assert.equal(custom.profile.custom_ca, true);
  assert.equal(custom.profile.tls, true);
  assert.equal(custom.save, false);
  assert.ok(!JSON.stringify(custom).match(/password|ca_pem|path/));
  assert.equal(
    await page.locator('.db-connect input[type="password"], .db-connect input[type=file]').count(),
    0,
  );
  await tls.selectOption("off");
  await page.getByText(/连接未加密/).waitFor();
  await page.getByLabel("连接方式").selectOption("local");
  await page.getByLabel("连接方式").selectOption("");
  assert.equal(await tls.inputValue(), "verify");
  await tls.selectOption("custom");
  await fail(null);
  await button("连接数据库").click();
  await page.getByText(/TLS · 自定义 CA/).waitFor({ state: "attached" });
  assert.ok((await attempts()).every((a) => a.op === "open" || a.profile.tls));
});

test("live database connects in the desktop, reviews row edits, runs SQL and scopes writes", async t => {
  const page = await databasePage(t);
  const images = process.env.ZT_DB_SCREENSHOTS;
  const button=name=>page.getByRole("button",{name,exact:true});
  const title=name=>page.getByTitle(name,{exact:true});
  await title("新建标签").click();
  await button("数据库管理").click();
  await page.getByText("真实数据库",{exact:true}).waitFor();
  await button("PostgreSQL").click();
  assert.equal(await page.getByLabel("端口",{exact:true}).inputValue(),"5432");
  await page.getByLabel("连接名称").fill("订单服务");
  await page.getByLabel("数据库名").fill("app");
  await page.getByLabel("用户名").fill("operator");
  await page.getByLabel("连接方式").selectOption("local");
  assert.equal(await page.locator('.db-connect input[type="password"]').count(),0);
  if(images)await page.screenshot({path:images+"/connection.png",animations:"disabled"});
  await button("连接数据库").click();
  await button("orders").click();
  const table=page.getByRole("table",{name:"表数据"});
  await table.waitFor();
  const calls=()=>page.evaluate(()=>window.calls);
  assert.deepEqual((await calls()).find(r=>r.op==="connect").profile.tunnel,{host_id:"local",revision:"rev"});
  assert.deepEqual((await calls()).at(-1).job.table,{schema:"public",name:"orders"});
  assert.equal(await title("新增行").count(),1);
  assert.equal((await calls()).some(r=>r.op==="write"),false);
  await button("结构").click();
  await page.getByRole("table",{name:"表结构"}).waitFor();
  await button("数据").click();
  await table.getByText("云杉书店").first().dblclick();
  assert.equal((await calls()).some(r=>r.op==="write"),false);
  await button("开启写入并编辑").click();
  await page.getByRole("dialog", {name:"行详情"}).getByLabel("customer", {exact:true}).waitFor();
  await button("取消").click();
  await title("新增行").waitFor();
  await page.mouse.move(10,10);
  if(images)await page.screenshot({path:images+"/database.png", animations:"disabled"});
  await page.setViewportSize({width:540,height:580});
  await page.locator(".db-live.compact").waitFor();
  const identity = page.getByRole("group", { name: "当前数据库连接" });
  await identity.getByText("SSH · 开发机", {exact:true}).waitFor();
  for (const value of ["订单服务", "app", "public.orders", "operator@127.0.0.1:5432"]) {
    await identity.getByText(value, { exact: true }).waitFor();
  }
  await button("已开启写入").waitFor();
  if(images)await page.screenshot({path:images+"/narrow.png", animations:"disabled"});
  await page.setViewportSize({width:1120,height:720});
  await table.getByText("云杉书店").first().dblclick();
  await page.getByLabel("customer",{exact:true}).fill("青山书店");
  const closeTab = title("关闭 订单服务 / app");
  const guard = page.getByRole("dialog", {name: "关闭标签？"});
  await closeTab.click();
  await guard.getByText(/尚未加入待提交/).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.getByLabel("customer", {exact:true}).inputValue(), "青山书店");
  await button("加入待提交").click();
  assert.ok(await button("SQL").isDisabled());
  await closeTab.click();
  await guard.getByText(/订单服务.*app.*public.orders.*1 行待提交/).waitFor();
  if(images)await page.screenshot({path:images+"/pending-close.png",animations:"disabled"});
  await guard.getByText("取消", { exact: true }).click();
  await page.getByRole("button", {name:"本地 zsh",exact:true}).click();
  const dbTab = page.locator(".tab-name").filter({hasText:"订单服务 / app"});
  await dbTab.click({ button: "middle" });
  await guard.getByText(/1 行待提交/).waitFor();
  await page.keyboard.press("Escape");
  await guard.waitFor({state:"detached"});
  await page.evaluate(() => window.requestClose(41));
  const windowGuard = page.getByRole("dialog", {name: "关闭窗口？"});
  await windowGuard.getByText(/1 行待提交/).waitFor();
  await windowGuard.getByText("取消", {exact:true}).click();
  assert.deepEqual(await page.evaluate(() => window.closeReplies), [{ticket:41,proceed:false}]);
  assert.equal((await calls()).some(r=>r.op==="close"||r.job?.kind==="apply"),false);
  await dbTab.click();
  await button("预览变更").click();
  const review=page.getByRole("dialog",{name:"核对变更"});
  await review.getByText("青山书店").waitFor();
  assert.equal((await calls()).some(r=>r.job?.kind==="apply"),false);
  await page.evaluate(()=>{window.conflict=true;});
  await button("确认提交").click();
  await page.getByText(/行已被修改/).waitFor();
  await page.evaluate(()=>{window.conflict=false;});
  await button("预览变更").click();
  await button("确认提交").click();
  await page.getByText(/已提交 1 行/).waitFor();
  assert.deepEqual((await calls()).find(r=>r.job?.kind==="apply").job.edits[0].values,[{index:1,value:"青山书店"}]);
  await title("新增行").click();
  await page.getByLabel("id",{exact:true}).fill("9007199254740993");
  await button("加入待提交").click();
  await table.getByText("青山书店").click();
  await title("删除行").click();
  await page.getByText("2 行待提交").waitFor();
  await button("撤销全部").click();
  for(const [label,kind] of [["导入 CSV","import"],["导出整表","export"],["备份","backup"]]){
    await button(label).click();
    await page.getByText("完成 "+kind,{exact:true}).waitFor();
  }
  await button("SQL").click();
  const sql=page.getByLabel("SQL 编辑器");
  await sql.fill('SELECT 1;\nSELECT * FROM "public"."orders" LIMIT 100;');
  await closeTab.click();
  await guard.getByText(/SQL 草稿/).waitFor();
  assert.doesNotMatch(await guard.innerText(), /SELECT/);
  await guard.getByText("取消", {exact:true}).click();
  assert.equal(await sql.inputValue(), 'SELECT 1;\nSELECT * FROM "public"."orders" LIMIT 100;');
  await sql.evaluate(e=>e.setSelectionRange(10,e.value.length));
  await sql.press("Meta+Enter");
  await page.getByRole("table",{name:"查询结果"}).waitFor();
  assert.deepEqual((await calls()).find(r=>r.job?.kind==="sql").job,{kind:"sql",text:'SELECT * FROM "public"."orders" LIMIT 100;',write:true});
  if(images)await page.screenshot({path:images+"/query.png", animations:"disabled"});
  await sql.focus();
  await sql.evaluate(e=>e.setSelectionRange(0,9));
  await page.locator(".sql-provenance").getByText(/当前选区尚未运行/).waitFor();
  assert.match(await page.locator(".sql-provenance").innerText(),/app.*orders/);
  assert.match(await button("导出结果").getAttribute("title"),/app.*orders/);
  await button("导出结果").click();
  await page.getByText("完成 export_result").waitFor();
  assert.deepEqual((await calls()).find(r=>r.job?.kind==="export_result").job,{kind:"export_result",token:"last"});
  assert.equal((await calls()).filter(r=>r.job?.kind==="sql").length,1);
  await sql.fill("select slow()");
  await sql.press("Control+Enter");
  await closeTab.click();
  await guard.getByText(/正在执行 SQL/).waitFor();
  await page.keyboard.press("Escape");
  await button("停止").click();
  await page.getByText(/已请求停止/).waitFor();
  await page.getByLabel("切换数据库",{exact:true}).selectOption("empty");
  await button("只读 · 开启写入").waitFor();
  await identity.getByText("empty", {exact:true}).waitFor();
  assert.doesNotMatch(await identity.innerText(),/public.orders/);
  assert.ok(await button("恢复").isDisabled());
  await button("只读 · 开启写入").click();
  await button("恢复").click();
  await page.getByText("完成 restore").waitFor();
  await page.setViewportSize({width:540,height:580});
  await page.locator(".db-live.compact").waitFor();
  await title("切换对象树").click();
  await title("断开连接").click();
  await button("丢弃草稿并断开").click();
  await button("连接数据库").waitFor();
  assert.ok((await calls()).some(r=>r.op==="close"));
});

test("two narrow panes retain separate database identities and discarding a pending batch never applies it", async t => {
  const page = await databasePage(t);
  await openTestDatabase(page, "订单生产", "sales", "operator");
  await page.getByText("只读 · 开启写入", {exact:true}).click();
  await page.getByTitle("新增行", {exact:true}).click();
  await page.getByLabel("id", {exact:true}).fill("500");
  await page.getByText("加入待提交", {exact:true}).click();
  await openTestDatabase(page, "订单测试", "stage", "reader");
  await menu(page, "向右分屏");
  const production = page.getByRole("region", {name:"订单生产 / sales",exact:true});
  const staging = page.getByRole("region", {name:"订单测试 / stage · 2",exact:true});
  for (const width of [1080, 600]) {
    await page.setViewportSize({width, height:680});
    for (const [pane, alias, database, login, mode] of [
      [production,"订单生产","sales","operator","已开启写入"],
      [staging,"订单测试","stage","reader","只读 · 开启写入"],
    ]) {
      await pane.locator(".db-live.compact").waitFor();
      const identity = pane.locator(".db-identity");
      for (const value of [alias, database, "public.orders", login+"@127.0.0.1:5432"]) {
        const item = identity.getByText(value, {exact:true});
        await item.waitFor();
        assert.ok(await item.evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth));
      }
      assert.ok(await pane.getByText(mode,{exact:true}).isVisible());
      assert.equal(await pane.locator(".db-explorer").isVisible(), false);
    }
    if (process.env.ZT_DB_SCREENSHOTS) {
      await page.screenshot({path:process.env.ZT_DB_SCREENSHOTS+"/split-"+width+".png", animations:"disabled"});
    }
  }
  await page.getByTitle("关闭 订单生产 / sales",{exact:true}).click();
  const warning = page.getByRole("dialog", {name:"关闭标签？"});
  assert.match(await warning.innerText(), /订单生产.*sales/);
  assert.doesNotMatch(await warning.innerText(), /订单测试|stage/);
  await warning.getByText("仍然关闭标签").click();
  await production.waitFor({state:"detached"});
  await page.waitForFunction(() => window.calls.some(r => r.op==="close"));
  assert.deepEqual(await page.evaluate(() => window.calls.filter(r => r.op==="close" || r.job?.kind==="apply")),
    [{op:"close", id:"session-1"}]);
  await staging.getByText("只读 · 开启写入", {exact:true}).waitFor();
  await page.evaluate(() => window.requestClose(2));
  assert.deepEqual(await page.evaluate(() => window.closeReplies), [{ticket:2,proceed:true}]);
});

test("splitting a lone real database by menu or drag opens one fresh local PTY, never a demo", async t => {
  const page = await databasePage(t);
  await openTestDatabase(page,"订单服务","app","operator");
  const close = page.getByTitle("关闭 本地 zsh", {exact:true});
  await close.click();
  const db = page.locator(".db-live");
  const terminal = page.locator(".live-screen");
  for (const [i, mode] of ["向右分屏","向下分屏","拖动"].entries()) {
    assert.equal(await page.locator(".tab-name").count(),1);
    if (mode === "拖动") {
      const box = await db.boundingBox();
      const tab = await page.locator(".tab-name").boundingBox();
      await page.mouse.move(tab.x + 16, tab.y + 15);
      await page.mouse.down();
      await page.mouse.move(box.x + 20, box.y + 200, { steps: 8 });
      await page.locator(".drop-zone.left").waitFor();
      await page.mouse.up();
    } else await menu(page,mode);
    await page.locator(".live-footer").getByText("已连接").waitFor();
    assert.equal(await terminal.count(),1);
    assert.equal(await page.locator(".pane:visible").count(),2);
    assert.doesNotMatch(await page.locator(".tabs").innerText(), /演示/);
    assert.equal(await page.locator(".metrics").count(),0);
    assert.deepEqual(await page.evaluate(() => window.opened),Array(i+2).fill(null));
    const a = await db.boundingBox();
    const b = await terminal.boundingBox();
    assert.ok(mode==="向下分屏" ? b.y>a.y : b.x>a.x);
    await close.click();
    await terminal.waitFor({state:"detached"});
    await db.getByText("public.orders",{exact:true}).waitFor();
  }
  assert.deepEqual(await page.evaluate(() => window.released),[1,2,3,4]);
  assert.equal(await page.evaluate(() => window.calls.filter(r=>r.op==="connect").length),1);
  await menu(page,"操作手册");
  await page.getByRole("region",{name:"本机操作手册"}).waitFor();
  assert.equal(await page.getByText("服务器健康巡检",{exact:true}).count(),0);
  assert.equal(await page.getByRole("dialog",{name:"演示任务详情"}).count(),0);
  assert.equal(await page.locator(".tab-name").count(),2);
  assert.equal(await page.locator(".metrics, .live-screen").count(),0);
  assert.equal(await page.evaluate(() => window.opened.length),4);
});

test("database tree targets the clicked object for structure, DDL, table backup and database commands", async (t) => {
  const page = await databasePage(t);
  const images = process.env.ZT_DB_SCREENSHOTS;
  await openTestDatabase(page, "订单服务", "app", "operator");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const item = (name) => page.getByRole("menuitem", { name, exact: true });
  const right = async (name) => {
    await button(name).click({ button: "right" });
    await page.getByRole("menu").waitFor();
  };
  const calls = () => page.evaluate(() => window.calls);
  const dialog = page.getByRole("dialog");
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value) => {
          window.copied = value;
        },
      },
    }),
  );
  await right("products");
  if (images) await page.screenshot({ path: images + "/tree.png", animations: "disabled" });
  await item("备份表 · 结构和数据").click();
  await page.getByText("完成 backup_table", { exact: true }).waitFor();
  assert.deepEqual((await calls()).at(-1).job, {
    kind: "backup_table",
    table: { schema: "public", name: "products" },
  });
  await right("accounts");
  await item("导出整表 CSV").click();
  await page.getByText("完成 export", { exact: true }).waitFor();
  assert.equal((await calls()).at(-1).job.table.name, "accounts");
  await right("products");
  await item("复制表结构 · SQL").click();
  await page.getByText(/已复制 public.products/).waitFor();
  assert.match(await page.evaluate(() => window.copied), /CREATE TABLE "products"/);
  await right("recent_orders");
  assert.equal(await item("修改表结构").count(), 0);
  assert.equal(await item("备份表 · 结构和数据").count(), 0);
  await item("查看视图数据").click();
  await page.getByText("public.recent_orders", { exact: true }).waitFor();
  assert.ok(await button("新增行").isDisabled());
  await button("products").focus();
  await page.keyboard.press("Shift+F10");
  await item("修改表结构").click();
  const schema = page.getByRole("table", { name: "表结构" });
  await schema.waitFor();
  assert.deepEqual((await calls()).at(-1).job, {
    kind: "structure",
    table: { schema: "public", name: "products" },
  });
  assert.equal(
    (await calls()).some((r) => r.op === "write"),
    false,
  );
  assert.ok(await button("删除字段 id").isDisabled());
  if (images) await page.screenshot({ path: images + "/structure.png", animations: "disabled" });
  await button("新增字段").click();
  await dialog.getByLabel("字段名称").fill("notes");
  await dialog.getByLabel("长度").fill("120");
  if (images) await page.screenshot({ path: images + "/field.png", animations: "disabled" });
  await page.evaluate(() => (window.alterFailure = true));
  await button("核对 SQL").click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.getByLabel("字段名称").inputValue(), "notes");
  await page.evaluate(() => (window.alterFailure = false));
  await button("核对 SQL").click();
  await schema.getByText("notes", { exact: true }).waitFor();
  const alter = (await calls()).filter((r) => r.job?.kind === "alter").at(-1);
  assert.deepEqual(alter.job.change, { op: "add", name: "notes", datatype: "VARCHAR(120)", nullable: true });
  assert.equal(alter.job.table.name, "products");
  assert.equal(alter.job.fields.length, 5);
  assert.equal((await calls()).filter((r) => r.op === "write").length, 1);
  await button("修改字段 total").click();
  assert.equal(await dialog.getByLabel("字段类型").inputValue(), "unchanged");
  await dialog.getByLabel("允许 NULL").uncheck();
  await button("核对 SQL").click();
  await dialog.waitFor({ state: "hidden" });
  const nullableChange = (await calls()).filter((r) => r.job?.kind === "alter").at(-1);
  assert.deepEqual(nullableChange.job.change, { op: "modify", column: "total", datatype: null, nullable: false });
  await button("复制为新表").click();
  await dialog.getByLabel("新表名称").fill("product_catalog");
  await button("核对 SQL").click();
  await page.getByText("public.product_catalog", { exact: true }).waitFor();
  await page.getByLabel("切换数据库").click({ button: "right" });
  await item("备份数据库").click();
  await page.getByText("完成 backup", { exact: true }).waitFor();
  await button("数据库操作").click();
  await item("新建表 · SQL 模板").click();
  assert.match(await page.getByLabel("SQL 编辑器").inputValue(), /CREATE TABLE "public"."new_table"/);
  assert.equal(
    (await calls()).some((r) => r.job?.kind === "sql"),
    false,
  );
  await page.setViewportSize({ width: 490, height: 400 });
  await page.locator(".db-live.compact").waitFor();
  await page.getByTitle("切换对象树").click();
  await button("accounts 操作").click();
  const rect = await page.getByRole("menu").boundingBox();
  assert.ok(rect.x >= 0 && rect.x + rect.width <= 490 && rect.y + rect.height <= 400);
  await item("查看表数据").click();
  await page.getByText("public.accounts", { exact: true }).waitFor();
});

test("MySQL unkeyed grids allow new records, protect stored rows and only prepare the quoted create template", async (t) => {
  const page = await databasePage(t);
  await openTestDatabase(page, "发货服务", "store`log", "operator", "MySQL");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const calls = () => page.evaluate(() => window.calls);
  await button("shipments").click();
  await page.getByText("无主键 · 只可新增").waitFor();
  await page.getByRole("checkbox", { name: "选择第 1 行", exact: true }).click();
  assert.ok(await button("编辑行").isDisabled());
  assert.ok(await button("删除行").isDisabled());
  await button("新增行").click();
  await dialog.getByLabel("customer", { exact: true }).fill("新增客户");
  await button("加入待提交").click();
  await page.getByRole("table", { name: "表数据" }).getByText("新增客户").click();
  await button("删除行").click();
  await button("预览变更").waitFor({ state: "hidden" });
  assert.equal((await calls()).some((r) => r.job?.kind === "apply"), false);
  await button("新增行").click();
  await dialog.getByLabel("customer", { exact: true }).fill("第二次新增");
  await button("加入待提交").click();
  await button("预览变更").click();
  await button("确认提交").click();
  await page.getByText("已提交 1 行。").waitFor();
  const applied = (await calls()).filter((r) => r.job?.kind === "apply");
  assert.equal(applied.length, 1);
  assert.deepEqual(applied[0].job.edits, [{ before: null, values: [{ index: 1, value: "第二次新增" }] }]);
  await button("数据库操作").click();
  await page.getByRole("menuitem", { name: "新建表 · SQL 模板" }).click();
  const sql = await page.getByLabel("SQL 编辑器").inputValue();
  assert.ok(sql.includes("CREATE TABLE `store``log`.`new_table`"));
  assert.ok(sql.includes("AUTO_INCREMENT"));
  assert.equal((await calls()).some((r) => r.job?.kind === "sql"), false);
});

test("grid batches merge staged edits, remove only checked records, and keep conflicts for review", async (t) => {
  const page = await databasePage(t);
  const images = process.env.ZT_DB_SCREENSHOTS;
  await openTestDatabase(page, "订单服务", "app", "operator");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const row = (n) => page.getByRole("checkbox", { name: "选择第 " + n + " 行", exact: true });
  const dialog = page.getByRole("dialog");
  const table = page.getByRole("table", { name: "表数据" });
  const calls = () => page.evaluate(() => window.calls);
  await row(2).click();
  await table.getByText("23001").click({ button: "right", modifiers: ["Control"] });
  await page.getByRole("menu").waitFor();
  assert.equal(await row(1).isChecked(), true);
  assert.equal(await row(2).isChecked(), false);
  await page.keyboard.press("Escape");
  await row(3).click({ modifiers: ["Shift"] });
  await page.getByText("已选 3 行").waitFor();
  await button("批量修改").click();
  await dialog.getByLabel("要更新的字段").selectOption("2");
  await dialog.getByLabel("批量新值").fill("已退款");
  if (images) await page.screenshot({ path: images + "/batch.png", animations: "disabled" });
  await button("加入待提交").click();
  assert.equal((await calls()).filter((r) => r.op === "write").length, 1);
  assert.equal(await table.getByText("已退款").count(), 3);
  await table.getByText("云杉书店").first().dblclick();
  const input = table.getByLabel("customer", { exact: true });
  await input.fill("临时编辑");
  await input.press("Escape");
  assert.equal(await table.getByText("临时编辑").count(), 0);
  await table.getByText("云杉书店").first().dblclick();
  await input.fill("新客户");
  await input.press("Enter");
  await row(5).click();
  await row(7).click();
  if (images) await page.screenshot({ path: images + "/selection.png", animations: "disabled" });
  await table.getByText("23005").click({ button: "right" });
  await page.getByRole("menuitem", { name: "批量删除" }).click();
  assert.equal(await table.locator("tr.removed").count(), 2);
  await row(5).click();
  await button("撤销所选").click();
  assert.equal(await table.locator("tr.removed").count(), 1);
  await button("新增行").click();
  await dialog.getByLabel("id", { exact: true }).fill("30001");
  await button("加入待提交").click();
  await page.getByText("5 行待提交").waitFor();
  assert.equal(
    (await calls()).some((r) => r.job?.kind === "apply"),
    false,
  );
  assert.ok(await button("products").isDisabled());
  await button("预览变更").click();
  await dialog.getByText("新增 1 · 修改 3 · 删除 1").waitFor();
  if (images) await page.screenshot({ path: images + "/review.png", animations: "disabled" });
  await page.evaluate(() => (window.conflict = true));
  await button("确认提交").click();
  await page.getByText(/行已被修改/).waitFor();
  await page.getByText("5 行待提交").waitFor();
  await page.evaluate(() => (window.conflict = false));
  await button("预览变更").click();
  await dialog.getByText("新增 1 · 修改 3 · 删除 1").waitFor();
  await button("确认提交").click();
  await page.getByText("已提交 5 行。").waitFor();
  const batches = (await calls()).filter((r) => r.job?.kind === "apply");
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0].job, batches[1].job);
  const changes = batches[1].job.edits;
  assert.deepEqual(
    changes.map((e) => e.before?.[0]),
    ["23001", "23002", "23003", "23007", undefined],
  );
  assert.deepEqual(changes[0].values, [
    { index: 2, value: "已退款" },
    { index: 1, value: "新客户" },
  ]);
  assert.equal(changes[3].values, null);
  await page.setViewportSize({ width: 505, height: 525 });
  await page.getByLabel("全选当前页").click();
  await page.getByText("已选 18 行").waitFor();
  if (images) await page.screenshot({ path: images + "/compact.png", animations: "disabled" });
  await button("批量删除").click();
  await page.getByText("18 行待提交").waitFor();
  await button("撤销全部").click();
  assert.equal((await calls()).filter((r) => r.job?.kind === "apply").length, 2);
});

test("database drafts survive a switch, a disconnect and reconnect without retaining results, write access or another identity's SQL",async t=>{
  const page=await databasePage(t);
  const button=name=>page.getByRole("button",{name,exact:true});
  const switchDb=db=>page.getByLabel("切换数据库",{exact:true}).selectOption(db);
  const sql=page.getByLabel("SQL 编辑器");
  await openTestDatabase(page,"订单生产","app","operator");
  await button("SQL").click();
  await sql.fill("select 'private-draft';");
  await switchDb("empty");
  await button("SQL").click();
  assert.equal(await sql.inputValue(),"");
  await sql.fill("select 2;");
  await switchDb("app");
  await page.locator(".db-identity").getByText("app",{exact:true}).waitFor();
  assert.equal(await sql.inputValue(),"select 'private-draft';");
  assert.equal(await button("导出结果").isEnabled(),false);
  await page.getByTitle("断开连接").click();
  const dialog=page.getByRole("dialog",{name:"断开数据库连接？"});
  assert.match(await dialog.innerText(),/2 份 SQL 草稿/);
  assert.doesNotMatch(await dialog.innerText(),/private-draft/);
  await dialog.getByRole("button",{name:"取消"}).click();
  assert.equal(await sql.inputValue(),"select 'private-draft';");
  await page.getByTitle("断开连接").click();
  await button("保留草稿并断开").click();
  await page.getByTitle("关闭 数据库管理",{exact:true}).click();
  await page.getByRole("dialog").getByText(/2 份 SQL 草稿/).waitFor();
  await page.keyboard.press("Escape");
  async function login(user){
    await button("PostgreSQL").click();
    await page.getByLabel("连接名称").fill("订单生产");
    await page.getByLabel("数据库名").fill("app");
    await page.getByLabel("用户名").fill(user);
    await button("连接数据库").click();
    await button("只读 · 开启写入").waitFor();
  }
  await login("reader");
  await button("SQL").click();
  assert.equal(await sql.inputValue(),"");
  await page.getByTitle("断开连接").click();
  await button("保留草稿并断开").click();
  await login("operator");
  assert.equal(await sql.inputValue(),"select 'private-draft';");
  await page.getByTitle("断开连接").click();
  await button("丢弃草稿并断开").click();
  await login("operator");
  await button("SQL").click();
  assert.equal(await sql.inputValue(),"");
  assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes("private-draft")||window.calls.some(r=>r.job?.kind==="sql")),false);
});

for (const engine of ["PostgreSQL", "MySQL"]) {
  test("H2 " + engine + " Enter issues one filter request and failures cannot target the previous rows", async t => {
    const page = await databasePage(t, engine === "MySQL" ? "Windows NT 10.0" : "Linux");
    await openTestDatabase(page, "订单服务", "app", "operator", engine);
    await page.evaluate(() => {
      const bridge = window.__TAURI_INTERNALS__, original = bridge.invoke;
      bridge.invoke = async (cmd, args) => {
        const answer = await original(cmd, args);
        const job = args?.request?.job;
        if (cmd === "database_request" && job?.kind === "data") {
          if (job.page.filter === "error") throw "查询超时";
          if (job.page.filter) answer.grid.rows = answer.grid.rows.filter(r => r[0] === job.page.filter);
        }
        return answer;
      };
    });
    const q = page.getByPlaceholder("筛选全表，回车查询");
    const filters = () => page.evaluate(() => window.calls.filter(r => r.job?.kind === "data").map(r => r.job.page.filter));
    const all = page.getByLabel("全选当前页");
    const table = page.getByRole("table", { name: "表数据" });
    await q.fill("23001");
    await q.press("Enter");
    await page.waitForTimeout(150);
    assert.deepEqual(await filters(), ["", "23001"]);
    assert.equal(await q.inputValue(), "23001");
    assert.equal(await table.locator("tbody tr").count(), 1);
    await all.check();
    await q.fill("error");
    await q.press("Enter");
    await page.getByTitle("关闭提示").click();
    assert.equal(await all.isDisabled(), true);
    assert.equal(await page.getByTitle("新增行").isDisabled(), true);
    await page.getByText(/筛选尚未生效/).waitFor();
    await q.press("Escape");
    assert.equal(await q.inputValue(), "23001");
    await page.getByLabel("清空筛选全表，回车查询").click();
    await table.getByText("23002").waitFor();
    assert.equal(await q.inputValue(), "");
    assert.deepEqual(await filters(), ["", "23001", "error", ""]);
    assert.equal(await all.isChecked(),false);
    await q.fill("23002");
    await page.getByRole("button",{name:"查询全表",exact:true}).click();
    await page.waitForFunction(() => document.querySelectorAll(".db-live-grid tbody tr").length === 1);
    assert.deepEqual(await filters(), ["", "23001", "error", "", "23002"]);
  });
}
