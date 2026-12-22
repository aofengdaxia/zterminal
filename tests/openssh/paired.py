"""Only inside the isolated paired OpenSSH lab. No live credentials or services."""
import hashlib
import json
from pathlib import Path
import pwd
import subprocess
import sys
import time

import tasks
from tasks import UPLOADER, INSPECTOR, FILE, DATA, Mcp, access, cli

original_identity = tasks.identity
BAD = "候选 配置.conf"
OUT = "/home/sshtrial/inbox/"
EXPECTED_LOG = ["worker ready", "[redacted]", "任务完成"]
RETRY = bytes(2097171)


def identity(uid, route=None):
    options = original_identity(uid)
    env = options["env"]
    env.pop("ZTERMINAL_AUTH_UID", None)
    env.pop("ZTERMINAL_TASK_UID", None)
    name = route or pwd.getpwuid(uid).pw_name
    env.update(ZTERMINAL_EXECUTOR=name, ZTERMINAL_BRIDGE_UID="12002",
               ZTERMINAL_BRIDGE_SOCKET=f"/run/zt/{name}.sock")
    return options


def write(uid, name, data):
    subprocess.run(["sh", "-ec", 'umask 077; cat > "$1"', "sh", name],
                   input=data, **original_identity(uid), check=True)


def grant():
    host = access("list")["hosts"][0]["id"]
    for scope, file in [("candidate", BAD), ("published", FILE), ("bundle", "reviewed.conf")]:
        access("grant-upload", "--uid", UPLOADER, "--host", host, "--scope", scope,
               "--bytes", len(DATA), "--sha256", hashlib.sha256(DATA).hexdigest(), "--destination", OUT + file)
    access("grant-check", "--uid", UPLOADER, "--host", host, "--scope", "verify",
           "--program", "/usr/local/bin/config-check", "--cwd", "/home/sshtrial",
           "--arg=--mode", "--arg", "状态 核对")
    access("grant-check", "--uid", UPLOADER, "--host", host, "--scope", "delayed",
           "--program", "/usr/local/bin/slow-check")
    for guard in ("ready", "installed", "incompatible"):
        access("grant-check", "--uid", UPLOADER, "--host", host, "--scope", guard,
               "--program", "/usr/local/bin/" + guard)
    access("grant-logs", "--uid", INSPECTOR, "--host", host, "--scope", "recent",
           "--source", "/home/sshtrial/diagnostic.log", "--max-lines", 3)
    access("grant-download", "--uid", INSPECTOR, "--host", host, "--scope", "retrieve",
           "--source", OUT + FILE, "--sha256", hashlib.sha256(DATA).hexdigest(), "--bytes", len(DATA))


def guard():
    host = access("list")["hosts"][0]["id"]
    access("grant-upload", "--uid", UPLOADER, "--host", host, "--scope", "once",
           "--bytes", len(DATA), "--sha256", hashlib.sha256(DATA).hexdigest(),
           "--destination", OUT + "guarded.conf", "--review-required")
    access("grant-check", "--uid", UPLOADER, "--host", host, "--scope", "once-check",
           "--program", "/usr/local/bin/config-check", "--cwd", "/home/sshtrial",
           "--arg=--mode", "--arg", "状态 核对", "--review-required")


def guarded(phase):
    bot = Mcp(UPLOADER)
    host = bot.call("inspect")["hosts"][0]
    assert {g["scope"] for g in host["permissions"] if g.get("review_required")} == {"once", "once-check"}
    steps = [dict(action="upload", scope="once", file=FILE), dict(action="run_check", scope="once-check")]
    bot.call("run_check", host_id=host["id"], scope="once-check", request_id="direct", error="review_required")
    bot.call("upload", host_id=host["id"], scope="once", file=FILE, request_id="direct", error="review_required")
    for run in ("permit", "reject"):
        manual = dict(host_id=host["id"], version=2, run_id=run, steps=steps)
        preview = bot.call("runbook", mode="preview", manual=manual)
        plan = preview["plan_id"]
        if phase == "ask":
            assert preview["review"] == "required"
            bot.call("runbook", mode="run", manual=manual, plan_id=plan, error="review_required")
            pending = bot.call("runbook", mode="request", manual=manual, plan_id=plan)
            assert pending == cli(UPLOADER, "runbook", "request", "--plan-id", plan, manual=manual)
            assert pending["review"] == "pending" and pending["next"] == 1
            assert not any(v in json.dumps(pending, ensure_ascii=False) for v in (FILE, "guarded.conf", "状态 核对"))
            bot.call("runbook", mode="run", manual=manual, plan_id=plan, error="review_pending")
        elif run == "reject":
            assert preview["review"] == "rejected"
            bot.call("runbook", mode="run", manual=manual, plan_id=plan, error="review_rejected")
        else:
            assert preview["review"] == "approved"
            bot.call("runbook", mode="run", manual=dict(manual, steps=steps[::-1]),
                     plan_id=plan, error="request_conflict")
            done = cli(UPLOADER, "runbook", "run", "--plan-id", plan, manual=manual)
            assert done["state"] == "succeeded" and done["steps"][1]["receipt"]["exit_code"] == 0
            assert bot.call("runbook", mode="run", manual=manual, plan_id=plan) == done
    bot.close()
    print("Guarded plans", phase, "passed")


def allow_retry():
    host = access("list")["hosts"][0]["id"]
    access("grant-download", "--uid", INSPECTOR, "--host", host, "--scope", "retry",
           "--source", "/home/sshtrial/retry.bin", "--sha256",
           hashlib.sha256(RETRY).hexdigest(), "--bytes", len(RETRY))


def cut():
    monitor = Mcp(INSPECTOR)
    assert "zterminal_resume_download" in monitor.tools()
    host = monitor.call("list_hosts")["hosts"][0]["id"]
    for name in ("retry-good", "retry-cancel", "retry-changed"):
        job = cli(INSPECTOR, "tasks", "download", "--host", host, "--scope", "retry",
                  "--request-id", name, "--wait", code=4)
        assert job["error"] == "download_interrupted", job
        assert 0 < job["progress"]["transferred_bytes"] < len(RETRY)
        monitor.call("fetch", task_id=job["id"], file=name, error="download_not_ready")
        cli(UPLOADER, "tasks", "resume-download", job["id"], error="access_denied")
        if name == "retry-cancel":
            cancelled = monitor.call("cancel", task_id=job["id"])
            assert cancelled["state"] == "cancelled"
            monitor.call("resume_download", task_id=job["id"], error="not_resumable")
    monitor.close()
    print("Disconnected downloads stayed private. Wrong caller and cancelled resume rejected")


def resume():
    monitor = Mcp(INSPECTOR)
    before = monitor.call("task", request_id="retry-good")
    task_id = before["id"]
    assert monitor.call("resume_download", task_id=task_id)["id"] == task_id
    resumed = cli(INSPECTOR, "tasks", "get", task_id, "--wait")
    assert resumed["progress"]["resumed_from"] == before["progress"]["transferred_bytes"]
    assert resumed["progress"]["verified_bytes"] == len(RETRY)
    monitor.call("fetch", task_id=task_id, file="retry-good")
    assert (Path(identity(INSPECTOR)["cwd"]) / "retry-good").read_bytes() == RETRY
    monitor.call("resume_download", task_id=task_id, error="not_resumable")
    monitor.close()
    print("MCP resumed the same download ID after comparing the entire prefix and verified the digest")


def changed():
    job = cli(INSPECTOR, "tasks", "lookup", "retry-changed", code=4)
    refused = cli(INSPECTOR, "tasks", "resume-download", job["id"], "--file", "retry-changed", code=1)
    assert refused["error"] == "prefix_mismatch", refused
    assert not (Path(identity(INSPECTOR)["cwd"]) / "retry-changed").exists()
    print("Changed prefix rejected before any publication")


def denied(options, error=None):
    result = subprocess.run(["zterminal", "hosts", "list", "--json"],
                            capture_output=True, **options, timeout=25)
    assert result.returncode and not result.stdout
    if error:
        assert json.loads(result.stderr)["error"] == error, result.stderr[:100]


def managed():
    # The same listener code runs in the packaged desktop's child process.
    broker = original_identity(12002)
    def check():
        raw = subprocess.check_output(["zterminal-bridge", "check", "--name", "assistant"], **broker)
        return json.loads(raw)
    def desktop(uid):
        opts = identity(uid)
        env = opts["env"]
        env.pop("ZTERMINAL_UPLOAD_DIR", None)
        env.pop("ZTERMINAL_DOWNLOAD_DIR", None)
        env.update(ZTERMINAL_BRIDGE_SOCKET="/tmp/zterminal-bridge-12002/assistant.sock",
                   ZTERMINAL_MCP_FILES="both")
        return opts
    tasks.identity = desktop
    info = check()
    assert info["running"] and info["hosts"][0]["permissions"]
    session = Mcp(UPLOADER)
    assert session.call("list_hosts")["hosts"] == info["hosts"]
    assert {"zterminal_deliver","zterminal_fetch"} <= session.tools()
    folder = Path(desktop(UPLOADER)["cwd"])
    for name in ["zt-in","zt-out"]:
        assert (folder/name).stat().st_mode & 0o777 == 0o700
    write(UPLOADER, "zt-out/" + FILE, DATA)
    session.call("deliver", host_id=info["hosts"][0]["id"], file=FILE, scope="no-such-scope",
                 check_scope="verify", request_id="no-permission", error="access_denied")
    # An assistant filling all eight channels must never block the owner from pausing.
    held = subprocess.Popen(["python3", "-c", """
import os, socket, time
peers = [socket.socket(socket.AF_UNIX) for _ in range(8)]
for peer in peers:
    peer.connect(os.environ["ZTERMINAL_BRIDGE_SOCKET"])
print("ready", flush=True)
time.sleep(10)
"""], **desktop(UPLOADER), stdout=subprocess.PIPE, text=True)
    try:
        assert held.stdout.readline().strip() == "ready"
        subprocess.run(["zterminal-bridge", "pause", "--name", "assistant"], check=True, timeout=5, **broker)
    finally:
        held.terminate()
        held.wait(timeout=5)
    session.call("list_hosts", error="bridge_unavailable")
    session.close()
    assert not check()["running"]
    (folder/"zt-out").chmod(0o755)
    failed = subprocess.run(["zterminal-mcp"], **desktop(UPLOADER),
                            input=b"", capture_output=True, timeout=5)
    assert failed.returncode != 0 and not failed.stdout
    (folder/"zt-out").chmod(0o700)
    print("Managed listener, native grant test, MCP folders, pause on existing session and unsafe permissions passed")


def submit():
    denied(identity(INSPECTOR, "assistant"))
    denied(identity(UPLOADER, "mismatch"), "executor_identity_changed")
    options = identity(UPLOADER)
    options["env"]["ZTERMINAL_EXECUTOR"] = "other"
    denied(options, "executor_mismatch")
    options = identity(UPLOADER)
    options["env"]["ZTERMINAL_BRIDGE_UID"] = "12005"
    denied(options)
    print("Wrong caller, host key, route and local broker UID rejected")
    for file in [FILE, BAD]:
        write(UPLOADER, file, DATA)
    write(UPLOADER, "changed", b"x" * len(DATA))
    deploy, monitor = Mcp(UPLOADER), Mcp(INSPECTOR)
    assert "zterminal_deliver" in deploy.tools() - monitor.tools()
    for uid, client, actions in [(UPLOADER, deploy, {"run_check", "upload"}),
                                 (INSPECTOR, monitor, {"read_logs", "download"})]:
        visible = client.call("list_hosts")
        assert visible == cli(uid, "hosts", "list")
        assert visible["executor"] == pwd.getpwuid(uid).pw_name
        assert client.call("status") == cli(uid, "status")
        assert {p["action"] for p in visible["hosts"][0]["permissions"]} == actions
        assert not any(s in json.dumps(visible, ensure_ascii=False) for s in
                       ("sshtrial", "ssh-target", "/home/", "program", "--mode", "状态 核对"))
    host = visible["hosts"][0]["id"]
    job = dict(host_id=host, scope="candidate", check_scope="verify", request_id="candidate-1")
    deploy.call("deliver", file=BAD, uid=INSPECTOR, error=True, **job)
    deploy.call("deliver", file=BAD, command="id", error=True, **job)
    deploy.call("deliver", file="../" + BAD, error="invalid_local_file", **job)
    deploy.call("deliver", file="changed", error="file_not_approved", **dict(job, request_id="altered"))
    deploy.call("deliver", file=BAD, error="access_denied", **dict(job, check_scope="recent"))
    first = deploy.call("deliver", file=BAD, **job)
    deploy.close()
    failed = cli(UPLOADER, "tasks", "lookup", "candidate-1", "--wait", code=7)
    assert first["id"] == failed["id"] and failed["state"] == "failed", failed
    assert failed["upload"]["state"] == "succeeded" and failed["check"]["result"]["exit_code"] == 7
    assert failed["check"]["result"]["stderr"] == "missing or invalid\n"
    monitor.call("task", task_id=first["id"], error="access_denied")
    monitor.call("task", task_id=failed["check"]["id"], error="access_denied")
    deploy = Mcp(UPLOADER)
    assert deploy.call("deliver", file=BAD, **job) == failed
    deploy.call("upload", host_id=host, file=BAD, scope="candidate", request_id="candidate-1",
                error="request_conflict")
    page = deploy.call("output", task_id=failed["check"]["id"])
    assert any("invalid" in line["text"] for line in page["lines"])
    print("MCP disconnect, exit 7, separate receipts, duplicate, filtered output and permission checks passed")
    log_job = dict(host_id=host, scope="recent", request_id="incident-1")
    deploy.call("read_logs", error="access_denied", **log_job)
    log = monitor.call("read_logs", **log_job)
    result = cli(INSPECTOR, "tasks", "get", log["id"], "--wait")
    assert result["result"]["lines"] == EXPECTED_LOG
    assert "never-return" not in json.dumps(result)
    done = cli(UPLOADER, "tasks", "deliver", "--host", host, "--scope", "published",
               "--check-scope", "verify", "--file", FILE, "--request-id", "release-1", "--wait")
    assert deploy.call("task", request_id="release-1") == done
    assert done["state"] == "succeeded" and done["check"]["result"]["exit_code"] == 0
    assert done["upload"]["result"]["sha256"] == hashlib.sha256(DATA).hexdigest()
    download = cli(INSPECTOR, "tasks", "download", "--host", host, "--scope", "retrieve",
                   "--request-id", "copy", "--wait")
    assert monitor.call("fetch", file=FILE, task_id=download["id"]) == download
    assert (Path(identity(INSPECTOR)["cwd"]) / FILE).read_bytes() == DATA
    monitor.call("fetch", file=FILE, task_id=download["id"], error="destination_exists")
    monitor.call("fetch", file="again", task_id=download["id"], error="download_unavailable")
    for client, uid, steps in [
        (deploy, UPLOADER, [dict(action="upload", scope="bundle", file=FILE), dict(action="run_check", scope="verify")]),
        (monitor, INSPECTOR, [dict(action="read_logs", scope="recent"), dict(action="download", scope="retrieve")]),
    ]:
        report = client.call("inspect")
        assert report["executor"] == pwd.getpwuid(uid).pw_name and report["ready"]
        assert cli(uid, "doctor")["hosts"] == report["hosts"]
        manual = dict(host_id=host, run_id="paired-fixture", version=1, steps=steps)
        preview = client.call("runbook", mode="preview", manual=manual)
        assert preview["next"] == 1 and preview["executor"] == report["executor"]
        assert not any(s in json.dumps(preview, ensure_ascii=False) for s in (FILE, "reviewed.conf", "/home/"))
        if uid == UPLOADER:
            bad_file = dict(manual, steps=[dict(steps[0], file="../file"), steps[1]])
            client.call("runbook", mode="run", manual=bad_file, plan_id=preview["plan_id"], error="invalid_local_file")
        done = cli(uid, "runbook", "run", "--plan-id", preview["plan_id"], manual=manual)
        assert done["state"] == "succeeded" and all(s["receipt"]["state"] == "succeeded" for s in done["steps"])
        assert client.call("runbook", mode="run", manual=manual, plan_id=preview["plan_id"]) == done
        receipt = done["steps"][0 if uid == UPLOADER else 1]["receipt"]
        assert receipt["bytes"] == len(DATA) and receipt["sha256"] == hashlib.sha256(DATA).hexdigest()
        if uid == INSPECTOR:
            client.call("fetch", file="manual-copy.conf", task_id=receipt["task_id"])
            assert (Path(identity(uid)["cwd"]) / "manual-copy.conf").read_bytes() == DATA
    print("Paired manuals over both SSH links, checked upload, staged download and explicit fetch passed")
    for guard, code, state in [("ready", 0, "succeeded"), ("installed", 42, "already_satisfied"),
                               ("incompatible", 7, "failed")]:
        manual = dict(host_id=host, run_id="gate-" + guard, version=1, preflight=True,
                      steps=[dict(action="run_check", scope=guard), dict(action="run_check", scope="verify")])
        plan = deploy.call("runbook", mode="preview", manual=manual)
        assert plan["preflight"] and plan["next"] == 1
        deploy.call("runbook", mode="run", manual=dict(manual, preflight=False),
                    plan_id=plan["plan_id"], error="plan_changed")
        result = cli(UPLOADER, "runbook", "run", "--plan-id", plan["plan_id"], manual=manual, code=int(code==7))
        assert result["state"] == state and result["next"] is None
        first, second = result["steps"]
        assert first["receipt"]["exit_code"] == code
        assert bool(second.get("skipped")) == (code == 42)
        assert (second["receipt"] is not None) == (code == 0)
        assert deploy.call("runbook", mode="run", manual=manual, plan_id=plan["plan_id"]) == result
    print("Runbook preflight advanced, skipped or stopped with the verified exit code")
    deploy.close()
    monitor.close()
    print("Verified publication, successful check, redacted log and one-time cross-device download passed")


def unplug():
    host = cli(UPLOADER, "hosts", "list")["hosts"][0]["id"]
    submitted = cli(UPLOADER, "tasks", "check", "--host", host, "--scope", "delayed",
                    "--request-id", "offline")
    assert submitted["state"] == "running"


def reconnect():
    result = cli(UPLOADER, "tasks", "lookup", "offline")
    assert result["state"] == "succeeded" and result["result"]["exit_code"] == 0
    print("Executor finished while submitter had no network, no retry needed")


def revoke():
    listing = access("list")
    events = access("audit", "--uid", UPLOADER, "--limit", 100)["entries"]
    assert sum(e["event"] == "finished" and e["action"] == "upload" for e in events) == 3
    # Original four operations plus three preflights. Only "ready"
    # may invoke its second check. A repeated run adds no tasks.
    assert sum(e["event"] == "finished" and e["action"] == "run_check" for e in events) == 8
    assert not any(s in json.dumps(events) for s in ("missing or invalid", "sshtrial", "/home/", "mode=fixture"))
    for grant in listing["grants"]:
        if grant["scope"] == "published":
            access("revoke", grant["id"])


def revoked():
    deploy, monitor = Mcp(UPLOADER), Mcp(INSPECTOR)
    host = deploy.call("list_hosts")["hosts"][0]["id"]
    assert deploy.call("task", request_id="release-1")["state"] == "succeeded"
    Path("/run/old-session").touch()
    for _ in range(150):
        if Path("/run/revoked").exists():
            break
        time.sleep(0.1)
    deploy.call("deliver", host_id=host, scope="published", check_scope="verify", file=FILE,
                request_id="release-2", error="access_denied")
    deploy.call("task", request_id="release-1", error="access_denied")
    assert monitor.call("task", request_id="incident-1")["result"]["lines"] == EXPECTED_LOG
    deploy.close()
    monitor.close()
    print("Existing session lost revoked upload immediately, independent log access retained")


if __name__ == "__main__":
    phase = sys.argv[1]
    if phase in ("submit", "revoked", "unplug", "reconnect", "cut", "resume", "changed", "ask", "decided"):
        tasks.identity = identity
    {"guard": guard, "ask": lambda: guarded("ask"), "decided": lambda: guarded("decided"),
     "grant": grant, "managed": managed, "submit": submit, "revoke": revoke, "revoked": revoked,
     "allow-retry": allow_retry, "cut": cut, "resume": resume, "changed": changed,
     "unplug": unplug, "reconnect": reconnect}[phase]()
