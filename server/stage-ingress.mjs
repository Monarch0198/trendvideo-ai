// Fixed self-test of this one synthetic application's HTTPS ingress. No
// redirects, client-selected paths, provider traffic or response body logs.
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from 'node:https';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { options, photos } from './stage-check.mjs';

export async function checkIngress(origin,key,signal) {
  if (!/^https:\/\/trendvideo-stage-[a-z0-9-]+\.msk1\.amvera\.tech$/.test(origin)) return;
  const publicDir=new URL('../public/',import.meta.url);
  const local=readdirSync(publicDir,{recursive:true,withFileTypes:true}).filter(x=>x.isFile())
    .map(x=>'/'+relative(fileURLToPath(publicDir),x.parentPath+'/'+x.name)).sort();
  const hash=data=>createHash('sha256').update(data).digest('hex');
  function probe(path,authenticated=true,body) {
    return new Promise((resolve,reject)=>{
      const headers=authenticated?{'X-TV-Probe-Key':key}:{};
      if (body) Object.assign(headers,{'Content-Type':'application/json',Origin:origin,'Content-Length':Buffer.byteLength(body)});
      const start=performance.now();
      const req=request(origin+path,{method:body?'POST':'GET',headers,rejectUnauthorized:true,
        signal:AbortSignal.any([signal,AbortSignal.timeout(25000)])},res=>{
        const socket=res.socket;
        const tls=socket.getProtocol(), expires=socket.getPeerCertificate().valid_to;
        if (!socket.authorized) { res.destroy(); reject(Error('TLS')); return; }
        let bytes=0;
        const data=[];
        res.on('data',chunk=>{
          if ((bytes+=chunk.length)>4_000_000) res.destroy(Error('oversize'));
          else data.push(chunk);
        });
        res.on('error',reject);
        res.on('end',()=>resolve({code:res.statusCode,tls,expires,ms:Math.round(performance.now()-start),
          data:Buffer.concat(data),cache:res.headers['cache-control']}));
      });
      req.on('error',reject);
      req.end(body);
    });
  }
  for (let attempt=0;attempt<5 && !signal.aborted;attempt++) {
    await delay(8000,undefined,{signal});
    try {
      const health=await probe('/api/health',false);
      console.log('TV_TLS',health.code,health.tls,health.expires,health.ms);
      if (health.code!==200 || JSON.parse(health.data).status!=='ok') continue;
      const gate=await probe('/',false), login=await probe('/stage/login',false);
      if (gate.code!==403 || login.code!==200) throw Error('gate');
      const home=await probe('/');
      if (home.code!==200 || home.cache!=='no-store' || hash(home.data)!==hash(readFileSync(new URL('index.html',publicDir)))) throw Error('home');
      console.log('TV_GATE',gate.code,login.code,home.code,home.ms);
      let count=0;
      const manifest=createHash('sha256');
      for (const path of local) {
        const response=await probe(path);
        if (response.code!==200 || response.cache!=='no-store' ||
            hash(response.data)!==hash(readFileSync(new URL(path.slice(1),publicDir)))) throw Error('static');
        manifest.update(path+' '+hash(response.data)+'\n');
        count++;
      }
      console.log('TV_ASSETS',count,manifest.digest('hex'));
      for (const path of ['/.env','/server/main.mjs','/stage-approval.txt','/data/trendvideo-stage/stage.sqlite','/stage-receipt.bin']) {
        if ((await probe(path)).code!==404) throw Error('private');
      }
      const config=await probe('/api/checkout-config');
      if (config.code!==200 || JSON.parse(config.data).available!==false) throw Error('checkout');
      console.log('TV_PRIVATE denied=5 checkout=off');
      const payload=JSON.stringify({...options,images:photos()});
      const result=await probe('/api/validate-generation',true,payload);
      console.log('TV_PHOTOS',payload.length,result.code,result.ms,result.code===200 && JSON.parse(result.data).imageCount===2);
      return;
    } catch (e) {
      if (!signal.aborted) console.warn('TV_INGRESS incomplete',attempt+1,/^[A-Z_]{2,40}$/.test(e.code)?e.code:'check');
    }
  }
}
