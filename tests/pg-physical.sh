#!/usr/bin/env bash
# Disposable local-only PostgreSQL 17 physical backup. No external socket or credentials.
set -euo pipefail
umask 077
export LC_ALL=C
[[ $EUID -ne 0 && $(postgres --version) == *" 17."* ]]
tmp=$(mktemp -d)
[[ $tmp == /* && $tmp != *" "* ]]
export PGHOST="$tmp" PGUSER=postgres PGDATABASE=postgres PGPORT=57147
unset PGSERVICE PGSERVICEFILE PGHOSTADDR PGOPTIONS PGDATA PGPASSWORD
source_dir="$tmp/primary"
copy="$tmp/copy"
stop() {
  if [[ -s "$1/postmaster.pid" ]]; then pg_ctl -D "$1" -m fast -w stop >/dev/null; fi
}
trap 'stop "$source_dir"; stop "$copy"; rm -rf -- "$tmp"' EXIT
start() {
  pg_ctl -D "$1" -l "$tmp/server.log" -w -o "-c listen_addresses='' -k $tmp -p $PGPORT -c jit=off" start >/dev/null
}
sql() { psql -X -v ON_ERROR_STOP=1 -Atq -c "$1"; }
initdb -U postgres --locale=C -E UTF8 --auth-local=trust --auth-host=reject \
  --data-checksums -D "$source_dir" >/dev/null
[[ $(stat -c %a "$source_dir") == 700 ]]
chmod 0755 "$source_dir"
rc=0
timeout 8 postgres -D "$source_dir" -c listen_addresses='' -k "$tmp" >"$tmp/bad-mode" 2>&1 || rc=$?
[[ $rc == 1 ]] && grep -q 'invalid permissions' "$tmp/bad-mode" || exit 1
chmod 0750 "$source_dir"
start "$source_dir"
echo 'PASS native PostgreSQL rejected 0755 and accepted 0750'
# Different TCP port and socket directory cannot circumvent postmaster.pid.
mkdir "$tmp/second"
rc=0
timeout 8 postgres -D "$source_dir" -p 57148 -k "$tmp/second" -c listen_addresses='' >"$tmp/duplicate" 2>&1 || rc=$?
[[ $rc == 1 ]] && grep -q 'postmaster.pid.*already exists' "$tmp/duplicate" || exit 1
echo 'PASS second postmaster refused by PostgreSQL itself'
sql "CREATE TABLE synthetic(id integer primary key); INSERT INTO synthetic SELECT generate_series(1,128)"
sql "CREATE ROLE tv_dump LOGIN REPLICATION"
pg_basebackup -U tv_dump -D "$copy" --wal-method=stream --manifest-checksums=SHA256
sql 'INSERT INTO synthetic VALUES (129)'
[[ $(sql 'SELECT count(*) FROM synthetic') == 129 ]]
pg_verifybackup "$copy"
mv "$copy/PG_VERSION" "$tmp/saved.version"
if pg_verifybackup "$copy" >"$tmp/invalid" 2>&1; then exit 1; fi
grep -q 'PG_VERSION' "$tmp/invalid"
mv "$tmp/saved.version" "$copy/PG_VERSION"
pg_verifybackup "$copy"
echo 'PASS missing file detected and complete manifest reverified'
stop "$source_dir"
start "$copy"
[[ $(sql 'SELECT count(*),sum(id),pg_is_in_recovery() FROM synthetic') == '128|8256|f' ]]
stop "$copy"
pg_checksums --check -D "$copy" >/dev/null
echo 'PASS WAL replay, separate restored cluster, 128 rows, page checksums'
