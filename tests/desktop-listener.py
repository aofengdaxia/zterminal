"""Check the packaged desktop's real headless entry point without a display or SSH service."""
import base64
import hashlib
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time


def check(desktop, bridge):
    uid = os.geteuid()
    assert uid != 0, "run as an ordinary user"
    name = "fixture-" + secrets.token_hex(8)
    prefix = "/private/tmp" if sys.platform == "darwin" else "/tmp"
    endpoint = Path(prefix) / f"zterminal-bridge-{uid}" / (name + ".sock")
    assert not endpoint.exists()
    with tempfile.TemporaryDirectory() as home:
        env = {"HOME": home, "PATH": "/usr/bin:/bin"}
        # Some isolated Linux build machines install GTK outside the system.
        if "LD_LIBRARY_PATH" in os.environ:
            env["LD_LIBRARY_PATH"] = os.environ["LD_LIBRARY_PATH"]
        public = subprocess.check_output(
            [bridge, "pair", "--name", name, "--address", "runner.invalid", "--login", "receiver",
             "--pin", "SHA256:" + "A" * 43, "--assistant-uid", str(uid + 1), "--service-uid", "12001"],
            env=env, timeout=5)
        key = base64.b64decode(public.split()[-1])
        revision = "SHA256:" + base64.b64encode(hashlib.sha256(key).digest()).decode().rstrip("=")
        args = [desktop, "--zterminal-managed-listener", name]
        assert subprocess.run([*args, "stale"], env=env, timeout=5).returncode == 1
        assert not endpoint.exists()
        child = subprocess.Popen([*args, revision], env=env, stdin=subprocess.DEVNULL, cwd="/")
        try:
            for _ in range(100):
                if endpoint.is_socket() or child.poll() is not None:
                    break
                time.sleep(.05)
            assert child.poll() is None
            with socket.socket(socket.AF_UNIX) as conn:
                conn.settimeout(3)
                conn.connect(str(endpoint))
                assert conn.makefile("rb").readline() == public
                conn.sendall(b"?")
            subprocess.run([bridge, "pause", "--name", name], env=env, check=True, timeout=5)
            assert child.wait(timeout=5) == 0
            print("Packaged listener rejected stale identity, started without a desktop and paused via CLI")
        finally:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=5)
            endpoint.unlink(missing_ok=True)
            endpoint.with_suffix(".sock.lock").unlink(missing_ok=True)


if __name__ == "__main__":
    check(*(Path(arg).resolve() for arg in sys.argv[1:]))
