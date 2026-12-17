"""Linux local estimate, not a cgroup, VM or Amvera measurement. Needs psutil."""
import os, signal, subprocess, tempfile, time
from pathlib import Path
import psutil

def load(d,w,h,duration):
    def ff(*args):
        subprocess.run(['ffmpeg','-nostdin','-v','error','-y',*map(str,args)],check=True)
    source=d/'in.mp4'
    ff('-f','lavfi','-i',f'testsrc2=size={w}x{h}:rate=24','-t',duration,
       '-c:v','libx264','-preset','veryfast','-threads','1',source)
    ff('-f','lavfi','-i','sine=frequency=340:duration=1',d/'song.wav')
    code="""
    import {muxAudio} from './server/audio-mux.mjs';
    import {readFileSync as file} from 'node:fs';
    const video=file(process.env.TMPDIR+'/in.mp4'),audio=file(process.env.TMPDIR+'/song.wav');
    const request=()=>muxAudio({video,audio,format:'wav'});
    const job=request();
    const others=await Promise.allSettled(Array.from({length:5},request));
    if(!others.every(r=>r.status==='rejected'&&r.reason.message==='Media worker busy'))throw Error();
    const data=await job;
    console.log('output bytes',data.length,'rejected',others.length);
    """
    t=time.monotonic()
    env={'PATH':os.environ['PATH'],'TMPDIR':str(d)}
    process=subprocess.Popen(['taskset','-c',str(min(os.sched_getaffinity(0))),'node','--input-type=module','-e',code],
        env=env,start_new_session=True)
    peak=storage=0
    try:
        # Run the entire process group for half of every interval on one CPU.
        while process.poll() is None:
            time.sleep(.025)
            if process.poll() is not None:break
            os.killpg(process.pid,signal.SIGSTOP)
            root=psutil.Process(process.pid)
            rss=0
            for p in [root,*root.children(recursive=True)]:
                try:rss+=p.memory_info().rss
                except psutil.NoSuchProcess:pass
            peak=max(peak,rss)
            storage=max(storage,sum(f.stat().st_size for f in d.glob('tv-mux-*/*')))
            if rss>=1024**3 or time.monotonic()-t>30:raise RuntimeError('budget exceeded')
            time.sleep(.025)
            os.killpg(process.pid,signal.SIGCONT)
        assert process.wait()==0 and not list(d.glob('tv-mux-*'))
        print(w,h,duration,'elapsed',round(time.monotonic()-t,2),'RSS MiB',round(peak/2**20,1),
              'tmp MiB',round(storage/2**20,1),'input MiB',round(source.stat().st_size/2**20,1))
    finally:
        if process.poll() is None:
            os.killpg(process.pid,signal.SIGKILL)
            process.wait()

if __name__=='__main__':
    with tempfile.TemporaryDirectory() as temp:
        load(Path(temp),480,854,12)
        load(Path(temp),720,1280,15)
