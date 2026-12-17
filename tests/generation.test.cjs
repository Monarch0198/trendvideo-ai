// Run from the repository root with Node 24 and Miniflare (see tests/README.md).
const { test, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const postgresRuntime = process.env.TRENDVIDEO_TEST_RUNTIME === 'postgres';
const sqliteRuntime = process.env.TRENDVIDEO_TEST_RUNTIME === 'sqlite';
const { Miniflare, convertV4MiniflareOptions } = postgresRuntime || sqliteRuntime ? {} : require('miniflare');
const nodeHarness = postgresRuntime || sqliteRuntime ? require('./node-worker-harness.mjs') : null;
let restoreMockFetch;

const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
const site = 'https://trendvideo-ai.ru';
const access = { orderId: 'local-order', accessToken: 'local-access' };
const photo = 'data:image/png;base64,AA==';
const startBody = { ...access, images: [photo] };
const tokenHash = createHash('sha256').update(access.accessToken).digest('hex');
const uploaded = () => Response.json({ data: { url: 'https://example.invalid/photo' } });
const accepted = () => Response.json({ code: 200, data: { taskId: 'local-task' } });

let mf, db, calls, mock, polls, messages;
const budgetFixture = {
  MIXMEDIA_MONITOR_ENABLED: 'true', MIXMEDIA_USD_RUB: '100', MIXMEDIA_BUFFER_RUB: '100',
  TELEGRAM_BOT_TOKEN: 'fake-token', TELEGRAM_CHAT_ID: 'mock-channel'
};
const balanceReply = (balance, balanceRub=(Number(balance)*100).toFixed(4)) => Response.json({ code: 200, msg: 'success', data: { balance, balanceRub, currency: 'USD' } });
async function provider(request) {
  // All Worker subrequests terminate here. No network fallback, including payments.
  const url = new URL(request.url);
  if (url.href === 'https://mixmedia.tech/api/v1/user/balance' && request.method === 'GET' &&
      request.headers.get('authorization') === 'Bearer local-key') {
    polls++;
    return mock.balance();
  }
  if (url.href === 'https://api.telegram.org/botfake-token/sendMessage' && request.method === 'POST') {
    messages.push(await request.json());
    return mock.notify();
  }
  const event = { url: url.origin + url.pathname, method: request.method };
  calls.push(event);
  if (url.href === 'https://api.resend.com/emails' && request.method === 'POST') {
    event.type = 'support';
    event.body = await request.json();
    return mock.mail ? mock.mail() : Response.json({ id: 'local' });
  }
  if (url.origin === 'https://mixmedia.tech' &&
      request.headers.get('authorization') === 'Bearer local-key') {
    if (url.pathname === '/api/v1/files/upload' && request.method === 'POST') {
      await request.arrayBuffer(); // Drain multipart bodies before responding, including large mocks.
      event.type = 'upload';
      return mock.upload();
    }
    if (url.pathname === '/api/v1/jobs/createTask' && request.method === 'POST') {
      event.type = 'create';
      event.key = request.headers.get('Idempotency-Key');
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

function localWorker(settings = {}, resourcePersistencePath) {
  const options = {
    modules: [config.main, 'src/recovery.js', 'src/sql-time.mjs', 'src/budget.mjs','src/limits.mjs','src/jobs.mjs','src/monitor.mjs','src/support.mjs'].map(path => ({ type: 'ESModule', path })), cf: false,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    d1Databases: ['DB'], outboundService: provider,
    bindings: {
      MM_QUEUE_KEY: 'ab'.repeat(32), MIXMEDIA_WEBHOOK_SECRET:'whsec_local', MIXMEDIA_API_KEY: 'local-key', RESEND_API_KEY: 'local-mail', SUPPORT_RATE_KEY: 'cd'.repeat(32), ROBOKASSA_MERCHANT_LOGIN: 'local-shop',
      ROBOKASSA_TEST_PASSWORD_1: 'local-one', ROBOKASSA_TEST_PASSWORD_2: 'local-two',
      ROBOKASSA_PASSWORD_2: 'local-result', ...settings
    }
  };
  if (postgresRuntime || sqliteRuntime) {
    return nodeHarness.createNodeWorker(require('../src/index.js').default, options.bindings, resourcePersistencePath,
      postgresRuntime ? require('./postgres-harness.mjs').fixtureDB(resourcePersistencePath) : undefined);
  }
  return new Miniflare({...convertV4MiniflareOptions(options), resourcePersistencePath});
}

async function setupSchema(db, beforeMigration) {
  if (postgresRuntime) return db.setup(beforeMigration);
  await db.exec(readFileSync('tests/legacy-schema.sql','utf8').trim());
  await db.exec("INSERT INTO users(id) VALUES ('fixture')");
  if (beforeMigration) await beforeMigration(db);
  for (const name of ['0001_order_recovery.sql', '0002_unique_invoice.sql']) {
    const migration = readFileSync('migrations/' + name, 'utf8');
    await db.exec(migration.replace(/^--.*$/gm, '').trim());
  }
}

async function setupBudget(database) {
  if (postgresRuntime) return database.budget();
  for (const name of ['0003_mixmedia_budget.sql','0004_mixmedia_jobs.sql','0005_order_consents.sql','0006_operator_monitor.sql','0007_support_limits.sql']) {
    const sql = readFileSync('migrations/'+name, 'utf8');
    for (const statement of sql.split('-- statement')) {
      await database.prepare(statement.replace(/^--.*$/gm, '').trim()).run();
    }
  }
}

async function tick(worker, scheduledTime = Date.now()) {
  const service = await worker.getWorker();
  const result = await service.scheduled({ cron: '* * * * *', scheduledTime });
  assert.equal(result.outcome, 'ok');
}

before(async () => {
  if (postgresRuntime || sqliteRuntime) restoreMockFetch = nodeHarness.installMockFetch(provider);
  mf = localWorker({ PAID_GENERATION_ENABLED: 'true' });
  db = (await mf.getBindings()).DB;
  await setupSchema(db);
  await setupBudget(db);
});
after(async () => { try { await mf?.dispose(); } finally { restoreMockFetch?.(); } });

beforeEach(async () => {
  calls = [];
  polls = 0;
  messages = [];
  mock = { balance: () => balanceReply('99.0000'), notify: () => Response.json({ ok: true }), upload: uploaded, create: accepted, status: () => Response.json({ taskId:'local-task', state: 'running' }) };
  await db.exec(['DELETE FROM support_attempts','DELETE FROM monitor_events','DELETE FROM mm_slots','DELETE FROM mm_pause','DELETE FROM mixmedia_holds', 'DELETE FROM order_access_tokens', 'DELETE FROM orders', 'DELETE FROM users',
    'DELETE FROM payment_events', 'DROP TRIGGER IF EXISTS deny_update'].join(';\n'));
  await db.exec("INSERT INTO users(id) VALUES ('fixture')");
  await db.prepare(`INSERT INTO orders
    (id, user_id, amount_kopecks, status, video_mode, duration, resolution, prompt, payment_provider, provider_payment_id)
    VALUES (?,'fixture',2900,'paid','standard',5,'480p','local description','robokassa','123456789')`)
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
  mock.status = () => Response.json({ data: { taskId: 'local-task', state: 'failed', failMsg: 'private' } });
  assert.equal((await status()).status, 'FAILED');
  assert.equal((await start()).status, 'FAILED');
  assert.equal((await row()).status, 'failed');
  assert.deepEqual(types(), ['upload', 'create', 'status', 'status']);
});

for (const lateState of ['failed', 'success']) {
  test('video: first completion survives an overlapping ' + lateState + ' poll', { timeout: 10000 }, async () => {
    await start();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    mock.status = async () => {
      entered.resolve();
      await release.promise;
      return Response.json({ taskId: 'local-task', state: lateState, videoUrl: 'https://example.invalid/late.mp4' });
    };
    const late = status();
    const videoUrl = 'https://example.invalid/first.mp4';
    let deadline;
    try {
      await entered.promise;
      mock.status = () => Response.json({ taskId: 'local-task', state: 'success', videoUrl });
      const result = await post('generation-status', { ...access, requestId: 'wrong' });
      assert.equal(calls.at(-1).id, 'local-task');
      assert.deepEqual(result, { http: 200, status: 'COMPLETED', videoUrl });
      const saved = await row();
      assert.equal(saved.video_url_until - Date.parse(saved.updated_at + 'Z') / 1000, 86400);
      // Advance the persisted deadline to simulate an almost-expired link.
      await db.exec('UPDATE orders SET video_url_until=unixepoch()+60');
      deadline = (await row()).video_url_until;
    } finally {
      release.resolve();
    }
    const result = await late;
    if (lateState === 'failed') assert.equal(result.http, 409);
    else assert.equal(result.videoUrl, videoUrl);
    assert.equal((await start()).status, 'COMPLETED');
    assert.equal((await status()).videoUrl, videoUrl);
    assert.equal((await row()).video_url_until, deadline);
    await db.exec('UPDATE orders SET video_url_until=unixepoch()');
    assert.deepEqual(await status(), { http: 200, status: 'VIDEO_EXPIRED' });
    await tick(mf);
    assert.equal((await row()).video_url, null);
    assert.equal((await status()).status, 'VIDEO_EXPIRED');
    assert.deepEqual(types(), ['upload', 'create', 'status', 'status']);
  });
}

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
  custom: [49, 89, 79, 139, 99, 169, 119, 199, 149, 269],
  animate: [19, 29, 29, 39, 39, 49, 49, 59]
};
const html = readFileSync('public/index.html', 'utf8');
const priceTable = html.match(/const prices = (\{[\s\S]*?\n  \});/)[1];
const uiPrices = JSON.parse(priceTable.replace(/^\s*(\w+):/gm, '"$1":'));
for (const [mode, amounts] of Object.entries(prices)) {
  for (const [i, price] of amounts.entries()) {
    const duration = [5, 8, 10, 12, 15][Math.floor(i / 2)];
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
  await db.exec("INSERT INTO orders (id,user_id,amount_kopecks,status,video_mode,duration,resolution,prompt,payment_provider) VALUES ('second','fixture',2900,'paid','standard',5,'480p','local','robokassa')");
  await db.prepare("INSERT INTO order_access_tokens (id,order_id,token_hash,expires_at,created_at) VALUES ('other','second',?,datetime('now','+1 day'),datetime('now'))")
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

// Additional recovery tests on the migrated local D1 database.
function request(path, body, cookie, origin = site) {
  return mf.dispatchFetch(site + '/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie || '' },
    body: body && JSON.stringify(body)
  });
}

async function checkout() {
  const response = await request('create-order', {
    recovery: true, mode: 'custom', duration: 5, resolution: '480p',
    email: 'local@example.invalid', prompt: 'original', expectedPriceRubles: 49,
    imageCount: 2, test: false, payment_provider: 'robokassa'
  });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.test, true);
  assert.ok(!('accessToken' in result));
  const set = response.headers.get('set-cookie');
  assert.match(set, /^__Host-tv-/);
  for (const flag of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=2592000']) {
    assert.ok(set.includes(flag));
  }
  return { id: result.orderId, cookie: set.split(';')[0], invoice: new URL(result.paymentUrl).searchParams.get('InvId') };
}

function notifyPayment(invoice, amount, secret) {
  const SignatureValue = createHash('md5').update([amount, invoice, secret].join(':')).digest('hex');
  return mf.dispatchFetch(site + '/api/robokassa-result', {
    method: 'POST', body: new URLSearchParams({ InvId: invoice, OutSum: amount, SignatureValue })
  });
}

test('recovery: browser cookie persists, is order-specific and cannot be used cross-origin', async () => {
  const first = await checkout();
  const second = await checkout();
  const key = (id, cookie, origin) => request('order-photo-key', { orderId: id }, cookie, origin);
  assert.equal((await key(first.id)).status, 403);
  assert.equal((await key(first.id, second.cookie)).status, 403);
  assert.equal((await key(first.id, first.cookie, 'https://www.trendvideo-ai.ru')).status, 403);
  const a = await key(first.id, first.cookie);
  assert.equal(a.headers.get('cache-control'), 'no-store');
  const data = await a.json();
  assert.equal(data.count, 2);
  assert.equal(Buffer.from(data.key, 'base64').length, 32);
  assert.equal((await (await key(first.id, first.cookie)).json()).key, data.key);
  assert.notEqual((await (await key(second.id, second.cookie)).json()).key, data.key);
  const res = await request('order?id=' + first.id, null, first.cookie);
  assert.equal(res.status, 200);
  assert.doesNotMatch(await res.text(), /accessToken|token_hash|"key"/);
  await db.prepare('UPDATE orders SET photo_key_until=unixepoch()-1 WHERE id=?').bind(first.id).run();
  assert.equal((await key(first.id, first.cookie)).status, 403);
  assert.equal((await request('order?id=' + first.id, null, first.cookie)).status, 200);
  await db.exec("UPDATE order_access_tokens SET expires_at=datetime('now', '-1 hour')");
  assert.equal((await key(second.id, second.cookie)).status, 403);
  assert.equal((await request('order?id=' + first.id, null, first.cookie)).status, 403);
});

test('recovery: signed test payment is idempotent and can never submit or release photos', async () => {
  const { id, cookie, invoice } = await checkout();
  assert.equal((await notifyPayment(invoice, '49.00', 'local-result')).status, 403);
  assert.equal((await notifyPayment(invoice, '50.00', 'local-two')).status, 400);
  for (let i = 0; i < 2; i++) {
    assert.equal((await notifyPayment(invoice, '49.00', 'local-two')).status, 200);
  }
  assert.equal((await db.prepare('SELECT count(*) AS n FROM payment_events').first()).n, 1);
  const order = await (await request('order?id=' + id, null, cookie)).json();
  assert.equal(order.status, 'paid');
  assert.equal(order.test, true);
  assert.equal(order.canStart, false);
  assert.equal((await request('order-photo-key', { orderId: id }, cookie)).status, 403);
  assert.equal((await request('start-generation', { orderId: id, images: [photo, photo] }, cookie)).status, 403);
  assert.deepEqual(calls, []);
});

test('recovery: paid fixture resumes with original prompt and two photos, video survives provider outage', async () => {
  const { id, cookie, invoice } = await checkout();
  await db.prepare("UPDATE orders SET payment_provider='robokassa' WHERE id=?").bind(id).run();
  assert.equal((await notifyPayment(invoice, '49.00', 'local-two')).status, 403);
  assert.equal((await notifyPayment(invoice, '49.00', 'local-result')).status, 200);
  const order = await (await request('order?id=' + id, null, cookie)).json();
  assert.equal(order.test, false);
  assert.equal(order.canStart, true);
  const launch = (images, origin) => request('start-generation', { orderId: id, images, prompt: 'changed' }, cookie, origin);
  assert.equal((await launch([photo])).status, 400);
  assert.equal((await launch([photo, photo], 'https://www.trendvideo-ai.ru')).status, 400);
  assert.equal((await launch([photo, photo])).status, 200);
  assert.equal(calls[2].body.input.prompt, 'original');
  assert.equal((await request('order-photo-key', { orderId: id }, cookie)).status, 403);
  mock.status = () => Response.json({ taskId: 'local-task', state: 'success', videoUrl: 'https://example.invalid/video.mp4' });
  const poll = async () => (await request('generation-status', { orderId: id, preferSaved: true }, cookie)).json();
  const source=(auth=cookie,origin=site)=>request('sound-source',{orderId:id},auth,origin);
  assert.equal((await source()).status,403);
  assert.equal((await poll()).status, 'COMPLETED');
  assert.equal((await source('')).status,403);
  assert.equal((await source(cookie,'https://foreign.invalid')).status,403);
  assert.equal((await (await source()).json()).videoUrl,'https://example.invalid/video.mp4');
  assert.equal((await (await source()).json()).videoUrl,'https://example.invalid/video.mp4');
  mock.status = () => Response.error();
  assert.equal((await poll()).videoUrl, 'https://example.invalid/video.mp4');
  assert.equal((await request('generation-status', { orderId: id, preferSaved: true })).status, 400);
  assert.deepEqual(types(), ['upload', 'upload', 'create', 'status']);
  await db.prepare('UPDATE orders SET video_url_until=unixepoch()-1 WHERE id=?').bind(id).run();
  mock.status = () => Response.json({ taskId: 'local-task', state: 'success', videoUrl: 'https://example.invalid/updated.mp4' });
  assert.equal((await poll()).status, 'VIDEO_EXPIRED');
  assert.equal((await source()).status,403);
  assert.equal((await (await launch([photo, photo])).json()).status, 'COMPLETED');
  assert.deepEqual(types(), ['upload', 'upload', 'create', 'status']);
});

test('recovery: legacy bearer receives a bounded cookie, missing credentials never authorize playback', async () => {
  const response = await mf.dispatchFetch(site + '/api/order?id=local-order', {
    headers: { Authorization: 'Bearer ' + access.accessToken }
  });
  const set = response.headers.get('set-cookie');
  assert.ok(Number(set.match(/Max-Age=(\d+)/)[1]) <= 86400);
  assert.equal((await request('order?id=local-order', null, set.split(';')[0])).status, 200);
  assert.equal((await request('order?id=local-order')).status, 400);
});

test('recovery: late callbacks preserve start time, ambiguous job only accepts a verified single link', async () => {
  const { reconciliationSql } = await import('../scripts/reconcile.mjs');
  mock.create = () => Response.error();
  assert.equal((await start()).status, 'START_PENDING');
  const pending = await row();
  assert.equal(pending.generation_phase, 'submitting');
  const options = { order: access.orderId, attempt: pending.generation_attempt_id, action: 'attach',
    task: 'local-task', ticket: 'SUP-42', verified: true };
  const apply = params => db.prepare(reconciliationSql(params)).first();
  assert.throws(() => reconciliationSql({ ...options, verified: false }));
  assert.throws(() => reconciliationSql({ ...options, task: "invalid'" }));
  assert.equal(await apply(options), null);
  await db.exec("UPDATE orders SET updated_at=datetime('now','-2 days'),submission_started_at=datetime('now','-1 day')");
  const stale = await row();
  assert.equal((await notifyPayment('123456789', '29.00', 'local-result')).status, 200);
  assert.equal((await row()).updated_at, stale.updated_at);
  assert.equal((await row()).generation_started_at, stale.generation_started_at);
  assert.equal(await apply({ ...options, action: 'release-preparing', task: undefined }), null);
  assert.equal(await apply({ ...options, attempt: 'stale-attempt' }), null);
  assert.equal((await start()).http, 409);
  await db.exec("INSERT INTO orders (id,user_id,amount_kopecks,generation_task_id) VALUES ('taken','fixture',2900,'taken-task')");
  assert.equal(await apply({ ...options, task: 'taken-task' }), null);
  assert.equal((await apply(options)).generation_phase, 'reconciled');
  assert.equal(await apply(options), null);
  assert.equal((await start()).requestId, 'local-task');
  mock.status = () => Response.json({ taskId: 'local-task', state: 'success', videoUrl: 'https://example.invalid/verified.mp4' });
  assert.equal((await status()).status, 'COMPLETED');
  assert.deepEqual(types(), ['upload', 'create', 'status']);
});

test('recovery: a manually retired upload cannot submit or release a newer attempt', { timeout: 10000 }, async () => {
  const { reconciliationSql } = await import('../scripts/reconcile.mjs');
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  mock.upload = async () => { entered.resolve(); await resume.promise; return uploaded(); };
  const old = start();
  try {
    await entered.promise;
    const pending = await row();
    assert.equal(pending.generation_phase, 'preparing');
    await db.exec("UPDATE orders SET generation_started_at=datetime('now','-2 days')");
    const sql = reconciliationSql({ action: 'release-preparing', attempt: pending.generation_attempt_id,
      order: access.orderId, ticket: 'SUP-99', verified: true });
    assert.equal((await db.prepare(sql).first()).status, 'paid');
    mock.upload = uploaded;
    assert.equal((await start()).status, 'IN_QUEUE');
  } finally { resume.resolve(); }
  assert.equal((await old).status, 'START_PENDING');
  assert.equal((await row()).generation_task_id, 'local-task');
  assert.deepEqual(types(), ['upload', 'upload', 'create']);
});

test('recovery: support receives the order number and no access token', async () => {
  const result = await post('support', { email: 'local@example.invalid', message: 'Help', order: access.orderId });
  assert.equal(result.ok, true);
  assert.equal(calls[0].type, 'support');
  assert.ok(calls[0].body.text.includes(access.orderId));
  assert.ok(!calls[0].body.text.includes(access.accessToken));
});

test('recovery: simulated live checkout is server-only and uses separate signature material', async () => {
  const local = localWorker({ ...budgetFixture, ROBOKASSA_MODE: 'live', ROBOKASSA_PASSWORD_1: 'local-sign', PAID_GENERATION_ENABLED: 'true' });
  try {
    const database = (await local.getBindings()).DB;
    await setupSchema(database);
    await setupBudget(database);
    await tick(local);
    const order = { mode: 'standard', duration: 5, resolution: '480p', email: 'local@example.invalid',
      expectedPriceRubles: 29, prompt: 'example', imageCount: 1, test: true,
      expectedTest: false, confirmLive: true, consentAccepted: true, personalDataConsentAccepted: true, consentVersion: '074d11971c66c8d971502d0ea7098779cdf03c85:672b6c090ef451ed5d76ee4c86bd6b7dc3b8e608:78ce32829c4ece278ec3e6468c29251008e62f90', checkoutId: crypto.randomUUID() };
    const create = recovery => local.dispatchFetch(site + '/api/create-order', {
      method: 'POST', headers: { Origin: site, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...order, recovery })
    });
    assert.equal((await create(false)).status, 400);
    const created = await (await create(true)).json();
    assert.equal(created.test, false);
    assert.ok(!created.accessToken);
    const params = new URL(created.paymentUrl).searchParams;
    assert.equal(params.has('IsTest'), false);
    const expected = createHash('md5').update('local-shop:29.00:' + params.get('InvId') + ':local-sign').digest('hex');
    assert.equal(params.get('SignatureValue'), expected.toUpperCase());
    const saved = await database.prepare('SELECT status, payment_provider FROM orders WHERE id=?')
      .bind(created.orderId).first();
    assert.equal(saved.payment_provider, 'robokassa');
    assert.equal(saved.status, 'created');
    assert.deepEqual(calls, []);
  } finally { await local.dispose(); }
});

test('recovery: never display a different provider task or unsafe video URL', async () => {
  await start();
  mock.status = () => Response.json({ state: 'success', taskId: 'other', videoUrl: 'https://example.invalid/other' });
  assert.equal((await status()).http, 502);
  mock.status = () => Response.json({ taskId: 'local-task', state: 'success', videoUrl: 'javascript:alert(1)' });
  assert.equal((await status()).status, 'IN_PROGRESS');
  assert.equal((await row()).video_url, null);
  assert.equal((await row()).status, 'generating');
});

test('recovery: legacy ambiguous orders can only be linked, never reopened', async () => {
  const { reconciliationSql } = await import('../scripts/reconcile.mjs');
  await db.exec("UPDATE orders SET status='generating', updated_at=datetime('now','-2 days')");
  const legacy = { order: access.orderId, attempt: 'legacy', verified: true, ticket: 'SUP-101' };
  assert.throws(() => reconciliationSql({ ...legacy, action: 'release-preparing' }));
  assert.equal((await start()).status, 'START_PENDING');
  const sql = reconciliationSql({ ...legacy, action: 'attach', task: 'old-task' });
  assert.equal((await db.prepare(sql).first()).generation_phase, 'reconciled');
  assert.equal((await start()).requestId, 'old-task');
  assert.deepEqual(calls, []);
});

const liveFixture = { ROBOKASSA_MODE: 'live', ROBOKASSA_PASSWORD_1: 'local-sign' };
function liveInvoice() {
  return { recovery: true, mode: 'standard', duration: 5, resolution: '480p', prompt: 'local',
    expectedPriceRubles: 29, imageCount: 1, email: 'buyer@example.invalid',
    expectedTest: false, confirmLive: true, consentAccepted: true, personalDataConsentAccepted: true, consentVersion: '074d11971c66c8d971502d0ea7098779cdf03c85:672b6c090ef451ed5d76ee4c86bd6b7dc3b8e608:78ce32829c4ece278ec3e6468c29251008e62f90', checkoutId: crypto.randomUUID() };
}
function api(worker, path, data) {
  return worker.dispatchFetch(site + '/api/' + path, {
    method: data ? 'POST' : 'GET', headers: { Origin: site, 'Content-Type': 'application/json' },
    body: data && JSON.stringify(data)
  });
}

test('checkout: config returns only the server mode and availability, a stale live page stops', async () => {
  const config = await api(mf, 'checkout-config');
  assert.equal(config.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await config.json(), { test: true, available: true });
  assert.equal((await api(mf, 'create-order', liveInvoice())).status, 409);
  assert.deepEqual(calls, []);
});

test('checkout: simulated live requires explicit confirmation and consistent mode, concurrent copies create one invoice', async () => {
  const worker = localWorker({ ...budgetFixture, ...liveFixture, PAID_GENERATION_ENABLED: 'true' });
  try {
    const database = (await worker.getBindings()).DB;
    await setupSchema(database);
    await setupBudget(database);
    await tick(worker);
    assert.deepEqual(await (await api(worker, 'checkout-config')).json(), { test: false, available: true });
    const invoice = liveInvoice();
    const create = body => api(worker, 'create-order', { ...invoice, ...body });
    for (const body of [{ confirmLive: false }, { confirmLive: undefined }, { expectedTest: true }, { expectedTest: undefined }]) {
      assert.equal((await create(body)).status, 409);
    }
    for (const checkoutId of [undefined, 'invalid', null]) assert.equal((await create({ checkoutId })).status, 400);
    for (const body of [{ consentAccepted: false }, { consentAccepted: undefined }, { personalDataConsentAccepted: false }, { personalDataConsentAccepted: undefined }, { personalDataConsentAccepted: 'true' }]) {
      assert.equal((await create(body)).status, 400);
    }
    for (const consentVersion of [undefined, 'obsolete']) assert.equal((await create({ consentVersion })).status, 409);
    assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM orders').first()).n, 0);
    assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM order_consents').first()).n, 0);
    const responses = await Promise.all(Array.from({ length: 8 }, () => create({})));
    assert.equal(responses.filter(response => response.status === 200).length, 1);
    const repeated = responses.filter(response => response.status === 409);
    assert.equal(repeated.length, 7);
    for (const response of repeated) {
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal((await response.json()).paymentUrl, undefined);
    }
    assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM orders').first()).n, 1);
    assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM order_access_tokens').first()).n, 1);
    const accepted = await database.prepare('SELECT * FROM order_consents').all();
    assert.equal(accepted.results.length, 1);
    const evidence = accepted.results[0];
    assert.equal(evidence.order_id, invoice.checkoutId);
    assert.equal(evidence.document_version, invoice.consentVersion);
    assert.equal(evidence.purpose, 'video_order');
    assert.equal(evidence.offer_accepted, 1);
    assert.equal(evidence.data_accepted, 1);
    assert.ok(evidence.accepted_at > 0);
    assert.deepEqual(calls, []);
  } finally { await worker.dispose(); }
});

test('pause: default denies new live invoices and paid starts, accepts callbacks and preserves playback', async () => {
  const worker = localWorker(liveFixture);
  try {
    const database = (await worker.getBindings()).DB;
    await setupSchema(database);
    assert.deepEqual(await (await api(worker, 'checkout-config')).json(), { test: false, available: false });
    assert.equal((await api(worker, 'create-order', liveInvoice())).status, 503);
    await database.exec("INSERT INTO orders (id, user_id, status, amount_kopecks, video_mode, duration, resolution, prompt, payment_provider, provider_payment_id) VALUES ('local-order','fixture','created',2900,'standard',5,'480p','local','robokassa','123456789')");
    await database.prepare("INSERT INTO order_access_tokens (order_id,token_hash,expires_at) VALUES ('local-order',?,datetime('now','+1 day'))").bind(tokenHash).run();
    const SignatureValue = createHash('md5').update('29.00:123456789:local-result').digest('hex');
    const result = await worker.dispatchFetch(site + '/api/robokassa-result', {
      method: 'POST', body: new URLSearchParams({ InvId: '123456789', OutSum: '29.00', SignatureValue })
    });
    assert.equal(await result.text(), 'OK123456789');
    const info = await (await worker.dispatchFetch(site + '/api/order?id=local-order', {
      headers: { Authorization: 'Bearer ' + access.accessToken }
    })).json();
    assert.equal(info.status, 'paid');
    assert.equal(info.generationEnabled, false);
    assert.equal(info.canStart, false);
    const paused = await api(worker, 'start-generation', { ...startBody, PAID_GENERATION_ENABLED: 'true' });
    assert.equal(paused.status, 503);
    assert.equal((await paused.json()).status, 'GENERATION_PAUSED');
    assert.deepEqual(await database.prepare('SELECT status, generation_attempt_id FROM orders').first(),
      { status: 'paid', generation_attempt_id: null });
    await database.exec("UPDATE orders SET status='generating'");
    assert.equal((await (await api(worker, 'start-generation', startBody)).json()).status, 'START_PENDING');
    await database.exec("UPDATE orders SET status='completed', generation_task_id='mock', video_url='https://video.invalid/movie', video_url_until=unixepoch()+120");
    assert.equal((await (await api(worker, 'generation-status', { ...access, preferSaved: true })).json()).status, 'COMPLETED');
    assert.deepEqual(calls, []);
  } finally { await worker.dispose(); }
});

test('pause: only the exact enabled value plus a provider key can open live checkout', async () => {
  for (const settings of [{ PAID_GENERATION_ENABLED: 'false' }, { PAID_GENERATION_ENABLED: '1' },
    { PAID_GENERATION_ENABLED: 'true', MIXMEDIA_API_KEY: '' }]) {
    const worker = localWorker({ ...liveFixture, ...settings });
    try {
      assert.deepEqual(await (await api(worker, 'checkout-config')).json(), { test: false, available: false });
      assert.equal((await api(worker, 'create-order', liveInvoice())).status, 503);
    } finally { await worker.dispose(); }
  }
  assert.deepEqual(calls, []);
});

test('migration: keeps six legacy states intact and enforces unique order and task IDs', async () => {
  const worker = localWorker();
  try {
    const database = (await worker.getBindings()).DB;
    const legacy = [['created', null], ['paid', null], ['generating', null],
      ['generating', 'task-3'], ['completed', 'task-4'], ['failed', 'task-5']];
    const select = 'SELECT id, status, generation_task_id, provider_payment_id FROM orders ORDER BY id';
    let original;
    await setupSchema(database, async old => {
      for (const [i, [state, task]] of legacy.entries()) {
        await old.prepare("INSERT INTO orders (id,user_id,amount_kopecks,status,generation_task_id,provider_payment_id) VALUES (?,'fixture',2900,?,?,?)")
          .bind('order-' + i, state, task, String(1000 + i)).run();
      }
      original = (await old.prepare(select).all()).results;
    });
    assert.equal(original.length, 6);
    assert.deepEqual((await database.prepare(select).all()).results, original);
    const columns = (await database.prepare('PRAGMA table_info(orders)').all()).results;
    assert.equal(columns.find(field => field.name === 'id').pk, 1);
    assert.equal(columns.length, 24);
    assert.ok(columns.slice(14).every(field => field.notnull === 0));
    const indexes = (await database.prepare('PRAGMA index_list(orders)').all()).results;
    assert.deepEqual(indexes.map(i => i.name).filter(n => n.startsWith('orders_')).sort(),
      ['orders_distinct_invoice', 'orders_distinct_task', 'orders_pending_start', 'orders_video_expiry']);
    await assert.rejects(database.prepare("INSERT INTO orders (id,user_id,amount_kopecks) VALUES ('order-1','fixture',2900)").run(), postgresRuntime ? {code:'23505'} : /UNIQUE/);
    await assert.rejects(database.prepare("UPDATE orders SET generation_task_id='task-3' WHERE id='order-2'").run(), postgresRuntime ? {code:'23505'} : /UNIQUE/);
    assert.deepEqual((await database.prepare(select).all()).results, original);
    assert.deepEqual(calls, []);
  } finally { await worker.dispose(); }
});

test('D1: integer expiry works for access, photo recovery, submission and polling', async () => {
  await db.exec("UPDATE order_access_tokens SET expires_at=unixepoch()+3600");
  await db.exec("UPDATE orders SET photo_count=1, photo_key_until=unixepoch()+3600");
  const res = await mf.dispatchFetch(site + '/api/order?id=local-order', {
    headers: { Authorization: 'Bearer ' + access.accessToken }
  });
  assert.equal(res.status, 200);
  const set = res.headers.get('set-cookie');
  const seconds = Number(set.match(/Max-Age=(\d+)/)[1]);
  assert.ok(seconds > 0 && seconds <= 3600);
  const cookie = set.split(';')[0];
  const body = { orderId: access.orderId };
  assert.equal((await request('order-photo-key', body, cookie)).status, 200);
  assert.equal((await request('start-generation', { ...body, images: [photo] }, cookie)).status, 200);
  assert.equal((await request('generation-status', body, cookie)).status, 200);
  assert.deepEqual(types(), ['upload', 'create', 'status']);
});

test('D1: expired Unix seconds, milliseconds and malformed dates grant no access', async () => {
  await db.exec("UPDATE orders SET photo_count=1, photo_key_until=unixepoch()+3600");
  const cookie = '__Host-tv-local-order=' + access.accessToken;
  for (const expiry of ["unixepoch()-1", "unixepoch()", "unixepoch()*1000", "'not-a-date'"]) {
    await db.exec('UPDATE order_access_tokens SET expires_at=' + expiry);
    assert.equal((await request('order?id=local-order', null, cookie)).status, 403);
    assert.equal((await request('order-photo-key', { orderId: access.orderId }, cookie)).status, 403);
    assert.equal((await start()).http, 403);
    assert.equal((await status()).http, 403);
  }
  assert.equal((await row()).status, 'paid');
  assert.deepEqual(calls, []);
});

test('D1: legacy reconciliation enforces 15 minutes for both timestamp formats', async () => {
  const { reconciliationSql } = await import('../scripts/reconcile.mjs');
  const attach = reconciliationSql({ action: 'attach', order: access.orderId, attempt: 'legacy',
    verified: true, ticket: 'SUP-123', task: 'confirmed-task' });
  await db.exec("UPDATE orders SET status='generating'");
  for (const timestamp of ['unixepoch()', 'unixepoch()-600', "datetime('now','-10 minutes')", "'unknown'"]) {
    await db.exec('UPDATE orders SET updated_at=' + timestamp);
    assert.equal(await db.prepare(attach).first(), null);
    assert.equal((await start()).status, 'START_PENDING');
  }
  await db.exec('UPDATE orders SET updated_at=unixepoch()-900');
  assert.equal((await db.prepare(attach).first()).generation_phase, 'reconciled');
  assert.equal((await start()).requestId, 'confirmed-task');
  assert.deepEqual(calls, []);
});

test('D1: duplicate invoice blocked across providers, missing invoice allowed', async () => {
  const insert = invoice => db.prepare(`INSERT INTO orders
    (id,user_id,amount_kopecks,payment_provider,provider_payment_id)
    VALUES (?,'fixture',2900,'robokassa_test',?)`).bind(crypto.randomUUID(), invoice).run();
  await assert.rejects(insert('123456789'), /UNIQUE constraint failed: orders.provider_payment_id/);
  for (const invoice of [null, null, '', '']) await insert(invoice);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM orders').first()).n, 5);
  assert.deepEqual(calls, []);
});

test('D1: pre-existing invoice conflict stops migration and callback without choosing a customer', async () => {
  const worker = localWorker();
  try {
    const database = (await worker.getBindings()).DB;
    await assert.rejects(setupSchema(database, async old => {
      await old.exec(`INSERT INTO orders (id,user_id,amount_kopecks,payment_provider,provider_payment_id) VALUES ('a','fixture',2900,'robokassa','123456789'),('b','fixture',2900,'robokassa','123456789')`);
    }), /UNIQUE constraint failed: orders.provider_payment_id/);
    const SignatureValue = createHash('md5').update('29.00:123456789:local-result').digest('hex');
    const result = await worker.dispatchFetch(site + '/api/robokassa-result', {
      method: 'POST', body: new URLSearchParams({ InvId: '123456789', OutSum: '29.00', SignatureValue })
    });
    assert.equal(result.status, 409);
    assert.equal((await database.prepare("SELECT COUNT(*) AS n FROM orders WHERE status='created'").first()).n, 2);
    assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM payment_events').first()).n, 0);
    assert.deepEqual(calls, []);
  } finally { await worker.dispose(); }
});

test('D1: migrations preserve 15 existing text expiries and foreign keys', async () => {
  const worker = localWorker();
  try {
    const database = (await worker.getBindings()).DB;
    const select = 'SELECT id,expires_at,typeof(expires_at) AS kind FROM order_access_tokens ORDER BY id';
    let before;
    await setupSchema(database, async old => {
      await old.exec("INSERT INTO orders(id,user_id,amount_kopecks) VALUES ('old','fixture',2900)");
      await old.batch(Array.from({ length: 15 }, (_, i) => old.prepare(`INSERT INTO order_access_tokens
        (id,order_id,token_hash,expires_at) VALUES (?,'old',?,datetime('now',?))`)
        .bind('id-' + i, 'mock-' + i, (i - 7) + ' days')));
      before = (await old.prepare(select).all()).results;
    });
    assert.equal(before.length, 15);
    assert.ok(before.every(r => r.kind === 'text'));
    assert.deepEqual((await database.prepare(select).all()).results, before);
    assert.deepEqual((await database.prepare('PRAGMA foreign_key_check').all()).results, []);
    assert.deepEqual(calls, []);
  } finally { await worker.dispose(); }
});
test('all seven tables: both migrations preserve values, references, indexes and constraints', async () => {
  const worker = localWorker();
  try {
    const local = (await worker.getBindings()).DB;
    const tables = ['users','orders','order_access_tokens','payment_events','balances','balance_transactions','order_recovery_codes'];
    const all = async sql => (await local.prepare(sql).all()).results;
    const original = {};
    let indexes;
    await setupSchema(local, async old => {
      await old.exec([
        "INSERT INTO orders(id,user_id,amount_kopecks,status,provider_payment_id) VALUES ('a','fixture',2900,'paid','1001'),('b','fixture',4900,'generating','1002')",
        "INSERT INTO payment_events(id,provider,provider_event_id,status) VALUES ('e','mock','evt','paid')",
        "INSERT INTO order_access_tokens(id,order_id,token_hash,expires_at) VALUES ('key','a','fake-token',datetime('now','+1 day'))",
        "INSERT INTO balances(user_id,amount_kopecks) VALUES ('fixture',10000)",
        "INSERT INTO balance_transactions(id,user_id,order_id,type,amount_kopecks,idempotency_key) VALUES ('t1','fixture',null,'topup',10000,'k1'),('t2','fixture','a','purchase',2900,'k2'),('t3','fixture','a','refund',2900,'k3')",
        "INSERT INTO order_recovery_codes(id,order_id,code_hash,expires_at,attempts,used_at) VALUES ('c1','a','mock1',unixepoch()+600,0,null),('c2','b','mock2',unixepoch()-120,2,unixepoch()-300)"
      ].join(';\n'));
      for (const t of tables) original[t]=await all('SELECT * FROM '+t+' ORDER BY rowid');
      indexes=await all("SELECT name,sql FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL ORDER BY name");
    });
    for (const t of tables) {
      const projection=Object.keys(original[t][0]).join(',');
      assert.deepEqual(await all('SELECT '+projection+' FROM '+t+' ORDER BY rowid'),original[t]);
    }
    const after=await all("SELECT name,sql FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL ORDER BY name");
    assert.deepEqual(after.filter(i=>indexes.some(b=>b.name===i.name)),indexes);
    assert.equal(after.length-indexes.length,4);
    assert.equal((await all('PRAGMA table_info(orders)')).length,24);
    assert.deepEqual(await all("PRAGMA foreign_key_check"),[]);
    // PRAGMA integrity_check runs separately on local SQLite. D1 does not support it.
    await assert.rejects(local.prepare("UPDATE balances SET amount_kopecks=-1").run(),postgresRuntime ? {code:'23514'} : /CHECK/);
    await assert.rejects(local.prepare("UPDATE balance_transactions SET idempotency_key='k1' WHERE id='t2'").run(),postgresRuntime ? {code:'23505'} : /UNIQUE/);
    await assert.rejects(local.prepare("UPDATE order_recovery_codes SET order_id='unknown'").run(),postgresRuntime ? {code:'23503'} : /FOREIGN KEY/);
    assert.deepEqual(calls,[]);
  } finally {await worker.dispose()}
});

async function withBudget(run, overrides = {}, seed) {
  const worker = localWorker({ ...liveFixture, ...budgetFixture, PAID_GENERATION_ENABLED: 'true', ...overrides });
  try {
    const database = (await worker.getBindings()).DB;
    await setupSchema(database, seed);
    await setupBudget(database);
    const check = async () => (await (await api(worker, 'checkout-config')).json()).available;
    const invoice = (changes = {}) => api(worker, 'create-order', { ...liveInvoice(), ...changes });
    const read = () => database.prepare('SELECT * FROM mixmedia_budget').first();
    const poll = async amount => {
      if (amount !== undefined) mock.balance = () => balanceReply(amount,(Number(amount)*Number(overrides.MIXMEDIA_USD_RUB || 100)).toFixed(4));
      await tick(worker);
    };
    await run({ worker, database, check, invoice, poll, read });
  } finally { await worker.dispose(); }
}

test('budget: fresh snapshots only, top-up resumes, missing consent and unsupported durations stop before billing', async () => {
  await withBudget(async ({ database, check, invoice, poll }) => {
    assert.equal(await check(), false);
    assert.equal((await invoice()).status, 503);
    await poll('1.1106');
    assert.equal(await check(), false);
    await poll('1.1107');
    assert.equal(await check(), true);
    assert.equal((await invoice({ consentAccepted: false })).status, 400);
    for (const mode of ['standard','animate']) {
      assert.equal((await invoice({ mode, duration:15, expectedPriceRubles:149 })).status, 400);
    }
    await database.exec('UPDATE mixmedia_state SET observed_at=unixepoch()-121');
    assert.equal((await invoice()).status, 503);
    assert.equal(await check(), false);
    assert.equal((await database.prepare('SELECT count(*) AS n FROM orders').first()).n, 0);
    await poll('3.0000');
    assert.equal((await invoice()).status, 200);
    assert.equal(polls, 3);
    assert.deepEqual(calls, []);
  });
});

test('budget: price all 26 combinations at provider cost and keep customer prices unchanged', async () => {
  await withBudget(async ({ invoice, poll, read }) => {
    await poll('100.0000');
    let held = 0;
    for (const [mode, amounts] of Object.entries(prices)) {
      for (const [i, expectedPriceRubles] of amounts.entries()) {
        const duration = [5,8,10,12,15][Math.floor(i / 2)];
        const resolution = i % 2 ? '720p' : '480p';
        const response = await invoice({ mode, duration, resolution, expectedPriceRubles, imageCount: mode === 'custom' ? 2 : 1 });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).amountRubles, expectedPriceRubles);
        held += Math.ceil(duration * (mode === 'custom' ? [6195,13020] : [1144,2600])[i%2] / 100)*10;
        assert.equal((await read()).held_u, held);
      }
    }
    assert.deepEqual(calls, []);
  });
});

test('budget: one of 12 distinct competing invoices fits, no orphan access or payment URL', async () => {
  await withBudget(async ({ database, invoice, poll, read }) => {
    await poll('1.1107');
    const attempts = await Promise.all(Array.from({ length: 12 }, () => invoice()));
    assert.equal(attempts.filter(r => r.status === 200).length, 1);
    for (const response of attempts.filter(r => r.status !== 200)) {
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal((await response.json()).paymentUrl, undefined);
    }
    for (const name of ['orders', 'order_access_tokens', 'mixmedia_holds']) {
      assert.equal((await database.prepare('SELECT count(*) AS n FROM ' + name).first()).n, 1);
    }
    assert.equal((await read()).held_u, 580);
    await poll('1.1687');
    assert.equal((await invoice()).status, 200);
    assert.equal((await read()).held_u, 1160);
  });
});

test('budget: repeated callbacks, START_PENDING and uploads retain a single hold; release needs later reading', async () => {
  await withBudget(async ({ worker, database, invoice, poll, read, check }) => {
    await poll('1.1107');
    const res = await invoice();
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const { orderId, paymentUrl } = await res.json();
    const InvId = new URL(paymentUrl).searchParams.get('InvId');
    const SignatureValue = createHash('md5').update('29.00:' + InvId + ':local-result').digest('hex');
    const notify = () => worker.dispatchFetch(site + '/api/robokassa-result', {
      method: 'POST', body: new URLSearchParams({ InvId, OutSum: '29.00', SignatureValue })
    });
    await database.exec("UPDATE orders SET created_at=datetime('now','-90 days')");
    assert.equal(await check(), false);
    mock.balance = () => Response.error();
    await poll();
    assert.equal((await notify()).status, 200);
    assert.equal((await notify()).status, 200);
    const request = async path => (await worker.dispatchFetch(site + '/api/' + path, {
      method: 'POST', headers: { Cookie: cookie, Origin: site, 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, images: [photo] })
    })).json();
    mock.upload = () => Response.error();
    assert.equal((await request('start-generation')).status, 'UPLOAD_FAILED');
    assert.equal((await read()).held_u, 580);
    mock.upload = uploaded;
    mock.create = () => Response.error();
    assert.equal((await request('start-generation')).status, 'START_PENDING');
    await poll('1.1107');
    assert.equal((await notify()).status, 200);
    assert.equal((await read()).held_u, 580);
    assert.equal(await check(), false);
    assert.equal((await request('start-generation')).status, 'START_PENDING');
    await database.exec("UPDATE orders SET generation_task_id='local-task',generation_phase='reconciled'");
    mock.status = () => Response.json({ taskId: 'local-task', state: 'success', videoUrl: 'https://example.invalid/video.mp4' });
    assert.equal((await request('generation-status')).status, 'COMPLETED');
    assert.equal(await check(), false);
    await database.exec('UPDATE mixmedia_holds SET settled_at=unixepoch()-61');
    await poll('1.1107');
    assert.equal((await read()).held_u, 0);
    assert.equal(await check(), true);
    assert.deepEqual(types(), ['upload', 'upload', 'create', 'status']);
  });
});

test('budget: existing orders backfilled once, test orders and user wallets excluded, unknown cost closes', async () => {
  await withBudget(async ({ database, read, check, poll }) => {
    await poll('100');
    assert.equal((await read()).held_u, 1740);
    await database.exec("INSERT INTO orders(id,user_id,amount_kopecks,status,payment_provider) VALUES ('unknown','fixture',2900,'paid','robokassa')");
    assert.equal((await read()).held_u, null);
    assert.equal(await check(), false);
    assert.equal((await database.prepare("SELECT amount_kopecks FROM balances").first()).amount_kopecks, 120);
    assert.equal((await database.prepare('SELECT count(*) AS n FROM balance_transactions').first()).n, 0);
  }, {}, async old => {
    await old.exec("INSERT INTO balances(user_id,amount_kopecks) VALUES('fixture',120)");
    for (const [i, state] of ['created','paid','generating','completed','failed','paid'].entries()) {
      await old.prepare("INSERT INTO orders(id,user_id,amount_kopecks,status,payment_provider,duration,resolution) VALUES (?,'fixture',2900,?,?,5,'480p')")
        .bind(String(i),state,i===5 ? 'robokassa_test' : 'robokassa').run();
    }
  });
});

test('budget: exact FX thresholds, level changes, duplicate suppression and Telegram backoff', async () => {
  await withBudget(async ({ database, poll, read }) => {
    await poll('12.5000'); // 1000 RUB at 80 RUB per USD
    assert.equal(messages.length, 0);
    await poll('12.4999');
    await poll('4.9600');
    await poll('3.7500');
    assert.equal(messages.length, 1);
    assert.match(messages[0].text, /1000 ₽/);
    assert.equal(messages[0].chat_id, 'mock-channel');
    mock.notify = () => Response.json({ ok: false });
    await poll('3.7499');
    await poll('3.7499');
    assert.equal(messages.length, 2);
    assert.match(messages[1].text, /СРОЧНО/);
    assert.equal((await read()).alert_band, 'low');
    await database.exec('UPDATE mixmedia_state SET alert_retry_at=0');
    mock.notify = () => Response.json({ ok: true });
    await poll('2.00');
    await poll('2.00');
    assert.equal(messages.length, 3);
    await poll('14');
    await poll('4.9600');
    assert.equal(messages.length, 4);
    assert.match(messages[3].text, /396,80 ₽/);
    assert.equal((await read()).buffer_u, 13160);
  }, { MIXMEDIA_USD_RUB: '80', MIXMEDIA_BUFFER_RUB: '100.01' });
});

test('budget: network, redirects, provider errors, invalid currency and malformed amounts invalidate cached funds', async () => {
  await withBudget(async ({ poll, read, invoice, check }) => {
    await poll('50.00');
    assert.equal(await check(), true);
    for (const invalid of [
      () => Response.error(), () => new Response(null, {status:503}),
      () => Response.redirect('https://example.invalid'), () => new Response('bad json'),
      () => Response.json({code:500,data:{balance:'80',currency:'USD'}}),
      () => Response.json({code:200,data:{balance:'80',currency:'RUB'}}),
      ...[null, -1, 123, '-1', '', '1e8', '4.00001', 'NaN', ' 5.00'].map(b => () => balanceReply(b))
    ]) {
      mock.balance = invalid;
      await poll();
      assert.equal(await check(), false);
      assert.equal((await read()).balance_u, null);
      assert.equal((await invoice()).status, 503);
    }
    assert.equal(messages.length, 1);
    assert.match(messages[0].text, /недоступен/);
    await poll('5.0000');
    assert.equal(await check(), true);
    assert.deepEqual(calls, []);
  });
});

test('budget: overlapping scheduled events share one poll and alert, no public endpoint can trigger them', async () => {
  await withBudget(async ({ worker, read, check }) => {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    mock.balance = async () => { entered.resolve(); await resume.promise; return balanceReply('2.0000'); };
    const first = tick(worker);
    try {
      await entered.promise;
      await Promise.all([tick(worker), tick(worker), check(), check()]);
    } finally { resume.resolve(); }
    await first;
    assert.equal(polls, 1);
    assert.equal(messages.length, 1);
    assert.equal((await read()).alert_band, 'urgent');
  });
});

test('budget: absent exchange rate or reserve and disabled monitor fail closed', async () => {
  for (const config of [{ MIXMEDIA_USD_RUB: '0' }, { MIXMEDIA_BUFFER_RUB: '' }, { MIXMEDIA_MONITOR_ENABLED: 'false' }]) {
    await withBudget(async ({ check, invoice, poll }) => {
      await poll('50');
      assert.equal(await check(), false);
      assert.equal((await invoice()).status, 503);
    }, config);
  }
  assert.equal(polls, 0);
});

test('jobs: key persisted before transmission, accepted replay links once, callback is fixed', async () => {
  let phase;
  mock.create = async () => {
    phase = await row();
    return Response.json({code:200,data:{taskId:'local-task',idempotentReplay:true}});
  };
  assert.equal((await start({callBackUrl:'https://example.invalid'})).requestId,'local-task');
  assert.equal(phase.generation_phase,'submitting');
  assert.equal(calls[1].key,phase.generation_attempt_id);
  assert.match(calls[1].key,/^[a-f0-9-]{36}$/);
  assert.equal(calls[1].body.callBackUrl,site+'/api/mixmedia-callback');
  await start();
  assert.deepEqual(types(),['upload','create']);
  assert.equal((await db.prepare('SELECT count(*) n FROM mm_parts').first()).n,0);
});

for (const code of [409,429]) test('jobs: ambiguous create '+code+' never replays', async () => {
  mock.create = () => Response.json({code,msg:'idempotency_conflict'},{status:code});
  assert.equal((await start()).status,'START_PENDING');
  const first = await row();
  await tick(mf);
  assert.equal((await start()).status,'START_PENDING');
  assert.equal((await row()).generation_attempt_id,first.generation_attempt_id);
  assert.deepEqual(types(),['upload','create']);
});

async function hook(body, seconds=0, signed=body) {
  const signature = require('node:crypto').createHmac('sha256','whsec_local').update(signed).digest('hex');
  return mf.dispatchFetch(site+'/api/mixmedia-callback',{method:'POST',body,headers:{
    'X-Signature':signature,'X-Timestamp':String(Math.floor(Date.now()/1000)+seconds)
  }});
}
const rawHook = '{ "data": {"taskId":"local-task","state":"success","videoUrl":"https://untrusted.invalid"} }';
const successInfo = () => Response.json({data:{taskId:'local-task',state:'success',videoUrl:'https://video.invalid/file'}});
test('webhook: raw signature, freshness, unrelated task, parallel delivery and independent verification', async () => {
  await start();
  assert.equal((await hook(rawHook,0,JSON.stringify(JSON.parse(rawHook)))).status,401);
  for (const age of [-301,310]) assert.equal((await hook(rawHook,age)).status,401);
  assert.equal((await hook('{')).status,400);
  const event = () => db.prepare('SELECT * FROM mm_tasks').first();
  await hook(rawHook.replace('local-task','other'));
  assert.equal((await event()).webhook_at,null);
  await Promise.all(Array.from({length:10},()=>hook(rawHook)));
  assert.ok((await event()).webhook_at);
  assert.equal((await row()).video_url,null);
  mock.status = () => Response.json({data:{taskId:'other',state:'success',videoUrl:'https://other.invalid'}});
  await Promise.all([tick(mf),tick(mf)]);
  assert.deepEqual(types(),['upload','create','status']);
  assert.equal((await row()).status,'generating');
  await hook(rawHook,1);
  assert.ok((await event()).next_check>0);
  await db.exec('UPDATE mm_tasks SET next_check=0');
  mock.status = successInfo;
  await tick(mf);
  assert.equal((await row()).video_url,'https://video.invalid/file');
  await hook(rawHook);
  await tick(mf);
  assert.equal(calls.length,4);
});

test('jobs: missing webhook, status 429 and temporary error recover without a client', async () => {
  await start();
  mock.status = () => new Response(null,{status:429,headers:{'Retry-After':'190'}});
  await tick(mf);
  assert.ok((await db.prepare("SELECT until_s-unixepoch() AS wait FROM mm_pause WHERE kind='read'").first()).wait>180);
  await status();
  assert.equal(calls.length,3);
  mock.status = () => Response.error();
  await db.exec('DELETE FROM mm_pause;\nUPDATE mm_tasks SET next_check=0');
  await tick(mf);
  assert.equal((await row()).status,'generating');
  await db.exec('UPDATE mm_tasks SET next_check=0');
  mock.status = successInfo;
  await tick(mf);
  assert.equal((await row()).status,'completed');
});

test('jobs: encrypted multi-part queue, expired lease, upload 429 and parallel scheduled workers', async () => {
  mock.upload = () => new Response(null,{status:429});
  const big = 'data:image/png;base64,'+'AAAA'.repeat(180000);
  assert.equal((await start({images:[big]})).status,'QUEUED');
  const parts = (await db.prepare('SELECT * FROM mm_parts').all()).results;
  assert.ok(parts.length>1 && parts.every(p=>!p.ciphertext.includes('data:image') && !p.ciphertext.includes('A'.repeat(50))));
  const key = (await row()).generation_attempt_id;
  assert.equal((await start()).status,'START_PENDING');
  await db.exec("DELETE FROM mm_pause;\nUPDATE mm_queue SET owner='prior-worker',lease=unixepoch()-1,due=0");
  mock.upload=uploaded;
  await Promise.all([tick(mf),tick(mf)]);
  assert.deepEqual(types(),['upload','upload','create']);
  assert.equal(calls[2].key,key);
  assert.equal((await row()).generation_task_id,'local-task');
  assert.equal((await db.prepare('SELECT count(*) n FROM mm_parts').first()).n,0);
});

test('jobs: exhausted upload quota, TTL cleans only unsubmitted data', async () => {
  await db.prepare("INSERT INTO mm_slots(kind) SELECT 'upload' FROM json_each(?)").bind(JSON.stringify(Array(20).fill(1))).run();
  assert.equal((await start()).status,'QUEUED');
  assert.deepEqual(types(),[]);
  await db.exec("UPDATE mm_queue SET expires=unixepoch()-1");
  await tick(mf);
  assert.equal((await row()).status,'paid');
  assert.equal((await db.prepare('SELECT count(*) n FROM mm_parts').first()).n,0);
});

test('jobs: read and creation limits are shared across orders', async () => {
  for (const [kind,count] of [['create',20],['read',100]]) {
    await db.prepare('INSERT INTO mm_slots(kind) SELECT ? FROM json_each(?)').bind(kind,JSON.stringify(Array(count).fill(1))).run();
  }
  assert.equal((await start()).status,'QUEUED');
  assert.deepEqual(types(),['upload']);
  await db.exec("DELETE FROM mm_slots WHERE kind='create';\nUPDATE mm_queue SET due=0");
  await tick(mf);
  await status();
  assert.deepEqual(types(),['upload','upload','create']);
});

const refund = {taskId:'local-task', state:'fail',refunded:true,costUsd:0,creditsConsumed:0};
test('retry: partial refund signals, unknown and moderation are never automatic', async () => {
  await start();
  for (const change of [{taskId:null},{state:'unknown'},{state:'failed'},{refunded:false},{costUsd:null},{creditsConsumed:1}]) {
    mock.status=()=>Response.json({...refund,...change});
    await status();
    assert.equal((await db.prepare('SELECT refund_verified FROM mm_tasks').first()).refund_verified,null);
  }
  mock.status=()=>Response.json({...refund,reason:'moderation'});
  await status();
  await tick(mf);
  assert.equal((await reload()).canRetry,false);
  assert.equal(types().filter(t=>t==='create').length,1);
});

test('retry: human verification, funds, explicit consent, unique second attempt and no third', async () => {
  await withBudget(async ({worker,database,poll,read})=>{
    const invoke = async (path,changes={}) => (await api(worker,path,{...startBody,...changes})).json();
    await database.exec("INSERT INTO orders (id,user_id,status,amount_kopecks,video_mode,duration,resolution,prompt,payment_provider) VALUES ('local-order','fixture','paid',2900,'standard',5,'480p','local','robokassa')");
    await database.prepare("INSERT INTO order_access_tokens(id,order_id,token_hash,expires_at) VALUES('id','local-order',?,unixepoch()+5000)").bind(tokenHash).run();
    await invoke('start-generation');
    mock.status=()=>Response.json(refund);
    await poll('12');
    assert.equal((await database.prepare('SELECT status FROM orders').first()).status,'failed');
    const retry=()=>invoke('start-generation',{confirmRetry:true,failedTask:'local-task'});
    await retry();
    assert.equal(calls.length,3);
    await database.exec("UPDATE mm_tasks SET technical_ticket=' '||char(9,10,13,160);\nUPDATE mixmedia_holds SET settled_at=unixepoch()-61");
    await poll('12');
    const info = async () => (await worker.dispatchFetch(site + '/api/order?id=local-order', {
      headers: { Authorization: 'Bearer ' + access.accessToken }
    })).json();
    await retry();
    assert.equal((await database.prepare('SELECT status FROM orders').first()).status, 'failed');
    assert.equal((await info()).canRetry, false);
    await database.exec("UPDATE mm_tasks SET technical_ticket='tech-1'");
    assert.equal((await info()).canRetry, true);
    assert.equal((await invoke('start-generation', { confirmRetry: true, failedTask: 'other' })).status, 'FAILED');
    await poll('0.01');
    assert.equal((await retry()).status,'RETRY_PAUSED');
    await poll('12');
    assert.equal((await invoke('start-generation')).status,'FAILED');
    mock.create=()=>Response.json({data:{taskId:'second'}});
    await Promise.all(Array.from({length:8},retry));
    const creates = calls.filter(c=>c.type==='create');
    assert.equal(creates.length,2);
    assert.notEqual(creates[0].key,creates[1].key);
    assert.equal((await read()).held_u,580);
    const first = await database.prepare("SELECT * FROM mm_tasks WHERE task='local-task'").first();
    assert.equal(first.retry_attempt,creates[1].key);
    assert.equal(first.retry_cost_u,580);
    mock.status=()=>Response.json({...refund,taskId:'second'});
    await poll('12');
    await database.exec("UPDATE mm_tasks SET technical_ticket='tech-2';\nUPDATE mixmedia_holds SET settled_at=unixepoch()-61");
    await poll('12');
    await invoke('start-generation',{confirmRetry:true,failedTask:'second'});
    assert.equal(calls.filter(c=>c.type==='create').length,2);
  });
});

test('budget: alert follows balanceRub even when manual rate differs, invalid RUB stops invoices', async () => {
  await withBudget(async ({poll,check,read})=>{
    mock.balance=()=>balanceReply('3.2',288);
    await poll();
    assert.match(messages[0].text,/СРОЧНО.*288,00 ₽/);
    assert.equal((await read()).buffer_u,Math.ceil(100*10000/(90*0.95)));
    for (const bad of ['invalid',[900],1,5000]) {
      mock.balance=()=>balanceReply('10',bad);
      await poll();
      assert.equal(await check(),false);
    }
  });
});

test('jobs: persisted encrypted order restarts before upload, linked task survives second restart', async () => {
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'trendvideo-test-'));
  const launch = () => localWorker({PAID_GENERATION_ENABLED:'true'},dir);
  let worker = launch();
  try {
    let database = (await worker.getBindings()).DB;
    await setupSchema(database);
    await setupBudget(database);
    await database.exec("INSERT INTO orders (id,user_id,status,amount_kopecks,video_mode,duration,resolution,prompt,payment_provider) VALUES ('local-order','fixture','paid',26900,'custom',15,'720p','local','robokassa')");
    await database.prepare("INSERT INTO order_access_tokens(id,order_id,token_hash,expires_at) VALUES('id','local-order',?,unixepoch()+5000)").bind(tokenHash).run();
    await database.exec("INSERT INTO mm_pause VALUES('upload',unixepoch()+60)");
    assert.equal((await (await api(worker,'start-generation',startBody)).json()).status,'QUEUED');
    const original = await database.prepare('SELECT attempt FROM mm_queue').first();
    await worker.dispose();
    worker=launch();
    database=(await worker.getBindings()).DB;
    await database.exec('DELETE FROM mm_pause;\nUPDATE mm_queue SET due=0');
    await tick(worker);
    assert.deepEqual(types(),['upload','create']);
    assert.equal(calls[1].key,original.attempt);
    assert.equal(calls[1].body.input.duration,'15');
    assert.equal(calls[1].body.input.first_frame_url,undefined);
    assert.equal(calls[1].body.input.last_frame_url,undefined);
    await worker.dispose();
    worker=launch();
    database=(await worker.getBindings()).DB;
    mock.status=successInfo;
    await tick(worker);
    const order=await database.prepare('SELECT * FROM orders').first();
    assert.equal(order.status,'completed');
    assert.equal(order.video_url,'https://video.invalid/file');
    assert.deepEqual(types(),['upload','create','status']);
    assert.deepEqual((await database.prepare('PRAGMA foreign_key_check').all()).results,[]);
  } finally {
    await worker.dispose();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('jobs: delayed provider refund is checked without reopening or auto-retrying the order', async () => {
  await start();
  mock.status = () => Response.json({...refund, refunded:false});
  await status();
  await db.exec("UPDATE mm_tasks SET failed_at=unixepoch()-400");
  mock.status = () => Response.json(refund);
  await tick(mf);
  assert.ok((await db.prepare("SELECT refund_verified FROM mm_tasks").first()).refund_verified);
  assert.equal((await row()).status,'failed');
  assert.equal((await reload()).canRetry,false);
  assert.deepEqual(types(),['upload','create','status','status']);
});

for (const [resolution, price, cost] of [['480p',149,9300],['720p',269,19530]]) {
  test('15s stories: all eight saved prompts, photo counts and premium orders at '+resolution, async () => {
    const stories = [...html.matchAll(/data-prompt="([^"]*)"[^>]*>[\s\S]*?<b>([^<>]+)<\/b>/g)];
    assert.equal(stories.length,8);
    await withBudget(async ({worker,invoice,poll,read}) => {
      await poll('100');
      for (const [i,[,prompt,title]] of stories.entries()) {
        const imageCount = /Сюрприз из сена|Романтика|Король или королева/.test(title) ? 2 : 1;
        const response = await invoice({mode:'custom',duration:15,resolution,expectedPriceRubles:price,prompt,imageCount});
        assert.equal(response.status,200,title);
        const cookie = response.headers.get('set-cookie').split(';')[0];
        const { orderId, paymentUrl } = await response.json();
        const params = new URL(paymentUrl).searchParams;
        const OutSum = price.toFixed(2);
        assert.equal(params.get('OutSum'),OutSum);
        assert.equal((await read()).held_u,(i+1)*cost);
        const InvId = params.get('InvId');
        const SignatureValue = createHash('md5').update(OutSum+':'+InvId+':local-result').digest('hex');
        const paid = await worker.dispatchFetch(site+'/api/robokassa-result',{
          method:'POST',body:new URLSearchParams({InvId,OutSum,SignatureValue})
        });
        assert.equal(paid.status,200);
        const submit = count => worker.dispatchFetch(site+'/api/start-generation',{
          method:'POST', headers:{Origin:site,Cookie:cookie,'Content-Type':'application/json'},
          body:JSON.stringify({orderId,images:Array(count).fill(photo)})
        });
        mock.create = () => Response.json({data:{taskId:'story-'+i}});
        assert.equal((await submit(3-imageCount)).status,400,title);
        assert.equal((await submit(imageCount)).status,200,title);
        const {model,input} = calls.at(-1).body;
        assert.equal(model,'seedance-2.0-fast');
        assert.equal(input.duration,'15');
        assert.equal(input.resolution,resolution);
        assert.equal(input.prompt,prompt.trim());
        assert.equal(input.image_urls.length,imageCount);
        assert.ok(!('first_frame_url' in input) && !('last_frame_url' in input));
      }
      assert.equal(types().filter(t=>t==='create').length,8);
    });
  });
}

const monitorSettings = {
  TELEGRAM_MONITOR_ENABLED: 'true', TELEGRAM_CHAT_ID: '123',
  TELEGRAM_WEBHOOK_SECRET: 'm'.repeat(32), MONITOR_FEE_PERCENT: '4', MONITOR_TAX_PERCENT: '4'
};
// Exercise the actual scheduled handler without relying on the host's hour.
const nineMoscow = Date.parse('2026-01-01T06:00:00Z');
const morning = worker => tick(worker, nineMoscow - 60_000);
function withMonitor(run, overrides = {}) {
  mock.notify = () => Response.json({ ok: true, result: { message_id: messages.length } });
  return withBudget(run, { ...monitorSettings, ...overrides });
}
function telegram(worker, id, text, changes = {}, secret = monitorSettings.TELEGRAM_WEBHOOK_SECRET) {
  const message = { text, chat: { id: 123, type: 'private' }, from: { id: 123, is_bot: false }, ...changes };
  return worker.dispatchFetch(site + '/api/operator-telegram', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify({ update_id: id, message })
  });
}
async function paymentCallback(worker, invoice) {
  const { paymentUrl } = await (await invoice()).json();
  const InvId = new URL(paymentUrl).searchParams.get('InvId');
  return (OutSum = '29.00') => worker.dispatchFetch(site + '/api/robokassa-result', {
    method: 'POST', body: new URLSearchParams({ InvId, OutSum,
      SignatureValue: createHash('md5').update(OutSum + ':' + InvId + ':local-result').digest('hex') })
  });
}

test('monitor: parallel payment callbacks, one sale, one failure, test orders excluded', async () => {
  await withMonitor(async ({ worker, database, invoice }) => {
    await morning(worker);
    const pay = await paymentCallback(worker, invoice);
    assert.equal((await pay('28.99')).status, 400);
    const results = await Promise.all(Array.from({ length: 10 }, () => pay()));
    assert.ok(results.every(r => r.status === 200));
    assert.equal((await database.prepare('SELECT count(*) n FROM payment_events').first()).n, 1);
    await database.exec([
      "INSERT INTO orders(id,user_id,amount_kopecks,payment_provider) VALUES('test','fixture',2900,'robokassa_test')",
      "UPDATE orders SET status='paid' WHERE id='test'",
      "UPDATE orders SET status='generating',generation_task_id='job-'||id",
      "UPDATE orders SET status='failed'"
    ].join(';\n'));
    assert.equal((await pay()).status, 200);
    assert.equal(messages.length, 0);
    await Promise.all([morning(worker), morning(worker)]);
    await morning(worker);
    assert.equal(messages.length, 2);
    assert.ok(messages.every(m => m.chat_id === '123' && !m.text.includes('buyer@')));
    assert.ok(messages.some(m => /оплата.*29\.00 ₽.*5\.80 ₽.*2\.32 ₽.*20\.88 ₽/s.test(m.text)));
    assert.ok(messages.some(m => m.text.includes('ошибка генерации')));
    assert.equal((await database.prepare("SELECT count(*) n FROM monitor_events WHERE state='sent'").first()).n, 2);
    assert.equal((await database.prepare("SELECT status FROM orders WHERE payment_provider='robokassa'").first()).status, 'failed');
  });
});

test('monitor: Telegram outage cannot block payment or replay an uncertain sale', async () => {
  await withMonitor(async ({ worker, database, invoice }) => {
    mock.notify = () => Response.error();
    await morning(worker);
    const pay = await paymentCallback(worker, invoice);
    assert.equal((await pay()).status, 200);
    assert.equal(messages.length, 0);
    await morning(worker);
    assert.equal((await pay()).status, 200);
    await morning(worker);
    assert.equal(messages.length, 1);
    assert.equal((await database.prepare('SELECT status FROM orders').first()).status, 'paid');
    assert.equal((await database.prepare("SELECT state FROM monitor_events WHERE kind='sale'").first()).state, 'uncertain');
  });
});

test('monitor: commands require the operator and duplicate update IDs are ignored', async () => {
  await withMonitor(async ({ worker, database }) => {
    assert.equal((await telegram(worker, 99, '/help', {}, 'wrong')).status, 403);
    for (const changes of [{ from: { id: 456, is_bot: false } }, { chat: { id: 456, type: 'private' } },
      { chat: { id: 123, type: 'group' } }, { from: { id: 123, is_bot: true } }]) {
      assert.equal((await telegram(worker, 88, '/balance', changes)).status, 200);
    }
    assert.equal((await database.prepare('SELECT count(*) n FROM monitor_events').first()).n, 0);
    await database.exec("INSERT INTO orders(id,user_id,amount_kopecks,duration,resolution,payment_provider,status) VALUES('test','fixture',2900,5,'480p','robokassa_test','paid'),('real','fixture',2900,5,'480p','robokassa','paid')");
    for (const [i, command] of ['/balance', '/stats', '/orders', '/status', '/help'].entries()) {
      const responses = await Promise.all([telegram(worker, i, command), telegram(worker, i, command)]);
      assert.ok(responses.every(r => r.status === 200));
    }
    await morning(worker);
    await morning(worker);
    assert.equal(messages.length, 5);
    for (const phrase of ['Баланс MixMedia: 9900.00 ₽', 'Выручка до возвратов: 0.00 ₽',
      'Ожидают генерации: 1', 'Мониторинг активен', '/orders — статусы заказов']) {
      assert.ok(messages.some(m => m.text.includes(phrase)), phrase);
    }
  });
});

test('monitor: daily report covers exactly yesterday in Moscow, including year rollover', async () => {
  await withMonitor(async ({ worker, database }) => {
    const start = Date.parse('2025-12-30T21:00:00Z') / 1000;
    for (const [i, seconds] of [-1, 0, 86399, 86400].entries()) {
      await database.prepare("INSERT INTO monitor_events(event_key,kind,amount_k,cost_u,at_s,state) VALUES(?,'sale',2900,580,?,'sent')")
        .bind('sale:' + i, start + seconds).run();
    }
    await database.prepare("INSERT INTO monitor_events(event_key,kind,at_s,state) VALUES('ok','completed',?,'sent'),('bad','failed',?,'sent')")
      .bind(start, start + 86399).run();
    await morning(worker);
    assert.equal(messages.length, 0);
    await Promise.all([tick(worker, nineMoscow), tick(worker, nineMoscow)]);
    await tick(worker, nineMoscow + 60_000);
    assert.equal(messages.length, 1);
    const report = messages[0].text;
    for (const phrase of ['2025-12-31 (МСК)', 'Оплат: 2', 'Завершённых генераций: 1',
      'Ошибок (попыток): 1', '58.00 ₽', '11.60 ₽', '4.64 ₽', '41.76 ₽']) assert.ok(report.includes(phrase), phrase);
  });
});

test('monitor: stuck alerts once per attempt, no starvation beyond the first 100', async () => {
  await withMonitor(async ({ worker, database }) => {
    await database.prepare(`INSERT INTO orders(id,user_id,amount_kopecks,duration,resolution,payment_provider,status,generation_attempt_id,generation_started_at)
      SELECT 'order-'||key,'fixture',2900,5,'480p','robokassa','generating','try-'||key,datetime('now','-30 minutes')
      FROM json_each(?)`).bind(JSON.stringify(Array(100).fill(1))).run();
    await database.exec("INSERT INTO monitor_events(event_key,kind,order_id,state) SELECT 'stuck:'||generation_attempt_id,'stuck',id,'sent' FROM orders");
    await database.prepare(`INSERT INTO orders(id,user_id,amount_kopecks,duration,resolution,payment_provider,status,generation_attempt_id,generation_started_at) VALUES
      ('later','fixture',2900,5,'480p','robokassa','generating','later',datetime('now','-26 minutes')),
      ('early','fixture',2900,5,'480p','robokassa','generating','early',datetime('now','-24 minutes')),
      ('test','fixture',2900,5,'480p','robokassa_test','generating','test',datetime('now','-26 minutes'))`).run();
    await morning(worker);
    await morning(worker);
    assert.equal(messages.length, 1);
    assert.match(messages[0].text, /25 минут.*later/);
    await database.exec("UPDATE orders SET generation_attempt_id='again' WHERE id='later'");
    await morning(worker);
    assert.equal(messages.length, 2);
  });
});

test('monitor: disabled flag leaves delivery and commands off', async () => {
  await withMonitor(async ({ worker }) => {
    assert.equal((await telegram(worker, 1, '/help')).status, 404);
    await tick(worker, nineMoscow);
    assert.deepEqual(messages, []);
  }, { TELEGRAM_MONITOR_ENABLED: 'false' });
});

test('payment: require exact kopecks, allow zero-padded Robokassa amounts', async () => {
  await db.exec("UPDATE orders SET status='created'");
  for (const amount of ['28.999', '29.001', '2.9e1', '29.01']) {
    assert.equal((await notifyPayment('123456789', amount, 'local-result')).status, 400, amount);
    assert.equal((await row()).status, 'created');
  }
  assert.equal((await notifyPayment('123456789', '29.000000', 'local-result')).status, 200);
  assert.equal((await row()).status, 'paid');
});

test('monitor: expired send leases are quarantined and the daily report is not delayed by a backlog', async () => {
  await withMonitor(async ({ worker, database }) => {
    await database.exec("INSERT INTO monitor_events(event_key,kind,state,lease_until) VALUES('ambiguous','sale','sending',unixepoch()-1)");
    for (let i=0; i<6; i++) {
      await database.prepare("INSERT INTO monitor_events(event_key,kind,command,at_s) VALUES(?,'command','/help',unixepoch()-120)")
        .bind('command:' + i).run();
    }
    await tick(worker, nineMoscow);
    assert.equal(messages.length, 5);
    assert.ok(messages.some(m => m.text.includes('2025-12-31 (МСК)')));
    await tick(worker, nineMoscow + 60_000);
    assert.equal(messages.length, 7);
    assert.equal((await database.prepare("SELECT state FROM monitor_events WHERE event_key='ambiguous'").first()).state, 'uncertain');
  });
});

test('support: concurrent requests share IP limit; invalid body consumes no capacity', async () => {
  const send = (i, body = {email:'local'+i+'@example.invalid',message:'Help'}) =>
    mf.dispatchFetch(site+'/api/support',{method:'POST',headers:{Origin:site,'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.10'},body:JSON.stringify(body)});
  assert.equal((await send(0,null)).status,400);
  const results = await Promise.all(Array.from({length:12},(_,i)=>send(i)));
  assert.equal(results.filter(r=>r.status===200).length,3);
  assert.equal(results.filter(r=>r.status===429).length,9);
  assert.equal(calls.filter(c=>c.type==='support').length,3);
  const rows = await db.prepare('SELECT ip_key,email_key FROM support_attempts').all();
  assert.ok(rows.results.every(r=>/^[a-f0-9]{64}$/.test(r.ip_key)&&/^[a-f0-9]{64}$/.test(r.email_key)));
});
test('support: oversized and wrong content type rejected without email', async () => {
  for (const [type,body,expected] of [
    ['text/plain','hello',415],
    ['application/json',JSON.stringify({email:'local@example.invalid',message:'x'.repeat(70000)}),413]
  ]) {
    const r=await mf.dispatchFetch(site+'/api/support',{method:'POST',headers:{Origin:site,'Content-Type':type},body});
    assert.equal(r.status,expected);
  }
  assert.equal(calls.length,0);
});

function supportRequest(worker, n, email = 'case'+n+'@example.invalid') {
  return worker.dispatchFetch(site+'/api/support', {
    method:'POST', headers:{Origin:site, 'Content-Type':'application/json', 'CF-Connecting-IP':'192.0.2.'+n},
    body:JSON.stringify({email,message:'Synthetic message'})
  });
}

test('support: email quota across IPs, normalized case and spaces', async () => {
  for (let i=1;i<=6;i++) {
    const email = i%2 ? 'Case@example.invalid' : ' case@EXAMPLE.invalid ';
    assert.equal((await supportRequest(mf,i,email)).status, i<=5 ? 200 : 429);
  }
  assert.equal(calls.length,5);
});

test('support: global quota and scheduled purge preserve fresh attempts', async () => {
  for (let i=1;i<=31;i++) assert.equal((await supportRequest(mf,i)).status,i<=30 ? 200 : 429);
  assert.equal(calls.length,30);
  await db.exec('UPDATE support_attempts SET at_s=unixepoch()-3700');
  assert.equal((await supportRequest(mf,1)).status,200);
  await tick(mf);
  assert.equal((await db.prepare('SELECT count(*) n FROM support_attempts').first()).n,1);
});

test('support: missing rate key fails closed before delivery', async () => {
  const worker = localWorker({ SUPPORT_RATE_KEY:'' });
  try {
    const database = (await worker.getBindings()).DB;
    await setupSchema(database);
    await setupBudget(database);
    assert.equal((await supportRequest(worker,1)).status,503);
    assert.equal(calls.length,0);
    assert.equal((await database.prepare('SELECT count(*) n FROM support_attempts').first()).n,0);
  } finally { await worker.dispose(); }
});

test('support: mail timeout is bounded, consumes one claim, no retry', {timeout:20000}, async () => {
  const late = Promise.withResolvers();
  mock.mail = () => late.promise;
  const then = Date.now();
  try {
    const response = await supportRequest(mf,1);
    assert.equal(response.status,502);
    assert.ok(Date.now()-then >= 9500 && Date.now()-then < 16000);
    assert.deepEqual(types(),['support']);
    assert.equal((await db.prepare('SELECT count(*) n FROM support_attempts').first()).n,1);
  } finally { late.resolve(Response.json({id:'local'})); }
});

test('support: missing limiter table does not block payment, scheduler or generation', async () => {
  await db.exec('ALTER TABLE support_attempts RENAME TO offline_attempts');
  try {
    assert.equal((await supportRequest(mf,1)).status,503);
    await tick(mf);
    const {invoice} = await checkout();
    assert.equal((await notifyPayment(invoice,'49.00','local-two')).status,200);
    assert.equal((await start()).requestId,'local-task');
    assert.deepEqual(types(),['upload','create']);
  } finally { await db.exec('ALTER TABLE offline_attempts RENAME TO support_attempts'); }
});

test('support: mail redirect is rejected without following or retrying', async () => {
  mock.mail = () => Response.redirect('https://example.invalid/unused',307);
  assert.equal((await supportRequest(mf,1)).status,502);
  assert.deepEqual(types(),['support']);
});

test('trigger accounting differs by runtime but RETURNING identifies only the claimed row', async () => {
  await db.exec('CREATE TABLE changed(id INTEGER PRIMARY KEY); CREATE TABLE audit_log(id INTEGER)');
  if (postgresRuntime) await db.exec(`CREATE FUNCTION audit_change_fn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO audit_log VALUES(NEW.id); RETURN NEW; END $$;
    CREATE TRIGGER audit_change AFTER INSERT ON changed FOR EACH ROW EXECUTE FUNCTION audit_change_fn()`);
  else await db.prepare('CREATE TRIGGER audit_change AFTER INSERT ON changed BEGIN INSERT INTO audit_log VALUES(NEW.id); END').run();
  const result = await db.prepare('INSERT INTO changed VALUES(1) RETURNING id').all();
  assert.equal(result.meta.changes, postgresRuntime || sqliteRuntime ? 1 : 2);
  assert.deepEqual(result.results,[{id:1}]);
  const audit = await db.prepare('SELECT id FROM audit_log').all();
  assert.equal(audit.meta.changes,0);
  assert.deepEqual(audit.results,[{id:1}]);
});

test('Robokassa rejects duplicate fields and malformed content without recording payment', async () => {
  await db.exec("UPDATE orders SET status='created'");
  const sig = createHash('md5').update('29.00:123456789:local-result').digest('hex');
  for (const field of ['OutSum','InvId','SignatureValue',null]) {
    const body = new URLSearchParams({OutSum:'29.00',InvId:'123456789',SignatureValue:sig});
    if (field) body.append(field,'other');
    const res = await mf.dispatchFetch(site+'/api/robokassa-result',{
      method:'POST',body:body.toString(),headers:{'Content-Type':field?'application/x-www-form-urlencoded':'application/json'}
    });
    assert.equal(res.status,400);
  }
  assert.equal((await row()).status,'created');
  assert.equal(await db.prepare('SELECT count(*) n FROM payment_events').first('n'),0);
});

test('cookie photo recovery requires exact JSON media type and a same-origin request', async () => {
  const {id,cookie} = await checkout();
  for (const extra of [{'Content-Type':'application/json-patch+json',Origin:site},{'Content-Type':'application/json'}]) {
    const res = await mf.dispatchFetch(site+'/api/order-photo-key',{
      method:'POST',headers:{Cookie:cookie,...extra},body:JSON.stringify({orderId:id})
    });
    assert.equal(res.status,403);
  }
});

test('checkout: a rejected duplicate cannot persist a different email outside the order transaction', async () => {
  await withBudget(async ({ database, invoice, poll }) => {
    await poll('100.0000');
    const checkoutId = crypto.randomUUID();
    assert.equal((await invoice({checkoutId})).status,200);
    assert.equal((await invoice({checkoutId,email:'rejected@example.invalid'})).status,409);
    assert.equal(await database.prepare("SELECT count(*) n FROM users WHERE email='rejected@example.invalid'").first('n'),0);
    for (const table of ['orders','order_access_tokens','order_consents','mixmedia_holds']) {
      assert.equal(await database.prepare('SELECT count(*) n FROM '+table).first('n'),1);
    }
  });
});
