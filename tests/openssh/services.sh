#!/usr/bin/env bash
# Disposable service fixtures only. No host credentials, mounts or published ports.
set -euo pipefail
cd "$(dirname "$0")/../.."
binary=$(cargo test --locked --no-run --manifest-path apps/desktop/src-tauri/Cargo.toml --message-format=json-render-diagnostics |
    python3 -c 'import json,sys
[test]=[m["executable"] for m in map(json.loads,sys.stdin) if m.get("executable") and m["profile"]["test"]]
print(test)')
image=zterminal-openssh-test:local
if ! docker image inspect "$image" >/dev/null 2>&1; then docker build -q -t "$image" tests/openssh; fi
if [[ -z "${ZT_SERVICE_ROOT:-}" ]]; then
    image=zterminal-service-test:local
    docker build -q -t "$image" - <<'DOCKER'
FROM zterminal-openssh-test:local
RUN apt-get update && apt-get install -y --no-install-recommends nginx php8.4-fpm procps
DOCKER
fi
container=$(docker run -d --rm --network none "$image" sleep 180)
trap 'docker stop -t 1 "$container" >/dev/null' EXIT
if [[ -n "${ZT_SERVICE_ROOT:-}" ]]; then
    docker cp "$ZT_SERVICE_ROOT/usr/." "$container:/usr/"
fi
docker cp "$binary" "$container:/usr/local/bin/desktop-test"
docker exec -i "$container" /bin/sh -se <<'SETUP'
chmod 755 /usr/local/bin/desktop-test
umask 077
head -c 32 /dev/urandom | base64 >/home/desktop/test-password
chown desktop /home/desktop/test-password
{ printf "sshtrial:"; cat /home/desktop/test-password; } | chpasswd
ssh-keygen -q -t ed25519 -N "" -f /run/test-host
chmod 644 /run/test-host.pub
install -d -m 0755 /etc/php/8.4/fpm /etc/nginx /var/lib/nginx /var/log/nginx
cat >/etc/nginx/nginx.conf <<'CONF'
worker_processes 1;
pid /home/sshtrial/run.pid;
error_log /home/sshtrial/nginx.log;
events { worker_connections 64; }
http {
  access_log off;
  server {
    listen 127.0.0.1:18227;
    include /etc/nginx/site.conf;
    location / { return 200 "OK"; }
  }
}
CONF
echo "client_max_body_size 1m;" >/etc/nginx/site.conf
echo "upload_max_filesize=1M" >/etc/php/8.4/fpm/php.ini
cat >/etc/php/8.4/fpm/php-fpm.conf <<'CONF'
[global]
error_log = /home/sshtrial/php.log
[www]
listen = 127.0.0.1:19227
pm = static
pm.max_children = 1
CONF
chown -R sshtrial:sshtrial /etc/nginx /var/lib/nginx /var/log/nginx /etc/php
printf '#!/bin/sh\ntouch /home/sshtrial/ran\n' >/home/sshtrial/check.sh
chown sshtrial:sshtrial /home/sshtrial/check.sh
chmod 0750 /home/sshtrial/check.sh
/usr/sbin/sshd -f /dev/null -h /run/test-host -p 22222 -o ListenAddress=127.0.0.1 \
 -o AllowUsers=sshtrial -o DisableForwarding=yes -o PermitRootLogin=no -o PasswordAuthentication=yes -o UsePAM=no \
 -o "Subsystem=sftp internal-sftp"
SETUP
docker exec -u sshtrial "$container" sh -ec 'nginx -t; php-fpm8.4 -t; nginx'
docker exec -u desktop -w /home/desktop -e ZT_DESKTOP_PHASE=save -e ZT_DESKTOP_SERVICES=1 \
    "$container" /usr/local/bin/desktop-test --ignored --exact terminal::quick::tests::desktop_openssh_login
docker exec -u sshtrial "$container" sh -ec '
    test "$(stat -c %a /home/sshtrial/check.sh)" = 750
    grep -qx "# reviewed" /home/sshtrial/check.sh
    test ! -e /home/sshtrial/ran'
