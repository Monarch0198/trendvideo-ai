"""A fresh, isolated HTTPS origin. Requires Chromium, OpenSSL and Node 24."""
import base64
import hashlib
import pathlib
import shutil
import subprocess
import tempfile

from playwright.sync_api import sync_playwright


def certificate(directory):
    cert = str(directory/'tls.crt')
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                    '-days', '1', '-keyout', str(directory/'tls.key'), '-out', cert,
                    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
                   check=True, stderr=subprocess.PIPE)
    public = subprocess.check_output(['openssl', 'x509', '-in', cert, '-noout', '-pubkey'])
    der = subprocess.check_output(['openssl', 'pkey', '-pubin', '-outform', 'der'], input=public)
    return base64.b64encode(hashlib.sha256(der).digest()).decode()


def check(browser, base, width, process):
    context = browser.new_context(viewport=dict(width=width, height=844 if width==390 else 1000),
                                  is_mobile=width==390, has_touch=width==390)
    page = context.new_page()
    assert page.goto(base).status == 403
    for suffix in ('/', '?utm_source=chatgpt.com', '/?utm_medium=share'):
        response = page.goto(base+'/stage/login'+suffix)
        assert response.status == 200 and page.url == base+'/stage/login'
        assert response.request.redirected_from.response().status == 303
    assert page.goto(base+'/stage/login?token=forbidden').status == 403
    assert page.goto(base+'/stage/login').status == 200
    cookie = context.cookies()[0]
    assert cookie['secure'] and cookie['httpOnly'] and cookie['sameSite']=='Strict'
    assert page.evaluate('document.cookie') == ''
    device = page.locator('#device').inner_text()
    assert page.goto(base).status == 403
    assert page.goto(base+'/stage/login').status == 200
    assert device == page.locator('#device').inner_text()
    process.stdin.write(device+'\n')
    process.stdin.flush()
    assert process.stdout.readline().strip() == 'approved'
    errors = []
    page.on('response', lambda r: errors.append(r.status) if r.status >= 400 else None)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.get_by_text('Проверить доступ').click()
    page.wait_for_url(base+'/')
    page.wait_for_load_state('networkidle')
    print('Navigation ms', width, page.evaluate('performance.getEntriesByType("navigation")[0].loadEventEnd'))
    page.wait_for_function("document.querySelector('#paymentBadge').textContent.includes('НЕДОСТУПНА')")
    assert page.locator('#generate').is_disabled()
    assert page.evaluate('window.isSecureContext && !!window.TrendVideoArtwork')
    page.wait_for_function("navigator.serviceWorker.controller?.state === 'activated'")
    assert page.evaluate("async()=> (await (await caches.open('trendvideo-v10')).keys()).length") == 0
    assert page.locator('#supportForm').count() == 1
    assert page.locator('.faq-section').is_visible()
    public = pathlib.Path(__file__).resolve().parents[1] / 'public'
    assets = ['/'+path.relative_to(public).as_posix() for path in public.rglob('*')
              if path.suffix in {'.png', '.jpeg', '.jpg', '.webp'}]
    assert len(assets) >= 14
    assert page.evaluate('''async paths => {
        for (const path of paths) {
            const image = new Image();
            image.src = path;
            await image.decode();
            if (!(image.naturalWidth && image.naturalHeight)) return false;
        }
        return true;
    }''', assets)
    for path in ('/order', '/oferta', '/privacy', '/consent'):
        response = page.goto(base+path, wait_until='networkidle')
        assert response.status == 200 and response.headers['cache-control'] == 'no-store'
        assert page.title() and page.locator('body').inner_text().strip()
    assert page.evaluate("async()=> (await (await caches.open('trendvideo-v10')).keys()).length") == 0
    assert not errors, errors
    context.close()
    print('PASS HTTPS stage, no private cache, checkout closed', width)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as root:
        spki = certificate(pathlib.Path(root))
        process = subprocess.Popen(['node', 'tests/stage-tls.mjs', root], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            origin = process.stdout.readline().strip()
            assert origin.startswith('https://127.0.0.1:')
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=shutil.which('chromium'),
                    args=['--ignore-certificate-errors-spki-list='+spki,
                          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
                try:
                    for size in (390, 1440):
                        check(browser, origin, size, process)
                finally:
                    browser.close()
        finally:
            process.terminate()
            process.wait(timeout=15)
        assert process.returncode == 0
