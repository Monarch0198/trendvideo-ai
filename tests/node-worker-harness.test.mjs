import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNodeWorker, installMockFetch } from './node-worker-harness.mjs';

test('mocked outbound requests never use real fetch; restore after test', async () => {
  const original = globalThis.fetch;
  const requests = [];
  const restore = installMockFetch(async request => {
    requests.push(request.url);
    assert.equal(await request.text(), 'synthetic');
    return new Response('mock');
  });
  try {
    const response = await fetch('https://example.invalid/', {method:'POST',body:'synthetic'});
    assert.equal(await response.text(), 'mock');
    assert.deepEqual(requests,['https://example.invalid/']);
  } finally { restore(); }
  assert.equal(globalThis.fetch, original);
});
test('mocked outbound request respects abort and already-aborted signals', async () => {
  let calls = 0;
  const restore = installMockFetch(async () => { calls++; return new Promise(() => {}); });
  try {
    await assert.rejects(fetch('https://example.invalid/',{signal:AbortSignal.timeout(20)}), {name:'TimeoutError'});
    const controller = new AbortController(); controller.abort();
    await assert.rejects(fetch('https://example.invalid/',{signal:controller.signal}), {name:'AbortError'});
    assert.equal(calls,1);
  } finally { restore(); }
});
test('lifecycle preserves bindings, runs scheduled handler and drains waitUntil before closing', async () => {
  let complete = false;
  const worker = createNodeWorker({
    async fetch(request,env,ctx) {
      assert.equal(request.url,'https://example.invalid/api');
      assert.equal(env.TEST_ONLY,'yes');
      ctx.waitUntil(new Promise(resolve => setTimeout(() => {complete=true;resolve();},20)));
      return Response.json({value:await env.DB.prepare('SELECT 7 AS n').first('n')});
    },
    async scheduled(event,env) {
      await env.DB.exec('CREATE TABLE fixture(id INTEGER); INSERT INTO fixture VALUES(1);');
      assert.equal(event.scheduledTime,123);
    }
  },{TEST_ONLY:'yes'});
  try {
    assert.deepEqual(await (await worker.dispatchFetch('https://example.invalid/api')).json(),{value:7});
    assert.deepEqual(await (await worker.getWorker()).scheduled({scheduledTime:123}),{outcome:'ok'});
    assert.equal(await (await worker.getBindings()).DB.prepare('SELECT count(*) n FROM fixture').first('n'),1);
  } finally { await worker.dispose(); }
  assert.equal(complete,true);
  await assert.rejects(worker.getBindings(), /closed/);
});
