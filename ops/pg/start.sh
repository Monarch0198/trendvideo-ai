#!/usr/bin/env bash
# Standalone database container. No externally routed domain.
set -euo pipefail
umask 077
export LC_ALL=C
cd "$(dirname "$0")"
base=$PWD
root=/data
port=5432
address=0.0.0.0
hba=$base/pg_hba.conf
die() { echo 'PostgreSQL prerequisites or bootstrap failed' >&2; exit 1; }
[[ $EUID -ne 0 ]] || die
# CI runs on an isolated loopback socket with a disposable directory.
if [[ ${1:-} == --test-local ]]; then
  root=${2:?}
  [[ $root == /* && -f $root/.synthetic && ! -L $root/.synthetic && $base != /opt/tv ]] || die
  [[ $(realpath -e "$root") == "$root" && $root != /data && $root != /data/* ]] || die
  case $(stat -f -c %T "$root") in tmpfs|overlayfs|ext2/ext3|xfs|btrfs) ;; *) die ;; esac
  address=127.0.0.1
  port=57141
else
  [[ $# == 0 ]] || die
  mountpoint -q /data || die
  case $(stat -f -c %T /data) in ext2/ext3|xfs|btrfs) ;; *) die ;; esac
fi
[[ -d $root && -w $root && ! -L $root ]] || die
# Local advisory interlock across bootstrap and exec. Never remove a lock file
# or infer that a PID in a different container is stale. Not node fencing.
exec 9<"$root"
flock -n -E 73 9 || { echo 'Storage lock unavailable' >&2; exit 73; }
export PGDATA="$root/cluster"
[[ ! -L $PGDATA && ! -L $root/.tv-initialized ]] || die
check_directory() {
  [[ -d $PGDATA && -O $PGDATA && $(stat -c %a "$PGDATA") == 700 ]] || die
  [[ $(stat -c %d "$PGDATA") == "$(stat -c %d "$root")" ]] || die
  if mountpoint -q "$PGDATA"; then die; fi
}
if [[ -e $PGDATA ]]; then check_directory; fi
tmp=$(mktemp -d)
if [[ $address == 127.0.0.1 ]]; then
  sed 's@10.0.0.0/8@127.0.0.1/32@' "$hba" > "$tmp/test.conf"
  hba=$tmp/test.conf
fi
printf '%s' "${TV_DB_CERT_B64:?}" | base64 -d > "$tmp/server.crt"
printf '%s' "${TV_DB_KEY_B64:?}" | base64 -d > "$tmp/server.key"
unset TV_DB_CERT_B64 TV_DB_KEY_B64
if [[ ! -e $PGDATA ]]; then
  [[ ${TV_DB_BOOTSTRAP:-} == new && ! -e $root/.tv-initialized ]] || die
  for k in TV_OWNER_PASS TV_RUNTIME_PASS TV_BACKUP_PASS; do
    [[ ${!k} =~ ^[0-9a-f]{64}$ ]] || die
  done
  [[ $TV_OWNER_PASS != "$TV_RUNTIME_PASS" && $TV_OWNER_PASS != "$TV_BACKUP_PASS" && $TV_RUNTIME_PASS != "$TV_BACKUP_PASS" ]] || die
  mkdir "$PGDATA"
  check_directory
  initdb -D "$PGDATA" -U postgres -E UTF8 --locale=C --data-checksums --auth-local=peer --auth-host=scram-sha-256 >/dev/null
  # Temporary Unix socket inside a 0700 directory only. No TCP during bootstrap.
  printf 'local all postgres trust\n' > "$tmp/bootstrap.conf"
  printf 'local all all reject\nhost all all all reject\n' > "$PGDATA/pg_hba.conf"
  pg_ctl -D "$PGDATA" -l "$tmp/init.log" -o "-c listen_addresses='' -k $tmp -c hba_file=$tmp/bootstrap.conf -c log_min_error_statement=panic -c log_error_verbosity=terse" -w start >/dev/null
  trap 'pg_ctl -D "$PGDATA" -m fast -w stop >/dev/null' EXIT
  psql -h "$tmp" -U postgres -d postgres -Xq -v ON_ERROR_STOP=1 <<'SQL'
\getenv owner TV_OWNER_PASS
\getenv runtime TV_RUNTIME_PASS
\getenv backup TV_BACKUP_PASS
CREATE ROLE tv_owner LOGIN PASSWORD :'owner';
CREATE ROLE tv_runtime LOGIN CONNECTION LIMIT 10 PASSWORD :'runtime';
CREATE ROLE tv_backup LOGIN CONNECTION LIMIT 2 PASSWORD :'backup';
CREATE DATABASE trendvideo OWNER tv_owner;
REVOKE ALL ON DATABASE trendvideo FROM PUBLIC;
GRANT CONNECT ON DATABASE trendvideo TO tv_runtime,tv_backup;
SQL
  pg_ctl -D "$PGDATA" -m fast -w stop >/dev/null
  trap - EXIT
  pg_controldata "$PGDATA" | awk '/system identifier/{print $NF}' > "$root/.tv-initialized"
fi
unset TV_OWNER_PASS TV_RUNTIME_PASS TV_BACKUP_PASS TV_DB_BOOTSTRAP
export LC_ALL=C
[[ $(cat "$PGDATA/PG_VERSION") == 17 && -s $root/.tv-initialized ]] || die
[[ $(pg_controldata "$PGDATA" | awk '/system identifier/{print $NF}') == "$(cat "$root/.tv-initialized")" ]] || die
check_directory
exec postgres -D "$PGDATA" -c "config_file=$base/postgres.conf" -c "hba_file=$hba" \
  -c "listen_addresses=$address" -p "$port" -k "$tmp" \
  -c "ssl_cert_file=$tmp/server.crt" -c "ssl_key_file=$tmp/server.key"
