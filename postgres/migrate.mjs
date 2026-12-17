import { readFileSync,readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { transaction } from './database.mjs';

const dir=new URL('./migrations/',import.meta.url);
export const steps=readdirSync(dir).filter(n=>n.endsWith('.sql')).sort().map((name,i)=>{
  if (!/^\d{4}_[a-z_]+\.sql$/.test(name) || Number(name.slice(0,4))!==i) throw Error('Invalid PostgreSQL migration sequence');
  const sql=readFileSync(new URL(name,dir),'utf8');
  return {name,sql,hash:createHash('sha256').update(sql).digest('hex')};
});
if(steps.length<8) throw Error('Missing PostgreSQL migrations');

// Compare the live schema with what the migration owner committed. This
// also detects an index dropped or a trigger body replaced out of band.
async function fingerprint(client) {
  const {rows}=await client.query(`
    WITH objects AS (SELECT oid,relname,relkind FROM pg_class WHERE relnamespace=current_schema::regnamespace)
    SELECT 'column' AS kind,c.relname AS name,a.attnum::text AS sub,
      concat_ws('|',a.attname,a.atttypid::regtype,a.attnotnull,pg_get_expr(d.adbin,d.adrelid)) AS definition
      FROM objects c JOIN pg_attribute a ON c.oid=a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped
    UNION ALL SELECT 'constraint',relname,conname,pg_get_constraintdef(k.oid)
      FROM objects c JOIN pg_constraint k ON k.conrelid=c.oid
    UNION ALL SELECT 'index',relname,'',pg_get_indexdef(c.oid)||i.indisvalid::text
      FROM objects c JOIN pg_index i ON i.indexrelid=c.oid
    UNION ALL SELECT 'trigger',relname,tgname,pg_get_triggerdef(t.oid)||tgenabled::text
      FROM objects c JOIN pg_trigger t ON t.tgrelid=c.oid WHERE NOT tgisinternal
    UNION ALL SELECT 'function',proname,pg_get_function_identity_arguments(oid),pg_get_functiondef(oid)
      FROM pg_proc WHERE pronamespace=current_schema::regnamespace
    UNION ALL SELECT 'view',relname,'',pg_get_viewdef(oid) FROM objects WHERE relkind='v'
    ORDER BY 1,2,3`);
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

async function history(client) {
  const {rows}=await client.query('SELECT seq,name,sha256,catalog_sha FROM tv_migrations ORDER BY seq');
  if(rows.some((r,i)=>r.seq!==i || steps[i]?.name!==r.name || steps[i].hash!==r.sha256))
    throw Error('Migration history mismatch');
  if(rows.length && rows.at(-1).catalog_sha!==await fingerprint(client)) throw Error('Schema safeguards mismatch');
  return rows.length;
}

export async function migrate(pool,{schema='trendvideo',through=steps.length-1}={}) {
  if(!/^(trendvideo|tv_test_[a-f0-9]{24})$/.test(schema)) throw Error('Invalid schema');
  await transaction(pool,async client=>{
    await client.query('SELECT pg_advisory_xact_lock(84191,0)');
    if (!(await client.query('SELECT 1 FROM pg_namespace WHERE nspname=$1',[schema])).rowCount) {
      await client.query('CREATE SCHEMA '+schema);
      await client.query('REVOKE ALL ON SCHEMA '+schema+' FROM PUBLIC');
      await client.query(`CREATE TABLE tv_migrations(seq integer PRIMARY KEY,name text NOT NULL UNIQUE,
         sha256 text NOT NULL, catalog_sha text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`);
    }
    if ((await client.query('SELECT current_schema AS s')).rows[0].s!==schema) throw Error('Unexpected schema');
    const count=await history(client);
    if(count>through+1 || through>=steps.length) throw Error('Invalid migration target');
    for(let i=count;i<=through;i++){
      const {name,sql,hash}=steps[i];
      try { await client.query(sql); }
      catch(e){
        if (e.code==='23505' && name.startsWith('0002_')) throw Error('UNIQUE constraint failed: orders.provider_payment_id');
        throw e;
      }
      await client.query('INSERT INTO tv_migrations(seq,name,sha256,catalog_sha) VALUES ($1,$2,$3,$4)',[i,name,hash,await fingerprint(client)]);
    }
  });
}

export async function verify(pool) {
  if(await history(pool)!==steps.length) throw Error('Pending migrations');
  const {rows}=await pool.query(`SELECT tgname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    WHERE c.relnamespace=current_schema::regnamespace AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')`);
  const expected=['mixmedia_reserve','mixmedia_keep_hold','mixmedia_settle','mm_purge','mm_link',
    'mm_retry','mm_failure','monitor_sale','monitor_result'];
  if(expected.some(name=>!rows.some(r=>r.tgname===name))) throw Error('Missing safeguards');
  if ((await pool.query('SELECT id,held_u FROM mixmedia_budget WHERE id=1')).rowCount!==1) throw Error('Missing budget row');
}
