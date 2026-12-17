import { once } from 'node:events';
import { createHttpBoundary } from '../server/http-boundary.mjs';
import { createStaticAssets } from '../server/static-assets.mjs';
import { createScheduler } from '../server/scheduler.mjs';
import { createNodeWorker, installMockFetch } from './node-worker-harness.mjs';

// Only an isolated test process. No process.env secrets, real fetch fallback,
// public listener, production database or automatic scheduler start.
export async function startOfflineHttp({worker,publicDirectory,bindings={},provider,initialize,temporaryDirectory,maxActive=4}) {
  if(typeof provider!=='function'||typeof initialize!=='function') throw Error('Synthetic fixtures required');
  const assets=await createStaticAssets(publicDirectory);
  const local=createNodeWorker(worker,bindings,temporaryDirectory);
  const restore=installMockFetch(provider);
  const active=new Set();let server,scheduler,closing=false,shutdown;
  try {
    const env=await local.getBindings();
    env.ASSETS=assets;
    await initialize(env.DB);
    const service=await local.getWorker();
    scheduler=createScheduler(event=>service.scheduled(event));
    server=createHttpBoundary(request=>{
      if(closing) return new Response(null,{status:503});
      const p=local.dispatchFetch(request);active.add(p);
      p.then(()=>active.delete(p),()=>active.delete(p));return p;
    },{origin:'https://trendvideo-ai.ru',maxActive});
    server.listen(0,'127.0.0.1');await once(server,'listening');
    return {port:server.address().port,DB:env.DB,tick:scheduler.tick,close(){
      if(shutdown)return shutdown;
      closing=true;
      shutdown=(async()=>{
        try {
          const closed=new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
          await Promise.all([closed,scheduler.stop()]);
          while(active.size)await Promise.allSettled([...active]);
          await local.dispose();
        } finally {restore();}
      })();return shutdown;
    }};
  } catch(e) { try {if(server?.listening)await new Promise(r=>server.close(r));await scheduler?.stop();await local.dispose();}finally{restore();}throw e; }
}
