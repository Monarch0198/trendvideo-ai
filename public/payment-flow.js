(() => {
  'use strict';

  // Оплата пока заблокирована: Robokassa ещё проверяет магазин.
  // После активации подключим полноценный платёжный сценарий.
  const PAYMENT_FLOW_ENABLED = false;

  const generateButton = document.getElementById('generate');
  const status = document.getElementById('status');

  if (!generateButton) return;

  // Убираем старый обработчик кнопки, который показывал тестовое сообщение.
  const newButton = generateButton.cloneNode(true);
  generateButton.replaceWith(newButton);

  newButton.addEventListener('click', (event) => {
    event.preventDefault();

    if (!PAYMENT_FLOW_ENABLED) {
      if (status) {
        status.textContent =
          'Оплата пока не активирована. Магазин ожидает подтверждения Robokassa. Деньги не списываются.';
      } else {
        alert(
          'Оплата пока не активирована. Магазин ожидает подтверждения Robokassa. Деньги не списываются.'
        );
      }
      return;
    }
  });

  console.log('TrendVideo AI: payment-flow.js подключён.');
})();
