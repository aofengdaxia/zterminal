"""Run only inside the disposable Linux fixture. No accounts on the host are used."""
import hashlib
import json
import os
import pwd
import signal
import subprocess
import sys
import time

OWNER, UPLOADER, INSPECTOR = 12002, 12003, 12005
FILE = "配置 样例.conf"
# Cross several SFTP packets. The server independently verifies the entire file.
DATA = b"mode=fixture\n" + b"# test data\n" * 11000
signal.alarm(90)


def identity(uid):
    user = pwd.getpwuid(uid)
    env = dict(PATH="/usr/local/bin:/usr/bin:/bin", HOME=user.pw_dir, LANG="C.UTF-8",
               ZTERMINAL_AUTH_UID="12001")
    if uid != OWNER:
        env["ZTERMINAL_TASK_UID"] = "12001"
    if uid == UPLOADER:
        env["ZTERMINAL_UPLOAD_DIR"] = user.pw_dir
    return dict(user=uid, group=user.pw_gid, extra_groups=[], env=env, cwd=user.pw_dir)


def cli(uid, *args, code=0, error=None):
    cmd = ["zterminal", *map(str, args), "--json"]
    result = subprocess.run(cmd, **identity(uid), capture_output=True, timeout=25)
    assert result.returncode == (1 if error else code), (args[0:2], result.returncode, result.stderr[:160])
    if error:
        assert not result.stdout and json.loads(result.stderr)["error"] == error
        return
    assert not result.stderr, result.stderr[:160]
    return json.loads(result.stdout)


def access(*args, **kwargs):
    return cli(OWNER, "access", *args, **kwargs)


class Mcp:
    def __init__(self, uid):
        self.process = subprocess.Popen(["zterminal-mcp"], **identity(uid),
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.seq = 0
        self.request("initialize", dict(protocolVersion="2025-06-18", capabilities={},
                     clientInfo=dict(name="owner", version="1")))
        self.send(dict(method="notifications/initialized"))

    def send(self, msg):
        self.process.stdin.write(json.dumps(dict(jsonrpc="2.0", **msg)).encode() + b"\n")
        self.process.stdin.flush()

    def request(self, method, params):
        self.seq += 1
        self.send(dict(id=self.seq, method=method, params=params))
        response = json.loads(self.process.stdout.readline())
        assert response["id"] == self.seq
        return response["result"]

    def call(self, name, error=None, **payload):
        reply = self.request("tools/call", dict(name="zterminal_" + name, arguments=payload))
        if error:
            assert reply.get("isError") and "structuredContent" not in reply
            if error is not True:
                assert reply["content"][0]["text"] == error
            return
        assert not reply.get("isError"), (name, reply.get("content"))
        return reply["structuredContent"]

    def tools(self):
        return {tool["name"] for tool in self.request("tools/list", {})["tools"]}

    def close(self):
        self.process.stdin.close()
        assert self.process.wait(timeout=5) == 0


def check(host, scope, request_id, *options, **kwargs):
    return cli(INSPECTOR, "tasks", "check", "--host", host, "--scope", scope,
               "--request-id", request_id, *options, **kwargs)


def submit():
    host = access("list")["hosts"][0]["id"]
    assert cli(INSPECTOR, "hosts", "list") == {"hosts": []}
    cli(UPLOADER, "access", "list", error="owner_unavailable")
    cli(OWNER, "tasks", "get", "x", error="task_client_disabled")
    check(host, "config-check", "not-yet", error="access_denied")
    for uid in [UPLOADER, OWNER]:
        subprocess.run(["sh", "-ec", 'umask 077; cat > "$1"', "sh", FILE],
                       input=DATA, **identity(uid), check=True)
    subprocess.run(["sh", "-ec", 'echo wrong > wrong; ln -s "$1" link; truncate -s 1048577 oversized', "sh", FILE],
                   **identity(UPLOADER), check=True)

    def approve(scope, program="config-check", *options, **kwargs):
        return access("grant-check", "--uid", INSPECTOR, "--host", host,
                      "--scope", scope, "--program", "/usr/local/bin/" + program, *options, **kwargs)

    approve("bad", "config-check;id", error="invalid_grant")
    approve("config-check")
    approve("config-check", error="grant_exists")
    upload = access("grant-upload", "--uid", UPLOADER, "--host", host, "--scope", "orders-inbox",
                    "--file", FILE, "--destination", "/home/sshtrial/inbox/" + FILE)["grant"]
    assert upload["rule"]["sha256"] == hashlib.sha256(DATA).hexdigest()
    inspector = Mcp(INSPECTOR)
    uploader = Mcp(UPLOADER)
    assert "zterminal_upload" not in inspector.tools()
    assert "zterminal_upload" in uploader.tools()
    assert inspector.call("status") == cli(INSPECTOR, "status")
    for uid, client, action in [(INSPECTOR, inspector, "run_check"), (UPLOADER, uploader, "upload")]:
        visible = client.call("list_hosts")
        assert visible == cli(uid, "hosts", "list")
        assert visible["hosts"][0]["permissions"][0]["action"] == action
        assert not any(s in json.dumps(visible) for s in ("sshtrial", "ssh-target", "/home/", "program"))
    job = dict(host_id=host, scope="config-check", request_id="before")
    uploader.call("run_check", error="access_denied", **job)
    inspector.call("run_check", error=True, command="id", **job)
    inspector.call("run_check", error=True, uid=UPLOADER, **job)
    first = inspector.call("run_check", **job)
    inspector.close()
    before = cli(INSPECTOR, "tasks", "lookup", "before", "--wait", code=7)
    assert before["id"] == first["id"] and before["state"] == "failed"
    assert before["result"]["exit_code"] == 7 and before["elapsed_ms"] is not None
    assert before["result"]["stdout"] == "config-check\n"
    assert before["result"]["stderr"] == "missing or invalid\n"
    assert check(host, "config-check", "before", code=7) == before
    uploader.call("task", error="access_denied", task_id=first["id"])
    print("MCP disconnect, CLI lookup, exit 7, duplicate, forged arguments and UID isolation passed")

    job = dict(host_id=host, scope="orders-inbox", request_id="publish")
    for file in ["../identity", "link", "/etc/passwd", "oversized"]:
        uploader.call("upload", file=file, error="invalid_local_file", **job)
    uploader.call("upload", file="wrong", error="file_not_approved", **job)
    uploader.call("upload", file=FILE, destination="/tmp/other", error=True, **job)
    task = uploader.call("upload", file=FILE, **job)
    result = cli(UPLOADER, "tasks", "get", task["id"], "--wait")
    assert result["state"] == "succeeded" and result["result"]["bytes"] == len(DATA)
    assert result["result"]["sha256"] == upload["rule"]["sha256"]
    assert "mode=fixture" not in json.dumps(result)
    if os.path.isfile("/usr/local/bin/clients.py"):
        subprocess.run(["python3", "/usr/local/bin/clients.py"], check=True, timeout=60)
    assert uploader.call("upload", file=FILE, **job) == result
    uploader.call("upload", file="wrong", error="request_conflict", **job)
    again = cli(UPLOADER, "tasks", "upload", "--host", host, "--scope", "orders-inbox",
                "--file", FILE, "--request-id", "overwrite", "--wait", code=1)
    assert again["error"] == "destination_exists"
    access("revoke", upload["id"])
    assert uploader.call("list_hosts") == {"hosts": []}
    uploader.call("task", error="access_denied", task_id=task["id"])
    uploader.call("upload", file=FILE, error="access_denied", **job)
    uploader.close()
    print("MCP SFTP, hash binding, no overwrite, file isolation and live revocation passed")

    inspector = Mcp(INSPECTOR)
    success = check(host, "config-check", "after", "--wait")
    assert inspector.call("task", request_id="after") == success
    assert success["state"] == "succeeded" and success["result"]["exit_code"] == 0
    assert success["result"]["stdout"] == "config-check\nvalid\n"
    approve("output", "output-check")
    check(host, "output", "after", error="request_conflict")
    output = check(host, "output", "bounded", "--wait")["result"]
    assert output["truncated"] and len(output["stdout"]) == 2048 and output["stderr"] == "[redacted]"
    approve("timeout", "slow-check", "--timeout", 2)
    timed = check(host, "timeout", "slow", "--wait", code=2)
    assert timed["state"] == "unknown" and timed["error"] == "timeout"
    assert check(host, "timeout", "slow", code=2) == timed
    grant = approve("withdraw", "slow-check")["grant"]
    pending = check(host, "withdraw", "cancel")
    time.sleep(0.8)
    access("revoke", grant["id"])
    inspector.call("task", task_id=pending["id"], error="access_denied")
    inspector.close()
    approve("restart", "slow-check")
    pending = check(host, "restart", "interrupted")
    assert pending["state"] == "running"
    assert check(host, "restart", "interrupted")["id"] == pending["id"]
    time.sleep(0.8)
    print("Check status, truncation, redaction, timeout and in-flight revocation passed")


def recover():
    host = access("list")["hosts"][0]["id"]
    assert cli(INSPECTOR, "tasks", "lookup", "after")["result"]["exit_code"] == 0
    lost = cli(INSPECTOR, "tasks", "lookup", "interrupted", code=2)
    assert lost["state"] == "unknown" and lost["error"] == "worker_lost"
    assert check(host, "restart", "interrupted", code=2) == lost
    print("Restart recovered completed result and unknown task without replay")


if __name__ == "__main__":
    phase = sys.argv[1]
    if phase == "submit":
        submit()
    elif phase == "recover":
        recover()
    elif phase == "locked":
        assert cli(INSPECTOR, "status")["protocol_version"] == 1
        cli(INSPECTOR, "tasks", "lookup", "after", error="credential_locked")
    elif phase == "rotated":
        assert cli(INSPECTOR, "hosts", "list") == {"hosts": []}
        cli(INSPECTOR, "tasks", "lookup", "after", error="access_denied")
    else:
        raise SystemExit("unknown test phase")
