// A single process never runs overlapping ticks; skipped ticks aren't replayed.
// Durable database leases remain essential across process restarts.
export function createScheduler(run,{intervalMs=60_000,onError=()=>{}}={}) {
  if(!Number.isSafeInteger(intervalMs)||intervalMs<1) throw Error('Invalid interval');
  let pending=null, timer=null, stopped=false;
  function tick(scheduledTime=Date.now()) {
    if(stopped||pending) return Promise.resolve(false);
    pending=Promise.resolve().then(()=>run({cron:'* * * * *',scheduledTime})).then(()=>true,()=>{
      try { onError(); } catch {} // No provider error bodies or secrets in logs.
      return false;
    }).finally(()=>{pending=null;});
    return pending;
  }
  return Object.freeze({tick,start(){
    if(stopped) throw Error('Scheduler stopped');
    if(timer===null) {timer=setInterval(()=>{void tick();},intervalMs);timer.unref();}
  },async stop(){stopped=true;if(timer!==null){clearInterval(timer);timer=null;}await pending;}});
}
