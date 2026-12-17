import { once } from 'node:events';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';
import { createHttpBoundary } from './http-boundary.mjs';
import { createStaticAssets } from './static-assets.mjs';
import { createScheduler } from './scheduler.mjs';
import { deviceLogin } from './stage-login.mjs';
import { openStage } from './storage.mjs';

export function trackTasks() {
  const active = new Set();
  function track(task) {
    const promise = Promise.resolve(task);
    active.add(promise);
    promise.then(() => active.delete(promise), () => active.delete(promise));
    return promise;
  }
  return {
    track,
    waitUntil(task) { track(task).catch(() => console.warn('Background task failed')); },
    async drain() {
      while (active.size) await Promise.allSettled([...active]);
    }
  };
}

// Closed integration stage. No implicit environment bindings or provider keys.
// Inject the stage key only for this HTTPS origin, never in the query string.
export async function startStage({root,origin,key,until,database,diagnostics=false,port=8080,host='0.0.0.0',fresh=false}) {
  if (!/^[a-f0-9]{64}$/.test(key || '')) throw Error('Stage access key required');
  const login = until === undefined ? null : deviceLogin({root,key,origin,until});
  const expected = Buffer.from(key);
  const isLogin = path => path==='/stage/login' || path==='/stage/login/';
  function authorize(req,target) {
    if (req.method === 'GET' && target.pathname === '/api/health') return true;
    if (login && (isLogin(target.pathname) || login.authorized(req.headers.cookie))) return true;
    const value = req.headers['x-tv-probe-key'];
    return /^[a-f0-9]{64}$/.test(value || '') && timingSafeEqual(expected,Buffer.from(value));
  }
  const ASSETS = await createStaticAssets(fileURLToPath(new URL('../public/',import.meta.url)));
  const tasks = trackTasks();
  let closing, env;
  const server = createHttpBoundary(request => {
    if (closing) return new Response(null,{status:503});
    if (login && isLogin(new URL(request.url).pathname)) {
      return tasks.track(login.login(request).then(response=>{
        if (diagnostics) console.log('TV_LOGIN',response.status);
        return response;
      }));
    }
    return tasks.track(worker.fetch(request,env,tasks));
  },{origin,authorize});
  const scheduler = createScheduler(async event => {
    const tick = trackTasks();
    try { await worker.scheduled(event,env,tick); }
    finally { await tick.drain(); }
    if (diagnostics) console.log('TV_TICK');
  },{onError:()=>console.warn('Scheduled task failed')});
  const DB = database ?? openStage(root,{fresh});
  env = Object.freeze({DB,ASSETS,STAGE_ORIGIN:origin,ROBOKASSA_MODE:'test',PAID_GENERATION_ENABLED:'false'});
  try {
    server.listen(port,host);
    await once(server,'listening');
    scheduler.start();
  } catch (e) {
    if (server.listening) server.close();
    await scheduler.stop();
    await DB.close();
    throw e;
  }
  return {
    port:server.address().port,
    tick:scheduler.tick,
    close() {
      return closing ??= (async()=>{
        const closed = new Promise(resolve=>server.close(resolve));
        await Promise.all([closed,scheduler.stop()]);
        await tasks.drain();
        await DB.close();
      })();
    }
  };
}
