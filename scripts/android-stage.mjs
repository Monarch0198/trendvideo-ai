// Owner-only USB rehearsal. Excluded from Docker. No database or provider bindings.
import { createServer } from 'node:https';
import { once } from 'node:events';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { deviceLogin } from '../server/stage-login.mjs';
import { createStaticAssets } from '../server/static-assets.mjs';
import { createHttpBoundary } from '../server/http-boundary.mjs';

process.umask(0o077);
const host='127.0.0.1', port=8443, origin='https://'+host+':'+port;
const tlsDir=process.argv[2];
if(!tlsDir || process.versions.node.split('.')[0]!=='24') throw Error('Node 24 and certificate directory required');
const tls={key:readFileSync(join(tlsDir,'tls.key')),cert:readFileSync(join(tlsDir,'tls.crt')),
  minVersion:'TLSv1.2',maxHeaderSize:32768,headersTimeout:10000,requestTimeout:30000};
const assets=await createStaticAssets('public');
const root=mkdtempSync(join(tmpdir(),'tv-usb-'));
process.on('exit',()=>rmSync(root,{recursive:true,force:true}));
const fixture=join(root,'fixture.mp4');
execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=s=480x854:r=24',
  '-f','lavfi','-i','sine=frequency=443','-t','5','-threads','1','-c:v','libx264','-c:a','aac',fixture],
  {timeout:30000,env:{PATH:process.env.PATH}});
const video=readFileSync(fixture);
const key=randomBytes(32).toString('hex'),until=Date.now()+600000;
const gate=deviceLogin({root,key,origin,until});
const login=path=>['/stage/login','/stage/login/'].includes(path);
const boundary=createHttpBoundary(async req=>{
  const {pathname,search}=new URL(req.url);
  if(login(pathname)) return gate.login(req);
  if(req.method==='GET'){
    if(pathname==='/api/checkout-config') return Response.json({available:false,test:true});
    if(pathname==='/api/order' && search==='?id=demo')
      return Response.json({orderId:'demo',status:'completed',requestId:'done',test:false,mode:'custom'});
    if(pathname==='/fixture.mp4' && !search) return new Response(video,{headers:{'Content-Type':'video/mp4'}});
  }
  if(req.method==='POST' && req.headers.get('origin')===origin && !search &&
      ['/api/sound-source','/api/generation-status'].includes(pathname) && (await req.json()).orderId==='demo')
    return Response.json({status:'COMPLETED',videoUrl:origin+'/fixture.mp4',duration:5});
  if(pathname.startsWith('/api/')) return new Response(null,{status:403});
  return assets.fetch(req);
},{origin,maxBytes:1024,authorize:(req,target)=>login(target.pathname)||gate.authorized(req.headers.cookie)});
// Same authenticated request handler as the stage, without a second HTTP listener.
const server=createServer(tls,boundary.listeners('request')[0]);
server.maxConnections=32;
server.setTimeout(30000);
server.listen(port,host);
await once(server,'listening');
console.log(origin+'/stage/login');
const input=createInterface({input:process.stdin,terminal:false});
input.on('line',line=>{
  const id=line.trim();
  if(!/^[a-f0-9]{24}$/.test(id)) return;
  writeFileSync(join(root,'stage-approval.txt'),createHmac('sha256',key)
    .update(origin+'\napprove:'+until+':'+id).digest('hex'));
  console.log('approved');
});
function close() {
  clearTimeout(timer);
  server.close();
  server.closeAllConnections();
  input.close();
  process.stdin.destroy();
}
const timer=setTimeout(close,Math.max(1,until-Date.now()));
for(const signal of ['SIGINT','SIGTERM']) process.once(signal,close);
input.once('close',()=>{if(server.listening) close();});
