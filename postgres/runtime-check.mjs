import { verify } from './migrate.mjs';

export async function checkRuntime(pool) {
  await verify(pool);
  const { rows:[role] }=await pool.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
    EXISTS (SELECT FROM pg_auth_members WHERE member=pg_roles.oid) AS inherited,
    has_schema_privilege(current_schema,'CREATE') AS ddl,
    has_database_privilege(current_database(),'CREATE') AS db_ddl,
    has_table_privilege('tv_migrations','UPDATE,INSERT,DELETE,TRUNCATE') AS ledger,
    NOT (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS insecure,
    pg_is_in_recovery() OR current_setting('transaction_read_only')<>'off' AS standby,
    current_setting('fsync')<>'on' OR current_setting('synchronous_commit')<>'on'
      OR current_setting('full_page_writes')<>'on' OR current_setting('data_checksums')<>'on' AS unsafe
    FROM pg_roles WHERE rolname=current_user AND rolname='tv_runtime' AND current_database()='trendvideo'`);
  if(!role || Object.values(role).some(value=>value!==false))
    throw Error('Restricted TLS runtime on a durable primary required');
}
