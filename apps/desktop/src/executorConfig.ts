export type Route = {
  name: string;
  broker_uid: number | string;
  command: string;
  socket: string;
};
export type Toolset = "none" | "upload" | "download" | "both";
export type Client = "Codex" | "Claude Code";

// Explicit projection. Never spread a profile, key, host or desktop environment
// into an assistant's configuration. All paths here are fixed system endpoints.
export function mcpConfig(route: Route, client: Client, files: Toolset) {
  const env = {
    ZTERMINAL_EXECUTOR: route.name,
    [typeof route.broker_uid === "string" ? "ZTERMINAL_BRIDGE_SID" : "ZTERMINAL_BRIDGE_UID"]: String(route.broker_uid),
    ZTERMINAL_BRIDGE_SOCKET: route.socket,
    ...(files === "none" ? {} : { ZTERMINAL_MCP_FILES: files }),
  };
  if (client === "Claude Code")
    return JSON.stringify({ mcpServers: { zterminal: { type: "stdio", command: route.command, env } } }, null, 2);
  return [
    "[mcp_servers.zterminal]",
    "command = " + JSON.stringify(route.command),
    "",
    "[mcp_servers.zterminal.env]",
    ...Object.entries(env).map(([name, value]) => name + " = " + JSON.stringify(value)),
  ].join("\n");
}
