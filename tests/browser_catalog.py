"""Offline responsive checks for the approved catalog. Intercept checkout before saving."""
import mimetypes
import shutil
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
from browser_recovery import SITE, PUBLIC, PHOTO

PRICES = {
    'standard': [29, 49, 49, 69, 59, 79, 69, 89],
    'animate': [19, 29, 29, 39, 39, 49, 49, 59],
    'custom': [49, 89, 79, 139, 99, 169, 119, 199, 149, 269],
}


def check(browser, width, height):
    mobile = width < 600
    ctx = browser.new_context(viewport=dict(width=width, height=height),
                              is_mobile=mobile, has_touch=mobile, service_workers='block',
                              reduced_motion='reduce')
    orders, errors, references, support = [], [], [], []

    def intercept(route):
        url = urlsplit(route.request.url)
        if url.netloc != 'trendvideo.test':
            return route.abort()
        if url.path == '/api/checkout-config':
            return route.fulfill(json={'test': True, 'available': True})
        if url.path == '/api/create-order':
            orders.append(route.request.post_data_json)
            return route.fulfill(status=409, json={'error': f'Local checkout intercepted {len(orders)}'})
        if url.path == '/api/support':
            support.append(route.request.post_data_json)
            if len(support) == 1:
                return route.fulfill(status=503, json={'error': 'Local failure'})
            return route.fulfill(json={'ok': True})
        if url.path.endswith('-reference(1).png'):
            references.append(url.path)
        if url.path.startswith('/api/'):
            errors.append(url.path)
            return route.abort()
        path = (PUBLIC / (url.path.lstrip('/') or 'index.html')).resolve()
        if not path.is_relative_to(PUBLIC) or not path.is_file():
            return route.fulfill(status=404, body='')
        return route.fulfill(path=path, content_type=mimetypes.guess_type(path)[0])

    ctx.route('**/*', intercept)
    page = ctx.new_page()
    page.set_default_timeout(15000)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('dialog', lambda d: (errors.append(d.message), d.dismiss()))
    page.goto(SITE)
    loc = page.locator
    loc('body.tv-design').wait_for()
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
    assert loc('.tv-nav').evaluate("n=>getComputedStyle(n).position==='fixed'") == mobile
    assert not references
    loc('.tv-action').click()
    assert page.url.endswith('#tv-catalog')
    for anchor in ['tv-catalog', 'tv-orders', 'support', 'tv-home']:
        loc(f'.tv-nav a[href="#{anchor}"]').click()
        assert page.url.endswith('#' + anchor) and loc('#'+anchor).is_visible()
    cards = loc('#trends .trend')
    assert cards.count() == 8
    banner = loc('link[rel="preload"][as="image"]').get_attribute('href')
    assert banner.startswith('/design/art/banner-') and banner.endswith('.webp')
    assert banner in loc('.tv-hero').evaluate("e => getComputedStyle(e).backgroundImage")
    assert all(urlsplit(s).path.startswith('/design/art/') and urlsplit(s).path.endswith('.webp')
               for s in cards.locator('img').evaluate_all('imgs=>imgs.map(e=>e.src)'))
    assert cards.locator('img[loading="lazy"][decoding="async"]').count() == 8
    for card in cards.all():
        img = card.locator('img')
        img.scroll_into_view_if_needed()
        img.evaluate('e=>e.decode()')
        size = img.bounding_box()
        assert abs(size['width'] - size['height']) < 1 and size['width'] > 80, size
        assert img.evaluate("e=>e.naturalWidth===e.naturalHeight && e.naturalWidth>0 && getComputedStyle(e).objectFit==='contain'")
    assert len(set(cards.locator('img').evaluate_all('imgs=>imgs.map(e=>e.src)'))) == 8
    assert len(set(round(c.bounding_box()['x']) for c in cards.all())) == (2 if mobile else 4)
    for i, count in enumerate([8, 2, 2, 1, 1, 2, 1]):
        loc('.tv-filter button').nth(i).click()
        assert loc('#trends .trend:visible').count() == count
    loc('.tv-filter button').first.click()

    for doc in ['oferta', 'privacy', 'consent']:
        link = loc(f'label a[href="/{doc}.html"]')
        assert link.is_visible() and loc(f'footer a[href="/{doc}.html"]').is_visible()
        with page.expect_popup() as popup:
            link.click()
        child = popup.value
        content = child.locator('body').inner_text()
        assert 'trendvideo.support@gmail.com' in content
        if doc == 'oferta':
            assert 'Поликарпова Надежда Николаевна' in content and '612602062829' in content
        child.close()
    assert 'Поликарпова Надежда Николаевна' in loc('footer').inner_text()
    warning = loc('#videoAvailability')
    assert warning.is_visible() and 'Скачай' in warning.inner_text() and '24 час' in warning.inner_text()
    assert not loc('#consent').is_checked()
    assert not loc('#personalDataConsent').is_checked()
    loc('#customerEmail').fill('client@example.invalid')

    def upload(field):
        loc('#'+field).set_input_files({'name': 'mock.png', 'mimeType': 'image/png', 'buffer': PHOTO})

    def remove(field, button):
        upload(field)
        loc(button).click()
        assert loc('#'+field).evaluate('input => input.files.length') == 0
        assert not loc(button).is_visible()

    def submit(mode, count, seconds=5, resolution='480p'):
        index = [5, 8, 10, 12, 15].index(seconds)*2 + int(resolution == '720p')
        price = PRICES[mode][index]
        loc('#duration').select_option(str(seconds))
        loc('#quality').select_option(resolution)
        estimate = loc('#priceEstimate')
        assert estimate.is_visible() and f'— {price} ₽' in estimate.inner_text()
        if seconds == 15:
            assert f'Премиум-видео · 15 секунд · {resolution}. К оплате — {price} ₽' in estimate.inner_text()
        before = len(orders)
        loc('#generate').click()
        page.get_by_text(f'Local checkout intercepted {before+1}', exact=True).wait_for()
        page.wait_for_function('!document.querySelector("#generate").disabled')
        assert len(orders) == before + 1, (len(orders), before)
        body = orders[-1]
        assert [body[k] for k in ('mode', 'duration', 'resolution', 'imageCount', 'expectedPriceRubles')] == [
            mode, seconds, resolution, count, price]
        assert body['expectedTest'] and not body['confirmLive'] and 'images' not in body
        assert body['consentAccepted'] is True and body['personalDataConsentAccepted'] is True
        assert body['consentVersion'] == '074d11971c66c8d971502d0ea7098779cdf03c85:672b6c090ef451ed5d76ee4c86bd6b7dc3b8e608:78ce32829c4ece278ec3e6468c29251008e62f90'
        return body['prompt']

    for i, card in enumerate(cards.all()):
        card.click()
        if i == 0:
            for image in ['#rumpelDisplay', '#girlDisplay']:
                loc(image).evaluate('e=>e.decode()')
            assert sorted(references) == ['/girl-reference(1).png', '/rumpel-reference(1).png']
            remove('rumpelPhoto', '#removeRumpelPhoto')
            remove('secondPhoto', '#removeSecondPhoto')
            assert loc('#generate').is_disabled() and not orders
            loc('#consent').check()
            assert loc('#generate').is_disabled() and not orders
            loc('#personalDataConsent').check()
        else:
            if i == 1:
                loc('#insertExample').click()
                assert loc('#prompt').input_value() == card.get_attribute('data-description')
                loc('#prompt').fill('')
                remove('photo', '#removePhoto')
                assert loc('#generate').is_disabled()
            upload('photo')
        if i in (5, 6):
            assert card.get_attribute('data-prompt') in submit('custom', 1, 15, '480p')
            field = 'royalPhoto' if i == 5 else 'romancePhoto'
            remove(field, '#remove' + field[0].upper() + field[1:])
            upload(field)
        premium = i in (0, 5, 6)
        mode = 'custom' if premium else 'standard'
        assert card.locator('.tv-price').inner_text() == f'от {PRICES[mode][0]} ₽'
        count = 2 if premium else 1
        original = submit(mode, count)
        assert card.get_attribute('data-prompt') in original
        assert loc('#duration option[value="15"]').count() == 1
        for quality in ('480p', '720p'):
            assert submit('custom', count, 15, quality) == original
        assert submit(mode, count, 12, '720p') == original
        print(f'PASS {width}x{height}: {card.locator("b").inner_text()} 15s 480p/720p, original prompt, 12s tariff', flush=True)
    for mode in PRICES:
        if mode == 'standard':
            cards.nth(1).click()
        elif mode == 'animate':
            loc('#duration').select_option('15')
            loc('.tv-quick button').nth(1).click()
            assert loc('#duration').input_value() == '12'
            remove('animatePhoto', '#animatePhoto + div button')
            assert loc('#generate').is_disabled()
            upload('animatePhoto')
            options = loc('#animationType option').all()
            assert len(options) == 17
            prompts = set()
            for option in options:
                value = option.get_attribute('value')
                loc('#animationDropdownButton').click()
                loc(f'.animation-dropdown-option[data-value="{value}"]').click()
                assert loc('#animationType').input_value() == value
                assert loc('#animationDropdownLabel').inner_text() == option.text_content()
                assert loc('#animationDropdownButton').get_attribute('aria-expanded') == 'false'
                assert [o.get_attribute('value') for o in loc('#duration option').all()] == ['5','8','10','12']
                prompts.add(submit(mode, 1, 12))
            assert len(prompts) == 17
            loc('.tv-memory').click()
            assert loc('#animationType').input_value() == 'smile'
            assert loc('#animationDropdownLabel').inner_text() == 'Улыбка'
            memory = submit('animate', 1)
            assert 'family photograph' in memory and 'warm, slight smile' in memory
            assert 'sound' not in orders[-1] and 'music' not in orders[-1]
            print('PASS',width,'memories uses animate 19 RUB with preserved atmosphere',flush=True)
        else:
            loc('.tv-quick button').first.click()
            for field in ['customPhoto1', 'customPhoto2']:
                remove(field, f'#{field} + div button')
            upload('customPhoto1')
            loc('#customDescription').fill('my synthetic scene')
            own_prompt = submit(mode, 1)
            assert 'my synthetic scene' in own_prompt
            for quality in ('480p', '720p'):
                assert submit(mode, 1, 15, quality) == own_prompt
            upload('customPhoto2')
        durations = [5, 8, 10, 12] + ([15] if mode != 'animate' else [])
        assert [int(o.get_attribute('value')) for o in loc('#duration option').all()] == durations
        for seconds in durations:
            for resolution in ('480p', '720p'):
                tariff = 'custom' if seconds == 15 else mode
                submit(tariff, 2 if mode == 'custom' else 1, seconds, resolution)
    loc('#personalDataConsent').uncheck()
    assert loc('#generate').is_disabled()
    loc('#personalDataConsent').check()
    loc('#consent').uncheck()
    assert loc('#generate').is_disabled()
    loc('#customIdeaBtn').click()
    assert not loc('#customIdeaPanel').is_visible()
    loc('#animatePhotoBtn').click()
    assert loc('#animatePhotoPanel').is_visible()
    loc('#animatePhotoBtn').click()
    assert not loc('#animatePhotoPanel').is_visible()
    loc('#supportName').fill('Mock')
    loc('#supportEmail').fill('test@example.invalid')
    loc('#supportOrder').fill('local-order')
    loc('#supportMessage').fill('Local question')
    loc('#supportSubmit').click()
    loc('#supportStatus').filter(has_text='Local failure').wait_for()
    assert loc('#supportMessage').input_value() == 'Local question'
    loc('#supportSubmit').click()
    loc('#supportStatus').filter(has_text='Сообщение отправлено').wait_for()
    assert len(support) == 2 and support[0] == support[1] and support[1]['order'] == 'local-order'
    assert not loc('#supportMessage').input_value()
    assert not errors, errors
    ctx.close()
    print(f'PASS {width}x{height}: 8 square effects, 7 filters, 17 animations, custom, 26 prices, legal links, consent')


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=shutil.which('chromium'), headless=True)
        for size in [(390, 844), (1440, 1000)]:
            check(browser, *size)
        browser.close()
