#!/usr/bin/env bash
# Disposable, loopback-only test databases. No external DSN is accepted.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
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
printf "CREATE USER 'ztreader'@'%%' IDENTIFIED BY '%s';\nGRANT SELECT ON ztlab.* TO 'ztreader'@'%%';\n" "$password" >"$lab/my.sql"
unset password
# The containing directory stays 0700. The container's unprivileged user reads these copies.
chmod 0644 "$lab/pg.sql" "$lab/my.sql"
pg=$(docker create --env-file "$lab/pg.env" -p 127.0.0.1::5432 postgres:17-bookworm)
my=$(docker create --env-file "$lab/my.env" -p 127.0.0.1::3306 mysql:8.4)
docker cp "$lab/pg.sql" "$pg:/docker-entrypoint-initdb.d/reader.sql"
docker cp "$lab/my.sql" "$my:/docker-entrypoint-initdb.d/reader.sql"
docker start "$pg" "$my" >/dev/null
docker port "$pg" 5432/tcp | cut -d: -f2 >"$lab/pg-port"
docker port "$my" 3306/tcp | cut -d: -f2 >"$lab/my-port"
for attempt in {1..120}; do
  if docker exec "$pg" pg_isready -q -h 127.0.0.1 -U ztuser -d ztlab &&
     docker exec "$my" mysqladmin ping --protocol=tcp -h 127.0.0.1 --silent >/dev/null 2>&1; then
    break
  fi
  if [[ "$attempt" == 120 ]]; then echo "Database startup timed out" >&2; exit 1; fi
  sleep 1
done
mkdir "$lab/dbtools"
for client in pg_dump pg_restore mysqldump mysql; do
  binary=$(command -v "$client") || { echo "Install $client for this test." >&2; exit 1; }
  ln -s "$binary" "$lab/dbtools/$client"
done
ZT_DB_FIXTURES="$lab" cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked \
  database::tests::real_databases -- --ignored --nocapture
