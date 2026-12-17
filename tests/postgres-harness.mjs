import { randomBytes, createHash } from 'node:crypto';
import { database,poolFor } from '../postgres/database.mjs';
import { migrate,verify } from '../postgres/migrate.mjs';

export const testSchema=()=>'tv_test_'+randomBytes(12).toString('hex');
export function testPool(schema) {
  const {TV_PG_TEST_PORT:port,TV_PG_TEST_PASSWORD:password}=process.env;
  if (!password || !/^\d{1,5}$/.test(port) || !/^tv_test_[a-f0-9]{24}$/.test(schema))
    throw Error('Disposable localhost PostgreSQL required');
  return poolFor({database:'tv_synthetic',user:'postgres',host:'127.0.0.1',port:Number(port),password,ssl:false},schema);
}

// Only fixture SQL differs. Worker SQL uses the real production adapter.
const inspect={
 'PRAGMA table_info(orders)':`SELECT a.attname AS name,a.attnotnull::int AS "notnull",
   EXISTS(SELECT 1 FROM pg_index i WHERE i.indrelid=a.attrelid AND i.indisprimary
    AND a.attnum=ANY(i.indkey))::int AS pk FROM pg_attribute a
   WHERE a.attrelid='orders'::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`,
 'PRAGMA index_list(orders)':"SELECT indexname AS name FROM pg_indexes WHERE schemaname=current_schema AND tablename='orders' AND indexname<>'orders_pkey'",
 "SELECT name,sql FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL ORDER BY name":
  "SELECT indexname AS name,indexdef AS sql FROM pg_indexes WHERE schemaname=current_schema ORDER BY indexname",
 'PRAGMA foreign_key_check':`SELECT conname FROM pg_constraint WHERE connamespace=current_schema::regnamespace
   AND contype='f' AND (NOT convalidated OR EXISTS(SELECT 1 FROM pg_trigger WHERE tgconstraint=pg_constraint.oid AND tgenabled='D'))`
};
function fixture(sql) {
  if(Object.hasOwn(inspect,sql)) return inspect[sql];
  if(sql.startsWith('CREATE TRIGGER deny_update')) {
    const field=sql.includes('OF generation_task_id')?' OF generation_task_id':'';
    const when=sql.includes('WHEN')?"WHEN (NEW.status='paid')":'';
    const action=sql.includes('IGNORE')?'RETURN NULL':"RAISE EXCEPTION 'private'";
    return `CREATE OR REPLACE FUNCTION test_deny() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN ${action}; END $$; CREATE TRIGGER deny_update BEFORE UPDATE${field} ON orders
      FOR EACH ROW ${when} EXECUTE FUNCTION test_deny()`;
  }
  return sql.replace('DROP TRIGGER IF EXISTS deny_update','DROP TRIGGER IF EXISTS deny_update ON orders')
    .replace('ORDER BY rowid','ORDER BY 1')
    .replace('typeof(expires_at) AS kind','pg_typeof(expires_at)::text AS kind')
    .replace('char(9,10,13,160)','chr(9)||chr(10)||chr(13)||chr(160)')
    .replace('FROM json_each(?)','FROM generate_series(0,json_array_length(?::json)-1) AS series(key)');
}

export function fixtureDB(dir) {
  const schema=dir?'tv_test_'+createHash('sha256').update(dir).digest('hex').slice(0,24):testSchema();
  const pool=testPool(schema);
  const db=database(pool);
  return {...db,
    exec:sql=>pool.query(fixture(sql)),
    prepare:sql=>db.prepare(fixture(sql)),
    async setup(before) {
      await migrate(pool,{schema,through:0});
      await this.exec("INSERT INTO users(id) VALUES ('fixture')");
      if (before) await before(this);
      await migrate(pool,{schema,through:2});
    },
    async budget(){await migrate(pool,{schema});await verify(pool);},
    async close(){
      try { if(!dir) await pool.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE'); }
      finally {await db.close();}
    }
  };
}
