import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { createHttpBoundary } from './http-boundary.mjs';
const origin='https://trendvideo-ai.ru';
async function fixture(t,handle,options={}) {
  const server=createHttpBoundary(handle,{origin,...options}); server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return (path,options={},chunks=[])=>new Promise((resolve,reject)=>{
    const r=request({hostname:'127.0.0.1',port:server.address().port,path,method:options.method||'GET',headers:{Host:'trendvideo-ai.ru',...options.headers}},res=>{
      const data=[];res.on('data',c=>data.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(data).toString()}));res.on('error',reject);
    }); r.on('error',reject); for(const chunk of chunks)r.write(chunk);r.end();
  });
}
test('fixed HTTPS origin, cookies preserved, spoofed proxy headers stripped',async t=>{
  const send=await fixture(t,async req=>{
    assert.equal(req.url,origin+'/api/order?id=fixture');assert.equal(req.headers.get('cookie'),'fixture=ok');
    for(const n of ['cf-connecting-ip','x-forwarded-for','x-forwarded-host','forwarded','x-real-ip'])assert.equal(req.headers.get(n),null);
    const h=new Headers({'Cache-Control':'public,max-age=100'});h.append('Set-Cookie','a=1; Secure; HttpOnly');h.append('Set-Cookie','b=2; Secure; HttpOnly');
    return new Response('ok',{headers:h});
  });const r=await send('/api/order?id=fixture',{headers:{Cookie:'fixture=ok','CF-Connecting-IP':'192.0.2.1','X-Forwarded-For':'192.0.2.1','X-Forwarded-Host':'other.invalid',Forwarded:'for=192.0.2.1','X-Real-IP':'192.0.2.1'}});
  assert.equal(r.status,200);assert.deepEqual(r.headers['set-cookie'],['a=1; Secure; HttpOnly','b=2; Secure; HttpOnly']);assert.equal(r.headers['cache-control'],'no-store');assert.equal(r.headers['referrer-policy'],'no-referrer');
});
test('reject host, absolute target, cross-origin and compressed requests before handler',async t=>{
  let calls=0; const send=await fixture(t,()=>{calls++;return new Response('bad');});
  for(const [path,opts,status] of [['/',{headers:{Host:'other.invalid'}},421],['//other.invalid/',{},400],['/',{headers:{Origin:'https://other.invalid'}},403],['/',{method:'POST',headers:{'Content-Encoding':'gzip'}},415]])assert.equal((await send(path,opts)).status,status);
  assert.equal(calls,0);
});
test('bounded fixed and chunked body, no partial invocation',async t=>{
  let calls=0;const send=await fixture(t,async req=>{calls++;return new Response(await req.text());},{maxBytes:8});
  assert.equal((await send('/api/test',{method:'POST',headers:{'Content-Length':'9'}},['123456789'])).status,413);
  assert.equal((await send('/api/test',{method:'POST'},['12345','6789'])).status,413);
  const r=await send('/api/test',{method:'POST'},['1234','5678']);assert.equal(r.status,200);assert.equal(r.body,'12345678');assert.equal(calls,1);
});
test('generic failures contain no secret or URL',async t=>{
  const send=await fixture(t,()=>{throw Error('SECRET');});const r=await send('/api/fixture?secret=value');assert.equal(r.status,500);assert.doesNotMatch(r.body,/secret|value/i);
});
test('concurrent request cap rejects extra request without invoking handler',async t=>{
  const {promise,resolve}=Promise.withResolvers();const started=Promise.withResolvers();let calls=0;
  const send=await fixture(t,async()=>{calls++;started.resolve();await promise;return new Response('ok');},{maxActive:1});
  const first=send('/api/test');await started.promise;
  try {assert.equal((await send('/api/test')).status,503);assert.equal(calls,1);} finally {resolve();await first;}
});

test('connection options cannot downgrade explicit credentials or discard Origin', async t=>{
  let calls = 0;
  const send = await fixture(t,()=>{calls++;return new Response('bad');});
  for (const field of ['Authorization','Origin','Cookie','Content-Type','X-TV-Probe-Key']) {
    const result = await send('/api/order',{headers:{Connection:field,Authorization:'Bearer invalid',Cookie:'fixture=ok',Origin:origin}});
    assert.equal(result.status,400);
  }
  assert.equal(calls,0);
});

test('body limits apply per route and the stage key never reaches the Worker',async t=>{
  let calls = 0;
  const send = await fixture(t,req=>{
    calls++;
    assert.equal(req.headers.has('x-tv-probe-key'),false);
    return new Response('ok');
  });
  const post = {method:'POST',headers:{'X-TV-Probe-Key':'synthetic'}};
  for (const [path,limit] of [['support',65536],['operator-telegram',32768],['mixmedia-callback',65536],
    ['robokassa-result',65536],['start-generation',10065536],['validate-generation',10065536]]) {
    const body = 'a'.repeat(limit);
    assert.equal((await send('/api/'+path,post,[body])).status,200,path);
    assert.equal((await send('/api/'+path,post,[body,'x'])).status,413,path);
  }
  assert.equal(calls,6);
});

test('browser asset fan-out neither exhausts nor bypasses the API cap',async t=>{
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  let assets = 0;
  const send = await fixture(t,async req=>{
    if (!new URL(req.url).pathname.startsWith('/api/')) {
      if (++assets === 9) entered.resolve();
      await gate.promise;
    }
    return new Response('ok');
  },{maxActive:1});
  const burst = Array.from({length:9},(_,i)=>send('/design/art/'+i+'.webp'));
  try {
    await Promise.race([entered.promise,Promise.race(burst).then(()=>assert.fail("asset rejected"))]);
    assert.equal((await send('/api/checkout-config')).status,200);
  } finally { gate.resolve(); }
  for(const result of await Promise.all(burst)) assert.equal(result.status,200);
});
