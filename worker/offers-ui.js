/* Cloud-only catalog UI. The user's receipt history never goes to the Lidl offers endpoint. */
"use strict";
(()=>{
  const byId=id=>document.getElementById(id);
  if(!byId("offers"))return;
  const html=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const fmt=new Intl.NumberFormat("ru-RU",{style:"currency",currency:"EUR"});
  const eur=v=>Number.isFinite(v)?fmt.format(v/100):"—";
  const timestamp=v=>v?new Date(v).toLocaleString("ru-RU",{timeZone:"Europe/Berlin"}):"—";
  const day=v=>v?new Date(v).toLocaleDateString("ru-RU",{timeZone:"Europe/Berlin"}):"—";
  const storePattern=/^DE[0-9]{1,8}$/;
  let cfg=null, prefs=new Map(), images=new Map(), imagePromise=null;
  let snapshots=[],nextSnapshot=null,latest=null,historical=null,phase="active",working=false,initialized=false,labels=new Map(),page=0,cooldownTimer=null;
  let archiveRows=[],archiveNext=null,archiveLoaded=false,archiveAsOf=null,nextTransition=Infinity;
  const SIZE=25;
  const errors={
    offers_invalid:"Некорректный запрос каталога.",
    offers_network:"Не удалось связаться с Lidl. Повторных запросов не было.",
    offers_denied:"Lidl отклонил запрос (403). Автоматическая загрузка остановлена.",
    offers_upstream:"Lidl не принял запрос.",
    offers_rate_limited:"Lidl ограничил частоту запросов. Автосбор остановлен.",
    offers_cooldown:"Подожди до окончания паузы между запросами.",
    offers_check_required:"Сначала успешно загрузи каталог этого филиала вручную.",
    offers_busy:"Другая операция каталога выполняется.",
    offers_format:"Неожиданный или неполный ответ Lidl. Старые снимки сохранены.",
    offers_interrupted:"Предыдущая загрузка была прервана.",
    database_unavailable:"Облачная база недоступна."
  };
  function safeImage(v){try{const u=new URL(v);return u.protocol==="https:"&&u.hostname==="static-coupons.lidlplus.com"&&!u.port&&!u.username&&!u.password&&!u.hash&&u.pathname.startsWith("/images/promotions/DE/");}catch{return false;}}
  async function req(route,params={},body){
    const search=new URLSearchParams(params),opts={credentials:"same-origin",cache:"no-store",redirect:"manual"};
    if(body!==undefined){opts.method="POST";opts.headers={"content-type":"application/json"};opts.body=JSON.stringify(body);}
    let res;
    try{res=await fetch("/api/offers/"+route+(search.size?"?"+search:""),opts);}catch{throw Error("Нет связи с RetailOmnix.");}
    if(res.type==="opaqueredirect"||res.status===401||!res.headers.get("content-type")?.includes("application/json"))throw Error("Сеанс доступа истёк. Обнови страницу.");
    const r=await res.json();
    if(!res.ok)throw Error((errors[r.error]||"Ошибка каталога.")+(r.upstream_status&&r.upstream_status!==403&&r.upstream_status!==429?" HTTP "+r.upstream_status+".":""));
    return r;
  }
  async function loadImages(){
    if(imagePromise)return imagePromise;
    imagePromise=(async()=>{
      const nextImages=new Map();let cursor="";
      do{
        const r=await req("images",{after:cursor});
        if(!Array.isArray(r.rows)||r.next===cursor)throw Error("Ошибка списка фотографий.");
        for(const row of r.rows)if(safeImage(row.image_url))nextImages.set(row.article_id,row);
        cursor=r.next;
      }while(cursor!==null);
      images=nextImages;
      if(!byId("products").hidden&&typeof renderProducts==="function")renderProducts();
    })().catch(()=>{}).finally(()=>{imagePromise=null;});
    return imagePromise;
  }
  function thumbnail(url,cls,alt){
    return safeImage(url)?'<img class="'+cls+'" src="'+html(url)+'" alt="'+html(alt)+'" loading="lazy" decoding="async" referrerpolicy="no-referrer">':"";
  }
  function imageMarkup(article){
    const im=images.get(article);
    return im?thumbnail(im.image_url,"offer-thumb","Фото из акции Lidl: "+im.title):"";
  }
  function price(o){
    const show=(v,t)=>Number.isFinite(v)?eur(v)+(o.symbol==="€/kg"?"/кг":""):t||"—";
    const main=show(o.priceCents,o.priceText);
    const old=o.oldCents!=null||o.oldText?'<div class="'+(o.strikethrough?'offer-old':'offer-note')+'">'+html(show(o.oldCents,o.oldText))+'</div>':"";
    return '<div class="offer-price">'+html(main)+'</div>'+old+(o.discount?'<div class="offer-discount">'+html(o.discount)+'</div>':"");
  }
  function statusMessage(v,error=false){const el=byId("offer-message");el.textContent=v;el.classList.toggle("error",error);}
  function selectedStore(){return byId("offer-store").value;}
  function shopLabel(id){return labels.get(id)||id;}
  function nextDaily(){const d=new Date();d.setUTCHours(5,15,0,0);if(+d<=Date.now())d.setUTCDate(d.getUTCDate()+1);return d.toLocaleString("ru-RU",{timeZone:"Europe/Berlin"});}
  function controls(){
    const store=selectedStore(),s=cfg?.stores?.find(x=>x.store_id===store),delay=(cfg?.cooldown_until||0)-Date.now();
    byId("offer-store").disabled=working;
    for(const tab of document.querySelectorAll("[data-offer-phase]"))tab.disabled=working;
    byId("offer-snapshot").disabled=working||!snapshots.length;
    byId("offer-more-archive").disabled=working;
    byId("offer-more-snapshots").hidden=nextSnapshot==null;
    byId("offer-more-snapshots").disabled=working;
    byId("offer-sync").disabled=working||!store||delay>0;
    byId("offer-auto").disabled=working||(!cfg?.auto_enabled&&(!store||!s?.last_success||!!s.last_error));
    byId("offer-auto").textContent=cfg?.auto_enabled?"Выключить автосбор":"Включить автосбор для филиала";
    byId("offer-auto-status").textContent=cfg?.auto_enabled?
      "Автосбор: "+shopLabel(cfg.auto_store)+" · следующая проверка около "+nextDaily():
      cfg?.pause_reason?"Автосбор приостановлен. "+(errors[cfg.pause_reason]||"Нужна ручная проверка."):"Автосбор выключен.";
    byId("offer-last").textContent=(s?.last_success?"Последняя успешная загрузка: "+timestamp(s.last_success)+".":"Каталог выбранного филиала ещё не загружен.")+
      (s?.last_error?" "+(errors[s.last_error]||"Последняя проверка не удалась."):"")+(delay>0?" Следующий запрос доступен после "+new Date(cfg.cooldown_until).toLocaleTimeString("ru-RU",{timeZone:"Europe/Berlin"})+".":"");
    clearTimeout(cooldownTimer);
    if(delay>0)cooldownTimer=setTimeout(controls,Math.min(delay+250,86400000));
  }
  async function getStatus(){cfg=await req("status");}
  async function loadStores(){
    const all=await RetailCloud.records(),rs=all.map(r=>RetailEngine.withStore(r).receipt);
    prefs=RetailOfferModel.preferences(all);
    const options=RetailEngine.stores(rs).filter(x=>storePattern.test(x.id));
    labels=new Map(options.map(s=>[s.id,s.label]));
    for(const s of cfg?.stores||[])if(storePattern.test(s.store_id)&&!labels.has(s.store_id))labels.set(s.store_id,s.store_id);
    const el=byId("offer-store"),previous=el.value;
    el.replaceChildren();
    for(const [id,label] of labels)el.add(new Option(label+" · "+id,id));
    if(labels.has(previous))el.value=previous;
    else if(labels.has(cfg?.auto_store))el.value=cfg.auto_store;
    else if(rs.length){
      const counts=new Map();
      for(const r of rs)if(labels.has(r.store_id))counts.set(r.store_id,(counts.get(r.store_id)||0)+1);
      const favorite=[...counts].sort((a,b)=>b[1]-a[1])[0]?.[0];
      if(favorite)el.value=favorite;
    }
  }
  function snapshotOptions(){
    const el=byId("offer-snapshot"),selected=el.value;
    el.replaceChildren(new Option("Все завершённые предложения",""));
    for(const r of snapshots)el.add(new Option(timestamp(r.captured_at)+" · "+r.offer_count+" предложений",String(r.id)));
    if([...el.options].some(o=>o.value===selected))el.value=selected;
  }
  async function loadSnapshots(reset=true){
    if(reset){snapshots=[];nextSnapshot=null;byId("offer-snapshot").value="";}
    const store=selectedStore();
    if(!store){latest=null;historical=null;snapshotOptions();render();return;}
    const r=await req("snapshots",{store,...(!reset&&nextSnapshot?{before:String(nextSnapshot)}:{})});
    snapshots.push(...r.rows);nextSnapshot=r.next;snapshotOptions();
  }
  function clearArchive(){
    archiveRows=[];archiveNext=null;archiveLoaded=false;archiveAsOf=null;
  }
  async function loadArchive(reset=true){
    const store=selectedStore();
    if(!store||!latest){clearArchive();archiveLoaded=true;render();return;}
    const r=await req("archive",{store,...(!reset&&archiveNext?{before:String(archiveNext)}:{})});
    if(!Array.isArray(r.rows)||(!reset&&r.next===archiveNext&&r.next!==null))throw Error("Ошибка списка архива.");
    archiveRows=RetailOfferModel.mergeArchive(reset?[]:archiveRows,r.rows);
    archiveNext=r.next;archiveAsOf=r.as_of;archiveLoaded=true;
    render();
  }
  async function loadHistorical(){
    const store=selectedStore(),id=byId("offer-snapshot").value;
    historical=store&&id?(await req("snapshot",{store,id})).snapshot:null;
    page=0;render();
  }
  async function loadLatest(){
    const store=selectedStore();
    latest=store?(await req("snapshot",{store})).snapshot:null;
    historical=null;page=0;render();
  }
  async function refreshCatalog(){
    // Reset the old store immediately so a failed refresh cannot display its data
    // under another store's label.
    latest=null;historical=null;clearArchive();render();
    await loadSnapshots();await loadLatest();
    try{await loadArchive();}catch(e){if(phase==="expired")statusMessage(e.message,true);render();}
  }
  function preferenceCell(o,m){
    if(!m.receipts)return '<span class="muted">Не покупали</span>';
    let out='<span class="pill">'+m.receipts+' '+(m.receipts===1?"чек":"чеков")+'</span>';
    out+='<div class="offer-note">Совпали: '+html(m.matched.join(", "))+'</div>';
    if(m.last)out+='<div class="offer-note">Последняя покупка: '+html(eur(m.last.price)+(m.unit==="kg"?"/кг":""))+'</div>';
    if(m.comparable){
      out+='<div class="'+(m.delta<0?"offer-good":m.delta>0?"offer-bad":"muted")+'">'+html(m.delta===0?"Та же цена":(m.delta<0?"Дешевле на ":"Дороже на ")+eur(Math.abs(m.delta)))+'</div>';
    }else if(m.receipts)out+='<div class="offer-note">Сравнение цены требует проверки</div>';
    return out;
  }
  function render(){
    const now=Date.now(),groups=RetailOfferModel.splitByValidity(latest?.offers||[],now);
    nextTransition=Infinity;
    for(const o of [...(latest?.offers||[]),...(historical?.offers||[])]){
      for(const date of [Date.parse(o.start),Date.parse(o.end)+1])if(date>now)nextTransition=Math.min(nextTransition,date);
    }
    const isArchive=phase==="expired",hasHistorical=isArchive&&historical!==null;
    const source=isArchive?(hasHistorical?historical.offers:archiveRows):groups[phase];
    byId("offer-active-count").textContent=groups.active.length;
    byId("offer-future-count").textContent=groups.future.length;
    byId("offer-archive-count").textContent=archiveLoaded?String(archiveRows.length)+(archiveNext!=null?"+":""):"—";
    for(const tab of document.querySelectorAll("[data-offer-phase]")){
      const selected=tab.dataset.offerPhase===phase;
      tab.classList.toggle("active",selected);tab.setAttribute("aria-pressed",String(selected));
    }
    byId("offer-history-controls").hidden=!isArchive;
    const more=byId("offer-more-archive");
    more.hidden=!isArchive||hasHistorical||!latest||archiveLoaded&&archiveNext==null;
    more.textContent=archiveLoaded?"Загрузить ещё архив":"Загрузить архив";
    const pairs=source.map(o=>({o,m:RetailOfferModel.match(o,prefs)}));
    const matches=pairs.filter(x=>x.m.receipts>0).length, frequent=pairs.filter(x=>x.m.receipts>=3).length;
    byId("offer-metrics").innerHTML=[
      ["Предложений",source.length,hasHistorical?"В сохранённом снимке":isArchive&&archiveNext!=null?"В загруженной части архива":"В выбранной вкладке"],
      ["Уже покупали",matches,"По точным артикулам"],
      ["Частые покупки",frequent,"От 3 разных чеков"]
    ].map(([label,val,desc])=>'<div class="metric"><div class="label">'+label+'</div><div class="value">'+val+'</div><div class="sub">'+desc+'</div></div>').join("");
    const q=byId("offer-search").value.trim().toLocaleLowerCase(),mode=byId("offer-filter").value;
    const shown=pairs.filter(({o,m})=>
      (!q||[o.title,o.brand,o.packaging,...o.productIds].join(" ").toLocaleLowerCase().includes(q))&&
      (mode==="all"||mode==="mine"&&m.receipts>0||mode==="frequent"&&m.receipts>=3||mode==="cheaper"&&m.comparable&&m.delta<0));
    shown.sort((a,b)=>(phase==="future"?a.o.start.localeCompare(b.o.start):isArchive&&!hasHistorical?b.o.end.localeCompare(a.o.end):0)||b.m.receipts-a.m.receipts||a.o.title.localeCompare(b.o.title));
    page=Math.max(0,Math.min(page,Math.ceil(shown.length/SIZE)-1));
    const view=shown.slice(page*SIZE,(page+1)*SIZE);
    const snap=hasHistorical?historical:latest;
    byId("offer-capture").textContent=isArchive&&!hasHistorical?
      (archiveLoaded?"Завершённые предложения из сохранённых каталогов. "+(archiveNext!=null?"Можно загрузить более ранние снимки. ":"Все доступные снимки учтены. ") +(archiveAsOf?"По состоянию на "+timestamp(archiveAsOf)+".":""):"Архив ещё не загружен."):
      snap?(hasHistorical?"Сохранённый снимок (все предложения): ":"Снимок: ")+timestamp(snap.captured_at)+" · проверен "+timestamp(snap.last_seen_at):"Нет сохранённых предложений.";
    const host=byId("offer-table");
    host.innerHTML=view.length?'<table class="offer-table"><thead><tr><th>Товар / предложение</th><th>Цена акции</th><th>Срок действия</th><th>Твои покупки</th></tr></thead><tbody>'+
      view.map(({o,m})=>{
        const state=RetailOfferModel.validity(o,now);
        const pic=thumbnail(o.imageUrl,"offer-photo","Фото акции: "+o.title);
        return '<tr><td><div class="offer-product">'+(pic?'<a href="'+html(o.imageUrl)+'" target="_blank" rel="noopener noreferrer">'+pic+'</a>':"")+
          '<div><b>'+html(o.title)+'</b><div class="muted">'+html(o.brand)+'</div><div class="offer-note">'+html(o.packaging).replace(/\n/g," · ")+'</div><div class="offer-note">Артикулы: '+html(o.productIds.slice(0,8).join(", "))+(o.productIds.length>8?" +"+(o.productIds.length-8):"")+(o.productIds.length>1?" · группа":"")+'</div></div></div></td>'+
          '<td>'+price(o)+'<div class="offer-note">'+html(o.pricePerUnit)+'</div></td><td>'+html(day(o.start)+" – "+day(o.end))+'<div class="offer-note">'+(state==="expired"?"Завершена":state==="future"?"Предстоящая":"Действует")+'</div></td><td>'+preferenceCell(o,m)+'</td></tr>';
      }).join("")+'</tbody></table>':'<div class="empty">'+(!latest?"Нажми «Загрузить акции», чтобы сохранить первый каталог.":source.length?"Нет предложений по выбранным фильтрам.":phase==="future"?"В последнем полученном каталоге пока нет предстоящих акций. Они появятся здесь, когда Lidl передаст предложения с будущей датой начала.":isArchive?archiveLoaded?"В загруженной части архива пока нет завершённых акций.":"Загрузи архив, чтобы увидеть завершённые акции.":"В последнем каталоге нет действующих акций.")+'</div>';
    const pagination=byId("offer-pagination");
    pagination.replaceChildren();
    if(shown.length>SIZE){
      for(const [title,disabled,click] of [["←",page===0,()=>{page--;render();}],["→",(page+1)*SIZE>=shown.length,()=>{page++;render();}]]){
        const b=document.createElement("button");b.className="secondary";b.textContent=title;b.disabled=disabled;b.onclick=click;pagination.append(b);
      }
    }
    const label=document.createElement("span");label.textContent=shown.length?"Показано "+(page*SIZE+1)+"–"+Math.min(shown.length,(page+1)*SIZE)+" из "+shown.length:"0 предложений";pagination.prepend(label);
  }
  async function perform(fn){
    if(working)return;
    working=true;controls();
    try{await fn();}catch(e){statusMessage(e.message,true);}
    finally{working=false;controls();}
  }
  byId("offer-store").onchange=()=>perform(async()=>{statusMessage("");await refreshCatalog();});
  byId("offer-snapshot").onchange=()=>perform(loadHistorical);
  byId("offer-more-snapshots").onclick=()=>perform(()=>loadSnapshots(false));
  byId("offer-more-archive").onclick=()=>perform(()=>loadArchive(!archiveLoaded));
  for(const tab of document.querySelectorAll("[data-offer-phase]")){
    tab.onclick=()=>perform(async()=>{
      if(phase===tab.dataset.offerPhase)return;
      phase=tab.dataset.offerPhase;page=0;
      render();
      if(phase==="expired"&&!historical&&!archiveLoaded)await loadArchive(true);
    });
  }
  for(const id of ["offer-search","offer-filter"]){
    byId(id).addEventListener(id==="offer-search"?"input":"change",()=>{page=0;render();});
  }
  byId("offer-sync").onclick=()=>perform(async()=>{
    statusMessage("Загружаем каталог Lidl…");
    try{
      const r=await req("sync",{},{store:selectedStore()});
      statusMessage("Проверено "+r.offers+" предложений, "+r.articles+" артикулов. "+(r.changed?"Новый снимок сохранён.":"Каталог не изменился, дубликат не создан."));
      await refreshCatalog();await loadImages();
    }finally{await getStatus();}
  });
  byId("offer-auto").onclick=()=>perform(async()=>{
    const enabled=!cfg?.auto_enabled;
    await req("auto",{},{enabled,store:selectedStore()});
    await getStatus();statusMessage(enabled?"Ежедневный автосбор включён.":"Автосбор выключен.");
  });
  async function open(){
    await getStatus();await loadStores();
    if(!initialized||!byId("offer-snapshot").value||phase!=="expired"){await refreshCatalog();initialized=true;}
    else render();
    await loadImages();
  }
  window.addEventListener("retailomnix:offers-open",()=>perform(open));
  window.addEventListener("retailomnix:receipts-updated",()=>{if(!byId("offers").hidden)perform(open);});
  window.addEventListener("focus",()=>{if(!byId("offers").hidden)perform(open);});
  // Advance tabs at a validity boundary using only D1, without contacting Lidl.
  setInterval(()=>{
    if(!working&&!byId("offers").hidden&&Date.now()>=nextTransition){
      render();
      perform(()=>loadArchive(true));
    }
  },60000);
  async function addProductHistory(p,host){
    const section=document.createElement("section");section.className="offer-history";
    const im=images.get(p.art_id);
    if(im)section.innerHTML=thumbnail(im.image_url,"offer-history-img","Фото из акции Lidl");
    const h=document.createElement("h3");h.className="detail-sub";h.textContent="История предложений Lidl";
    const info=document.createElement("div");info.className="table-wrap";info.textContent="Загрузка каталога…";
    section.append(h,info);host.append(section);
    try{
      const r=await req("article",{article:p.art_id});
      if(!section.isConnected)return;
      const unique=new Map();
      for(const x of r.rows){const key=x.store_id+"|"+JSON.stringify(x.offer);if(!unique.has(key))unique.set(key,x);}
      const rows=[...unique.values()];
      info.innerHTML=rows.length?'<table><thead><tr><th>Филиал</th><th>Предложение</th><th>Период</th><th>Цена акции</th></tr></thead><tbody>'+rows.map(x=>'<tr><td>'+html(shopLabel(x.store_id))+'</td><td>'+html(x.offer.title)+(x.offer.productIds.length>1?' <span class="pill review">Группа</span>':"")+'</td><td>'+html(day(x.offer.start)+" – "+day(x.offer.end))+'</td><td>'+price(x.offer)+'</td></tr>').join("")+'</tbody></table>':'<p class="muted">Для этого артикула пока нет сохранённых акций.</p>';
      if(r.truncated)info.insertAdjacentHTML("beforeend",'<p class="muted small">Показаны последние 100 наблюдений. Более ранние снимки доступны в разделе «Акции Lidl».</p>');
    }catch(e){info.textContent=e.message;}
  }
  globalThis.RetailOffers={imageMarkup,addProductHistory};
  loadImages();
})();
