import assert from "node:assert/strict";
import { test } from "node:test";
import { createPage, visit, macShell, menu, pairingPage } from "./fixtures.mjs";

test("MCP settings only write selected clients, preserve conflicts and handle partial success and cancellation",async t=>{
  const page=await pairingPage(t,"Macintosh");
  const button=name=>page.getByRole("button",{name,exact:true});
  const check=name=>page.getByRole("checkbox",{name,exact:true});
  const latest=()=>page.evaluate(()=>window.requests.at(-1));
  assert.equal(await page.evaluate(()=>window.requests.length),0);
  await button("MCP 接入").click();
  await button("高级接入").click();
  await check("Codex").waitFor();
  assert.deepEqual(await latest(),{action:"scan",clients:[],code:"",files:"none"});
  assert.ok(await check("全选可注册项").isChecked());
  assert.equal(await check("Cursor").count(),0);
  assert.equal(await check("VS Code").count(),0);
  await page.getByText("已有不同的同名配置，已保留").waitFor();
  if(process.env.ZT_SCREEN_DIR){
    await page.setViewportSize({width:1100,height:800});
    await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/mcp.png"});
  }
  await check("全选可注册项").uncheck();
  assert.equal(await button("一键注册").isDisabled(),true);
  await check("Codex").check();
  await check("TRAE").check();
  await page.evaluate(()=>window.blocked=true);
  await button("一键注册（2）").click();
  await page.getByText("已取消，未修改配置。").waitFor();
  assert.ok(await check("Codex").isChecked());
  await page.evaluate(()=>window.blocked=false);
  await button("一键注册（2）").click();
  await page.getByText(/已注册 1 个客户端，跳过 1 项/).waitFor();
  assert.deepEqual(await latest(),{action:"install",clients:["codex","trae"],code:"",files:"none"});
  await page.getByText(/配置正在使用或已变化/).waitFor();
  await button("移除 Codex").click();
  await page.getByText("已移除",{exact:true}).waitFor();
  assert.deepEqual(await latest(),{action:"remove",clients:["codex"],code:"",files:"none"});
  assert.equal(await check("Codex").isChecked(),false);
  await page.setViewportSize({width:540,height:570});
  assert.ok(await page.locator(".preferences").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.getByText("其他客户端与手动配置").click();
  await button("复制MCP 配置").click();
  assert.ok(JSON.parse(await page.evaluate(()=>window.copied.at(-1))).mcpServers.zterminal);
  await button("VS Code").click();
  await button("复制MCP 配置").click();
  assert.ok(JSON.parse(await page.evaluate(()=>window.copied.at(-1))).servers.zterminal);
  await page.evaluate(()=>window.noHelper=true);
  await button("重新检测").click();
  await page.getByText(/未找到可信的 zterminal-mcp/).waitFor();
  assert.equal(await page.getByRole("button",{name:/一键注册/}).count(),0);
});

test("MCP paired mode requires a matching assistant and never falls back after a failed probe",async t=>{
  const page=await pairingPage(t,"Linux");
  const button=name=>page.getByRole("button",{name,exact:true});
  await button("MCP 接入").click();
  await button("高级接入").click();
  await button("已配对执行机").click();
  const code=page.getByLabel("MCP 接入码");
  await code.fill("501:503:deploy");
  await page.getByText(/接入码属于其他系统账号/).waitFor();
  assert.equal(await page.getByRole("button",{name:/一键注册/}).count(),0);
  await code.fill("501:502:deploy");
  await page.getByLabel("文件工具").selectOption("both");
  await page.getByText("可注册",{exact:true}).first().waitFor();
  await page.setViewportSize({width:540,height:780});
  assert.ok(await page.locator(".preferences").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  if(process.env.ZT_SCREEN_DIR)await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/mcp-narrow.png"});
  await page.evaluate(()=>window.offline=true);
  await button("一键注册（6）").click();
  await page.getByText(/执行机验证失败，尚未写入/).waitFor();
  const last=await page.evaluate(()=>window.requests.at(-1));
  assert.deepEqual(last,{action:"install",code:"501:502:deploy",files:"both",clients:["codex","claude","qoder","trae","windsurf","antigravity"]});
  assert.ok(await page.getByLabel("Codex",{exact:true}).isChecked());
  await button("本机服务").click();
  await page.getByText("可注册",{exact:true}).first().waitFor();
  assert.deepEqual(await page.evaluate(()=>window.requests.at(-1)),{action:"scan",clients:[],code:"",files:"none"});
});

test("paired executor settings test native trust, lifecycle, scoped visibility and MCP configuration", async t=>{
  const page=await pairingPage(t,"Macintosh");
  const button=name=>page.getByRole("button",{name,exact:true});
  assert.equal(await button("受管主机授权").count(),0);
  await button("执行机与助手").click();
  await page.getByText("配对 Linux 执行机",{exact:true}).waitFor();
  const platform = page.getByLabel("执行机系统");
  await platform.selectOption("windows");
  await page.getByText("配对 Windows 执行机",{exact:true}).waitFor();
  await page.getByLabel(/认证服务 SID/).fill("S-1-5-18");
  assert.ok(await page.getByRole("button",{name:"连接并核对身份"}).isDisabled());
  await page.getByLabel(/认证服务 SID/).fill("S-1-5-21-1-2-3-1040");
  assert.ok(await page.getByRole("button",{name:"连接并核对身份"}).isEnabled());
  await platform.selectOption("linux");

  const field=label=>page.getByLabel(label);
  await field("配对名").fill("deploy");
  await field("本机助手账号").fill("desktop");
  await field("执行机地址").fill("ops.invalid");
  await field("执行机登录账号").fill("ztdeploy");
  await button("连接并核对身份").click();
  await page.getByText(/助手与当前桌面使用了同一账号/).waitFor();
  await field("本机助手账号").fill("assistant");
  assert.equal(await page.getByText(/助手与当前桌面使用了同一账号/).count(),0);
  if(process.env.ZT_SCREEN_DIR) {
    await page.locator(".preferences").evaluate(el=>el.scrollTop=0);
    await page.setViewportSize({width:1100,height:840});
    await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/form.png"});
  }
  await button("连接并核对身份").click();
  assert.equal(await page.getByRole("textbox",{name:"MCP 接入码",exact:true}).inputValue(),"501:502:deploy");
  await button("复制受限公钥").click();
  assert.match(await page.evaluate(()=>window.copied[0]),/^restrict,command=/);
  const submitted=await page.evaluate(()=>window.requests.filter(r=>r.op==="enroll").at(-1));
  assert.deepEqual(submitted.draft,{name:"deploy",address:"ops.invalid",port:22,service_uid:12001,login:"ztdeploy",account:"assistant"});
  await button("测试连接").click();
  await page.getByText(/上传 · config-v1/).waitFor();
  await button("验证并启动代理").click();
  await page.getByText("本机代理运行中").waitFor();
  await field("文件工具").selectOption("both");
  await page.getByText("核对跨机上传文件",{exact:true}).click();
  await button("选择文件并计算摘要").click();
  await button("复制123 字节 · SHA-256").click();
  assert.equal(await page.evaluate(()=>window.copied.at(-1)),"a".repeat(64));
  await page.getByText("核对跨机上传文件",{exact:true}).click();
  await button("复制Codex 配置").click();
  const codex=await page.evaluate(()=>window.copied.at(-1));
  assert.match(codex,/ZTERMINAL_MCP_FILES = "both"/);
  assert.doesNotMatch(codex,/ops.invalid|ztdeploy|runner|ssh-ed25519|SHA256|12001|a{64}/);
  await button("Claude Code").click();
  await button("复制Claude Code 配置").click();
  const cfg=JSON.parse(await page.evaluate(()=>window.copied.at(-1)));
  assert.equal(cfg.mcpServers.zterminal.env.ZTERMINAL_BRIDGE_UID,"501");
  assert.equal(cfg.mcpServers.zterminal.env.ZTERMINAL_EXECUTOR,"deploy");
  if(process.env.ZT_SCREEN_DIR){
    await page.locator(".preferences").evaluate(el=>el.scrollTop=0);
    await page.setViewportSize({width:1100,height:920});
    await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/pair.png"});
  }
  await page.setViewportSize({width:540,height:560});
  const fits=()=>page.locator(".preferences").evaluate(el=>el.scrollWidth<=el.clientWidth+1);
  assert.ok(await fits());
  await page.evaluate(()=>window.blocked=true);
  await button("测试连接").click();
  await page.getByText(/指纹已变化/).waitFor();
  assert.equal(await page.getByText(/上传 · config-v1/).count(),0);
  await button("暂停代理").click();
  await page.getByText("本机代理未启动").waitFor();
  const pause=await page.evaluate(()=>window.requests.at(-1));
  assert.deepEqual(pause,{op:"pause",target:{name:"deploy",revision:"v1"}});
  await button("刷新配对列表").click();
  await field("当前配对").selectOption("logs");
  await page.getByText(/本机助手 UID 503/).waitFor();
  const logs=await field("Codex 配置").last().inputValue();
  assert.match(logs,/logs.sock/);
  assert.doesNotMatch(logs,/deploy|ZTERMINAL_MCP_FILES/);
  await button("停用并归档本机配对").click();
  await page.getByText("配对 Linux 执行机",{exact:true}).waitFor();
  assert.ok(await fits());
});

test("paired executor Linux settings open the existing native authorization flow",async t=>{
  const page=await pairingPage(t,"Linux");
  const button=name=>page.getByRole("button",{name,exact:true});
  await button("受管主机授权").click();
  await page.getByText(/个人主机请到「MCP 接入」登记 IDE，无需在此授权/).waitFor();
  await page.getByRole("button",{name:/订单测试机.*管理授权/}).click();
  await button("新建授权").click();
  await page.getByLabel("助手账号").selectOption("12003");
  await button("上传文件").click();
  assert.ok(await button("核对并授权").isDisabled());
  await button("核对异机文件摘要").click();
  await page.getByText("a".repeat(64),{exact:true}).waitFor();
  assert.ok(await button("核对并授权").isEnabled());
  await button("返回").click();
  await button("返回").click();
  await page.getByRole("button",{name:/订单测试机.*管理授权/}).waitFor();
  await button("模型与终端").click();
  await button("受管助手可访问的主机").waitFor();
});

test("real manuals collect opt-in AI and manual successes, review versions, stage without Enter and stop on failure", async t=>{
  const page=await macShell(t);
  await page.setViewportSize({width:1080,height:940});
  await page.evaluate(()=>{
    const prev=window.__TAURI_INTERNALS__.invoke;
    window.bookCalls=[];
    const catalog=[];
    let rows=[];
    window.__TAURI_INTERNALS__.invoke=async(command,args)=>{
      if(command==="mac_hosts")return {kind:"hosts",hosts:[]};
      if(command!=="manuals")return prev(command,args);
      const r=args.request;
      window.bookCalls.push(r);
      switch(r.op) {
        case "list":return catalog.slice();
        case "sources":
          rows=[...window.histories].reverse().map((e,i)=>({key:"source"+i,session:e.session,time:e.time,
            kind:e.source??"manual",command:e.command,cwd:null,bytes:null,sha256:null}));
          return {rows,session:r.session};
        case "save": {
          const record={...r.draft,id:"e".repeat(32),version:catalog.length+1,host:null,time:Date.now(),
            steps:r.draft.steps.map(edit=>({edit,source:rows.find(x=>x.key===edit.key)}))};
          catalog.push(record);
          return record;
        }
        case "plan":return {changed:false,commands:catalog.at(-1).steps.map(({edit,source},i)=>{
          const words=source.command.split(" ");
          if(edit.parameter!=null)words[edit.parameter]=r.values[i];
          return words.join(" ");
        })};
        case "delete":catalog.length=0;return null;
        default:throw Error(r.op);
      }
    };
  });
  const pane=page.locator(".pane.current");
  const field=pane.locator(".xterm-helper-textarea");
  const ask=pane.getByLabel("向 AI 提问",{exact:true});
  const question=async text=>{
    await field.focus();
    await page.keyboard.insertText(text);
    await ask.press("Enter");
  };
  const screenshot=async name=>{
    if(process.env.ZT_SCREEN_DIR)await page.screenshot({path:process.env.ZT_SCREEN_DIR+"/"+name+".png"});
  };
  await pane.locator(".xterm-rows").getByText(/dev@private/).first().waitFor();
  await pane.getByTitle("命令历史",{exact:true}).click();
  await pane.getByText("启用本次历史").click();
  await pane.getByText(/zsh · 历史/).waitFor();
  await page.keyboard.press("Escape");
  await question("根目录");
  await pane.getByText("执行并解读").waitFor();
  await page.keyboard.press("Enter");
  await ask.waitFor({state:"detached"});
  await page.evaluate(()=>window.finishStep(0,"root-volume 67Gi unused"));
  await pane.getByRole("note").getByText(/根分区还剩/).waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(()=>window.histories.length===1);
  assert.equal(await page.evaluate(()=>window.histories[0].source),"assistant");
  await field.focus();
  await page.keyboard.insertText("uptime");
  await page.waitForFunction(()=>document.querySelector(".xterm-rows").innerText.trim().endsWith("uptime"));
  await page.keyboard.press("Enter");
  await page.evaluate(()=>window.finishStep(0,"10 days"));
  await page.waitForFunction(()=>window.histories.length===2);
  await question("保存为手册");
  const library=page.getByRole("region",{name:"本机操作手册"});
  await library.locator('.mb-rows button[aria-pressed="true"]').waitFor();
  const steps=library.locator(".mb-steps article");
  assert.equal(await steps.count(),1);
  await library.locator(".mb-rows button").filter({hasText:"uptime"}).click();
  assert.equal(await steps.count(),2);
  await library.getByLabel("手册名称").fill("检查磁盘和负载");
  await library.getByLabel("用途说明").fill("部署前查看根分区剩余空间和系统负载");
  await library.getByLabel("前置条件与权限").fill("确认需要检查的挂载点");
  await steps.first().getByLabel("目的").fill("检查可用空间");
  await steps.first().getByLabel("核验方法").fill("可用空间大于 20 GiB");
  await steps.first().getByLabel("失败处理").fill("确认目标目录是否存在");
  await library.getByLabel("每次运行时填写").selectOption("2");
  await screenshot("manual-draft");
  await library.getByRole("button",{name:"保存手册",exact:true}).click();
  await library.getByLabel("第 1 步 · 绝对路径").fill("/var");
  const payload=await page.evaluate(()=>window.bookCalls.find(c=>c.op==="save"));
  assert.doesNotMatch(JSON.stringify(payload),/root-volume|df -h|uptime|67Gi|10 days|根目录/);
  const before=await page.evaluate(()=>window.keys.length);
  await library.getByRole("button",{name:"核对目标与参数"}).click();
  await library.getByText("开始逐步指引").waitFor();
  await page.setViewportSize({width:1080,height:1120});
  await screenshot("manual-review");
  await page.setViewportSize({width:540,height:800});
  assert.ok(await library.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await page.setViewportSize({width:1080,height:940});
  await library.getByText("开始逐步指引").click();
  const guide=pane.getByLabel("逐步执行手册");
  await guide.waitFor();
  assert.equal(await page.evaluate(()=>window.keys.length),before);
  await guide.getByText("填入终端").click();
  await guide.getByText("已填入，请核对后按回车").waitFor();
  await page.waitForFunction(()=>document.querySelector(".xterm-rows").innerText.trim().endsWith("df -h /var"));
  assert.deepEqual(await page.evaluate(n=>window.keys.slice(n),before),["\x1b[200~df -h /var\x1b[201~"]);
  assert.equal(await page.evaluate(()=>window.bookCalls.filter(c=>c.op==="plan"&&c.terminal===1).length),2);
  await screenshot("manual-guide");
  await page.keyboard.press("Enter");
  await page.evaluate(()=>window.finishStep(7,"failed"));
  await guide.getByText(/退出码 7/).waitFor();
  await guide.getByText(/确认目标目录是否存在/).waitFor();
  await page.waitForFunction(()=>window.histories.length===3);
  assert.equal(await page.evaluate(()=>window.histories[0].source),"book");
  assert.deepEqual(await page.evaluate(n=>window.keys.slice(n+1),before),["\r"]);
  await guide.getByLabel("结束指引").click();
  await question("按上次的方法检查磁盘");
  await library.getByTitle("编辑手册").click();
  assert.equal(await page.evaluate(()=>window.asks.length),1);
  await library.getByLabel("手册名称").fill("检查磁盘与负载");
  await library.getByText("保存为 v2").click();
  await library.getByText(/标题已修改/).waitFor();
  await library.getByLabel("手册版本").selectOption("1");
  await library.getByText(/历史版本仅供阅读/).waitFor();
  assert.equal(await library.getByText("核对目标与参数").count(),0);
  await library.getByLabel("手册版本").selectOption("2");
  await library.getByTitle("删除手册").click();
  await library.getByRole("button",{name:"确认删除"}).click();
  await library.getByText("从一次成功的操作开始").waitFor();
  assert.equal(await page.evaluate(()=>window.histories.length),3);
});

test("manual transfer receipts remain metadata and switching SSH machines requires fresh review", async t=>{
  const page=await createPage(t);
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,"userAgent",{value:"Macintosh"});
    window.isTauri=true;
    const host=(id,alias)=>({id,revision:"v1",fingerprint:"pin",profile:{
      alias,environment:"test",login:"ops",address:id+".invalid",port:22,method:"password",
    }});
    const targets=[host("new","备用机"),host("old","原主机")];
    const ready=new Set();
    let next=0;
    window.invocations=[];
    const receipt={key:"task_fixture",kind:"upload",session:"",time:12340,bytes:24,
      sha256:"c".repeat(64),command:null,cwd:null};
    window.__TAURI_INTERNALS__={invoke:async(cmd,args)=>{
      if(cmd==="mac_hosts")return {kind:"hosts",hosts:targets};
      if(cmd==="open_terminal")return {id:++next,tag:"b1".repeat(16)};
      if(cmd==="terminal_read"){
        if(ready.has(args.id))return new Promise(()=>{});
        ready.add(args.id);return {kind:"ready"};
      }
      if(cmd==="mac_file_tasks")return [{host_id:"old",id:"fixture",name:"fixture.bin",remote:"/srv/fixture.bin",
        host:"原主机\nops@old.invalid",status:"completed",upload:true,phase:"complete",bytes:24,total:24,created:12}];
      if(cmd==="manuals"){
        const r=args.request;
        window.invocations.push(r);
        if(r.op==="list")return [];
        if(r.op==="sources")return {rows:[receipt],session:null};
        if(r.op==="save")return {...r.draft,host:"old",time:12345,id:"a".repeat(32),version:1,
          steps:r.draft.steps.map(edit=>({edit,source:receipt}))};
        if(r.op==="plan")return {changed:true,commands:[null]};
      }
      if(cmd==="mac_transfer"||cmd==="mac_model"&&args.request.op!=="read"||cmd==="terminal_input"&&args.frame.op==="data")
        window.invocations.push({op:"unexpected_side_effect"});
    }};
  });
  await visit(page,"http://zt.invalid",true);
  await page.locator(".live-footer").getByText("已连接").waitFor();
  await page.getByTitle("新建标签",{exact:true}).click();
  await page.getByRole("button",{name:"连接",exact:true}).first().click();
  await page.locator(".pane.current .live-footer").getByText("已连接").waitFor();
  await menu(page,"任务记录");
  await page.getByRole("button",{name:"整理为手册",exact:true}).click();
  const library=page.getByRole("region",{name:"本机操作手册"});
  await library.locator(".mb-editor").getByText(/SHA-256/).waitFor();
  assert.doesNotMatch(await library.innerText(),/fixture\.bin/);
  await library.getByLabel("手册名称").fill("核对制品");
  await library.getByText("保存手册",{exact:true}).click();
  const target=library.locator(".mb-run select");
  await target.waitFor();
  assert.equal(await target.inputValue(),"");
  assert.match(await target.innerText(),/备用机/);
  assert.doesNotMatch(await target.innerText(),/本地/);
  await target.selectOption({index:1});
  await library.getByText("核对目标与参数").click();
  const start=library.getByText("开始逐步指引");
  await start.waitFor();
  assert.ok(await start.isDisabled());
  await library.getByRole("checkbox",{name:/已换主机/}).check();
  await start.click();
  const guide=page.getByLabel("逐步执行手册");
  await guide.getByText("已人工核对").click();
  await guide.getByText(/指引结束/).waitFor();
  const calls=await page.evaluate(()=>window.invocations);
  assert.deepEqual(calls.find(r=>r.op==="sources").target,{host_id:"old",revision:"v1"});
  const plans=calls.filter(r=>r.op==="plan");
  assert.equal(plans.length,2);
  assert.ok(plans.every(r=>r.target.host_id==="new"&&r.terminal===2));
  assert.doesNotMatch(JSON.stringify(calls),/unexpected_side_effect|fixture\.bin|ops@|\.invalid/);
});

test("Linux and Windows local and paired MCP inspection builds only scoped CLI and MCP manual previews",async t=>{
  for (const [platform,paired] of [["Linux",false],["Windows NT 10.0",true],["Windows NT 10.0",false]]) {
    const page=await pairingPage(t,platform);
    const linux=platform==="Linux";
    const button=name=>page.getByRole("button",{name,exact:true});
    await button("MCP 接入").click();
    await button("高级接入").click();
    const code=linux?"linux:12001":paired?"S-1-5-21-1-2-3-501:S-1-5-21-1-2-3-502:deploy":"windows:S-1-5-21-1-2-3-12003";
    await button(paired?"已配对执行机":"本机受管").click();
    await page.getByLabel(linux?"服务 UID":paired?"MCP 接入码":"服务 SID",{exact:true}).fill(paired?code:code.split(":")[1]);
    await page.getByLabel("文件工具").selectOption("both");
    await button("检查可用权限").click();
    await button("添加步骤 verify").click();
    await button("添加步骤 artifact").click();
    const guard = page.getByLabel("将首步用作前置检查");
    await guard.check();
    await page.getByPlaceholder("只填写文件名").fill("verified.conf");
    await button("复制zterminal_runbook 预览参数").click();
    assert.equal(JSON.parse(await page.evaluate(()=>window.copied.at(-1))).manual.preflight,true);
    await button("上移第 2 步").click();
    assert.equal(await guard.count(),0);
    const source=page.getByPlaceholder("只填写文件名");
    await source.fill("../unsafe");
    assert.equal(await button("复制zterminal_runbook 预览参数").count(),0);
    await source.fill("配置 样例.conf");
    await button("复制zterminal_runbook 预览参数").click();
    const preview=JSON.parse(await page.evaluate(()=>window.copied.at(-1)));
    assert.equal(preview.mode,"preview");
    assert.equal(preview.manual.host_id,"server-ab");
    assert.equal(preview.manual.preflight,undefined);
    assert.deepEqual(preview.manual.steps,[{action:"upload",scope:"artifact",file:"配置 样例.conf"},{action:"run_check",scope:"verify"}]);
    await button("CLI").click();
    await button("复制手册 JSON").click();
    assert.deepEqual(JSON.parse(await page.evaluate(()=>window.copied.at(-1))),preview.manual);
    assert.deepEqual(await page.evaluate(()=>window.checkedRoute),{code});
    assert.ok((await page.evaluate(()=>window.requests)).every(x=>x.action==="scan"));
    await button("本机服务").click();
    assert.equal(await button("复制手册 JSON").count(),0);
  }
});

async function managedMcp(t, win=false) {
  const page = await pairingPage(t, win ? "Windows NT 10.0" : "Linux");
  const button = name => page.getByRole("button", { name, exact:true });
  await button("MCP 接入").click();
  await button("高级接入").click();
  await button("本机受管").click();
  await page.getByLabel(win ? "服务 SID" : "服务 UID", {exact:true}).fill(win ? "S-1-5-21-1-2-3-12003" : "12001");
  await button("检查可用权限").waitFor();
  const panel = page.getByRole("region",{name:"接入自检与无头手册"});
  const preview = async () => {
    await button("复制zterminal_runbook 预览参数").click();
    return JSON.parse(await page.evaluate(()=>window.copied.at(-1))).manual;
  };
  return { page, button, panel, preview };
}

test("M1 rescanning does not expand a deliberate selection of MCP clients", async t => {
  const {page,button} = await managedMcp(t);
  const check = name => page.getByRole("checkbox",{name,exact:true});
  await check("全选可注册项").uncheck();
  await check("Codex").check();
  await page.getByLabel("文件工具").selectOption("both");
  await check("Codex").waitFor();
  const selected = () => page.locator(".mcp-client input:checked").evaluateAll(els => els.map(n => n.ariaLabel));
  assert.deepEqual(await selected(), ["Codex"]);
  await button("重新检测").click();
  await check("Codex").waitFor();
  assert.deepEqual(await selected(), ["Codex"]);
  await button("一键注册（1）").click();
  assert.deepEqual(await page.evaluate(()=>window.requests.at(-1).clients),["codex"]);
  await button("重新检测").click();
  await check("Codex").waitFor();
  assert.deepEqual(await selected(), []);
});

test("M4 slow scan keeps a draft and its run ID, while changes of tool scope invalidate the preview",async t=>{
  const {page,button,panel,preview} = await managedMcp(t);
  await page.getByLabel("文件工具").selectOption("both");
  await button("检查可用权限").click();
  await button("添加步骤 verify").click();
  await button("添加步骤 artifact").click();
  const name = page.getByPlaceholder("只填写文件名");
  await name.fill("verified.conf");
  await page.getByLabel("将首步用作前置检查").check();
  const before=await preview();
  await page.evaluate(()=>{
    const old=window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke=async(c,a)=>{
      if(c==="mcp_clients") await new Promise(resolve=>setTimeout(resolve,250));
      return old(c,a);
    };
  });
  await button("重新检测").click();
  await button("检查可用权限").click();
  await button("添加步骤 verify").waitFor();
  assert.equal(await name.count(),1);
  assert.equal(await name.inputValue(),"verified.conf");
  assert.deepEqual(await preview(),before);
  await page.getByLabel("文件工具").selectOption("download");
  await button("检查可用权限").click();
  await panel.getByText(/此步骤当前不可用/).waitFor();
  assert.equal(await button("复制zterminal_runbook 预览参数").count(),0);
  await page.getByLabel("文件工具").selectOption("both");
  await button("检查可用权限").click();
  assert.deepEqual(await preview(),before);
});

test("M5 preview uses current approval requirements in both directions", async t=>{
  const {page,button,panel,preview}=await managedMcp(t);
  await button("检查可用权限").click();
  await button("添加步骤 verify").click();
  const before=await preview();
  await page.evaluate(()=>{
    const orig=window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke=async(cmd,args)=>{
      const out=await orig(cmd,args);
      if(cmd==="mcp_diagnostics"){
        window.needsReview=!window.needsReview;
        out.hosts[0].permissions.find(p=>p.scope==="verify").review_required=window.needsReview;
      }
      return out;
    };
  });
  await button("检查可用权限").click();
  await panel.getByText(/超时.*逐次审批/).waitFor();
  assert.match(await panel.innerText(), /mode=request/);
  assert.deepEqual(await preview(),before);
  await button("检查可用权限").click();
  await panel.getByText(/超时.*逐次审批/).waitFor({state:"hidden"});
  assert.doesNotMatch(await panel.innerText(), /mode=request/);
});

test("M6 Windows successful MCP inspection and failure have distinct status",async t=>{
  const {page,button,panel} = await managedMcp(t,true);
  await button("检查可用权限").click();
  const status=panel.getByRole("status");
  await status.waitFor();
  assert.match(await status.innerText(),/已连接.*本机服务.*1 台主机/);
  assert.doesNotMatch(await status.innerText(),/未能|失败/);
  await page.evaluate(()=>{
    const old=window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke=(c,a)=>c==="mcp_diagnostics"?Promise.reject("failed"):old(c,a);
  });
  await button("检查可用权限").click();
  await panel.getByRole("alert").getByText(/未能读取本机授权/).or(panel.getByText(/未能读取本机授权/)).waitFor();
  assert.equal(await status.count(),0);
});

test("M4 keeps the selected host and separates drafts across scans, lost grants and transient errors", async t => {
  const {page,button,panel,preview} = await managedMcp(t);
  await page.evaluate(() => {
    const old = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (name, args) => {
      const response = await old(name,args);
      if (name !== "mcp_diagnostics") return response;
      if (window.mode === "error") throw "failed";
      const a = response.hosts[0];
      if (window.mode !== "lost") response.hosts.push({...a,id:"server-2",alias:"第二台"});
      if (window.mode === "files") a.permissions = a.permissions.filter(p=>p.action==="upload");
      return response;
    };
  });
  const inspect = async mode => {
    await page.evaluate(m=>{window.mode=m;},mode);
    await button("检查可用权限").click();
  };
  await inspect();
  const hosts = panel.getByLabel("授权主机");
  await hosts.selectOption("server-2");
  await button("添加步骤 verify").click();
  const original = await preview();
  assert.equal(original.host_id,"server-2");
  await button("重新检测").click();
  await inspect();
  assert.deepEqual(await preview(),original);
  await inspect("error");
  await panel.getByText(/保留草稿/).waitFor();
  assert.equal(await panel.locator(".runbook-steps").count(),0);
  await inspect("lost");
  await panel.getByText(/已暂停草稿的全部步骤/).waitFor();
  assert.equal(await button("复制zterminal_runbook 预览参数").count(),0);
  await inspect("files");
  assert.deepEqual(await preview(),original);
  await hosts.selectOption("server-ab");
  await panel.getByText("对应文件工具未启用").waitFor();
  assert.equal(await panel.locator(".runbook-steps").count(),0);
  assert.ok(await button("添加步骤 artifact").isDisabled());
  await hosts.selectOption("server-2");
  assert.deepEqual(await preview(),original);
  await panel.getByText("目标主机未连接测试").waitFor();
  await page.getByLabel("服务 UID",{exact:true}).fill("12002");
  await page.getByLabel("服务 UID",{exact:true}).fill("12001");
  await inspect();
  await button("添加步骤 verify").waitFor();
  assert.equal(await panel.locator(".runbook-steps").count(),0);
});

test("M1 excludes a changed client and a newly discovered IDE until explicitly selected", async t => {
  const {page, button} = await managedMcp(t);
  await page.evaluate(()=>{
    const old = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (name,args) => {
      const response = await old(name,args);
      if(name==="mcp_clients" && args.request.action==="scan"){
        response.clients.find(c=>c.id==="gemini").state="available";
        response.clients.find(c=>c.id==="codex").state="conflict";
      }
      return response;
    };
  });
  await button("重新检测").click();
  const gemini = page.getByRole("checkbox",{name:"Gemini CLI"});
  await gemini.waitFor();
  assert.ok(!await gemini.isChecked());
  await page.getByRole("button",{name:/一键注册（\d+）/}).click();
  const ids = await page.evaluate(()=>window.requests.at(-1).clients);
  assert.ok(ids.length && !ids.includes("codex") && !ids.includes("gemini"));
});

test("personal steps stay local and can only become a draft after mapping current approvals", async t => {
  const page = await pairingPage(t, "Linux");
  const button = name => page.getByRole("button", { name, exact: true });
  await page.evaluate(() => {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.localBookReads = [];
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command !== "manuals") return original(command, args);
      window.localBookReads.push(args.request);
      const edition = {
        title: "复核发布", id: "local", version: 2, host: "other-host",
        steps: ["manual", "upload", "download"].map((kind, i) => ({
          source: { kind, command: i === 0 ? "cat /private/local-only" : null, cwd: "/private/never-send" },
          edit: { purpose: "本地说明" + i, verify: "检查回执", on_failure: "原地停止", parameter: i ? null : 1 },
        })),
      };
      return [edition, { ...edition, title: "旧版", version: 1 }];
    };
  });
  await button("MCP 接入").click();
  await button("高级接入").click();
  await button("本机受管").click();
  await page.getByLabel("服务 UID", { exact:true }).fill("12001");
  const tools = page.getByLabel("文件工具");
  await tools.selectOption("both");
  await button("检查可用权限").click();
  await button("从个人手册整理").click();
  const books = page.getByRole("combobox", { name:"本机手册" });
  assert.equal(await books.locator("option").count(), 2);
  await books.selectOption("0");
  const source = page.getByRole("region", { name: "个人手册核对" });
  await source.getByText(/复核发布.*v2.*订单测试机/).waitFor();
  assert.doesNotMatch(await source.innerText(), /private|cat |other-host/);
  const step = n => source.getByLabel("第 " + n + " 步对应的操作");
  assert.equal(await step(1).inputValue(), "");
  assert.equal(await step(1).locator("option[value='upload:artifact']").count(), 0);
  assert.equal(await step(3).locator("option").count(), 2);
  await step(1).selectOption("run_check:verify");
  await step(2).selectOption("upload:artifact");
  const generate = source.getByRole("button", { name: /生成无头草稿/ });
  assert.ok(await generate.isDisabled());
  await step(3).selectOption("note");
  assert.ok(await generate.isEnabled());
  await tools.selectOption("download");
  await button("检查可用权限").click();
  await step(2).waitFor();
  assert.equal(await step(1).inputValue(), "run_check:verify");
  assert.ok(await generate.isDisabled());
  await tools.selectOption("both");
  await button("检查可用权限").click();
  await generate.click();
  const copy = button("复制zterminal_runbook 预览参数");
  assert.equal(await copy.count(), 0);
  await page.getByPlaceholder("只填写文件名").fill("reviewed.txt");
  await copy.click();
  const captured = await page.evaluate(() => ({ reads: window.localBookReads, payload: window.copied.at(-1) }));
  assert.deepEqual(captured.reads, [{op:"list"}]);
  assert.doesNotMatch(captured.payload,/private|other-host|检查回执|原地停止|本地说明|command|download|parameter/);
  const { manual, mode } = JSON.parse(captured.payload);
  assert.equal(mode, "preview");
  assert.equal(manual.host_id,"server-ab");
  assert.deepEqual(manual.steps, [{ action:"run_check", scope:"verify" }, { action:"upload", scope:"artifact", file:"reviewed.txt" }]);
  await source.getByText(/仅作说明 · 不执行/).waitFor();
  await button("移除本地说明").click();
  assert.equal(await source.count(), 0);
  assert.equal(await page.getByPlaceholder("只填写文件名").inputValue(), "reviewed.txt");
});
