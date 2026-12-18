#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
check() {
  local got
  got=$(bash ops/pg/storage-report.sh --classify "$1" "$2")
  [[ $got == "$3" ]] || { printf 'FAIL %s: %s\n' "$1" "$got"; exit 1; }
  printf 'PASS %s %s\n' "$1" "$2"
}
check ext4 rw LOCAL_TYPE_CANDIDATE
check xfs rw LOCAL_TYPE_CANDIDATE
check nfs4 rw,hard NFS_HARD_REQUIRES_PROVIDER_CONFIRMATION
check nfs rw,soft NFS_UNSAFE_OR_UNCONFIRMED_OPTIONS
check nfs4 rw,hard,softreval NFS_UNSAFE_OR_UNCONFIRMED_OPTIONS
check nfs4 rw NFS_OPTIONS_UNCONFIRMED
check overlay rw UNSUPPORTED_OR_UNKNOWN
check fuse rw UNSUPPORTED_OR_UNKNOWN
