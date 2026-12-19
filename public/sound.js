(() => {
  'use strict';
  const scores=globalThis.tvScores;
  if(!scores) return;
  let editor, core, active=false;
  const settings=document.getElementById('soundSettings');
  const pref='tv.music.';
  const current=settings?panel(settings):null;
  globalThis.tvSound={
    remember(id){
      // Never store personal audio, URLs or order credentials.
      try {if(current) sessionStorage.setItem(pref+id,JSON.stringify(current.selection()));} catch {}
    },
    attach(id,accessToken,url){
      const host=document.getElementById('result');
      if(!host || !document.createElement || !host.append) return;
      editor?.dispose();
      editor=panel(host,{id,accessToken,url});
    }
  };

  function panel(host,order){
    const box=document.createElement('details');
    box.className='tv-sound';
    box.innerHTML=`
      <summary>Звук и музыка <span>Бесплатно</span></summary>
      <label>Дорожка
        <select class="kind">
          <option value="original">Сохранить оригинальный звук</option>
          <option value="mute">Без звука</option>
          <option value="catalog">Музыка из каталога</option>
          <option value="own">Своя музыка · MP3 / WAV</option>
        </select>
      </label>
      <label hidden>Композиция<select class="tracks"></select></label>
      <label hidden>MP3 или WAV до 10 МиБ, до 10 минут
        <input class="song" type="file" accept=".mp3,.wav,audio/mpeg,audio/wav">
        <small>Выбери музыку, которую вправе использовать. Файл останется на устройстве.</small>
      </label>
      <label hidden>Громкость · <output></output><input type="range" min="0" max="100" step="1" value="80"></label>
      <audio controls hidden preload="metadata"></audio>
      <p class="hint"></p>
      <label hidden>Если браузер не может прочитать ссылку, скачай оригинал выше и выбери его здесь.
        <input class="local" type="file" accept=".mp4,video/mp4">
      </label>
      <button type="button" hidden>Подготовить видео</button>
      <p role="status"></p>
      <video controls playsinline hidden></video>
      <a hidden download="TrendVideo.mp4">Скачать готовое видео</a>`;
    host.append(box);
    const q=s=>box.querySelector(s), kind=q('.kind'), tracks=q('.tracks'), song=q('.song'), file=q('.local');
    const volume=q('[type=range]'), player=q('audio'), status=q('[role=status]'), video=q('video'), link=q('a'), apply=q('button');
    scores.titles.forEach((name,i)=>tracks.add(new Option(name,String(i))));
    let track,preview,result,worker,controller,disposed=false,cancelJob;
    if(order){
      try{
        const saved=JSON.parse(sessionStorage.getItem(pref+order.id));
        if(saved && ['original','mute','catalog','own'].includes(saved.kind)){
          kind.value=saved.kind;
          if(scores.titles[saved.track]) tracks.value=saved.track;
          volume.value=saved.volume;
          box.open=kind.value!=='original';
        }
      } catch {}
    }
    function clear(){
      video.pause();video.hidden=link.hidden=true;
      video.removeAttribute('src');link.removeAttribute('href');
      if(result) URL.revokeObjectURL(result);
      result=null;
    }
    function gain(){
      clear();
      q('output').value=volume.value+'%';
      player.volume=volume.valueAsNumber/100;
    }
    function refresh(){
      gain();
      const catalog=kind.value==='catalog',own=kind.value==='own';
      player.pause(); player.removeAttribute('src'); player.hidden=true;
      if(preview) URL.revokeObjectURL(preview);
      preview=null;track=null;
      song.parentElement.hidden=!own;
      tracks.parentElement.hidden=!catalog;
      volume.parentElement.hidden=!(catalog||own);
      status.textContent='';
      if(catalog) track=scores.render(tracks.selectedIndex);
      if(own && song.files[0]){
        const f=song.files[0];
        if(!/\.(mp3|wav)$/i.test(f.name)||!f.size||f.size>10*1024**2){
          song.value='';status.textContent='Выбери MP3 или WAV до 10 МиБ.';
        }else track=f;
      }
      if(track){
        preview=URL.createObjectURL(track);player.src=preview;player.hidden=false;
      }
      apply.hidden=!order||kind.value==='original';
      apply.disabled=own&&!track;
      q('.hint').textContent=order?
        'Оригинал останется доступен выше. Новая дорожка заменит исходную без повторной генерации. Для обработки на устройстве загрузится редактор (около 31 МиБ).':
        'Музыку можно менять после создания видео без доплаты. '+(own?'После оплаты выбери файл ещё раз.':'Если в видео есть звук, его можно оставить.');
    }
    for(const input of [kind,tracks,song]) input.onchange=refresh;
    file.onchange=()=>{clear();status.textContent='';};
    volume.oninput=gain;
    refresh();
    function processMedia(data){
      return new Promise((resolve,reject)=>{
        worker=new Worker('/sound-worker.js',{type:'module'});
        worker.onmessage=({data})=>data.bytes?resolve(data.bytes):reject(Error());
        worker.onerror=()=>reject(Error());
        cancelJob=reject;
        worker.postMessage(data,data.sound?[data.video,data.sound]:[data.video]);
      });
    }
    async function prepare(lock){
      if(disposed) return;
      if(!lock||active){status.textContent='Дождись окончания предыдущей обработки.';return;}
      active=true;
      clear();player.pause();
      const inputs=box.querySelectorAll('input,select,button');
      inputs.forEach(n=>n.disabled=true);
      status.textContent='Готовим видео на устройстве…';
      controller=new AbortController();
      const timer=setTimeout(()=>{controller.abort();cancelJob?.(Error());},90000);
      try {
        const common={redirect:'error',cache:'no-store',signal:controller.signal,referrerPolicy:'no-referrer'};
        const response=await fetch('/api/sound-source',{...common,method:'POST',
          headers:{'Content-Type':'application/json'},body:JSON.stringify({orderId:order.id,accessToken:order.accessToken})});
        if(!response.ok){file.value='';status.textContent='Проверь доступ к заказу и срок действия видео.';return;}
        const {videoUrl,duration}=await response.json();
        if(videoUrl!==order.url || new URL(videoUrl).protocol!=='https:') throw Error();
        const limit=50*1024**2;
        let original;
        if(file.files[0]){
          if(!file.files[0].size || file.files[0].size>limit) throw Error();
          original=await file.files[0].arrayBuffer();
        }else{
          try {
            const res=await fetch(videoUrl,{...common,mode:'cors',credentials:'omit'});
            if(!res.ok || Number(res.headers.get('Content-Length'))>limit) throw Error();
            const reader=res.body.getReader(), chunks=[];
            let size=0;
            for(;;){
              const {done,value}=await reader.read();
              if(done) break;
              size+=value.length;
              if(size>limit){controller.abort();throw Error();}
              chunks.push(value);
            }
            original=await new Blob(chunks).arrayBuffer();
          }catch{
            file.parentElement.hidden=false;
            status.textContent='Выбери скачанный MP4 этого заказа до 50 МиБ.';
            return;
          }
        }
        const format=!track?'mute':/\.mp3$/i.test(track.name||'')?'mp3':'wav';
        const sound=await track?.arrayBuffer();
        controller.signal.throwIfAborted();
        if(!core){
          const asset=await fetch('/media/ffmpeg-core.wasm',{...common,cache:'default',
            integrity:'sha256-n1eUelvVMNjwDFs/LLKjSS+qfl2CMxU0LWqGVtCmt7c='});
          if(!asset.ok) throw Error();
          core=await asset.blob();
        }
        controller.signal.throwIfAborted();
        const output=await processMedia({core,video:original,duration:Number(duration),format,sound,gain:player.volume});
        if(disposed) return;
        result=URL.createObjectURL(new Blob([output],{type:'video/mp4'}));
        link.href=video.src=result;video.hidden=link.hidden=false;
        status.textContent='Готово. Проверь результат и скачай его до закрытия страницы.';
      } catch {
        status.textContent='Обработка не удалась. Проверь MP4 (H.264), дорожку и свободную память. Оригинал сохранён.';
      } finally {
        clearTimeout(timer);controller.abort();worker?.terminate();worker=cancelJob=null;
        inputs.forEach(n=>n.disabled=false);active=false;
      }
    }
    apply.onclick=async()=>{
      if(apply.disabled) return;
      apply.disabled=true;
      try{
        if(navigator.locks?.request) await navigator.locks.request('trendvideo-mux',{ifAvailable:true},prepare);
        else await prepare(true);
      }catch{status.textContent='Не удалось запустить обработку на устройстве.';}
      finally{apply.disabled=kind.value==='own'&&!track;}
    };
    function release(){
      controller?.abort();cancelJob?.(Error());worker?.terminate();clear();player.pause();
      if(preview) URL.revokeObjectURL(preview);
      core=track=null;song.value=file.value='';
    }
    window.addEventListener('pagehide',release);
    function restore(e){if(e.persisted) refresh();}
    window.addEventListener('pageshow',restore);
    return {
      selection:()=>({kind:kind.value,track:tracks.value,volume:volume.value}),
      dispose(){disposed=true;release();box.remove();window.removeEventListener('pagehide',release);window.removeEventListener('pageshow',restore);}
    };
  }
})();
