import { openAsBlob } from 'node:fs';
import { access, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const hashes=new Map([
  ['/media/ffmpeg-core.js','67a48f11645f85439f3fde4f2119042c16b374b910206b7a7a24f342e28dcae3'],
  ['/media/ffmpeg-core.wasm','9f57947a5bd530d8f00c5b3f2cb2a3492faa7e5d823315342d6a8656d0a6b7b7']
]);
const fileFor=path=>new URL('../node_modules/@ffmpeg/core/dist/esm/'+path.slice(7),import.meta.url);
export const enginePath=path=>hashes.has(path);
export const policy='private, no-cache, must-revalidate';

// Docker build step only. No compression, hashing or memory-sized buffers on a request.
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  for(const [path,expected] of hashes) {
    const file=fileFor(path);
    const original=await readFile(file);
    if(createHash('sha256').update(original).digest('hex')!==expected) throw Error('Unexpected FFmpeg build');
    const compressed=gzipSync(original,{level:6});
    await writeFile(new URL(file.href+'.gz'),compressed);
    console.log(path,original.length,compressed.length);
  }
}

export async function engine(request,path) {
  if(!enginePath(path)) throw Error('Unknown asset');
  let file=fileFor(path);
  const headers=new Headers({
    'Content-Type':path.endsWith('.wasm')?'application/wasm':'text/javascript; charset=utf-8',
    'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin',
    'Cache-Control':'no-store','Vary':'Accept-Encoding',
    'Link':'</media/NOTICE.txt>; rel="license"'
  });
  const encoding=request.headers.get('accept-encoding')||'';
  if(encoding.split(',').some(v=>/^gzip(?:\s*;\s*q=(?:1(?:\.0{0,3})?|0\.\d{1,3}))?$/i.test(v.trim())
      && !/q=0(?:\.0*)?$/i.test(v.trim()))) {
    const gzip=new URL(file.href+'.gz');
    try { await access(gzip); file=gzip; headers.set('Content-Encoding','gzip'); }
    catch (e) { if(e.code!=='ENOENT') throw e; }
  }
  const blob=await openAsBlob(file);
  // A weak validator covers both representations of the same pinned bytes.
  if(request.url===new URL(request.url).origin+path && !['authorization','range','x-tv-probe-key'].some(h=>request.headers.has(h))) {
    const tag='"'+hashes.get(path)+'"';
    headers.set('Cache-Control',policy);
    headers.set('ETag','W/'+tag);
    const tags=(request.headers.get('if-none-match')||'').split(',').map(s=>s.trim());
    if(tags.some(t=>t==='*'||t===tag||t==='W/'+tag)) return new Response(null,{status:304,headers});
  }
  headers.set('Content-Length',String(blob.size));
  return new Response(request.method==='HEAD'?null:blob,{headers});
}
