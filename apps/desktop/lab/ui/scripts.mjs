import assert from "node:assert/strict";
import { test } from "node:test";
import { shellFixture } from "./fixtures.mjs";

const question = "检查各分区并汇总使用率最高的目录";
const plan = "逐个检查分区，汇总使用率最高的目录。只读取磁盘统计。";
const bash = "set -euo pipefail\nfor path in / /var; do\n  df -P \"$path\" | tail -1\ndone | sort -k5,5nr | head -1";
const ps = "$drives = Get-PSDrive -PSProvider FileSystem\nforeach ($d in $drives) {\n  Write-Output $d.Used\n}";

async function setup(t, platform = "Macintosh") {
  const page = await shellFixture(t, platform, "private-host");
  const pane = page.locator(".pane.current");
  const win = platform.startsWith("Windows");
  await pane.locator(".xterm-rows").getByText(win ? /Fixture/ : /private-host/).first().waitFor();
  await page.evaluate(({script, text, engine}) => {
    const api = window.__TAURI_INTERNALS__;
    const invoke = api.invoke;
    window.scripts = [];
    window.review = [];
    api.invoke = async (cmd, args) => {
      if (cmd === "mac_model" && args.request.op === "ask") {
        window.asks.push(args.request);
        const answer = window.answers?.shift() ?? JSON.stringify({text, command:null, script});
        return {kind:"answer", revision:"v1", model:"example", answer};
      }
      if (cmd === "terminal_script") {
        const {id, request:r} = args;
        if (r.op === "inspect") {
          window.review.push(id);
          if (window.unsupported) throw "script_unsupported";
          return {job:1, engine, remote:false, directory:engine === "bash" ? 4 : null};
        }
        if (r.op === "stop") {
          window.stopped = {id, ...r};
          window.abort("script_stopped");
          return;
        }
        if (r.op !== "run") throw Error(r.op);
        window.scripts.push({id, ...r});
        args.progress.onmessage({output:"收集分区数据…",truncated:false,exit_code:null});
        return new Promise((accept, reject) => {
          window.abort = reject;
          window.complete = (output="91% /\n", exit_code=0, truncated=false) => accept({output, truncated, exit_code});
        });
      }
      return invoke(cmd, args);
    };
  }, {text:plan, script:win ? ps : bash, engine:win ? "powershell" : "bash"});
  const input = pane.locator(".xterm-helper-textarea");
  const ask = async () => {
    await input.focus();
    await page.keyboard.insertText(question);
    await pane.getByLabel("向 AI 提问", {exact:true}).press("Enter");
    await pane.getByText(plan, {exact:true}).waitFor();
    await pane.getByRole("button", {name:/查看 .*脚本/}).waitFor();
  };
  return {page, pane, ask, input};
}

for (const platform of ["Macintosh","Linux","Windows NT 10.0"]) {
  test(platform+" natural-language scripts are reviewed once, run outside the PTY and summarized once", async t => {
    const {page, pane, ask} = await setup(t, platform);
    const win = platform.startsWith("Windows");
    const shot = async name => {
      if (process.env.ZT_SCRIPT_IMAGES && platform==="Macintosh")
        await page.screenshot({path:process.env.ZT_SCRIPT_IMAGES+"/"+name+".png"});
    };
    await ask();
    await shot("plan");
    assert.equal(await pane.getByRole("button", {name:/执行脚本|执行建议/}).count(),0);
    await page.keyboard.press("Enter");
    const code = pane.getByLabel("脚本内容");
    await code.waitFor();
    assert.ok(await code.locator(".cm-line span").count());
    assert.deepEqual(await page.evaluate(()=>window.scripts), []);
    await shot("editor");
    if (platform==="Macintosh") await page.keyboard.press("Meta+Enter");
    else await pane.getByRole("button", {name:/执行脚本/}).click();
    await pane.getByText("收集分区数据…").waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(()=>window.scripts), [{
      id:1, op:"run", job:1, engine:win?"powershell":"bash",
      directory:win?null:4, revision:"v1", script:win?ps:bash,
    }]);
    await page.evaluate(()=>window.complete());
    await pane.getByText("执行完成 · 退出码 0").waitFor();
    await pane.getByText("使用率是 91%。",{exact:true}).waitFor();
    await shot("results");
    assert.equal(await pane.getByLabel("向 AI 提问", {exact:true}).evaluate(e=>document.activeElement===e),true);
    await pane.getByRole("button",{name:/查看 .*脚本/}).click();
    await pane.getByTitle("最近问答").click();
    await pane.getByTitle("最近问答").click();
    await pane.getByText("使用率是 91%。",{exact:true}).waitFor();
    const [calls,keys,asks] = await page.evaluate(()=>[window.explanations, window.keys, window.asks]);
    assert.deepEqual(calls,[{op:"explain", target:"output", question, text:"91% /", exit_code:0, sample:"visible", revision:"v1"}]);
    assert.deepEqual(keys,[]);
    assert.match(asks[0].context, win ? /PowerShell 5\.1/ : /脚本解释器 Bash/);
    assert.doesNotMatch(JSON.stringify(asks),/private-host|Fixture|\/home\/dev/);
    assert.equal(await pane.getByRole("button",{name:/执行脚本/}).count(),0);
  });
}

test("a clarification can change a command into a reviewed script without executing the earlier suggestion", async t => {
  const {page, pane, input} = await setup(t);
  const questions = ["检查磁盘空间", "分别检查两个目录并汇总使用率", "根目录和 /var，只读"];
  const answers = [
    JSON.stringify({text:"列出各分区。", command:"df -h", script:null}),
    JSON.stringify({text:"需要检查哪两个目录？", command:null, script:null}),
    plan+"\n\n```bash\n"+bash+"\n```",
  ];
  await page.evaluate(replies=>{window.answers=replies;}, answers);
  const field = pane.getByLabel("向 AI 提问", {exact:true});
  await input.focus();
  await page.keyboard.insertText(questions[0]);
  await field.press("Enter");
  await pane.getByRole("button",{name:"执行建议"}).waitFor();
  await field.fill(questions[1]);
  await field.press("Enter");
  await pane.getByText("需要检查哪两个目录？",{exact:true}).waitFor();
  await pane.getByText("本次未执行命令",{exact:true}).waitFor();
  assert.equal(await pane.getByRole("button",{name:/执行脚本|执行建议/}).count(),0);
  await field.fill(questions[2]);
  await field.press("Enter");
  await pane.getByText(plan,{exact:true}).waitFor();
  assert.equal(await pane.getByText("本次未执行命令",{exact:true}).count(), 0);
  await field.press("Enter");
  await pane.getByLabel("脚本内容").waitFor();
  assert.deepEqual(await page.evaluate(()=>[window.keys,window.scripts]), [[],[]]);
  await pane.getByRole("button",{name:/执行脚本/}).click();
  await page.waitForFunction(()=>!!window.complete);
  await page.evaluate(()=>window.complete());
  await pane.getByText("使用率是 91%。",{exact:true}).waitFor();
  const [asks, summaries, keys, scripts] = await page.evaluate(()=>[
    window.asks, window.explanations, window.keys, window.scripts,
  ]);
  assert.deepEqual(asks[2].history, questions.slice(0,2).map((question,i)=>({question,answer:answers[i]})));
  assert.deepEqual(keys,[]);
  assert.deepEqual(scripts.map(run=>run.script),[bash+"\n"]);
  assert.deepEqual(summaries.map(s=>s.question),[questions.join("\n")]);
});

test("only the reviewed edit runs and no edited script or result is sent to the model", async t => {
  const {page,pane,ask}=await setup(t);
  await ask();
  await page.keyboard.press("Enter");
  await pane.getByLabel("脚本内容").waitFor();
  await page.keyboard.insertText("# private edit");
  await page.keyboard.press("Enter");
  await pane.getByText(/已编辑/).first().waitFor();
  assert.deepEqual(await page.evaluate(()=>window.scripts),[]);
  await pane.getByRole("button",{name:/执行脚本/}).click();
  await page.waitForFunction(()=>!!window.complete);
  await page.evaluate(()=>window.complete());
  await pane.getByText(/未自动发送结果/).waitFor();
  await page.keyboard.press("Escape");
  await pane.locator(".ai-prompt").waitFor({state:"detached"});
  const [calls, scripts, keys]=await page.evaluate(()=>[window.explanations,window.scripts,window.keys]);
  assert.equal(scripts.length,1);
  assert.match(scripts[0].script,/private edit/);
  assert.deepEqual([calls,keys],[[],[]]);
  await pane.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText("刚才执行了什么");
  await pane.getByLabel("向 AI 提问",{exact:true}).press("Enter");
  await page.waitForFunction(()=>window.asks.length===2);
  assert.doesNotMatch(JSON.stringify(await page.evaluate(()=>window.asks[1])), /results|private edit|91%/);
});

test("training suitability follows two real script results across questions, without replaying either", async t => {
  const {page,pane,input}=await setup(t);
  const goal = "看看我电脑是否适合用来训练小模型";
  const more = "再检查可用磁盘，结合刚才的配置判断";
  const field = pane.getByLabel("向 AI 提问", {exact:true});
  const check = "sysctl -n machdep.cpu.brand_string\nsysctl -n hw.memsize";
  await page.evaluate(({check}) => {
    window.answers = [
      {text:"查看芯片和内存。",script:check},
      {text:"48 GB 可以微调小模型。"},
      {text:"再检查磁盘。",script:"df -h /\ndf -h /tmp"},
      {text:"可先尝试低秩微调，留意系统开销。"},
      {text:"新的问题。"},
    ].map(a=>JSON.stringify(a));
    const api = window.__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = (cmd, args) => {
      if (cmd === "mac_model" && args.request.op === "explain") {
        window.explanations.push(args.request);
        return { kind:"explanation", revision:"v1", text: window.explanations.length === 1
          ? "可以尝试 LoRA。还要看磁盘余量。" : "还剩 120 GiB。" };
      }
      return invoke(cmd,args);
    };
  }, {check});
  const run = async (index,output) => {
    await pane.getByRole("button",{name:/查看 Bash 脚本/}).click();
    await pane.getByRole("button",{name:/执行脚本/}).click();
    await page.waitForFunction(count=>window.scripts.length===count,index);
    await page.evaluate(data=>window.complete(data),output);
  };
  await input.focus();
  await page.keyboard.insertText(goal);
  await field.press("Enter");
  await run(1, "Apple M4 Pro\n48 GB\n/Users/person1/private\nhost 192.0.2.123");
  await pane.getByText("可以尝试 LoRA。",{exact:true}).waitFor();
  await field.fill("那可以用什么方式微调？");
  await pane.getByText("追问将带上 1 次执行结果").click();
  await pane.locator(".ai-results pre").getByText(/Apple M4 Pro/).waitFor();
  if (process.env.ZT_SCRIPT_IMAGES) await page.screenshot({path:process.env.ZT_SCRIPT_IMAGES+"/follow-up.png"});
  await field.press("Enter");
  await pane.getByText("48 GB 可以微调小模型。",{exact:true}).waitFor();
  await field.press("Escape");
  await field.waitFor({state:"detached"});
  await input.focus();
  await page.keyboard.insertText(more);
  await field.press("Enter");
  await run(2,"Available 120 GiB");
  await pane.getByText("还剩 120 GiB。",{exact:true}).waitFor();
  await field.fill("综合以上，怎么选？");
  await pane.getByText("追问将带上 2 次执行结果").waitFor();
  await field.press("Enter");
  await pane.getByText("可先尝试低秩微调，留意系统开销。",{exact:true}).waitFor();
  const [asks,summaries,runs,keys]=await page.evaluate(()=>[window.asks,window.explanations,window.scripts,window.keys]);
  assert.equal(runs.length,2);
  assert.deepEqual(keys,[]);
  assert.equal(summaries.length,2);
  assert.equal(summaries[0].question,goal);
  assert.equal(summaries[1].question,goal+"\n"+more);
  assert.equal(asks[1].results.length,1);
  const [first,second]=asks[3].results;
  assert.deepEqual(first,asks[1].results[0]);
  assert.equal(first.question,goal);
  assert.equal(first.interpretation,"可以尝试 LoRA。还要看磁盘余量。");
  assert.equal(first.output,"Apple M4 Pro\n48 GB\n/Users/<用户>/private\nhost [IPv4_1]");
  assert.equal(first.exit_code,0);
  assert.equal(second.output,"Available 120 GiB");
  assert.equal(second.question,summaries[1].question);
  assert.doesNotMatch(JSON.stringify(asks[3].results),/sysctl|person1|192\.0\.2\.123|收集分区数据|restore/);
  await field.fill("换个话题");
  await pane.getByRole("button",{name:"移除结果"}).click();
  await field.press("Enter");
  await pane.getByText("新的问题。",{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>"results" in window.asks.at(-1)),false);
});

test("result memory is limited to three recent runs, excludes blocked captures, and expires without a new submission", async t => {
  const {page,pane,ask}=await setup(t);
  const field=pane.getByLabel("向 AI 提问",{exact:true});
  await ask();
  for(const [i,output] of ["disk 1","disk 2","token=secret-fixture","disk 4","disk 5"].entries()){
    if(i){
      await field.fill("重新检查");
      await field.press("Enter");
    }
    await pane.getByRole("button",{name:/查看 Bash 脚本/}).click();
    await pane.getByRole("button",{name:/执行脚本/}).click();
    await page.waitForFunction(n=>window.scripts.length===n,i+1);
    await page.evaluate(text=>window.complete(text),output);
    await pane.getByText(i===2?/敏感内容，未发送/:/使用率是 91%/).first().waitFor();
  }
  await field.fill("比较磁盘");
  await pane.getByText("追问将带上 3 次执行结果").waitFor();
  await field.press("Enter");
  await page.waitForFunction(()=>window.asks.length===6);
  const calls=await page.evaluate(()=>window.asks);
  assert.deepEqual(calls[5].results.map(item=>item.output),["disk 2","disk 4","disk 5"]);
  assert.doesNotMatch(JSON.stringify(calls),/secret-fixture/);
  await page.evaluate(()=>{const now=Date.now();Date.now=()=>now+901000;});
  await field.fill("过期后重新询问");
  await field.press("Enter");
  await page.waitForFunction(()=>window.asks.length===7);
  assert.equal(await page.evaluate(()=>window.asks.at(-1).results), undefined);
});

test("a quick follow-up can use a failed script's filtered output before explanation, and clearing prevents late restoration", async t => {
  const {page,pane,ask,input}=await setup(t);
  const field = pane.getByLabel("向 AI 提问", {exact:true});
  await page.evaluate(()=>{
    const api=window.__TAURI_INTERNALS__, invoke=api.invoke;
    api.invoke=(cmd,args)=>{
      if(cmd==="mac_model" && args.request.op==="explain")
        return new Promise(resolve=>{window.resolveLate=()=>resolve({kind:"explanation",text:"迟到的回复"});});
      return invoke(cmd,args);
    };
  });
  await ask();
  await pane.getByRole("button",{name:/查看 Bash 脚本/}).click();
  await pane.getByRole("button",{name:/执行脚本/}).click();
  await page.waitForFunction(()=>!!window.complete);
  await page.evaluate(()=>window.complete("permission denied",13));
  await page.waitForFunction(()=>!!window.resolveLate);
  await field.fill("为什么失败");
  await field.press("Enter");
  await page.waitForFunction(()=>window.asks.length===2);
  const [seen]=await page.evaluate(()=>window.asks[1].results);
  assert.equal(seen.output,"permission denied");
  assert.equal(seen.exit_code,13);
  assert.equal(seen.interpretation,undefined);
  await pane.getByTitle("最近问答").click();
  await pane.getByRole("button",{name:"清空对话"}).click();
  await page.evaluate(()=>window.resolveLate());
  await field.press("Escape");
  await input.focus();
  await page.keyboard.insertText("再看看");
  await field.press("Enter");
  await page.waitForFunction(()=>window.asks.length===3);
  const next=await page.evaluate(()=>window.asks[2]);
  assert.deepEqual(next.history,[]);
  assert.equal(next.results,undefined);
  assert.doesNotMatch(JSON.stringify(next),/迟到|denied/);
});

test("cancel only the active script, without submitting keys or a summary", async t => {
  const {page,pane,ask}=await setup(t);
  await ask();
  await page.keyboard.press("Enter");
  await pane.getByRole("button",{name:/执行脚本/}).click();
  await pane.getByText("收集分区数据…").waitFor();
  await pane.getByRole("button",{name:"停止",exact:true}).click();
  await pane.getByText(/已请求停止/).waitFor();
  assert.deepEqual(await page.evaluate(()=>[window.stopped, window.keys, window.explanations]),[{id:1,op:"stop",job:1},[],[]]);
});

test("unsupported channels and changed prompts cannot silently fall back to PTY or local execution", async t => {
  const {page,pane,ask}=await setup(t);
  await page.evaluate(()=>{ window.unsupported=true; });
  await ask();
  await pane.getByText(/此连接仅可查看和复制/).waitFor();
  await page.keyboard.press("Enter");
  await pane.getByLabel("脚本内容").waitFor();
  assert.equal(await pane.getByRole("button",{name:/执行脚本/}).count(),0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.evaluate(()=>{ window.unsupported=false; });
  await ask();
  await page.keyboard.press("Enter");
  await pane.getByLabel("脚本内容").waitFor();
  await page.evaluate(()=>window.recall("partial"));
  await pane.locator(".xterm-rows").getByText(/partial/).first().waitFor();
  await pane.getByRole("button",{name:/执行脚本/}).click();
  await pane.getByText(/执行目录或会话已变化/).waitFor();
  assert.deepEqual(await page.evaluate(()=>[window.scripts,window.keys]), [[],[]]);
});
