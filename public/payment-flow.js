(() => {
  'use strict';

  const STORAGE_KEY = 'trendvideo_pending_payment';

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

    const statusBox = document.getElementById('statusBox');

    try {
      const response = await fetch(
        `/api/order?id=${encodeURIComponent(order.orderId)}&token=${encodeURIComponent(order.accessToken)}`
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Не удалось проверить заказ.');
      }

      if (data.status === 'paid') {
        if (statusBox) {
          statusBox.textContent =
            'Тестовая оплата подтверждена! Заказ принят. Генерация видео пока отключена.';
        }
        sessionStorage.removeItem(STORAGE_KEY);
        return;
      }

      if (data.status === 'created') {
        if (statusBox) {
          statusBox.textContent =
            'Платёж пока не подтверждён. Если ты уже оплатил, подожди немного и обнови страницу.';
        }
        return;
      }

      if (statusBox) {
        statusBox.textContent =
          `Статус заказа: ${data.status}.`;
      }
    } catch (error) {
      console.error('Ошибка проверки оплаты:', error);

      if (statusBox) {
        statusBox.textContent =
          'Не удалось проверить оплату. Обнови страницу немного позже.';
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', checkPaymentReturn);
  } else {
    checkPaymentReturn();
  }
})();
