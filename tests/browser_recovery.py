"""Offline smoke test: Chromium is restarted twice with the same temporary profile."""
import base64
import json
import mimetypes
import os
import shutil
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

SITE = 'https://trendvideo.test'
PHOTO = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')
PUBLIC = Path('public').resolve()


def main(mobile=False):
    key = base64.b64encode(os.urandom(32)).decode()
    expiry = int(time.time() + 86400) * 1000
    state = {'status': 'created', 'orderId': 'example-order', 'photoCount': 2, 'test': False}
    submissions, polls, errors, invoices, dialogs = [], [], [], [], []
    config = {'test': False, 'available': True}
    accept = False
    checkout = 'https://auth.robokassa.ru/Merchant/Index.aspx?OutSum=269.00'

    def intercept(route):
        req = route.request
        url = urlsplit(req.url)
        path = url.path
        if req.url == checkout:
            return route.fulfill(content_type='text/html', body='Local checkout only')
        if url.netloc != 'trendvideo.test':
            return route.abort()
        if path == '/api/checkout-config':
            return route.fulfill(json=config)
        if not path.startswith('/api/'):
            asset = (PUBLIC / (path.lstrip('/') or 'index.html')).resolve()
            if asset.is_relative_to(PUBLIC) and asset.is_file():
                return route.fulfill(path=asset, content_type=mimetypes.guess_type(asset)[0])
            return route.fulfill(status=404, body='')
        if path == '/api/create-order':
            data = req.post_data_json
            invoices.append(data)
            assert data['confirmLive'] and not data['expectedTest']
            state['orderId'] = data['checkoutId']
            assert data['mode'] == 'custom' and data['imageCount'] == 2 and data['recovery']
            assert data['duration'] == 15 and data['expectedPriceRubles'] == 269
            state.update(duration=15, resolution='720p')
            assert 'private scene' in data['prompt'] and 'images' not in data
            return route.fulfill(headers={
                'Set-Cookie': '__Host-tv-' + state['orderId'] + '=local-private; Max-Age=2592000; Path=/; Secure; HttpOnly; SameSite=Lax',
                'Content-Type': 'application/json'
            }, body=json.dumps(dict(state, amountRubles=data['expectedPriceRubles'],
                                    paymentUrl=checkout)))
        assert 'token=' not in url.query
        if 'local-private' not in req.all_headers().get('cookie', ''):
            return route.fulfill(status=403, json={})
        if path == '/api/order-photo-key':
            if state.get('expired'):
                return route.fulfill(status=403, json={})
            return route.fulfill(json={'key': key, 'count': 2, 'expiresAt': expiry})
        if path == '/api/order':
            return route.fulfill(json=state)
        if path == '/api/start-generation':
            submissions.append(req.post_data_json)
            state.update(status='generating', requestId='mock-task', canStart=False)
            return route.fulfill(json={'status': 'IN_QUEUE', 'requestId': 'mock-task'})
        if path == '/api/generation-status':
            polls.append(req.post_data_json)
            if state.get('video_expired'):
                return route.fulfill(json={'status': 'VIDEO_EXPIRED'})
            state.update(status='completed')
            return route.fulfill(json={'status': 'COMPLETED', 'videoUrl': 'https://video.invalid/ready.mp4'})
        errors.append(path)
        return route.abort()

    with tempfile.TemporaryDirectory() as profile, sync_playwright() as pw:
        def launch():
            ctx = pw.chromium.launch_persistent_context(
                profile, executable_path=shutil.which('chromium'), headless=True,
                viewport={'width': 390, 'height': 844} if mobile else {'width': 1440, 'height': 1000},
                has_touch=mobile, is_mobile=mobile, service_workers='block')
            ctx.route('**/*', intercept)
            page = ctx.pages[0]
            page.set_default_timeout(15000)
            page.on('pageerror', lambda exc: errors.append(str(exc)))
            def dialog(d):
                dialogs.append(d.message)
                if accept:
                    d.accept()
                else:
                    d.dismiss()
            ctx.on('dialog', dialog)
            page.goto(SITE)
            return ctx, page

        def fill(page):
            page.locator('#customIdeaBtn').evaluate("e => e.scrollIntoView({behavior:'instant',block:'center'})")
            page.locator('#customIdeaBtn').click()
            for field in ('customPhoto1', 'customPhoto2'):
                page.locator('#' + field).set_input_files(
                    {'name': field + '.png', 'mimeType': 'image/png', 'buffer': PHOTO})
            page.locator('#customDescription').fill('private scene')
            page.locator('#duration').select_option('15')
            page.locator('#quality').select_option('720p')
            page.locator('#customerEmail').fill('test@example.invalid')
            page.locator('#consent').evaluate("e => e.scrollIntoView({behavior:'instant',block:'center'})")
            page.locator('#consent').check()
            page.locator('#personalDataConsent').check()

        ctx, page = launch()
        config.update(available=False)
        page.reload()
        page.locator('#paymentBadge').filter(has_text='НЕДОСТУПНА').wait_for()
        fill(page)
        assert page.locator('#generate').is_disabled()
        config.update(available=True, test=True)
        page.reload()
        page.locator('#paymentBadge').filter(has_text='ТЕСТОВАЯ').wait_for()
        assert 'Тестовая оплата' in page.locator('#priceEstimate').inner_text()
        config.update(test=False)
        page.reload()
        page.locator('#paymentBadge').filter(has_text='РЕАЛЬНАЯ').wait_for()
        fill(page)
        assert 'Реальная оплата' in page.locator('#priceEstimate').inner_text()
        assert 'тестов' not in page.locator('body').inner_text().lower()
        page.locator('#generate').click()
        assert len(dialogs) == 1 and '269 ₽' in dialogs[0] and not invoices
        accept = True
        stale = ctx.new_page()
        stale.goto(SITE)
        fill(stale)
        page.locator('#generate').click()
        page.wait_for_url(checkout)
        assert not submissions and len(invoices) == 1
        order_id = state['orderId']
        stale.locator('#generate').click()
        stale.get_by_text('Проверь заказ в другой вкладке.', exact=False).wait_for()
        assert len(invoices) == 1
        stale.evaluate("""sessionStorage.setItem('trendvideo_pending_payment', JSON.stringify({orderId:'older-order'}))""")
        stale.reload()
        stale.get_by_text('Ожидаем подтверждение', exact=False).wait_for()
        assert order_id in stale.locator('#status').inner_text()
        stale.close()
        page.goto(SITE)
        page.get_by_text('Ожидаем подтверждение', exact=False).wait_for()
        fill(page)
        assert page.locator('#generate').is_disabled()
        accept = False
        page.get_by_role('button', name='Оформить другой заказ').click()
        assert page.locator('#generate').is_disabled() and len(invoices) == 1
        assert order_id in dialogs[-1]
        accept = True
        page.get_by_role('button', name='Оформить другой заказ').click()
        assert page.locator('#generate').is_enabled() and len(invoices) == 1
        page.get_by_role('button', name='Проверить предыдущий заказ').click()
        page.get_by_text('Ожидаем подтверждение', exact=False).wait_for()
        assert page.locator('#generate').is_disabled()
        assert 'local-private' not in page.evaluate('document.cookie')
        saved = page.evaluate('JSON.stringify([localStorage,sessionStorage])')
        assert order_id in saved and all(x not in saved for x in ('data:image', 'local-private', key))
        ctx.close()

        state.update(status='paid', canStart=False, generationEnabled=False)
        ctx, page = launch()
        page.get_by_text('Запуск видео временно приостановлен', exact=False).wait_for()
        assert len(invoices) == 1 and not submissions
        state.update(canStart=True, generationEnabled=True)
        page.reload()
        page.locator('#status button').wait_for()
        assert order_id in page.locator('#status').inner_text() and not submissions
        check_photo = """async (id) => {
          const db = await new Promise(resolve => {
            const req = indexedDB.open('trendvideo-photos-v1');
            req.onsuccess = () => resolve(req.result);
          });
          const record = await new Promise(resolve => {
            const req = db.transaction('photos').objectStore('photos').get(id);
            req.onsuccess = () => resolve(req.result);
          });
          db.close();
          return record ? [Object.keys(record).sort(), record.ciphertext.byteLength,
            new TextDecoder().decode(record.ciphertext).includes('data:image')] : null;
        }"""
        fields, size, plaintext = page.evaluate(check_photo, order_id)
        assert fields == ['ciphertext', 'expiresAt', 'id', 'iv'] and size > 100 and not plaintext
        state['expired'] = True
        page.locator('#status button').click()
        page.locator('#status input[type=file]').wait_for()
        assert not submissions
        state.pop('expired')
        page.reload()
        page.locator('#status button').wait_for()
        assert not submissions
        page.locator('#status button').click()
        page.locator('#downloadVideo').wait_for()
        assert len(submissions) == 1 and len(submissions[0]['images']) == 2
        assert all(x.startswith('data:image/jpeg;base64,') for x in submissions[0]['images'])
        assert polls == [{'orderId': order_id, 'preferSaved': True}]
        assert page.evaluate(check_photo, order_id) is None
        ctx.close()

        ctx, page = launch()
        page.locator('#downloadVideo').wait_for()
        assert page.locator('#downloadVideo').get_attribute('href') == 'https://video.invalid/ready.mp4'
        assert len(submissions) == 1 and len(polls) == 2
        state.update(status='generating', requestId=None)
        page.goto(SITE + '/order.html?id=' + order_id)
        page.get_by_text('Проверить статус').wait_for()
        assert page.locator('#orderNumber').inner_text() == order_id
        page.locator('#status button').click()
        page.get_by_text('Проверить статус').wait_for()
        assert len(submissions) == 1 and len(polls) == 2
        state.update(status='completed', requestId='mock-task', video_expired=True)
        for path in ['/', '/order.html?id=' + order_id]:
            page.goto(SITE + path)
            page.get_by_text('Срок доступности видео истёк', exact=False).wait_for()
            assert page.locator('#result').is_hidden()
            assert page.locator('#videoResult').get_attribute('src') is None
            assert page.locator('#downloadVideo').get_attribute('href') is None
            assert not page.locator('#status button').count()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
        assert len(submissions) == len(invoices) == 1
        state.pop('video_expired')
        page.locator('a.back').click()
        page.locator('#downloadVideo').wait_for()
        assert '24 час' in page.locator('#status').inner_text()
        page.locator('.tv-order-list a').click()
        page.locator('#downloadVideo').wait_for()
        assert page.url.endswith('/order.html?id=' + order_id)
        assert '24 час' in page.locator('#status').inner_text()
        state.update(status='failed', requestId='old-failure', canRetry=True)
        page.goto(SITE)
        page.get_by_role('button', name='Повторить один раз бесплатно вместо возврата').click()
        page.locator('#status input[type=file]').set_input_files([
            {'name': f'{i}.png', 'mimeType': 'image/png', 'buffer': PHOTO} for i in [1,2]])
        accept = False
        page.get_by_role('button', name='Продолжить без повторной оплаты').click()
        page.wait_for_function('!document.querySelector("#status button").disabled')
        assert len(submissions) == 1 and 'вместо возврата' in dialogs[-1]
        accept = True
        page.get_by_role('button', name='Продолжить без повторной оплаты').click()
        page.locator('#downloadVideo').wait_for()
        assert len(submissions)==2 and len(invoices)==1
        assert submissions[1]['confirmRetry'] and submissions[1]['failedTask']=='old-failure'
        state.update(status='paid', test=True, canRetry=False)
        page.goto(SITE)
        page.get_by_text('Тестовый заказ.', exact=False).wait_for()
        assert not page.locator('#status button').count()
        ctx.clear_cookies()
        assert page.evaluate('''async id => {
          try { await orderStore.save(id, ["one", "two"]); return false; }
          catch (e) { return e.message.includes("Оплата не запускалась"); }
        }''', order_id)
        page.reload()
        page.get_by_text('Не удалось проверить заказ.', exact=False).wait_for()
        fill(page)
        assert page.locator('#generate').is_disabled()
        assert len(submissions) == 2 and len(invoices) == 1
        ctx.close()
        assert not errors, errors
    print('PASS: payment modes, live confirmation, cancellation, stale tab, delayed callback, pause, missing access')
    print('PASS: encrypted 2-photo checkout, two browser restarts, explicit confirmation, playback, free retry, pending and test orders')


if __name__ == '__main__':
    main()
    main(mobile=True)
