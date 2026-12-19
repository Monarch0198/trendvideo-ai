// Only called by pg-private.sh against the disposable local cluster.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { probeTLS } from '../postgres/preflight.mjs';
import { managedConfig, poolFor } from '../postgres/database.mjs';
import { provision } from '../postgres/provision.mjs';
import { checkRuntime } from '../postgres/runtime-check.mjs';
import { backup, restore } from '../postgres/archive.mjs';

const root=process.argv[2];
assert.equal(readFileSync(join(root,'data/.synthetic'),'utf8'),'');
const ca=readFileSync(join(root,'tls.crt'),'utf8');
const env={TV_PG_HOST:'run-tvdb',TV_PG_CA:ca,TV_PG_DATABASE:'trendvideo'};
const resolve=async()=>[{address:'10.0.0.1'}];
const config=await managedConfig({...env,TV_PG_USER:'tv_runtime',
  TV_PG_PASSWORD:process.env.TV_RUNTIME_PASS},resolve);
Object.assign(config,{host:'127.0.0.1',port:57141});
const runtime=poolFor(config);
const owner=poolFor({...config,user:'tv_owner',password:process.env.TV_OWNER_PASS});
const reader=poolFor({...config,user:'tv_backup',password:process.env.TV_BACKUP_PASS});
async function refused(overrides,code) {
  const pool=poolFor({...config,...overrides});
  try { await assert.rejects(pool.query('SELECT 1'),{code}); }
  finally {await pool.end();}
}
try {
  if(process.argv[3]==='restart') {
    await checkRuntime(runtime);
    assert.equal((await runtime.query('SELECT count(*) n FROM users')).rows[0].n,128);
    console.log('PASS crash recovery');
  } else {
    console.log(await probeTLS(env,{resolve,dial:()=>connect(57141,'127.0.0.1')}));
    await refused({ssl:false},'28000');
    await refused({ssl:{...config.ssl,servername:'other.invalid'}},'ERR_TLS_CERT_ALTNAME_INVALID');
    await refused({password:'invalid'},'28P01');
    await refused({user:'postgres'},'28000');
    await provision(owner);
    await provision(owner);
    await checkRuntime(runtime);
    await assert.rejects(checkRuntime(owner));
    await assert.rejects(checkRuntime(reader));
    await assert.rejects(runtime.query('DELETE FROM tv_migrations'),{code:'42501'});
    await assert.rejects(reader.query('DELETE FROM users'),{code:'42501'});
    const t=performance.now();
    await Promise.all(Array.from({length:128},(_,i)=>runtime.query('INSERT INTO users(id) VALUES ($1)',['fixture-'+i])));
    console.log('128 commits ms',Math.round(performance.now()-t));
    const key=randomBytes(32).toString('hex'), file=join(root,'backup.pgbak');
    // A real, separately committed transaction after the snapshot is fixed,
    // before the users cursor opens. The restored archive must exclude it.
    let inserted=false;
    const concurrent={async connect(){
      const client=await reader.connect();
      return {
        async query(sql,...values){
          if(sql==='DECLARE tv_rows NO SCROLL CURSOR FOR SELECT * FROM users'){
            await runtime.query("INSERT INTO users(id) VALUES ('late-commit')");
            inserted=true;
          }
          return client.query(sql,...values);
        },
        release:discard=>client.release(discard)
      };
    }};
    await backup(concurrent,file,key);
    assert.ok(inserted);
    assert.equal((await reader.query('SELECT count(*) n FROM users')).rows[0].n,129);
    await owner.query('DELETE FROM users');
    await assert.rejects(restore(owner,file,'0'.repeat(64)));
    assert.equal((await restore(owner,file,key)).users,128);
    assert.equal((await reader.query("SELECT id FROM users WHERE id='late-commit'")).rowCount,0);
    console.log('PASS concurrent commit excluded from snapshot');
    console.log('PASS private TLS, SCRAM, grants, concurrent writes, encrypted restore',
      (await owner.query('SELECT version,cipher,pg_database_size(current_database()) AS bytes FROM pg_stat_ssl WHERE pid=pg_backend_pid()')).rows[0]);
  }
} finally { await Promise.all([owner.end(),reader.end(),runtime.end()]); }
