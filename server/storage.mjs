import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { adaptSQLite } from './sqlite-d1.mjs';

const marker = 0x54565331; // TVS1, synthetic stage only
const migrations = new URL('../migrations/', import.meta.url);
const names = readdirSync(migrations).filter(n => n.endsWith('.sql')).sort();
if (names.length < 7 || names.some((n,i) => !/^\d{4}_[a-z_]+\.sql$/.test(n) ||
    Number(n.slice(0,4)) !== i+1)) throw Error('Invalid migration sequence');
const steps = ['0000_legacy.sql', ...names].map((name,i) => {
  const sql = readFileSync(i ? new URL(name,migrations) : new URL('../tests/legacy-schema.sql',import.meta.url),'utf8');
  return { name, sql, hash: createHash('sha256').update(sql).digest('hex') };
});

export function stageDirectory(root) {
  if (realpathSync(root) !== resolve(root)) throw Error('Unsafe mount');
  return join(resolve(root),'trendvideo-stage');
}
export const filename = 'stage.sqlite';

function privatePath(path, directory=false) {
  const info = lstatSync(path);
  if ((directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
      info.uid !== process.getuid() || (info.mode & 0o077)) throw Error('Unsafe storage');
}
function schema(db) {
  return JSON.stringify(db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all());
}
function createJournal(db) {
  db.exec(`PRAGMA application_id=${marker};
    CREATE TABLE stage_migrations(
      seq INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, sha256 TEXT NOT NULL,
      applied_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`);
}
function checkHistory(db) {
  if (db.prepare('PRAGMA application_id').get().application_id !== marker) throw Error('Wrong database');
  const history = db.prepare('SELECT seq,name,sha256 FROM stage_migrations ORDER BY seq').all();
  if (!history.length || history.some((r,i) => r.seq !== i || r.name !== steps[i]?.name ||
      r.sha256 !== steps[i].hash)) throw Error('Migration history mismatch');
  return history.length;
}
function checkSchema(db, count) {
  // Compare tables, indexes, views and financial triggers with a clean replay.
  const ref = new DatabaseSync(':memory:');
  try {
    createJournal(ref);
    for (const step of steps.slice(0,count)) ref.exec(step.sql);
    if (schema(ref) !== schema(db)) throw Error('Schema mismatch');
  } finally { ref.close(); }
}
export function verify(db) {
  const count = checkHistory(db);
  checkSchema(db, count);
  if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) throw Error('Integrity check failed');
  return count;
}

function migrate(db, fresh, upgrade) {
  db.exec('BEGIN EXCLUSIVE');
  try {
    if (fresh) createJournal(db);
    const count = fresh ? 0 : verify(db);
    if (count < steps.length && !fresh && !upgrade) throw Error('Offline migration required');
    for (let i=count; i<steps.length; i++) {
      const {sql,name,hash} = steps[i];
      db.exec(sql);
      db.prepare('INSERT INTO stage_migrations(seq,name,sha256) VALUES(?,?,?)').run(i,name,hash);
    }
    if (count !== steps.length) verify(db);
    db.exec('COMMIT');
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

// A private directory, a single process and a retained SQLite file lock.
// This cannot compensate for a filesystem with broken locks or fsync.
export function openStage(root, {fresh=false, upgrade=false, snapshot=false}={}) {
  const dir = stageDirectory(root);
  if (fresh) mkdirSync(dir,{mode:0o700});
  privatePath(dir,true);
  const path = join(dir,filename);
  if (fresh) closeSync(openSync(path,'wx',0o600));
  privatePath(path);
  for (const entry of readdirSync(dir)) {
    if (![filename,filename+'-journal'].includes(entry)) throw Error('Unexpected storage file');
    privatePath(join(dir,entry));
  }
  const sqlite = new DatabaseSync(path);
  try {
    sqlite.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;');
    if (sqlite.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete' ||
        sqlite.prepare('PRAGMA synchronous').get().synchronous !== 2 ||
        sqlite.prepare('PRAGMA locking_mode').get().locking_mode !== 'exclusive' ||
        sqlite.prepare('PRAGMA foreign_keys').get().foreign_keys !== 1) throw Error('Storage policy unavailable');
    if (snapshot) {
      sqlite.exec('BEGIN EXCLUSIVE; COMMIT;');
      verify(sqlite);
    } else migrate(sqlite,fresh,upgrade);
    return snapshot ? sqlite : adaptSQLite(sqlite);
  } catch (e) { sqlite.close(); throw e; }
}
