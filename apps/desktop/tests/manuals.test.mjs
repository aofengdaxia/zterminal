import { test } from "node:test";
import assert from "node:assert/strict";
import { bookIntent, changes, defaultParameter, findBooks, includeSources, instruction, selectedSources } from "../src/manuals.ts";
import { ManualSession, manualTerminal } from "../src/manualRuntime.ts";

const row=(key, kind, time, session="current")=>({key,kind,time,session,
  command:kind==="assistant"?"df -h /":kind==="manual"?"uptime":null});
const rows=[row("original","manual",1),row("old","assistant",2,"other"),row("missing","gap",3),
  row("new","assistant",4),row("task_abc","upload",5,"")];
test("local manual intent matches explicit requests and leaves ordinary questions to the assistant",()=>{
  for(const q of ["保存为手册","把刚才的操作整理成手册","请帮我把这些命令生成一份教程"])
    assert.deepEqual(bookIntent(q),{draft:true});
  for(const q of ["按上次的方法检查磁盘","用之前的做法部署 Docker","查找磁盘手册","打开操作手册"])
    assert.deepEqual(bookIntent(q),{query:q});
  for(const q of ["我上次执行了什么？","如何编写教程","查询磁盘","docker ps"])assert.equal(bookIntent(q),undefined);
  const books=[{title:"检查磁盘和负载",description:"部署前检查剩余空间",id:"d11abc"},
    {title:"安装 Docker",description:"安装引擎",id:"aabc"},
    {title:"用 Docker 部署应用",description:"发布容器",id:"eabc"}];
  assert.deepEqual(findBooks(books,"按上次的方法检查磁盘"),[books[0]]);
  assert.deepEqual(findBooks(books,"剩余空间"),[books[0]]);
  assert.deepEqual(findBooks(books,"按上次的方法部署 docker"),[books[2],books[1]]);
  assert.deepEqual(findBooks(books,"d11"),[books[0]]);
  assert.deepEqual(findBooks(books,"重启缓存"),[]);
});
test("select current suggestions or an explicit receipt, preserve order, diff only immutable references",()=>{
  const steps=selectedSources(rows,"current");
  assert.deepEqual(steps.map(s=>s.source.key),["new"]);
  assert.deepEqual(selectedSources(rows,"","abc").map(s=>s.source.key),["task_abc"]);
  assert.equal(defaultParameter(steps[0]),null);
  const newer=includeSources(steps,[rows[0],rows[2],rows[3]],false);
  assert.deepEqual(newer.map(s=>s.source.key),["original","new"]);
  const reordered=includeSources(steps,[rows[0]],true);
  assert.deepEqual(reordered.map(s=>s.source.key),["new","original"]);
  reordered[0].edit.parameter=2;
  assert.equal(defaultParameter(reordered[0]),"/");
  const previous={title:"检查",steps:newer};
  const next={title:"容量检查",steps:[instruction(rows[3]),instruction(rows[4])]};
  const diff=changes(next,previous);
  for(const expected of ["标题已修改","第 2 步移至第 1 步","第 1 步设置已修改","新增第 2 步","移除原第 1 步"])
    assert.ok(diff.includes(expected));
});

function session(t) {
  const writes=[];
  const shell=new ManualSession(t.name,1,null,s=>{writes.push(s);return true;},()=>true);
  t.after(()=>shell.dispose());
  const book={steps:[rows[3],rows[4],rows[0]].map(instruction)};
  const plan={changed:false,commands:["df -h /",null,"uptime"]};
  const run={book,plan,values:[null,null,null]};
  shell.preview=async()=>plan;
  assert.ok(shell.start(run));
  assert.equal(shell.start(run),false);
  return {shell,writes,run};
}
test("manual verification, skipping and receipts never press Enter or trigger a second fill",async t=>{
  const {shell,writes,run}=session(t);
  run.book.steps[0].edit.verify="check capacity";
  assert.deepEqual(writes,[]);
  await shell.apply();
  assert.deepEqual(writes,["df -h /"]);
  const entry={command:"df -h /",code:0};
  shell.completed(entry);
  assert.equal(shell.read().phase,"filled");
  shell.input("\r");
  shell.ended();
  shell.completed(entry);
  shell.flushed();
  assert.equal(entry.source,"book");
  assert.equal(shell.read().phase,"verify");
  await shell.apply(true);
  assert.equal(shell.read().step,0);
  shell.confirm();
  assert.equal(shell.read().step,1);
  await shell.apply();
  assert.equal(shell.read().step,2);
  await shell.apply(true);
  assert.equal(shell.read().phase,"done");
  assert.equal(shell.read().skipped,1);
  assert.deepEqual(writes,["df -h /"]);
});
test("an edited line, an absent or different echo, and nonzero exit each stop the guide",async t=>{
  const {shell,writes,run}=session(t);
  for(const signal of ["edit","missing","different","failure"]){
    await shell.apply();
    shell.input(signal==="edit"?"x":"\r");
    shell.ended();
    if(signal!=="missing")shell.completed({command:signal==="different"?"uptime":"df -h /",code:signal==="failure"?1:0});
    shell.flushed();
    assert.equal(shell.read().phase,"failed");
    await shell.apply();
    shell.stop();
    shell.start(run);
  }
  assert.deepEqual(writes,Array(4).fill("df -h /"));
});
test("refresh cannot reuse a stale host, version, replaced tab, or prompt with new input",async t=>{
  const {shell,writes,run}=session(t);
  for(const fresh of [{...run.plan,changed:true},{...run.plan,commands:["pwd",null,"uptime"]},null]){
    shell.preview=async()=>{if(!fresh)throw "manual_changed";return fresh;};
    await shell.apply();
    assert.equal(shell.read().phase,"failed");
    shell.stop();
    shell.start(run);
  }
  let release;
  shell.preview=()=>new Promise(resolve=>{release=resolve;});
  let inflight=shell.apply();
  shell.input("x");
  release(run.plan);
  await inflight;
  assert.equal(shell.read().phase,"ready");
  inflight=shell.apply();
  shell.dispose();
  release(run.plan);
  await inflight;
  assert.deepEqual(writes,[]);
  assert.equal(manualTerminal(t.name),undefined);
});
