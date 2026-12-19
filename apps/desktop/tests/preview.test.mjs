import { shellTokens } from "../src/preview/shellSyntax.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  hosts,
  listFiles,
  runSteps,
  startDemo,
  historyLimit,
  safeCommand,
} from "../src/preview/model.ts";
import { loadLog, saveLog } from "../src/preview/history.ts";
import { discoverModels, testModel } from "../src/preview/modelDiscovery.ts";
import {
  applyModel,
  checkModel,
  defaultModel,
  modelLabel,
  providers,
} from "../src/preview/modelSettings.ts";

import { interpret, routeInput } from "../src/preview/input.ts";
import {
  activate,
  closeTab,
  connect,
  connectShell,
  dock,
  measure,
  resizeSplit,
  unsplit,
  workspace,
  zoneAt,
} from "../src/preview/layout.ts";

const [web, api] = hosts;
const command = (command) => ({ type: "command", command });
const upload = {
  type: "file",
  direction: "上传",
  from: "~",
  to: "~",
  item: listFiles({}, "local", "~").find((item) => item.name === "app.tar.gz"),
};

const suggest = (state, cmd, id = "web") =>
  runSteps(state, web, [command(cmd)], undefined, id, "assistant");

test("only accepted and successful fixture suggestions enter automatic drafts", () => {
  let state = startDemo();
  state = runSteps(state, api, [command("cd projects")]);
  state = runSteps(state, web, [command("uptime")]);
  assert.deepEqual(state.tasks[0].reusable, command("uptime"));
  assert.equal(state.tasks[0].fromAssistant, false);
  state = runSteps(state, web, [upload]);
  assert.deepEqual(state.tasks[0].reusable, upload);
  assert.deepEqual(state.drafts, {});
  state = suggest(state, "df -h");
  assert.equal(state.tasks[0].fromAssistant, true);
  state = suggest(state, "unsupported");
  assert.equal(state.tasks[0].failed, true);
  assert.equal(state.tasks[0].reusable, undefined);
  state = suggest(state, "echo arbitrary-text");
  assert.equal(state.tasks[0].reusable, undefined);
  state = suggest(state, "history");
  state = runSteps(state, web, [command("pwd")], "demo", "web", "assistant");
  assert.equal(state.tasks[0].kind, "手册");
  assert.equal(state.tasks[0].reusable, undefined);
  assert.equal(state.tasks[0].details[0], "$ pwd\n/home/deploy");
  state = suggest(state, "free -h");
  assert.deepEqual(state.drafts, {
    web: { host: "web", session: "web", steps: [command("df -h"), command("free -h")] },
  });
  assert.equal(state.sessions.web.cwd, "~");
  assert.equal(state.sessions.api.cwd, "~/projects");
});

test("replay copies a fixture to the chosen host and stops on a collision", () => {
  const steps = [upload, command("ls -la"), command("cd projects")];
  const state = runSteps(startDemo(), api, steps, "demo");
  assert.equal(state.tasks[0].failed, false);
  assert.match(state.tasks[0].details[1], /app\.tar\.gz/);
  assert.equal(state.sessions.api.cwd, "~/projects");
  assert.deepEqual(listFiles(state.files, web.id, "~"), listFiles({}, web.id, "~"));
  const retry = runSteps(state, api, steps, "demo");
  assert.equal(retry.tasks[0].failed, true);
  assert.equal(retry.tasks[0].details.length, 1);
  assert.match(retry.tasks[0].details[0], /同名文件/);
  assert.equal(retry.sessions.api.entries.length, state.sessions.api.entries.length);
  assert.deepEqual(startDemo().files, {});
});

test("unsupported commands are shown as demo errors", () => {
  const state = runSteps(startDemo(), web, [command("not-a-real-command")]);
  assert.equal(state.tasks[0].failed, true);
  assert.match(state.sessions.web.entries.at(-1).output, /演示环境/);
});

test("auto separates commands from questions about commands and respects explicit overrides", () => {
  for (const cmd of [
    "ls -la",
    "df -h",
    "docker ps",
    "cd 项目",
    "echo 你好",
    "./check.sh",
    "history",
    "  pwd  ",
  ]) {
    assert.equal(routeInput(cmd), "command", cmd);
  }
  for (const question of [
    "检查一下磁盘",
    "这条命令是什么意思",
    "docker ps 有什么作用",
    "ls -la 是什么意思？",
    "解释上一条命令",
    "how much disk space is left?",
    "what does df -h do",
    "custom_alias",
  ]) {
    assert.equal(routeInput(question), "ask", question);
  }
  assert.equal(routeInput("custom_alias", "command"), "command");
  assert.equal(routeInput("df -h", "ask"), "ask");
});

test("a question prefix routes even a literal command to the assistant", () => {
  assert.deepEqual(interpret("  ? docker ps "), { route: "ask", text: "docker ps" });
  assert.deepEqual(interpret("？检查磁盘"), { route: "ask", text: "检查磁盘" });
  assert.deepEqual(interpret("这条命令是什么意思"), { route: "ask", text: "这条命令是什么意思" });
  assert.deepEqual(interpret('echo "what?"'), { route: "command", text: 'echo "what?"' });
  assert.deepEqual(interpret("custom_alias", "command"), { route: "command", text: "custom_alias" });
});

const visible = (view) => Array.from(measure(view.tree).panes.keys());
test("packaged startup uses just one live local PTY and new tabs have independent identities", () => {
  const initial = workspace(true);
  assert.deepEqual(startDemo({}, false).sessions, {});
  const [first] = initial.tabs;
  assert.equal(initial.tabs.length, 1);
  assert.deepEqual(visible(initial), [first.id]);
  assert.equal(initial.active, first.id);
  assert.equal(first.kind, "shell");
  assert.equal(first.target, null);
  const next = connectShell(initial, null);
  assert.notEqual(next.active, first.id);
  assert.equal(next.tabs[1].number, 2);
  assert.equal(next.tabs[1].host, first.host);
  assert.deepEqual(visible(dock(next, next.active, next.active, "right")), [first.id, next.active]);
  assert.deepEqual(workspace().tabs.map((t) => t.kind), ["terminal", "terminal", "terminal"]);
});

test("focus preserves the pane arrangement and other tabs only replace the active pane", () => {
  const initial = workspace();
  assert.deepEqual(visible(initial), ["web"]);
  const split = dock(initial, "api", "web", "right");
  const view = activate(split, "web");
  assert.equal(view.tree, split.tree);
  assert.deepEqual(visible(view), ["web", "api"]);
  const local = activate(view, "local");
  assert.deepEqual(visible(local), ["local", "api"]);
  const files = connect(local, "web", "files");
  assert.deepEqual(visible(files), [files.active, "api"]);
  assert.equal(files.tabs.at(-1).kind, "files");
  const db = connect(files, "db", "database");
  assert.equal(db.tabs.at(-1).kind, "database");
  assert.deepEqual(visible(db), [db.active, "api"]);
  assert.equal(db.tabs.length, 5);
});

test("edge drops nest splits, resize one divider, and cover the complete workspace", () => {
  let view = dock(workspace(), "api", "web", "right");
  view = dock(view, "local", "api", "bottom");
  const db = connect(view, "db", "database");
  view = dock(db, "local", "web", "top");
  assert.deepEqual(visible(view), ["local", "web", "api", db.active]);
  const tree = resizeSplit(view.tree, "1", 0.65);
  const { dividers, panes } = measure(tree);
  assert.equal(dividers.length, 3);
  assert.deepEqual(panes.get("web"), { left: 0, top: 0.5, width: 0.5, height: 0.5 });
  assert.deepEqual(panes.get("api"), { left: 0.5, top: 0, width: 0.5, height: 0.65 });
  assert.equal(panes.get(db.active).top, 0.65);
  assert.equal(measure(resizeSplit(tree, "1", 2)).panes.get("api").height, 0.8);
  assert.equal(
    [...panes.values()].reduce((total, b) => total + b.width * b.height, 0),
    1,
  );
});

test("center swaps visible panes, replaces a hidden source, and undocking keeps the tab", () => {
  let view = dock(workspace(), "api", "web", "right");
  view = dock(view, "api", "web", "center");
  assert.deepEqual(visible(view), ["api", "web"]);
  view = dock(view, "local", "web", "center");
  assert.deepEqual(visible(view), ["api", "local"]);
  view = dock(view, "api", "local", "bottom");
  assert.deepEqual(visible(view), ["local", "api"]);
  view = unsplit(view, "api");
  assert.equal(view.tree, "local");
  assert.equal(view.active, "local");
  assert.equal(view.tabs.length, 3);
  assert.equal(unsplit(view, "local"), view);
});

test("dragging a newly opened tab to an edge reveals the previously focused tab beside it", () => {
  const apiView = activate(workspace(), "api");
  const view = connect(apiView, "db", "database");
  const split = dock(view, view.active, view.active, "right");
  assert.deepEqual(visible(split), ["api", view.active]);
});

test("drop zone follows the closest edge or the center", () => {
  for (const [x, y, expected] of [
    [0.1, 0.2, "left"],
    [0.9, 0.6, "right"],
    [0.4, 0.12, "top"],
    [0.5, 0.95, "bottom"],
    [0.5, 0.5, "center"],
  ])
    assert.equal(zoneAt(x, y), expected);
});

test("closing tabs collapses their splits and always keeps a focused pane", () => {
  let view = dock(workspace(), "web", "web", "left");
  assert.deepEqual(visible(view), ["web", "api"]);
  view = dock(view, "local", "api", "top");
  for (const id of ["api", "local", "web"]) {
    view = closeTab(view, id);
    assert.ok(visible(view).includes(view.active));
    assert.ok(view.tabs.some((t) => t.id === view.active));
    assert.equal(new Set(visible(view)).size, view.tabs.length);
  }
  assert.equal(view.tree, "web");
  assert.equal(view.tabs.length, 1);
});

test("history, working directories and automatic drafts stay isolated on the same host", () => {
  const second = connect(workspace(), "web").active;
  let state = startDemo();
  state = suggest(state, "whoami");
  state = suggest(state, "cd projects", second);
  state = runSteps(state, web, [command("history")], undefined, second);
  assert.equal(state.sessions.web.cwd, "~");
  assert.equal(state.sessions[second].cwd, "~/projects");
  assert.deepEqual(state.drafts.web.steps, [command("whoami")]);
  assert.deepEqual(state.drafts[second].steps, [command("cd projects")]);
  assert.match(state.sessions[second].entries.at(-1).output, /cd projects/);
  assert.doesNotMatch(state.sessions[second].entries.at(-1).output, /whoami/);
});

test("the client records commands by host and tab independently of shell scrollback", () => {
  let state = startDemo();
  assert.ok(state.sessions.web.history.length > 0);
  assert.deepEqual(state.commandLog, {});
  state = runSteps(state, web, [command("cd projects")]);
  state = suggest(state, "df -h");
  state = runSteps(state, web, [command("clear")]);
  assert.deepEqual(state.sessions.web.entries, []);
  state = runSteps(state, web, [command("hostname")], undefined, "tab-2");
  state = runSteps(state, api, [command("uptime")]);
  const { commandLog } = state;
  assert.deepEqual(
    commandLog.web.map(({ command, session, cwd, source }) => [command, session, cwd, source]),
    [
      ["hostname", "tab-2", "~", "manual"],
      ["clear", "web", "~/projects", "manual"],
      ["df -h", "web", "~/projects", "assistant"],
      ["cd projects", "web", "~", "manual"],
    ],
  );
  assert.deepEqual(
    commandLog.api.map((r) => r.command),
    ["uptime"],
  );
  assert.equal(runSteps(state, web, [upload]).commandLog, commandLog);
});

test("the log includes only the steps reached before a playbook stopped, with their individual results", () => {
  const state = runSteps(
    startDemo(),
    api,
    [command("uptime"), upload, command("git status"), command("pwd")],
    "test",
  );
  assert.deepEqual(
    state.commandLog.api.map((r) => [r.command, r.failed, r.source]),
    [
      ["git status", true, "book"],
      ["uptime", false, "book"],
    ],
  );
  assert.ok(state.commandLog.api.every((r) => Number.isFinite(r.time)));
});

function mockStorage() {
  const values = new Map();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}
test("local history does not carry raw arguments, outputs, tab IDs or AI text across launches", () => {
  const storage = mockStorage();
  const sample = "example-argument";
  let state = runSteps(startDemo(), web, [command("echo " + sample)]);
  state = runSteps(state, web, [command("history")]);
  state = suggest(state, "free -h");
  assert.equal(saveLog(storage, "web", state.commandLog.web), true);
  assert.doesNotMatch(
    [...storage.values.values()].join(""),
    /example-argument|total|output|session|deploy/,
  );
  const restored = startDemo(loadLog(storage));
  assert.deepEqual(
    restored.commandLog.web.map((r) => r.command),
    ["free -h", "history", "echo …"],
  );
  assert.equal(
    restored.commandLog.web.some((r) => r.session === "web"),
    false,
  );
  assert.deepEqual(restored.sessions.web.history, startDemo().sessions.web.history);
  assert.equal(safeCommand("  docker  ps  "), "docker ps");
  assert.equal(safeCommand("docker ps && echo " + sample), "docker …");
  assert.equal(safeCommand("unknown-" + sample), "…");
  assert.equal(safeCommand("cd " + sample), "cd …");
});

test("invalid storage, temporary demo hosts and host-specific clearing stay isolated", () => {
  const storage = mockStorage();
  const { commandLog } = suggest(startDemo(), "df -h");
  assert.equal(saveLog(undefined, "web", commandLog.web), false);
  assert.equal(saveLog(storage, "demo6", commandLog.web), false);
  assert.equal(storage.values.size, 0);
  saveLog(storage, "web", commandLog.web);
  saveLog(storage, "api", commandLog.web);
  const key = storage.values.keys().next().value;
  storage.values.set(key, "invalid json");
  assert.deepEqual(Object.keys(loadLog(storage)), ["api"]);
  const valid = commandLog.web[0];
  storage.values.set(
    key,
    JSON.stringify([
      null,
      { ...valid, command: "echo data", session: "web", output: "bad" },
      { ...valid, cwd: "/private" },
      { ...valid, time: -1 },
    ]),
  );
  const restored = loadLog(storage).web;
  assert.deepEqual(
    restored.map((r) => r.command),
    ["echo …"],
  );
  assert.equal(restored[0].session, undefined);
  assert.equal(saveLog(storage, "web", []), true);
  assert.deepEqual(Object.keys(loadLog(storage)), ["api"]);
  assert.equal(
    saveLog(
      {
        setItem() {
          throw new Error("quota");
        },
      },
      "web",
      commandLog.web,
    ),
    false,
  );
});
test("local retention is per host and independent of the shorter shell history", () => {
  let state = runSteps(startDemo(), api, [command("whoami")]);
  state = runSteps(state, web, [command("pwd")]);
  for (let i = 0; i < historyLimit; i++) state = runSteps(state, web, [command("ls")]);
  assert.equal(state.commandLog.web.length, historyLimit);
  assert.ok(state.commandLog.web.every((r) => r.command === "ls"));
  assert.equal(state.sessions.web.history.length, 100);
  assert.equal(state.commandLog.api[0].command, "whoami");
});

const tokensOfKind = (text, kind) =>
  shellTokens(text)
    .filter((t) => t.kind === kind)
    .map((t) => t.text);

test("shell coloring identifies subcommands, flags, paths, pipelines and redirection targets", () => {
  const text = 'sudo -u deploy docker compose logs --tail=20 | grep -i "error" > ./errors.log 2>&1';
  assert.deepEqual(tokensOfKind(text, "command"), ["sudo", "docker", "grep"]);
  assert.deepEqual(tokensOfKind(text, "subcommand"), ["compose", "logs"]);
  assert.deepEqual(tokensOfKind(text, "option"), ["-u", "--tail", "-i"]);
  assert.deepEqual(tokensOfKind(text, "operator"), ["=", "|", ">", "2>&"]);
  assert.deepEqual(tokensOfKind(text, "path"), ["./errors.log"]);
  assert.deepEqual(tokensOfKind(text, "number"), ["20", "1"]);
  assert.deepEqual(tokensOfKind("ls -- -literal", "option"), ["--"]);
});

test("shell keywords depend on their position and remain distinct from questions", () => {
  const conditional = "if test -f ./app.log; then tail -n 6 ./app.log; else echo missing; fi";
  assert.deepEqual(tokensOfKind(conditional, "keyword"), ["if", "then", "else", "fi"]);
  assert.deepEqual(tokensOfKind(conditional, "command"), ["test", "tail", "echo"]);
  assert.equal(routeInput(conditional), "command");
  assert.equal(routeInput("? " + conditional), "ask");
  assert.equal(routeInput("if the disk is full what should I do?"), "ask");
  assert.equal(routeInput("APP=prod node app.js"), "command");
  const loop = 'for file in a b; do echo "$file"; done';
  assert.equal(routeInput(loop), "command");
  assert.deepEqual(tokensOfKind(loop, "keyword"), ["for", "in", "do", "done"]);
  assert.deepEqual(tokensOfKind("echo if then do done", "keyword"), []);
});

test("quoted or escaped operators, variables and comment delimiters retain their roles", () => {
  const text = String.raw`echo '$USER | # not a comment' "$HOME \$x &&" file#2 foo\|bar # grep -n "$PATH"`;
  assert.deepEqual(tokensOfKind(text, "operator"), []);
  assert.deepEqual(tokensOfKind(text, "variable"), ["$HOME"]);
  assert.deepEqual(tokensOfKind(text, "comment"), ['# grep -n "$PATH"']);
  assert.deepEqual(tokensOfKind("echo ${USER} $1 $?", "variable"), ["${USER}", "$1", "$?"]);
});

test("every editing prefix round-trips exactly, including whitespace and unfinished quotes", () => {
  for (const line of [
    "  docker compose  up\t-d && cd ~/项目/测试",
    'echo "你好 $USER" | grep -E "one|two"  # log',
    "echo 'unfinished",
    "printf abc\\",
    "echo $(date) ${foo:-bar}",
    "echo '<b>hello</b>'",
  ]) {
    for (let i = 0; i <= line.length; i++) {
      const partial = line.slice(0, i);
      assert.equal(
        shellTokens(partial)
          .map((t) => t.text)
          .join(""),
        partial,
      );
    }
  }
  const large = "echo ".repeat(2000);
  assert.deepEqual(shellTokens(large), [{ kind: "plain", text: large }]);
});

const presets = providers.filter((p) => p.id !== "custom");

test("provider options fill a single template without a credential", () => {
  assert.equal(presets.length, 9);
  assert.equal(providers.filter((p) => p.id === "custom").length, 1);
  for (const { id, formats, baseUrl } of presets) {
    const draft = defaultModel(id);
    assert.equal(draft.keyRef, "none");
    assert.equal(draft.baseUrl, baseUrl);
    assert.equal(draft.format, formats[0]);
    for (const format of formats) {
      const result = checkModel({ ...draft, format, keyRef: "demo" });
      assert.ok(result.valid, id);
      const suffix = { chat: "/chat/completions", responses: "/responses", messages: "/messages" };
      assert.equal(result.endpoint, baseUrl + suffix[format]);
    }
  }
});

const gateway = {
  ...defaultModel("custom"),
  baseUrl: "http://localhost:8000/v1",
  model: "team/model:8b",
  keyRef: "demo",
};

test("custom endpoints keep gateway prefixes and do not append a route twice", () => {
  for (const [format, baseUrl, expected] of [
    ["chat", "http://localhost:8000", "http://localhost:8000/v1/chat/completions"],
    ["responses", "https://gateway.example/ai/v1/", "https://gateway.example/ai/v1/responses"],
    ["messages", "https://gateway.example", "https://gateway.example/v1/messages"],
    ["messages", "http://[::1]:9000/ai/v1/", "http://[::1]:9000/ai/v1/messages"],
  ]) {
    for (const address of [baseUrl, expected, expected + "/"]) {
      const result = checkModel({ ...gateway, format, baseUrl: address });
      assert.equal(result.endpoint, expected);
      assert.ok(result.valid);
    }
  }
});

test("bad addresses cannot be applied or echoed into the endpoint preview", () => {
  for (const baseUrl of [
    "",
    "gateway.example",
    "file:///example",
    "https://server:99999",
    "https://https://example.com",
    "https://name@gateway.example/v1",
    "https://gateway.example/#fragment",
    "https://gateway.example/?x=1",
    "https://gateway.example/v1/v1",
    "https://gateway.example/v1/messages",
    "https://gateway.example/v1/chat/completions/chat/completions",
  ]) {
    const invalid = { ...gateway, baseUrl };
    const result = checkModel(invalid);
    assert.ok(result.errors.baseUrl);
    assert.equal(result.endpoint, undefined);
    assert.equal(applyModel(invalid), undefined);
  }
});

test("applying one global model replaces the previous configuration and leaves templates untouched", () => {
  let current = applyModel(gateway);
  const oldReply = modelLabel(current);
  const next = defaultModel("anthropic");
  assert.equal(next.keyRef, "none");
  assert.equal(applyModel(next), undefined);
  assert.equal(modelLabel(current), oldReply);
  current = applyModel({ ...next, keyRef: "demo", model: "  my-id  " });
  assert.deepEqual(current, { ...next, keyRef: "demo", model: "my-id" });
  assert.equal(modelLabel(current), "Anthropic · my-id");
  assert.equal(oldReply, "自定义服务 · team/model:8b");
  assert.equal(defaultModel("custom").baseUrl, "");
  assert.equal(defaultModel("anthropic").keyRef, "none");
  assert.notEqual(defaultModel("anthropic").model, "my-id");
});

test("only a loopback address accepts an empty key and incomplete fields are never saved", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    assert.ok(applyModel({ ...gateway, baseUrl: "http://" + host + ":8000", keyRef: "none" }));
  }
  for (const patch of [
    { baseUrl: "https://localhost.example.com", keyRef: "none" },
    { baseUrl: "https://gateway.example", keyRef: "none" },
    { keyRef: "pending" },
    { model: "" },
    { model: "a b" },
  ]) {
    assert.equal(applyModel({ ...gateway, ...patch }), undefined);
  }
});

const demoService = {
  modelsUrl: "https://gateway.example.com/ai/v1/models",
  format: "chat",
  keyRef: "demo",
};

test("discovery needs a service and demo credential but no model selection", () => {
  const draft = defaultModel("custom");
  assert.equal(checkModel(draft).modelsUrl, undefined);
  const addressed = { ...draft, baseUrl: "https://gateway.example.com/ai/v1/" };
  assert.ok(checkModel(addressed).errors.keyRef);
  assert.equal(applyModel({ ...addressed, model: "x" }), undefined);
  for (const [format, suffix] of [
    ["chat", "chat/completions"],
    ["responses", "responses"],
    ["messages", "messages"],
  ]) {
    const profile = { ...addressed, format, baseUrl: addressed.baseUrl + suffix, keyRef: "demo" };
    const { errors, modelsUrl } = checkModel(profile);
    assert.equal(modelsUrl, demoService.modelsUrl);
    assert.deepEqual(Object.keys(errors), ["model"]);
    assert.ok(discoverModels({ ...demoService, modelsUrl, format }).models.length);
  }
});

test("every preset can discover and test a model after manual setup", () => {
  for (const { id, formats, models } of presets) {
    const profile = defaultModel(id);
    const keyRef = checkModel(profile).local ? "none" : "demo";
    for (const format of formats) {
      const { modelsUrl } = checkModel({ ...profile, format, keyRef });
      const service = { format, modelsUrl, keyRef };
      assert.deepEqual(discoverModels(service).models, models);
      assert.ok(testModel(service, models[0]).ok);
    }
  }
  assert.notDeepEqual(
    discoverModels(demoService).models,
    discoverModels({ ...demoService, format: "messages" }).models,
  );
});

test("an absent or empty catalog does not prevent testing an unlisted alias", () => {
  for (const host of ["manual", "empty"]) {
    const service = { ...demoService, modelsUrl: "https://" + host + ".example.com/v1/models" };
    const result = discoverModels(service);
    assert.equal(result.models.length, 0);
    assert.equal(!!result.error, host === "manual");
    assert.ok(testModel(service, "org/custom:8b").ok);
    assert.equal(testModel(service, "missing-model").ok, false);
  }
});

test("listing, access and a successful simulated reply are separate outcomes", () => {
  assert.ok(discoverModels(demoService).models.length);
  assert.match(testModel(demoService, "team-private").message, /403/);
  assert.match(testModel(demoService, "missing-model").message, /404/);
  assert.ok(testModel(demoService, "my-service/alias").ok);
  assert.equal(testModel(demoService, " ").ok, false);
});

test("connection failures never fall back to a preset catalog or success", () => {
  for (const [patch, message] of [
    [{ modelsUrl: "https://auth.example.com/v1/models" }, /401/],
    [{ keyRef: "pending" }, /demo/],
    [{ modelsUrl: "https://api.openai.com/v1/models", keyRef: "none" }, /401/],
    [{ modelsUrl: "https://api.anthropic.com/v1/models" }, /格式/],
    [{ modelsUrl: "https://offline.invalid/v1/models" }, /超时/],
  ]) {
    const service = { ...demoService, ...patch };
    const list = discoverModels(service);
    assert.deepEqual(list.models, []);
    assert.match(list.error, message);
    const outcome = testModel(service, "example-model");
    assert.equal(outcome.ok, false);
    assert.match(outcome.message, message);
    assert.doesNotMatch(outcome.message, /https?:/);
  }
});
test("real panes keep their peer and revision through drag, zoom and close", () => {
  const host = { id: "web", revision: "before" };
  let ws = connectShell(workspace(), host);
  const remote = ws.active;
  ws = connectShell(ws, null);
  const local = ws.active;
  ws = dock(ws, remote, local, "right");
  assert.equal(measure(ws.tree).panes.size, 2);
  assert.equal(ws.tabs.find((tab) => tab.id === remote).target, host);
  assert.equal(ws.tabs.find((tab) => tab.id === local).target, null);
  ws = activate(ws, "web");
  assert.equal(ws.tabs.find((tab) => tab.id === ws.active).kind, "terminal");
  ws = closeTab(ws, local);
  ws = connectShell(ws, { id: "web", revision: "after" });
  assert.equal(ws.tabs.find((tab) => tab.id === ws.active).number, 2);
  assert.equal(ws.tabs.find((tab) => tab.id === remote).target.revision, "before");
});
