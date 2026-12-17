import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync,writeFileSync } from 'node:fs';
import { randomBytes,createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { testPool,testSchema } from './postgres-harness.mjs';
import { database,managedConfig,transaction } from '../postgres/database.mjs';
import { migrate,verify } from '../postgres/migrate.mjs';
import { backup,restore,convertD1 } from '../postgres/archive.mjs';
import { openStage,stageDirectory,filename } from '../server/storage.mjs';
import { startStage,trackTasks } from '../server/stage.mjs';
import { photos,options } from '../server/stage-check.mjs';
import worker from '../src/index.js';

const secret=()=>randomBytes(32).toString('hex');
function local(t) {
  const root=mkdtempSync(join(tmpdir(),'tv-pg-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
async function fresh(t) {
  const schema=testSchema(),pool=testPool(schema);
  t.after(async()=>{
    try {await pool.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');}
    finally {await pool.end();}
  });
  await migrate(pool,{schema});
  await verify(pool);
  return {schema,pool,db:database(pool)};
}
const seed=`INSERT INTO users(id) VALUES('u');
 INSERT INTO orders(id,user_id,amount_kopecks,status,video_mode,duration,resolution,prompt,payment_provider)
 VALUES('o','u',2900,'paid','standard',5,'480p','fixture','robokassa')`;

test('connection pins private IP with certificate name verification and rejects mixed DNS',async()=>{
  const env={TV_PG_HOST:'db.internal',TV_PG_DATABASE:'tv',TV_PG_USER:'tv_runtime',
    TV_PG_PASSWORD:secret(),TV_PG_CA:'-----BEGIN CERTIFICATE-----'};
  const resolve=async()=>[{address:'10.0.0.1'}];
  const config=await managedConfig(env,resolve);
  assert.equal(config.ssl.rejectUnauthorized,true);
  assert.equal(config.ssl.servername,'db.internal');
  assert.equal(config.host,'10.0.0.1');
  for(const address of ['127.0.0.1','169.254.169.254','203.0.113.1','::1'])
    await assert.rejects(managedConfig(env,async()=>[...await resolve(),{address}]));
  await assert.rejects(managedConfig({...env,TV_PG_CA:''},resolve));
});

test('migration ledger, reruns, concurrent migration, disabled trigger and drift',async t=>{
  const {schema,pool}=await fresh(t);
  await Promise.all([migrate(pool,{schema}),migrate(pool,{schema})]);
  assert.equal((await pool.query('SELECT count(*) n FROM tv_migrations')).rows[0].n,8);
  await pool.query('ALTER TABLE orders DISABLE TRIGGER mixmedia_reserve');
  await assert.rejects(verify(pool),/safeguards/);
  await pool.query("ALTER TABLE orders ENABLE TRIGGER mixmedia_reserve; UPDATE tv_migrations SET sha256='wrong' WHERE seq=4");
  await assert.rejects(migrate(pool,{schema}),/mismatch/);
});

test('different clients cannot overbook an account, rollback returns capacity',async t=>{
  const {pool}=await fresh(t);
  await pool.query("INSERT INTO users(id) VALUES('u'); UPDATE mixmedia_state SET balance_u=580,buffer_u=0,observed_at=unixepoch()");
  const insert=`INSERT INTO orders(id,user_id,amount_kopecks,payment_provider,duration,resolution)
    VALUES($1,'u',2900,'robokassa',5,'480p')`;
  await assert.rejects(transaction(pool,async c=>{await c.query(insert,['aborted']);throw Error('rollback');}),/rollback/);
  const responses=await Promise.allSettled(Array.from({length:32},(_,i)=>pool.query(insert,[String(i)])));
  assert.equal(responses.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(responses.filter(r=>r.reason?.message==='MIXMEDIA_UNAVAILABLE').length,31);
  assert.equal((await pool.query('SELECT held_u FROM mixmedia_budget')).rows[0].held_u,580);
  assert.equal((await pool.query('SELECT count(*) n FROM orders')).rows[0].n,1);
});

test('independent encrypted snapshot restores only into a pristine schema, rollback on tamper',async t=>{
  const root=local(t),path=join(root,'backup.pgbak'),key=secret();
  const {pool}=await fresh(t), target=await fresh(t);
  await pool.query(seed);
  await pool.query("UPDATE orders SET status='generating',generation_task_id='synthetic-task'; UPDATE orders SET status='completed'");
  await backup(pool,path,key);
  const bytes=readFileSync(path);
  assert.equal(bytes.includes('synthetic-task'),false);
  await assert.rejects(backup(pool,path,key),/EEXIST/);
  await assert.rejects(restore(target.pool,path,secret()));
  const bad=join(root,'bad.pgbak');
  bytes[bytes.length-1]^=1;
  writeFileSync(bad,bytes);
  await assert.rejects(restore(target.pool,bad,key));
  assert.equal(await target.db.prepare('SELECT count(*) n FROM orders').first('n'),0);
  await verify(target.pool);
  const counts=await restore(target.pool,path,key);
  assert.equal(counts.mm_tasks,1);
  assert.equal(counts.monitor_events,1);
  assert.equal(await target.db.prepare('SELECT status FROM orders').first('status'),'completed');
  await assert.rejects(restore(target.pool,path,key),/Nonempty/);
});

test('offline D1 fixture imports wallet, order, legacy dates and holds with no new side effects',async t=>{
  const root=local(t),path=join(root,'d1.pgbak'),key=secret();
  const source=openStage(root,{fresh:true});
  await source.exec(seed+`;INSERT INTO balances(user_id,amount_kopecks) VALUES('u',120);
    INSERT INTO order_access_tokens(id,order_id,token_hash,expires_at) VALUES('t','o','synthetic',unixepoch()+5000)`);
  source.close();
  await convertD1(join(stageDirectory(root),filename),path,key);
  const {pool,db}=await fresh(t);
  const counts=await restore(pool,path,key);
  assert.equal(counts.mixmedia_holds,1);
  assert.equal(counts.monitor_events,0);
  assert.equal(await db.prepare('SELECT amount_kopecks FROM balances').first('amount_kopecks'),120);
  assert.equal(await db.prepare('SELECT count(*) n FROM order_access_tokens WHERE tv_epoch(expires_at)>unixepoch()').first('n'),1);
  assert.equal(await db.prepare('SELECT balance_u FROM mixmedia_state').first('balance_u'),null);
});

test('SIGKILL during mocked submission leaves the persisted claim locked across processes',async t=>{
  const {pool,schema,db}=await fresh(t);
  await pool.query(seed);
  await pool.query("INSERT INTO order_access_tokens(id,order_id,token_hash,expires_at) VALUES('t','o',$1,unixepoch()+3600)",
    [createHash('sha256').update('synthetic').digest('hex')]);
  const body=JSON.stringify({orderId:'o',accessToken:'synthetic',images:['data:image/png;base64,AA==']});
  const settings={PAID_GENERATION_ENABLED:'true',MIXMEDIA_API_KEY:'synthetic',
    MM_QUEUE_KEY:'ab'.repeat(32),MIXMEDIA_WEBHOOK_SECRET:'whsec_mock'};
  const url='https://trendvideo-ai.ru/api/start-generation';
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {testPool} from './tests/postgres-harness.mjs';
    import {database} from './postgres/database.mjs';
    import worker from './src/index.js';
    globalThis.fetch=async (url,init)=>{
      if(url.endsWith('/files/upload')) return Response.json({url:'https://example.invalid/mock'});
      if(url.endsWith('/jobs/createTask') && init.headers['Idempotency-Key']) process.kill(process.pid,'SIGKILL');
      throw Error('Unexpected request');
    };
    const env={...${JSON.stringify(settings)},DB:database(testPool(process.argv[1]))};
    await worker.fetch(new Request('${url}',{method:'POST',body:process.argv[2]}),env,{waitUntil(){}});
  `,schema,body],{timeout:12000});
  assert.equal(child.signal,'SIGKILL');
  const original=globalThis.fetch;
  let outbound=0;
  globalThis.fetch=async()=>{outbound++;throw Error('Network forbidden');};
  try {
    const env={...settings,DB:db};
    await worker.scheduled({scheduledTime:Date.now()},env);
    const response=await worker.fetch(new Request(url,{method:'POST',body}),env,trackTasks());
    assert.equal((await response.json()).status,'START_PENDING');
    assert.equal(outbound,0);
    assert.deepEqual(await db.prepare('SELECT status,generation_phase,generation_task_id FROM orders').first(),
      {status:'generating',generation_phase:'submitting',generation_task_id:null});
    assert.equal(await db.prepare('SELECT count(*) n FROM mm_parts').first('n'),0);
    assert.equal(await db.prepare('SELECT count(*) n FROM mixmedia_holds WHERE settled_at IS NULL').first('n'),1);
  } finally {globalThis.fetch=original;}
});

test('lost connection rolls back an unfinished invoice, consent and reserve',async t=>{
  const {pool,db}=await fresh(t);
  await pool.query("INSERT INTO users(id) VALUES('u'); UPDATE mixmedia_state SET balance_u=580,buffer_u=0,observed_at=unixepoch()");
  const other=await pool.connect();
  other.on('error',()=>{});
  try {
    await other.query('BEGIN');
    await other.query(`INSERT INTO orders(id,user_id,amount_kopecks,payment_provider,duration,resolution)
      VALUES('x','u',2900,'robokassa',5,'480p');
      INSERT INTO order_consents VALUES('x',repeat('x',122),'video_order',unixepoch(),1,1)`);
    const pid=(await other.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    assert.equal((await pool.query('SELECT pg_terminate_backend($1,5000) AS ok',[pid])).rows[0].ok,true);
    for(const table of ['orders','mixmedia_holds','order_consents'])
      assert.equal(await db.prepare('SELECT count(*) n FROM '+table).first('n'),0);
  } finally {other.release(true);}
});

test('real HTTP boundary and PostgreSQL keep the stage closed and accept both maximum photos',async t=>{
  const {schema}=await fresh(t);
  const key=secret(),origin='https://stage.invalid';
  const service=await startStage({root:local(t),database:database(testPool(schema)),origin,key,host:'127.0.0.1',port:0});
  function send(path,auth=true,body) {
    return new Promise((ok,fail)=>{
      const headers={Host:'stage.invalid',Origin:origin,...(auth?{'X-TV-Probe-Key':key}:{})};
      if(body) headers['Content-Type']='application/json';
      const req=request({host:'127.0.0.1',port:service.port,path,headers,method:body?'POST':'GET'},res=>{
        let text='';
        res.on('data',d=>text+=d);
        res.on('end',()=>ok({status:res.statusCode,text,cache:res.headers['cache-control']}));
        res.on('error',fail);
      });
      req.on('error',fail);
      req.end(body);
    });
  }
  try {
    assert.equal((await send('/',false)).status,403);
    assert.equal((await send('/')).cache,'no-store');
    assert.equal((await send('/postgres/database.mjs')).status,404);
    assert.equal((await send('/package-lock.json')).status,404);
    assert.deepEqual(JSON.parse((await send('/api/checkout-config')).text),{test:true,available:false});
    const result=await send('/api/validate-generation',true,JSON.stringify({...options,images:photos()}));
    assert.equal(result.status,200);
    assert.equal(JSON.parse(result.text).imageCount,2);
    assert.equal(await service.tick(),true);
  } finally {await service.close();}
});

test('application grants let triggers run without migration, archive or wallet write privileges',async t=>{
  const {pool,schema}=await fresh(t);
  const role='runner_'+schema;
  const grants=readFileSync(new URL('../postgres/grants.sql',import.meta.url),'utf8')
    .replaceAll('trendvideo',schema).replaceAll('tv_runtime',role);
  await pool.query('CREATE ROLE '+role+' NOLOGIN');
  const client=await pool.connect();
  try {
    await client.query(grants);
    await client.query('SET ROLE '+role);
    await verify(client);
    await client.query("UPDATE mixmedia_state SET balance_u=580,buffer_u=0,observed_at=unixepoch()");
    await client.query(seed.replace("'paid'","'created'"));
    await client.query("UPDATE orders SET status='paid'; UPDATE orders SET status='generating',generation_task_id='synthetic'; UPDATE orders SET status='completed'");
    assert.equal((await client.query('SELECT count(*) n FROM monitor_events')).rows[0].n,2);
    for(const sql of ['DELETE FROM tv_migrations','DELETE FROM orders','UPDATE balances SET amount_kopecks=0',
      'ALTER TABLE orders DISABLE TRIGGER USER'])
      await assert.rejects(client.query(sql),{code:'42501'});
  } finally {
    await client.query('ROLLBACK; RESET ROLE; DROP OWNED BY '+role+'; DROP ROLE '+role);
    client.release();
  }
});

test('drop of a unique payment index blocks startup, even with an unchanged ledger',async t=>{
  const {pool}=await fresh(t);
  await pool.query('DROP INDEX orders_distinct_invoice');
  await assert.rejects(verify(pool),/safeguards/);
});

test('schema mismatch, truncation and stale transaction snapshots fail closed',async t=>{
  const {pool}=await fresh(t);
  await pool.query("INSERT INTO users(id) VALUES('u'); UPDATE mixmedia_state SET balance_u=580,buffer_u=0,observed_at=unixepoch()");
  await assert.rejects(transaction(pool,c=>c.query(`INSERT INTO orders(id,user_id,amount_kopecks,payment_provider,duration,resolution)
    VALUES('x','u',2900,'robokassa',5,'480p')`),'REPEATABLE READ'),/MIXMEDIA_UNAVAILABLE/);
  const target=await fresh(t), path=join(local(t),'truncated.pgbak'),key=secret();
  await backup(pool,path,key);
  writeFileSync(path,readFileSync(path).subarray(0,-12));
  await assert.rejects(restore(target.pool,path,key),/Truncated/);
  assert.equal(await target.db.prepare('SELECT count(*) n FROM users').first('n'),0);
  await verify(target.pool);
});

test('restoring an encrypted photo queue preserves ciphertext and the irreversible boundary',async t=>{
  const {pool,db}=await fresh(t),target=await fresh(t);
  const {enqueue,loadPayload}=await import('../src/jobs.mjs');
  await pool.query(seed);
  const claim=db.prepare("UPDATE orders SET status='generating',generation_attempt_id='try',generation_phase='preparing' WHERE id='o' AND status='paid' RETURNING id");
  const env={DB:db,MM_QUEUE_KEY:secret()};
  const payload={images:photos(),prompt:'synthetic'};
  assert.equal(await enqueue(env,claim,'o','try',payload),true);
  const key=secret(), path=join(local(t),'queue.pgbak');
  await backup(pool,path,key);
  const counts=await restore(target.pool,path,key);
  assert.ok(counts.mm_parts>1);
  assert.equal(counts.mm_queue,1);
  await assert.rejects(loadPayload({DB:target.db,MM_QUEUE_KEY:secret()},'try'));
  const restored=await loadPayload({...env,DB:target.db},'try');
  assert.equal(restored.images.length,2);
  for (let i=0;i<2;i++) assert.ok(restored.images[i]===payload.images[i]);
  await target.pool.query("UPDATE orders SET generation_phase='submitting',submission_started_at=datetime('now')");
  assert.equal(await target.db.prepare('SELECT count(*) n FROM mm_parts').first('n'),0);
  assert.equal(await target.db.prepare('SELECT count(*) n FROM mm_queue').first('n'),0);
});

test('restricted role over HTTP: signed checkout, concurrent callbacks, two full photos, restart and replay',async t=>{
  const {createHttpBoundary}=await import('../server/http-boundary.mjs');
  const {once}=await import('node:events');
  const {schema,pool}=await fresh(t);
  const role='runner_'+schema;
  await pool.query('CREATE ROLE '+role+' NOLOGIN');
  await pool.query(readFileSync(new URL('../postgres/grants.sql',import.meta.url),'utf8')
    .replaceAll('trendvideo',schema).replaceAll('tv_runtime',role));
  const open=()=>{
    const restricted=testPool(schema);
    restricted.options.options+=' -c role='+role;
    return database(restricted);
  };
  const origin='https://stage.invalid',tasks=trackTasks();
  const env={DB:open(),STAGE_ORIGIN:origin,ROBOKASSA_MODE:'live',ROBOKASSA_MERCHANT_LOGIN:'synthetic',
    ROBOKASSA_PASSWORD_1:secret(),ROBOKASSA_PASSWORD_2:secret(),PAID_GENERATION_ENABLED:'true',
    MIXMEDIA_API_KEY:secret(),MM_QUEUE_KEY:secret(),MIXMEDIA_WEBHOOK_SECRET:'whsec_'+secret(),
    MIXMEDIA_MONITOR_ENABLED:'true',MIXMEDIA_USD_RUB:'100',MIXMEDIA_BUFFER_RUB:'100'};
  const server=createHttpBoundary(r=>worker.fetch(r,env,tasks),{origin});
  const original=globalThis.fetch;
  let uploads=0,creates=0,unexpected=0;
  globalThis.fetch=async (input,init)=>{
    const req=new Request(input,init),url=new URL(req.url);
    if(url.origin==='https://mixmedia.tech') {
      if(url.pathname==='/api/v1/user/balance') return Response.json({code:200,data:{balance:'100',balanceRub:'10000',currency:'USD'}});
      if(url.pathname==='/api/v1/files/upload'){
        assert.ok((await req.arrayBuffer()).byteLength>=3749982);
        return Response.json({url:'https://example.invalid/photo'+(++uploads)});
      }
      if(url.pathname==='/api/v1/jobs/createTask'){
        assert.ok(req.headers.get('Idempotency-Key'));
        assert.equal((await req.json()).input.image_urls.length,2);
        creates++;
        return Response.json({data:{taskId:'synthetic-task'}});
      }
    }
    unexpected++;throw Error('Network forbidden');
  };
  const send=(path,body,cookie)=>new Promise((resolve,reject)=>{
    const headers={Host:'stage.invalid',Origin:origin};
    if(cookie) headers.Cookie=cookie;
    if(body) headers['Content-Type']=typeof body==='string'?'application/x-www-form-urlencoded':'application/json';
    const req=request({host:'127.0.0.1',port:server.address().port,path:'/api/'+path,headers,method:body?'POST':'GET'},res=>{
      let text='';
      res.on('data',d=>text+=d);
      res.on('end',()=>resolve({status:res.statusCode,text,headers:res.headers}));
      res.on('error',reject);
    });
    req.on('error',reject);
    req.end(typeof body==='string'?body:JSON.stringify(body));
  });
  try {
    assert.equal(await env.DB.prepare('SELECT current_user AS name').first('name'),role);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    await worker.scheduled({scheduledTime:Date.now()},env);
    const consentVersion=['oferta','privacy','consent'].map(n=>{
      const file=readFileSync('public/'+n+'.html');
      return createHash('sha1').update('blob '+file.length+'\0').update(file).digest('hex');
    }).join(':');
    const order=await send('create-order',{...options,consentVersion,personalDataConsentAccepted:true,
      consentAccepted:true,expectedPriceRubles:269,imageCount:2,email:'stage@example.invalid',recovery:true,
      expectedTest:false,confirmLive:true,checkoutId:crypto.randomUUID()});
    assert.equal(order.status,200);
    const cookie=order.headers['set-cookie'][0].split(';')[0];
    const {orderId,paymentUrl}=JSON.parse(order.text);
    const InvId=new URL(paymentUrl).searchParams.get('InvId');
    const OutSum='269.00';
    const SignatureValue=createHash('md5').update([OutSum,InvId,env.ROBOKASSA_PASSWORD_2].join(':')).digest('hex');
    const notify=()=>send('robokassa-result',new URLSearchParams({InvId,OutSum,SignatureValue}).toString());
    const results=await Promise.all(Array.from({length:4},notify));
    assert.ok(results.every(r=>r.status===200 && r.text==='OK'+InvId));
    assert.equal(await env.DB.prepare('SELECT count(*) n FROM payment_events').first('n'),1);
    assert.equal(await env.DB.prepare('SELECT count(*) n FROM monitor_events').first('n'),1);
    const start=await send('start-generation',{orderId,images:photos()},cookie);
    assert.equal(JSON.parse(start.text).requestId,'synthetic-task');
    await tasks.drain();
    await env.DB.close();
    env.DB=open();
    const replay=await send('start-generation',{orderId},cookie);
    assert.equal(JSON.parse(replay.text).requestId,'synthetic-task');
    assert.equal(JSON.parse((await send('order?id='+orderId,undefined,cookie)).text).status,'generating');
    assert.deepEqual([uploads,creates,unexpected],[2,1,0]);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    await tasks.drain();
    globalThis.fetch=original;
    await env.DB.close();
    await pool.query('DROP OWNED BY '+role+'; DROP ROLE '+role);
  }
});
