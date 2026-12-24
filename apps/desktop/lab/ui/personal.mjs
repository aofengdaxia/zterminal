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

test("personal MCP self-test distinguishes registration, host availability and an untested SSH connection",async t=>{
  const {page,button,check,latest}=await open(t,"Macintosh");
  await button("一键登记").click();
  await check("Claude Code").uncheck();
  const before=await page.evaluate(()=>structuredClone(window.personal));
  await button("接入自检 Codex").click();
  const status=page.locator(".personal-health");
  await status.getByText(/已就绪 · 2 台可用主机/).waitFor();
  assert.match(await status.innerText(),/未登录服务器/);
  await button("复制给 Codex 的自检提问").click();
  await status.getByText(/已复制，粘贴到 Codex/).waitFor();
  const prompt=await page.evaluate(()=>window.copied.at(-1));
  assert.match(prompt,/zterminal_status.+zterminal:\/\/status.+不登录服务器/);
  assert.doesNotMatch(prompt,/2 台|主机名|host_id|zterminal_connect|zterminal_exec/);
  assert.deepEqual(await latest(),{action:"verify",client:"codex"});
  assert.ok(!await check("Claude Code").isChecked());
  await page.evaluate(()=>window.probeResult={state:"verify_host",hosts:0,message:"请先核对指纹"});
  await button("接入自检 Codex").click();
  await status.getByText(/请先核对指纹/).waitFor();
  await page.evaluate(()=>{navigator.clipboard.writeText=async()=>{throw Error("not available");};});
  await button("复制给 Codex 的自检提问").click();
  await status.getByText(/请手动复制到 Codex.+zterminal_status/).waitFor();
  await page.evaluate(()=>window.probeFailure=true);
  await button("接入自检 Codex").click();
  await page.getByText(/启动或验证失败/).waitFor();
  assert.equal(await status.count(),0);
  assert.deepEqual(await page.evaluate(()=>window.personal),before);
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

test("Mac MCP distinguishes an old launch, missing files and failed permissions on both registration pages",async t=>{
  const {page,button,check,latest} = await open(t,"Macintosh");
  await page.setViewportSize({width:560,height:560});
  const notice=page.locator(".mac-mcp-notice");
  const rescan=async issue=>{
    await page.evaluate(value=>{
      window.noHelper=!!value;
      window.helperIssue=value;
    },issue);
    await button("重新检测").click();
  };
  for (const [code,title] of [
    ["mac_translocated","临时隔离副本"],["mac_location","当前打开的副本"],
    ["mac_not_executable","无法执行"],["mac_unsafe","不安全的权限"],
    ["mac_owner","归属异常"],["mac_missing","缺少 zterminal-mcp"],
  ]) {
    await rescan(code);
    await notice.getByText(new RegExp(title)).waitFor();
    assert.match(await notice.locator("code").innerText(),new RegExp("Build [0-9]+ · "+code+"$"));
    assert.ok(await check("Codex").isDisabled());
    assert.ok(await button("一键登记").isDisabled());
    assert.equal(await page.getByText("等待 MCP 恢复",{exact:true}).count(),2);
    assert.deepEqual(await latest(),{action:"scan"});
    assert.ok(await page.locator(".preferences").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  }
  if(process.env.ZT_SCREEN_DIR)await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/mac-missing.png"});
  await button("高级接入").click();
  await notice.getByText(/缺少 zterminal-mcp/).waitFor();
  await rescan("/Users/private-test/unsafe");
  await notice.getByText(/mac_unknown/).waitFor();
  assert.doesNotMatch(await notice.innerText(),/private-test/);
  await rescan("mac_translocated");
  await notice.getByText(/⌘Q/).waitFor();
  assert.equal(await page.getByRole("button",{name:/一键注册/}).count(),0);
  await button("返回个人主机接入").click();
  await notice.getByText(/临时隔离副本/).waitFor();
  await rescan(null);
  await notice.waitFor({state:"hidden"});
  assert.ok(await button("一键登记").isEnabled());
  await button("一键登记").click();
  await page.getByText(/已启用 Codex、Claude Code/).waitFor();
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
