/* UI only: never creates orders, sends photos, starts generation or changes prices. */
(() => {
  'use strict';
  function init() {
    const main=document.querySelector('main.wrap');
    const header=main?.querySelector('header');
    const grid=document.getElementById('trends');
    const catalog=grid?.closest('section');
    const h1=main?.querySelector('h1'), intro=main?.querySelector('.sub'), tag=main?.querySelector('.tag');
    const modeSection=document.getElementById('customIdeaBtn')?.closest('section');
    const settings=document.getElementById('quality')?.closest('section');
    const firstPhoto=document.getElementById('standardPhotoCard');
    const support=document.getElementById('support');
    const artwork=window.TrendVideoArtwork;
    const defs=[
      ['Сюрприз из сена','hay','trends','Неожиданное появление Румпеля и танец'],
      ['Танцевальный тренд','dance','trends','Энергичный танец'],
      ['Герой фильма','film','cinema','Кинематографичный образ'],
      ['Смешная реакция','reaction','humor','Неожиданный момент'],
      ['Миллионер','millionaire','looks','Роскошное превращение'],
      ['Король или королева','royal','fantasy','Королевское превращение'],
      ['Романтика','romance','romance','Сцена как в кино'],
      ['Супергерой','hero','cinema fantasy','Герой большого города']
    ];
    const cards=grid?[...grid.querySelectorAll('button.trend')]:[];
    const matches=defs.map(d=>cards.filter(b=>b.querySelector('b')?.textContent.includes(d[0])));
    // The original catalog and controls are left intact if the expected markup changes.
    if(!main||!header||!grid||!catalog||!h1||!intro||!tag||!modeSection||!settings||!firstPhoto||!support||
       !artwork||!artwork.banner||cards.length!==8||matches.some(m=>m.length!==1)||
       new Set(matches.flat()).size!==8||defs.some(d=>!artwork[d[1]]))return;
    const el=(name,cls,content)=>{const node=document.createElement(name);if(cls)node.className=cls;if(content)node.textContent=content;return node;};
    const link=(href,text,glyph)=>{const a=el('a');a.href=href;if(glyph){const icon=el('span','',glyph);icon.setAttribute('aria-hidden','true');a.append(icon);}a.append(document.createTextNode(text));return a;};
    const cost=(mode,title='')=>{try{const value=prices[getPricingMode(mode,title)]['5-480p'];return Number.isFinite(value)?'от '+value+' ₽':'';}catch{return '';}};
    const scroll=(node)=>node?.scrollIntoView({block:'start'});
    catalog.id='tv-catalog';modeSection.id='tv-modes';settings.id='tv-settings';
    const nav=el('nav','tv-nav');nav.setAttribute('aria-label','Основное меню');
    nav.append(link('#tv-home','Главная','⌂'),link('#tv-catalog','Эффекты','▦'),link('#tv-orders','Мои видео','▷'),link('#support','Поддержка','◉'));header.append(nav);
    const hero=el('section','tv-hero');hero.id='tv-home';
    hero.style.backgroundImage='linear-gradient(90deg,#0c0714 0%,#0c0714de 32%,#0c071424 72%),url("'+artwork.banner+'")';
    hero.style.setProperty('--tv-mobile-hero','linear-gradient(0deg,#10091e 0%,#10091e 45%,#10091e00 82%),url("'+artwork.banner+'")');
    h1.replaceChildren(document.createTextNode('Создавай трендовые '),el('span','','видео с ИИ'));
    intro.textContent='Оживи фото, выбери эффект или придумай свой сюжет. Настрой видео под себя.';
    tag.textContent='Твоя фотография — твоя история';
    const heroCopy=el('div','tv-hero-copy'),action=link('#tv-catalog','▶ Создать видео →');
    action.className='tv-action';heroCopy.append(tag,h1,intro,action);hero.append(heroCopy);header.after(hero);
    const quick=el('div','tv-quick');
    [['Своя идея','Свой сюжет из фотографий','✦','custom','customIdeaBtn','customIdeaPanel'],['Оживить фото','17 вариантов анимации','◉','animate','animatePhotoBtn','animatePhotoPanel']].forEach(([title,description,symbol,mode,id,panel])=>{
      const b=el('button');b.type='button';
      const text=el('span');text.append(el('strong','',title),el('small','',description));
      b.append(el('span','tv-symbol',symbol),text,el('span','tv-price',cost(mode)));
      b.addEventListener('click',()=>{if(document.getElementById(panel)?.hidden)document.getElementById(id)?.click();scroll(modeSection);});
      quick.append(b);
    });
    hero.after(quick,catalog);
    const heading=el('h2','','Популярные эффекты');
    const oldLabel=catalog.querySelector('.label');if(oldLabel)oldLabel.replaceWith(heading);else catalog.prepend(heading);
    const filter=el('div','tv-filter');filter.setAttribute('aria-label','Категории эффектов');heading.after(filter);
    const groups=[['all','Все'],['trends','Тренды'],['cinema','Кино'],['humor','Юмор'],['looks','Образы'],['fantasy','Фэнтези'],['romance','Романтика']];
    for(const [key,label] of groups){const b=el('button','',label);b.type='button';b.setAttribute('aria-pressed',String(key==='all'));b.addEventListener('click',()=>{for(const c of filter.children)c.setAttribute('aria-pressed',String(c===b));for(const card of cards)card.hidden=key!=='all'&&!card.dataset.tvGroups.split(' ').includes(key);});filter.append(b);}
    const create=el('div');create.id='tv-create';create.append(el('h2','','Создание видео'),el('p','note','Загрузи фотографии, проверь сюжет, качество и длительность. Стоимость будет рассчитана по выбранному тарифу.'));
    firstPhoto.before(create);
    defs.forEach(([name,asset,group,description],i)=>{
      const b=matches[i][0],img=b.querySelector('img');
      b.dataset.tvGroups=group;
      if(img){img.alt=asset==='royal'?'Король и королева':name;img.removeAttribute('srcset');img.decoding='async';img.loading='lazy';img.src=artwork[asset];}
      const small=b.querySelector('small');if(small)small.textContent=description;
      const price=cost('standard',name);if(price)b.append(el('span','tv-price',price));
      // The original text is used by the payment and generation code.
      if(asset==='royal'){b.classList.add('tv-royal');b.setAttribute('aria-label','Король и королева'+(price?', '+price:''));}
      b.addEventListener('click',()=>{scroll(create);});
    });
    // This first card is a shortcut to the existing one-photo tariff.
    const memory=el('button','tv-memory');
    memory.type='button';
    const album=el('span','tv-album');
    album.setAttribute('aria-hidden','true');
    const copy=el('span');
    copy.append(el('b','','Оживи воспоминания'),
      el('small','','Верни жизнь старым семейным фотографиям. Улыбка, лёгкое движение и тёплые воспоминания'),
      el('span','tv-price',cost('animate')));
    memory.append(album,copy);
    memory.dataset.tvGroups=''; cards.push(memory); grid.prepend(memory);
    memory.addEventListener('click',()=>{
      if(document.getElementById('animatePhotoPanel').hidden) document.getElementById('animatePhotoBtn').click();
      document.querySelector('#animationDropdownList [data-value="smile"]').click();
      memory.setAttribute('aria-pressed','true');
      scroll(modeSection);
    });
    for(const node of [...matches.flat(),...['animatePhotoBtn','customIdeaBtn','animationType'].map(id=>document.getElementById(id))])
      node.addEventListener(node.id==='animationType'?'change':'click',()=>memory.setAttribute('aria-pressed','false'));
    const how=[...main.children].find(s=>s.tagName==='SECTION'&&s.querySelector('.label')?.textContent.includes('Как это работает'));
    if(how){how.classList.add('tv-how');main.append(how);}
    const orders=el('section','card');orders.id='tv-orders';orders.append(el('h2','','Мои видео'),el('p','note','Заказы, сохранённые в этом браузере. Для просмотра статуса и скачивания открой заказ.'));
    const list=el('div','tv-order-list');orders.append(list);
    function renderOrders(){
      list.replaceChildren();
      let recent=[];try{recent=window.orderStore?.recent()||[];}catch{}
      if(!recent.length){list.append(el('p','note','Пока нет сохранённых заказов. Если ты уже оплатил видео в другом браузере, открой заказ там или обратись в поддержку.'));return;}
      for(const order of recent){
        if(!window.orderStore?.valid(order.id))continue;
        const row=el('div','tv-order-row');row.append(el('span','','Заказ № '+order.id),link('/order.html?id='+encodeURIComponent(order.id),'Открыть заказ →'));list.append(row);
      }
    }
    // Reuse the existing order store and protected order page. No extra storage or requests.
    renderOrders();window.addEventListener('pageshow',renderOrders);
    nav.querySelector('a[href="#tv-orders"]')?.addEventListener('click',renderOrders);
    main.append(orders,support);
    document.body.classList.add('tv-design');
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();
