"""Exercise a packaged Linux or macOS MCP + desktop in a disposable HOME, without a GUI or service.

Needs Python cryptography for an isolated encrypted test catalog. The default test is offline.
On macOS pass the installed .app, including any spaces or Finder copy suffix in its name.
Pass --openssh to also exercise SSH and SFTP against a disposable loopback Docker container.
"""
import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
import select
import subprocess
import sys
import tempfile

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


@contextmanager
def client(exe, home, name):
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "ZTERMINAL_DESKTOP_CLIENT": name}
    with subprocess.Popen([exe], cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        def rpc(method, params, ident=1):
            message = dict(jsonrpc="2.0", method=method, params=params)
            if ident:
                message["id"] = ident
            process.stdin.write((json.dumps(message) + "\n").encode())
            process.stdin.flush()
            if ident:
                assert select.select([process.stdout], [], [], 15)[0], method
                line = process.stdout.readline()
                assert line, "Check the program directory and desktop runtime dependencies"
                response = json.loads(line)
                assert response["id"] == ident and "result" in response, method
                return response["result"]

        def call(tool, **arguments):
            return rpc("tools/call", dict(name="zterminal_" + tool, arguments=arguments), 3)

        try:
            rpc("initialize", dict(protocolVersion="2025-06-18", capabilities={},
                                   clientInfo={"name": "isolated-test", "version": "1"}))
            rpc("notifications/initialized", {}, None)
            tools = rpc("tools/list", {}, 2)["tools"]
            yield call, {t["name"] for t in tools}
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                raise
        assert process.returncode == 0


@contextmanager
def openssh():
    image = "zterminal-openssh-test:local"
    subprocess.run(["docker", "build", "-q", "-t", image, Path(__file__).parent / "openssh"], check=True)
    container = subprocess.check_output([
        "docker", "run", "-d", "--rm", "-p", "127.0.0.1::22222", image, "sleep", "180"
    ], text=True).strip()

    def run(*args, data=None):
        return subprocess.check_output(["docker", "exec", "-i", container, *args], input=data, timeout=15)

    try:
        address = subprocess.check_output(["docker", "port", container, "22222/tcp"], text=True).strip()
        host, port = address.rsplit(":", 1)
        assert host == "127.0.0.1"
        password = secrets.token_hex(24)
        run("chpasswd", data=f"sshtrial:{password}\n".encode())
        run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "/run/test-host")
        pin = run("ssh-keygen", "-l", "-E", "sha256", "-f", "/run/test-host.pub").decode().split()[1]
        run("/usr/sbin/sshd", "-f", "/dev/null", "-h", "/run/test-host", "-p", "22222",
            "-o", "AllowUsers=sshtrial", "-o", "DisableForwarding=yes", "-o", "UsePAM=no",
            "-o", "PermitRootLogin=no", "-o", "Subsystem=sftp internal-sftp")
        yield int(port), password, pin
    finally:
        subprocess.run(["docker", "stop", "-t", "1", container], check=True, stdout=subprocess.DEVNULL)


def round_trip(call, home, record, save):
    with openssh() as (port, password, pin):
        target = record("deployment")
        host = target["host"]
        host["profile"].update(address="127.0.0.1", port=port, login="sshtrial")
        target["secret"]["value"] = password
        save("hosts.v1", b"zterminal/macos/hosts/v1", [target])
        ident = host["revision"]
        listed = call("list_hosts")["structuredContent"]["hosts"]
        assert len(listed) == 1 and listed[0]["id"] == ident
        assert password not in str(listed) and "127.0.0.1" not in str(listed)
        for name in ["zt-in", "zt-out"]:
            (home / name).mkdir(mode=0o700, exist_ok=True)

        def remote(tool, **params):
            response = call(tool, host_id=ident, **params)
            assert not response.get("isError"), tool
            return response["structuredContent"]

        # A real but unrecognized server is rejected until the correct pin is in the catalog.
        assert call("connect", host_id=ident)["isError"]
        host["fingerprint"] = pin
        save("hosts.v1", b"zterminal/macos/hosts/v1", [target])
        assert remote("connect")["fingerprint_verified"]
        assert remote("check", check="disk")["exit_code"] == 0
        assert remote("exec", command="printf 'remote-ok'")["stdout"] == "remote-ok"
        failed = call("exec", host_id=ident, command="printf 'password=fixture\\n'; exit 7")
        assert failed["isError"] and failed["structuredContent"]["exit_code"] == 7
        assert failed["structuredContent"]["stdout"] == "[redacted]\n"
        folder, name = "/home/sshtrial/inbox", "文件 01.bin"
        data = secrets.token_bytes(1024 * 1024 + 17)
        (home / "zt-out" / name).write_bytes(data)
        upload = dict(file=name, directory=folder)
        download = dict(path=f"{folder}/{name}")
        for tool, params in [("upload", upload), ("download", download)]:
            assert remote(tool, **params) == dict(direction=tool, verified=True, bytes=len(data))
            assert call(tool, host_id=ident, **params)["isError"], "No overwrites"
        assert (home / "zt-in" / name).read_bytes() == data
        save("hosts.v1", b"zterminal/macos/hosts/v1", [])
        assert call("exec", host_id=ident, command="true")["isError"]
        assert call("list_hosts")["structuredContent"] == {"hosts": []}
    print("OpenSSH verified without a display: pin mismatch, login, check, command, redaction, SFTP")


def check(exe, home, live):
    cfg = home / ".codex/config.toml"
    cfg.parent.mkdir()
    registration = (f'[mcp_servers.zterminal]\ncommand={json.dumps(str(exe), ensure_ascii=False)}\n'
                    '[mcp_servers.zterminal.env]\nZTERMINAL_DESKTOP_CLIENT="codex"\n')
    cfg.write_text(registration)
    support = "Library/Application Support" if sys.platform == "darwin" else ".local/share"
    vault = home / support / "io.github.aofengdaxia.zterminal/credentials"
    basic = {"zterminal_list_hosts", "zterminal_status", "zterminal_connect", "zterminal_check"}
    with client(exe, home, "codex") as (call, tools):
        assert tools == basic
        assert not call("status")["structuredContent"]["enabled"]
        assert call("connect", host_id="fake")["isError"]
        assert not vault.exists(), "Registration alone must not provision credentials"

    vault.mkdir(parents=True)
    key = AESGCM.generate_key(bit_length=256)
    (vault / "master.key").write_bytes(key)

    def save(file, context, data):
        nonce = secrets.token_bytes(12)
        content = AESGCM(key).encrypt(nonce, json.dumps(data).encode(), context)
        (vault / file).write_bytes(nonce + content)

    def record(label, pin=True):
        host = dict(id="personal-" + secrets.token_hex(16), revision=secrets.token_hex(16),
                    profile=dict(alias=label, address="unreachable.invalid", port=22, login="fixture-user",
                                 method="password", environment="test"),
                    fingerprint="SHA256:" + "A" * 43 if pin else "")
        return dict(host=host, secret={"value": "fixture-marker", "certificate": None})

    def grant(item, upload=False, download=False):
        host = item["host"]
        return dict(target={"host_id": host["id"], "revision": host["revision"]},
                    scope={"exec": False, "upload": upload, "download": download})

    # Build 36 must never gain broader rights merely because a binary was upgraded.
    approved = record("test-host")
    untrusted = record("untrusted", False)
    hidden = record("hidden")
    save("hosts.v1", b"zterminal/macos/hosts/v1", [approved, untrusted, hidden])
    policy = dict(owner=os.geteuid(), revision=secrets.token_hex(16), clients=["codex"], events=[],
                  grants=[grant(approved, upload=True), grant(untrusted, download=True)])
    save("assistant.v1", b"zterminal/desktop/assistant/v1", policy)

    with client(exe, home, "codex") as (call, tools):
        assert tools == basic | {"zterminal_upload"}
        data = call("list_hosts")["structuredContent"]
        ident = approved["host"]["revision"]
        assert data == {"hosts": [{"alias": "test-host", "id": ident, "permissions": {
            "connect": True, "check": True, "exec": False, "upload": True, "download": False}}]}
        assert call("connect", host_id=hidden["host"]["revision"])["isError"]
        assert call("connect", host_id=untrusted["host"]["revision"])["isError"]
        assert call("upload", host_id=ident, file="../master.key", directory="/tmp")["isError"]
        assert call("check", host_id=ident, check="disk; true")["isError"]

        # Keep the MCP process open. Revocation cannot depend on a restart.
        approved["host"]["revision"] = secrets.token_hex(16)
        save("hosts.v1", b"zterminal/macos/hosts/v1", [approved, untrusted, hidden])
        assert call("list_hosts")["structuredContent"] == {"hosts": []}
        assert call("connect", host_id=ident)["isError"]
        cfg.unlink()
        assert not call("status")["structuredContent"]["enabled"]
        assert call("list_hosts")["isError"]
    print("Legacy personal MCP verified: original scopes, stale handles, live revocation")

    # One confirmed registration, before any hosts exist. Keep this MCP process
    # running for the entire lifecycle, including the optional OpenSSH test.
    cfg.write_text(registration)
    save("hosts.v1", b"zterminal/macos/hosts/v1", [])
    current = dict(owner=os.geteuid(), revision=secrets.token_hex(16), clients=["codex"],
                   events=[], all_trusted=True)
    save("assistant.v1", b"zterminal/desktop/assistant/v1", current)
    original = (vault / "assistant.v1").read_bytes()
    with client(exe, home, "codex") as (call, tools):
        assert tools == basic | {"zterminal_exec", "zterminal_upload", "zterminal_download"}
        assert call("list_hosts")["structuredContent"] == {"hosts": []}
        state = call("status")["structuredContent"]
        assert state["enabled"] and not state["ready"]
        save("hosts.v1", b"zterminal/macos/hosts/v1", [approved, untrusted, hidden])
        listed = call("list_hosts")["structuredContent"]["hosts"]
        assert {h["id"] for h in listed} == {h["host"]["revision"] for h in (approved, hidden)}
        assert all(h["permissions"] == dict(connect=True, check=True, exec=True, upload=True, download=True)
                   for h in listed)
        assert call("exec", host_id=untrusted["host"]["revision"], command="true")["isError"]
        old = approved["host"]["revision"]
        approved["host"]["revision"] = secrets.token_hex(16)
        approved["host"]["profile"]["alias"] = "renamed"
        save("hosts.v1", b"zterminal/macos/hosts/v1", [approved])
        assert call("exec", host_id=old, command="true")["isError"]
        assert call("download", host_id=hidden["host"]["revision"], path="/tmp/file")["isError"]
        assert call("list_hosts")["structuredContent"]["hosts"][0]["alias"] == "renamed"
        # The whole 128-host catalog must fit in one response, even at the
        # 96-byte alias limit. Registration must remain independent of its size.
        catalog = [record("机" * 31 + f"{n:03}") for n in range(128)]
        save("hosts.v1", b"zterminal/macos/hosts/v1", catalog)
        listed = call("list_hosts")["structuredContent"]["hosts"]
        assert call("status")["structuredContent"]["hosts"] == len(catalog)
        assert {h["id"]: h["alias"] for h in listed} == {
            item["host"]["revision"]: item["host"]["profile"]["alias"] for item in catalog}
        assert all(h["permissions"] == dict(connect=True, check=True, exec=True, upload=True, download=True)
                   for h in listed)
        assert (vault / "assistant.v1").read_bytes() == original
        if live:
            round_trip(call, home, record, save)
        assert cfg.read_text() == registration
        encoded = (vault / "assistant.v1").read_bytes()
        after = json.loads(AESGCM(key).decrypt(encoded[:12], encoded[12:], b"zterminal/desktop/assistant/v1"))
        events = after.pop("events")
        assert after == {k: v for k, v in current.items() if k != "events"}
        if live:
            assert {"connect", "exec", "check", "upload", "download"} == {e["action"] for e in events}
            assert all(set(e) == {"id", "alias", "client", "action", "time", "state"} for e in events)
        save("assistant.v1", b"zterminal/desktop/assistant/v1",
             dict(current, revision=secrets.token_hex(16), clients=[], all_trusted=False))
        save("hosts.v1", b"zterminal/macos/hosts/v1", [approved])
        assert not call("status")["structuredContent"]["enabled"]
        assert call("list_hosts")["structuredContent"] == {"hosts": []}
        assert call("exec", host_id=approved["host"]["revision"], command="true")["isError"]
    print("One registration verified: empty to full catalog, automatic new hosts, edits, deletion, disable")


if __name__ == "__main__":
    assert sys.platform in ("linux", "darwin") and os.geteuid() != 0
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mcp", type=Path)
    parser.add_argument("--openssh", action="store_true")
    args = parser.parse_args()
    program = args.mcp.resolve(strict=True)
    if sys.platform == "darwin":
        assert program.suffix.lower() == ".app"
        subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", program], check=True)
        program = program / "Contents/MacOS/zterminal-mcp"
        assert program.with_name("zterminal").is_file()
    else:
        assert program.name == "zterminal-mcp" and program.with_name("zterminal-desktop").is_file()
    assert program.is_file() and not program.is_symlink() and os.access(program, os.X_OK)
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as temporary:
        check(program, Path(temporary).resolve(strict=True), args.openssh)
