"""Run from the repository root. Synthetic data, in-memory SQLite only."""
import sqlite3
from pathlib import Path

db = sqlite3.connect(':memory:')
db.execute('PRAGMA foreign_keys=ON')
db.executescript(Path('tests/legacy-schema.sql').read_text())
db.executescript("""
INSERT INTO users(id) VALUES('u');
INSERT INTO orders(id,user_id,amount_kopecks,status,video_mode,duration,resolution,payment_provider,generation_task_id)
VALUES ('a','u',2900,'created','standard',5,'480p','robokassa',NULL),
       ('b','u',19900,'generating','custom',12,'720p','robokassa','old-job'),
       ('c','u',2900,'paid','standard',5,'480p','robokassa_test',NULL),
       ('d','u',11900,'generating','custom',12,'480p','robokassa',NULL);
INSERT INTO order_access_tokens(id,order_id,token_hash,expires_at) VALUES('t','a','local',datetime('now','+1 day'));
INSERT INTO order_recovery_codes(id,order_id,code_hash,expires_at) VALUES('r','b','local',unixepoch()+600);
INSERT INTO balances(user_id,amount_kopecks) VALUES('u',200);
INSERT INTO balance_transactions(id,user_id,order_id,type,amount_kopecks,idempotency_key)
VALUES('p','u','a','purchase',2900,'local');
INSERT INTO payment_events(id,provider,provider_event_id,status) VALUES('e','test','local','paid');
""")
tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")]
assert len(tables) == 7
original = {}
for table in tables:
    columns = ','.join(r[1] for r in db.execute(f'PRAGMA table_info({table})'))
    query = f'SELECT {columns} FROM {table} ORDER BY rowid'
    original[query] = db.execute(query).fetchall()

migrations = sorted(Path('migrations').glob('000[1-7]_*.sql'))
assert [p.name[:4] for p in migrations] == [f'{i:04d}' for i in range(1,8)]
for migration in migrations:
    db.executescript(migration.read_text())
    assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
    assert not db.execute('PRAGMA foreign_key_check').fetchall()
    for query, records in original.items():
        assert db.execute(query).fetchall() == records
    print(migration.name, 'OK')
assert dict(db.execute('SELECT order_id,cost_u FROM mixmedia_holds')) == {'a':580,'b':15630,'d':7440}
assert db.execute('SELECT task,order_id FROM mm_tasks').fetchall() == [('old-job','b')]
assert db.execute('SELECT observed_at FROM mixmedia_budget').fetchone() == (None,)
assert db.execute('SELECT count(*) FROM order_consents').fetchone() == (0,)
print('7 tables, legacy jobs, pending and repriced holds, no retroactive consents OK')

assert db.execute('SELECT count(*) FROM monitor_events').fetchone()==(0,)
db.execute("UPDATE orders SET status='paid' WHERE id='a'")
db.execute("UPDATE orders SET status='paid' WHERE id='a'")
db.execute("UPDATE orders SET status='created' WHERE id='c'")
db.execute("UPDATE orders SET status='paid' WHERE id='c'")
assert db.execute("SELECT kind,amount_k,cost_u FROM monitor_events").fetchall()==[('sale',2900,580)]
db.execute("UPDATE orders SET status='failed' WHERE id='b'")
assert db.execute("SELECT count(*) FROM monitor_events WHERE kind='failed'").fetchone()==(1,)

for kind, expected in [('table',17), ('index',19), ('trigger',9), ('view',2)]:
    assert db.execute("SELECT count(*) FROM sqlite_schema WHERE type=? AND sql IS NOT NULL",
                      (kind,)).fetchone() == (expected,), kind
assert len(db.execute('PRAGMA table_info(orders)').fetchall()) == 24
assert [r[1] for r in db.execute('PRAGMA table_info(support_attempts)')] == ['at_s','ip_key','email_key']
assert db.execute('SELECT count(*) FROM support_attempts').fetchone() == (0,)
print('Final schema and empty support limiter OK')
