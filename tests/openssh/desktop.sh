#!/usr/bin/env bash
# Linux build of the desktop SSH login code. Use the real local vault with disposable credentials and a simulated AppKit prompt.
set -euo pipefail
cd "$(dirname "$0")/../.."
binary=$(cargo test --locked --no-run --manifest-path apps/desktop/src-tauri/Cargo.toml --message-format=json-render-diagnostics |
    python3 -c 'import json, sys
[test] = [m["executable"] for m in map(json.loads, sys.stdin) if m.get("executable") and m["profile"]["test"]]
print(test)')
image="zterminal-openssh-test:local"
docker build -q -t "$image" tests/openssh
container=$(docker run -d --rm --network none "$image" sleep 180)
trap 'docker stop -t 1 "$container" >/dev/null' EXIT
docker cp "$binary" "$container:/usr/local/bin/desktop-test"
docker exec "$container" sh -ec '
    chmod 755 /usr/local/bin/desktop-test
    umask 077
    head -c 32 /dev/urandom | base64 >/home/desktop/test-password
    chown desktop /home/desktop/test-password
    { printf "sshtrial:"; cat /home/desktop/test-password; } | chpasswd
    ssh-keygen -q -t ed25519 -N "" -f /run/test-host
    chmod 644 /run/test-host.pub'
for kex in curve25519-sha256 diffie-hellman-group14-sha256 ecdh-sha2-nistp256; do
    echo "Testing SSH with $kex"
    if [[ "$kex" == ecdh-sha2-nistp256 ]]; then docker exec "$container" touch /run/test-compat; fi
    docker exec "$container" /usr/sbin/sshd -f /dev/null -h /run/test-host -p 22222 \
        -o ListenAddress=127.0.0.1 -o AllowUsers=sshtrial -o DisableForwarding=yes \
        -o "Subsystem=sftp internal-sftp" -o PermitTTY=yes -o PermitRootLogin=no -o PasswordAuthentication=yes -o UsePAM=no \
        -o "KexAlgorithms=$kex" -o PidFile=/run/desktop-sshd.pid
    root="/home/desktop/$kex"
    docker exec -u desktop "$container" mkdir -m 0700 "$root"
    for phase in save reopen; do
        echo "Testing $phase in a fresh desktop process"
        output=$(docker exec -u desktop -w "$root" -e ZT_DESKTOP_TREE=1 -e "ZT_DESKTOP_PHASE=$phase" "$container" \
            /usr/local/bin/desktop-test --ignored --exact \
            terminal::quick::tests::desktop_openssh_login) || { echo "$output"; exit 1; }
        echo "$output"
        [[ "$output" == *"1 passed"* ]]
    done
    docker exec "$container" sh -ec 'kill "$(cat /run/desktop-sshd.pid)"'
done
