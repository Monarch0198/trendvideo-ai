import { openPrototypeDB } from '../server/sqlite-d1.mjs';

// Test-process-only outbound mock. Never fall back to real fetch. Provider
// must be the synthetic fixture from the existing regression suite.
export function installMockFetch(provider) {
  const original = globalThis.fetch;
  const mocked = async (input, init) => {
    const request = new Request(input, init);
    const signal = request.signal;
    signal.throwIfAborted();
    // AbortSignal.timeout is unref'ed in Node; keep a pending mock alive until
    // either the response arrives or the real signal fires.
    const keepAlive = setInterval(() => {}, 1000);
    let rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const onAbort = () => rejectAbort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.race([Promise.resolve().then(() => provider(request)), aborted]);
    } finally {
      clearInterval(keepAlive);
      signal.removeEventListener('abort', onAbort);
    }
  };
  globalThis.fetch = mocked;
  return () => { if (globalThis.fetch === mocked) globalThis.fetch = original; };
}

// In-process Worker lifecycle only: no HTTP listener, no real secrets, no
// production paths. Reuses unchanged fetch/scheduled handlers and test fixtures.
export function createNodeWorker(worker, bindings, temporaryDirectory, providedDB) {
  const DB = providedDB ?? openPrototypeDB(temporaryDirectory);
  const env = { ...bindings, DB, ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } };
  const pending = new Set();
  const ctx = { waitUntil(task) {
    const p = Promise.resolve(task).catch(() => {});
    pending.add(p);
    p.finally(() => pending.delete(p));
  } };
  let closed = false;
  const ensureOpen = () => { if (closed) throw new Error('Test worker closed'); };
  return {
    async getBindings() { ensureOpen(); return env; },
    async dispatchFetch(input, init) {
      ensureOpen();
      return worker.fetch(new Request(input, init), env, ctx);
    },
    async getWorker() {
      ensureOpen();
      return { scheduled: async event => {
        ensureOpen();
        await worker.scheduled(event, env, ctx);
        return { outcome: 'ok' };
      } };
    },
    async dispose() {
      if (closed) return;
      closed = true;
      while (pending.size) await Promise.all([...pending]);
      await DB.close();
    }
  };
}
