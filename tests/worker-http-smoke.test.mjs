import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';
import { startOfflineHttp } from './offline-http-runtime.mjs';

const origin='https://trendvideo-ai.ru';
const root=new URL('../',import.meta.url);
const migrations=['0001_order_recovery.sql','0002_unique_invoice.sql','0003_mixmedia_budget.sql','0004_mixmedia_jobs.sql','0005_order_consents.sql','0006_operator_monitor.sql','0007_support_limits.sql'];
async function initialize(db){
  await db.exec(await readFile(new URL('tests/legacy-schema.sql',root),'utf8'));
  for(const name of migrations)await db.exec(await readFile(new URL('migrations/'+name,root),'utf8'));
}
function send(port,path,{method='GET',headers={},body}={}){
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,method,headers:{Host:'trendvideo-ai.ru',...headers}},res=>{
      const chunks=[];res.on('data',v=>chunks.push(v));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));res.on('error',reject);
    });req.on('error',reject);req.end(body);
  });
}
test('real Worker over local HTTP: all seven migrations, assets, synthetic invoice, signature, recovery, callback replay and cron',async()=>{
  let outbound=0;
  const runtime=await startOfflineHttp({worker,publicDirectory:fileURLToPath(new URL('public/',root)),initialize,
    bindings:{ROBOKASSA_MERCHANT_LOGIN:'synthetic-shop',ROBOKASSA_MODE:'test',ROBOKASSA_TEST_PASSWORD_1:'fixture-sign',ROBOKASSA_TEST_PASSWORD_2:'fixture-result',PAID_GENERATION_ENABLED:'false'},
    provider:()=>{outbound++;throw Error('Network forbidden in smoke test');}});
  const get=(path,headers={})=>send(runtime.port,path,{headers});
  const post=(path,body,headers={})=>send(runtime.port,path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  try{
    assert.match((await get('/')).body,/TrendVideo AI/);
    assert.equal((await get('/design/art/banner-76d812a63b9c.webp')).headers['content-type'],'image/webp');
    for(const path of ['/order.html','/oferta.html','/privacy.html','/consent.html','/?InvId=synthetic']){
      const res=await get(path);assert.equal(res.status,200,path);assert.equal(res.headers['cache-control'],'no-store',path);
    }
    assert.equal((await get('/api/unknown')).status,404);
    assert.deepEqual(JSON.parse((await get('/api/health')).body),{status:'ok',service:'TrendVideo AI'});
    assert.deepEqual(JSON.parse((await get('/api/checkout-config')).body),{test:true,available:true});
    const invoiceBody={recovery:true,mode:'standard',duration:5,resolution:'480p',imageCount:1,email:'fixture@example.invalid',prompt:'synthetic',expectedPriceRubles:29,expectedTest:true,checkoutId:randomUUID()};
    const checkout=await post('/api/create-order',invoiceBody);
    assert.equal(checkout.status,200,checkout.body);
    const order=JSON.parse(checkout.body);assert.equal(order.test,true);assert.equal(order.amountRubles,29);assert.equal(order.accessToken,undefined);
    const cookie=checkout.headers['set-cookie'][0];assert.match(cookie,/^__Host-tv-/);for(const flag of ['Secure','HttpOnly','SameSite=Lax'])assert.ok(cookie.includes(flag));
    const key=cookie.split(';')[0],orderPath='/api/order?id='+order.orderId;
    assert.equal((await get(orderPath)).status,400);
    assert.equal(JSON.parse((await get(orderPath,{Cookie:key})).body).status,'created');
    assert.equal((await post('/api/create-order',invoiceBody)).status,409);
    // Never open the generated payment URL. Sign a synthetic callback locally.
    const payment=new URL(order.paymentUrl);assert.equal(payment.searchParams.get('IsTest'),'1');const InvId=payment.searchParams.get('InvId');
    const notify=(OutSum,signature)=>send(runtime.port,'/api/robokassa-result',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({InvId,OutSum,SignatureValue:signature}).toString()});
    const sign=sum=>createHash('md5').update(sum+':'+InvId+':fixture-result').digest('hex');
    assert.equal((await notify('29.00','invalid')).status,403);
    assert.equal((await notify('28.999',sign('28.999'))).status,400);
    for(let i=0;i<2;i++){const res=await notify('29.00',sign('29.00'));assert.equal(res.status,200);assert.equal(res.body,'OK'+InvId);}
    const recovered=JSON.parse((await get(orderPath,{Cookie:key})).body);assert.equal(recovered.status,'paid');assert.equal(recovered.canStart,false);
    assert.equal(await runtime.DB.prepare('SELECT count(*) n FROM orders').first('n'),1);
    assert.equal(await runtime.DB.prepare('SELECT count(*) n FROM payment_events').first('n'),1);
    await runtime.DB.exec("INSERT INTO support_attempts(ip_key,email_key,at_s) VALUES('fixture','fixture',unixepoch()-3700)");
    assert.equal(await runtime.tick(),true);
    assert.equal(await runtime.DB.prepare('SELECT count(*) n FROM support_attempts').first('n'),0);
    assert.deepEqual((await runtime.DB.prepare('PRAGMA foreign_key_check').all()).results,[]);
    assert.equal(outbound,0);
  }finally{await runtime.close();}
});
