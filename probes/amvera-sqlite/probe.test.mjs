import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { probe } from './probe.mjs';
function fixture(t) { const root=mkdtempSync(join(tmpdir(),'tv-probe-')); t.after(()=>rmSync(root,{recursive:true,force:true})); return root; }
test('synthetic disk checks and persistent marker across two starts', async t=>{
  const root=fixture(t);
  assert.deepEqual(await probe(root),{synthetic:true,runs:1,priorRuns:0,journal:'delete',synchronous:'full',rollback:true,separateProcessLock:true,backupVerified:true});
  assert.equal((await probe(root)).priorRuns,1);
});
test('refuses unrelated database without modifying contents', async t=>{
  const root=fixture(t), dir=join(root,'trendvideo-synthetic-probe-v1'); mkdirSync(dir);
  const file=join(dir,'synthetic-probe-v1.sqlite'); const db=new DatabaseSync(file); db.exec('CREATE TABLE unrelated(n); INSERT INTO unrelated VALUES(42);'); db.close();
  await assert.rejects(probe(root));
  const after=new DatabaseSync(file,{readOnly:true}); try { assert.equal(after.prepare('SELECT n FROM unrelated').get().n,42); } finally { after.close(); }
});
test('refuses symlink fixture directory', async t=>{
  const root=fixture(t), other=fixture(t);
  symlinkSync(other,join(root,'trendvideo-synthetic-probe-v1'));
  await assert.rejects(probe(root));
});
