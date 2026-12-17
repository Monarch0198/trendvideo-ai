// Twelve original miniature scores for TrendVideo. No samples, soundfonts,
// imported melodies or recordings. All voices are generated from oscillators.
// Each motif uses scale degrees, '-' is a rest. See docs/sound-catalog.md.
(() => {
  const songs = [
    ['Фотоальбом · фортепиано',72,60,'0425','2-4-7-64'+'3-20-1-2'+'4-56-4-2'+'1--2-0--',0],
    ['Медовый свет · вальс',90,62,'0354','0474-642'+'353107-5'+'31025421'+'4321-0--',1],
    ['Морской бриз · босанова',106,57,'1524','-24-54-3'+'1-3-60-2'+'-35-74-2'+'3-12-1--',2],
    ['Мягкий фокус · лоу-фай',82,58,'5031','-4--2-07'+'5--4-21-'+'-2-753-2'+'1--3--5-',3],
    ['Неон · синтвейв',118,57,'5324','50525742'+'3-6302-4'+'25720632'+'4-7421-0',4],
    ['Взлёт · поп',124,60,'0453','2-424-67'+'4-214-5-'+'7-567-42'+'31-203--',5],
    ['До рассвета · эмбиент',66,55,'0315','0---4--2'+'6---5---'+'1--3--74'+'5----2--',6],
    ['Летняя веранда · фолк',114,62,'3040','3575-32-'+'0242-104'+'6464-21-'+'0024-0--',7],
    ['Огни города · диско',128,58,'5143','5-7-524-'+'1-350-27'+'4-602-14'+'3573-2-1',8],
    ['В титрах · кино',76,59,'5213','5---072-'+'4-21-26-'+'1---375-'+'6--53-2-',9],
    ['Лунная шкатулка · челеста',94,65,'2034','246-5421'+'074-120-'+'531-7642'+'46-2-10-',10],
    ['Прогулка · фанк',110,55,'0514','0-2-4-07'+'-5-27-54'+'1-3-50-2'+'-47-21-0',11]
  ];
  function render(index) {
    const [,bpm,base,chords,pattern,style]=songs[index];
    const rate=24000, samples=rate*18, mix=new Float32Array(samples);
    const step=30/bpm, beat=style===1?6:8;
    const scale=[0,2,4,5,7,9,11];
    const freq=n=>440*2**((base+scale[(n+14)%7]+12*Math.floor(n/7)-69)/12);
    const dance=[2,3,4,5,7,8,11].includes(style);
    const soft=[6,9].includes(style);
    const tau=Math.PI*2;
    let seed=807+index;
    const noise=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648-1);
    function tone(at,hz,duration,level,voice){
      const offset=Math.round(at*rate),end=Math.min(samples-offset,duration*rate);
      for(let j=0;j<end;j++){
        const t=j/rate, x=tau*hz*t;
        const fade=Math.min(1,t/(voice==='pad'?0.16:0.007),(end-j)/1200);
        let y;
        if(voice==='kick') y=Math.sin(tau*(52*t+2.6*(1-Math.exp(-45*t))))*Math.exp(-15*t);
        else if(voice==='hat') y=noise()*Math.exp(-49*t);
        else if(voice==='pad') y=(Math.sin(x)+0.48*Math.sin(x*1.004))*Math.exp(-t/duration);
        else y=(Math.sin(x)+0.23*Math.sin(2*x)+0.12*Math.sin((style===10?3.96:3)*x)
          +0.06*Math.sin((4+style%4)*x))*Math.exp(-t*(voice==='bass'?3:1.9+style%5));
        mix[offset+j]+=level*y*fade;
      }
    }
    for(let i=0;i*step<18;i++){
      const at=i*step, pos=i%beat, root=Number(chords[Math.floor(i/beat)%4]);
      if(!pos) for(const n of [root,root+2,root+4]) tone(at,freq(n-7),step*beat,0.07,'pad');
      if(!pos || (dance && pos===4)) tone(at,freq(root-14),step*4,0.22,'bass');
      const note=pattern[i%pattern.length];
      if(note!=='-') tone(at,freq(Number(note)+(style===10?7:0)),soft?2.5:step*3.6,0.22,soft?'pad':'lead');
      if(dance && pos%2) tone(at,0,0.12,0.045,'hat');
      if(dance && pos%(style===4||style===8?2:4)===0) tone(at,0,0.36,0.25,'kick');
    }
    const bytes=new ArrayBuffer(44+samples*2), dv=new DataView(bytes);
    for(const [at,str] of [[0,'RIFF'],[8,'WAVEfmt '],[36,'data']])
      [...str].forEach((ch,j)=>dv.setUint8(at+j,ch.charCodeAt(0)));
    for(const [at,value] of [[4,bytes.byteLength-8],[16,16],[24,rate],[28,rate*2],[40,samples*2]]) dv.setUint32(at,value,true);
    for(const [at,value] of [[20,1],[22,1],[32,2],[34,16]]) dv.setUint16(at,value,true);
    for(let j=0;j<samples;j++) dv.setInt16(44+2*j,30000*Math.tanh(mix[j])*Math.min(1,(samples-j)/rate),true);
    return new Blob([bytes],{type:'audio/wav'});
  }
  globalThis.tvScores=Object.freeze({titles:songs.map(s=>s[0]),render});
})();
