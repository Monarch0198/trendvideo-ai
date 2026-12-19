"""Offline-only. Restore one authenticated lab export in a disposable local cluster."""
import argparse
import getpass
import hashlib
import os
from pathlib import Path
import re
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'amvera-storage')]
import lab


def verify_copy(archive, digest, state, key):
    lab.require(os.geteuid() != 0 and not os.environ.get('AMVERA'))
    lab.require(archive.is_file() and not archive.is_symlink() and archive.stat().st_size <= 2**20)
    lab.require(re.fullmatch('[0-9a-f]{64}', state))
    blob = archive.read_bytes()
    lab.require(hashlib.sha256(blob).hexdigest() == digest)
    lab.validate_key(key)
    lab.require(lab.command(['postgres', '--version']).startswith(b'postgres (PostgreSQL) 17.'))
    with tempfile.TemporaryDirectory() as work:
        base = Path(work)
        target = lab.Cluster(base / 'restored', base)
        lab.require(lab.restore(target, blob, bytes.fromhex(key)) == state)


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('archive', type=Path)
    parser.add_argument('sha256')
    parser.add_argument('state_sha256')
    args = parser.parse_args()
    if not sys.stdin.isatty():
        raise SystemExit('Use a private terminal')
    try:
        verify_copy(args.archive, args.sha256, args.state_sha256, getpass.getpass('Lab key: '))
    except Exception:
        raise SystemExit('TV_OFFLINE_BLOCKED')
    print('TV_OFFLINE_VERIFIED')
