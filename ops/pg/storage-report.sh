#!/usr/bin/env bash
# Read-only diagnostic. Does not authorize a filesystem or change startup guards.
set -euo pipefail
export LC_ALL=C
classify() {
  local fs=$1 opts=,$2,
  case "$fs" in
    ext4|ext3|ext2|xfs|btrfs) printf 'LOCAL_TYPE_CANDIDATE\n' ;;
    nfs|nfs4)
      if [[ $opts == *,soft,* || $opts == *,softerr,* || $opts == *,softreval,* ]]; then
        printf 'NFS_UNSAFE_OR_UNCONFIRMED_OPTIONS\n'
      elif [[ $opts == *,hard,* ]]; then
        printf 'NFS_HARD_REQUIRES_PROVIDER_CONFIRMATION\n'
      else
        printf 'NFS_OPTIONS_UNCONFIRMED\n'
      fi ;;
    *) printf 'UNSUPPORTED_OR_UNKNOWN\n' ;;
  esac
}
if [[ ${1:-} == --classify && $# == 3 ]]; then
  classify "$2" "$3"
  exit
fi
[[ $# == 0 ]] || exit 2
if [[ ! -d /data || -L /data ]] || ! mountpoint -q /data; then
  printf 'storage=NOT_A_DEDICATED_MOUNT\n'
  exit 2
fi
# Print no source device, environment variables, paths other than /data, or raw options.
fs=$(findmnt -n -T /data -o FSTYPE) || exit 2
opts=$(findmnt -n -T /data -o OPTIONS) || exit 2
[[ $fs =~ ^[a-zA-Z0-9._-]+$ && -n $opts && $opts != *$'\n'* ]] || exit 2
printf 'filesystem=%s\n' "$fs"
printf 'assessment=%s\n' "$(classify "$fs" "$opts")"
printf 'uid=%s\n' "$(id -u)"
if [[ -w /data && -x /data ]]; then printf 'permission_check=WRITABLE_BY_CURRENT_USER\n'; else printf 'permission_check=NOT_WRITABLE\n'; fi
case ,$opts, in *,ro,*) printf 'mount_mode=READ_ONLY\n';; *,rw,*) printf 'mount_mode=READ_WRITE\n';; *) printf 'mount_mode=UNKNOWN\n';; esac
# Disk usage only; deliberately no mount source or filename disclosure.
df -Pk /data | awk 'NR==2 {if ($2 ~ /^[0-9]+$/ && $4 ~ /^[0-9]+$/) {print "total_KiB=" $2; print "available_KiB=" $4; ok=1}} END{if(!ok) exit 2}'
printf 'durability=NOT_TESTED\n'
printf 'production_approval=NOT_GRANTED\n'
