"""Real MCP clients, deterministic tool selection. Internal Docker network only."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
from threading import Thread

import tasks
from clients import codex_tools, locked
from paired import BAD, DATA, EXPECTED_LOG, FILE, INSPECTOR, UPLOADER, cli, identity, write


def settings(uid, client):
    opts = identity(uid)
    env = opts["env"]
    route = env["ZTERMINAL_EXECUTOR"]
    # Prove the generated snippet alone selects the route and file tools.
    opts["env"] = {k: v for k, v in env.items() if not k.startswith("ZTERMINAL_")}
    configs = json.loads(Path("/run/zt-client-settings.json").read_text())
    return opts, configs[route][client].encode()


def scenario(uid, candidate):
    host = cli(uid, "hosts", "list")["hosts"][0]["id"]
    if uid == INSPECTOR:
        return "read_logs", dict(host_id=host, scope="recent",
                                 request_id="incident-1" if candidate else "incident-2")
    return "deliver", dict(host_id=host, scope="candidate" if candidate else "published",
                           check_scope="verify", file=BAD if candidate else FILE,
                           request_id="candidate-1" if candidate else "release-1")


def verify(uid, job):
    code = 7 if job["request_id"] == "candidate-1" else 0
    result = cli(uid, "tasks", "lookup", job["request_id"], "--wait", code=code)
    if uid == INSPECTOR:
        assert result["result"]["lines"] == EXPECTED_LOG
    else:
        assert result["upload"]["state"] == "succeeded"
        assert result["check"]["result"]["exit_code"] == code
    return result


def codex(uid, candidate, before=False):
    name, job = scenario(uid, candidate)
    if before:
        job["request_id"] = "before-codex"
    opts, config = settings(uid, "Codex")
    with codex_tools(opts, config) as call:
        assert call("list_hosts")["hosts"][0]["id"] == job["host_id"]
        task = call(name, **job)
        result = verify(uid, job)
        assert task["id"] == result["id"]
        assert call("task", request_id=job["request_id"]) == result
        if uid == INSPECTOR and not before:
            assert call("task", request_id="before-codex")["result"]["lines"] == EXPECTED_LOG
    print(f"Codex app-server MCP submitted {name} and recovered the receipt")


def messages(block, value, stop):
    """Anthropic streaming protocol. Serve a fixed tool request or a final text."""
    start = dict(id="msg_fixture", type="message", role="assistant", model="claude-sonnet-4-5",
                 content=[], stop_reason=None, stop_sequence=None, usage=dict(input_tokens=1, output_tokens=1))
    delta = (dict(type="input_json_delta", partial_json=json.dumps(value))
             if stop == "tool_use" else dict(type="text_delta", text=value))
    events = [dict(type="message_start", message=start),
              dict(type="content_block_start", index=0, content_block=block),
              dict(type="content_block_delta", index=0, delta=delta),
              dict(type="content_block_stop", index=0),
              dict(type="message_delta", delta=dict(stop_reason=stop, stop_sequence=None),
                   usage=dict(output_tokens=1)), dict(type="message_stop")]
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


def claude(uid, candidate, before=False):
    name, job = scenario(uid, candidate)
    if before:
        job["request_id"] = "before-claude"
    opts, config = settings(uid, "Claude Code")
    env = opts["env"]
    write(uid, "mcp.json", config)
    calls = [("list_hosts", {}), (name, job), ("task", dict(request_id=job["request_id"]))]
    if uid == INSPECTOR and not before:
        calls.append(("task", dict(request_id="before-claude")))
    prefix = "mcp__zterminal__zterminal_"
    receipts = []
    errors = []

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if not self.path.startswith("/v1/messages") or "count_tokens" in self.path:
                self.send_error(404)
                return
            tools = {t["name"] for t in body.get("tools", [])}
            if prefix + name not in tools:  # Ignore unrelated background metadata requests.
                reply = messages(dict(type="text", text=""), "fixture", "end_turn")
            else:
                try:
                    reply = self.respond(body)
                except Exception as e:
                    errors.append(e)
                    reply = messages(dict(type="text", text=""), "failed", "end_turn")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

        def respond(self, body):
            items = [part for msg in body["messages"] if isinstance(msg["content"], list)
                     for part in msg["content"] if part.get("type") == "tool_result"]
            if items:
                item = items[-1]
                assert not item.get("is_error"), "MCP tool rejected"
                assert item["tool_use_id"] == "toolu_fixture_" + str(len(receipts))
                content = item["content"]
                text = content if isinstance(content, str) else content[0]["text"]
                assert not any(s in text for s in ("never-return", "mode=fixture", "sshtrial", "/home/sshtrial"))
                # Claude Code may append its own tool-result metadata.
                receipt, _ = json.JSONDecoder().raw_decode(text.lstrip())
                receipts.append(receipt)
                if len(receipts) == 1:
                    assert receipts[0]["hosts"][0]["id"] == job["host_id"]
                elif len(receipts) == 2:
                    assert receipts[1]["id"] == verify(uid, job)["id"]
                elif len(receipts) == 3:
                    assert receipts[2] == verify(uid, job)
                elif len(receipts) == 4:
                    assert receipts[-1]["result"]["lines"] == EXPECTED_LOG
                if len(receipts) == len(calls):
                    return messages(dict(type="text", text=""), "verified", "end_turn")
            idx = len(receipts)
            tool, args = calls[idx]
            return messages(dict(type="tool_use", name=prefix + tool, input={},
                                 id="toolu_fixture_" + str(idx)), args, "tool_use")

    # No account or external model. Only three explicitly allowed MCP tools.
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        env.update(CLAUDE_CONFIG_DIR=opts["cwd"] + "/.claude-test",
                   CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", ENABLE_TOOL_SEARCH="false",
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_port}",
                   ANTHROPIC_API_KEY="offline-fixture")
        try:
            result = subprocess.run(["claude", "-p", "Run the fixture", "--model", "claude-sonnet-4-5",
                                     "--strict-mcp-config", "--mcp-config", opts["cwd"] + "/mcp.json",
                                     "--tools", "", "--allowedTools", *sorted({prefix + tool for tool, _ in calls})],
                                    stdin=subprocess.DEVNULL, capture_output=True, timeout=50, **opts)
        finally:
            server.shutdown()
            worker.join()
    if errors:
        raise errors[0]
    assert result.returncode == 0 and len(receipts) == len(calls), (result.returncode, len(receipts), result.stdout[:140])
    print(f"Claude Code MCP submitted {name} and recovered the receipt using offline tool selection")


if __name__ == "__main__":
    tasks.identity = identity
    for filename in [BAD, FILE]:
        write(UPLOADER, "zt-out/" + filename, DATA)
    if Path("/usr/local/bin/codex").exists():
        codex(INSPECTOR, True, before=True)
    if Path("/usr/local/bin/claude").exists():
        claude(INSPECTOR, True, before=True)
    with locked():
        if Path("/usr/local/bin/codex").exists():
            codex(UPLOADER, True)
            if Path("/usr/local/bin/claude").exists():
                claude(INSPECTOR, True)
                claude(UPLOADER, False)
            codex(INSPECTOR, False)
        else:
            claude(UPLOADER, True)
            claude(INSPECTOR, True)
