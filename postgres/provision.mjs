// Run only inside the private network as tv_owner. Never on the web process.
import { readFile } from 'node:fs/promises';
import { managedConfig, poolFor } from './database.mjs';
import { migrate, verify } from './migrate.mjs';
import { pathToFileURL } from 'node:url';

export async function provision(pool) {
  const {rows:[check]}=await pool.query(`
    SELECT current_user = 'tv_owner' AND current_database()='trendvideo'
      AND NOT pg_is_in_recovery() AND current_setting('default_transaction_read_only')='off'
      AND current_setting('fsync')='on' AND current_setting('full_page_writes')='on'
      AND current_setting('synchronous_commit')='on' AND current_setting('data_checksums')='on'
      AND (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid())
      AND (SELECT count(*) FROM pg_roles WHERE rolname IN ('tv_owner','tv_runtime','tv_backup')
        AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
        AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=pg_roles.oid))=3 AS ready`);
  if(!check.ready) throw Error('Cluster checks failed');
  await migrate(pool);
  await verify(pool);
  const grants=await readFile(new URL('./grants.sql',import.meta.url),'utf8');
  const c=await pool.connect();
  try {
    await c.query(grants);
    await c.query('GRANT USAGE ON SCHEMA trendvideo TO tv_backup; GRANT SELECT ON ALL TABLES IN SCHEMA trendvideo TO tv_backup');
  } finally { c.release(true); }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  let pool;
  try {
    pool=poolFor(await managedConfig());
    await provision(pool);
    console.log('Private schema ready');
  } catch {
    console.error('Provisioning stopped. Check database, TLS, roles and migration history.');
    process.exitCode=1;
  } finally { await pool?.end(); }
}
