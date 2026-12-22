import assert from "node:assert/strict";
import { test } from "node:test";
import { pairingPage } from "./fixtures.mjs";

async function open(t, platform) {
  const page = await pairingPage(t,platform);
  const button = name => page.getByRole("button",{name,exact:true});
  const check = name => page.getByRole("checkbox",{name,exact:true});
  await button("MCP 接入").click();
  await check("Codex").waitFor();
  return {page,button,check,latest:()=>page.evaluate(()=>window.personalRequests.at(-1))};
}

test("personal MCP registers just the selected IDEs without a host list or permission fields",async t=>{
  const {page,button,check,latest} = await open(t,"Macintosh");
  assert.deepEqual(await latest(),{action:"scan"});
  assert.equal(await check("全选可用客户端").isChecked(),true);
  assert.equal(await check("Claude Code").isChecked(),true);
  assert.equal(await check("VS Code").count(),0);
  assert.equal(await check("Gemini CLI").count(),0);
  assert.equal(await page.locator(".personal-panel input[type=checkbox]").count(),3);
  await page.getByText("现有和新增的个人主机自动可用").waitFor();
  await page.getByText(/执行命令、上传和下载/).waitFor();
  if(process.env.ZT_SCREEN_DIR){
    await page.setViewportSize({width:1100,height:800});
    await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/personal.png"});
  }
  await button("一键登记").click();
  await page.getByText(/已启用 Codex、Claude Code/).waitFor();
  assert.deepEqual(await latest(),{action:"install",clients:["codex","claude"],revision:""});
  assert.equal(await button("已登记").isDisabled(),true);
  await button("移除 Claude Code").click();
  await page.getByText(/已移除 Claude Code/).waitFor();
  assert.equal(await check("Claude Code").isChecked(),false);
  await button("停止全部访问").click();
  await page.getByText(/已停止所有个人主机访问/).waitFor();
  await button("重新检测").click();
  assert.equal(await check("Codex").isChecked(),false);
  await check("Codex").check();
  await button("保存并启用").click();
  await page.getByText(/已启用 Codex。/).waitFor();
  assert.deepEqual(await latest(),{action:"install",clients:["codex"],revision:"xxx"});
  await page.getByText("文件存放位置与访问范围").click();
  await page.getByText(/不会覆盖同名文件/).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.requests),[]);
});

test("personal MCP preserves IDE deselections across scans, cancellation and partial success",async t=>{
  const {page,button,check,latest} = await open(t,"Windows NT 10.0");
  await check("Claude Code").uncheck();
  await page.evaluate(()=>{
    window.personal.clients.push({id:"cursor",name:"Cursor",state:"available"});
    window.blocked=true;
  });
  await button("重新检测").click();
  await check("Cursor").waitFor();
  assert.equal(await check("Claude Code").isChecked(),false);
  assert.equal(await check("Cursor").isChecked(),false);
  await button("一键登记").click();
  await page.getByText(/已取消，未修改配置/).waitFor();
  assert.deepEqual(await latest(),{action:"install",revision:"",clients:["codex"]});
  await check("全选可用客户端").check();
  await page.evaluate(()=>{window.blocked=false;window.failed="claude";});
  await button("一键登记").click();
  await page.getByText(/已启用 Codex、Cursor。/).waitFor();
  await page.getByText(/未确认登记 Claude Code/).waitFor();
  assert.equal(await check("Claude Code").isChecked(),false);
  await page.evaluate(()=>window.personal.revision="concurrent");
  await check("Cursor").uncheck();
  await button("保存并启用").click();
  await page.getByText(/登记状态已变化/).waitFor();
  await button("重新检测").click();
  await page.waitForFunction(()=>!document.querySelector('.personal-panel [role="alert"]'));
  assert.equal(await check("Cursor").isChecked(),true);
});

test("personal MCP upgrades old scopes once without selecting or re-registering hosts",async t=>{
  const {page,button,check,latest}=await open(t,"Macintosh");
  await page.evaluate(()=>{
    const p=window.personal;
    p.legacy=true;
    p.revision="build36";
    p.enabled=["codex"];
    p.clients[0].state="registered";
    window.blocked=true;
  });
  await button("重新检测").click();
  await page.getByText(/仍按旧版权限/).waitFor();
  assert.equal(await check("Claude Code").isChecked(),false);
  await button("升级登记").click();
  await page.getByText(/已取消/).waitFor();
  assert.ok(await button("升级登记").isEnabled());
  await page.evaluate(()=>window.blocked=false);
  await button("升级登记").click();
  await page.getByText(/已启用 Codex。/).waitFor();
  assert.deepEqual(await latest(),{action:"install",clients:["codex"],revision:"build36"});
  assert.equal(await button("已登记").isDisabled(),true);
  assert.equal(await button("升级登记").count(),0);
});

test("personal MCP still allows revocation without helper and shows recent operations in a narrow window",async t=>{
  const {page,button,check} = await open(t,"Linux");
  await page.setViewportSize({width:590,height:530});
  await button("一键登记").click();
  await button("停止全部访问").waitFor();
  await page.evaluate(()=>{
    window.noHelper=true;
    window.personal.events=[{id:"op",alias:"测试机",client:"codex",action:"check",state:"ok",time:1735000000}];
  });
  await button("重新检测").click();
  await page.getByText(/未找到可信的内置 MCP/).waitFor();
  assert.ok(await check("Codex").isDisabled());
  await page.getByText(/最近的助手操作/).click();
  await page.getByText(/Codex · 测试机 · 巡检/).waitFor();
  assert.equal(await page.locator(".personal-panel").evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  if(process.env.ZT_SCREEN_DIR)await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/personal-narrow.png"});
  await button("停止全部访问").click();
  await page.getByText(/已停止所有个人主机访问/).waitFor();
  await button("高级接入").click();
  await button("返回个人主机接入").click();
  await check("Codex").waitFor();
  assert.equal(await check("Codex").isChecked(),false);
});
