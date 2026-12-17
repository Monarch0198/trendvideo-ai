"""Offline editor exercise. Only loopback fixtures, no provider access."""
import json, mimetypes, shutil, subprocess, tempfile, threading, ssl
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
from browser_stage import certificate

def ff(*args):
    return subprocess.check_output(['ffmpeg','-nostdin','-v','error',*map(str,args)])

def run(root):
    source=root/'fixture.mp4'
    ff('-f','lavfi','-i','color=c=navy:s=480x854:r=24','-f','lavfi','-i','sine=frequency=443',
       '-t','5','-threads','1','-c:v','libx264','-c:a','aac',source)
    for ext in ['wav','mp3']:
        ff('-f','lavfi','-i','sine=frequency=328:duration=1',root/('song.'+ext))
    def digest(p):
        return ff('-i',p,'-c','copy','-map','0:v:0','-f','hash','-')
    expected=digest(source)
    long_video=root/'long.mp4'
    ff('-f','lavfi','-i','color=c=olive:s=720x1280:r=24','-t','15','-threads','1','-c:v','libx264',long_video)
    calls=[]
    downloads=[]
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*a): pass
        def reply(self,code,content,kind='application/json'):
            self.send_response(code)
            self.send_header('Content-Type',kind)
            self.send_header('Content-Length',str(len(content)))
            self.end_headers()
            self.wfile.write(content)
        def do_GET(self):
            path=urlsplit(self.path).path
            if path=='/api/order':
                return self.reply(200,json.dumps(dict(orderId='demo',status='completed',requestId='done',test=False,mode='custom')).encode())
            if path=='/api/checkout-config':return self.reply(200,b'{"available":true,"test":true}')
            if path=='/fixture.mp4' and self.headers.get('Sec-Fetch-Dest')=='empty' and fallback:
                return self.reply(403,b'')
            if path=='/fixture.mp4':return self.reply(200,source.read_bytes(),'video/mp4')
            if path=='/media/ffmpeg-core.wasm': downloads.append(path)
            if path in ['/media/ffmpeg-core.js','/media/ffmpeg-core.wasm']:
                f=Path('node_modules/@ffmpeg/core/dist/esm')/Path(path).name
            else:
                f=Path('public')/(path.strip('/') or 'index.html')
                if not f.resolve().is_relative_to(Path('public').resolve()):return self.reply(404,b'')
            if not f.is_file():return self.reply(404,b'')
            self.reply(200,f.read_bytes(),mimetypes.guess_type(f.name)[0] or 'application/octet-stream')
        def do_POST(self):
            body=self.rfile.read(int(self.headers['content-length']))
            calls.append((self.path,body))
            if self.path not in ['/api/sound-source','/api/generation-status']:return self.reply(403,b'{}')
            self.reply(200,json.dumps(dict(status='COMPLETED',videoUrl=base+'/fixture.mp4',duration=duration)).encode())
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    pin=certificate(root)
    cert,key=root/'tls.crt',root/'tls.key'
    ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert,key)
    server.socket=ctx.wrap_socket(server.socket,server_side=True)
    base='https://127.0.0.1:'+str(server.server_port)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    try:
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=shutil.which('chromium'),args=['--ignore-certificate-errors-spki-list='+pin,'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
            for width in [390,1440]:
                fallback=width==1440
                duration=15 if fallback else 5
                page=browser.new_page(is_mobile=width==390,has_touch=width==390,viewport=dict(width=width,height=890),service_workers='block')
                page.route('**/*',lambda route:route.continue_() if route.request.url.startswith(base+'/') else route.abort())
                errors=[]
                page.on('pageerror',lambda exc:errors.append(str(exc)))
                page.set_default_timeout(12000)
                page.goto(base)
                loc=page.locator
                assert loc('#trends > :first-child').inner_text().startswith('Оживи воспоминания')
                assert 'от 19 ₽' in loc('.tv-memory').inner_text()
                loc('.tv-memory').click()
                assert loc('#animatePhotoPanel').is_visible() and loc('#animationType').input_value()=='smile'
                assert page.evaluate('activeMode')=='animate'
                loc('.tv-sound summary').click()
                loc('.kind').select_option('catalog')
                assert loc('.tracks option').count()==12
                assert loc('audio').evaluate('a=>a.src.startsWith("blob:")')
                assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
                print('PASS',width,'first card, smile, price, scores, mobile fit',flush=True)
                page.goto(base+'/order.html?id=demo')
                loc('#result summary').click()
                assert loc('#downloadVideo').get_attribute('href')==base+'/fixture.mp4'
                loc('.kind').select_option('own')
                loc('.song').set_input_files(dict(name='bad.exe',mimeType='audio/wav',buffer=b'fake'))
                assert loc('.tv-sound button').is_disabled()
                page.evaluate("""() => {navigator.locks.request('trendvideo-mux',()=>new Promise(r=>window.unlock=r))}""")
                page.wait_for_function('!!window.unlock')
                loc('.kind').select_option('mute')
                loc('.tv-sound button').click()
                loc('[role=status]').filter(has_text='Дождись').wait_for()
                page.evaluate('unlock()')
                if fallback:
                    loc('.tv-sound button').click()
                    loc('.local').wait_for(state='visible')
                    loc('.local').set_input_files(long_video)
                    expected=digest(long_video)
                cases=['catalog','mute','mp3','wav'] if width==390 else ['catalog']
                for mode in cases:
                    loc('.kind').select_option('own' if mode in ['mp3','wav'] else mode)
                    if mode in ['mp3','wav']:loc('.song').set_input_files(root/('song.'+mode))
                    if mode!='mute':
                        loc('input[type=range]').fill('35')
                        assert loc('audio').evaluate('a=>a.volume')==0.35
                    loc('.tv-sound button').click()
                    page.wait_for_function("!document.querySelector('.tv-sound button').disabled",timeout=100000)
                    assert loc('.tv-sound a').is_visible(),loc('.tv-sound [role=status]').inner_text()
                    with page.expect_download() as download:loc('.tv-sound a').click()
                    out=root/'result.mp4'
                    download.value.save_as(out)
                    assert digest(out)==expected
                    streams=json.loads(subprocess.check_output(['ffprobe','-v','error','-show_streams','-of','json',out]))['streams']
                    audio=[s for s in streams if s['codec_type']=='audio']
                    assert not audio if mode=='mute' else len(audio)==1 and audio[0]['codec_name']=='aac' and abs(float(audio[0]['duration'])-duration)<0.25
                    print('PASS',width,mode,'download, audio, video packet hash',flush=True)
                loc('.kind').select_option('original')
                assert loc('.tv-sound a').is_hidden() and loc('#downloadVideo').get_attribute('href')==base+'/fixture.mp4'
                assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
                assert not errors,errors
                page.close()
            browser.close()
        assert all(path in ['/api/sound-source','/api/generation-status'] and len(body)<150 for path,body in calls)
        assert len(downloads)==2
        assert sum(p=='/api/sound-source' for p,b in calls)==6
        print('PASS no file upload, payment or generation requests')
    finally:
        server.shutdown()
        server.server_close()
if __name__=='__main__':
    with tempfile.TemporaryDirectory() as d: run(Path(d))
