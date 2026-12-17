import test from 'node:test';
import assert from 'node:assert/strict';
import { createProviderFetch } from '../server/provider-egress.mjs';

const balance = 'https://mixmedia.tech/api/v1/user/balance';
const create = 'https://mixmedia.tech/api/v1/jobs/createTask';
const upload = 'https://mixmedia.tech/api/v1/files/upload';
const read = 'https://mixmedia.tech/api/v1/jobs/recordInfo?taskId=abc%2F123';
const mail = 'https://api.resend.com/emails';
const telegram = 'https://api.telegram.org/bot123:fake_token/sendMessage';
function harness(enabled, extra = {}) {
  const calls = [];
  const fetch = createProviderFetch({ enabled, transport: async (...args) => { calls.push(args); return new Response('{}'); }, ...extra });
  return { calls, fetch };
}

test('closed by default, including paid requests', async () => {
  const { calls, fetch } = harness([]);
  await assert.rejects(fetch(balance));
  await assert.rejects(fetch(create, { method: 'POST' }));
  assert.equal(calls.length, 0);
});
test('read-only does not allow upload or job creation', async () => {
  const { calls, fetch } = harness(['mixmedia-read']);
  await fetch(balance); await fetch(read);
  await assert.rejects(fetch(create, { method: 'POST' }));
  await assert.rejects(fetch(upload, { method: 'POST' }));
  assert.equal(calls.length, 2);
});
test('explicit capabilities allow only their exact methods and paths', async () => {
  const { calls, fetch } = harness(['mixmedia-upload', 'mixmedia-create', 'support-mail', 'telegram-send'], { telegramToken: '123:fake_token' });
  for (const u of [upload, create, mail, telegram]) await fetch(u, { method: 'POST', body: 'synthetic' });
  for (const u of [upload, create, mail, telegram]) await assert.rejects(fetch(u));
  await assert.rejects(fetch(telegram.replace('fake_token', 'other'), { method: 'POST' }));
  assert.equal(calls.length, 4);
});
test('rejects spoofed origins, credentials, unexpected query, methods and headers', async () => {
  const { calls, fetch } = harness(['mixmedia-read', 'mixmedia-create']);
  for (const u of [balance.replace('https:', 'http:'), balance.replace('mixmedia.tech', 'mixmedia.tech.evil.test'), balance.replace('mixmedia.tech', 'mixmedia.tech:444'), balance.replace('mixmedia.tech', 'secret@mixmedia.tech'), balance + '#x', balance + '?x=1', read + '&taskId=second', read.replace('abc%2F123', ''), 'https://mixmedia.tech/api/v1/unknown', 'https://mixmedia.tech\\@evil.test/api/v1/user/balance']) await assert.rejects(fetch(u));
  await assert.rejects(fetch(balance, { method: 'POST' }));
  await assert.rejects(fetch(balance, { headers: { Host: 'evil.test' } }));
  await assert.rejects(fetch(new Request(balance)));
  assert.equal(calls.length, 0);
});
test('forces no redirects, no cookies, no custom dispatcher; preserves required headers', async () => {
  const { calls, fetch } = harness(['mixmedia-create']);
  await fetch(create, { method: 'POST', redirect: 'follow', credentials: 'include', dispatcher: {}, headers: { Authorization: 'Bearer fake', 'Idempotency-Key': 'test' }, body: '{}' });
  const [, options] = calls[0];
  assert.equal(options.redirect, 'manual'); assert.equal(options.credentials, 'omit');
  assert.equal(options.cache, 'no-store'); assert.equal(options.dispatcher, undefined);
  assert.equal(options.headers.get('Idempotency-Key'), 'test'); assert.equal(options.body, '{}');
});
test('redirects and uncertain transport failures never retry or expose provider details', async () => {
  let calls = 0;
  const redirect = createProviderFetch({ enabled: ['mixmedia-create'], transport: async () => { calls++; return new Response(null, { status: 302, headers: { Location: 'https://evil.test' } }); } });
  await assert.rejects(redirect(create, { method: 'POST' }), { message: 'Provider redirect denied' });
  const failure = createProviderFetch({ enabled: ['mixmedia-create'], transport: async () => { calls++; throw Error('secret'); } });
  await assert.rejects(failure(create, { method: 'POST' }), { message: 'Provider transport failed' });
  assert.equal(calls, 2);
});
test('invalid capability or Telegram configuration fails at startup; enabled set is copied', async () => {
  assert.throws(() => createProviderFetch({ enabled: ['all'] }));
  assert.throws(() => createProviderFetch({ enabled: ['telegram-send'] }));
  assert.throws(() => createProviderFetch({ telegramToken: 'bad/path' }));
  const enabled = ['mixmedia-read']; const { calls, fetch } = harness(enabled);
  enabled.push('mixmedia-create'); await assert.rejects(fetch(create, { method: 'POST' }));
  assert.equal(calls.length, 0);
});
test('canonical paths, capability-specific headers and bounded replies',async()=>{
  const {calls,fetch}=harness(['mixmedia-read']);
  for (const input of [balance+'?',balance+'#',balance.replace('/balance','/x/../balance'),read+'%00'])
    await assert.rejects(fetch(input));
  for (const h of ['X-HTTP-Method-Override','Forwarded','Idempotency-Key'])
    await assert.rejects(fetch(balance,{headers:{[h]:'a'}}));
  assert.equal(calls.length,0);
  const send=response=>createProviderFetch({enabled:['mixmedia-read'],transport:async()=>response})(balance);
  await assert.rejects(send(new Response('x'.repeat(1048577))),/Invalid provider response/);
  const slow=await send(new Response('sensitive',{status:429,headers:{'retry-after':'90'}}));
  assert.equal(slow.headers.get('retry-after'),'90');
  assert.equal(await slow.text(),'');
  assert.deepEqual(await (await send(Response.json({code:200}))).json(),{code:200});
});
