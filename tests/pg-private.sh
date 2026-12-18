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
# Simulate a launch already in progress, before initdb creates any file.
(
  exec 8<"$tmp/data"
  flock -n 8
  rc=0
  timeout 6 ops/pg/start.sh --test-local "$tmp/data" 8<&- >"$tmp/pre-init" 2>&1 || rc=$?
  [[ $rc == 73 && ! -e $tmp/data/cluster ]]
)
echo 'PASS competing bootstrap refused before initdb'
start
[[ $(stat -c %a "$tmp/data/cluster") == 700 ]]
[[ $(stat -c %u "$tmp/data/cluster") == "$EUID" ]]
duplicate() {
  local rc=0
  timeout 6 ops/pg/start.sh --test-local "$tmp/data" >"$tmp/duplicate" 2>&1 || rc=$?
  [[ $rc == 73 ]] && grep -qx 'Storage lock unavailable' "$tmp/duplicate" || return 1
  [[ $(head -1 "$tmp/data/cluster/postmaster.pid") == "$pid" ]]
  kill -0 "$pid"
  echo 'PASS competing launcher refused by lock'
}
duplicate
node tests/pg-private.mjs "$tmp"
stop immediate
# Only change the mode of the disposable local cluster while stopped.
chmod 0755 "$tmp/data/cluster"
rc=0
timeout 6 ops/pg/start.sh --test-local "$tmp/data" >"$tmp/permissions" 2>&1 || rc=$?
[[ $rc == 1 ]] && grep -q 'prerequisites' "$tmp/permissions" || exit 1
chmod 0700 "$tmp/data/cluster"
echo 'PASS insecure mode rejected'
unset TV_DB_BOOTSTRAP TV_OWNER_PASS TV_BACKUP_PASS
start
duplicate
node tests/pg-private.mjs "$tmp" restart
grep -q 'redo starts at' "$tmp/log"
