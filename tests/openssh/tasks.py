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
LARGE = "续传 样例.bin"
LARGE_BYTES = 32 * 1024 * 1024 + 19
signal.alarm(150)


def identity(uid):
    user = pwd.getpwuid(uid)
    env = dict(PATH="/usr/local/bin:/usr/bin:/bin", HOME=user.pw_dir, LANG="C.UTF-8",
               ZTERMINAL_AUTH_UID="12001")
    if uid != OWNER:
        env["ZTERMINAL_TASK_UID"] = "12001"
        env["ZTERMINAL_DOWNLOAD_DIR"] = user.pw_dir
    if uid == UPLOADER:
        env["ZTERMINAL_UPLOAD_DIR"] = user.pw_dir
    return dict(user=uid, group=user.pw_gid, extra_groups=[], env=env, cwd=user.pw_dir)


def cli(uid, *args, code=0, error=None, timeout=65, manual=None):
    cmd = ["zterminal", *map(str, args), "--json"]
    result = subprocess.run(cmd, **identity(uid), capture_output=True, timeout=timeout,
                            input=json.dumps(manual).encode() if manual else None)
    assert result.returncode == (1 if error else code), (args[0:2], result.returncode, result.stderr[:160])
    if error:
        assert not result.stdout and json.loads(result.stderr)["error"] == error
        return
    assert not result.stderr, result.stderr[:160]
    return json.loads(result.stdout)


def access(*args, **kwargs):
    return cli(OWNER, "access", *args, **kwargs)


class Mcp:
    def __init__(self, uid, *, inbox=False):
        options = identity(uid)
        if inbox:
            options["env"].pop("ZTERMINAL_UPLOAD_DIR", None)
            options["env"].pop("ZTERMINAL_DOWNLOAD_DIR", None)
            options["env"]["ZTERMINAL_MCP_FILES"] = "both"
        self.process = subprocess.Popen(["zterminal-mcp"], **options,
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


def logs(host, inspector, uploader):
    def approve(name):
        return access("grant-logs", "--uid", INSPECTOR, "--host", host,
                      "--scope", name, "--source", "/home/sshtrial/" + name + ".log",
                      "--max-lines", 3)["grant"]

    assert "zterminal_read_logs" in inspector.tools()
    job = dict(host_id=host, scope="diagnostic", request_id="latest-log")
    inspector.call("read_logs", error="access_denied", **job)
    grant = approve("diagnostic")
    uploader.call("read_logs", error="access_denied", **job)
    inspector.call("run_check", error="access_denied", **job)
    inspector.call("download", error="access_denied", **job)
    for arg in [dict(source="/tmp/other.log"), dict(max_lines=100), dict(command="id")]:
        inspector.call("read_logs", error=True, **job, **arg)
    task_id = inspector.call("read_logs", **job)["id"]
    task = cli(INSPECTOR, "tasks", "get", task_id, "--wait")
    assert task["state"] == "succeeded", task.get("error")
    assert task["result"] == dict(kind="logs", lines=["worker ready", "[redacted]", "任务完成"], truncated=True)
    assert cli(INSPECTOR, "tasks", "read-logs", "--host", host, "--scope", "diagnostic",
               "--request-id", "latest-log") == task
    assert inspector.call("task", task_id=task_id) == task
    page = access("output", task_id)["page"]
    assert [x["text"].strip() for x in page["lines"]] == task["result"]["lines"]
    events = access("audit", "--task", task_id)["entries"]
    assert any(e["action"] == "read_logs" and e["event"] == "finished" for e in events)
    assert all(s not in json.dumps(events) for s in ("worker ready", "never-return", "diagnostic.log"))
    access("revoke", grant["id"])
    inspector.call("task", task_id=task_id, error="access_denied")
    cli(INSPECTOR, "tasks", "output", task_id, error="access_denied")
    link = approve("linked")
    denied = cli(INSPECTOR, "tasks", "read-logs", "--host", host, "--scope", "linked",
                 "--request-id", "linked-log", "--wait", code=1)
    assert denied["error"] == "unsafe_source" and not denied["result"]
    access("revoke", link["id"])
    print("Restricted SFTP log tail, forged arguments, filtering, UID, symlink, audit and revocation passed")


def manual_for(host, run_id):
    return dict(host_id=host, version=2, run_id=run_id,
                steps=[dict(action="run_check", scope="config-check")] * 2)


def manuals(host, expected):
    manual = manual_for(host, "manual-" + expected)
    inspector = Mcp(INSPECTOR, inbox=True)
    assert {"zterminal_inspect", "zterminal_runbook", "zterminal_upload", "zterminal_download"} <= inspector.tools()
    report = inspector.call("inspect")
    assert report["ready"] and report["upload_enabled"] and report["download_enabled"]
    assert all(p["expires_at"] > report["observed_at"] and p["timeout_seconds"] > 0
               for p in report["hosts"][0]["permissions"])
    assert not any(s in json.dumps(report) for s in ("sshtrial", "ssh-target", "/home/", "program"))
    assert cli(INSPECTOR, "doctor")["hosts"] == report["hosts"]
    preview = inspector.call("runbook", mode="preview", manual=manual)
    assert preview["next"] == 1 and all(s["receipt"] is None for s in preview["steps"])
    assert cli(INSPECTOR, "runbook", "preview", manual=manual) == preview
    inspector.call("runbook", mode="run", manual=manual, error="invalid_runbook")
    inspector.call("runbook", mode="run", manual=dict(manual, version=3),
                   plan_id=preview["plan_id"], error="plan_changed")
    inspector.call("runbook", mode="preview", manual=dict(manual, steps=[dict(action="run_check",
                   scope="config-check", command="id")]), error=True)
    cli(UPLOADER, "runbook", "preview", manual=manual, error="access_denied")
    first = inspector.call("runbook", mode="run", manual=manual, plan_id=preview["plan_id"], wait_seconds=0)
    inspector.close()
    assert first["steps"][0]["receipt"] and not first["steps"][1]["receipt"]
    done = cli(INSPECTOR, "runbook", "run", "--plan-id", preview["plan_id"],
               code=1 if expected == "failed" else 0, manual=manual)
    assert done["state"] == expected and done["next"] is None
    assert done["steps"][0]["receipt"]["task_id"] == first["steps"][0]["receipt"]["task_id"]
    if expected == "failed":
        assert done["steps"][0]["receipt"]["exit_code"] == 7 and done["steps"][1]["receipt"] is None
    else:
        assert all(s["receipt"]["exit_code"] == 0 for s in done["steps"])
    inspector = Mcp(INSPECTOR)
    assert inspector.call("runbook", mode="run", manual=manual, plan_id=done["plan_id"]) == done
    inspector.close()
    print("CLI and MCP inspection, plan binding, disconnect, no replays and stop status:", expected)


def submit():
    host = access("list")["hosts"][0]["id"]
    assert cli(INSPECTOR, "hosts", "list") == {"hosts": []}
    assert cli(INSPECTOR, "doctor", code=5)["ready"] is False
    cli(UPLOADER, "access", "list", error="owner_unavailable")
    cli(OWNER, "tasks", "get", "x", error="task_client_disabled")
    check(host, "config-check", "not-yet", error="access_denied")
    for uid in [UPLOADER, OWNER]:
        subprocess.run(["sh", "-ec", 'umask 077; cat > "$1"', "sh", FILE],
                       input=DATA, **identity(uid), check=True)
    subprocess.run(["sh", "-ec", 'echo wrong > wrong; ln -s "$1" link; truncate -s 1073741825 oversized', "sh", FILE],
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
    assert uploader.call("inspect")["readiness"]["upload"]["ready"]
    limited = identity(UPLOADER)
    limited["env"].pop("ZTERMINAL_UPLOAD_DIR", None)
    result = subprocess.run(["zterminal", "doctor", "--json"], **limited, capture_output=True)
    assert result.returncode == 5
    report = json.loads(result.stdout)
    assert report["hosts"] and not report["ready"] and not report["target_checked"]
    assert report["readiness"]["upload"]["blocked_reason"] == "file_channel_disabled"
    assert "zterminal_resume" not in inspector.tools()
    assert {"zterminal_resume", "zterminal_cancel"} <= uploader.tools()
    assert not any("audit" in name for name in uploader.tools())
    assert inspector.call("status") == cli(INSPECTOR, "status")
    for uid, client, action in [(INSPECTOR, inspector, "run_check"), (UPLOADER, uploader, "upload")]:
        visible = client.call("list_hosts")
        assert visible == cli(uid, "hosts", "list")
        assert visible["hosts"][0]["permissions"][0]["action"] == action
        assert not any(s in json.dumps(visible) for s in ("sshtrial", "ssh-target", "/home/", "program"))
    logs(host, inspector, uploader)
    manuals(host, "failed")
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
    direct = subprocess.run(["zterminal", "tasks", "output", before["id"], "--follow"],
                            **identity(INSPECTOR), capture_output=True, timeout=8)
    assert direct.returncode == 7 and direct.stdout == b"config-check\n" and direct.stderr == b"missing or invalid\n"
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
        grant = access("grant-logs", "--uid", INSPECTOR, "--host", host, "--scope", "locked-log",
                       "--source", "/home/sshtrial/diagnostic.log", "--max-lines", 2)["grant"]
        subprocess.run(["python3", "/usr/local/bin/clients.py"], check=True, timeout=60)
        access("revoke", grant["id"])
    assert uploader.call("upload", file=FILE, **job) == result
    uploader.call("upload", file="wrong", error="request_conflict", **job)
    again = cli(UPLOADER, "tasks", "upload", "--host", host, "--scope", "orders-inbox",
                "--file", FILE, "--request-id", "overwrite", "--wait", code=1)
    assert again["error"] == "destination_exists"
    access("revoke", upload["id"])
    events = access("audit", "--task", task["id"])["entries"]
    assert [e["event"] for e in events] == ["submitted", "publish_started", "finished", "duplicate"]
    assert events[2]["bytes"] == len(DATA)
    cli(UPLOADER, "access", "audit", error="owner_unavailable")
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
    manuals(host, "succeeded")
    approve("output", "output-check")
    check(host, "output", "after", error="request_conflict")
    output = check(host, "output", "bounded", "--wait")["result"]
    assert output["truncated"] and len(output["stdout"]) == 2048 and output["stderr"] == "[redacted]"
    approve("live", "live-check")
    live = check(host, "live", "watch")
    task_id = live["id"]
    for _ in range(25):
        first = inspector.call("output", task_id=task_id)
        if first["lines"]:
            break
        time.sleep(0.04)
    assert first["state"] == "running" and first["lines"][0]["text"] == "started\n"
    assert first["next"] == 1
    cli(UPLOADER, "tasks", "output", task_id, error="access_denied")
    cli(UPLOADER, "access", "tasks", error="owner_unavailable")
    assert access("output", task_id)["page"]["lines"][0]["text"] == "started\n"
    assert access("tasks")["tasks"][0]["id"] == task_id
    assert "stdout" not in json.dumps(access("tasks"))
    watched = subprocess.run(["zterminal", "tasks", "output", task_id, "--after", "1", "--follow", "--json"],
                             **identity(INSPECTOR), capture_output=True, check=True, timeout=10)
    pages = [json.loads(line) for line in watched.stdout.splitlines()]
    assert pages[-1]["state"] == "succeeded" and pages[-1]["exit_code"] == 0
    lines = [line for page in pages for line in page["lines"]]
    assert [line["sequence"] for line in lines] == [2, 3, 4]
    assert [line["text"] for line in lines if line["stream"] == "stderr"] == ["[redacted]\n"]
    assert b"private-fixture" not in watched.stdout
    assert not inspector.call("output", task_id=task_id, after=4)["lines"]
    print("Live output, CLI follow, redaction across packets, cursor and owner task list passed")
    approve("quiet", "quiet-check")
    quiet = check(host, "quiet", "silent", "--wait")
    assert quiet["state"] == "succeeded" and quiet["elapsed_ms"] >= 11000
    assert quiet["result"]["stdout"] == "completed after silence\n"
    print("Quiet check survived more than 10 seconds of SSH inactivity")
    approve("timeout", "slow-check", "--timeout", 2)
    timed = check(host, "timeout", "slow", "--wait", code=2)
    assert timed["state"] == "unknown" and timed["error"] == "timeout"
    assert check(host, "timeout", "slow", code=2) == timed
    approve("stop", "slow-check")
    stopping = check(host, "stop", "stop-request")
    time.sleep(0.8)
    result = cli(INSPECTOR, "tasks", "cancel", stopping["id"])
    assert result["state"] == "cancelling"
    for _ in range(50):
        stopped = inspector.call("task", task_id=stopping["id"])
        if stopped["state"] != "cancelling":
            break
        time.sleep(0.15)
    assert stopped["state"] in ("cancelled", "unknown"), stopped["state"]
    if stopped["state"] == "unknown":
        assert stopped["error"] == "cancel_unconfirmed"
    print("Remote check after TERM:", stopped["state"])
    owner_stop = check(host, "live", "operator-stop")
    assert access("stop", owner_stop["id"])["kind"] == "stop_requested"
    assert any(e["event"] == "owner_cancel_requested" for e in access("audit", "--task", owner_stop["id"])["entries"])
    for _ in range(48):
        if inspector.call("task", task_id=owner_stop["id"])["state"] not in ("running", "cancelling"):
            break
        time.sleep(0.1)
    else:
        raise AssertionError("owner cancellation was not processed")
    archive = access("archive")
    assert archive["segments"] == 1 and archive["through"] > 10
    assert archive == access("archive")
    grant = approve("withdraw", "slow-check")["grant"]
    pending = check(host, "withdraw", "cancel")
    time.sleep(0.8)
    access("revoke", grant["id"])
    inspector.call("task", task_id=pending["id"], error="access_denied")
    revoked = access("audit", "--task", pending["id"])["entries"][-1]
    assert revoked["event"] == "revoked" and revoked["reason"] == "authorization_changed"
    assert revoked["state"] == "unknown"
    inspector.close()
    approve("restart", "slow-check")
    pending = check(host, "restart", "interrupted")
    assert pending["state"] == "running"
    assert check(host, "restart", "interrupted")["id"] == pending["id"]
    time.sleep(0.8)
    print("Check status, truncation, redaction, timeout and in-flight revocation passed")


def recover():
    host = access("list")["hosts"][0]["id"]
    for state in ["failed", "succeeded"]:
        assert cli(INSPECTOR, "runbook", "preview", manual=manual_for(host, "manual-" + state))["state"] == state
    assert cli(INSPECTOR, "tasks", "lookup", "after")["result"]["exit_code"] == 0
    live = cli(INSPECTOR, "tasks", "lookup", "watch")
    restored = cli(INSPECTOR, "tasks", "output", live["id"], "--after", 3)
    assert restored["lines"][0]["text"] == "done\n"
    archived = access("audit", "--archive", "--task", live["id"])
    assert [e["event"] for e in archived["entries"]] == ["submitted", "finished"]
    assert "started" not in json.dumps(archived)
    print("Archive and final output survived restart")
    lost = cli(INSPECTOR, "tasks", "lookup", "interrupted", code=2)
    assert lost["state"] == "unknown" and lost["error"] == "worker_lost"
    assert check(host, "restart", "interrupted", code=2) == lost
    cli(INSPECTOR, "tasks", "cancel", lost["id"], error="outcome_uncertain")
    audit = access("audit", "--host", host, "--uid", INSPECTOR, "--limit", 100)["entries"]
    assert any(e["exit_code"] == 7 for e in audit)
    assert any(e["event"] == "recovered" and e["task_id"] == lost["id"] for e in audit)
    print("Restart recovered completed result and unknown task without replay")


def writing(client, task_id):
    for _ in range(200):
        task = client.call("task", task_id=task_id)
        assert task["state"] == "running", task.get("error")
        if 0 < task["progress"]["transferred_bytes"] < LARGE_BYTES:
            return
        time.sleep(0.01)
    raise AssertionError("no live upload progress")


def interrupt_upload():
    host = access("list")["hosts"][0]["id"]
    data = bytes(range(256)) * (LARGE_BYTES // 256) + bytes(range(LARGE_BYTES % 256))
    for uid in (UPLOADER, OWNER):
        subprocess.run(["sh", "-ec", 'umask 077; cat > "$1"', "sh", LARGE],
                       input=data, **identity(uid), check=True)
    subprocess.run(["truncate", "-s", str(len(data)), "changed"], **identity(UPLOADER), check=True)
    grant = access("grant-upload", "--uid", UPLOADER, "--host", host, "--scope", "large",
                   "--file", LARGE, "--destination", "/home/sshtrial/inbox/" + LARGE,
                   "--timeout", 600)["grant"]
    assert grant["rule"]["sha256"] == hashlib.sha256(data).hexdigest()
    client = Mcp(UPLOADER)
    args = dict(host_id=host, scope="large", file=LARGE)
    task_id = client.call("upload", **args, request_id="stop-upload")["id"]
    writing(client, task_id)
    assert client.call("cancel", task_id=task_id)["state"] == "cancelling"
    stopped = cli(UPLOADER, "tasks", "get", task_id, "--wait", code=3)
    assert stopped["state"] == "cancelled"
    assert cli(UPLOADER, "tasks", "cancel", task_id, code=3) == stopped
    client.call("resume", task_id=task_id, file=LARGE, error="not_resumable")
    print("Large upload cancellation and terminal idempotency passed")
    task_id = client.call("upload", **args, request_id="resume-upload")["id"]
    writing(client, task_id)
    client.close()
    print("Stopping service mid-write after confirmed SFTP progress")


def resume_upload():
    job = cli(UPLOADER, "tasks", "lookup", "resume-upload", code=4)
    assert job["state"] == "interrupted" and job["error"] == "worker_lost"
    task_id = job["id"]
    cli(INSPECTOR, "tasks", "cancel", task_id, error="access_denied")
    client = Mcp(UPLOADER)
    client.call("resume", task_id=task_id, file="changed", error="file_not_approved")
    client.call("resume", task_id=task_id, file=LARGE, destination="other", error=True)
    # On the first reconnection the disposable server substitutes a damaged prefix.
    bad = cli(UPLOADER, "tasks", "resume", task_id, "--file", LARGE, "--wait", code=4)
    assert bad["error"] == "partial_mismatch", bad.get("error")
    assert bad["progress"]["transferred_bytes"] == 0
    assert client.call("resume", task_id=task_id, file=LARGE)["id"] == task_id
    done = cli(UPLOADER, "tasks", "get", task_id, "--wait")
    assert done["state"] == "succeeded"
    progress = done["progress"]
    assert progress["phase"] == "complete" and progress["resumed_from"] == 131109
    assert progress["transferred_bytes"] == progress["verified_bytes"] == LARGE_BYTES
    assert client.call("cancel", task_id=task_id) == done
    client.call("resume", task_id=task_id, file=LARGE, error="not_resumable")
    client.close()
    first = access("audit", "--task", task_id, "--limit", 3)
    assert first["has_more"]
    second = access("audit", "--task", task_id, "--after", first["next"])
    entries = first["entries"] + second["entries"]
    assert [e["event"] for e in entries] == ["submitted", "recovered", "resumed", "finished",
                                                "resumed", "publish_started", "finished"]
    assert entries[-1]["bytes"] == LARGE_BYTES and entries[-1]["elapsed_ms"] > 0
    all_events = access("audit", "--limit", 100)["entries"]
    assert any(e["event"] == "denied" and e["reason"] == "file_not_approved" for e in all_events)
    assert not any(s in json.dumps(all_events, ensure_ascii=False) for s in (
        "mode=fixture", "resume-upload", "config-check", "stdout", "stderr", LARGE, "/home/", "sha256"))
    print("Restart, corrupt prefix refusal, unaligned resume, full digest and redacted audit passed")

    # The next SFTP server has a process-local file size limit. Its death
    # must leave a recoverable task. Cancelling reconnects only for cleanup.
    host = job["host_id"]
    access("grant-upload", "--uid", UPLOADER, "--host", host, "--scope", "limited",
           "--file", LARGE, "--destination", "/home/sshtrial/inbox/limited.bin")
    broken = cli(UPLOADER, "tasks", "upload", "--host", host, "--scope", "limited", "--file", LARGE,
                 "--request-id", "limited-upload", "--wait", code=4)
    assert broken["state"] == "interrupted" and broken["error"] == "write_failed", broken.get("error")
    removed = cli(UPLOADER, "tasks", "cancel", broken["id"], "--wait", code=3)
    assert removed["state"] == "cancelled"
    print("SFTP write interruption and authenticated cleanup on a new connection passed")
    downloads(host)


def downloads(host):
    expected = hashlib.sha256(bytes(range(256)) * 131072 + bytes(range(19))).hexdigest()

    def approve(scope, digest=expected, source="/home/sshtrial/inbox/" + LARGE):
        return access("grant-download", "--host", host, "--uid", INSPECTOR, "--scope", scope,
                      "--source", source, "--sha256", digest, "--bytes", LARGE_BYTES)["grant"]

    grant = approve("retrieve")
    cancelled = cli(INSPECTOR, "tasks", "download", "--scope", "retrieve", "--host", host,
                    "--request-id", "cancel-download")
    cancelled = cli(INSPECTOR, "tasks", "cancel", cancelled["id"], "--wait", code=3)
    cli(INSPECTOR, "tasks", "fetch", cancelled["id"], "--file", "cancelled", error="download_not_ready")
    reader = Mcp(INSPECTOR)
    assert {"zterminal_download", "zterminal_fetch"} <= reader.tools()
    job = dict(host_id=host, scope="retrieve", request_id="download-one")
    reader.call("download", **job, source="/other", error=True)
    cli(UPLOADER, "tasks", "download", "--scope", "retrieve", "--host", host,
        "--request-id", "unapproved", error="access_denied")
    task = reader.call("download", **job)
    reader.close()
    ready = cli(INSPECTOR, "tasks", "get", task["id"], "--wait")
    assert ready["result"] == {"kind": "download", "sha256": expected, "bytes": LARGE_BYTES}
    assert ready["progress"]["verified_bytes"] == LARGE_BYTES
    cli(UPLOADER, "tasks", "fetch", task["id"], "--file", "bad.bin", error="access_denied")
    reader = Mcp(INSPECTOR)
    reader.call("fetch", task_id=task["id"], file="../escape", error="invalid_local_file")
    assert reader.call("fetch", task_id=task["id"], file=LARGE) == ready
    cli(INSPECTOR, "tasks", "fetch", task["id"], "--file", LARGE, error="destination_exists")
    cli(INSPECTOR, "tasks", "fetch", task["id"], "--file", "second", error="download_unavailable")
    subprocess.run(["sh", "-ec", 'test "$(stat -c %a "$1")" = 600 && test "$(sha256sum "$1" | cut -d " " -f1)" = "$2"', "sh", LARGE, expected],
                   **identity(INSPECTOR), check=True)
    events = access("audit", "--task", task["id"])["entries"]
    assert [e["event"] for e in events][-2:] == ["fetch_started", "delivered"]
    assert reader.call("download", **job) == ready
    approve("bad-digest", "a" * 64)
    bad = cli(INSPECTOR, "tasks", "download", "--scope", "bad-digest", "--host", host,
              "--request-id", "reject-changed", "--file", "changed-file", code=1)
    assert bad["error"] == "digest_mismatch"
    reader.call("fetch", task_id=bad["id"], file="changed-file", error="download_not_ready")
    approve("unsafe", source="/home/sshtrial/shortcut")
    unsafe = cli(INSPECTOR, "tasks", "download", "--scope", "unsafe", "--host", host,
                 "--request-id", "reject-link", "--wait", code=1)
    assert unsafe["error"] == "unsafe_source"
    pending = cli(INSPECTOR, "tasks", "download", "--scope", "retrieve", "--host", host,
                  "--request-id", "withdraw-download", "--wait")
    access("revoke", grant["id"])
    reader.call("fetch", task_id=pending["id"], file="withdrawn", error="access_denied")
    subprocess.run(["sh", "-ec", "test ! -e changed-file && test ! -e withdrawn && test ! -e second"],
                   **identity(INSPECTOR), check=True)
    reader.close()
    print("Verified 32 MiB download, client exit, one-time collection, permissions, digest, symlink and revocation")


def max_upload():
    signal.alarm(390)
    host = access("list")["hosts"][0]["id"]
    size = 1024**3
    for uid in (OWNER, UPLOADER):
        subprocess.run(["sh", "-ec", 'umask 077; printf first > max.bin; truncate -s "$1" max.bin; printf last >> max.bin',
                        "sh", str(size - 4)], **identity(uid), check=True)
    grant = access("grant-upload", "--uid", UPLOADER, "--host", host, "--scope", "max-size",
                   "--file", "max.bin", "--destination", "/home/sshtrial/inbox/max.bin")["grant"]
    assert grant["timeout_seconds"] == 600
    done = cli(UPLOADER, "tasks", "upload", "--host", host, "--scope", "max-size", "--file", "max.bin",
               "--request-id", "max-size-upload", "--wait", timeout=200)
    assert done["result"]["bytes"] == done["progress"]["verified_bytes"] == size
    assert done["result"]["sha256"] == grant["rule"]["sha256"]
    print("1 GiB upload and full readback passed in", done["elapsed_ms"], "ms", flush=True)
    digest = grant["rule"]["sha256"]
    access("grant-download", "--uid", INSPECTOR, "--host", host, "--scope", "max-read",
           "--source", "/home/sshtrial/inbox/max.bin", "--bytes", size, "--sha256", digest)
    saved = cli(INSPECTOR, "tasks", "download", "--host", host, "--scope", "max-read", "--file", "max.bin",
                "--request-id", "max-size-download", timeout=185)
    assert saved["result"]["sha256"] == digest and saved["progress"]["verified_bytes"] == size
    check_hash = subprocess.run(["sha256sum", "max.bin"], **identity(INSPECTOR), check=True, capture_output=True)
    assert check_hash.stdout.decode().split()[0] == digest
    print("1 GiB download to inspector and independent local SHA-256 passed")


if __name__ == "__main__":
    phase = sys.argv[1]
    if phase == "submit":
        submit()
    elif phase == "recover":
        recover()
    elif phase == "interrupt-upload":
        interrupt_upload()
    elif phase == "resume-upload":
        resume_upload()
    elif phase == "max-upload":
        max_upload()
    elif phase == "locked":
        assert cli(INSPECTOR, "status")["protocol_version"] == 1
        cli(INSPECTOR, "tasks", "lookup", "after", error="credential_locked")
    elif phase == "rotated":
        assert cli(INSPECTOR, "hosts", "list") == {"hosts": []}
        cli(INSPECTOR, "tasks", "lookup", "after", error="access_denied")
    else:
        raise SystemExit("unknown test phase")
