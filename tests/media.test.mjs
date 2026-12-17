import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStaticAssets } from '../server/static-assets.mjs';
import { createHash } from 'node:crypto';
import { existsSync,readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import '../public/scores.js';

test('engine validators, private exclusions and compressed byte integrity',async()=>{
  const assets=await createStaticAssets('public');
  for(const name of ['ffmpeg-core.js','ffmpeg-core.wasm']){
    const base='https://private.invalid/media/'+name;
    const get=(headers={},suffix='',method='GET')=>assets.fetch(new Request(base+suffix,{headers,method}));
    const first=await get({'Accept-Encoding':'br, gzip;q=0'});
    const original=Buffer.from(await first.arrayBuffer());
    const tag='W/"'+createHash('sha256').update(original).digest('hex')+'"';
    assert.equal(first.headers.get('etag'),tag);
    assert.equal(first.headers.get('content-encoding'),null);
    assert.equal(first.headers.get('vary'),'Accept-Encoding');
    assert.equal(first.headers.get('cache-control'),'private, no-cache, must-revalidate');
    const cond={'If-None-Match':'"obsolete", '+tag};
    for(const method of ['GET','HEAD']){
      const res=await get(cond,'',method);
      assert.equal(res.status,304);
      assert.equal(res.body,null);
      assert.equal(res.headers.get('etag'),tag);
    }
    const miss=await get({'If-None-Match':'"other"'},'','HEAD');
    assert.equal(miss.status,200);
    for(const [h,q] of [[{},'?token=test'],[{},'?x=/media/'+name],[{Authorization:'Bearer synthetic'},''],[{Range:'bytes=0-5'},'']]){
      const res=await get({...h,...cond},q,'HEAD');
      assert.equal(res.status,200);
      assert.equal(res.headers.get('cache-control'),'no-store');
      assert.equal(res.headers.get('etag'),null);
    }
    const res=await get({'Accept-Encoding':'gzip, br'});
    const bytes=Buffer.from(await res.arrayBuffer());
    assert.equal(Number(res.headers.get('content-length')),bytes.length);
    if(existsSync('node_modules/@ffmpeg/core/dist/esm/'+name+'.gz')){
      assert.equal(res.headers.get('content-encoding'),'gzip');
      assert.ok(bytes.length<original.length/2);
      assert.deepEqual(gunzipSync(bytes),original);
    } else assert.deepEqual(bytes,original);
  }
  for(const name of ['NOTICE.txt','GPL-2.txt']){
    const response=await assets.fetch(new Request('https://private.invalid/media/'+name));
    assert.equal(response.status,200);
    assert.match(await response.text(),/GPL|GNU GENERAL PUBLIC LICENSE/);
  }
});

test('music register matches the review snapshot',async()=>{
  const digest=data=>createHash('sha256').update(data).digest('hex');
  const register=JSON.parse(readFileSync('docs/music-register.json','utf8'));
  assert.equal(register.source,digest(readFileSync('public/scores.js')));
  assert.deepEqual(register.tracks.map(t=>t.title),tvScores.titles);
  for(const [i,t] of register.tracks.entries())
    assert.equal(digest(new Uint8Array(await tvScores.render(i).arrayBuffer())),t.wav);
});
