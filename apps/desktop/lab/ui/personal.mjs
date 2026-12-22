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

test("personal MCP offers one default registration and only trusted hosts with basic checks",async t=>{
  const {page,button,check,latest} = await open(t,"Macintosh");
  assert.deepEqual(await latest(),{action:"scan"});
  assert.equal(await check("全选可用客户端").isChecked(),true);
  assert.equal(await check("Claude Code").isChecked(),true);
  assert.equal(await check("VS Code").count(),0);
  assert.equal(await check("Gemini CLI").count(),0);
  assert.equal(await check("待确认").isDisabled(),true);
  assert.equal(await check("测试机").isChecked(),true);
  for(const op of ["远程命令","上传","下载"])assert.equal(await check("测试机 "+op).isChecked(),false);
  if(process.env.ZT_SCREEN_DIR){
    await page.setViewportSize({width:1100,height:800});
    await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/personal.png"});
  }
  await button("一键登记").click();
  await page.getByText(/已启用 Codex、Claude Code/).waitFor();
  assert.deepEqual(await latest(),{action:"install",clients:["codex","claude"],revision:"",
    grants:[{target:{host_id:"example",revision:"v1"},scope:{exec:false,upload:false,download:false}}]});
  assert.equal(await button("已登记").isDisabled(),true);
  await button("移除 Claude Code").click();
  await page.getByText(/已移除 Claude Code/).waitFor();
  assert.equal(await check("Claude Code").isChecked(),false);
  await check("测试机 远程命令").check();
  await check("测试机 上传").check();
  await page.getByText(/完整命令权限/).waitFor();
  await button("保存并启用").click();
  await page.getByText(/已启用 Codex。/).waitFor();
  assert.deepEqual(await latest(),{action:"install",clients:["codex"],revision:"xx",
    grants:[{target:{host_id:"example",revision:"v1"},scope:{exec:true,upload:true,download:false}}]});
  await button("停止全部访问").click();
  await page.getByText(/已停止所有个人主机访问/).waitFor();
  await button("重新检测").click();
  assert.equal(await check("测试机").isChecked(),false);
  assert.equal(await check("Codex").isChecked(),false);
  assert.equal(await check("测试机 远程命令").isDisabled(),true);
  assert.deepEqual(await page.evaluate(()=>window.requests),[]);
});

test("personal MCP preserves IDE deselections and drops stale grants across scans, cancellation and partial success",async t=>{
  const {page,button,check,latest} = await open(t,"Windows NT 10.0");
  await check("Claude Code").uncheck();
  await check("测试机 下载").check();
  await page.evaluate(()=>{
    window.personal.hosts[0].revision="changed";
    window.personal.hosts[0].alias="sample.invalid";
    window.personal.hosts[0].assistant_alias="主机-1234abcd";
    window.personal.hosts.push({host_id:"new",revision:"v3",alias:"后来添加",trusted:true,scope:null});
    window.blocked=true;
  });
  await button("重新检测").click();
  await check("后来添加").waitFor();
  const renamed=page.getByRole("checkbox",{name:/^sample\.invalid\s*助手看到的名称为 主机-1234abcd$/});
  await renamed.waitFor();
  assert.equal(await check("Claude Code").isChecked(),false);
  assert.equal(await renamed.isChecked(),false);
  assert.equal(await check("后来添加").isChecked(),false);
  assert.equal(await check("sample.invalid 下载").isChecked(),false);
  await button("一键登记").click();
  await page.getByText(/已取消，未修改配置/).waitFor();
  assert.deepEqual(await latest(),{action:"install",revision:"",clients:["codex"],grants:[]});
  await check("全选可用客户端").check();
  await page.evaluate(()=>{window.blocked=false;window.failed="claude";});
  await button("一键登记").click();
  await page.getByText(/已启用 Codex。/).waitFor();
  await page.getByText(/未确认登记 Claude Code/).waitFor();
  assert.equal(await check("Claude Code").isChecked(),false);
  await page.evaluate(()=>window.personal.revision="concurrent");
  await renamed.check();
  await button("保存并启用").click();
  await page.getByText(/主机或授权已变化/).waitFor();
  await button("重新检测").click();
  await page.waitForFunction(()=>!document.querySelector('.personal-panel [role="alert"]'));
  assert.equal(await renamed.isChecked(),false);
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
  await check("测试机").waitFor();
  assert.equal(await check("测试机").isChecked(),false);
});
