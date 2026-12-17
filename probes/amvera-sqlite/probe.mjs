import { DatabaseSync, backup } from 'node:sqlite';
import { mkdirSync, lstatSync, realpathSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';

// Synthetic filesystem probe only. No imports from the production application.
// Never run with real customer data or credentials. Only these dedicated files
// are accessed; a pre-existing, unrelated database is never opened for writing.
const filename = 'synthetic-probe-v1.sqlite';
const marker = 0x54565031;
const thisFile = fileURLToPath(import.meta.url);
function open(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;');
  return db;
}
function validFile(path) {
  try { const s = lstatSync(path); if (!s.isFile() || s.nlink !== 1) throw Error('unsafe fixture path'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}
function lockCheck(path) {
  const r = spawnSync(process.execPath, [thisFile, '--lock-child', path], {timeout: 5000, encoding:'utf8'});
  assert.equal(r.status, 0, 'lock test child failed');
  assert.equal(r.stdout.trim(), 'LOCKED');
}
export async function probe(root) {
  const dir = join(realpathSync(root), 'trendvideo-synthetic-probe-v1');
  mkdirSync(dir, {recursive:true, mode:0o700});
  assert.ok(lstatSync(dir).isDirectory(), 'not a directory');
  assert.equal(realpathSync(dir), dir, 'symlink not allowed');
  const path = join(dir, filename);
  const copy = join(dir, 'synthetic-backup-v1.sqlite');
  validFile(path); validFile(copy);
  const db = open(path);
  try {
    const app = db.prepare('PRAGMA application_id').get().application_id;
    if (app === 0) {
      assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n, 0);
      db.exec(`BEGIN IMMEDIATE; PRAGMA application_id=${marker};
        CREATE TABLE runs(id INTEGER PRIMARY KEY, at_s INTEGER NOT NULL);
        CREATE TABLE ledger(id INTEGER PRIMARY KEY, amount INTEGER NOT NULL CHECK(amount>=0));
        INSERT INTO ledger VALUES(1,100); COMMIT;`);
    } else assert.equal(app,marker,'not a synthetic database');
    chmodSync(path,0o600);
    assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode,'delete');
    db.exec('PRAGMA synchronous=FULL;');
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous,2);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');
    const prior = db.prepare('SELECT count(*) n FROM runs').get().n;
    db.exec('BEGIN IMMEDIATE');
    try {
      lockCheck(path);
      db.exec('UPDATE ledger SET amount=amount-30 WHERE id=1');
      assert.throws(()=>db.exec('UPDATE ledger SET amount=-1 WHERE id=1'),/CHECK constraint/);
    } finally { db.exec('ROLLBACK'); }
    assert.equal(db.prepare('SELECT amount FROM ledger').get().amount,100);
    db.exec('BEGIN IMMEDIATE; INSERT INTO runs(at_s) VALUES(unixepoch()); COMMIT;');
    const runs = db.prepare('SELECT count(*) n FROM runs').get().n;
    assert.equal(runs,prior+1);
    // SQLite's backup API, not a byte copy of a live database.
    if (lstatSafe(copy)) {
      const existing = new DatabaseSync(copy,{readOnly:true});
      try { assert.equal(existing.prepare('PRAGMA application_id').get().application_id,marker); }
      finally { existing.close(); }
    }
    await backup(db,copy); chmodSync(copy,0o600);
    const restored = new DatabaseSync(copy,{readOnly:true});
    try {
      assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.equal(restored.prepare('SELECT count(*) n FROM runs').get().n,runs);
      assert.equal(restored.prepare('SELECT amount FROM ledger').get().amount,100);
    } finally { restored.close(); }
    return { synthetic:true, runs, priorRuns:prior, journal:'delete', synchronous:'full', rollback:true, separateProcessLock:true, backupVerified:true };
  } finally { db.close(); }
}
function lstatSafe(path) { try { return lstatSync(path); } catch(e) { if(e.code==='ENOENT') return null; throw e; } }
if (process.argv[1] && realpathSync(process.argv[1])===realpathSync(thisFile)) {
  if (process.argv[2]==='--lock-child') {
    const db = open(process.argv[3]);
    try {
      try { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); process.exitCode=2; }
      catch(e) { if (/locked|busy/i.test(e.message)) console.log('LOCKED'); else throw e; }
    } finally { db.close(); }
  } else {
    // No HTTP route triggers a write, accepts a body, or calls an external API.
    // The test runs exactly once at process startup; status contains aggregates only.
    const status = await probe('/data');
    const server = createServer((req,res)=>{
      const ok = req.method==='GET' && req.url==='/health';
      res.writeHead(ok?200:404,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      res.end(JSON.stringify(ok?status:{error:'not found'}));
    });
    server.requestTimeout=5000;
    server.headersTimeout=5000;
    server.listen(8080,'0.0.0.0');
    process.on('SIGTERM',()=>server.close(()=>process.exit(0)));
  }
}
