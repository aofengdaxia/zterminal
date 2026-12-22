"""Exercise a packaged Linux MCP + desktop pair in a disposable HOME without any GUI or service.

Needs Python cryptography for an isolated encrypted test catalog. The default test is offline.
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
                assert line, "Check the program directory and installed GTK/WebKit libraries"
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


def round_trip(exe, home, record, grant, policy, save):
    with openssh() as (port, password, pin):
        target = record("deployment")
        host = target["host"]
        host["profile"].update(address="127.0.0.1", port=port, login="sshtrial")
        target["secret"]["value"] = password
        rights = grant(target, upload=True, download=True)
        rights["scope"]["exec"] = True
        policy.update(grants=[rights], revision=secrets.token_hex(16))
        save("hosts.v1", b"zterminal/macos/hosts/v1", [target])
        save("assistant.v1", b"zterminal/desktop/assistant/v1", policy)
        ident = host["revision"]
        for name in ["zt-in", "zt-out"]:
            (home / name).mkdir(mode=0o700, exist_ok=True)
        with client(exe, home, "codex") as (call, tools):
            def remote(tool, **params):
                response = call(tool, host_id=ident, **params)
                assert not response.get("isError"), tool
                return response["structuredContent"]

            assert {"zterminal_exec", "zterminal_upload", "zterminal_download"} <= tools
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
    print("OpenSSH verified without a display: pin mismatch, login, check, command, redaction, SFTP")


def check(exe, home, live):
    cfg = home / ".codex/config.toml"
    cfg.parent.mkdir()
    registration = (f'[mcp_servers.zterminal]\ncommand={json.dumps(str(exe))}\n'
                    '[mcp_servers.zterminal.env]\nZTERMINAL_DESKTOP_CLIENT="codex"\n')
    cfg.write_text(registration)
    vault = home / ".local/share/io.github.aofengdaxia.zterminal/credentials"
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
    print("Packaged personal MCP verified without a display: registration, scope, stale hosts, live revocation")
    if live:
        cfg.write_text(registration)
        round_trip(exe, home, record, grant, policy, save)


if __name__ == "__main__":
    assert sys.platform == "linux" and os.geteuid() != 0
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mcp", type=Path)
    parser.add_argument("--openssh", action="store_true")
    args = parser.parse_args()
    program = args.mcp.resolve(strict=True)
    assert program.name == "zterminal-mcp" and program.with_name("zterminal-desktop").is_file()
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as temporary:
        check(program, Path(temporary), args.openssh)
