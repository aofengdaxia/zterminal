#!/bin/sh
# Disposable sshtrial account only. Never interpret SSH_ORIGINAL_COMMAND as shell input.
set -eu
case "$SSH_ORIGINAL_COMMAND" in
    /usr/lib/openssh/sftp-server)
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
    /usr/local/bin/slow-check)
        printf 'slow\n' >>/home/sshtrial/count
        sleep 6
        printf 'complete\n' ;;
    /usr/local/bin/output-check)
        printf 'test token must not be returned\n' >&2
        head -c 5000 /dev/zero | tr '\000' x ;;
    *) exit 126 ;;
esac
