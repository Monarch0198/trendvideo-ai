const CACHE = 'trendvideo-v10';
// Cache the shell on install even if the first page loaded before clients.claim().
const CORE = [
  '/', '/index.html', '/manifest.webmanifest', '/order-store.js',
  '/checkout.js', '/scores.js', '/sound.js', '/payment-flow.js', '/design/theme.css',
  '/design/theme.js', '/design/artwork.js'
];
const PUBLIC = new Set([
  ...CORE,
  '/rumpel-reference(1).png', '/girl-reference(1).png'
]);

// Only public, unparameterized assets. Never store payment return URLs,
// order pages, API responses, credentials or partial video responses.
function eligible(request) {
  const url = new URL(request.url);
  return request.method === 'GET' && url.origin === self.location.origin &&
    !url.search && !request.headers.has('Authorization') && !request.headers.has('Range') &&
    (PUBLIC.has(url.pathname) || /^\/design\/art\/[a-z]+-[a-f0-9]{12}\.webp$/.test(url.pathname));
}
function cacheable(response) {
  return response.status === 200 && response.type === 'basic' && !response.redirected &&
    !/\b(?:private|no-store|no-cache)\b/i.test(response.headers.get('Cache-Control') || '') &&
    !/(?:\*|\bcookie\b|\bauthorization\b)/i.test(response.headers.get('Vary') || '');
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE);
      await Promise.all(CORE.map(async path => {
        try {
          const url = new URL(path, self.location.origin).href;
          const response = await fetch(url, { credentials: 'omit', cache: 'reload', redirect: 'error' });
          if (cacheable(response)) await cache.put(url, response);
          // Release the install fetch slot even on a private/no-store stage.
          else await response.body?.cancel();
        } catch { /* Installation can proceed without an optional offline copy. */ }
      }));
    } catch { /* Storage may be disabled or full. */ }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('trendvideo-') && key !== CACHE)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (!eligible(request)) return;
  event.respondWith((async () => {
    let response;
    try { response = await fetch(request); }
    catch {
      try {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(request);
        if (cached) return cached;
      } catch { /* Offline without a usable cache. */ }
      return new Response('Нет подключения к сайту', {
        status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }
    if (cacheable(response)) {
      try { await (await caches.open(CACHE)).put(request, response.clone()); }
      catch { /* A cache write failure must not break an online response. */ }
    }
    return response;
  })());
});
