import { readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

// Only the checked-in public site, never source, secrets, database or uploads.
const names = new Set([
  'index.html','order.html','oferta.html','privacy.html','consent.html',
  'checkout.js','sound.js','sound-worker.js','scores.js','payment-flow.js','order-store.js','sw.js','manifest.webmanifest',
  'robots.txt','sitemap.xml','yandex_9ceec0e84174eb43.html',
  'design/theme.css','design/theme.js','design/artwork.js',
  'rumpel-reference(1).png','girl-reference(1).png',
  'Romantic-Couple-Photo-Prompts-1-768x432.jpg',
  'a_full_body_portrait_style_high_resolution_cine.png','diting_result_bd8ec810e73411f1a8d73a6ca34e81cf_1.jpeg'
]);
const mime = {html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',webmanifest:'application/manifest+json',txt:'text/plain; charset=utf-8',xml:'application/xml; charset=utf-8',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp'};
const error = status => new Response(null,{status,headers:{'Cache-Control':'no-store'}});
export async function createStaticAssets(publicDirectory) {
  const root = await realpath(publicDirectory);
  return Object.freeze({async fetch(request) {
    if (!['GET','HEAD'].includes(request.method)) return error(405);
    const url = new URL(request.url);
    let name;
    try { name = decodeURIComponent(url.pathname.slice(1)); } catch { return error(400); }
    if (name==='') name='index.html';
    if (['order','oferta','privacy','consent'].includes(name)) name += '.html';
    // Two pinned runtime assets, never a general node_modules route.
    if (name==='media/ffmpeg-core.js'||name==='media/ffmpeg-core.wasm') {
      const file=new URL('../node_modules/@ffmpeg/core/dist/esm/'+name.slice(6),import.meta.url);
      const h={'Content-Type':name.endsWith('.wasm')?'application/wasm':mime.js,
        'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin','Cache-Control':'no-store'};
      try {
        const {openAsBlob}=await import('node:fs');
        const blob=await openAsBlob(file);
        return new Response(request.method==='HEAD'?null:blob,{headers:h});
      } catch {return error(404);}
    }
    const hashed = /^design\/art\/[a-z]+-[a-f0-9]{12}\.webp$/.test(name);
    if (!names.has(name) && !hashed) return error(404);
    try {
      const path=join(root,name);
      // Reject symlinks, even if they point inside the public directory.
      if (!path.startsWith(root+sep) || await realpath(path)!==path) return error(404);
      const info=await stat(path);
      if (!info.isFile() || info.size>4_000_000) return error(404);
      const privatePage = Boolean(url.search) || request.headers.has('Authorization') || name==='order.html' || ['oferta.html','privacy.html','consent.html'].includes(name);
      const headers = {'Content-Type':mime[name.split('.').at(-1)],'X-Content-Type-Options':'nosniff',
        'Cache-Control':privatePage?'no-store':hashed?'public, max-age=31536000, immutable':'public, max-age=0, must-revalidate'};
      if(privatePage) headers['Referrer-Policy']='no-referrer';
      if(name==='sw.js') headers['Service-Worker-Allowed']='/';
      return new Response(request.method==='HEAD'?null:await readFile(path),{headers});
    } catch { return error(404); }
  }});
}
