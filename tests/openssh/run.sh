#!/usr/bin/env bash
# Disposable Linux test. Requires Rust, Python 3 and Docker. No ports or host credentials.
set -euo pipefail
cd "$(dirname "$0")/../.."
cargo build --locked -p zterminald --example owner_probe
target_dir="${CARGO_TARGET_DIR:-target}/debug"
bin="${ZTERMINAL_TEST_BIN_DIR:-$target_dir}"
if [[ -z "${ZTERMINAL_TEST_BIN_DIR:-}" ]]; then
    cargo build --locked -p zterminald -p zterminal -p zterminal-mcp
fi
image="zterminal-openssh-test:local"
docker build -q -t "$image" tests/openssh
client_image="$image"
checks=5
if [[ -n "${ZTERMINAL_TEST_CODEX:-}" || -n "${ZTERMINAL_TEST_CLAUDE:-}" ]]; then
    client_image="zterminal-openssh-clients:local"
    docker build -q -t "$client_image" -f tests/openssh/clients.Dockerfile tests/openssh
fi
name="zt-p02-$$-$RANDOM"
network="$name-net"
server=""
client=""
cleanup() {
    if [[ -n "$server" ]]; then docker stop -t 1 "$server" >/dev/null; fi
    if [[ -n "$client" ]]; then docker stop -t 1 "$client" >/dev/null; fi
    docker network rm "$network" >/dev/null
}
docker network create --internal "$network" >/dev/null
trap cleanup EXIT
server_storage=()
client_storage=()
if [[ "${ZTERMINAL_TEST_TMPFS:-0}" == 1 ]]; then
    # Large-file testing on VFS: disposable staging in RAM, not the host's filesystem.
    server_storage=(--tmpfs /home/sshtrial/inbox:size=1250m,uid=12004,gid=12004,mode=700)
    client_storage=(--tmpfs /home/inspector:size=1250m,uid=12005,gid=12005,mode=700 --tmpfs /tmp:rw,size=1400m,mode=1777)
fi
server=$(docker run -d --rm "${server_storage[@]}" --network "$network" --network-alias ssh-target "$image" sleep 480)
client=$(docker run -d --rm "${client_storage[@]}" --network "$network" "$client_image" sleep 480)
if [[ "$client_image" != "$image" ]]; then
    docker cp tests/openssh/clients.py "$client:/usr/local/bin/clients.py"
fi
if [[ -n "${ZTERMINAL_TEST_CODEX:-}" ]]; then
    docker cp -L "$ZTERMINAL_TEST_CODEX" "$client:/usr/local/bin/codex"
    docker exec "$client" chmod 755 /usr/local/bin/codex
    checks=6
fi
if [[ -n "${ZTERMINAL_TEST_CLAUDE:-}" ]]; then
    docker cp -L "$ZTERMINAL_TEST_CLAUDE" "$client:/usr/local/bin/claude"
    docker exec "$client" chmod 755 /usr/local/bin/claude
fi
docker cp "$bin/zterminald" "$client:/usr/local/bin/zterminald"
docker cp "$target_dir/examples/owner_probe" "$client:/usr/local/bin/owner_probe"
for binary in zterminal zterminal-mcp; do
    docker cp "$bin/$binary" "$client:/usr/local/bin/$binary"
done
docker exec "$client" chmod 755 /usr/local/bin/zterminald /usr/local/bin/owner_probe /usr/local/bin/zterminal /usr/local/bin/zterminal-mcp
docker exec -u desktop "$client" sh -ec '
    umask 077
    ssh-keygen -q -t ed25519 -N "" -f /home/desktop/identity
    head -c 32 /dev/urandom | base64 > /home/desktop/test-password'
docker exec -u desktop "$client" cat /home/desktop/identity.pub |
    docker exec -i -u sshtrial "$server" sh -ec 'umask 077; mkdir /home/sshtrial/.ssh; cat > /home/sshtrial/.ssh/authorized_keys'
docker exec -u desktop "$client" sh -ec 'printf "sshtrial:"; cat /home/desktop/test-password' |
    docker exec -i "$server" chpasswd
docker exec "$server" sh -ec '
    ssh-keygen -q -t ed25519 -N "" -f /run/test-host
    /usr/sbin/sshd -f /dev/null -h /run/test-host -p 22222 \
        -o AllowUsers=sshtrial -o DisableForwarding=yes -o PermitTTY=yes \
        -o "Subsystem=sftp /usr/lib/openssh/sftp-server" -o ForceCommand=/usr/local/bin/trial-guard \
        -o PermitRootLogin=no -o PasswordAuthentication=yes -o UsePAM=no'
docker exec "$server" ssh-keygen -l -E sha256 -f /run/test-host.pub |
    awk '{print $2}' | docker exec -i -u desktop "$client" sh -c 'cat >/home/desktop/expected'
docker exec -u sshtrial "$server" ln -s "/home/sshtrial/inbox/续传 样例.bin" /home/sshtrial/shortcut
docker exec -u sshtrial "$server" python3 -c '
from pathlib import Path
p = Path("/home/sshtrial/diagnostic.log")
p.write_text("old entry\n"*6000 + "worker ready\npassword=never-return\n任务完成\npartial")
p.with_name("linked.log").symlink_to(p)
pages = p.with_name("pages")
(pages/"zz-folder").mkdir(parents=True)
for i in reversed(range(194)):
    (pages/f"file-{i:03}").touch()'
docker exec "$server" ssh -V
files=2
docker exec -e "ZTERMINAL_TEST_GIB=${ZTERMINAL_TEST_GIB:-0}" "$client" sh /usr/local/bin/exercise.sh
if [[ "${ZTERMINAL_TEST_GIB:-0}" == 1 ]]; then
    files=3
    docker exec -u sshtrial "$server" python3 -c '
from pathlib import Path
path = Path("/home/sshtrial/inbox/max.bin")
assert path.stat().st_size == 1024**3
with path.open("rb") as f:
    assert f.read(5) == b"first"
    remaining = 1024**3 - 9
    while remaining:
        n = min(remaining, 1024**2)
        assert f.read(n) == bytes(n)
        remaining -= n
    assert f.read() == b"last"'
    echo "Independent target verified all 1 GiB"
fi
docker exec -u sshtrial "$server" sh -ec '
    cd /home/sshtrial/inbox
    test "$(find . -type f | wc -l)" -eq "$2"
    test "$(wc -c <"配置 样例.conf")" -eq 132013
    test "$(grep -c ^check$ /home/sshtrial/count)" = "$1"
    test "$(grep -c ^slow$ /home/sshtrial/count)" = 4' sh "$checks" "$files"
docker exec -u sshtrial "$server" python3 -c '
from pathlib import Path
assert Path("/home/sshtrial/inbox/续传 样例.bin").read_bytes() == bytes(range(256)) * 131072 + bytes(range(19))
assert Path("/home/sshtrial/inbox/配置 样例.conf").read_bytes() == b"mode=fixture\n" + b"# test data\n" * 11000'
echo "Independent target verified the published file and exact invocation counts"
