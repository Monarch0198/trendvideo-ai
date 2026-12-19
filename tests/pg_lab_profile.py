"""Linux only. Approximate a 0.5-core workload where cgroup delegation is unavailable.
Run as an ordinary user. No cgroup/host changes. Limits apply to our children only.
"""
import json
import os
from pathlib import Path
import resource
import signal
import sys
import time

MIB = 1024**2
BUDGET = 1_000_000_000
PROC = Path('/proc')


def parent(pid):
    return int((PROC / str(pid) / 'stat').read_text().rsplit(')', 1)[1].split()[1])


def sample(pid, paused, children, expected_parent):
    try:
        fd = os.pidfd_open(pid)
    except ProcessLookupError:
        return 0
    try:
        # Recheck parentage after opening a stable process handle.
        if parent(pid) != expected_parent:
            os.close(fd)
            return 0
        paused.append(fd)
        signal.pidfd_send_signal(fd, signal.SIGSTOP)
        rss = int((PROC / str(pid) / 'statm').read_text().split()[1]) * os.sysconf('SC_PAGE_SIZE')
        for child in children.get(pid, ()):
            rss += sample(child, paused, children, pid)
        return rss
    except (FileNotFoundError, ProcessLookupError):
        if fd not in paused:
            os.close(fd)
        return 0


def profile():
    assert os.geteuid() and os.sched_getaffinity(0)
    start = time.monotonic()
    pid = os.fork()
    if pid == 0:
        os.sched_setaffinity(0, {min(os.sched_getaffinity(0))})
        resource.setrlimit(resource.RLIMIT_AS, (BUDGET, BUDGET))
        os.execv(sys.executable, [sys.executable, '-I', '-B', str(Path(__file__).with_name('amvera_pg_lab.py')),
                                  'Integration.test_pg17_export_destroy_source_restore'])
    peak = 0
    while True:
        ended, status, usage = os.wait4(pid, os.WNOHANG)
        if ended:
            break
        paused = []
        try:
            children = {}
            for entry in PROC.iterdir():
                if entry.name.isdecimal():
                    try:
                        children.setdefault(parent(entry.name), []).append(int(entry.name))
                    except (FileNotFoundError, PermissionError, ProcessLookupError):
                        continue
            peak = max(peak, sample(pid, paused, children, os.getpid()))
            if peak >= BUDGET or time.monotonic() - start > 240:
                os.kill(pid, signal.SIGTERM)
                raise RuntimeError('resource envelope exceeded')
            time.sleep(.030)
        finally:
            for fd in reversed(paused):
                try:
                    signal.pidfd_send_signal(fd, signal.SIGCONT)
                except ProcessLookupError:
                    pass
                finally:
                    os.close(fd)
        time.sleep(.025)
    assert peak > 0
    elapsed = time.monotonic() - start
    cpu = usage.ru_utime + usage.ru_stime
    print(json.dumps(dict(seconds=round(elapsed,3), cpuSeconds=round(cpu,3),
                          consumedCores=round(cpu/elapsed,3), treeRssMiB=round(peak/MIB,2))))
    sys.exit(os.waitstatus_to_exitcode(status))


if __name__ == '__main__':
    profile()
