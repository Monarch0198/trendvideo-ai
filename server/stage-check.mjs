// Explicit, offline synthetic exercise. Runs before listen(). No provider
// credentials are imported and the signed payment link never leaves memory.
import assert from 'node:assert/strict';
import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import worker from '../src/index.js';
import { trackTasks } from './stage.mjs';
import { openStage, stageDirectory, filename } from './storage.mjs';
import { saveStage, restoreStage } from './backup.mjs';

export const options={mode:'custom',duration:15,resolution:'720p',prompt:'synthetic'};

export function photos() {
  // Valid 1x1 PNG plus an ancillary padding chunk. Largest whole base64
  // groups fitting in the 5,000,000-character limit including the prefix.
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  return [1,2].map(n=>{
    const chunk=Buffer.alloc(3749982-png.length,n);
    chunk.writeUInt32BE(chunk.length-12);
    chunk.write('paDd',4);
    chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4);
    return 'data:image/png;base64,'+Buffer.concat([png.subarray(0,-12),chunk,png.subarray(-12)]).toString('base64');
  });
}

function documentVersions() {
  return ['oferta','privacy','consent'].map(name=>{
    const file=readFileSync(new URL('../public/'+name+'.html',import.meta.url));
    return createHash('sha1').update('blob '+file.length+'\0').update(file).digest('hex');
  }).join(':');
}

export async function exercise(root,origin,secret) {
  assert.match(secret,/^[a-f0-9]{64}$/);
  const marker=join(root,'stage-receipt.bin');
  const fresh=!existsSync(marker);
  const DB=openStage(root,{fresh});
  const tasks=trackTasks();
  const random=()=>randomBytes(32).toString('hex');
  const env={DB,STAGE_ORIGIN:origin,ROBOKASSA_MODE:'live',ROBOKASSA_MERCHANT_LOGIN:'synthetic',
    ROBOKASSA_PASSWORD_1:random(),ROBOKASSA_PASSWORD_2:random(),PAID_GENERATION_ENABLED:'true',
    MIXMEDIA_API_KEY:random(),MM_QUEUE_KEY:random(),MIXMEDIA_WEBHOOK_SECRET:'whsec_'+random(),
    MIXMEDIA_MONITOR_ENABLED:'true',MIXMEDIA_USD_RUB:'100',MIXMEDIA_BUFFER_RUB:'100'};
  let uploads=0, creates=0, unexpected=0, cookie, orderId;
  const before=globalThis.fetch;
  globalThis.fetch=async (url,init)=>{
    const req=new Request(url,init);
    const target=new URL(req.url);
    if (target.origin==='https://mixmedia.tech' && req.headers.get('authorization')==='Bearer '+env.MIXMEDIA_API_KEY) {
      switch (target.pathname) {
        case '/api/v1/user/balance':
          return Response.json({code:200,data:{balance:'100.0000',balanceRub:'10000.0000',currency:'USD'}});
        case '/api/v1/files/upload':
          assert.ok((await req.arrayBuffer()).byteLength>=3749982);
          return Response.json({data:{url:'https://example.invalid/photo'+(++uploads)}});
        case '/api/v1/jobs/createTask':
          creates++;
          return Response.json({code:200,data:{taskId:'synthetic-task'}});
        case '/api/v1/jobs/recordInfo':
          return Response.json({taskId:'synthetic-task',state:'success',videoUrl:'https://example.invalid/video.mp4'});
      }
    }
    unexpected++;
    throw Error('Unexpected subrequest');
  };
  async function api(path,body,status=200,credential=cookie) {
    const headers={Origin:origin};
    if (credential) headers.Cookie=credential;
    if (body && !(body instanceof URLSearchParams)) {
      headers['Content-Type']='application/json';
      body=JSON.stringify(body);
    }
    const response=await worker.fetch(new Request(origin+'/api/'+path,{
      method:body?'POST':'GET',headers,body
    }),env,tasks);
    assert.equal(response.status,status,path.split('?')[0]+' HTTP '+response.status);
    return response;
  }
  const receiptKey=createHash('sha256').update('receipt:'+secret).digest();
  try {
    assert.equal((await DB.prepare('SELECT count(*) n FROM stage_migrations WHERE seq>0').first()).n,7);
    if (fresh) {
      await worker.scheduled({scheduledTime:Date.now()},env);
      const response=await api('create-order',{...options,expectedPriceRubles:269,imageCount:2,
        email:'stage@example.invalid',recovery:true,expectedTest:false,confirmLive:true,checkoutId:randomUUID(),
        consentAccepted:true,personalDataConsentAccepted:true,consentVersion:documentVersions()});
      cookie=response.headers.get('set-cookie').split(';')[0];
      const invoice=await response.json();
      orderId=invoice.orderId;
      const InvId=new URL(invoice.paymentUrl).searchParams.get('InvId');
      const notify=(OutSum,status=200,password=env.ROBOKASSA_PASSWORD_2)=>api('robokassa-result',
        new URLSearchParams({InvId,OutSum,SignatureValue:createHash('md5')
          .update([OutSum,InvId,password].join(':')).digest('hex')}),status);
      await notify('269.00',403,'invalid');
      await notify('269.001',400);
      for (let i=0;i<2;i++) assert.equal(await (await notify('269.00')).text(),'OK'+InvId);
      assert.equal((await DB.prepare('SELECT count(*) n FROM payment_events').first()).n,1);
      console.log('TV_MOCK migrations=7 payment=1 invalid_rejected=2');
      const images=photos();
      assert.equal((await (await api('validate-generation',{...options,images})).json()).imageCount,2);
      assert.equal((await (await api('start-generation',{orderId,images})).json()).requestId,'synthetic-task');
      assert.equal((await (await api('generation-status',{orderId})).json()).status,'COMPLETED');
    } else {
      const sealed=readFileSync(marker);
      const dec=createDecipheriv('aes-256-gcm',receiptKey,sealed.subarray(0,12));
      dec.setAuthTag(sealed.subarray(-16));
      ({cookie,orderId}=JSON.parse(Buffer.concat([dec.update(sealed.subarray(12,-16)),dec.final()])));
    }
    await api('order?id='+orderId,undefined,400,'');
    const order=await (await api('order?id='+orderId)).json();
    assert.equal(order.status,'completed');
    assert.equal(order.amountKopecks,26900);
    assert.equal((await (await api('start-generation',{orderId})).json()).requestId,'synthetic-task');
    await tasks.drain();
    assert.equal(creates,fresh?1:0);
    assert.equal(uploads,fresh?2:0);
    assert.equal(unexpected,0);
    if (fresh) {
      const iv=randomBytes(12);
      const enc=createCipheriv('aes-256-gcm',receiptKey,iv);
      writeFileSync(marker,Buffer.concat([iv,enc.update(JSON.stringify({cookie,orderId})),enc.final(),enc.getAuthTag()]),
        {flag:'wx',mode:0o600});
    }
    console.log('TV_ORDER',JSON.stringify({fresh,uploads,creates,duplicateBlocked:true,recovered:!fresh}));
  } finally { await tasks.drain(); globalThis.fetch=before; DB.close(); }

  const dir=mkdtempSync(join(root,'.check-'));
  try {
    const archive=join(dir,'test.enc');
    await saveStage(root,archive,secret);
    await restoreStage(dir,archive,secret);
    const restored=openStage(dir);
    try {
      assert.equal((await restored.prepare('SELECT status FROM orders WHERE id=?').bind(orderId).first()).status,'completed');
      console.log('TV_RESTORE',JSON.stringify({db:statSync(join(stageDirectory(root),filename)).size,
        archive:statSync(archive).size,rss:process.memoryUsage().rss}));
    } finally { restored.close(); }
  } finally { rmSync(dir,{recursive:true,force:true}); }
}
