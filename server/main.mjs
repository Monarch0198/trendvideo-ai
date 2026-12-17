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
    const diagnostics=process.env.TV_STAGE_CHECK==='synthetic';
    const until=process.env.TV_STAGE_UNTIL===undefined?undefined:Number(process.env.TV_STAGE_UNTIL);
    if (diagnostics) {
      if (!until || Date.now()>=until || process.env.TV_STAGE_INIT) throw Error('Invalid diagnostic window');
      const { exercise }=await import('./stage-check.mjs');
      await exercise(root,origin,secret);
    }
    const service = await startStage({root,origin,key,until,diagnostics,fresh:process.env.TV_STAGE_INIT==='once'});
    const controller=new AbortController();
    const ingress=diagnostics ? import('./stage-ingress.mjs')
      .then(m=>m.checkIngress(origin,key,controller.signal)).catch(()=>{
        if (!controller.signal.aborted) console.warn('TV_INGRESS failed');
      }) : undefined;
    let stopping = false;
    async function stop() {
      if (stopping) return;
      stopping = true;
      const deadline = setTimeout(()=>process.exit(1),45_000);
      controller.abort();
      try {
        await Promise.all([service.close(),ingress]);
        console.log('TV_STOP');
      }
      catch { process.exitCode = 1; }
      finally { clearTimeout(deadline); }
    }
    process.on('SIGTERM',stop);
    process.on('SIGINT',stop);
    console.log('Synthetic stage ready',process.version,process.getuid());
    return;
  } else throw Error('Invalid command');
  console.log('Storage operation complete');
}

try { await main(); }
catch {
  console.error('Stage operation failed. Check configuration, storage and migration history.');
  process.exitCode = 1;
}
