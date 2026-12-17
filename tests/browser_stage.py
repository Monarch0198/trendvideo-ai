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


def check(browser, base, width):
    context = browser.new_context(viewport=dict(width=width, height=1000))
    page = context.new_page()
    errors = []
    page.on('response', lambda r: errors.append(r.status) if r.status >= 400 else None)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(base, wait_until='networkidle')
    page.wait_for_function("document.querySelector('#paymentBadge').textContent.includes('НЕДОСТУПНА')")
    assert page.locator('#generate').is_disabled()
    assert page.evaluate('window.isSecureContext && !!window.TrendVideoArtwork')
    page.wait_for_function("navigator.serviceWorker.controller?.state === 'activated'")
    assert page.evaluate("async()=> (await (await caches.open('trendvideo-v9')).keys()).length") == 0
    assert not errors, errors
    context.close()
    print('PASS HTTPS stage, no private cache, checkout closed', width)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as root:
        spki = certificate(pathlib.Path(root))
        process = subprocess.Popen(['node', 'tests/stage-tls.mjs', root], stdout=subprocess.PIPE, text=True)
        try:
            origin = process.stdout.readline().strip()
            assert origin.startswith('https://127.0.0.1:')
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=shutil.which('chromium'),
                    args=['--ignore-certificate-errors-spki-list='+spki,
                          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
                try:
                    for size in (390, 1440):
                        check(browser, origin, size)
                finally:
                    browser.close()
        finally:
            process.terminate()
            process.wait(timeout=15)
        assert process.returncode == 0
