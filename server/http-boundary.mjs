import { enginePath, policy } from './media.mjs';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Prototype transport, independent of DB and Worker. No production entry point.
// TLS is assumed to terminate at a separately verified ingress. No forwarded
// IP, Host or protocol is trusted. Support uses the conservative unknown bucket
// until a provider-specific trusted client-IP contract is verified.
const hop = new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade','content-length']);
const fail = (res,status) => {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Connection':'close','X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify({error:'Request rejected'}));
};
function invalid(status) { return Object.assign(new Error('Invalid request'),{status}); }
async function readBody(req,limit) {
  const declared = req.headers['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(declared)||Number(declared)>limit)) throw invalid(413);
  const chunks=[]; let bytes=0;
  // Avoid destroying the socket before sending a bounded 413 response.
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    bytes+=chunk.length;
    if(bytes>limit) { req.pause(); throw invalid(413); }
    chunks.push(chunk);
  }
  if (!req.complete) throw invalid(400);
  if (declared!==undefined && bytes!==Number(declared)) throw invalid(400);
  return Buffer.concat(chunks,bytes);
}
function headersFor(req) {
  const headers=new Headers();
  const excluded=new Set([...hop,...String(req.headers.connection||'').toLowerCase().split(',').map(s=>s.trim())]);
  for(const [name,value] of Object.entries(req.headers)) {
    if(name==='if-none-match' && req.headersDistinct['x-tv-probe-key']) continue;
    if(excluded.has(name)||name==='host'||name==='x-tv-probe-key'||name==='forwarded'||name.startsWith('x-forwarded-')||name.startsWith('cf-')||name==='x-real-ip'||name==='true-client-ip') continue;
    if(value!==undefined) headers.set(name,Array.isArray(value)?value.join(', '):value);
  }
  return headers;
}
// Two 5,000,000-character ASCII data URLs plus a UTF-8 JSON envelope.
const photoLimit = 10_000_000 + 65_536;
function bodyLimit(path) {
  if (path === '/api/validate-generation' || path === '/api/start-generation') return photoLimit;
  if (path === '/api/operator-telegram') return 32_768;
  return 65_536;
}
export function createHttpBoundary(handle,{origin,maxBytes=photoLimit,maxActive=4,authorize}={}) {
  const base=new URL(origin);
  if(base.protocol!=='https:'||base.origin!==origin||base.username||base.password) throw Error('A fixed HTTPS origin is required');
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>photoLimit||!Number.isSafeInteger(maxActive)||maxActive<1||maxActive>32) throw Error('Invalid transport limits');
  let active=0, assetReads=0;
  const server=createServer({maxHeaderSize:32768},async(req,res)=>{
    let acquired=false, asset=false;
    try {
      if(req.headersDistinct.host?.length!==1||req.headers.host!==base.host) throw invalid(421);
      if(!['GET','HEAD','POST','OPTIONS'].includes(req.method)) throw invalid(405);
      if(!req.url?.startsWith('/')||req.url.startsWith('//')||/[\\\x00-\x20\x7f]/.test(req.url)) throw invalid(400);
      const target=new URL(req.url,base);
      if(target.origin!==base.origin) throw invalid(400);
      // A Connection option must never silently discard an explicit credential
      // and cause the Worker to fall back to a cookie.
      const options = new Set((req.headers.connection || '').toLowerCase().split(',').map(s=>s.trim()));
      for (const field of ['origin','authorization','content-type','content-length','cookie',
        'x-signature','x-timestamp','x-telegram-bot-api-secret-token','x-tv-probe-key']) {
        if (options.has(field) || req.headersDistinct[field]?.length > 1) throw invalid(400);
      }
      const suppliedOrigin=req.headers.origin;
      if(suppliedOrigin!==undefined&&suppliedOrigin!==origin) throw invalid(403);
      if(req.headers['content-encoding']&&req.headers['content-encoding']!=='identity') throw invalid(415);
      if (authorize && !authorize(req, target)) throw invalid(403);
      // A browser fetches several scripts and covers at once. Isolate that
      // burst from the lower concurrency cap for API calls and large uploads.
      asset = (req.method==='GET'||req.method==='HEAD') &&
        target.pathname!=='/api' && !target.pathname.startsWith('/api/');
      if (asset ? assetReads>=16 : active>=maxActive) { req.pause(); fail(res,503); return; }
      if (asset) assetReads++; else active++;
      acquired=true;
      const body=await readBody(req,req.method==='POST'?Math.min(maxBytes,bodyLimit(target.pathname)):0);
      const request=new Request(target,{method:req.method,headers:headersFor(req),...(req.method==='POST'?{body}: {})});
      // Do not bind the Worker to the client socket's abort: its durable job
      // claim and provider linkage must complete even if the customer leaves.
      const response=await handle(request);
      if(res.destroyed) { await response.body?.cancel(); return; }
      const excluded=new Set([...hop,...String(response.headers.get('connection')||'').toLowerCase().split(',').map(s=>s.trim())]);
      for(const [name,value] of response.headers) if(name!=='set-cookie'&&!excluded.has(name)) res.setHeader(name,value);
      const cookies=response.headers.getSetCookie();
      if(cookies.length) res.setHeader('Set-Cookie',cookies);
      const reusable=asset && enginePath(req.url) && !req.headersDistinct['x-tv-probe-key'] &&
        !req.headersDistinct.authorization && !req.headersDistinct.range &&
        [200,304].includes(response.status) && response.headers.get('Cache-Control')===policy;
      if(reusable && !cookies.length) {
        res.setHeader('Referrer-Policy','no-referrer');
        if(response.status===200) res.setHeader('Content-Length',response.headers.get('Content-Length'));
      } else if(authorize||enginePath(target.pathname)||target.pathname==='/api'||target.pathname.startsWith('/api/')||target.pathname==='/order'||target.pathname==='/order.html'||response.status>=400||cookies.length) {
        res.setHeader('Cache-Control','no-store'); res.setHeader('Referrer-Policy','no-referrer');
      }
      res.setHeader('X-Content-Type-Options','nosniff');
      res.statusCode=response.status;
      if(!response.body||req.method==='HEAD') { await response.body?.cancel(); res.end(); }
      else await pipeline(Readable.fromWeb(response.body),res);
    } catch(e) { fail(res,[400,403,405,413,415,421].includes(e.status)?e.status:500); }
    finally {
      if (acquired) {
        if (asset) assetReads--; else active--;
      }
    }
  });
  server.requestTimeout=30000; server.headersTimeout=10000;
  server.keepAliveTimeout=5000;
  server.maxConnections=128;
  server.setTimeout(120_000);
  return server;
}
