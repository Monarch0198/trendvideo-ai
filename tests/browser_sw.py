"""Loopback-only Chromium checks. Optionally pass the archived v8 sw.js."""
import functools
import shutil
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

PUBLIC = Path(__file__).resolve().parents[1] / 'public'
OLD = (Path(sys.argv[1]).read_bytes() if len(sys.argv)>1 else
       b"self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()))")


class Handler(SimpleHTTPRequestHandler):
    legacy = True

    def log_message(self, *args):
        pass

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/sw.js' and Handler.legacy:
            body, mime = OLD, 'text/javascript'
        elif path.startswith('/api/'):
            body, mime = b'{"test":true,"available":true}', 'application/json'
        elif path == '/favicon.ico':
            return self.send_error(404)
        else:
            return super().do_GET()
        self.send_response(200)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)


def check(browser, base):
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True)
    p = ctx.new_page()
    p.set_default_timeout(30000)
    p.goto(base)
    p.wait_for_function("navigator.serviceWorker.controller?.state === 'activated'")
    p.evaluate("""async () => {
        const old = await caches.open('trendvideo-v8');
        await old.put('/order.html?id=fixture',new Response('stale'));
        await caches.open('other-app');
    }""")
    p.evaluate("""() => {
        window.upgraded = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => window.upgraded = true, {once:true});
    }""")
    Handler.legacy = False
    p.evaluate('async () => {await (await navigator.serviceWorker.ready).update()}')
    # A Promise object can satisfy a truthiness poll before activation.
    # First wait for synchronous state, then await and assert actual cache data.
    p.wait_for_function("window.upgraded && navigator.serviceWorker.controller?.state === 'activated'")
    assert p.evaluate("""async () => window.upgraded && (await caches.has('trendvideo-v10')) &&
        !(await caches.has('trendvideo-v8'))""")
    assert p.evaluate("caches.has('other-app')")
    print('PASS upgrade and cleanup')
    # No extra warm reload should be necessary to initialize the catalog.
    assert p.evaluate("""async () => {
        const c = await caches.open('trendvideo-v10');
        const shell = ['/','/design/theme.css','/design/artwork.js','/design/theme.js',
                       '/sound.js','/scores.js','/checkout.js','/order-store.js','/payment-flow.js'];
        return (await Promise.all(shell.map(path=>c.match(path)))).every(Boolean);
    }""")
    print('PASS public shell available without warm reload')
    p.reload(wait_until='domcontentloaded')
    p.wait_for_function("document.querySelector('#paymentBadge').textContent.includes('ТЕСТОВАЯ')")
    private = ['/order.html','/order.html?id=fixture','/?InvId=123','/api/order?id=fixture','/api/checkout-config']
    probe = """paths => Promise.all(paths.map(async path=>{
        try { return (await fetch(path,{cache:'no-store'})).status } catch {return 0}
    }))"""
    assert p.evaluate(probe, private) == [200]*len(private)
    keys = p.evaluate("""async () => (await (await caches.open('trendvideo-v10')).keys())
        .map(r=>r.url)""")
    assert not p.evaluate("caches.has('trendvideo-v8')")
    assert not any(base.rstrip('/')+path in keys for path in private)
    assert base in keys and base+'checkout.js' in keys and base+'design/theme.css' in keys, keys
    print('PASS online exclusions')
    ctx.set_offline(True)
    assert p.evaluate(probe, private) == [0]*len(private)
    print('PASS no offline order, return or API fallback')
    assert p.reload().status == 200
    p.wait_for_function("document.querySelector('#paymentBadge').textContent.includes('НЕДОСТУПНА')")
    assert p.locator('#generate').is_disabled()
    assert p.evaluate('!!window.TrendVideoArtwork')
    print('PASS offline public catalog, checkout disabled')
    ctx.close()


if __name__ == '__main__':
    handler = functools.partial(Handler, directory=str(PUBLIC))
    ThreadingHTTPServer.request_queue_size = 64
    with ThreadingHTTPServer(('127.0.0.1',0),handler) as server, sync_playwright() as pw:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        browser = pw.chromium.launch(executable_path=shutil.which('chromium'),
            args=['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
        try:
            check(browser, 'http://127.0.0.1:%s/' % server.server_port)
        finally:
            browser.close()
            server.shutdown()
