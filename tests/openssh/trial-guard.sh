#!/bin/sh
# Disposable sshtrial account only. Never interpret SSH_ORIGINAL_COMMAND as shell input.
set -eu
case "${SSH_ORIGINAL_COMMAND:-}" in
    "")
        # A fixed PTY fixture. Never execute the input as commands.
        test -t 0 && test "$TERM" = xterm-256color || exit 126
        stty -echo
        printf 'fixture ready\n'
        while IFS= read -r line; do
            case "$line" in
                size) stty size ;;
                finish) printf 'fixture finished\n'; exit 7 ;;
                *) printf 'received %s\n' "$line" ;;
            esac
        done
        exit 0 ;;
    /usr/lib/openssh/sftp-server)
        if [ -f /home/sshtrial/repaired ] && [ ! -f /home/sshtrial/limited ]; then
            # Simulate a target that can accept the start of the file only.
            touch /home/sshtrial/limited
            ulimit -c 0
            ulimit -f 2048
        fi
        # Fault injection confined to this disposable account. On reconnect
        # model a non-aligned short write, then change its first byte. On the
        # next attempt verify the client left the damaged partial untouched.
        for partial in /home/sshtrial/inbox/.zterminal-*.part; do
            [ -f "$partial" ] || continue
            if [ ! -f /home/sshtrial/damaged ]; then
                test "$(wc -c <"$partial")" -ge 1048576
                truncate -s 131109 "$partial"
                printf 'X' | dd of="$partial" conv=notrunc status=none
                sha256sum "$partial" >/home/sshtrial/damaged
            elif [ ! -f /home/sshtrial/repaired ]; then
                sha256sum -c --status /home/sshtrial/damaged
                printf '\000' | dd of="$partial" conv=notrunc status=none
                touch /home/sshtrial/repaired
            fi
        done
        exec /usr/lib/openssh/sftp-server -u 077 -d /home/sshtrial/inbox ;;
    /usr/local/bin/config-check)
        printf 'check\n' >>/home/sshtrial/count
        printf 'config-check\n'
        target='/home/sshtrial/inbox/配置 样例.conf'
        if [ -f "$target" ] && grep -qx 'mode=fixture' "$target"; then
            printf 'valid\n'
            exit 0
        fi
        printf 'missing or invalid\n' >&2
        exit 7 ;;
    /usr/local/bin/quiet-check)
        sleep 11
        printf 'completed after silence\n' ;;
    /usr/local/bin/slow-check)
        printf 'slow\n' >>/home/sshtrial/count
        sleep 6
        printf 'complete\n' ;;
    /usr/local/bin/live-check)
        printf 'started\n'
        printf 'pass' >&2
        sleep 1
        printf 'word=private-fixture\n' >&2
        printf 'running\n'
        sleep 1
        printf 'done\n' ;;
    /usr/local/bin/output-check)
        printf 'test token must not be returned\n' >&2
        head -c 5000 /dev/zero | tr '\000' x ;;
    *) exit 126 ;;
esac
