import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { muxAudio } from '../server/audio-mux.mjs';
const ff = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args]);
test('adds and replaces audio offline, loops short tracks, preserves video packets', async () => {
  const d = await mkdtemp(join(tmpdir(), 'tv-audio-test-'));
  try {
    const v=join(d,'v.mp4'), a=join(d,'a.wav'), m=join(d,'a.mp3'), out=join(d,'out.mp4');
    ff(['-f','lavfi','-i','color=c=blue:s=160x240:r=12','-t','5','-c:v','libx264','-pix_fmt','yuv420p',v]);
    ff(['-f','lavfi','-i','sine=frequency=440:duration=1',a]);
    ff(['-i',a,m]);
    const video=await readFile(v), audio=await readFile(a);
    const first=await muxAudio({video,audio,format:'wav'});
    const second=await muxAudio({video:first,audio:await readFile(m),format:'mp3',volume:0.4});
    await writeFile(out,second);
    const hash = p => ff(['-i',p,'-map','0:v:0','-c','copy','-f','hash','-']).toString();
    assert.equal(hash(v),hash(out));
    const info=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',out]));
    assert.equal(info.streams.filter(s=>s.codec_type==='audio').length,1);
    assert.equal(info.streams.find(s=>s.codec_type==='audio').codec_name,'aac');
    assert.ok(Math.abs(Number(info.format.duration)-5)<0.25);
    const pending=muxAudio({video,audio,format:'wav'});
    await assert.rejects(muxAudio({video,audio,format:'wav'}), /busy/);
    await pending;
  } finally { await rm(d,{recursive:true,force:true}); }
});
test('rejects invalid format, size, volume, and malformed bytes, then releases worker', async () => {
  const b=Buffer.from('not a media file');
  for(const opts of [{format:'http'},{volume:2},{audio:Buffer.alloc(10*1024*1024+1)},{video:Buffer.alloc(0)}]) await assert.rejects(muxAudio({video:b,audio:b,format:'wav',...opts}),/Invalid media input/);
  await assert.rejects(muxAudio({video:b,audio:b,format:'wav'}),/Media processing failed/);
  await assert.rejects(muxAudio({video:b,audio:b,format:'wav'}),/Media processing failed/);
});
