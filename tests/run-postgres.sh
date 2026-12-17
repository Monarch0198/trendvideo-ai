#!/usr/bin/env bash
# Disposable, local-only regression database. No Amvera or D1 credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
test "$(node -p 'process.versions.node.split(".")[0]')" = 24
export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
test "${#POSTGRES_PASSWORD}" = 64
id=$(docker run --rm --detach --tmpfs /var/lib/postgresql/data:rw,size=768m \
  --publish 127.0.0.1::5432 --env POSTGRES_PASSWORD --env POSTGRES_DB=tv_synthetic \
  --env POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 postgres:17-alpine)
cleanup() { docker stop -t 20 "$id" >/dev/null; }
trap cleanup EXIT
export TV_PG_TEST_PORT="$(docker port "$id" 5432/tcp | sed -n 's/^127\.0\.0\.1://p')"
export TV_PG_TEST_PASSWORD="$POSTGRES_PASSWORD" TRENDVIDEO_TEST_RUNTIME=postgres
unset POSTGRES_PASSWORD
for i in {1..60}; do
  if docker exec "$id" pg_isready -h 127.0.0.1 -p 5432 -U postgres -d tv_synthetic >/dev/null; then break; fi
  sleep 1
done
docker exec "$id" pg_isready -h 127.0.0.1 -p 5432 -U postgres -d tv_synthetic
node --test tests/postgres.integration.mjs tests/generation.test.cjs
if [[ "${TV_TEST_BROWSER:-0}" == 1 ]]; then python3 tests/browser_stage.py; fi
