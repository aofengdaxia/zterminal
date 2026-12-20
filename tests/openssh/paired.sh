#!/usr/bin/env bash
# Three isolated systems. No published ports, host homes, model accounts or SSH agents.
set -euo pipefail
cd "$(dirname "$0")/../.."
cargo build --locked -p zterminald --example owner_probe
debug="${CARGO_TARGET_DIR:-target}/debug"
if [[ -z "${ZTERMINAL_TEST_BIN_DIR:-}" ]]; then
    cargo build --locked -p zterminald -p zterminal -p zterminal-mcp -p zterminal-bridge
fi
bin="${ZTERMINAL_TEST_BIN_DIR:-$debug}"
image=zterminal-openssh-test:local
docker build -q -t "$image" tests/openssh
sender_image="$image"
if [[ -n "${ZTERMINAL_TEST_CODEX:-}" || -n "${ZTERMINAL_TEST_CLAUDE:-}" ]]; then
    sender_image=zterminal-openssh-clients:local
    docker build -q -t "$sender_image" -f tests/openssh/clients.Dockerfile tests/openssh
fi
net="zt-paired-$$-$RANDOM"
machines=()
cleanup() {
    if (( ${#machines[@]} )); then docker stop -t 1 "${machines[@]}" >/dev/null; fi
    docker network rm "$net" >/dev/null
}
docker network create --internal "$net" >/dev/null
trap cleanup EXIT
for role in ssh-target executor sender; do
    machine_image=$image
    if [[ "$role" == sender ]]; then machine_image=$sender_image; fi
    machines+=("$(docker run --rm -d --network "$net" --network-alias "$role" "$machine_image" sleep 600)")
done
target=${machines[0]} executor=${machines[1]} sender=${machines[2]}
install_binary() {
    docker cp -L "$1" "$2:/usr/local/bin/$3"
    docker exec "$2" chmod 755 "/usr/local/bin/$3"
}
for machine in "$sender" "$executor"; do
    for binary in zterminal zterminal-bridge; do install_binary "$bin/$binary" "$machine" "$binary"; done
    docker cp tests/openssh/paired.py "$machine:/usr/local/bin/paired.py"
done
install_binary "$bin/zterminald" "$executor" zterminald
install_binary "$debug/examples/owner_probe" "$executor" owner_probe
install_binary "$bin/zterminal-mcp" "$sender" zterminal-mcp
if [[ -n "${ZTERMINAL_TEST_CODEX:-}" ]]; then install_binary "$ZTERMINAL_TEST_CODEX" "$sender" codex; fi
if [[ -n "${ZTERMINAL_TEST_CLAUDE:-}" ]]; then install_binary "$ZTERMINAL_TEST_CLAUDE" "$sender" claude; fi

# Only the executor owns a target identity.
docker exec -u desktop "$executor" sh -ec '
    umask 077
    ssh-keygen -q -t ed25519 -N "" -f /home/desktop/identity
    head -c 32 /dev/urandom | base64 > /home/desktop/test-password'
docker exec -u desktop "$executor" cat /home/desktop/identity.pub |
    docker exec -i -u sshtrial "$target" sh -ec 'umask 077; mkdir /home/sshtrial/.ssh; cat > /home/sshtrial/.ssh/authorized_keys'
docker exec -u desktop "$executor" sh -ec 'printf "sshtrial:"; cat /home/desktop/test-password' |
    docker exec -i "$target" chpasswd
docker exec "$target" sh -ec '
    ssh-keygen -q -t ed25519 -N "" -f /run/test-host
    /usr/sbin/sshd -f /dev/null -h /run/test-host -p 22222 \
        -o AllowUsers=sshtrial -o DisableForwarding=yes -o PermitTTY=no \
        -o "Subsystem=sftp /usr/lib/openssh/sftp-server" -o ForceCommand=/usr/local/bin/trial-guard \
        -o PermitRootLogin=no -o UsePAM=no'
docker exec "$target" ssh-keygen -l -E sha256 -f /run/test-host.pub |
    awk '{print $2}' | docker exec -i -u desktop "$executor" sh -c 'cat >/home/desktop/expected'
docker exec -u sshtrial "$target" sh -ec '
    cd /home/sshtrial
    printf "old entry\nworker ready\npassword=never-return\n任务完成\npartial" > diagnostic.log'
docker exec "$executor" sh -ec '
    install -d -m 755 /etc/ssh/zterminal
    for user in assistant inspector; do
        { printf "%s:" "$user"; head -c 32 /dev/urandom | base64; } | chpasswd
    done
    ssh-keygen -q -t ed25519 -N "" -f /run/executor
    /usr/sbin/sshd -f /dev/null -h /run/executor -p 22223 \
        -o "AllowUsers assistant inspector" -o DisableForwarding=yes -o PermitTTY=no \
        -o AuthorizedKeysFile=/etc/ssh/zterminal/%u -o PermitUserRC=no -o PermitRootLogin=no \
        -o KbdInteractiveAuthentication=no -o PasswordAuthentication=no -o UsePAM=no'
pin=$(docker exec "$executor" ssh-keygen -l -E sha256 -f /run/executor.pub | awk '{print $2}')
wrong_pin=$(docker exec "$target" ssh-keygen -l -E sha256 -f /run/test-host.pub | awk '{print $2}')
docker exec "$sender" install -d -m 0711 -o desktop /run/zt
pair() {
    local name=$1 login=$2 uid=$3 fingerprint=$4
    docker exec -u desktop -e HOME=/home/desktop "$sender" zterminal-bridge pair --name "$name" \
        --address executor --port 22223 --login "$login" --pin "$fingerprint" \
        --assistant-uid "$uid" --service-uid 12001 |
        docker exec -i "$executor" sh -ec 'umask 022; cat >/etc/ssh/zterminal/"$1"' sh "$name"
    docker exec -d -u desktop -e HOME=/home/desktop "$sender" zterminal-bridge listen \
        --name "$name" --socket "/run/zt/$name.sock"
}
pair assistant assistant 12003 "$pin"
pair inspector inspector 12005 "$pin"
pair mismatch assistant 12003 "$wrong_pin"
docker exec -u assistant "$sender" sh -ec 'test ! -r /home/desktop/.zterminal-bridge/assistant/master.key'
docker exec -d "$executor" sh -ec '
    export HOME=/home/authsvc XDG_RUNTIME_DIR=/run/authsvc DBUS_SESSION_BUS_ADDRESS=unix:path=/run/authsvc/bus
    service() { setpriv --reuid=authsvc --regid=authsvc --init-groups --no-new-privs "$@"; }
    service dbus-daemon --session --fork --address="$DBUS_SESSION_BUS_ADDRESS"
    head -c 32 /dev/urandom | base64 | service gnome-keyring-daemon --foreground --unlock --components=secrets >/dev/null &
    for i in $(seq 1 60); do
        if service gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
            --method org.freedesktop.DBus.NameHasOwner org.freedesktop.secrets | grep -q true &&
            service gdbus call --session --dest org.freedesktop.secrets \
            --object-path /org/freedesktop/secrets/collection/login \
            --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Locked \
            2>/dev/null | grep -q "<false>"; then exec setpriv --reuid=authsvc --regid=authsvc --init-groups \
                --no-new-privs zterminald --owner-service 12002; fi
        sleep .1
    done
    exit 1'
for action in ready enroll; do
    docker exec -e ZTERMINAL_AUTH_UID=12001 -e HOME=/home/desktop -u desktop "$executor" owner_probe "$action"
done
run() { docker exec "$1" python3 -u /usr/local/bin/paired.py "$2"; }
run "$executor" grant
docker exec -d -u desktop -e HOME=/home/desktop "$sender" zterminal-bridge listen --name assistant
docker exec "$sender" sh -ec 'for i in $(seq 1 80); do test ! -S /tmp/zterminal-bridge-12002/assistant.sock || exit 0; sleep .05; done; exit 1'
run "$sender" managed
if [[ "$sender_image" != "$image" ]]; then
    docker cp tests/openssh/clients.py "$sender:/usr/local/bin/clients.py"
    docker cp tests/openssh/paired_clients.py "$sender:/usr/local/bin/paired_clients.py"
    # Use the same route projection as the packaged app. Never supply
    # client-specific secrets or a fallback host configuration in the lab.
    node --experimental-strip-types --input-type=module <<'NODE' | docker exec -i "$sender" sh -ec 'cat > /run/zt-client-settings.json'
import { mcpConfig } from "./apps/desktop/src/executorConfig.ts";
const configs = {};
for (const name of ["assistant", "inspector"]) {
    const route = {name, broker_uid:12002, command:"/usr/local/bin/zterminal-mcp",
                   socket:"/tmp/zterminal-bridge-12002/" + name + ".sock"};
    const files = name === "assistant" ? "upload" : "download";
    configs[name] = Object.fromEntries(["Codex","Claude Code"].map(c => [c, mcpConfig(route,c,files)]));
}
console.log(JSON.stringify(configs));
NODE
    for name in assistant inspector; do
        docker exec -d -u desktop -e HOME=/home/desktop "$sender" zterminal-bridge listen --name "$name"
        docker exec -u desktop -e HOME=/home/desktop "$sender" sh -ec '
            for i in $(seq 1 20); do
                if zterminal-bridge check --name "$1" | grep -q "\"running\":true"; then exit 0; fi
                sleep .1
            done
            exit 1' sh "$name"
    done
    docker exec "$sender" python3 -u /usr/local/bin/paired_clients.py
fi
run "$sender" submit
run "$sender" unplug
docker network disconnect "$net" "$sender"
sleep 8
docker network connect "$net" "$sender"
run "$sender" reconnect
run "$sender" revoked &
client=$!
docker exec "$sender" sh -ec 'for i in $(seq 1 100); do test ! -e /run/old-session || exit 0; sleep .1; done; exit 1'
run "$executor" revoke
docker exec "$sender" touch /run/revoked
wait "$client"
docker exec -u sshtrial "$target" sh -ec '
    cd /home/sshtrial
    test "$(grep -c ^check$ count)" = 2
    test "$(grep -c ^slow$ count)" = 1
    test "$(wc -c <"inbox/配置 样例.conf")" = 132013
    test "$(find inbox -type f | wc -l)" = 2'
echo "Paired executor, independent target and caller isolation passed"
