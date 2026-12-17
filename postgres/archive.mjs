// Logical, portable data archive for exactly the versioned TrendVideo schema.
// Each record is authenticated before parsing. A per-file random salt, a
// monotonic nonce and a mandatory authenticated trailer bind order and length.
import { createCipheriv,createDecipheriv,hkdfSync,randomBytes } from 'node:crypto';
import { open,mkdtemp,link,rm } from 'node:fs/promises';
import { join,dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { verify,steps } from './migrate.mjs';
import { transaction } from './database.mjs';

export const tables=['users','orders','order_access_tokens','payment_events','balances',
  'balance_transactions','order_recovery_codes','mixmedia_state','mixmedia_holds',
  'mm_slots','mm_pause','mm_queue','mm_parts','mm_tasks','order_consents','monitor_events','support_attempts'];
const magic=Buffer.from('TVPG01');
const version=steps.map(s=>s.hash).join('.');
const limit=8*1024*1024;

function fileKey(key,salt) {
  if (!/^[a-f0-9]{64}$/.test(key||'')) throw Error('A separate backup key is required');
  return hkdfSync('sha256',Buffer.from(key,'hex'),salt,magic,32);
}
function nonce(seq) {
  const b=Buffer.alloc(12);
  b.writeBigUInt64BE(BigInt(seq),4);
  return b;
}
function checked(value) {
  if(value!==null && typeof value!=='string' && !Number.isSafeInteger(value)) throw Error('Unsupported column value');
  return value;
}
async function writeArchive(path,key,produce) {
  const dir=await mkdtemp(join(dirname(path),'.tv-export-'));
  const temp=join(dir,'encrypted');
  const salt=randomBytes(32);
  try {
    const secret=fileKey(key,salt);
    const file=await open(temp,'wx',0o600);
    let seq=0;
    async function record(item) {
      const bytes=Buffer.from(JSON.stringify(item));
      if(bytes.length>limit) throw Error('Oversized archive record');
      const cipher=createCipheriv('aes-256-gcm',secret,nonce(seq++));
      const size=Buffer.alloc(4);
      size.writeUInt32BE(bytes.length);
      await file.writeFile(Buffer.concat([size,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]));
    }
    try {
      await file.writeFile(Buffer.concat([magic,salt]));
      await record({version,tables});
      const counts=Object.fromEntries(tables.map(t=>[t,0]));
      await produce(async (table,row)=>{
        for(const v of Object.values(row)) checked(v);
        counts[table]++;
        await record([table,row]);
      });
      await record({counts});
      await file.sync();
    } finally {await file.close();}
    await link(temp,path); // Never overwrite an earlier snapshot.
    const parent=await open(dirname(path),'r');
    try {await parent.sync();} finally {await parent.close();}
  } finally {await rm(dir,{recursive:true,force:true});}
}

export async function backup(pool,path,key) {
  return writeArchive(path,key,emit=>transaction(pool,async c=>{
    await verify(c);
    for(const table of tables) {
      await c.query('DECLARE tv_rows NO SCROLL CURSOR FOR SELECT * FROM '+table);
      for (;;) {
        const {rows}=await c.query('FETCH FORWARD 8 FROM tv_rows');
        for (const row of rows) await emit(table,row);
        if(rows.length<8) break;
      }
      await c.query('CLOSE tv_rows');
    }
  },'REPEATABLE READ READ ONLY'));
}

// No Cloudflare connection and no execution of SQL dump text. Input is a
// consistent local SQLite snapshot at 0007, with the original D1 schema.
export async function convertD1(source,path,key) {
  const sqlite=new DatabaseSync(source,{readOnly:true,allowExtension:false});
  try {
    sqlite.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    if(sqlite.prepare('PRAGMA integrity_check').get().integrity_check!=='ok' ||
       sqlite.prepare('PRAGMA foreign_key_check').get()) throw Error('Corrupt snapshot');
    const names=sqlite.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r=>r.name);
    if(tables.some(t=>!names.includes(t)) || names.some(t=>!tables.includes(t) &&
      !['sqlite_sequence','sqlite_stat1','sqlite_stat4','_cf_KV','d1_migrations','stage_migrations'].includes(t)))
      throw Error('Unexpected D1 schema');
    await writeArchive(path,key,async emit=>{
      for(const table of tables) {
        const stmt=sqlite.prepare('SELECT * FROM '+table);
        for(const row of stmt.iterate()) await emit(table,row);
      }
    });
  } finally {sqlite.close();}
}

async function reader(file,key) {
  let seq=0;
  async function bytes(length) {
    const buf=Buffer.alloc(length);
    let n=0;
    while(n<length) {
      const {bytesRead}=await file.read(buf,n,length-n);
      if(!bytesRead) throw Error('Truncated archive');
      n+=bytesRead;
    }
    return buf;
  }
  if(!(await bytes(magic.length)).equals(magic)) throw Error('Wrong file format');
  const secret=fileKey(key,await bytes(32));
  return async ()=>{
    const length=(await bytes(4)).readUInt32BE();
    if(!length || length>limit) throw Error('Invalid archive record');
    const cipher=createDecipheriv('aes-256-gcm',secret,nonce(seq++));
    const data=await bytes(length);
    cipher.setAuthTag(await bytes(16));
    return JSON.parse(Buffer.concat([cipher.update(data),cipher.final()]).toString());
  };
}

export async function restore(pool,path,key) {
  const file=await open(path,'r');
  try {
    const read=await reader(file,key);
    if (JSON.stringify(await read())!==JSON.stringify({version,tables})) throw Error('Wrong schema version');
    return await transaction(pool,async c=>{
      await c.query('SELECT pg_advisory_xact_lock(84191,0)');
      await c.query('LOCK TABLE '+tables.join(',')+' IN ACCESS EXCLUSIVE MODE');
      await verify(c);
      const columns=new Map();
      for (const table of tables) {
        const {fields,rows}=await c.query('SELECT * FROM '+table+' LIMIT 1');
        columns.set(table,fields.map(f=>f.name));
        if(table==='mixmedia_state') {
          const s=rows[0];
          if (!s || s.id!==1 || s.alert_band!=='normal' || s.poll_until!==0 || s.alert_retry_at!==0 ||
              Object.entries(s).some(([k,v])=>!['id','alert_band','poll_until','alert_retry_at'].includes(k) && v!==null))
            throw Error('Nonempty target');
        } else if(rows.length) throw Error('Nonempty target');
      }
      await c.query('DELETE FROM mixmedia_state');
      // Replay existing effects verbatim, not as fresh purchases. Foreign
      // keys, UNIQUE, CHECK and every other trigger remain active. The only
      // suppressed effect is an automatic new hold when loading the original
      // hold for the same order. No other session can observe the change.
      await c.query('ALTER TABLE orders DISABLE TRIGGER mixmedia_reserve');
      const counts=Object.fromEntries(tables.map(t=>[t,0]));
      for (;;) {
        const item=await read();
        if (!Array.isArray(item)) {
          if(JSON.stringify(item)!==JSON.stringify({counts}) || counts.mixmedia_state!==1 ||
             (await file.read(Buffer.alloc(1))).bytesRead!==0) throw Error('Invalid trailer');
          break;
        }
        const [table,row]=item;
        const names=columns.get(table);
        if (!names || Object.keys(row).length!==names.length || !names.every(n=>Object.hasOwn(row,n)))
          throw Error('Column mismatch');
        const values=names.map(n=>checked(row[n]));
        await c.query('INSERT INTO '+table+' VALUES ('+values.map((_,i)=>'$'+(i+1)).join(',')+')',values);
        counts[table]++;
      }
      await c.query('ALTER TABLE orders ENABLE TRIGGER mixmedia_reserve');
      await verify(c);
      for(const table of tables) {
        if((await c.query('SELECT count(*) n FROM '+table)).rows[0].n!==counts[table]) throw Error('Count mismatch');
      }
      const invalid=await c.query(`SELECT 1 FROM orders o
        LEFT JOIN mixmedia_holds h ON h.order_id=o.id
        LEFT JOIN mixmedia_costs m ON m.id=o.id
        WHERE (o.payment_provider='robokassa' AND o.status IN ('created','paid','generating')
          AND (h.order_id IS NULL OR h.settled_at IS NOT NULL OR h.cost_u IS DISTINCT FROM m.cost_u))
        OR (nullif(o.generation_task_id,'') IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM mm_tasks t WHERE t.order_id=o.id AND t.task=o.generation_task_id))
        LIMIT 1`);
      if(invalid.rowCount) throw Error('Unreconciled order');
      const unbound=await c.query(`SELECT 1 FROM mm_queue q JOIN orders o ON q.order_id=o.id
        WHERE o.generation_phase IS DISTINCT FROM 'preparing' OR o.status<>'generating'
          OR q.attempt IS DISTINCT FROM o.generation_attempt_id OR o.submission_started_at IS NOT NULL
          OR o.generation_task_id IS NOT NULL OR NOT EXISTS
            (SELECT 1 FROM mm_parts p WHERE p.attempt=q.attempt AND p.part=0) LIMIT 1`);
      if(unbound.rowCount) throw Error('Unreconciled queue');
      // Expire the old snapshot. Only a fresh provider poll may reopen sales.
      await c.query('UPDATE mixmedia_state SET observed_at=NULL,balance_u=NULL,buffer_u=NULL,rub_u=NULL,poll_owner=NULL,poll_until=0');
      return counts;
    });
  } finally {await file.close();}
}
