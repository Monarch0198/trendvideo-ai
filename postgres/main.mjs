import { createProviderFetch } from '../server/provider-egress.mjs';
import { startStage } from '../server/stage.mjs';
import { database,managedConfig,poolFor } from './database.mjs';
import { migrate,verify } from './migrate.mjs';
import { backup,restore,convertD1 } from './archive.mjs';

process.umask(0o077);
globalThis.fetch=createProviderFetch({enabled:[]});
const [command='serve',path,destination]=process.argv.slice(2);
const {TV_STAGE_ORIGIN:origin,TV_STAGE_KEY:key,TV_BACKUP_KEY:secret,TV_STAGE_UNTIL:until}=process.env;

async function main() {
  if(process.versions.node.split('.')[0]!=='24') throw Error('Node 24 required');
  if(command==='convert-d1' && path && destination) return convertD1(path,destination,secret);
  if(process.env.TV_STAGE_INIT || process.env.TV_STAGE_CHECK) throw Error('Unexpected SQLite setting');
  const pool=poolFor(await managedConfig());
  let service;
  try {
    if(command==='migrate') return await migrate(pool);
    if(command==='backup' && path) return await backup(pool,path,secret);
    if(command==='restore' && path) return await restore(pool,path,secret);
    if(command!=='serve') throw Error('Invalid command');
    await verify(pool);
    const {rows:[role]}=await pool.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,
      has_schema_privilege(current_schema,'CREATE') AS ddl,
      has_table_privilege('tv_migrations','UPDATE,INSERT,DELETE,TRUNCATE') AS ledger
      FROM pg_roles WHERE rolname=current_user`);
    if(!role || Object.values(role).some(Boolean)) throw Error('Restricted runtime role required');
    service=await startStage({root:'/data',origin,key,until:until===undefined?undefined:Number(until),
      database:database(pool)});
    let stopping=false;
    const stop=async()=>{
      if(stopping) return;
      stopping=true;
      const timer=setTimeout(()=>process.exit(1),45000);
      try {await service.close(); console.log('TV_STOP');}
      catch {process.exitCode=1;}
      finally {clearTimeout(timer);}
    };
    process.on('SIGTERM',stop);
    process.on('SIGINT',stop);
    console.log('Closed PostgreSQL stage ready');
  } finally {if(!service && !pool.ending) await pool.end();}
}
try {
  await main();
  if(command!=='serve') console.log('PostgreSQL operation complete');
} catch {
  console.error('PostgreSQL operation failed. Check private connectivity, roles, schema and archive.');
  process.exitCode=1;
}
