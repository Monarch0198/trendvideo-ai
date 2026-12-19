"""Fixed synthetic workload. The image only calls run() under check.root_lock."""
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import signal
import subprocess as sp
import tempfile
import threading
import time
from contextlib import contextmanager
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from check import event, probe

require = probe.require
HEADER = b'TV-PG17-SYNTHETIC-1\0'
CLUSTER = 'tv-pg17-once'
# Only binaries from the image. Native tests put their PG17 distribution first.
IN_IMAGE = Path(__file__).parent == Path('/opt/diagnostic')
BIN = '/usr/lib/postgresql/17/bin:/usr/bin:/bin' if IN_IMAGE else os.environ['PATH']
ENV = {'LC_ALL': 'C', 'PATH': BIN, 'TZ': 'UTC'}
STATE = """SELECT (SELECT count(*) FROM lab_migrations),
 (SELECT count(*) FROM orders), (SELECT count(*) FROM mixmedia_holds),
 (SELECT held_u FROM mixmedia_budget), (SELECT count(*) FROM payment_events),
 (SELECT count(*) FROM mm_tasks), (SELECT count(*) FROM monitor_events),
 (SELECT count(*) FROM lab_wal), (SELECT sum(n) FROM lab_wal),
 (SELECT count(*) FROM orders WHERE status='generating' AND generation_task_id='synthetic-task')"""
EXPECTED = '8|1|1|580|1|1|1|128|8256|1'


def validate_key(key):
    if key is not None:
        require(re.fullmatch('[a-f0-9]{64}', key) and len(set(key)) >= 8)


def command(args, data=None, timeout=30):
    return sp.run(args, input=data, capture_output=True, timeout=timeout,
                  check=True, env=ENV).stdout


def disk(folder):
    return int(command(['du', '-sk', str(folder)]).split()[0]) * 1024


def counters():
    c = Path('/sys/fs/cgroup')
    result = {}
    for field in ('memory.current', 'memory.peak', 'memory.max', 'cpu.max', 'cpu.stat'):
        try:
            val = (c / field).read_text().strip()
            if field == 'cpu.stat':
                result['usage_usec'] = int(dict(line.split() for line in val.splitlines())['usage_usec'])
            elif field == 'cpu.max':
                a, b = val.split()
                result[field] = None if a == 'max' else int(a) / int(b)
            else:
                result[field] = None if val == 'max' else int(val)
        except (OSError, KeyError, ValueError, ZeroDivisionError):
            pass
    return result


@contextmanager
def metrics():
    before = counters()
    start = time.monotonic()
    stop = threading.Event()
    peak = [0]

    def sample():
        while not stop.wait(.1):
            peak[0] = max(peak[0], counters().get('memory.current') or 0)

    thread = threading.Thread(target=sample, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(1)
        after = counters()
        elapsed = time.monotonic() - start
        avg = None
        if 'usage_usec' in before and 'usage_usec' in after:
            avg = round((after['usage_usec'] - before['usage_usec']) / 1e6 / elapsed, 3)
        event('TV_CGROUP', wallSeconds=round(elapsed, 2), averageCores=avg,
              sampledBytes=peak[0] or None, cgroupPeakBytes=after.get('memory.peak'),
              maxBytes=after.get('memory.max'), maxCores=after.get('cpu.max'))


class Cluster:
    def __init__(self, path, sock):
        self.path, self.sock = path, sock
        self.client = ['-h', str(sock), '-p', '57417', '-U', pwd.getpwuid(os.geteuid()).pw_name, '-d', 'postgres']
        self.psql = ['psql', '-XqAtw', '-v', 'ON_ERROR_STOP=1', *self.client]
        self.proc = None

    def init(self):
        require(not self.path.exists() and not self.path.is_symlink())
        self.path.mkdir(mode=0o700)
        command(['initdb', '-D', str(self.path), '--locale=C', '-E', 'UTF8',
                 '--data-checksums', '--auth-local=peer', '--auth-host=reject'], timeout=75)
        require((self.path / 'PG_VERSION').read_text().strip() == '17')

    def sql(self, sql):
        return command(self.psql, sql.encode()).decode().strip()

    def start(self, recovery=False):
        require(self.proc is None)
        opts = ['postgres', '-D', str(self.path), '-h', '', '-k', str(self.sock), '-p', '57417']
        for setting in ('fsync=on', 'full_page_writes=on', 'synchronous_commit=on',
                        'unix_socket_permissions=0700', 'max_connections=12', 'jit=off',
                        'shared_buffers=128MB', 'work_mem=2MB', 'max_parallel_workers_per_gather=0',
                        'max_wal_size=256MB', 'statement_timeout=15000', 'lock_timeout=8000',
                        'idle_in_transaction_session_timeout=30000', 'log_statement=none',
                        'log_min_error_statement=panic', 'log_error_verbosity=terse'):
            opts += ['-c', setting]
        with tempfile.TemporaryFile(dir=self.sock) as log:
            self.proc = sp.Popen(opts, stdout=log, stderr=log, env=ENV)
            for _ in range(300):
                require(self.proc.poll() is None)
                try:
                    ready = self.sql("""SELECT current_setting('listen_addresses')='',
                      current_setting('fsync'),current_setting('synchronous_commit'),
                      current_setting('full_page_writes'),current_setting('data_checksums'),
                      inet_client_addr() IS NULL, NOT pg_is_in_recovery()""")
                except sp.CalledProcessError:
                    time.sleep(.1)
                    continue
                require(ready == 't|on|on|on|on|t|t')
                if recovery:
                    require(b'redo starts at' in os.pread(log.fileno(), 262144, 0))
                return
            raise TimeoutError()

    def stop(self, crash=False):
        if self.proc is None:
            return
        proc = self.proc
        proc.send_signal(signal.SIGQUIT if crash else signal.SIGINT)
        try:
            status = proc.wait(timeout=30)
        except BaseException:
            # Never signal a PID from /data. Only our own still-live postmaster.
            proc.send_signal(signal.SIGQUIT)
            proc.wait(timeout=10)
            raise
        self.proc = None
        if not crash:
            require(status == 0)
            command(['pg_checksums', '--check', '-D', str(self.path)], timeout=45)

    @contextmanager
    def pending(self, sql):
        proc = sp.Popen(self.psql, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL, env=ENV)
        try:
            proc.stdin.write(("BEGIN; " + sql + "; SELECT 'ready';\n").encode())
            proc.stdin.flush()
            require(proc.stdout.readline() == b'ready\n')
            yield proc
        finally:
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=5)
            proc.stdin.close()
            proc.stdout.close()


def migrate(db, schema):
    steps = json.loads(schema.read_text())
    require(len(steps) == 8)
    db.sql('CREATE TABLE lab_migrations(seq int PRIMARY KEY, digest text NOT NULL);')
    for seq, (name, sql) in enumerate(steps.items()):
        require(name.startswith(f'{seq:04d}_'))
        digest = hashlib.sha256(sql.encode()).hexdigest()
        db.sql(f"BEGIN;\n{sql}\nINSERT INTO lab_migrations VALUES ({seq},'{digest}'); COMMIT;")
    require(db.sql("SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'") == '9')
    require(db.sql('SELECT count(*) FROM lab_migrations') == '8')
    event('TV_MIGRATED', baseline=1, migrations=7, triggers=9)


def reject(db, sql, expected):
    try:
        db.sql(sql)
    except sp.CalledProcessError as e:
        require(expected in e.stderr)
        return
    raise ValueError('unexpected commit')


def workload(db):
    db.sql("""CREATE TABLE lab_wal(n integer PRIMARY KEY);
      INSERT INTO users(id) VALUES ('synthetic');
      UPDATE mixmedia_state SET balance_u=680,buffer_u=100,observed_at=unixepoch() WHERE id=1;""")
    insert = """INSERT INTO orders(id,user_id,amount_kopecks,payment_provider,duration,resolution)
                VALUES ('{}','synthetic',1,'robokassa',5,'480p')"""
    db.sql('BEGIN; ' + insert.format('rolled-back') + '; ROLLBACK;')
    require(db.sql('SELECT held_u FROM mixmedia_budget') == '0')
    with db.pending(insert.format('winner')) as first:
        second = sp.Popen(db.psql, stdin=sp.PIPE, stdout=sp.DEVNULL, stderr=sp.PIPE, env=ENV)
        try:
            second.stdin.write((insert.format('loser') + ';\n').encode())
            second.stdin.flush()
            for _ in range(80):
                if db.sql("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'INSERT INTO orders%'") == '1':
                    break
                time.sleep(.03)
            else:
                raise TimeoutError()
            first.stdin.write(b'COMMIT;\n')
            first.stdin.close()
            require(first.wait(timeout=6) == 0)
            _, err = second.communicate(timeout=10)
            require(second.returncode == 3 and b'MIXMEDIA_UNAVAILABLE' in err)
        finally:
            if second.poll() is None:
                second.kill()
            second.wait(timeout=5)
            second.stderr.close()
            second.stdin.close()
    db.sql("""INSERT INTO payment_events(id,provider,provider_event_id,status)
        VALUES ('e1','synthetic','event','paid'),('e2','synthetic','event','paid')
        ON CONFLICT(provider,provider_event_id) DO NOTHING;
        UPDATE orders SET status='paid',provider_payment_id='synthetic-invoice' WHERE id='winner';
        UPDATE orders SET status='generating',generation_task_id='synthetic-task' WHERE id='winner';""")
    reject(db, """INSERT INTO orders(id,user_id,amount_kopecks,provider_payment_id)
        VALUES ('dup','synthetic',1,'synthetic-invoice');""", b'orders_distinct_invoice')
    reject(db, """INSERT INTO orders(id,user_id,amount_kopecks,generation_task_id)
        VALUES ('dup','synthetic',1,'synthetic-task');""", b'orders_distinct_task')
    require(db.sql(STATE) == EXPECTED.replace('|128|8256|', '|0||'))
    event('TV_RESERVE', rollback=True, observedWait=True, accepted=1, rejected=1, heldU=580)


def snapshot(db):
    require(db.sql(STATE) == EXPECTED)
    require(db.sql("SELECT string_agg(n::text,',' ORDER BY n) FROM lab_wal") ==
            ','.join(str(i) for i in range(1, 129)))
    data = db.sql("""
        SELECT row_to_json(t) FROM orders t;
        SELECT row_to_json(t) FROM mixmedia_holds t;
        SELECT row_to_json(t) FROM payment_events t;
        SELECT row_to_json(t) FROM mm_tasks t;
        SELECT row_to_json(t) FROM monitor_events t;
        SELECT row_to_json(t) FROM lab_migrations t ORDER BY seq;
        SELECT row_to_json(t) FROM users t;
        SELECT row_to_json(t) FROM mixmedia_state t;""")
    return hashlib.sha256(data.encode()).hexdigest()


def seal(raw, key):
    nonce = secrets.token_bytes(12)
    return HEADER + nonce + AESGCM(key).encrypt(nonce, raw, HEADER)


def unseal(blob, key):
    require(blob.startswith(HEADER))
    pos = len(HEADER)
    return AESGCM(key).decrypt(blob[pos:pos+12], blob[pos+12:], HEADER)


def restore(target, blob, key):
    data = unseal(blob, key)
    target.init()
    try:
        target.start()
        command(['pg_restore', '-w', '--single-transaction', '--no-owner', '--no-privileges',
                 *target.client], data)
        return snapshot(target)
    finally:
        target.stop()


def run(root, schema, key_hex):
    validate_key(key_hex)
    key = bytes.fromhex(key_hex) if key_hex else secrets.token_bytes(32)
    require(os.geteuid() != 0 and command(['postgres', '--version']).startswith(b'postgres (PostgreSQL) 17.'))
    require(not root.is_symlink())
    from check import empty
    empty(root)
    area = root / CLUSTER
    area.mkdir(mode=0o700)  # exclusive, persistent; never reuse an old data directory
    with metrics(), tempfile.TemporaryDirectory(dir='/tmp' if IN_IMAGE else None) as temp:
        local = Path(temp)
        db = Cluster(area / 'db', local)
        event('TV_INIT')
        db.init()
        try:
            db.start()
            migrate(db, schema)
            workload(db)
            db.sql('CHECKPOINT;')
            db.sql('\n'.join(f'INSERT INTO lab_wal VALUES ({v});' for v in range(1,129)))
            expected = snapshot(db)
            with db.pending('INSERT INTO lab_wal VALUES (999)'):
                db.stop(crash=True)
            db.start(recovery=True)
            require(snapshot(db) == expected)
            event('TV_REDO', confirmed=128, uncommittedAbsent=True, redoObserved=True)
            raw = command(['pg_dump', '-w', '-Fc', '--no-owner', '--no-privileges', *db.client])
            blob = seal(raw, key)
        finally:
            db.stop()
        # Restore exclusively from this run's authenticated dump, never from uploaded files.
        if key_hex:
            with (root / 'tv-synthetic.pgbak').open('xb') as f:
                f.write(blob)
                f.flush()
                os.fsync(f.fileno())
        target = Cluster(local / 'restored', local)
        require(restore(target, blob, key) == expected)
        event('TV_RESTORE', stateSha256=expected, encryptedBytes=len(blob), sha256=hashlib.sha256(blob).hexdigest(),
              exportRequested=bool(key_hex), restored=True, checksums=True,
              sourceBytes=disk(area), restoredBytes=disk(target.path))
