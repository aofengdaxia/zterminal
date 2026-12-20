"""Optional compatibility checks in a disposable, offline Docker client."""
from contextlib import contextmanager
import json
import subprocess
from pathlib import Path

from tasks import INSPECTOR, UPLOADER, OWNER, cli, identity


def claude_code():
    opts = identity(UPLOADER)
    opts["env"].update(CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                       CLAUDE_CONFIG_DIR="/home/assistant/.claude-test")

    def mcp(*args):
        return subprocess.run(["claude", "mcp", *args], **opts, stdin=subprocess.DEVNULL,
                              capture_output=True, timeout=25, check=True, text=True).stdout

    mcp("add", "--scope", "user", "--transport", "stdio", "zterminal", "--",
        "/usr/local/bin/zterminal-mcp")
    status = mcp("list")
    assert "zterminal" in status and "Connected" in status, status[:200]
    print("Claude Code MCP connected without model traffic", flush=True)


@contextmanager
def codex_tools(opts, config=None):
    opts["env"]["CODEX_HOME"] = opts["cwd"] + "/.codex-test"
    if config is None:
        config = ('[mcp_servers.zterminal]\ncommand = "/usr/local/bin/zterminal-mcp"\n'
                  '[mcp_servers.zterminal.env]\n' +
                  ''.join(f"{k} = {json.dumps(v)}\n" for k, v in opts["env"].items()
                          if k.startswith("ZTERMINAL_") and k != "ZTERMINAL_AUTH_UID")).encode()
    subprocess.run(["sh", "-ec", 'umask 077; mkdir -p "$CODEX_HOME"; cat > "$CODEX_HOME/config.toml"'],
                   input=config, check=True, **opts)

    # Talk to the installed MCP client through its local app-server API.
    # No turn/start, no authentication and no connection to a model.
    process = subprocess.Popen(["codex", "app-server"], **opts,
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    seq = 0

    def send(message):
        process.stdin.write(json.dumps(message).encode() + b"\n")
        process.stdin.flush()

    def rpc(method, **params):
        nonlocal seq
        seq += 1
        send(dict(id=seq, method=method, params=params))
        for raw in process.stdout:
            msg = json.loads(raw)
            if msg.get("id") == seq:
                assert "error" not in msg, (method, msg["error"])
                return msg["result"]
        raise RuntimeError("Codex app-server closed early")

    try:
        rpc("initialize", clientInfo=dict(name="zt_test", version="1"),
            capabilities=dict(experimentalApi=True))
        send(dict(method="initialized"))
        thread = rpc("thread/start", ephemeral=True, cwd=opts["cwd"])["thread"]["id"]

        def call(name, **args):
            response = rpc("mcpServer/tool/call", server="zterminal", threadId=thread,
                           tool="zterminal_" + name, arguments=args)
            assert not response.get("isError"), response.get("content")
            return response["structuredContent"]

        yield call
    finally:
        process.terminate()
        process.wait(timeout=8)


def codex():
    with codex_tools(identity(INSPECTOR)) as call:
        hosts = call("list_hosts")["hosts"]
        assert len(hosts) == 1
        task = call("run_check", host_id=hosts[0]["id"], scope="config-check",
                    request_id="codex-check")
        result = cli(INSPECTOR, "tasks", "get", task["id"], "--wait")
        assert result["state"] == "succeeded"
        assert call("task", request_id="codex-check") == result
        task = call("read_logs", host_id=hosts[0]["id"], scope="locked-log", request_id="codex-log")
        logs = cli(INSPECTOR, "tasks", "get", task["id"], "--wait")
        assert logs["result"]["lines"] == ["[redacted]", "任务完成"]
        assert call("task", request_id="codex-log") == logs
        print("Codex app-server MCP listed the host, ran a check and retrieved a restricted log", flush=True)


@contextmanager
def locked():
    screen = subprocess.Popen(["xvfb-run", "-a", "python3", "/usr/local/bin/lock.py"],
                              **identity(OWNER), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        assert screen.stdout.readline().strip() == "locked"
        yield
        screen.stdin.write("verify\n")
        screen.stdin.flush()
        assert screen.stdout.readline().strip() == "still locked"
        assert screen.wait(timeout=10) == 0
        print("Verified i3lock held the disposable Xvfb desktop before and after MCP calls")
    finally:
        if screen.poll() is None:
            screen.terminate()


if __name__ == "__main__":
    with locked():
        if Path("/usr/local/bin/claude").exists():
            claude_code()
        if Path("/usr/local/bin/codex").exists():
            codex()
