#!/usr/bin/env bash
# Disposable Linux test. Requires Rust, Python 3 and Docker. No ports or host credentials.
set -euo pipefail
cd "$(dirname "$0")/../.."
cargo build --locked -p zterminald --example owner_probe
cargo build --locked -p zterminald -p zterminal -p zterminal-mcp
target_dir="${CARGO_TARGET_DIR:-target}/debug"
image="zterminal-openssh-test:local"
docker build -q -t "$image" tests/openssh
client_image="$image"
checks=2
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
server=$(docker run -d --rm --network "$network" --network-alias ssh-target "$image" sleep 300)
client=$(docker run -d --rm --network "$network" "$client_image" sleep 300)
if [[ -n "${ZTERMINAL_TEST_CODEX:-}" ]]; then
    docker cp -L "$ZTERMINAL_TEST_CODEX" "$client:/usr/local/bin/codex"
    docker exec "$client" chmod 755 /usr/local/bin/codex
    checks=3
fi
if [[ -n "${ZTERMINAL_TEST_CLAUDE:-}" ]]; then
    docker cp -L "$ZTERMINAL_TEST_CLAUDE" "$client:/usr/local/bin/claude"
    docker exec "$client" chmod 755 /usr/local/bin/claude
fi
docker cp "$target_dir/zterminald" "$client:/usr/local/bin/zterminald"
docker cp "$target_dir/examples/owner_probe" "$client:/usr/local/bin/owner_probe"
for binary in zterminal zterminal-mcp; do
    docker cp "$target_dir/$binary" "$client:/usr/local/bin/$binary"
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
        -o AllowUsers=sshtrial -o DisableForwarding=yes -o PermitTTY=no \
        -o "Subsystem=sftp /usr/lib/openssh/sftp-server" -o ForceCommand=/usr/local/bin/trial-guard \
        -o PermitRootLogin=no -o PasswordAuthentication=yes -o UsePAM=no'
docker exec "$server" ssh-keygen -l -E sha256 -f /run/test-host.pub |
    awk '{print $2}' | docker exec -i -u desktop "$client" sh -c 'cat >/home/desktop/expected'
docker exec "$server" ssh -V
docker exec "$client" sh /usr/local/bin/exercise.sh
docker exec -u sshtrial "$server" sh -ec '
    cd /home/sshtrial/inbox
    test "$(find . -type f | wc -l)" -eq 1
    test "$(wc -c <"配置 样例.conf")" -eq 132013
    test "$(grep -c ^check$ /home/sshtrial/count)" = "$1"
    test "$(grep -c ^slow$ /home/sshtrial/count)" = 3' sh "$checks"
docker exec -u sshtrial "$server" python3 -c '
from pathlib import Path
assert Path("/home/sshtrial/inbox/配置 样例.conf").read_bytes() == b"mode=fixture\n" + b"# test data\n" * 11000'
echo "Independent target verified the published file and exact invocation counts"
