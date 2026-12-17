const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');
const origin = 'https://example.invalid';
function harness() {
  const handlers = {}, entries = new Map(), deleted = [];
  const key = value => typeof value === 'string' ? value : value.url;
  const response = (headers = {}, status = 200, redirected = false) => ({
    status, type: 'basic', redirected, headers: new Headers(headers), clone() { return this; }
  });
  const h = { entries, deleted, response, network: async () => response(), failPut: false };
  const cache = {
    async match(req) { return entries.get(key(req)); },
    async put(req, value) { if (h.failPut) throw Error('quota'); entries.set(key(req), value); }
  };
  const self = { location: { origin }, addEventListener(name, fn) { handlers[name] = fn; },
    skipWaiting: async () => {}, clients: { claim: async () => {} } };
  const caches = { open: async () => cache, keys: async () => ['trendvideo-v8', 'trendvideo-v9','trendvideo-v10', 'other-app'],
    delete: async k => deleted.push(k) };
  vm.runInNewContext(source, { self, caches, URL, Response, fetch: (...args) => h.network(...args) });
  h.request = (url, opts = {}) => {
    let promise;
    handlers.fetch({ request: new Request(new URL(url, origin), opts), respondWith(p) { promise = p; } });
    return promise;
  };
  h.lifecycle = name => { let promise; handlers[name]({ waitUntil(p) { promise = p; } }); return promise; };
  return h;
}
test('public assets cache; order, payment return, API and external URLs bypass', async () => {
  const h = harness();
  await h.request('/');
  await h.request('/design/art/banner-76d812a63b9c.webp');
  for (const url of ['/order.html', '/order.html?id=synthetic', '/?InvId=1', '/api/order', '/api/sound-source','/media/ffmpeg-core.wasm','/sound-worker.js', '/privacy.html', '/unknown', 'https://other.invalid/']) {
    assert.equal(h.request(url), undefined, url);
  }
  assert.equal(h.entries.size, 2);
});
test('non-GET, Authorization and Range requests bypass', () => {
  const h = harness();
  assert.equal(h.request('/', { method: 'POST' }), undefined);
  assert.equal(h.request('/', { headers: { Authorization: 'Bearer fake' } }), undefined);
  assert.equal(h.request('/', { headers: { Range: 'bytes=0-9' } }), undefined);
});
test('private, non-cacheable, varying, redirected and incomplete responses not cached', async () => {
  const h = harness();
  for (const r of [h.response({'Cache-Control':'private'}), h.response({'Cache-Control':'no-store'}),
    h.response({'Cache-Control':'no-cache'}), h.response({Vary:'Cookie'}), h.response({Vary:'Authorization'}),
    h.response({Vary:'*'}), h.response({}, 206), h.response({}, 200, true)]) {
    h.network = async () => r;
    assert.equal(await h.request('/'), r);
  }
  assert.equal(h.entries.size, 0);
});
test('offline uses only exact cached public resource; no substitute checkout page', async () => {
  const h = harness();
  const saved = await h.request('/');
  h.network = async () => { throw Error('offline'); };
  assert.equal(await h.request('/'), saved);
  assert.equal((await h.request('/checkout.js')).status, 503);
  assert.equal(h.request('/?InvId=1'), undefined);
  assert.equal(h.request('/order.html?id=synthetic'), undefined);
});
test('storage quota error preserves successful online response', async () => {
  const h = harness(); const r = h.response(); h.network = async () => r; h.failPut = true;
  assert.equal(await h.request('/'), r);
});
test('installation fetches public core without credentials; activation preserves other apps', async () => {
  const h = harness(); const options = [];
  h.network = async (url, opts) => { options.push(opts); return h.response(); };
  await h.lifecycle('install');
  assert.equal(h.entries.size, 11);
  assert.equal(options.length, 11);
  assert.ok(options.every(o => o.credentials === 'omit' && o.redirect === 'error'));
  await h.lifecycle('activate');
  assert.deepEqual(h.deleted, ['trendvideo-v8','trendvideo-v9']);
});

test('installation releases every non-cacheable response without storing it',async()=>{
  const h = harness();
  let cancelled = 0;
  h.network = async()=>({
    ...h.response({'Cache-Control':'no-store'}),
    body:{async cancel(){cancelled++;}}
  });
  await h.lifecycle('install');
  assert.equal(cancelled,11);
  assert.equal(h.entries.size,0);
});
