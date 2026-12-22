#!/usr/bin/env bash
# Disposable, loopback-only test databases. No external DSN is accepted.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
# Build once before starting the disposable servers. Run this exact binary for each engine.
test_binary=$(cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --no-run --message-format=json-render-diagnostics |
    python3 -c 'import json, sys
[test] = [m["executable"] for m in map(json.loads, sys.stdin) if m.get("executable") and m["profile"]["test"]]
print(test)')
lab=$(mktemp -d)
pg=""
my=""
cleanup() {
  if [[ -n "$pg" ]]; then docker rm -fv "$pg" >/dev/null || true; fi
  if [[ -n "$my" ]]; then docker rm -fv "$my" >/dev/null || true; fi
  rm -rf -- "$lab"
}
trap cleanup EXIT
# The fixture has two distinct users so we also check server-side read-only grants.
openssl rand -hex 20 >"$lab/fixture"
password=$(cat "$lab/fixture")
printf 'POSTGRES_DB=ztlab\nPOSTGRES_USER=ztuser\nPOSTGRES_PASSWORD=%s\n' "$password" >"$lab/pg.env"
printf 'MYSQL_DATABASE=ztlab\nMYSQL_USER=ztuser\nMYSQL_PASSWORD=%s\nMYSQL_RANDOM_ROOT_PASSWORD=yes\n' "$password" >"$lab/my.env"
printf "CREATE ROLE ztreader LOGIN PASSWORD '%s';\nALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ztreader;\n" "$password" >"$lab/pg.sql"
printf "CREATE USER 'ztreader'@'%%' IDENTIFIED BY '%s';\nGRANT SELECT ON ztlab.* TO 'ztreader'@'%%';\nGRANT SELECT ON zt_missing_connection_test.* TO 'ztuser'@'%%';\n" "$password" >"$lab/my.sql"
unset password
# The containing directory stays 0700. The container's unprivileged user reads these copies.
chmod 0644 "$lab/pg.sql" "$lab/my.sql"
# A private test CA with only an IP SAN exercises both trust and hostname checks.
# The CA key stays outside the containers and all keys are discarded with the fixture.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=zt-test-ca' \
  -addext 'basicConstraints=critical,CA:TRUE' -keyout "$lab/ca.key" -out "$lab/ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj '/CN=127.0.0.1' \
  -keyout "$lab/server.key" -out "$lab/server.csr" 2>/dev/null
printf '%s\n' 'subjectAltName=IP:127.0.0.1' 'basicConstraints=critical,CA:FALSE' 'extendedKeyUsage=serverAuth' >"$lab/server.ext"
openssl x509 -req -in "$lab/server.csr" -CA "$lab/ca.pem" -CAkey "$lab/ca.key" -CAcreateserial \
  -days 1 -extfile "$lab/server.ext" -out "$lab/server.pem"
cat >"$lab/pg-tls.sh" <<'PG_TLS'
install -m 600 /tmp/zt-server.key "$PGDATA/server.key"
install -m 644 /tmp/zt-server.pem "$PGDATA/server.crt"
echo 'ssl = on' >> "$PGDATA/postgresql.conf"
PG_TLS
chmod 0644 "$lab"/{ca.pem,server.key,server.pem,pg-tls.sh}
mkdir "$lab/dbtools"
for client in pg_dump pg_restore mysqldump mysql; do
  binary=$(command -v "$client") || { echo "Install $client for this test." >&2; exit 1; }
  ln -s "$binary" "$lab/dbtools/$client"
done
# VFS creates full copies of each image. Only keep one server on disk at a time.
run_database() {
  local engine=$1 container=$2 port=$3
  docker cp "$lab/server.key" "$container:/tmp/zt-server.key"
  docker cp "$lab/server.pem" "$container:/tmp/zt-server.pem"
  docker cp "$lab/$engine.sql" "$container:/docker-entrypoint-initdb.d/reader.sql"
  docker start "$container" >/dev/null
  docker port "$container" "$port/tcp" | cut -d: -f2 >"$lab/$engine-port"
  for attempt in {1..120}; do
    if [[ $engine == pg ]]; then
      if docker exec "$container" pg_isready -q -h 127.0.0.1 -U ztuser -d ztlab; then break; fi
    elif docker exec "$container" mysqladmin ping --protocol=tcp -h 127.0.0.1 --silent >/dev/null 2>&1; then
      break
    fi
    if [[ $attempt == 120 ]]; then echo "Database startup timed out" >&2; exit 1; fi
    sleep 1
  done
  ZT_DB_ENGINE="$engine" ZT_DB_FIXTURES="$lab" "$test_binary" --exact database::tests::real_databases --ignored --nocapture
}

pg=$(docker create --tmpfs /var/lib/postgresql/data:rw,nosuid,size=512m \
  --env-file "$lab/pg.env" -p 127.0.0.1::5432 postgres:17-bookworm)
docker cp "$lab/pg-tls.sh" "$pg:/docker-entrypoint-initdb.d/tls.sh"
run_database pg "$pg" 5432
docker rm -fv "$pg" >/dev/null
pg=""

my=$(docker create --tmpfs /var/lib/mysql:rw,nosuid,size=1024m \
  --env-file "$lab/my.env" -p 127.0.0.1::3306 mysql:8.4 \
  --ssl-ca=/tmp/zt-ca.pem --ssl-cert=/tmp/zt-server.pem --ssl-key=/tmp/zt-server.key)
docker cp "$lab/ca.pem" "$my:/tmp/zt-ca.pem"
run_database my "$my" 3306
