// Run from the repository root with Node 24 and Miniflare (see tests/README.md).
const { test, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { Miniflare, convertV4MiniflareOptions } = require('miniflare');

const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
const site = 'https://trendvideo-ai.ru';
const access = { orderId: 'local-order', accessToken: 'local-access' };
const photo = 'data:image/png;base64,AA==';
const startBody = { ...access, images: [photo] };
const tokenHash = createHash('sha256').update(access.accessToken).digest('hex');
const uploaded = () => Response.json({ data: { url: 'https://example.invalid/photo' } });
const accepted = () => Response.json({ code: 200, data: { taskId: 'local-task' } });

let mf, db, calls, mock;
async function provider(request) {
  // All Worker subrequests terminate here. No network fallback, including payments.
  const url = new URL(request.url);
  const event = { url: url.origin + url.pathname, method: request.method };
  calls.push(event);
  if (url.origin === 'https://mixmedia.tech' &&
      request.headers.get('authorization') === 'Bearer local-key') {
    if (url.pathname === '/api/v1/files/upload' && request.method === 'POST') {
      event.type = 'upload';
      return mock.upload();
    }
    if (url.pathname === '/api/v1/jobs/createTask' && request.method === 'POST') {
      event.type = 'create';
      event.body = await request.json();
      return mock.create();
    }
    if (url.pathname === '/api/v1/jobs/recordInfo' && request.method === 'GET') {
      event.type = 'status';
      event.id = url.searchParams.get('taskId');
      return mock.status();
    }
  }
  return new Response('Unexpected subrequest', { status: 500 });
}

before(async () => {
  const options = {
    modules: true, scriptPath: config.main, cf: false,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    d1Databases: ['DB'], outboundService: provider,
    bindings: {
      MIXMEDIA_API_KEY: 'local-key', ROBOKASSA_MERCHANT_LOGIN: 'local-shop',
      ROBOKASSA_TEST_PASSWORD_1: 'local-one', ROBOKASSA_TEST_PASSWORD_2: 'local-two',
      ROBOKASSA_PASSWORD_2: 'local-result'
    }
  };
  mf = new Miniflare(convertV4MiniflareOptions(options));
  db = (await mf.getBindings()).DB;
  // Minimal local schema for the Worker queries. Never load the production binding.
  await db.exec([
    'CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE, created_at TEXT)',
    'CREATE TABLE orders (id TEXT PRIMARY KEY, user_id TEXT, email TEXT, amount_kopecks INTEGER, status TEXT, video_mode TEXT, duration INTEGER, resolution TEXT, prompt TEXT, payment_provider TEXT, provider_payment_id TEXT UNIQUE, generation_task_id TEXT, created_at TEXT, updated_at TEXT)',
    'CREATE TABLE order_access_tokens (id TEXT PRIMARY KEY, order_id TEXT, token_hash TEXT, expires_at TEXT, created_at TEXT)',
    'CREATE TABLE payment_events (id TEXT PRIMARY KEY, provider TEXT, provider_event_id TEXT UNIQUE, status TEXT, created_at TEXT)'
  ].join(';\n'));
});
after(async () => { await mf?.dispose(); });

beforeEach(async () => {
  calls = [];
  mock = { upload: uploaded, create: accepted, status: () => Response.json({ state: 'running' }) };
  await db.exec(['DELETE FROM order_access_tokens', 'DELETE FROM orders', 'DELETE FROM users',
    'DELETE FROM payment_events', 'DROP TRIGGER IF EXISTS deny_update'].join(';\n'));
  await db.prepare(`INSERT INTO orders
    (id, amount_kopecks, status, video_mode, duration, resolution, prompt, payment_provider, provider_payment_id)
    VALUES (?,2900,'paid','standard',5,'480p','local description','robokassa','123456789')`)
    .bind(access.orderId).run();
  await db.prepare(`INSERT INTO order_access_tokens (id, order_id, token_hash, expires_at)
    VALUES ('token', ?, ?, datetime('now','+1 day'))`).bind(access.orderId, tokenHash).run();
});
afterEach(() => { assert.ok(calls.every(event => event.type), 'unexpected outbound request'); });

async function post(path, body, origin = site) {
  const res = await mf.dispatchFetch(site + '/api/' + path, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { http: res.status, ...await res.json() };
}
const start = (extra = {}) => post('start-generation', { ...startBody, ...extra });
const status = () => post('generation-status', access);
const row = () => db.prepare('SELECT * FROM orders WHERE id = ?').bind(access.orderId).first();
const types = () => calls.map(event => event.type);
const reload = async () => {
  const res = await mf.dispatchFetch(site + '/api/order?id=local-order', {
    headers: { Authorization: 'Bearer ' + access.accessToken }
  });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  return res.json();
};

test('24 concurrent starts, refresh during submission, then replay', { timeout: 10000 }, async () => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  mock.create = async () => { entered.resolve(); await resume.promise; return accepted(); };
  const requests = Array.from({ length: 24 }, () => start());
  try {
    await entered.promise;
    assert.equal((await reload()).status, 'generating');
    assert.equal((await status()).status, 'START_PENDING');
    assert.equal((await start()).http, 409);
    assert.deepEqual(types(), ['upload', 'create']);
  } finally {
    resume.resolve();
  }
  const results = await Promise.all(requests);
  assert.equal(results.filter(r => r.status === 'IN_QUEUE').length, 1);
  assert.ok(results.every(r => r.status === 'START_PENDING' || r.requestId === 'local-task'));
  assert.equal((await reload()).requestId, 'local-task');
  assert.deepEqual(await start(), { http: 200, status: 'IN_PROGRESS', requestId: 'local-task' });
  assert.deepEqual(types(), ['upload', 'create']);
});

test('second photo upload fails before submission, one safe retry', async () => {
  await db.exec("UPDATE orders SET video_mode='custom', amount_kopecks=4900");
  const pair = { images: [photo, photo] };
  mock.upload = () => calls.length === 2 ? Response.json({ code: 500, msg: 'private' }) : uploaded();
  const failed = await start(pair);
  assert.equal(failed.status, 'UPLOAD_FAILED');
  assert.equal((await row()).status, 'paid');
  assert.deepEqual(types(), ['upload', 'upload']);
  assert.equal((await start(pair)).status, 'IN_QUEUE');
  assert.equal((await start(pair)).requestId, 'local-task');
  assert.deepEqual(types(), ['upload', 'upload', 'upload', 'upload', 'create']);
});

for (const [label, failure] of Object.entries({
  'network failure': () => Response.error(),
  'HTTP 503': () => new Response('private', { status: 503 }),
  'redirect 307': () => Response.redirect('https://example.invalid/duplicate', 307),
  'malformed JSON': () => new Response('{'),
  'API rejection': () => Response.json({ code: 400, msg: 'private' }),
  'missing ID': () => Response.json({ code: 200 }),
  'invalid ID': () => Response.json({ taskId: {} })
})) {
  test('uncertain submission stays locked: ' + label, async () => {
    mock.create = failure;
    const result = await start();
    assert.equal(result.http, 502);
    assert.equal(result.status, 'START_PENDING');
    assert.doesNotMatch(JSON.stringify(result), /private|local-key/);
    await db.exec("UPDATE orders SET updated_at=datetime('now','-2 days')");
    assert.equal((await reload()).status, 'generating');
    assert.equal((await start()).status, 'START_PENDING');
    assert.equal((await status()).status, 'START_PENDING');
    assert.deepEqual(types(), ['upload', 'create']);
  });
}

for (const action of ["ABORT, 'private'", 'IGNORE']) {
  test('local database cannot save accepted task: ' + action, async () => {
    await db.exec('CREATE TRIGGER deny_update BEFORE UPDATE OF generation_task_id ON orders BEGIN SELECT RAISE(' + action + '); END');
    const result = await start();
    assert.equal(result.http, 503);
    assert.equal(result.status, 'START_PENDING');
    assert.equal((await row()).generation_task_id, null);
    assert.equal((await start()).status, 'START_PENDING');
    assert.deepEqual(types(), ['upload', 'create']);
  });
}

test('invalid access, expired token, invalid origin and invalid body', async () => {
  assert.equal((await start({ accessToken: 'invalid' })).http, 403);
  assert.equal((await start({ orderId: 'other' })).http, 403);
  assert.equal((await post('start-generation', startBody, 'https://other.invalid')).http, 403);
  assert.equal((await post('start-generation', null)).http, 400);
  assert.equal((await start({ images: ['invalid'] })).http, 400);
  await db.exec("UPDATE order_access_tokens SET expires_at=datetime('now','-1 day')");
  assert.equal((await start()).http, 403);
  assert.equal((await status()).http, 403);
  assert.deepEqual(calls, []);
});

test('rejects unpaid, test, unknown provider, underpaid and inconsistent orders', async () => {
  for (const provider of ['test', 'robokassa_test', 'unknown', null]) {
    await db.prepare('UPDATE orders SET payment_provider=?').bind(provider).run();
    assert.equal((await start()).http, 403);
  }
  await db.exec("UPDATE orders SET payment_provider='robokassa', status='created'");
  assert.equal((await start({ status: 'paid' })).http, 402);
  await db.exec("UPDATE orders SET status='paid', amount_kopecks=2899");
  assert.equal((await start({ amountKopecks: 2900 })).http, 409);
  await db.exec("UPDATE orders SET amount_kopecks=2900");
  assert.equal((await start({ images: [photo, photo], mode: 'custom' })).http, 400);
  await db.exec("UPDATE orders SET generation_task_id='existing'");
  assert.equal((await start()).http, 409);
  assert.deepEqual(calls, []);
});

test('database rejects the claim before any upload', async () => {
  await db.exec("CREATE TRIGGER deny_update BEFORE UPDATE ON orders BEGIN SELECT RAISE(ABORT, 'private'); END");
  const result = await start();
  assert.equal(result.http, 500);
  assert.doesNotMatch(JSON.stringify(result), /private|D1_ERROR/);
  assert.deepEqual(calls, []);
});

test('failure to release an upload claim does not encourage a retry', async () => {
  await db.exec("CREATE TRIGGER deny_update BEFORE UPDATE ON orders WHEN NEW.status='paid' BEGIN SELECT RAISE(IGNORE); END");
  mock.upload = () => new Response(null, { status: 500 });
  assert.equal((await start()).status, 'START_PENDING');
  assert.equal((await start()).http, 409);
  assert.deepEqual(types(), ['upload']);
});

test('status failures and terminal responses do not reopen the order', async () => {
  await start();
  mock.status = () => new Response('private', { status: 500 });
  assert.equal((await status()).http, 502);
  assert.equal((await start()).requestId, 'local-task');
  mock.status = () => Response.json({ data: { state: 'failed', failMsg: 'private' } });
  assert.equal((await status()).status, 'FAILED');
  assert.equal((await start()).status, 'FAILED');
  assert.equal((await row()).status, 'failed');
  assert.deepEqual(types(), ['upload', 'create', 'status', 'status']);
});

test('status uses the saved task, completion survives a late failed poll', async () => {
  await start();
  mock.status = () => Response.json({ state: 'success', videoUrl: 'https://example.invalid/video.mp4' });
  const result = await post('generation-status', { ...access, requestId: 'wrong' });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(calls.at(-1).id, 'local-task');
  assert.equal((await start()).status, 'COMPLETED');
  mock.status = () => Response.json({ state: 'failed' });
  assert.equal((await status()).http, 409);
  assert.equal((await row()).status, 'completed');
  assert.deepEqual(types(), ['upload', 'create', 'status', 'status']);
});

test('replaying a signed local payment callback cannot reopen a pending order', async () => {
  await db.exec("UPDATE orders SET status='created'");
  const signature = createHash('md5').update('29.00:123456789:local-result').digest('hex');
  const callback = SignatureValue => mf.dispatchFetch(site + '/api/robokassa-result', {
    method: 'POST', body: new URLSearchParams({ InvId: '123456789', OutSum: '29.00', SignatureValue })
  });
  assert.equal((await callback('invalid')).status, 403);
  assert.equal((await row()).status, 'created');
  assert.equal(await (await callback(signature)).text(), 'OK123456789');
  mock.create = () => new Response(null, { status: 504 });
  assert.equal((await start()).status, 'START_PENDING');
  assert.equal(await (await callback(signature)).text(), 'OK123456789');
  assert.equal((await start()).http, 409);
  assert.deepEqual(types(), ['upload', 'create']);
});

test('page reload reads the order only and never resubmits photos', async () => {
  const script = readFileSync('public/payment-flow.js', 'utf8');
  const requests = [];
  for (const state of ['paid', 'generating', 'generating', 'completed', 'failed']) {
    const done = Promise.withResolvers();
    runInNewContext(script, {
      document: { readyState: 'complete', getElementById: () => null },
      sessionStorage: { getItem: () => JSON.stringify(access), removeItem() {} },
      fetch: async (url, opts) => {
        requests.push([url, opts?.method || 'GET', opts?.headers?.Authorization]);
        return { ok: true, json: async () => { done.resolve(); return { status: state }; } };
      }
    });
    await done.promise;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(requests, Array(5).fill(['/api/order?id=local-order', 'GET', 'Bearer local-access']));
});

const prices = {
  standard: [29, 49, 49, 69, 59, 79, 69, 89],
  custom: [49, 89, 79, 139, 99, 169, 119, 199],
  animate: [19, 29, 29, 39, 39, 49, 49, 59]
};
const html = readFileSync('public/index.html', 'utf8');
const priceTable = html.match(/const prices = (\{[\s\S]*?\n  \});/)[1];
const uiPrices = JSON.parse(priceTable.replace(/^\s*(\w+):/gm, '"$1":'));
for (const [mode, amounts] of Object.entries(prices)) {
  for (const [i, price] of amounts.entries()) {
    const duration = [5, 8, 10, 12][Math.floor(i / 2)];
    const resolution = i % 2 ? '720p' : '480p';
    test(`tariff and model: ${mode} ${duration}s ${resolution} ${price} RUB`, async () => {
      assert.equal(uiPrices[mode][`${duration}-${resolution}`], price);
      const body = { mode, duration, resolution, imageCount: 1, prompt: 'local',
        email: 'test@example.invalid', expectedPriceRubles: price };
      assert.equal((await post('create-order', { ...body, expectedPriceRubles: price - 1 })).http, 409);
      const created = await post('create-order', body);
      assert.equal(created.amountKopecks, price * 100);
      assert.equal(created.test, true);
      assert.equal(new URL(created.paymentUrl).searchParams.get('IsTest'), '1');

      // Separate synthetic paid fixture, never submit the test payment URL.
      await db.prepare('UPDATE orders SET video_mode=?, duration=?, resolution=?, amount_kopecks=? WHERE id=?')
        .bind(mode, duration, resolution, price * 100, access.orderId).run();
      const result = await start({ mode: 'custom', duration: 12, resolution: '720p', model: 'other' });
      assert.equal(result.status, 'IN_QUEUE');
      assert.deepEqual(types(), ['upload', 'create']);
      const { model, input } = calls[1].body;
      assert.equal(model, mode === 'custom' ? 'seedance-2.0-fast' : 'seedance-1.0-pro-fast');
      assert.equal(input.duration, String(duration));
      assert.equal(input.resolution, resolution);
      assert.equal(Boolean(input.image_urls), mode === 'custom');
    });
  }
}

test('older payment pages still work but cannot override a supplied bearer header', async () => {
  const url = site + '/api/order?id=local-order&token=local-access';
  assert.equal((await mf.dispatchFetch(url)).status, 200);
  assert.equal((await mf.dispatchFetch(url, { headers: { Authorization: 'Bearer invalid' } })).status, 403);
  assert.equal((await mf.dispatchFetch(site + '/api/order?id=local-order')).status, 400);
});

test('two paid orders remain independent', async () => {
  await db.exec("INSERT INTO orders (id,amount_kopecks,status,video_mode,duration,resolution,prompt,payment_provider) VALUES ('second',2900,'paid','standard',5,'480p','local','robokassa')");
  await db.prepare("INSERT INTO order_access_tokens VALUES ('other','second',?,datetime('now','+1 day'),datetime('now'))")
    .bind(createHash('sha256').update('second-access').digest('hex')).run();
  const second = { orderId: 'second', accessToken: 'second-access' };
  let created = 0;
  mock.create = () => Response.json({ taskId: 'task-' + (++created) });
  await Promise.all([start(), start(second), start(), start(second)]);
  assert.equal(created, 2);
  assert.notEqual((await start()).requestId, (await start(second)).requestId);
  assert.equal(created, 2);
});

test('actual Worker timeout does not retry a slow createTask', { timeout: 45000 }, async () => {
  const late = Promise.withResolvers();
  mock.create = () => late.promise;
  try {
    const result = await start();
    assert.equal(result.http, 502);
    assert.equal(result.status, 'START_PENDING');
    assert.equal((await start()).http, 409);
    assert.deepEqual(types(), ['upload', 'create']);
  } finally {
    late.resolve(accepted());
  }
});

test('simultaneous initial and repeated requests while uploading', { timeout: 10000 }, async () => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  mock.upload = async () => { entered.resolve(); await gate.promise; return uploaded(); };
  const initial = start();
  try {
    await entered.promise;
    const repeats = await Promise.all(Array.from({ length: 10 }, () => start()));
    assert.ok(repeats.every(r => r.http === 409 && r.status === 'START_PENDING'));
    assert.deepEqual(types(), ['upload']);
  } finally {
    gate.resolve();
  }
  assert.equal((await initial).status, 'IN_QUEUE');
  assert.deepEqual(types(), ['upload', 'create']);
});
