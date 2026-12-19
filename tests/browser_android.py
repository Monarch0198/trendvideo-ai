"""Loopback rehearsal of the USB helper. Synthetic MP4, no external traffic."""
import base64, json, pathlib, shutil, subprocess, tempfile
from playwright.sync_api import sync_playwright
from browser_stage import certificate

with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    pin = certificate(root)
    process = subprocess.Popen(['node', 'scripts/android-stage.mjs', directory],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        base = 'https://127.0.0.1:8443'
        login = process.stdout.readline().strip()
        assert login == base + '/stage/login'
        with sync_playwright() as pw:
            # Fix the cache budget so Chromium can retain a 10 MiB entry even on a small CI disk.
            browser = pw.chromium.launch_persistent_context(str(root/'profile'),viewport=dict(width=390, height=844), is_mobile=True, has_touch=True, executable_path=shutil.which('chromium'),
                args=['--disk-cache-size=268435456','--ignore-certificate-errors-spki-list='+pin,
                      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
            page = browser.new_page()
            assert page.goto(base+'/').status == 403
            assert page.goto(login).status == 200
            process.stdin.write(page.locator('#device').inner_text()+'\n')
            process.stdin.flush()
            assert process.stdout.readline().strip() == 'approved'
            page.get_by_text('Проверить доступ').click()
            page.wait_for_url(base+'/')
            page.wait_for_function("document.querySelector('#paymentBadge').textContent.includes('НЕДОСТУПНА')")
            assert page.locator('#generate').is_disabled()
            assert page.evaluate("async()=> (await fetch('/api/create-order',{method:'POST'})).status")==403
            assert page.goto(base+'/order.html?id=demo').headers['cache-control']=='no-store'
            page.locator('#result summary').click()
            clip = page.evaluate("""async()=>{const r=await fetch("/fixture.mp4"); const data=await r.blob();
                const reader=new FileReader();reader.readAsDataURL(data);
                return new Promise(resolve=>reader.onload=()=>resolve([r.headers.get("cache-control"),reader.result]))}""")
            assert clip[0]=="no-store"
            (root/"source.mp4").write_bytes(base64.b64decode(clip[1].split(",")[1]))
            cdp = page.context.new_cdp_session(page)
            cdp.send('Network.enable')
            codes = []
            def events(event):
                if any(k.lower()=='etag' for k in event['headers']):
                    print({k:v for k,v in event['headers'].items() if k.lower() in ['content-encoding','content-length','cache-control']})
                    codes.append(event['statusCode'])
            cdp.on('Network.responseReceivedExtraInfo', events)
            page.locator('.kind').select_option('catalog')
            page.locator('.tv-sound button').click()
            # Credential-free download deliberately cannot read a private video.
            page.locator('.local').wait_for(state='visible')
            page.locator('.local').set_input_files(root/'source.mp4')
            page.locator('.tv-sound button').click()
            page.locator('.tv-sound a').wait_for(state='visible',timeout=95000)
            with page.expect_download() as download:
                page.locator('.tv-sound a').click()
            download.value.save_as(root/'out.mp4')
            result = subprocess.check_output(['ffprobe','-v','error','-show_streams','-of','json',root/'out.mp4'])
            assert sorted(s['codec_name'] for s in json.loads(result)['streams']) == ['aac','h264']
            code = """async()=>{const r=await fetch('/media/ffmpeg-core.wasm',{integrity:
              'sha256-n1eUelvVMNjwDFs/LLKjSS+qfl2CMxU0LWqGVtCmt7c='});
              return [r.status,r.headers.get('cache-control'),(await r.arrayBuffer()).byteLength]}"""
            assert page.evaluate(code)==[200,'private, no-cache, must-revalidate',32232419]
            print('Observed network codes',codes,flush=True)
            assert 200 in codes and 304 in codes
            assert page.evaluate("async()=> (await (await caches.open('trendvideo-v10')).keys()).length")==0
            page.context.clear_cookies()
            assert page.evaluate("async()=> (await fetch('/media/ffmpeg-core.wasm')).status")==403
            assert page.evaluate("async()=> (await fetch('/fixture.mp4')).status")==403
            print('PASS private Android rehearsal, MP4, revalidation, revocation')
            browser.close()
    finally:
        process.terminate()
        process.wait(timeout=10)
        assert process.returncode==0
