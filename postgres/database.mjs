import pg from 'pg';
import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { epochSeconds } from '../src/sql-time.mjs';

export function privateAddress(ip) {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

// Pin the resolved address and verify the original DNS name against the
// operator-supplied CA. No connection string overrides or public fallback.
export async function managedConfig(env=process.env,resolve=lookup) {
  const {TV_PG_HOST:name, TV_PG_DATABASE:database, TV_PG_USER:user,
    TV_PG_PASSWORD:password, TV_PG_CA:ca}=env;
  if (!/^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/.test(name||'') || isIPv4(name) ||
      ![database,user].every(v=>/^[a-zA-Z][a-zA-Z0-9_]{0,62}$/.test(v||'')) ||
      !password || !ca?.includes('-----BEGIN CERTIFICATE-----')) throw Error('Invalid internal database configuration');
  const records=await resolve(name,{all:true,family:4});
  if (!records.length || !records.every(r=>privateAddress(r.address))) throw Error('Private database required');
  return {host:records[0].address,port:5432,database,user,password,
    ssl:{ca,servername:name,rejectUnauthorized:true,minVersion:'TLSv1.2'}};
}

function safeInteger(text) {
  const n=Number(text);
  if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(n)) throw RangeError('Unsafe database integer');
  return n;
}
export function poolFor(config,schema='trendvideo') {
  if (!/^(trendvideo|tv_test_[a-f0-9]{24})$/.test(schema)) throw Error('Invalid schema');
  const pool=new pg.Pool({...config, max:8,connectionTimeoutMillis:10000,idleTimeoutMillis:20000,
    options:'-c search_path='+schema+',pg_temp -c timezone=UTC -c statement_timeout=30000 -c lock_timeout=8000 -c idle_in_transaction_session_timeout=30000',
    types:{getTypeParser(oid,format) {
      return (oid===20 || oid===1700) && format!=='binary' ? safeInteger : pg.types.getTypeParser(oid,format);
    }}});
  pool.on('error',()=>console.error('Database connection closed'));
  return pool;
}

// This is the application's fixed SQL vocabulary. No user values ever
// enter this transform; all bind parameters use the extended query protocol.
export function postgresSQL(sql) {
  for (const column of ['expires_at','a.expires_at','updated_at','submission_started_at','generation_started_at'])
    sql=sql.replaceAll(epochSeconds(column),'tv_epoch('+column+')');
  if (/^\s*INSERT OR IGNORE INTO (payment_events|monitor_events)\b/i.test(sql))
    sql=sql.trim().replace(/^INSERT OR IGNORE/i,'INSERT')+' ON CONFLICT DO NOTHING';
  sql=sql.replace('INSERT OR ABORT INTO orders','INSERT INTO orders')
    .replace('retry_band IS NOT ?', 'retry_band IS DISTINCT FROM ?')
    .replace('max(until_s,excluded.until_s)','greatest(mm_pause.until_s,excluded.until_s)')
    .replace('trim(technical_ticket, char(9,10,11,12,13,32,160))',
      'btrim(technical_ticket,chr(9)||chr(10)||chr(11)||chr(12)||chr(13)||chr(32)||chr(160))')
    .replace('CASE WHEN ? IS NULL','CASE WHEN ?::text IS NULL')
    .replace('t.next_check,t.rowid LIMIT 20','t.next_check,t.task LIMIT 20 FOR UPDATE OF t SKIP LOCKED')
    .replace('ORDER BY due,rowid','ORDER BY due,attempt')
    .replace('DESC,at_s,event_key LIMIT 1','DESC,at_s,event_key LIMIT 1 FOR UPDATE SKIP LOCKED');
  let i=0;
  return sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\?/g,token=>token==='?'?'$'+(++i):token);
}

export async function transaction(pool,work,mode='READ COMMITTED') {
  const client=await pool.connect();
  let discard=false;
  try {
    await client.query('BEGIN ISOLATION LEVEL '+mode);
    const result=await work(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { discard=true; }
    throw e; // Never replay a possibly committed payment or provider claim.
  } finally { client.release(discard); }
}

export function database(pool) {
  const statements=new WeakMap();
  function prepare(sql,values=[]) {
    const s=Object.freeze({
      bind:(...values)=>prepare(sql,values),
      async first(field) {
        const row=(await execute([s]))[0].results[0];
        if (!row) return null;
        if (field===undefined) return row;
        if (!Object.hasOwn(row,field)) throw Error('Unknown column');
        return row[field];
      },
      async all(){return (await execute([s]))[0];},
      async run(){return (await execute([s]))[0];}
    });
    statements.set(s,{text:postgresSQL(sql),values});
    return s;
  }
  async function execute(items) {
    const queries=items.map(s=>{
      if(!statements.has(s)) throw Error('Foreign statement');
      return statements.get(s);
    });
    try {
      return await transaction(pool,async client=>{
        const results=[];
        for (const q of queries) {
          // A separate statement gives the rolling quota check a fresh
          // snapshot after waiting. Slots and pauses share a lock.
          const lock=/^\s*INSERT INTO support_attempts\b/i.test(q.text)?1:
            /^\s*INSERT INTO mm_(slots|pause)\b/i.test(q.text)?2:0;
          if(lock) await client.query('SELECT pg_advisory_xact_lock(84191,$1)',[lock]);
          const res=await client.query({...q,queryMode:'extended'});
          results.push({success:true,results:res.rows,meta:{changes:
            ['INSERT','UPDATE','DELETE'].includes(res.command)?res.rowCount:0}});
        }
        return results;
      });
    } catch(e) {
      if(e.code==='23505' && e.constraint==='orders_distinct_invoice')
        throw Error('UNIQUE constraint failed: orders.provider_payment_id');
      throw e;
    }
  }
  return Object.freeze({prepare,batch:execute,close:()=>pool.end()});
}
