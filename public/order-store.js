(() => {
  'use strict';

  const sessionKey = 'trendvideo_pending_payment';
  const recentKey = 'trendvideo_recent_orders';
  const valid = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
  const encode = text => new TextEncoder().encode(text);

  // Only public order numbers and expiry times survive in localStorage.
  // Authorization uses a per-order Secure HttpOnly cookie.
  function recent() {
    try {
      return JSON.parse(localStorage.getItem(recentKey) || '[]')
        .filter(item => valid(item.id) && item.until > Date.now());
    } catch { return []; }
  }

  function remember(orderId) {
    if (!valid(orderId)) throw new Error('Некорректный номер заказа.');
    const entries = recent().filter(item => item.id !== orderId);
    entries.unshift({ id: orderId, until: Date.now() + 30 * 86400_000 });
    localStorage.setItem(recentKey, JSON.stringify(entries.slice(0, 10)));
    sessionStorage.setItem(sessionKey, JSON.stringify({ orderId }));
  }

  // Resolve only after commit, including quota/storage errors at commit time.
  async function photos(mode, operation) {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('trendvideo-photos-v1', 1);
      open.onupgradeneeded = () => {
        open.result.createObjectStore('photos', { keyPath: 'id' })
          .createIndex('expiresAt', 'expiresAt');
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error('Хранилище недоступно.'));
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('photos', mode);
        const request = operation(tx.objectStore('photos'));
        tx.oncomplete = () => resolve(request?.result);
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  }

  function purge() {
    return photos('readwrite', store => {
      const request = store.index('expiresAt').openKeyCursor(IDBKeyRange.upperBound(Date.now()));
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          store.delete(cursor.primaryKey);
          cursor.continue();
        }
      };
    }).catch(() => {});
  }

  async function material(orderId, usage) {
    const res = await fetch('/api/order-photo-key', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId }), cache: 'no-store', redirect: 'error'
    });
    if (!res.ok) throw new Error('Нет доступа к фотографиям заказа.');
    const { key, count, expiresAt } = await res.json();
    const raw = Uint8Array.from(atob(key), c => c.charCodeAt(0));
    const cryptoKey = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
    raw.fill(0);
    return { cryptoKey, count, expiresAt };
  }

  async function save(orderId, images) {
    try {
      const { cryptoKey, count, expiresAt } = await material(orderId, 'encrypt');
      if (count !== images.length || expiresAt <= Date.now()) throw new Error();
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt({
        name: 'AES-GCM', iv, additionalData: encode(orderId)
      }, cryptoKey, encode(JSON.stringify(images)));
      await photos('readwrite', store => store.put({ id: orderId, expiresAt, iv, ciphertext }));
      remember(orderId);
    } catch {
      throw new Error('Не удалось сохранить заказ до оплаты. Разреши cookie и хранилище сайта, проверь свободное место. Оплата не запускалась.');
    }
  }

  async function read(orderId) {
    const record = await photos('readonly', store => store.get(orderId));
    if (!record || record.expiresAt <= Date.now()) return null;
    const { cryptoKey, count, expiresAt } = await material(orderId, 'decrypt');
    if (expiresAt !== record.expiresAt) return null;
    const bytes = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: record.iv, additionalData: encode(orderId)
    }, cryptoKey, record.ciphertext);
    const images = JSON.parse(new TextDecoder().decode(bytes));
    return Array.isArray(images) && images.length === count ? images : null;
  }

  const erase = id => photos('readwrite', store => store.delete(id)).catch(() => {});
  window.orderStore = { save, read, erase, remember, recent, valid };
  purge();
  window.addEventListener('pageshow', purge);
  setInterval(purge, 15 * 60_000);
})();
