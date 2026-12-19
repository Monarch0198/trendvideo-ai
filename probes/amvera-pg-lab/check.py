"""One fixed-purpose image per ZIP. No CLI path, SQL or endpoint overrides."""
import fcntl
import json
import os
from pathlib import Path
import pwd
import signal
import subprocess
import sys
import threading
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import probe

ROOT = Path('/data')
REQUIRED = {'vers=4.2', 'hard', 'rw', 'local_lock=none', 'proto=tcp'}
FORBIDDEN = {'soft', 'softerr', 'softreval', 'nolock', 'ro', 'nocto'}


def event(name, **values):
    print(name, json.dumps(values, sort_keys=True), flush=True)


def validate(report):
    probe.require(report['clientRetry'] == 'hard')
    for key in probe.SOURCES:
        row = report['views'][key]
        probe.require(isinstance(row, dict) and row['filesystem'] == 'nfs4')
        opts = set(row['options'])
        probe.require(REQUIRED <= opts and not (FORBIDDEN & opts))
        for prefix, expected in [('local_lock=', 'none'), ('proto=', 'tcp'),
                                 ('minorversion=', '2')]:
            probe.require(all(v == prefix + expected for v in opts if v.startswith(prefix)))


def empty(root):
    probe.require(not any(p.name != 'lost+found' for p in root.iterdir()))


def root_lock(root, fn):
    fd = os.open(root, probe.DIR)
    try:
        # Keep the original open file description, like fd 9 in ops/pg/start.sh.
        # Each contender opens the directory separately, without inheriting fd.
        def contender():
            return subprocess.run(['flock', '-n', '-E', '73', str(root), 'true'],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  timeout=6, close_fds=True).returncode
        lock = fcntl.LOCK_EX | fcntl.LOCK_NB
        fcntl.flock(fd, lock)
        probe.require(contender() == 73)
        fcntl.flock(fd, fcntl.LOCK_UN)
        probe.require(contender() == 0)
        fcntl.flock(fd, lock)
        probe.require(contender() == 73)
        probe.require(os.path.samestat(os.fstat(fd), root.lstat()))
        empty(root)
        event('TV_ROOT_LOCK', conflict=73, afterRelease=0, reacquired=True,
              crossNodeFencing='unverified')
        fn()
    finally:
        os.close(fd)


def confirmation():
    probe.require(os.environ.get('TV_LAB_CONFIRM') == 'EMPTY-SYNTHETIC-17')
    return os.environ.pop('TV_LAB_BACKUP_KEY', None)


def preflight():
    probe.require(sys.argv == [str(HERE / 'check.py')])
    probe.require(os.geteuid() == 999 and pwd.getpwuid(999).pw_name == 'postgres')
    probe.require(os.environ.get('AMVERA') == '1')
    probe.require(not any(k.startswith(('TV_DB_', 'TV_PG_', 'MIXMEDIA_', 'ROBOKASSA_',
                                        'TELEGRAM_', 'CLOUDFLARE_', 'AMVERA_MCP_'))
                          for k in os.environ))
    report = probe.inspect(probe.read_proc())
    event('TV_MOUNT', **report)
    validate(report)
    magic = subprocess.check_output(['stat', '-f', '-c', '%t', str(ROOT)], timeout=5,
                                    stderr=subprocess.DEVNULL, text=True).strip()
    probe.require(magic == '6969' and not ROOT.is_symlink() and ROOT.is_dir())
    probe.require(os.access(ROOT, os.R_OK | os.W_OK | os.X_OK))
    empty(ROOT)
    event('TV_VOLUME', **probe.volume_info(ROOT, 'root-lock', True))


def watch(done, seconds):
    # This thread never touches /data. A blocked kernel call may outlive SIGALRM.
    deadline = time.monotonic() + seconds
    while not done.wait(15):
        if time.monotonic() >= deadline:
            event('TV_STALL', stopFromPanel=True)
            return
        event('TV_HEARTBEAT', secondsLeft=max(0, int(deadline - time.monotonic())))


def main():
    os.umask(0o077)
    pg = (HERE / 'lab.py').is_file()
    seconds = 240 if pg else 45
    done = threading.Event()

    def timeout(*_):
        raise TimeoutError()

    def stop(*_):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGALRM, timeout)
    threading.Thread(target=watch, args=(done, seconds), daemon=True).start()
    signal.alarm(seconds)
    try:
        event('TV_BEGIN', seconds=seconds, mode='pg17' if pg else 'root')
        preflight()
        if pg:
            import lab
            key = confirmation()
            lab.validate_key(key)
            root_lock(ROOT, lambda: lab.run(ROOT, HERE / 'schema.json', key))
        else:
            root_lock(ROOT, lambda: None)
        event('TV_DONE', stopFromPanel=True)
    except Exception as exc:
        event('TV_BLOCKED', kind=type(exc).__name__, errno=getattr(exc, 'errno', None),
              stopFromPanel=True)
    finally:
        signal.alarm(0)
        done.set()
    # Do not repeat writes if Amvera automatically restarts completed processes.
    while True:
        time.sleep(.25)  # Bound signal dispatch even when another thread received SIGTERM.


if __name__ == '__main__':
    main()
