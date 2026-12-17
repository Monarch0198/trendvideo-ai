#!/usr/bin/env bash
# Run as unprivileged user with PG17 bin on PATH and Node 24.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ $EUID -ne 0 && $(postgres --version) == *" 17."* ]]
tmp=$(mktemp -d)
export TMPDIR="$tmp"
mkdir "$tmp/data"
touch "$tmp/data/.synthetic"
pid=
stop() {
  if [[ -n $pid ]] && kill -0 "$pid" 2>/dev/null; then
    pg_ctl -D "$tmp/data/cluster" -m "$1" -w stop >/dev/null
    wait "$pid" || true
  fi
  pid=
}
trap 'stop fast; rm -rf -- "$tmp"' EXIT
openssl req -x509 -nodes -newkey rsa:2048 -keyout "$tmp/tls.key" -out "$tmp/tls.crt" -days 1 \
  -subj /CN=run-tvdb -addext subjectAltName=DNS:run-tvdb 2>/dev/null
export TV_DB_CERT_B64=$(base64 <"$tmp/tls.crt" | tr -d '\n')
export TV_DB_KEY_B64=$(base64 <"$tmp/tls.key" | tr -d '\n')
export TV_DB_BOOTSTRAP=new TV_OWNER_PASS=$(openssl rand -hex 32)
export TV_RUNTIME_PASS=$(openssl rand -hex 32) TV_BACKUP_PASS=$(openssl rand -hex 32)
start() {
  ops/pg/start.sh --test-local "$tmp/data" >"$tmp/log" 2>&1 &
  pid=$!
  for _ in {1..150}; do
    kill -0 "$pid"
    if grep -q 'ready to accept connections' "$tmp/log"; then
      [[ $(head -1 "$tmp/data/cluster/postmaster.pid") == "$pid" ]]
      return
    fi
    sleep .1
  done
  return 1
}
start
node tests/pg-private.mjs "$tmp"
stop immediate
unset TV_DB_BOOTSTRAP TV_OWNER_PASS TV_BACKUP_PASS
start
node tests/pg-private.mjs "$tmp" restart
grep -q 'redo starts at' "$tmp/log"
