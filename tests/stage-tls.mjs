// Test-only TLS termination on loopback. The stage key never reaches Chromium.
import { createServer } from 'node:https';
import { request } from 'node:http';
import { randomBytes, createHmac } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { startStage } from '../server/stage.mjs';

const root = process.argv[2];
const host = '127.0.0.1';
const key = randomBytes(32).toString('hex');
let stage;
const tls = createServer({
  key:readFileSync(join(root,'tls.key')),cert:readFileSync(join(root,'tls.crt'))
},(req,res)=>{
  if (!stage || req.headers.host !== host+':'+tls.address().port) {
    res.writeHead(421).end();
    return;
  }
  const proxy = request({host,port:stage.port,method:req.method,path:req.url,
    headers:req.headers},up=>{
    res.writeHead(up.statusCode,up.headers);
    up.pipe(res);
  });
  proxy.on('error',()=>res.destroy());
  req.pipe(proxy);
});
tls.listen(0,host);
await once(tls,'listening');
const origin = 'https://'+host+':'+tls.address().port;
const until=Date.now()+600000;
process.stdin.setEncoding('utf8');
process.stdin.on('data',data=>{
  const id=data.trim();
  if (!/^[a-f0-9]{24}$/.test(id)) process.exit(1);
  writeFileSync(join(root,'stage-approval.txt'),createHmac('sha256',key)
    .update(origin+'\napprove:'+until+':'+id).digest('hex'));
  console.log('approved');
});
let database;
if (process.env.TRENDVIDEO_TEST_RUNTIME==='postgres') {
  const {fixtureDB}=await import('./postgres-harness.mjs');
  database=fixtureDB();
  await database.setup();
  await database.budget();
}
stage = await startStage({until,root,origin,key,host,port:0,fresh:!database,database});
console.log(origin);
process.once('SIGTERM',async()=>{
  process.stdin.destroy();
  tls.close();
  tls.closeAllConnections();
  await stage.close();
});
