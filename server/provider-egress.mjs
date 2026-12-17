// Narrow transport for the existing provider calls. No network access by default.
// This module does not enable any provider or replace the closed stage's fetch.
const CAPABILITIES = new Set(['mixmedia-read', 'mixmedia-upload', 'mixmedia-create', 'support-mail', 'telegram-send']);
const tokenPattern = /^[0-9]+:[A-Za-z0-9_-]+$/;

function classify(url, method, telegramToken) {
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return null;
  if (url.hostname === 'mixmedia.tech') {
    if (method === 'GET' && url.pathname === '/api/v1/user/balance' && !url.search) return 'mixmedia-read';
    if (method === 'GET' && url.pathname === '/api/v1/jobs/recordInfo') {
      const entries = [...url.searchParams];
      if (entries.length === 1 && entries[0][0] === 'taskId' && entries[0][1].length > 0 && entries[0][1].length <= 512 && !/[\x00-\x1f\x7f]/.test(entries[0][1])) return 'mixmedia-read';
    }
    if (method === 'POST' && !url.search) {
      if (url.pathname === '/api/v1/files/upload') return 'mixmedia-upload';
      if (url.pathname === '/api/v1/jobs/createTask') return 'mixmedia-create';
    }
  }
  if (method === 'POST' && !url.search) {
    if (url.hostname === 'api.resend.com' && url.pathname === '/emails') return 'support-mail';
    if (url.hostname === 'api.telegram.org' && telegramToken && url.pathname === '/bot' + telegramToken + '/sendMessage') return 'telegram-send';
  }
  return null;
}

export function createProviderFetch({ enabled = [], telegramToken, transport = globalThis.fetch } = {}) {
  if (!Array.isArray(enabled) || enabled.some(v => !CAPABILITIES.has(v))) throw Error('Invalid provider capabilities');
  if (telegramToken !== undefined && (typeof telegramToken !== 'string' || !tokenPattern.test(telegramToken))) throw Error('Invalid Telegram configuration');
  const allowed = new Set(enabled);
  if (allowed.has('telegram-send') && !telegramToken) throw Error('Telegram configuration required');
  if (typeof transport !== 'function') throw Error('Invalid provider transport');
  return async function providerFetch(input, init = {}) {
    // Existing call sites pass strings. Reject Request objects, which could carry hidden options.
    if (typeof input !== 'string' || /[\s\\]/.test(input)) throw Error('Provider request denied');
    let url;
    try { url = new URL(input); } catch { throw Error('Provider request denied'); }
    const method = String(init.method ?? 'GET').toUpperCase();
    const capability = classify(url, method, telegramToken);
    if (url.href !== input || input.includes('#') || input.endsWith('?') || !capability || !allowed.has(capability)) throw Error('Provider request denied');
    // Only pass the options used by existing calls. No proxy/dispatcher overrides or automatic redirects.
    const permitted = new Set(['content-type']);
    if (capability !== 'telegram-send') permitted.add('authorization');
    if (capability === 'mixmedia-create') permitted.add('idempotency-key');
    let headers;
    try {headers=new Headers(init.headers);} catch {throw Error('Provider request denied');}
    for (const header of headers.keys()) {
      if (!permitted.has(header)) throw Error('Provider request denied');
    }
    const limit = capability.startsWith('mixmedia-') ? 30000 : capability === 'support-mail' ? 10000 : 5000;
    const deadline = AbortSignal.timeout(limit);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    let response;
    try {
      response = await transport(url.href, { method, headers, body: init.body, signal,
        redirect: 'manual', credentials: 'omit', cache: 'no-store' });
    } catch { throw Error('Provider transport failed'); }
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      try { await response.body?.cancel(); } catch { /* Do not expose provider details. */ }
      throw Error('Provider redirect denied');
    }
    // Retain Retry-After even when the error payload is large. Never expose
    // raw response errors or let the caller buffer unbounded provider JSON.
    const options={status:response.status,headers:response.headers};
    if (!response.ok || !response.body) {
      response.body?.cancel().catch(()=>{});
      return new Response(null,options);
    }
    const reader=response.body.getReader(), chunks=[];
    let size=0;
    try {
      for (;;) {
        const {done,value}=await reader.read();
        if (done) break;
        size+=value.byteLength;
        if(size>1024*1024) throw Error();
        chunks.push(value);
      }
      return new Response(Buffer.concat(chunks,size),options);
    } catch {
      reader.cancel().catch(()=>{});
      throw Error('Invalid provider response');
    }
  };
}
