// Offline prototype. Not an HTTP handler and not enabled in the live runtime.
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const MAX_VIDEO = 50 * 1024 * 1024;
const MAX_AUDIO = 10 * 1024 * 1024;
let busy = false;
let deadline;

async function run(command, args) {
  try {
    const timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0) throw Error();
    return await exec(command, args, { timeout, env:{PATH:'/usr/bin:/bin',LANG:'C',OPENBLAS_NUM_THREADS:'1'}, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 });
  } catch { throw new Error('Media processing failed'); }
}
async function probe(path, format) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-f', format, '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,channels,sample_rate', '-of', 'json', path]);
  return JSON.parse(stdout);
}
export async function muxAudio({ video, audio, format, volume = 0.8 }) {
  if (!Buffer.isBuffer(video) || !video.length || video.length > MAX_VIDEO || !Buffer.isBuffer(audio) || !audio.length || audio.length > MAX_AUDIO || !['mp3', 'wav'].includes(format) || !Number.isFinite(volume) || volume < 0 || volume > 1) throw new Error('Invalid media input');
  if (busy) throw new Error('Media worker busy');
  busy = true;
  deadline = performance.now() + 20000;
  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(), 'tv-mux-'));
    const v = join(dir, 'input.mp4'), a = join(dir, 'input.' + format), out = join(dir, 'output.mp4');
    await writeFile(v, video, { mode: 0o600 });
    await writeFile(a, audio, { mode: 0o600 });
    const info = await probe(v, 'mov');
    const length = Number(info.format?.duration);
    const vs = info.streams?.filter(s => s.codec_type === 'video') ?? [];
    if (!Number.isFinite(length) || length < 1 || length > 16 || vs.length !== 1 || vs[0].codec_name !== 'h264' || vs[0].width > 1920 || vs[0].height > 1920) throw new Error('Unsupported video');
    const sound = await probe(a, format);
    const duration = Number(sound.format?.duration);
    if (!Number.isFinite(duration) || duration < 0.25 || duration > 600 || sound.streams?.length !== 1 ||
        sound.streams[0].codec_type !== 'audio' || sound.streams[0].channels > 2 ||
        Number(sound.streams[0].sample_rate) > 96000 ||
        !(format === 'mp3' ? sound.streams[0].codec_name === 'mp3' :
          /^pcm_(s16le|s24le|s32le|u8|f32le)$/.test(sound.streams[0].codec_name))) throw new Error('Unsupported audio');
    await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-i', v, '-stream_loop', '-1', '-protocol_whitelist', 'file', '-f', format, '-i', a, '-map', '0:v:0', '-map', '1:a:0', '-map_metadata', '-1', '-map_chapters', '-1', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '44100', '-af', 'volume=' + volume, '-threads', '1', '-t', String(length), '-movflags', '+faststart', '-fs', String(MAX_VIDEO + 1024 * 1024), out]);
    const result = await probe(out, 'mov');
    const finalLength = Number(result.format?.duration);
    if (!Number.isFinite(finalLength) || Math.abs(finalLength - length) > 0.25 || result.streams?.filter(s => s.codec_type === 'audio' && s.codec_name === 'aac').length !== 1 || (await stat(out)).size > MAX_VIDEO + 1024 * 1024) throw new Error('Invalid media output');
    return await readFile(out);
  } finally {
    try { if (dir) await rm(dir, { recursive: true, force: true }); } finally { busy = false; }
  }
}
