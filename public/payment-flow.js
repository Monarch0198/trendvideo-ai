(() => {
  'use strict';

  const STORAGE_KEY = 'trendvideo_pending_payment';
  const statusBox = document.getElementById('status');

  function showMessage(message, isError = false) {
    if (!statusBox) return;

    statusBox.style.display = 'block';
    statusBox.style.borderColor = isError ? '#8a4545' : '#65533b';
    statusBox.style.background = isError ? '#351f25' : '#30291e';
    statusBox.style.color = isError ? '#ffd1d1' : '#ffe4b2';
    statusBox.textContent = message;
    statusBox.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest'
    });
  }

  const wait = ms =>
    new Promise(resolve => setTimeout(resolve, ms));

  async function checkPaymentReturn() {
    const saved = sessionStorage.getItem(STORAGE_KEY);

    if (!saved) return;

    let order;

    try {
      order = JSON.parse(saved);
    } catch {
      sessionStorage.removeItem(STORAGE_KEY);
      return;
    }

    if (!order.orderId || !order.accessToken) return;

    showMessage('Проверяем статус тестовой оплаты...');

    for (let attempt = 1; attempt <= 20; attempt++) {
      try {
        const response = await fetch(
          `/api/order?id=${encodeURIComponent(order.orderId)}`,
          { headers: { Authorization: `Bearer ${order.accessToken}` } }
        );

        const data = await response.json();

        if (!response.ok) {
          throw new Error(data.error || 'Ошибка проверки заказа');
        }

        if (data.status === 'paid') {
          showMessage(
            'Тестовая оплата подтверждена! Заказ принят. Генерация видео пока отключена.'
          );

          sessionStorage.removeItem(STORAGE_KEY);
          return;
        }

        if (data.status === 'generating' && !data.requestId) {
          showMessage(
            'Запуск видео ещё не подтверждён. Не оформляй новый заказ. Если статус не изменится, обратись в поддержку.'
          );
          return;
        }

        if (data.status !== 'created') {
          showMessage(`Текущий статус заказа: ${data.status}.`);
          return;
        }

        showMessage(
          `Ожидаем подтверждение Робокассы... Проверка ${attempt} из 20.`
        );

      } catch (error) {
        console.error('Ошибка проверки оплаты:', error);
        showMessage(
          'Не удалось проверить статус заказа. Попробуй обновить страницу.',
          true
        );
        return;
      }

      if (attempt < 20) {
        await wait(3000);
      }
    }

    showMessage(
      'Робокасса пока не подтвердила оплату. Заказ сохранён. Обнови страницу позже, чтобы проверить статус.'
    );
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', checkPaymentReturn);
  } else {
    checkPaymentReturn();
  }
})();
