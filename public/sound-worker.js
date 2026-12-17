// One short-lived worker per export. Neither credentials nor URLs enter FFmpeg.
import createCore from '/media/ffmpeg-core.js';
self.onmessage=async({data:{core,video,sound,format,gain,duration}})=>{
  try {
    if (!(video instanceof ArrayBuffer) || !video.byteLength || video.byteLength>50*1024**2 ||
        !['mute','wav','mp3','original'].includes(format) || !Number.isFinite(gain) || gain<0 || gain>1 ||
        ![5,8,10,12,15].includes(duration)) throw Error();
    const replace=['wav','mp3'].includes(format);
    if(replace && (!(sound instanceof ArrayBuffer) || !sound.byteLength || sound.byteLength>10*1024**2)) throw Error();
    const c=await createCore({wasmBinary:await core.arrayBuffer()});
    const input=kind=>['-protocol_whitelist','file','-f',kind,'-i'];
    function probe(file,kind){
      c.reset();
      // Core 0.12.10 returns -1 even on a valid probe. Require a fresh JSON result.
      const status=c.ffprobe('-v','error','-show_entries','format=duration:stream=codec_type,codec_name,width,height,channels,sample_rate',
        '-of','json','-o','meta.json',...input(kind),file);
      if(status!==0 && status!==-1) throw Error();
      const meta=JSON.parse(c.FS.readFile('meta.json',{encoding:'utf8'}));
      c.FS.unlink('meta.json');
      return {streams:meta.streams,seconds:Number(meta.format.duration)};
    }
    c.FS.writeFile('video.mp4',new Uint8Array(video));
    const {streams,seconds}=probe('video.mp4','mov');
    const vs=streams.filter(s=>s.codec_type==='video');
    if(!Number.isFinite(seconds)||Math.abs(seconds-duration)>0.55||vs.length!==1||
       vs[0].codec_name!=='h264'||![vs[0].width,vs[0].height].every(n=>n>0&&n<=1920)) throw Error();
    const args=['-v','error',...input('mov'),'video.mp4'];
    if(replace){
      c.FS.writeFile('song',new Uint8Array(sound));
      const track=probe('song',format);
      const a=track.streams[0];
      if(!(track.seconds>=0.25 && track.seconds<=600) || track.streams.length!==1 ||
        a.codec_type!=='audio' || !(a.channels>=1&&a.channels<=2&&Number(a.sample_rate)<=96000) ||
        !(format==='wav'?/^pcm_(s16le|s24le|s32le|u8|f32le)$/.test(a.codec_name):a.codec_name==='mp3')) throw Error();
      args.push('-stream_loop','-1',...input(format),'song');
    }
    args.push('-map','0:v:0','-c:v','copy','-map_metadata','-1','-map_chapters','-1');
    if(format==='mute') args.push('-an');
    else args.push('-map',replace?'1:a:0':'0:a:0','-c:a','aac','-b:a','128k','-ac','2','-ar','44100',
      '-af','volume='+gain+(replace?',afade=t=out:st='+Math.max(0,seconds-0.45)+':d=0.45':''));
    c.reset();
    if(c.exec(...args,'-threads','1','-t',String(seconds),'-fs','53477376','-movflags','+faststart','result.mp4')!==0) throw Error();
    const out=probe('result.mp4','mov');
    if(!Number.isFinite(out.seconds)||Math.abs(out.seconds-seconds)>0.25 ||
       out.streams.filter(t=>t.codec_type==='video'&&t.codec_name==='h264').length!==1 ||
       out.streams.filter(t=>t.codec_type==='audio').length!==(format==='mute'?0:1)) throw Error();
    const bytes=c.FS.readFile('result.mp4');
    if(!bytes.length || bytes.length>51*1024**2) throw Error();
    self.postMessage({bytes},[bytes.buffer]);
  } catch { self.postMessage({failed:true}); }
};
