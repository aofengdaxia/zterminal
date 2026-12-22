"""Only in the paired lab, as its disposable owner. No GUI, secret flags or logs."""
import errno
import json
import os
from pathlib import Path
import pty
import select
import signal
import subprocess
import sys
import termios

signal.alarm(80)
home = Path.home()
key = home / "identity"
password = (home / "test-password").read_bytes().strip()
pin = (home / "expected").read_bytes().strip()
def command(args):
    if args[0] in ("host", "review"):
        return ["zterminald", "--maintain", "--json", *args]
    return ["zterminal", "access", "--json", *args]


def call(*args, error=None):
    result = subprocess.run(command(args), input=b"", capture_output=True, timeout=22)
    if error:
        assert result.returncode == 1 and json.loads(result.stderr)["error"] == error
        return
    assert result.returncode == 0
    return json.loads(result.stdout)


def terminal(args, *, accept=True, secret=None, error=None, affected=None, on_prompt=None):
    pid, fd = pty.fork()
    if not pid:
        os.execvp(command(args)[0], command(args))
    transcript = bytearray()
    replies = 0
    try:
        while True:
            assert select.select([fd], [], [], 22)[0], "owner prompt timeout"
            try:
                chunk = os.read(fd, 4096)
            except OSError as exc:
                if exc.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            transcript.extend(chunk)
            if not transcript.endswith(b" > "):
                continue
            if replies == 0:
                assert pin in transcript and b"yes" in transcript
                if affected:
                    assert affected.encode() in transcript
                if on_prompt:
                    on_prompt()
                line = b"yes" if accept else b"no"
            else:
                assert replies == 1 and secret
                line = secret
            # Wait until the controller has turned off echo. No real credentials.
            for _ in range(100):
                if not termios.tcgetattr(fd)[3] & termios.ECHO:
                    break
                select.select([], [], [], .01)
            assert not termios.tcgetattr(fd)[3] & termios.ECHO
            os.write(fd, line + b"\r")
            replies += 1
    finally:
        os.close(fd)
    _, status = os.waitpid(pid, 0)
    assert os.waitstatus_to_exitcode(status) == int(bool(error))
    assert password not in transcript and str(key).encode() not in transcript
    assert replies == 1 + int(secret is not None)
    result = json.loads(transcript.decode().strip().splitlines()[-1])
    if error:
        assert result["error"] == error, result.get("error")
    else:
        return result


if sys.argv[1] == "review":
    pending = call("reviews")["reviews"]
    assert len(pending) == 2
    for item in pending:
        assert item["uid"] == 12003 and item["state"] == "pending"
        args = ["review", item["id"]]
        approve = item["book"]["run_id"] == "permit"
        assert terminal(args, accept=approve, affected="guarded.conf")["approved"] == approve
        # Replays of the request cannot approve it again.
        assert item["id"] not in {r["id"] for r in call("reviews")["reviews"]}
    events = call("audit", "--uid", "12003", "--limit", "100")["entries"]
    assert {e["event"] for e in events if e.get("review_id")} >= {
        "review_requested", "review_approved", "review_rejected"}
    assert "guarded.conf" not in json.dumps(events)
    print("Owner reviewed exact steps and file identity over the isolated owner TTY")
    sys.exit()

if sys.argv[1] == "remove":
    saved = call("list")["hosts"][0]
    args = ["host", "remove", saved["id"], "--if-revision", saved["revision"]]
    terminal(args, accept=False, error="cancelled")
    assert call("host", "test", saved["id"])["verified"]
    assert terminal(args)["removed"]
    assert call("list")["hosts"] == []
    print("Interactive removal cancelled and then confirmed")
    sys.exit()

add = ["host", "add", "--alias", "orders-integration", "--address", "ssh-target",
       "--port", "22222", "--login", "sshtrial", "--environment", "test", "--method", "ed25519"]
call(*add, error="interactive_owner_terminal_required")
terminal(add, accept=False, error="cancelled")
key.chmod(0o644)
terminal(add, secret=os.fsencode(key), error="invalid_credential")
key.chmod(0o600)
assert not call("list")["hosts"]
saved = terminal(add, secret=os.fsencode(key))
assert saved["verified"]
host = saved["id"]
assert call("host", "test", host)["verified"]
rotate = ["host", "rotate", host, "--method", "password", "--if-revision", saved["revision"]]
grant = ["grant-check", "--uid", "12003", "--host", host,
         "--program", "/usr/local/bin/slow-check", "--scope"]
call(*grant, "before-rotation")
terminal(rotate, secret=b"not-the-password", error="authentication_failed", affected="before-rotation")
assert call("host", "test", host)["verified"]
assert len(call("list")["grants"]) == 1
terminal(rotate, secret=password, error="authorization_changed",
         on_prompt=lambda: call(*grant, "made-during-review"))
assert len(call("list")["grants"]) == 2
updated = terminal(rotate, secret=password, affected="made-during-review")
assert updated["id"] == host and updated["revision"] != saved["revision"]
assert not call("list")["grants"]
assert call("host", "test", host)["verified"]
print("TTY host setup, no echo, private key checks, pinned login and atomic rotation passed")
