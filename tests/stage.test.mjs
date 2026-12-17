import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { openStage, stageDirectory, filename } from '../server/storage.mjs';
import { saveStage, restoreStage } from '../server/backup.mjs';
import { startStage, trackTasks } from '../server/stage.mjs';
import worker from '../src/index.js';

const key = 'ba'.repeat(32);
const origin = 'https://stage.example.invalid';
const options = {origin,key,host:'127.0.0.1',port:0};
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'tv-stage-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
function send(port,path,{headers={},body}={}) {
  return new Promise((resolve,reject)=>{
    const req = request({hostname:options.host,port,path,method:body?'POST':'GET',
      headers:{Host:new URL(origin).host,'X-TV-Probe-Key':key,...headers}},res=>{
      const chunks = [];
      res.on('data',v=>chunks.push(v));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));
      res.on('error',reject);
    });
    req.on('error',reject);
    req.end(body);
  });
}

test('stage requires explicit initialization, retains exclusive lock and migrates once',async t=>{
  const root = fixture(t);
  assert.throws(()=>openStage(root));
  const db = openStage(root,{fresh:true});
  try {
    assert.equal(await db.prepare('PRAGMA journal_mode').first('journal_mode'),'delete');
    assert.equal(await db.prepare('PRAGMA synchronous').first('synchronous'),2);
    assert.equal(await db.prepare('PRAGMA foreign_keys').first('foreign_keys'),1);
    assert.equal(statSync(join(stageDirectory(root),filename)).mode & 0o777,0o600);
    assert.throws(()=>openStage(root,{fresh:true}));
    const other = spawnSync(process.execPath,['--input-type=module','-e',`
      import {openStage} from './server/storage.mjs';
      try {openStage(process.argv[1]); process.exitCode=2}
      catch(e) {if(!/locked|busy/i.test(e.message))throw e}
    `,root],{timeout:8000});
    assert.equal(other.status,0);
    await db.exec("INSERT INTO users(id) VALUES('kept')");
  } finally { db.close(); }
  const next = openStage(root,{upgrade:true});
  try {
    assert.equal(await next.prepare('SELECT count(*) n FROM stage_migrations').first('n'),8);
    assert.equal(await next.prepare('SELECT id FROM users').first('id'),'kept');
  } finally { next.close(); }
});

test('rejects unknown DB, symlinks, migration drift and missing reserve trigger',async t=>{
  const alias = join(fixture(t),'alias');
  symlinkSync(fixture(t),alias);
  assert.throws(()=>openStage(alias,{fresh:true}),/Unsafe/);
  for (const sql of ['PRAGMA application_id=1', "UPDATE stage_migrations SET sha256='wrong' WHERE seq=1",
    'DROP TRIGGER mixmedia_reserve']) {
    const root = fixture(t);
    const db = openStage(root,{fresh:true});
    await db.exec(sql);
    db.close();
    assert.throws(()=>openStage(root,{upgrade:true}),/Wrong database|mismatch/);
  }
  const root = fixture(t);
  openStage(root,{fresh:true}).close();
  symlinkSync(join(stageDirectory(root),filename),join(stageDirectory(root),filename+'-journal'));
  assert.throws(()=>openStage(root),/Unsafe/);
});

test('failed upgrade rolls back schema and migration ledger together',async t=>{
  const root = fixture(t);
  openStage(root,{fresh:true}).close();
  const path = join(stageDirectory(root),filename);
  const old = new DatabaseSync(path);
  try {
    // Reconstruct the actual initial stage journal with only its baseline.
    const objects = old.prepare("SELECT type,name FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name!='stage_migrations'").all();
    old.exec('PRAGMA foreign_keys=OFF');
    for (const {type,name} of objects) old.exec('DROP '+type+' '+name);
    old.exec(readFileSync('tests/legacy-schema.sql','utf8'));
    old.exec(`DELETE FROM stage_migrations WHERE seq>0;
      INSERT INTO users(id) VALUES('fixture');
      INSERT INTO orders(id,user_id,amount_kopecks,provider_payment_id)
        VALUES('a','fixture',2900,'same'),('b','fixture',2900,'same')`);
  } finally { old.close(); }
  assert.throws(()=>openStage(root),/Offline migration/);
  assert.throws(()=>openStage(root,{upgrade:true}),/UNIQUE/);
  const check = new DatabaseSync(path);
  try {
    assert.equal(check.prepare('SELECT count(*) n FROM stage_migrations').get().n,1);
    assert.equal(check.prepare('PRAGMA table_info(orders)').all().some(r=>r.name==='photo_count'),false);
    assert.equal(check.prepare('SELECT count(*) n FROM orders').get().n,2);
    check.exec("UPDATE orders SET provider_payment_id='other' WHERE id='b'");
  } finally { check.close(); }
  openStage(root,{upgrade:true}).close();
});

test('encrypted offline copy restores only into a new directory and rejects tampering',async t=>{
  const root = fixture(t), dest = fixture(t), archive = join(root,'copy.enc');
  const db = openStage(root,{fresh:true});
  await db.exec("INSERT INTO users(id) VALUES('private-synthetic-record')");
  db.close();
  await saveStage(root,archive,key);
  const data = readFileSync(archive);
  assert.equal(data.includes('private-synthetic-record'),false);
  assert.equal(statSync(archive).mode & 0o777,0o600);
  await assert.rejects(saveStage(root,archive,key),/EEXIST/);
  await assert.rejects(restoreStage(dest,archive,'ef'.repeat(32)));
  assert.equal(existsSync(stageDirectory(dest)),false);
  await restoreStage(dest,archive,key);
  await assert.rejects(restoreStage(dest,archive,key),/EEXIST/);
  const restored = openStage(dest);
  try { assert.equal(await restored.prepare('SELECT id FROM users').first('id'),'private-synthetic-record'); }
  finally { restored.close(); }
  data[100] ^= 1;
  writeFileSync(archive,data);
  const empty = fixture(t);
  await assert.rejects(restoreStage(empty,archive,key));
  assert.deepEqual(readdirSync(empty),[]);
});

test('stage serves the full catalog, denies private paths and keeps checkout closed', async t=>{
  const root = fixture(t);
  await assert.rejects(startStage({...options,root,key:'',fresh:true}));
  const service = await startStage({...options,root,fresh:true});
  const get = (path,headers)=>send(service.port,path,{headers});
  try {
    assert.equal((await get('/',{'X-TV-Probe-Key':'invalid'})).status,403);
    assert.equal((await get('/api/health',{'X-TV-Probe-Key':''})).status,200);
    assert.equal((await get('/',{Host:'example.invalid','X-Forwarded-Host':new URL(origin).host})).status,421);
    assert.equal((await get('/',{Origin:'https://trendvideo-ai.ru'})).status,403);
    const config = await get('/api/checkout-config',{Origin:origin});
    assert.deepEqual(JSON.parse(config.body),{test:true,available:false});
    assert.equal(config.headers['access-control-allow-origin'],origin);
    assert.equal((await send(service.port,'/api/create-order',{body:'{}'})).status,503);
    for (const path of readdirSync('public',{recursive:true})) {
      if (!statSync(join('public',path)).isFile()) continue;
      const response = await get('/'+path);
      assert.equal(response.status,200,path);
      assert.equal(response.headers['cache-control'],'no-store',path);
    }
    for (const path of ['/.git/config','/.env','/data/trendvideo-stage/stage.sqlite','/server/main.mjs',
      '/tests/legacy-schema.sql','/amvera.yaml','/backup.enc','/src/index.js','/design%2f..%2f.env']) {
      assert.equal((await get(path)).status,404,path);
    }
    assert.equal(await service.tick(),true);
  } finally { await Promise.all([service.close(),service.close()]); }
  assert.equal(await service.tick(),false);
  const next = await startStage({...options,root});
  await next.close();
});

test('two maximum JPEG data URLs and JSON fit, oversized individual image is rejected',async t=>{
  const service = await startStage({...options,root:fixture(t),fresh:true});
  const prefix = 'data:image/jpeg;base64,';
  const image = prefix+'A'.repeat(4_999_999-prefix.length);
  const validate = images=>send(service.port,'/api/validate-generation',{
    headers:{'Content-Type':'application/json',Origin:origin},
    body:JSON.stringify({mode:'custom',duration:15,resolution:'720p',images,prompt:'я'.repeat(5000)})
  });
  try {
    const result = await validate([image,image]);
    assert.equal(result.status,200);
    assert.equal(JSON.parse(result.body).imageCount,2);
    assert.equal((await validate([image+'AAAA',image])).status,400);
  } finally { await service.close(); }
});

test('drain includes follow-up waitUntil work registered by a disconnected handler',async()=>{
  const tasks = trackTasks();
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  let finished = false;
  tasks.track(first.promise.then(()=>tasks.waitUntil(second.promise)));
  const draining = tasks.drain().then(()=>{finished=true;});
  first.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(finished,false);
  second.resolve();
  await draining;
  assert.equal(finished,true);
});

test('process death inside mocked createTask leaves submitting locked after restart',async t=>{
  const root = fixture(t);
  const db = openStage(root,{fresh:true});
  await db.exec(`INSERT INTO users(id) VALUES('u');
    INSERT INTO orders(id,user_id,amount_kopecks,status,video_mode,duration,resolution,prompt,payment_provider)
      VALUES('o','u',2900,'paid','standard',5,'480p','fixture','robokassa')`);
  await db.prepare(`INSERT INTO order_access_tokens(id,order_id,token_hash,expires_at)
    VALUES('t','o',?,unixepoch()+3600)`).bind(createHash('sha256').update('synthetic').digest('hex')).run();
  db.close();
  const body = {orderId:'o',accessToken:'synthetic',images:['data:image/png;base64,AA==']};
  const bindings = {PAID_GENERATION_ENABLED:'true',MIXMEDIA_API_KEY:'synthetic',
    MM_QUEUE_KEY:key,MIXMEDIA_WEBHOOK_SECRET:'whsec_mock'};
  const url = 'https://trendvideo-ai.ru/api/start-generation';
  const child = spawnSync(process.execPath,['--input-type=module','-e',`
    import {openStage} from './server/storage.mjs';
    import worker from './src/index.js';
    globalThis.fetch = async (url,init) => {
      if (url.endsWith('/files/upload')) return Response.json({url:'https://example.invalid/mock'});
      if (url.endsWith('/jobs/createTask') && init.headers['Idempotency-Key']) process.kill(process.pid,'SIGKILL');
      throw Error('Unexpected request');
    };
    const env = {...${JSON.stringify(bindings)},DB:openStage(process.argv[1])};
    const req = new Request('${url}',{method:'POST',body:process.argv[2]});
    await worker.fetch(req,env,{waitUntil(){}});
  `,root,JSON.stringify(body)],{timeout:8000});
  assert.equal(child.signal,'SIGKILL');
  const DB = openStage(root);
  const original = globalThis.fetch;
  let outbound = 0;
  globalThis.fetch = async()=>{outbound++;throw Error('Network forbidden');};
  try {
    const env = {...bindings,DB};
    await worker.scheduled({scheduledTime:Date.now()},env);
    const response = await worker.fetch(new Request(url,{method:'POST',body:JSON.stringify(body)}),env,trackTasks());
    assert.equal((await response.json()).status,'START_PENDING');
    assert.equal(outbound,0);
    assert.deepEqual(await DB.prepare('SELECT status,generation_phase,generation_task_id FROM orders').first(),
      {status:'generating',generation_phase:'submitting',generation_task_id:null});
    assert.equal(await DB.prepare('SELECT count(*) n FROM mm_parts').first('n'),0);
    assert.equal(await DB.prepare('SELECT count(*) n FROM mixmedia_holds WHERE settled_at IS NULL').first('n'),1);
  } finally { globalThis.fetch = original; DB.close(); }
});
