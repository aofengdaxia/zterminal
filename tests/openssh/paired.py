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
    for scope, file in [("candidate", BAD), ("published", FILE)]:
        access("grant-upload", "--uid", UPLOADER, "--host", host, "--scope", scope,
               "--bytes", len(DATA), "--sha256", hashlib.sha256(DATA).hexdigest(), "--destination", OUT + file)
    access("grant-check", "--uid", UPLOADER, "--host", host, "--scope", "verify",
           "--program", "/usr/local/bin/config-check")
    access("grant-check", "--uid", UPLOADER, "--host", host, "--scope", "delayed",
           "--program", "/usr/local/bin/slow-check")
    access("grant-logs", "--uid", INSPECTOR, "--host", host, "--scope", "recent",
           "--source", "/home/sshtrial/diagnostic.log", "--max-lines", 3)
    access("grant-download", "--uid", INSPECTOR, "--host", host, "--scope", "retrieve",
           "--source", OUT + FILE, "--sha256", hashlib.sha256(DATA).hexdigest(), "--bytes", len(DATA))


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
        assert not any(s in json.dumps(visible) for s in ("sshtrial", "ssh-target", "/home/", "program"))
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
    assert sum(e["event"] == "finished" and e["action"] == "upload" for e in events) == 2
    assert sum(e["event"] == "finished" and e["action"] == "run_check" for e in events) == 3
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
    if phase in ("submit", "revoked", "unplug", "reconnect"):
        tasks.identity = identity
    {"grant": grant, "managed": managed, "submit": submit, "revoke": revoke, "revoked": revoked,
     "unplug": unplug, "reconnect": reconnect}[phase]()
