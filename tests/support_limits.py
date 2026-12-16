"""Synthetic SQLite-only checks of the exact production SQL. No network."""
import pathlib, sqlite3, re, tempfile, concurrent.futures
root=pathlib.Path(__file__).resolve().parents[1]
sql=(root/'src/support.mjs').read_text().split('export const claimSQL = \x60',1)[1].split('\x60;',1)[0]
migration=(root/'migrations/0007_support_limits.sql').read_text()
def claim(db, ip, email):
    return db.execute(sql,(ip,email,ip,email)).fetchone() is not None
db=sqlite3.connect(':memory:',isolation_level=None)
db.executescript(migration)
assert [claim(db,'a',str(i)) for i in range(4)]==[True,True,True,False]
print('IP quota OK')
db.execute('DELETE FROM support_attempts')
assert [claim(db,str(i),'same') for i in range(6)]==[True]*5+[False]
print('email quota OK')
db.execute('DELETE FROM support_attempts')
assert [claim(db,str(i),str(i)) for i in range(31)]==[True]*30+[False]
print('global quota OK')
db.execute('UPDATE support_attempts SET at_s=unixepoch()-3601')
assert claim(db,'0','0')
db.execute('DELETE FROM support_attempts WHERE at_s<unixepoch()-3600')
assert db.execute('SELECT count(*) FROM support_attempts').fetchone()==(1,)
print('expiry and purge OK')
db.execute('DELETE FROM support_attempts')
for i in range(3): assert claim(db,'a',str(i))
db.execute('UPDATE support_attempts SET at_s=unixepoch()-601')
assert claim(db,'a','new')
print('IP rolling window OK')
with tempfile.TemporaryDirectory() as tmp:
    path=str(pathlib.Path(tmp)/'local.db')
    conn=sqlite3.connect(path)
    conn.executescript(migration)
    conn.close()
    def worker(i):
        with sqlite3.connect(path,timeout=15,isolation_level=None) as conn:
            return claim(conn,'shared',str(i))
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        assert sum(pool.map(worker,range(40)))==3
print('concurrent claims OK')
