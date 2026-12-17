(() => {
  'use strict';
  // Offer, privacy policy and separate consent document Git blob versions, in that order.
  const consentVersion = '074d11971c66c8d971502d0ea7098779cdf03c85:672b6c090ef451ed5d76ee4c86bd6b7dc3b8e608:78ce32829c4ece278ec3e6468c29251008e62f90';
  const store = globalThis.orderStore;
  const latest = () => store?.recent()[0]?.id;
  const initial = latest();
  let available = false;
  let test;
  let checked = false;
  let separate = false;
  let pending = false;
  let previousPaid;
  let selected;
  let note = 'Проверяем режим оплаты…';

  async function configure() {
    available = false;
    let badge = 'ОПЛАТА НЕДОСТУПНА';
    note = 'Оплата временно недоступна. Обнови страницу позже.';
    try {
      const response = await fetch('/api/checkout-config', { cache: 'no-store', redirect: 'error' });
      const config = await response.json();
      if (response.ok && config.available === true && typeof config.test === 'boolean') {
        test = config.test;
        available = true;
        badge = test ? 'ТЕСТОВАЯ ВЕРСИЯ' : 'РЕАЛЬНАЯ ОПЛАТА';
        note = test ? 'Тестовая оплата. Деньги не списываются, генерация отключена.'
          : 'Реальная оплата. Создание видео начнётся после оплаты и твоего подтверждения.';
      }
    } catch { /* Keep checkout closed. Recovery remains available. */ }
    document.getElementById('paymentBadge').textContent = badge;
    document.getElementById('paymentNote').textContent = note;
    document.getElementById('paymentFaq').textContent = note;
    estimatePrice();
    updateGenerateButton();
    if (!available) setTimeout(configure, 60000);
  }

  function ready() {
    return available && checked && (!pending || separate);
  }

  function previous(id, state) {
    selected = id;
    checked = state !== 'checking';
    if (!checked) separate = false;
    pending = state === 'unknown' || state === 'created';
    previousPaid = state === 'paid' ? id : undefined;
    updateGenerateButton();
  }

  function allowSeparate(id) {
    if (!confirm('Оплата заказа № ' + id + ' ещё не проверена. Если ты уже платил, дождись подтверждения. Оформить отдельный заказ с новой оплатой?')) return false;
    separate = true;
    updateGenerateButton();
    return true;
  }

  function confirmOrder(amount) {
    if (!ready()) return false;
    if (initial && initial !== selected && !confirm('В этом браузере есть другой заказ № ' + initial +
        '. Проверь его оплату. Продолжить оформление отдельного заказа?')) return false;
    if (previousPaid && !confirm('Заказ № ' + previousPaid +
        ' уже оплачен. Создать отдельный заказ с новой оплатой?')) return false;
    return test || confirm('Реальная оплата — ' + amount +
      ' ₽. При оплате в Робокассе деньги будут списаны. Перейти к оплате?');
  }

  async function open(order, images) {
    // The lock spans the status check, invoice creation and persistent save.
    // Tabs opened before checkout must reload and restore the new order.
    if (!navigator.locks?.request || !crypto.randomUUID) {
      throw new Error('Обнови браузер для безопасной оплаты. Оплата не запускалась.');
    }
    return navigator.locks.request('trendvideo-checkout', { ifAvailable: true }, async lock => {
      if (!lock || initial !== latest() || !ready()) {
        throw new Error('Проверь заказ в другой вкладке. Обнови страницу перед оплатой.');
      }
      const consentAccepted = document.getElementById('consent')?.checked === true;
      if (!consentAccepted) throw new Error('Подтверди согласие с офертой и политикой конфиденциальности.');
      const personalDataConsentAccepted = document.getElementById('personalDataConsent')?.checked === true;
      if (!personalDataConsentAccepted) throw new Error('Подтверди отдельное согласие на обработку персональных данных.');
      const checkoutId = crypto.randomUUID();
      const response = await fetch('/api/create-order', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
        body: JSON.stringify({ ...order, recovery: true, checkoutId, consentAccepted, personalDataConsentAccepted, consentVersion, expectedTest: test, confirmLive: !test })
      });
      const submitted = await response.json();
      if (!response.ok) throw new Error(submitted.error || 'Не удалось создать заказ.');
      if (submitted.test !== test || submitted.amountRubles !== order.expectedPriceRubles ||
          submitted.orderId !== checkoutId || submitted.accessToken || !submitted.paymentUrl) {
        throw new Error('Параметры заказа изменились. Обнови страницу и проверь цену и режим оплаты.');
      }
      const url = new URL(submitted.paymentUrl);
      if (url.origin !== 'https://auth.robokassa.ru' || url.pathname !== '/Merchant/Index.aspx' ||
          url.searchParams.get('OutSum') !== order.expectedPriceRubles.toFixed(2) ||
          (test ? url.searchParams.get('IsTest') !== '1' : url.searchParams.has('IsTest'))) {
        throw new Error('Не удалось проверить счёт. Оплата не запускалась.');
      }
      await store.save(submitted.orderId, images);
      globalThis.tvSound?.remember(submitted.orderId);
      showStatus('Заказ № ' + submitted.orderId + '. Переходим к ' + (test ? 'тестовой оплате…' : 'оплате…'));
      location.assign(url.href);
    });
  }

  globalThis.checkoutGate = { ready, previous, allowSeparate, confirmOrder, open,
    get note() { return note; }, get blocked() { return pending && !separate; } };
  document.addEventListener('DOMContentLoaded', configure);
})();
