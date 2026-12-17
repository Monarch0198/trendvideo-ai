import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createStaticAssets } from '../server/static-assets.mjs';
import '../public/scores.js';

test('catalog produces 12 distinct non-silent PCM recordings without downloads',async()=>{
  const {titles,render}=globalThis.tvScores;
  assert.equal(new Set(titles).size,12);
  const hashes=new Set();
  for(let i=0;i<titles.length;i++){
    const wav=Buffer.from(await render(i).arrayBuffer());
    assert.equal(wav.toString('ascii',0,4),'RIFF');
    assert.equal(wav.readUInt32LE(24),24000);
    assert.equal(wav.readUInt32LE(40),18*24000*2);
    assert.ok(wav.subarray(44).some(b=>b!==0));
    hashes.add(createHash('sha256').update(wav).digest('hex'));
  }
  assert.equal(hashes.size,12);
});

test('static guard exposes only the two exact FFmpeg assets',async()=>{
  const assets=await createStaticAssets('public');
  const get=path=>assets.fetch(new Request('https://local.invalid/'+path));
  for (const [file,mime] of [['media/ffmpeg-core.wasm','application/wasm'],['media/ffmpeg-core.js','text/javascript'],['sound-worker.js','text/javascript']]) {
    const res=await get(file);
    assert.equal(res.status,200);
    assert.ok(res.headers.get('content-type').startsWith(mime));
    const data=new Uint8Array(await res.arrayBuffer());
    if(file.endsWith('wasm'))assert.deepEqual([...data.slice(0,4)],[0,97,115,109]);
  }
  for(const path of ['media/ffmpeg-core.js.map','media/package.json','node_modules/@ffmpeg/core/dist/esm/ffmpeg-core.js','server/audio-mux.mjs'])
    assert.equal((await get(path)).status,404);
});
