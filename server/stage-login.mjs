import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const cookie = '__Host-tv-stage';
const lifetime = 600_000;
const headers = {
  'Content-Type':'text/html; charset=utf-8',
  'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Robots-Tag':'noindex, nofollow', 'Cache-Control':'no-store'
};

// The owner sends only the public fingerprint through a trusted channel.
// The operator signs one approval with the RUN key outside the web server.
// Neither the fingerprint nor the approval file is a bearer credential.
export function deviceLogin({root,key,origin,until,now=Date.now}) {
  if (!Number.isSafeInteger(until) || until > now()+7200000) throw Error('Invalid access window');
  const mac = text => createHmac('sha256',key).update(origin+'\n'+text).digest('hex');
  let reset=0, attempts=0, approved;
  function device(raw='') {
    const matches=raw.split(/;\s*/).filter(x=>x.startsWith(cookie+'='));
    if (matches.length!==1) return;
    const token=matches[0].slice(cookie.length+1);
    if (!/^\d{13}\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token)) return;
    const [expires,nonce,tag]=token.split('.');
    if (now()>=Math.min(Number(expires),until) ||
        !timingSafeEqual(Buffer.from(tag),Buffer.from(mac('device:'+expires+'.'+nonce)))) return;
    return createHash('sha256').update(token).digest('hex').slice(0,24);
  }
  return {
    authorized(raw) { return !!approved && device(raw)===approved; },
    async login(request) {
      if (request.method!=='GET'||now()>=until)
        return new Response('Доступ запрещён. Проверьте адрес и время действия входа.',{status:403,headers});
      if (now()>=reset) { reset=now()+60000; attempts=0; }
      if (++attempts>30) return new Response(null,{status:429,headers});
      const url=new URL(request.url);
      // A shared link may carry tracking metadata. Never use URL inputs
      // for authentication or echo them into the page or redirect target.
      if (url.search && ![...url.searchParams.keys()].every(k=>/^utm_(source|medium|campaign|content|term)$/.test(k)))
        return new Response('Доступ запрещён. Проверьте адрес и время действия входа.',{status:403,headers});
      if (url.search || url.pathname==='/stage/login/')
        return new Response(null,{status:303,headers:{...headers,Location:'/stage/login'}});
      let id=device(request.headers.get('cookie')||'');
      const responseHeaders=new Headers(headers);
      if (!id) {
        const payload=Math.min(until,now()+lifetime)+'.'+randomBytes(32).toString('hex');
        const pair=cookie+'='+payload+'.'+mac('device:'+payload);
        responseHeaders.set('Set-Cookie',pair+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600');
        id=device(pair);
      } else {
        const signed=await readFile(join(root,'stage-approval.txt'),'utf8').catch(()=>'');
        if (/^[a-f0-9]{64}$/.test(signed) &&
            timingSafeEqual(Buffer.from(signed),Buffer.from(mac('approve:'+until+':'+id)))) {
          approved=id;
          return new Response(null,{status:303,headers:{...headers,Location:'/'}});
        }
      }
      return new Response(`<!doctype html><html lang="ru"><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Вход в TrendVideo AI</title><h1>Закрытая проверка</h1>
        <p>Передайте в чат владельца только этот открытый код текущего браузера.</p>
        <strong id="device">${id}</strong>
        <p>После подтверждения нажмите ссылку в этой же вкладке. Вход действует до 10 минут.</p>
        <a href="/stage/login">Проверить доступ</a>
        <p>Продажи отключены. Используйте только синтетические данные.</p></html>`,{headers:responseHeaders});
    }
  };
}
