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


def main():
    key = base64.b64encode(os.urandom(32)).decode()
    expiry = int(time.time() + 86400) * 1000
    state = {'status': 'created', 'orderId': 'example-order', 'photoCount': 2, 'test': False}
    submissions, polls, errors = [], [], []

    def intercept(route):
        req = route.request
        url = urlsplit(req.url)
        path = url.path
        if url.netloc != 'trendvideo.test':
            return route.abort()
        if path == '/simulated-checkout':
            return route.fulfill(content_type='text/html', body='Local checkout only')
        if not path.startswith('/api/'):
            asset = (PUBLIC / (path.lstrip('/') or 'index.html')).resolve()
            if asset.is_relative_to(PUBLIC) and asset.is_file():
                return route.fulfill(path=asset, content_type=mimetypes.guess_type(asset)[0])
            return route.fulfill(status=404, body='')
        if path == '/api/create-order':
            data = req.post_data_json
            assert data['mode'] == 'custom' and data['imageCount'] == 2 and data['recovery']
            assert 'private scene' in data['prompt'] and 'images' not in data
            return route.fulfill(headers={
                'Set-Cookie': '__Host-tv-example-order=local-private; Max-Age=2592000; Path=/; Secure; HttpOnly; SameSite=Lax',
                'Content-Type': 'application/json'
            }, body=json.dumps(dict(state, amountRubles=data['expectedPriceRubles'],
                                    paymentUrl=SITE + '/simulated-checkout')))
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
            state.update(status='completed')
            return route.fulfill(json={'status': 'COMPLETED', 'videoUrl': 'https://video.invalid/ready.mp4'})
        errors.append(path)
        return route.abort()

    with tempfile.TemporaryDirectory() as profile, sync_playwright() as pw:
        def launch():
            ctx = pw.chromium.launch_persistent_context(
                profile, executable_path=shutil.which('chromium'), headless=True,
                service_workers='block')
            ctx.route('**/*', intercept)
            page = ctx.pages[0]
            page.set_default_timeout(6000)
            page.on('pageerror', lambda exc: errors.append(str(exc)))
            page.on('dialog', lambda d: d.accept())
            page.goto(SITE)
            return ctx, page

        ctx, page = launch()
        page.locator('#customIdeaBtn').click()
        for field in ('customPhoto1', 'customPhoto2'):
            page.locator('#' + field).set_input_files(
                {'name': field + '.png', 'mimeType': 'image/png', 'buffer': PHOTO})
        page.locator('#customDescription').fill('private scene')
        page.locator('#customerEmail').fill('test@example.invalid')
        page.locator('#consent').check(force=True)
        page.locator('#generate').click()
        page.wait_for_url('**/simulated-checkout')
        assert not submissions
        assert 'local-private' not in page.evaluate('document.cookie')
        saved = page.evaluate('JSON.stringify([localStorage,sessionStorage])')
        assert 'example-order' in saved and all(x not in saved for x in ('data:image', 'local-private', key))
        ctx.close()

        state.update(status='paid', canStart=True)
        ctx, page = launch()
        page.locator('#status button').wait_for()
        assert 'example-order' in page.locator('#status').inner_text() and not submissions
        check_photo = """async () => {
          const db = await new Promise(resolve => {
            const req = indexedDB.open('trendvideo-photos-v1');
            req.onsuccess = () => resolve(req.result);
          });
          const record = await new Promise(resolve => {
            const req = db.transaction('photos').objectStore('photos').get('example-order');
            req.onsuccess = () => resolve(req.result);
          });
          db.close();
          return record ? [Object.keys(record).sort(), record.ciphertext.byteLength,
            new TextDecoder().decode(record.ciphertext).includes('data:image')] : null;
        }"""
        fields, size, plaintext = page.evaluate(check_photo)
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
        assert polls == [{'orderId': 'example-order', 'preferSaved': True}]
        assert page.evaluate(check_photo) is None
        ctx.close()

        ctx, page = launch()
        page.locator('#downloadVideo').wait_for()
        assert page.locator('#downloadVideo').get_attribute('href') == 'https://video.invalid/ready.mp4'
        assert len(submissions) == 1 and len(polls) == 2
        state.update(status='generating', requestId=None)
        page.goto(SITE + '/order.html?id=example-order')
        page.get_by_text('Проверить статус').wait_for()
        assert page.locator('#orderNumber').inner_text() == 'example-order'
        page.locator('#status button').click()
        page.get_by_text('Проверить статус').wait_for()
        assert len(submissions) == 1 and len(polls) == 2
        state.update(status='paid', test=True)
        page.goto(SITE)
        page.get_by_text('Тестовый заказ.', exact=False).wait_for()
        assert not page.locator('#status button').count()
        ctx.clear_cookies()
        assert page.evaluate('''async () => {
          try { await orderStore.save("example-order", ["one", "two"]); return false; }
          catch (e) { return e.message.includes("Оплата не запускалась"); }
        }''')
        page.reload()
        page.get_by_text('Не удалось проверить заказ.', exact=False).wait_for()
        assert len(submissions) == 1
        ctx.close()
        assert not errors, errors
    print('PASS: encrypted 2-photo checkout, two browser restarts, explicit confirmation, playback, pending and test orders')


if __name__ == '__main__':
    main()
