(() => {
  'use strict';

  const store = globalThis.orderStore;
  const gate = globalThis.checkoutGate;
  const box = document.getElementById('status');
  const number = document.getElementById('orderNumber');
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const recent = store?.recent() || [];
  const query = globalThis.location && new URLSearchParams(globalThis.location.search);
  const requested = query?.get(number ? 'id' : 'order');
  let session;
  try {
    session = JSON.parse(sessionStorage.getItem('trendvideo_pending_payment'));
  } catch { /* The cookie may still be available after a browser restart. */ }
  // A stale tab must not hide a newer checkout after a refresh. Keep a
  // legacy bearer in its original tab until it has been upgraded to a cookie.
  const selected = store && !store.valid(requested) ? null : requested;
  const orderId = selected || (session?.accessToken && session.orderId) || recent[0]?.id || session?.orderId;
  let accessToken = orderId === session?.orderId ? session?.accessToken : undefined;

  let firstMessage = true;
  function message(text, error = false) {
    if (!box) return;
    box.style.display = 'block';
    box.style.borderColor = error ? '#8a4545' : '#65533b';
    box.style.background = error ? '#351f25' : '#30291e';
    box.style.color = error ? '#ffd1d1' : '#ffe4b2';
    box.style.overflowWrap = 'anywhere';
    box.textContent = (number ? '' : 'Заказ № ' + orderId + '. ') + text;
    if (firstMessage) {
      // Wait until the actions below the message exist. On phones the fixed
      // navigation would cover an action aligned with the viewport bottom.
      requestAnimationFrame(() => box.scrollIntoView({
        behavior: 'smooth', block: matchMedia('(max-width: 600px)').matches ? 'center' : 'nearest'
      }));
      firstMessage = false;
    }
    for (const other of recent) {
      if (other.id === orderId) continue;
      const link = document.createElement('a');
      link.href = '/order.html?id=' + encodeURIComponent(other.id);
      link.textContent = 'Заказ № ' + other.id;
      link.style.color = 'inherit';
      box.append(document.createElement('br'), link);
    }
  }

  function action(label, run) {
    const button = document.createElement('button');
    button.type = 'button';
    button.style.cssText = 'background:none;border:0;color:inherit;text-decoration:underline;font:inherit;cursor:pointer;padding:8px';
    button.textContent = label;
    button.addEventListener('click', async () => {
      if (button.disabled) return;
      button.disabled = true;
      try { await run(); } catch { unavailable(); }
      finally { button.disabled = false; }
    });
    box.append(document.createElement('br'), button);
  }

  function separateOrder(state) {
    gate?.previous(orderId, state);
    if (!gate?.blocked) return;
    action('Оформить другой заказ', () => {
      if (gate.allowSeparate(orderId)) {
        message('Можно оформить отдельный заказ. Оплату предыдущего заказа проверь по его номеру.');
        action('Проверить предыдущий заказ', () => { gate.previous(orderId, 'checking'); return restore(); });
      }
    });
  }

  function paused() {
    message('Заказ оплачен. Запуск видео временно приостановлен. Вернись позже, повторно платить не нужно.');
    action('Проверить статус', restore);
  }

  function unavailable() {
    message('Не удалось проверить заказ. Не оплачивай его повторно. Проверь доступ в том же браузере или сообщи номер заказа поддержке.', true);
    action('Проверить заказ', restore);
    separateOrder('unknown');
  }

  async function lookup(token) {
    const response = await fetch('/api/order?id=' + encodeURIComponent(orderId), {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      cache: 'no-store', redirect: 'error'
    });
    if (!response.ok) throw new Error('Order unavailable');
    return response.json();
  }

  async function post(name, payload) {
    const response = await fetch('/api/' + name, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), cache: 'no-store', redirect: 'error'
    });
    const data = await response.json();
    if (!response.ok && !['START_PENDING', 'UPLOAD_FAILED', 'GENERATION_PAUSED', 'RETRY_PAUSED'].includes(data.status)) {
      throw new Error('Order unavailable');
    }
    return data;
  }

  function failed(data) {
    message('Видео не создано. Не оплачивай повторно. Для проверки и возврата оплаты напиши на trendvideo.support@gmail.com и укажи номер заказа.', true);
    if (data.canRetry) action('Повторить один раз бесплатно вместо возврата', () => selectAgain(data));
    else action('Проверить решение поддержки', restore);
  }

  function queued() {
    message('Фотографии в очереди на обработку. Можно закрыть страницу и вернуться позже. Повторно платить не нужно.');
    action('Проверить статус', restore);
  }

  function pending() {
    message('Запуск ещё не подтверждён. Повторный запуск заблокирован. Не оплачивай заказ снова. Если статус не изменится, сообщи номер заказа поддержке.');
    action('Проверить статус', restore);
  }

  function displayVideo(url) {
    if (new URL(url).protocol !== 'https:') throw new Error('Invalid video URL');
    const video = document.getElementById('videoResult');
    const link = document.getElementById('downloadVideo');
    message('Видео готово. Ссылка поставщика обычно доступна до 24 часов после создания. Сохрани видео сейчас.');
    globalThis.tvSound?.attach(orderId, accessToken, url);
    video.src = url;
    link.href = url;
    link.rel = 'noopener noreferrer';
    document.getElementById('result').style.display = 'block';
  }

  async function waitForVideo(orderId, accessToken, preferSaved = true) {
    const deadline = Date.now() + 10 * 60_000;
    do {
      const data = await post('generation-status', { orderId, accessToken, preferSaved });
      if (data.status === 'START_PENDING') return pending();
      if (data.status === 'COMPLETED' && data.videoUrl) return displayVideo(data.videoUrl);
      if (data.status === 'VIDEO_EXPIRED') {
        document.getElementById('result').style.display = 'none';
        document.getElementById('videoResult').removeAttribute('src');
        document.getElementById('downloadVideo').removeAttribute('href');
        return message('Срок доступности видео истёк. Повторно платить за этот заказ не нужно. Если требуется помощь, сообщи номер заказа поддержке.', true);
      }
      if (data.status === 'FAILED') {
        return failed(await lookup(accessToken));
      }
      message(data.status === 'IN_QUEUE' ? 'Задание в очереди.' : 'Видео создаётся. Можно закрыть страницу и вернуться позже.');
      await wait(5000);
    } while (Date.now() < deadline);
    message('Создание видео занимает больше времени. Не оплачивай заказ повторно.');
    action('Проверить статус', restore);
  }

  async function submit(images, retry) {
    if (retry && !confirm('Согласен на одну бесплатную повторную генерацию вместо возврата оплаты?')) return;
    if (!retry && !confirm('Запустить создание видео по уже оплаченному заказу № ' + orderId + '? Повторной оплаты не будет.')) return;
    message('Подготавливаем оплаченный заказ…');
    const data = await post('start-generation', { orderId, accessToken, images,
      ...(retry ? {confirmRetry:true,failedTask:retry.requestId} : {}) });
    if (data.status === 'QUEUED') return queued();
    if (data.status === 'RETRY_PAUSED') {
      message('Бесплатный повтор пока недоступен. Попробуй позже или обратись за возвратом в поддержку.');
      return action('Проверить статус', restore);
    }
    if (data.status === 'START_PENDING') return pending();
    if (data.status === 'GENERATION_PAUSED') return paused();
    if (data.status === 'UPLOAD_FAILED') {
      message('Загрузка прервалась до запуска. Повторная оплата не нужна.', true);
      action('Проверить заказ', restore);
      return;
    }
    if (!data.requestId) return unavailable();
    await store?.erase(orderId);
    await waitForVideo(orderId, accessToken);
  }

  function selectAgain(data) {
    message('Оплата подтверждена. Сохранённые фото недоступны. Выбери фотографии заново для этого заказа. Повторной оплаты не будет.');
    if (typeof globalThis.compressPhoto !== 'function') {
      const link = document.createElement('a');
      link.href = '/?order=' + encodeURIComponent(orderId);
      link.textContent = 'Выбрать фотографии';
      box.append(document.createElement('br'), link);
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/jpeg,image/png,image/webp';
    input.multiple = data.photoCount === 2 || (!data.photoCount && data.mode === 'custom');
    box.append(document.createElement('br'), input);
    action('Продолжить без повторной оплаты', async () => {
      const files = Array.from(input.files);
      if (!files.length || files.length > 2 || (data.photoCount && data.photoCount !== files.length)) {
        alert('Количество фото по заказу: ' + (data.photoCount || (input.multiple ? '1 или 2' : '1')));
        return;
      }
      await submit(await Promise.all(files.map(file => globalThis.compressPhoto(file))), data.canRetry ? data : null);
    });
  }

  async function restore() {
    try {
      for (let attempt = 0; attempt < 20; attempt++) {
        const data = await lookup(accessToken);
        if (!box) return;
        if (data.orderId !== orderId) return unavailable();
        // A legacy session can be retired only after the new cookie works.
        if (accessToken && store && data.orderId === orderId) {
          try {
            if ((await lookup()).orderId === orderId) {
              store.remember(orderId);
              accessToken = undefined;
            }
          } catch { /* Keep the legacy session if cookies are disabled. */ }
        }
        const supportOrder = document.getElementById('supportOrder');
        if (supportOrder && !supportOrder.value) supportOrder.value = orderId;
        if (data.status === 'created') {
          message('Ожидаем подтверждение ' + (data.test ? 'тестовой ' : '') + 'оплаты. Не оплачивай повторно.');
          separateOrder('created');
          if (attempt < 19) await wait(3000);
          if (gate && !gate.blocked) return;
          continue;
        }
        gate?.previous(orderId, data.test ? 'test' : 'paid');
        if (data.test) {
          await store?.erase(orderId);
          return message('Тестовый заказ. Платная генерация отключена.');
        }
        if (data.status === 'paid' && data.generationEnabled === false) return paused();
        if (data.status === 'paid' && data.canStart) {
          message('Заказ оплачен. Создание видео начнётся только после подтверждения.');
          action('Создать видео без повторной оплаты', async () => {
            const images = await store?.read(orderId).catch(() => null);
            if (images) return submit(images);
            return selectAgain(data);
          });
          return;
        }
        if (data.status === 'generating' && !data.requestId) return data.generationPhase === 'preparing' ? queued() : pending();
        if (data.requestId && ['generating', 'completed', 'failed'].includes(data.status)) {
          await store?.erase(orderId);
          if (data.status === 'failed') return failed(data);
          return await waitForVideo(orderId, accessToken);
        }
        return message('Заказ требует проверки. Сообщи номер заказа поддержке.', true);
      }
      message('Подтверждение оплаты пока не получено. Заказ сохранён.');
      action('Проверить оплату', restore);
      separateOrder('created');
    } catch { unavailable(); }
  }

  if (!orderId || (store && !store.valid(orderId))) {
    gate?.previous(null, 'none');
    if (number) message('Нет сохранённого заказа. Открой страницу в браузере, в котором оформлял заказ.');
    return;
  }
  if (number) number.textContent = orderId;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', restore);
  } else {
    restore();
  }
})();
