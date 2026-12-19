#!/bin/sh
set -eu
umask 077
export ZTERMINAL_AUTH_UID=12001
as_service() {
    setpriv --reuid=authsvc --regid=authsvc --init-groups --no-new-privs \
        env HOME=/home/authsvc XDG_RUNTIME_DIR=/run/authsvc \
        DBUS_SESSION_BUS_ADDRESS=unix:path=/run/authsvc/bus "$@"
}
desktop() {
    setpriv --reuid=desktop --regid=desktop --init-groups --no-new-privs \
        env HOME=/home/desktop /usr/local/bin/owner_probe "$@"
}
start_service() {
    setpriv --reuid=authsvc --regid=authsvc --init-groups --no-new-privs \
        env HOME=/home/authsvc XDG_RUNTIME_DIR=/run/authsvc \
        DBUS_SESSION_BUS_ADDRESS=unix:path=/run/authsvc/bus \
        /usr/local/bin/zterminald --owner-service 12002 &
    service=$!
    desktop ready
}
stop_service() {
    kill -TERM "$service"
    wait "$service"
}

# The test owns this bus, collection and all accounts for their entire lifetime.
as_service dbus-daemon --session --fork --address=unix:path=/run/authsvc/bus
start_keyring() {
    printf '%s' "$unlock" | setpriv --reuid=authsvc --regid=authsvc --init-groups --no-new-privs \
        env HOME=/home/authsvc XDG_RUNTIME_DIR=/run/authsvc \
        DBUS_SESSION_BUS_ADDRESS=unix:path=/run/authsvc/bus \
        gnome-keyring-daemon --foreground --unlock --components=secrets >/dev/null &
    keyring=$!
    for _ in $(seq 1 50); do
        # Calling the collection too early can auto-start a second, locked
        # keyring. Ask the bus itself whether our process has acquired the name.
        if as_service gdbus call --session --dest org.freedesktop.DBus \
            --object-path /org/freedesktop/DBus \
            --method org.freedesktop.DBus.NameHasOwner org.freedesktop.secrets \
            2>/dev/null | grep -q 'true' &&
            as_service gdbus call --session --dest org.freedesktop.secrets \
            --object-path /org/freedesktop/secrets/collection/login \
            --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Locked \
            2>/dev/null | grep -q '<false>'; then return; fi
        sleep .1
    done
    echo "test keyring did not unlock" >&2
    exit 1
}
unlock=$(head -c 32 /dev/urandom | base64)
start_keyring
start_service
desktop enroll
stop_service
archive=/home/authsvc/.local/share/zterminal/hosts-12002.zt
test "$(stat -c %a "$archive")" = 600
if grep -aEq 'sshtrial|PRIVATE KEY|orders-integration|SHA256:' "$archive"; then exit 1; fi
start_service
desktop restored
desktop terminal
desktop files
python3 /usr/local/bin/tasks.py submit
stop_service
start_service
python3 /usr/local/bin/tasks.py recover
python3 /usr/local/bin/tasks.py interrupt-upload
stop_service
start_service
python3 /usr/local/bin/tasks.py resume-upload
if [ "$ZTERMINAL_TEST_GIB" = 1 ]; then
    python3 /usr/local/bin/tasks.py max-upload
    grep '^VmHWM:' "/proc/$service/status"
fi
as_service gdbus call --session --dest org.freedesktop.secrets \
    --object-path /org/freedesktop/secrets --method org.freedesktop.Secret.Service.Lock \
    "['/org/freedesktop/secrets/collection/login']" >/dev/null
desktop credential_locked
python3 /usr/local/bin/tasks.py locked
# Simulate a new Secret Service session without restarting zterminald.
kill -TERM "$keyring"
wait "$keyring" || :
start_keyring
unset unlock
desktop restored
setpriv --reuid=assistant --regid=assistant --init-groups --no-new-privs \
    env HOME=/home/assistant /usr/local/bin/owner_probe denied
setpriv --reuid=assistant --regid=assistant --init-groups --no-new-privs \
    sh -ec 'test ! -r "$1" && test ! -x /run/authsvc && test ! -r /home/desktop/identity' sh "$archive"
desktop reject
desktop restored
desktop rotate
python3 /usr/local/bin/tasks.py rotated
desktop delete
desktop enroll
as_service cp "$archive" /run/authsvc/original
printf 'BROKEN' | as_service dd of="$archive" conv=notrunc status=none
desktop storage_corrupt
as_service cp /run/authsvc/original "$archive"
desktop restored
as_service secret-tool clear application io.github.aofengdaxia.zterminal purpose owner-v1
desktop master_key_missing
cmp /run/authsvc/original "$archive"
stop_service
echo "OpenSSH, Secret Service, lock, restart, tamper protection, deletion and distinct UIDs passed"
