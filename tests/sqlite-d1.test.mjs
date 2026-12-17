import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPrototypeDB } from '../server/sqlite-d1.mjs';

async function setup(t) {
  const db = openPrototypeDB();
  t.after(() => db.close());
  await db.applySchema(`CREATE TABLE parent(id INTEGER PRIMARY KEY, label TEXT UNIQUE);
    CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));
    CREATE TABLE audit(id INTEGER);
    CREATE TRIGGER record_insert AFTER INSERT ON parent BEGIN INSERT INTO audit VALUES(NEW.id); END;`);
  return db;
}
test('bound values, nulls and first-column result', async t => {
  const db = await setup(t);
  const insert = db.prepare('INSERT INTO parent(id,label) VALUES (?,?)');
  await insert.bind(1,"x' ; DROP TABLE parent;--").run();
  await insert.bind(2,null).run();
  assert.equal(await db.prepare('SELECT label FROM parent WHERE id=?').bind(1).first('label'),"x' ; DROP TABLE parent;--");
  assert.deepEqual(await db.prepare('SELECT * FROM parent WHERE id=2').first(),{id:2,label:null});
  assert.equal(await db.prepare('SELECT * FROM parent WHERE id=3').first(),null);
});
test('meta changes count direct writes, not trigger writes or stale SELECT', async t => {
  const db = await setup(t);
  assert.equal((await db.prepare("INSERT INTO parent VALUES(1,'one')").run()).meta.changes,1);
  assert.equal((await db.prepare('SELECT * FROM parent').all()).meta.changes,0);
  assert.equal((await db.prepare('UPDATE parent SET label=? WHERE id=2').bind('other').run()).meta.changes,0);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM audit').first()).n,1);
});
test('RETURNING rows and first drain the entire write', async t => {
  const db = await setup(t);
  const r = await db.prepare("INSERT INTO parent VALUES(1,'one'),(2,'two') RETURNING id").all();
  assert.deepEqual(r.results,[{id:1},{id:2}]);
  assert.equal(r.meta.changes,2);
  await db.prepare("UPDATE parent SET label=label||'x' RETURNING id").first();
  assert.equal(await db.prepare("SELECT count(*) AS n FROM parent WHERE label LIKE '%x'").first('n'),2);
});
test('batch preserves order and returns each result', async t => {
  const db = await setup(t);
  const r = await db.batch([db.prepare("INSERT INTO parent VALUES(1,'one') RETURNING id"),db.prepare('INSERT INTO child VALUES(1,1)'),db.prepare('SELECT * FROM child')]);
  assert.deepEqual(r[0].results,[{id:1}]);
  assert.equal(r[1].meta.changes,1);
  assert.deepEqual(r[2].results,[{id:1,parent_id:1}]);
});
test('failed constraint rolls back earlier writes and trigger effects', async t => {
  const db = await setup(t);
  await assert.rejects(db.batch([db.prepare("INSERT INTO parent VALUES(1,'one')"),db.prepare('INSERT INTO child VALUES(1,99)')]),/FOREIGN KEY/);
  for(const name of ['parent','child','audit']) assert.equal(await db.prepare('SELECT count(*) AS n FROM '+name).first('n'),0);
  await db.prepare("INSERT INTO parent VALUES(2,'two')").run();
  assert.equal(await db.prepare('SELECT count(*) AS n FROM parent').first('n'),1);
});
test('trigger RAISE abort prevents overspending and rolls back batch', async t => {
  const db = await setup(t);
  await db.applySchema("CREATE TRIGGER reserve BEFORE INSERT ON parent WHEN (SELECT count(*) FROM parent)>=1 BEGIN SELECT RAISE(ABORT,'MIXMEDIA_UNAVAILABLE'); END;");
  await assert.rejects(db.batch([db.prepare("INSERT INTO parent VALUES(1,'one')"),db.prepare("INSERT INTO parent VALUES(2,'two')")]),/MIXMEDIA_UNAVAILABLE/);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM parent').first('n'),0);
});
test('concurrent conditional updates claim only once', async t => {
  const db = await setup(t);
  await db.prepare("INSERT INTO parent VALUES(1,'paid')").run();
  const claim = () => db.prepare("UPDATE parent SET label='generating' WHERE id=1 AND label='paid' RETURNING id").first();
  const r = await Promise.all(Array.from({length:24},claim));
  assert.equal(r.filter(Boolean).length,1);
});
test('schema rollback and foreign statements rejected', async t => {
  const db = await setup(t);
  const other = openPrototypeDB(); t.after(()=>other.close());
  await assert.rejects(db.batch([other.prepare('SELECT 1')]),/another database/);
  await assert.rejects(db.applySchema('CREATE TABLE tmp(id); CREATE TABLE parent(id);'),/already exists/);
  assert.equal(await db.prepare("SELECT name FROM sqlite_master WHERE name='tmp'").first(),null);
});

test('synthetic file persistence across close/reopen, rejects arbitrary directory', async t => {
  assert.throws(() => openPrototypeDB(tmpdir()), /Synthetic test directory required/);
  const dir = mkdtempSync(join(tmpdir(), 'trendvideo-test-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  let db = openPrototypeDB(dir);
  try {
    await db.exec("CREATE TABLE fixture(id INTEGER PRIMARY KEY, label TEXT); INSERT INTO fixture VALUES(1,'synthetic');");
    db.close();
    db = openPrototypeDB(dir);
    assert.deepEqual(await db.prepare('SELECT * FROM fixture').first(), {id:1,label:'synthetic'});
    assert.equal(statSync(join(dir,'prototype.sqlite')).mode & 0o777, 0o600);
  } finally { db.close(); }
});
