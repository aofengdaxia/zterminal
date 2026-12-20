import { test } from "node:test";
import assert from "node:assert/strict";
import { mcpConfig } from "../src/executorConfig.ts";

test("MCP snippets contain only public route fields, never enrollment material or a target", () => {
  const profile = {
    name:"lab",broker_uid:501,socket:"/private/tmp/zterminal-bridge-501/lab.sock",
    command:"/Applications/zterminal.app/Contents/MacOS/zterminal-mcp",
    login:"hidden-login",pin:"hidden-key",public_line:"hidden-authorization",
    assistant_uid:502,service_uid:12001,address:"hidden.invalid",
  };
  for(const mode of ["none","upload","download","both"]){
    const codex = mcpConfig(profile,"Codex",mode);
    const claude = JSON.parse(mcpConfig(profile,"Claude Code",mode)).mcpServers.zterminal;
    assert.equal(claude.type,"stdio");
    assert.equal(claude.command,profile.command);
    const env = {ZTERMINAL_EXECUTOR:"lab",ZTERMINAL_BRIDGE_UID:"501",ZTERMINAL_BRIDGE_SOCKET:profile.socket};
    if (mode !== "none") env.ZTERMINAL_MCP_FILES=mode;
    assert.deepEqual(claude.env,env);
    assert.equal(codex, ['[mcp_servers.zterminal]', 'command = "' + profile.command + '"', '',
      '[mcp_servers.zterminal.env]', ...Object.entries(env).map(([k,v])=>k+' = "'+v+'"')].join('\n'));
    assert.doesNotMatch(codex,/hidden|12001|502|ZTERMINAL_TASK_UID|AUTH_UID/);
  }
});
