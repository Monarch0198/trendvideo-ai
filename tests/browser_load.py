"""Local SEO and loading checks with a simulated network, no remote pages."""
import functools
import hashlib
import threading
import shutil
import xml.etree.ElementTree as ET
from urllib.parse import urlsplit
from browser_sw import Handler, ThreadingHTTPServer, PUBLIC, sync_playwright


def verify(page, base):
    origin = 'https://trendvideo-ai.ru/'
    assert page.title() and page.locator('meta[name=description]').get_attribute('content')
    assert page.locator('link[rel=canonical]').get_attribute('href') == origin
    assert 'index' in page.locator('meta[name=robots]').get_attribute('content').split(',')
    assert ET.parse(PUBLIC/'sitemap.xml').findtext('.//{*}loc') == origin
    assert 'Sitemap: '+origin+'sitemap.xml' in (PUBLIC/'robots.txt').read_text()
    print('PASS canonical, index, robots, sitemap')
    og = page.evaluate("""Object.fromEntries(Array.from(document.querySelectorAll('meta[property^="og:"]'),
        el=>[el.getAttribute('property'),el.content]))""")
    for key in ('title','description','image','image:alt','type','site_name','locale'):
        assert og['og:'+key]
    assert og['og:url']==origin and og['og:image'].startswith(origin)
    assert (PUBLIC/og['og:image'][len(origin):]).is_file()
    assert page.locator('meta[name="twitter:card"]').get_attribute('content')=='summary_large_image'
    print('PASS social metadata and image')
    for file in ('index.html','order.html','oferta.html','privacy.html','consent.html'):
        page.goto(base+file)
        if file=='order.html':
            assert 'noindex' in page.locator('meta[name=robots]').get_attribute('content')
        for link in page.eval_on_selector_all('a[href],script[src],link[rel=stylesheet],link[rel=manifest]',
                                              'nodes=>nodes.map(n=>n.href||n.src)'):
            if link.startswith('mailto:'):
                assert '@' in link
                continue
            assert link.startswith(base),link
            assert (PUBLIC/(urlsplit(link).path.strip('/') or 'index.html')).is_file(),link
    print('PASS local links and order noindex')
    versions = []
    for name in ('oferta','privacy','consent'):
        data = (PUBLIC/(name+'.html')).read_bytes()
        versions.append(hashlib.sha1(b'blob %d\0'%len(data)+data).hexdigest())
    for file in (PUBLIC/'checkout.js',PUBLIC.parent/'src/index.js'):
        assert ':'.join(versions) in file.read_text(),file
    print('PASS consent document versions')


def load(browser, base, width):
    context = browser.new_context(viewport=dict(width=width,height=844),is_mobile=width<600,
                                  service_workers='block')
    page = context.new_page()
    session = context.new_cdp_session(page)
    session.send('Network.enable')
    session.send('Network.emulateNetworkConditions', dict(offline=False,latency=80,
                 downloadThroughput=500000,uploadThroughput=125000))
    page.add_init_script("""new PerformanceObserver(list=>{
        window.lastPaint = list.getEntries().at(-1).startTime
    }).observe({type:'largest-contentful-paint',buffered:true})""")
    errors = []
    page.on('pageerror',lambda e: errors.append(str(e)))
    page.on('response', lambda r: errors.append(r.status) if r.status>=400 else None)
    for label in ('cold','repeat'):
        page.goto(base,wait_until='networkidle')
        page.wait_for_function('window.lastPaint>0')
        metrics = page.evaluate("""() => {
            const res=performance.getEntriesByType('resource');
            return {ttfb:performance.getEntriesByType('navigation')[0].responseStart,
                fcp:performance.getEntriesByName('first-contentful-paint')[0].startTime,
                lcp:window.lastPaint, webp:res.filter(r=>r.name.endsWith('.webp')).length,
                png:res.filter(r=>r.name.endsWith('.png')).length,
                bytes:res.reduce((n,r)=>n+r.transferSize,0)}
        }""")
        assert not errors,errors
        assert metrics['png']==0 and metrics['webp']>0
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        print('PASS',width,label,metrics)
    if width==390:
        verify(page,base)
    context.close()


if __name__ == '__main__':
    Handler.legacy = False
    ThreadingHTTPServer.request_queue_size = 64
    handler = functools.partial(Handler,directory=str(PUBLIC))
    with ThreadingHTTPServer(('127.0.0.1',0),handler) as server, sync_playwright() as pw:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        browser = pw.chromium.launch(executable_path=shutil.which('chromium'),
            args=['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
        try:
            for width in (390,1440):
                load(browser,'http://127.0.0.1:%s/' % server.server_port,width)
        finally:
            browser.close()
            server.shutdown()
