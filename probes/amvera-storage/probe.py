"""One-shot unprivileged mount inspection. No database startup, network or credentials."""
import fcntl
import json
import os
import pwd
import re
import stat
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SOURCES = {'mountinfo': '/proc/self/mountinfo', 'mounts': '/proc/mounts',
           'mountstats': '/proc/self/mountstats'}
KINDS = {'nfs', 'nfs4', 'ext2', 'ext3', 'ext4', 'btrfs', 'xfs', 'overlay', 'tmpfs'}
FLAGS = {'ro', 'rw', 'sync', 'async', 'hard', 'soft', 'softerr', 'softreval', 'nosoftreval',
         'noac', 'ac', 'nolock', 'lock', 'nocto', 'cto', 'noatime', 'noexec', 'nosuid', 'nodev'}
PARAM = re.compile(r'(?:(?:nfsvers|vers)=[234](?:\.[0-9])?|(?:timeo|retrans|rsize|wsize|minorversion|actimeo)=[0-9]{1,10}|proto=(?:tcp|udp|rdma)6?|local_lock=(?:all|flock|posix|none))')
DIR = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
MARKER = 'tv-storage-probe-v1'
DATA = b'TrendVideo synthetic storage probe v1\n' * 2048


def unescape(value):
    return re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), value)


def entries(source, text, target):
    """Match the exact decoded mountpoint, never its parent, peers or a substring."""
    hits = []
    current = None
    for line in text.splitlines():
        p = line.split()
        if source == 'mountinfo':
            if len(p) < 10 or unescape(p[4]) != target or '-' not in p[6:]:
                continue
            i = p.index('-', 6)
            if i + 3 < len(p):
                hits.append([p[i+1], p[5]+','+p[i+3]])
        elif source == 'mounts':
            if len(p) >= 6 and unescape(p[1]) == target:
                hits.append([p[2], p[3]])
        elif source == 'mountstats':
            if not line.startswith((' ', '\t')):
                current = None
                match = re.fullmatch(r'(?:device .+|no device) mounted on (\S+) with fstype (\S+).*', line)
                if match and unescape(match[1]) == target:
                    current = [match[2], '']
                    hits.append(current)
            elif current is not None and line.strip().startswith('opts:'):
                current[1] += ','+line.split(':', 1)[1].strip()
    return hits


def inspect(sources, target='/data'):
    # Do not log source names, paths, hostnames, addresses, device IDs or raw options.
    views = {}
    kinds, options = set(), set()
    for name in SOURCES:
        text = sources.get(name)
        rows = entries(name, text or '', target)
        if len(rows) != 1:
            views[name] = 'unavailable' if text is None else 'ambiguous' if rows else 'absent'
            continue
        kind, opts = rows[0]
        kind = kind if kind in KINDS else 'other'
        safe = {v for v in opts.split(',') if v in FLAGS or PARAM.fullmatch(v)}
        views[name] = {'filesystem': kind, 'options': sorted(safe)}
        kinds.add(kind)
        options.update(safe)
    versions = {v.split('=')[1] for v in options if v.startswith(('vers=', 'nfsvers='))}
    conflict = ('ambiguous' in views.values() or len(kinds) > 1 or len(versions) > 1 or
                {'ro', 'rw'} <= options or ('hard' in options and options & {'soft', 'softerr'}))
    nfs = bool(kinds & {'nfs', 'nfs4'})
    if conflict:
        mode = 'conflict'
    elif not nfs:
        mode = 'non-nfs' if kinds and 'other' not in kinds else 'unknown'
    elif options & {'soft', 'softerr'}:
        mode = 'soft'
    else:
        mode = 'hard' if 'hard' in options else 'unknown'
    return {'views': views, 'clientRetry': mode, 'serverSyncExport': 'unverified',
            'durableAfterPowerLoss': 'unverified', 'crossNodeFencing': 'unverified'}


def read_proc():
    result = {}
    for key, path in SOURCES.items():
        try:
            with open(path, encoding='utf8', errors='replace') as f:
                text = f.read(4*1024*1024+1)
                result[key] = text if len(text) <= 4*1024*1024 else None
        except OSError:
            result[key] = None
    return result


def require(condition):
    if not condition:
        raise ValueError('check failed')


def private(fd, mode):
    info = os.fstat(fd)
    require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == mode)
    require(stat.S_ISDIR(info.st_mode) if mode == 0o700 else stat.S_ISREG(info.st_mode))


def verify(parent):
    fd = os.open('confirmed', os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
    with os.fdopen(fd, 'rb') as f:
        private(fd, 0o600)
        require(f.read(len(DATA)+1) == DATA)


def write_sample(parent):
    private(parent, 0o700)
    # initdb attempts chmod on a pre-existing, empty data directory.
    os.fchmod(parent, 0o700)
    private(parent, 0o700)
    fd = os.open('pending', os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    with os.fdopen(fd, 'wb') as f:
        private(fd, 0o600)
        f.write(DATA)
        f.flush()
        os.fsync(fd)
    os.rename('pending', 'confirmed', src_dir_fd=parent, dst_dir_fd=parent)
    start = time.monotonic_ns()
    os.fsync(parent)
    micros = (time.monotonic_ns()-start)//1000
    verify(parent)
    return micros


def exercise(root):
    # All mutations, including chmod, are confined to newly-created scratch objects.
    with tempfile.TemporaryDirectory(dir=root, prefix='tv-check-') as scratch:
        fd = os.open(scratch, DIR)
        try:
            micros = write_sample(fd)
            os.link('confirmed', 'copy', src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
            try:
                os.link('confirmed', 'copy', src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
            except FileExistsError:
                pass
            else:
                raise ValueError('overwrite')
            # Same directory flock primitive as the launcher. New independent open in child.
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                return {'owned0700': True, 'owned0600': True, 'fileSyncRenameRead': True,
                        'directorySyncMicros': micros, 'archiveHardLinkNoReplace': True,
                        'localDirectoryLock': False, 'lockErrno': exc.errno}
            other = subprocess.run(['flock', '-n', '-E', '73', scratch, 'true'], timeout=5,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            fcntl.flock(fd, fcntl.LOCK_UN)
            after = subprocess.run(['flock', '-n', '-E', '73', scratch, 'true'], timeout=5,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return {'owned0700': True, 'owned0600': True, 'fileSyncRenameRead': True,
                    'directorySyncMicros': micros, 'archiveHardLinkNoReplace': True,
                    'localDirectoryLock': other.returncode == 73 and after.returncode == 0}
        finally:
            os.close(fd)


def persistence(root, seed):
    parent = os.open(root, DIR)
    try:
        if seed:
            os.mkdir(MARKER, 0o700, dir_fd=parent)  # refuses reuse, including symlinks
        fd = os.open(MARKER, DIR, dir_fd=parent)
        try:
            private(fd, 0o700)
            if seed:
                write_sample(fd)
                os.fsync(parent)
            verify(fd)
        finally:
            os.close(fd)
    finally:
        os.close(parent)


def volume_info(root, mode, nfs):
    uid = os.geteuid()
    try:
        postgres_user = pwd.getpwuid(uid).pw_name == 'postgres'
    except KeyError:
        postgres_user = None
    result = {'mode': mode, 'nfsMagic': nfs, 'uid': uid, 'postgresUser': postgres_user,
              'writable': os.access(root, os.W_OK | os.X_OK), 'projectQuota': 'unverified'}
    # A shared filesystem may expose pool-wide counters, not a tenant's allowance.
    try:
        fs = os.statvfs(root)
        if fs.f_frsize > 0 and 0 <= fs.f_bavail <= fs.f_blocks:
            result.update(fsTotalBytes=fs.f_blocks * fs.f_frsize,
                          fsAvailableBytes=fs.f_bavail * fs.f_frsize)
    except OSError:
        pass  # Keep the independent mount and permissions checks available.
    return result


def run(root, mode):
    os.umask(0o077)
    require(mode in ('inspect', 'exercise', 'seed', 'verify') and os.geteuid() != 0)
    report = inspect(read_proc())
    print('TV_MOUNT', json.dumps(report, sort_keys=True), flush=True)
    require(isinstance(report['views']['mountinfo'], dict) and report['clientRetry'] != 'conflict')
    require(stat.S_ISDIR(root.lstat().st_mode))
    magic = subprocess.check_output(['stat', '-f', '-c', '%t', str(root)], timeout=5,
                                    stderr=subprocess.DEVNULL, text=True).strip()
    nfs = report['views']['mountinfo']['filesystem'] in ('nfs', 'nfs4')
    require(nfs == (magic == '6969'))
    print('TV_VOLUME', json.dumps(volume_info(root, mode, nfs)), flush=True)
    if mode == 'inspect':
        return
    # Never inspect file contents outside a dedicated synthetic volume.
    allowed = {'lost+found', MARKER} if mode != 'seed' else {'lost+found'}
    require(all(p.name in allowed for p in root.iterdir()))
    if mode == 'exercise':
        stats = exercise(root)
        print('TV_EXERCISE', json.dumps(stats), flush=True)
        require(stats['localDirectoryLock'])
    else:
        persistence(root, mode == 'seed')
        print('TV_SEEDED' if mode == 'seed' else 'TV_VERIFIED', flush=True)


if __name__ == '__main__':
    try:
        run(Path('/data'), os.environ.get('TV_PROBE_MODE', 'inspect'))
        print('TV_DONE', flush=True)
    except Exception as exc:
        print('TV_BLOCKED', type(exc).__name__, getattr(exc, 'errno', None), file=sys.stderr)
        if '--wait' not in sys.argv:
            sys.exit(1)
    # Amvera restarts completed containers. Avoid repeated tests. The operator
    # must freeze the app immediately after collecting TV_DONE or TV_BLOCKED.
    if '--wait' in sys.argv:
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        signal.signal(signal.SIGINT, lambda *_: sys.exit(0))
        while True:
            signal.pause()
