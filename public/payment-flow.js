(() => {
  'use strict';

  const generateButton = document.getElementById('generate');
  const status = document.getElementById('status');

  if (!generateButton) return;

  const newButton = generateButton.cloneNode(true);
  newButton.disabled = false;
  newButton.removeAttribute('disabled');

  generateButton.replaceWith(newButton);

  newButton.addEventListener('click', (event) => {
    event.preventDefault();

    if (status) {
      status.textContent =
        'Оплата пока не активирована. Магазин ожидает подтверждения Robokassa. Деньги не списываются.';
    } else {
      alert('Оплата пока не активирована. Деньги не списываются.');
    }
  });

  console.log('TrendVideo AI: payment-flow.js подключён.');
})();
