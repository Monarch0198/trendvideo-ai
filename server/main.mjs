import { startStage } from './stage.mjs';
import { openStage } from './storage.mjs';
import { saveStage, restoreStage } from './backup.mjs';

process.umask(0o077);
const root = '/data';
const [command='serve',archive] = process.argv.slice(2);
const { TV_STAGE_ORIGIN:origin, TV_STAGE_KEY:key, TV_BACKUP_KEY:secret } = process.env;
// All integrations remain disconnected, even if credentials are set by mistake.
globalThis.fetch = async () => { throw Error('External requests disabled'); };

async function main() {
  if (process.versions.node.split('.')[0] !== '24') throw Error('Node 24 required');
  if (command === 'init' || command === 'migrate') {
    openStage(root,{fresh:command==='init',upgrade:command==='migrate'}).close();
  } else if (command === 'backup' && archive) {
    await saveStage(root,archive,secret);
  } else if (command === 'restore' && archive) {
    await restoreStage(root,archive,secret);
  } else if (command === 'serve') {
    const service = await startStage({root,origin,key,fresh:process.env.TV_STAGE_INIT==='once'});
    let stopping = false;
    async function stop() {
      if (stopping) return;
      stopping = true;
      const deadline = setTimeout(()=>process.exit(1),45_000);
      try { await service.close(); }
      catch { process.exitCode = 1; }
      finally { clearTimeout(deadline); }
    }
    process.on('SIGTERM',stop);
    process.on('SIGINT',stop);
    console.log('Synthetic stage ready');
    return;
  } else throw Error('Invalid command');
  console.log('Storage operation complete');
}

try { await main(); }
catch {
  console.error('Stage operation failed. Check configuration, storage and migration history.');
  process.exitCode = 1;
}
