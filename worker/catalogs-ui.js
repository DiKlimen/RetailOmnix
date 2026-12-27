/* Cloud-only catalog UI. Catalog requests never contain receipt data. */
(function(root){
'use strict';
const normalize=v=>String(v??'').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/ß/g,'ss').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const h=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=v=>Number.isFinite(v)?new Intl.NumberFormat('ru-RU',{style:'currency',currency:'EUR'}).format(v/100):'—';
const day=v=>v?new Date(v).toLocaleDateString('ru-RU',{timeZone:'Europe/Berlin'}):'—';
const stamp=v=>v?new Date(v).toLocaleString('ru-RU',{timeZone:'Europe/Berlin'}):'—';
const safeImg=v=>{try{const u=new URL(v);return u.protocol==='https:'&&u.hostname==='content-media.bonial.biz'&&!u.username&&!u.password&&!u.port&&!u.hash;}catch{return false;}};
const img=(v,alt,offerId=null)=>safeImg(v)?`<button type="button" class="kd-thumb-button" data-kd-zoom="${h(v)}"${offerId?` data-kd-preview-offer="${h(offerId)}"`:''} aria-label="Увеличить изображение: ${h(alt)}"><img class="kd-thumb" src="${h(v)}" alt="${h(alt)}" loading="lazy" referrerpolicy="no-referrer"></button>`:'';
const phase=(o,now=Date.now())=>o.profiles.some(p=>Date.parse(p.start)<=now&&Date.parse(p.end)>=now)?'active':o.profiles.some(p=>Date.parse(p.start)>now)?'future':'expired';
// A price can be a package total, a range, or conditional. Only calculate
// a percent for clearly comparable single purchase prices.
const notes=d=>[...(d.conditions||[]).map(c=>c.text),d.description].filter(Boolean);
const cardNames=['Lidl Plus','Kaufland Card XTRA','Kaufland Card','REWE Bonus','Penny App','Edeka App','ROSSMANN App','PAYBACK'];
function textCard(v){
 const text=String(v??'').trim();
 for(const name of cardNames){
  const n=name.toLowerCase(),t=text.toLowerCase();
  if(new RegExp('^(?:nur\\s+)?mit\\s+(?:der\\s+)?'+n+'(?:[- ](?:app|karte))?[.!]?$', 'i').test(t))return name;
 }
 return '';
}
function loyaltyName(d){return [...new Set([...(d.conditions||[]).map(c=>c.loyalty).filter(Boolean),...notes(d).map(textCard).filter(Boolean)])].join(', ');}
function isMulti(d){return notes(d).some(t=>/\b\d+\s*(?:für|fuer|x\b|\+)|\bab\s+\d|\bbeim kauf\b|\b(?:kaufe|kauf|beim abnehmen von|bei abnahme von)\s+\d|\b\d+\s*(?:stück|stueck)\s+kaufen/i.test(t));}
function plain(d){
 const card=loyaltyName(d);
 return !isMulti(d)&&notes(d).every(t=>!!card&&(normalize(t)===normalize(card)||!!textCard(t)||normalize(t)==='mit '+normalize(card)));
}
function fixed(d){return d.currency==='EUR'&&Number.isFinite(d.min)&&d.min===d.max;}
function price(o,type){const p=o.deals.filter(d=>d.type===type&&fixed(d)&&plain(d)&&!loyaltyName(d));return p.length&&p.every(d=>d.min===p[0].min)?p[0].min:null;}
function reference(o){
 for(const type of ['REGULAR_PRICE','RECOMMENDED_RETAIL_PRICE']){
  const rows=o.deals.filter(d=>d.type===type);
  if(!rows.length)continue;
  const p=price(o,type);
  return p!==null&&p>0&&rows.every(d=>fixed(d)&&plain(d)&&!loyaltyName(d)&&d.min===p)?{type,value:p}:null;
 }
 return null;
}
function kindOf(d){
 if(d.type==='REGULAR_PRICE'||d.type==='RECOMMENDED_RETAIL_PRICE')return 'reference';
 if(['SALES_PRICE','SPECIAL_PRICE'].includes(d.type)&&loyaltyName(d))return 'card';
 if(d.type==='SALES_PRICE')return 'sale';
 if(d.type==='SPECIAL_PRICE')return 'special';
 return 'other';
}
function samePrice(rows,d){return rows.length>0&&rows.every(r=>fixed(r)&&r.min===d.min);}
function calculatedDiscount(o,d,ref){
 if(!ref||!fixed(d)||!plain(d)||d.min>=ref.value)return null;
 const kind=kindOf(d);
 if(kind!=='sale'&&kind!=='card')return null;
 const peers=o.deals.filter(r=>kindOf(r)===kind&&plain(r)&&(kind!=='card'||loyaltyName(r)===loyaltyName(d)));
 if(!samePrice(peers,d))return null;
 const percent=Math.round((1-d.min/ref.value)*100);return percent>0?percent:null;
}
function advertisedDiscount(o){const v=o.discount?.type==='DISCOUNT_PERCENTAGE'&&/^\d+(?:[.,]\d+)?%?$/.test(o.discount.value)?Number(o.discount.value.replace(',','.').replace('%','')):NaN;return Number.isFinite(v)&&v>=0&&v<=100?v:null;}
function discount(o){const ref=reference(o),values=[advertisedDiscount(o),...o.deals.map(d=>calculatedDiscount(o,d,ref))].filter(v=>v!==null);return values.length?Math.max(...values):null;}
function amountText(d){
 if(d.currency==='EUR'){
  const lo=Number.isFinite(d.min),hi=Number.isFinite(d.max);
  if(lo&&hi)return d.min===d.max?money(d.min):money(d.min)+' – '+money(d.max);
  if(lo)return 'от '+money(d.min);
  if(hi)return 'до '+money(d.max);
 }
 return '';
}
function unitText(unit){
 const m=String(unit??'').match(/^(\d+(?:[.,]\d+)?)\s*(kg|g|l|ml|stk\.?|stück|m|m²)\s*=\s*(\d+(?:[.,]\d+)?)\s*(?:€|EUR)?$/i);
 if(!m)return unit||'';
 const names={kg:'кг',g:'г',l:'л',ml:'мл',stk:'шт.','stk.':'шт.',stück:'шт.',m:'м','m²':'м²'},n=Number(m[1].replace(',','.')),p=Number(m[3].replace(',','.'));
 return money(Math.round(p*100))+' / '+(n===1?'':n.toLocaleString('ru-RU')+' ')+names[m[2].toLowerCase()];
}
function pricesHtml(o){
 const deals=o.deals||[],ref=reference(o),hasCard=deals.some(d=>kindOf(d)==='card'),base=price(o,'SALES_PRICE'),published=advertisedDiscount(o);
 const calc=deals.map(d=>calculatedDiscount(o,d,ref));
 const order={reference:0,sale:1,special:2,card:3,other:4};
 const sorted=deals.map((d,i)=>({d,i})).sort((a,b)=>order[kindOf(a.d)]-order[kindOf(b.d)]||a.i-b.i);
 let html=sorted.map(({d,i})=>{
  const kind=kindOf(d),loyalty=loyaltyName(d),multi=isMulti(d),simple=plain(d),amount=amountText(d),percent=calc[i];
  const label=kind==='reference'?(d.type==='REGULAR_PRICE'?'Обычная цена':'Рекомендованная цена (UVP)')+(loyalty?' · '+loyalty:''):kind==='card'?'С '+loyalty:kind==='sale'?(multi?'Акция при покупке нескольких':!simple?'Акция с условием':hasCard?'Акция без карты':'Акционная цена'):kind==='special'?(multi?'Спеццена при покупке нескольких':'Специальная цена'):'Условия предложения'+(loyalty?' · '+loyalty:'');
  const unit=unitText(d.unit),extra=[...new Set(notes(d).filter(t=>!loyalty||!textCard(t)&&normalize(t)!==normalize(loyalty)&&normalize(t)!=='mit '+normalize(loyalty)))];
  const struck=kind==='reference'&&fixed(d)&&plain(d)&&!loyalty&&deals.some(r=>calc[deals.indexOf(r)]!==null)&&ref?.type===d.type&&ref?.value===d.min;
  // A card price is not necessarily cheaper; never market it as such unless the regular sale is comparable.
  const comparableSale=base!==null&&deals.filter(r=>kindOf(r)==='sale'&&plain(r)).every(r=>fixed(r)&&r.min===base);
  const saving=kind==='card'&&fixed(d)&&simple&&comparableSale&&base>d.min&&samePrice(deals.filter(r=>kindOf(r)==='card'&&plain(r)&&loyaltyName(r)===loyalty),d)?base-d.min:null;
  return `<div class="kd-price-row kd-price-${kind}${multi||!simple?' kd-price-conditional':''}"><div class="kd-price-label">${h(label)}</div><div class="kd-price-amount-line">${amount?`<span class="kd-price-amount${struck?' kd-price-struck':''}">${h(amount)}</span>`:''}${percent!==null?`<span class="kd-price-percent" title="${ref.type==='REGULAR_PRICE'?'Расчёт от обычной цены':'Расчёт от рекомендованной цены (UVP)'}">−${percent}%</span>`:''}</div>${unit?`<div class="kd-price-unit">${h(unit)}</div>`:''}${multi&&kind==='card'?'<div class="kd-price-condition">При покупке нескольких</div>':''}${extra.length?`<div class="kd-price-condition">${extra.map(h).join(' · ')}</div>`:''}${saving!==null?`<div class="kd-price-extra">Ещё ${h(money(saving))} дешевле, чем без карты</div>`:''}${!amount&&!extra.length&&!unit?'<div class="kd-price-condition">Цена не указана</div>':''}</div>`;
 }).join('');
 if(!deals.length)html='<div class="kd-price-condition">Цена не указана</div>';
 if(calc.some(v=>v!==null))html+=`<div class="kd-price-caption">Скидки рассчитаны от ${ref.type==='REGULAR_PRICE'?'обычной цены':'рекомендованной цены (UVP)'}.</div>`;
 if(published!==null&&!calc.includes(published))html+=`<div class="kd-price-published"><span>Скидка в каталоге</span><strong>−${h(published.toLocaleString('ru-RU'))}%</strong></div>`;
 return html;
}
function parseCSV(text){const lines=[];let row=[],cell='',quoted=false;const delim=(text.split(/\r?\n/,1)[0].match(/;/g)||[]).length>(text.split(/\r?\n/,1)[0].match(/,/g)||[]).length?';':',';for(let i=0;i<text.length;i++){const c=text[i];if(c==='"'){if(quoted&&text[i+1]==='"'){cell+='"';i++;}else quoted=!quoted;}else if(c===delim&&!quoted){row.push(cell);cell='';}else if((c==='\n'||c==='\r')&&!quoted){if(c==='\r'&&text[i+1]==='\n')i++;row.push(cell);if(row.some(Boolean))lines.push(row);row=[];cell='';}else cell+=c;}if(quoted)throw Error('Незакрытые кавычки в CSV.');if(cell||row.length){row.push(cell);lines.push(row);}const head=(lines.shift()||[]).map(x=>x.replace(/^\uFEFF/,'').trim().toLowerCase());const indices=['ean','name','brand','grammage'].map(s=>head.indexOf(s));if(indices[0]<0||indices[1]<0)throw Error('CSV должен содержать колонки ean и name.');return lines.map(r=>({ean:r[indices[0]]?.trim()||'',name:r[indices[1]]||'',brand:r[indices[2]]||'',quantity:r[indices[3]]||r[head.indexOf('quantity')]||''}));}
const candidateScore=(p,r)=>{const a=new Set(normalize(p.name).split(' ').filter(x=>x.length>2)),b=new Set(normalize(r.name).split(' '));const overlap=[...a].filter(x=>b.has(x)).length/Math.max(1,a.size);const sizes=s=>[...String(s).toLowerCase().matchAll(/(\d+(?:[.,]\d+)?)\s*[- ]?\s*(kg|g|ml|l)\b/g)].map(m=>Number(m[1].replace(',','.'))*(['kg','l'].includes(m[2])?1000:1)+(['kg','g'].includes(m[2])?'g':'ml'));const x=sizes(p.description),y=sizes(r.quantity+' '+r.name);return (normalize(p.brand)&&normalize(p.brand)===normalize(r.brand)?3:0)+overlap*3+(x.some(v=>y.includes(v))?2:0)+(r.german?0.25:0);};
// Export model helpers for regression tests without requiring a DOM.
const Model={normalize,phase,price,discount,parseCSV,candidateScore,isMulti,img,safeImg,pricesHtml,loyaltyName,unitText};if(typeof module==='object'&&module.exports){module.exports=Model;return;}
const $=id=>document.getElementById(id);if(!$('catalogs'))return;
let region='49.45,11.08',rows=[],selected=new Set(),catalog=null,snapshot=null,offers=[],links=new Map(),busy=false,initialized=false,cfg={},page=0,prefs=[],candidateRows=[],candidateContext=null,suggestions=new Map();
const SIZE=25;
const errors={catalog_invalid:'Некорректные данные.',catalog_discover_first:'Сначала найди каталоги для выбранного региона.',catalog_sync_first:'Сначала загрузи хотя бы один каталог.',catalog_cooldown:'Пауза между запросами. Попробуй немного позже.',catalog_busy:'Другая операция сейчас выполняется.',catalog_network:'Источник недоступен. Повторных запросов не было.',catalog_format:'Неожиданный или неполный ответ источника. История сохранена.',catalog_shelf_more:'Источник вернул больше одной страницы списка. Импорт остановлен, чтобы не потерять позиции.',catalog_denied:'Источник отклонил запрос (403). Автосбор остановлен.',catalog_rate_limited:'Источник ограничил запросы (429). Автосбор остановлен.',catalog_upstream:'Ошибка источника.',catalog_interrupted:'Предыдущий сбор был прерван.',database_unavailable:'Облачная база недоступна.',catalog_page_changed:'Версия исходного каталога изменилась. Обнови каталог и открой новый снимок.',catalog_page_missing:'Источник не предоставил изображение этой страницы.',catalog_translation_unavailable:'Сервис перевода сейчас недоступен. Исходные условия сохранены.',catalog_translation_limit:'Дневной лимит новых переводов исчерпан. Уже сохранённые переводы доступны.',catalog_translation_too_long:'У этого предложения слишком много текста для одного перевода.'};
async function req(route,params={},body){const query=new URLSearchParams(params),opts={credentials:'same-origin',cache:'no-store',redirect:'manual'};if(body!==undefined){opts.method='POST';opts.headers={'content-type':'application/json'};opts.body=JSON.stringify(body);}const res=await fetch('/api/catalogs/'+route+(query.size?'?'+query:''),opts);if(!res.headers.get('content-type')?.includes('application/json'))throw Error('Сеанс доступа истёк. Обнови страницу.');const data=await res.json();if(!res.ok)throw Error(errors[data.error]||'Ошибка HTTP '+res.status);return data;}
function msg(v,error=false){$('kd-message').textContent=v;$('kd-message').classList.toggle('error',error);}
async function status(){cfg=await req('status');$('kd-auto-status').textContent=cfg.enabled?'Автосбор включён: '+cfg.retailers.join(', ')+' · '+cfg.region:cfg.last_error?'Автосбор приостановлен. '+(errors[cfg.last_error]||cfg.last_error):'Автосбор выключен.';$('kd-auto').textContent=cfg.enabled?'Выключить автосбор':'Включить автосбор выбранных сетей';}
function controls(){for(const id of ['kd-discover','kd-region-load','kd-import-all','kd-auto','kd-lat','kd-lng','kd-csv-import','kd-snapshot','kd-retailer','kd-analyze'])$(id).disabled=busy;$('kd-import-all').disabled=busy||!selected.size||!rows.length;for(const e of $('kd-networks').querySelectorAll('input'))e.disabled=busy;for(const e of $('kd-catalog-list').querySelectorAll('button'))e.disabled=busy;}
async function run(fn){if(busy)return;busy=true;controls();try{await fn();}catch(e){msg(e.message,true);}finally{try{await status();}catch{}busy=false;controls();}}
function currentRegion(){const lat=Number($('kd-lat').value),lng=Number($('kd-lng').value);if(!Number.isFinite(lat)||!Number.isFinite(lng)||lat<47||lat>55.2||lng<5.5||lng>15.5)throw Error('Укажи координаты города в Германии.');return {lat,lng,key:lat.toFixed(2)+','+lng.toFixed(2)};}
function renderNetworks(){const names=[...new Set(rows.map(r=>r.retailer))].sort((a,b)=>a.localeCompare(b));if(!selected.size){const defaults=/^(Lidl|Kaufland|REWE|Netto Marken-Discount|Penny|EDEKA|E center|Marktkauf|Rossmann|Action|Denns BioMarkt)$/i;selected=new Set(names.filter(n=>defaults.test(n)));}const sel=$('kd-retailer'),prev=sel.value;sel.replaceChildren(new Option('Все сети',''));for(const name of names)sel.add(new Option(name,name));if(names.includes(prev))sel.value=prev;
 $('kd-networks').innerHTML=names.map((n,i)=>`<label class="kd-check"><input type="checkbox" data-network="${i}" ${selected.has(n)?'checked':''}> ${h(n)}</label>`).join('');for(const e of $('kd-networks').querySelectorAll('[data-network]'))e.onchange=()=>{const n=names[+e.dataset.network];if(e.checked)selected.add(n);else selected.delete(n);controls();};}
function renderCatalogs(){const filter=$('kd-retailer').value,status=$('kd-catalog-phase').value,now=Date.now();const list=rows.filter(r=>(!filter||r.retailer===filter)&&(status==='all'||(status==='imported'?r.snapshot:status==='future'?Date.parse(r.start)>now:status==='active'?Date.parse(r.start)<=now&&Date.parse(r.end)>=now:Date.parse(r.end)<now)));
 $('kd-counts').textContent=`${rows.length} каталогов · ${new Set(rows.map(r=>r.retailer)).size} сетей · ${rows.filter(r=>r.snapshot).length} сохранено`;
 $('kd-catalog-list').innerHTML=list.length?list.map(r=>`<div class="kd-catalog-card">${img(r.image,r.title)}<div class="kd-card-main"><b>${h(r.retailer)}</b><div class="muted small">${h(r.title)} · ${r.pages} стр.</div><div class="small">${day(r.start)} – ${day(r.end)}</div>${r.snapshot?`<div class="offer-good small">${r.offer_count} акций · ${r.product_count} вариантов</div>`:'<div class="muted small">Не загружен</div>'}</div><div class="kd-card-actions">${r.snapshot?`<button class="secondary" data-open="${h(r.id)}">Открыть</button>`:''}<button class="secondary" data-import="${h(r.id)}">${r.snapshot?'Обновить':'Импорт'}</button></div></div>`).join(''):'<p class="muted">Нет каталогов. Найди каталоги или измени фильтр.</p>';
 for(const b of $('kd-catalog-list').querySelectorAll('[data-open]'))b.onclick=()=>run(()=>openCatalog(b.dataset.open));for(const b of $('kd-catalog-list').querySelectorAll('[data-import]'))b.onclick=()=>run(async()=>{await importOne(b.dataset.import);await loadList();await openCatalog(b.dataset.import);});controls();}
async function loadList(){rows=(await req('list',{region})).rows;renderNetworks();renderCatalogs();}
async function importOne(id){const r=await req('sync',{}, {region,id});msg(`Сохранено: ${rows.find(x=>x.id===id)?.retailer||''} · ${r.offers} предложений, ${r.products} вариантов${r.changed?'':' · без изменений'}.`);return r;}
async function openCatalog(id){catalog=rows.find(r=>r.id===id);if(!catalog?.snapshot)return;const s=await req('snapshots',{region,id});const sel=$('kd-snapshot');sel.replaceChildren();for(const r of s.rows)sel.add(new Option(stamp(r.captured_at)+' · '+r.offer_count+' предложений',r.id));sel.value=catalog.snapshot;$('kd-detail').hidden=false;$('kd-catalog-title').textContent=catalog.retailer+' · '+catalog.title;$('kd-catalog-dates').textContent=day(catalog.start)+' – '+day(catalog.end)+' · '+catalog.store;await loadOffers(sel.value);$('kd-detail').scrollIntoView?.({behavior:'smooth',block:'start'});}
async function loadOffers(id){snapshot=id;offers=[];links=new Map();suggestions=new Map();$('kd-analyze-result').textContent='';$('kd-match').hidden=true;candidateContext=null;let cursor=0;do{const r=await req('offers',{snapshot:id,after:cursor});offers.push(...r.rows);for(const l of r.links){if(!links.has(l.product_key))links.set(l.product_key,new Set());links.get(l.product_key).add(l.gtin);}cursor=r.next;}while(cursor!==null);page=0;renderOffers();}
function purchaseMatches(p){const words=normalize(p.name).split(' ').filter(x=>x.length>=4);if(!words.length)return [];return prefs.filter(x=>words.every(w=>x.normalized.includes(w))).slice(0,5);}
// Accessible modal preview, scoped to the catalog section; no external scripts.
let previewVersion=0;
const pagePreviewCache=new Map();
function previewStart(title,mode){
 const token=++previewVersion,dialog=$('kd-preview'),image=$('kd-preview-image');
 $('kd-preview-title').textContent=title;$('kd-preview-status').textContent='';$('kd-preview-status').classList.remove('error');
 image.removeAttribute('src');image.alt='';image.hidden=true;
 $('kd-preview-scroller').hidden=mode!=='image';$('kd-preview-scroller').classList.remove('kd-page-view','kd-zoom-large');
 $('kd-preview-zoom').hidden=true;$('kd-preview-zoom').textContent='Увеличить';$('kd-preview-original').hidden=true;$('kd-preview-original').removeAttribute('href');$('kd-preview-original-status').textContent='';$('kd-preview-original-status').classList.remove('error');
 $('kd-preview-text').hidden=mode!=='translation';$('kd-preview-translation').textContent='';$('kd-preview-source').textContent='';$('kd-preview-text-details').open=false;
 if(!dialog.open)dialog.showModal();return token;
}
function previewStatus(token,text,error=false){if(token!==previewVersion||!$('kd-preview').open)return;$('kd-preview-status').textContent=text;$('kd-preview-status').classList.toggle('error',error);}
function originalLink(token,url,label){
 if(token!==previewVersion||!$('kd-preview').open||!safeImg(url))return;
 const link=$('kd-preview-original');link.href=url;link.textContent=label;link.hidden=false;
}
async function pageImageFor(snap,id,num){
 const key=JSON.stringify([snap,num]),cached=pagePreviewCache.get(key);
 if(cached)return cached;
 const r=await req('page',{}, {snapshot:snap,offer:id,page:num});
 if(r.page!==num||!safeImg(r.image))throw Error('Источник не предоставил изображение этой страницы.');
 if(pagePreviewCache.size>=200)pagePreviewCache.delete(pagePreviewCache.keys().next().value);
 pagePreviewCache.set(key,r.image);return r.image;
}
async function resolveOriginalPage(token,id){
 const o=offers.find(x=>x.id===id),snap=snapshot;
 if(!o||!snap)return;
 const num=o.pages.includes(o.page)?o.page:o.pages[0];
 if(!Number.isInteger(num))return;
 const status=$('kd-preview-original-status');status.textContent='Получаю ссылку на страницу '+num+'…';
 try{
  const url=await pageImageFor(snap,id,num);
  if(token!==previewVersion||!$('kd-preview').open)return;
  status.textContent='';originalLink(token,url,'Открыть оригинал страницы '+num+' ↗');
 }catch(e){
  if(token!==previewVersion||!$('kd-preview').open)return;
  status.textContent='Оригинал страницы недоступен: '+e.message;status.classList.add('error');
 }
}
function previewImage(token,url,alt,wholePage=false){
 if(token!==previewVersion||!$('kd-preview').open)return;
 if(!safeImg(url)){previewStatus(token,'Изображение отсутствует.',true);return;}
 const image=$('kd-preview-image'),scroller=$('kd-preview-scroller');
 scroller.classList.toggle('kd-page-view',wholePage);scroller.scrollTop=0;scroller.scrollLeft=0;
 image.alt=alt;image.hidden=false;image.onload=()=>{if(token===previewVersion){previewStatus(token,'');$('kd-preview-zoom').hidden=false;}};
 image.onerror=()=>{if(token===previewVersion){image.hidden=true;previewStatus(token,'Не удалось загрузить изображение. Попробуй открыть оригинал.',true);}};
 previewStatus(token,'Загрузка изображения…');image.src=url;
}
async function previewPage(id,num){
 const o=offers.find(x=>x.id===id);if(!o||!o.pages.includes(num)||!snapshot)return;
 const token=previewStart('Страница '+num+' · '+(catalog?.retailer||'каталог'),'image');
 previewStatus(token,'Загрузка страницы каталога…');
 try{const url=await pageImageFor(snapshot,id,num);originalLink(token,url,'Открыть оригинал страницы '+num+' ↗');previewImage(token,url,'Страница '+num+' каталога',true);}
 catch(e){previewStatus(token,e.message,true);}
}
async function previewTranslation(id){
 const o=offers.find(x=>x.id===id);if(!o||!snapshot)return;
 const token=previewStart('Перевод · '+o.products[0].name,'translation');previewStatus(token,'Перевожу текст каталога…');
 // Keep the source readable even if the translation service is temporarily unavailable.
 $('kd-preview-source').textContent=o.products.flatMap(p=>[[p.brand,p.name].filter(Boolean).join(' '),p.description,...p.category]).concat(o.deals.flatMap(d=>[...d.conditions.flatMap(c=>[c.loyalty,c.text]),d.description,d.unit])).filter(Boolean).join('\n');
 try{const r=await req('translate',{}, {snapshot,offer:id});if(token!==previewVersion||!$('kd-preview').open)return;$('kd-preview-source').textContent=r.original;$('kd-preview-translation').textContent=r.translation||'Нет текста для перевода.';previewStatus(token,'');}
 catch(e){if(token===previewVersion&&$('kd-preview').open){$('kd-preview-text-details').open=true;previewStatus(token,e.message,true);}}
}
$('kd-preview-close').onclick=()=>$('kd-preview').close();
$('kd-preview').addEventListener('close',()=>{++previewVersion;const i=$('kd-preview-image');i.onload=null;i.onerror=null;i.removeAttribute('src');});
$('kd-preview').addEventListener('click',e=>{if(e.target===$('kd-preview')){const b=e.target.getBoundingClientRect();if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom)e.target.close();}});
$('kd-preview-zoom').onclick=()=>{const enlarged=$('kd-preview-scroller').classList.toggle('kd-zoom-large');$('kd-preview-zoom').textContent=enlarged?'Уместить':'Увеличить';};
$('catalogs').addEventListener('click',e=>{
 const button=e.target.closest?.('button');if(!button)return;
 if(button.dataset.kdZoom){const title=button.querySelector('img')?.alt||'Изображение';const t=previewStart(title,'image');previewImage(t,button.dataset.kdZoom,title);
  if(button.dataset.kdPreviewOffer)return resolveOriginalPage(t,button.dataset.kdPreviewOffer);
  // A brochure cover has no selected offer/page, so do not mislabel it as a full page.
  originalLink(t,button.dataset.kdZoom,'Открыть обложку ↗');
 }
 else if(button.dataset.kdPage){return previewPage(button.dataset.kdOffer,+button.dataset.kdPage);}
 else if(button.dataset.kdTranslate){return previewTranslation(button.dataset.kdTranslate);}
});
function renderOffers(){const q=normalize($('kd-search').value),phaseFilter=$('kd-offer-phase').value,kind=$('kd-offer-kind').value,sort=$('kd-sort').value;
 let list=offers.filter(o=>(!q||normalize(o.products.map(p=>[p.brand,p.name,p.description,...p.category,...(links.get(p.key)||[]),p.gtin].join(' ')).join(' ')).includes(q))&&(phaseFilter==='all'||phase(o)===phaseFilter)&&(kind==='all'||kind==='card'&&o.deals.some(d=>!!loyaltyName(d))||kind==='discount'&&discount(o)!==null||kind==='matched'&&o.products.some(p=>p.gtin||links.has(p.key))||kind==='suggested'&&o.products.some(p=>suggestions.has(p.key))||kind==='purchased'&&o.products.some(p=>purchaseMatches(p).length)));
 if(sort==='discount')list.sort((a,b)=>(discount(b)??-1)-(discount(a)??-1));if(sort==='price')list.sort((a,b)=>(price(a,'SALES_PRICE')??Infinity)-(price(b,'SALES_PRICE')??Infinity));if(sort==='name')list.sort((a,b)=>a.products[0].name.localeCompare(b.products[0].name));
 const pages=Math.max(1,Math.ceil(list.length/SIZE));page=Math.max(0,Math.min(page,pages-1));$('kd-offer-count').textContent=`${list.length} из ${offers.length} предложений · ${offers.reduce((n,o)=>n+o.products.length,0)} вариантов`;
 $('kd-offers').innerHTML=list.slice(page*SIZE,page*SIZE+SIZE).map(o=>`<div class="kd-offer-card">${img(o.image||o.products.find(p=>p.image)?.image,o.products[0].name,o.id)}<div class="kd-card-main">${o.products.map((p,i)=>{const codes=[...new Set([...(p.gtin?[p.gtin]:[]),...(links.get(p.key)||[])])];const matches=purchaseMatches(p);return `<div class="kd-variant"><b>${h([p.brand,p.name].filter(Boolean).join(' '))}</b><div class="muted small">${h(p.description)}</div>${p.category.length?`<div class="muted small">${h(p.category.at(-1))}</div>`:''}${matches.length?`<div class="small offer-good">Возможная покупка: ${h(matches.map(x=>x.name).join(', '))}</div>`:''}<div class="toolbar kd-inline">${codes.map(code=>`<button class="text-btn" data-compare="${h(code)}">${h(code)} · сравнить</button>`).join('')}<button class="text-btn" data-match="${h(o.id)}" data-pos="${i}">${codes.length?'Управлять EAN':suggestions.has(p.key)?'Кандидаты EAN ('+suggestions.get(p.key).length+')':'Найти EAN'}</button></div></div>`;}).join('')}<div class="muted small">Стр. ${h(o.pages.join(', '))} · ${o.profiles.map(p=>day(p.start)+' – '+day(p.end)).join('; ')}</div><div class="kd-offer-actions">${[...new Set(o.pages)].map(n=>`<button type="button" class="secondary" data-kd-page="${n}" data-kd-offer="${h(o.id)}">Страница каталога ${n}</button>`).join('')}<button type="button" class="secondary" data-kd-translate="${h(o.id)}">Перевести на русский</button></div></div><div class="kd-prices">${pricesHtml(o)}</div></div>`).join('')||'<p class="muted">Нет предложений по этим фильтрам.</p>';
 for(const b of $('kd-offers').querySelectorAll('[data-match]'))b.onclick=()=>openMatch(b.dataset.match,+b.dataset.pos);for(const b of $('kd-offers').querySelectorAll('[data-compare]'))b.onclick=()=>compare(b.dataset.compare);$('kd-prev').disabled=page===0;$('kd-next').disabled=page>=pages-1;$('kd-page').textContent=`${page+1} / ${pages}`;}
async function compare(code){const host=$('kd-compare-result');$('kd-compare').hidden=false;host.textContent='Загрузка…';try{const r=await req('compare',{gtin:code,region});host.innerHTML=`<p>GTIN ${h(code)} · только подтверждённые вручную связи, не проверка наличия товара. Условия и варианты могут отличаться.</p>`+r.rows.map(x=>`<div class="kd-offer-card"><div class="kd-card-main"><b>${h(x.catalog.retailer)}</b><div>${h(x.offer.products.map(p=>p.name).join(' / '))}</div><div class="muted small">${x.offer.profiles.map(p=>day(p.start)+' – '+day(p.end)).join('; ')} · стр. ${x.offer.page}</div></div><div class="kd-prices">${pricesHtml(x.offer)}</div></div>`).join('')+(!r.rows.length?'<p class="muted">Нет подтверждённых совпадений.</p>':'')+(r.truncated?'<p class="muted">Первые 200 предложений.</p>':'');}catch(e){host.textContent=e.message;}$('kd-compare').scrollIntoView?.({block:'start'});}
function candidateParams(){return {snapshot,offer:candidateContext.id,position:candidateContext.position};}
function showCandidates(){const p=candidateContext.product;candidateRows.sort((a,b)=>candidateScore(p,b)-candidateScore(p,a));const codes=links.get(p.key)||new Set();$('kd-match-result').innerHTML=[...codes].map(c=>`<div class="kd-candidate"><b>${h(c)}</b><button class="secondary" data-unlink="${h(c)}">Отменить связь</button></div>`).join('')+candidateRows.map((r,i)=>`<div class="kd-candidate"><div><b>${h(r.name)}</b><div class="small">${h([r.brand,r.quantity,r.gtin,r.source].filter(Boolean).join(' · '))}</div></div><button class="secondary" data-confirm="${i}">Подтвердить</button></div>`).join('')+(!candidateRows.length?'<p class="muted">Автоматических кандидатов нет. Можно выполнить поиск в Open Food Facts или ввести код с упаковки.</p>':'');for(const b of $('kd-match-result').querySelectorAll('[data-confirm]'))b.onclick=()=>confirmCode(candidateRows[+b.dataset.confirm].gtin);for(const b of $('kd-match-result').querySelectorAll('[data-unlink]'))b.onclick=()=>confirmCode(b.dataset.unlink,true);}
async function openMatch(id,position){const o=offers.find(x=>x.id===id),p=o?.products[position];if(!p)return;candidateContext={id,position,product:p};candidateRows=suggestions.get(p.key)?.slice()||[];$('kd-match-title').textContent=[p.brand,p.name].filter(Boolean).join(' ');$('kd-match-info').textContent=p.description;$('kd-match-result').textContent='Поиск в локальном справочнике…';$('kd-ean').value='';$('kd-match').hidden=false;const context=candidateContext;try{const r=await req('candidates',candidateParams());if(candidateContext===context){candidateRows=r.rows;showCandidates();}}catch(e){if(candidateContext===context)$('kd-match-result').textContent=e.message;}$('kd-match').scrollIntoView?.({block:'start'});}
async function confirmCode(code,remove=false){if(!candidateContext)return;if(!remove&&!window.confirm('Подтвердить этот штрихкод именно для указанного варианта товара? Проверь вкус, вес и упаковку.'))return;const p=candidateContext.product;try{const r=await req(remove?'unconfirm':'confirm',{}, {...candidateParams(),gtin:code});if(!links.has(p.key))links.set(p.key,new Set());if(remove)links.get(p.key).delete(r.gtin);else links.get(p.key).add(r.gtin);if(!links.get(p.key).size)links.delete(p.key);showCandidates();renderOffers();}catch(e){$('kd-match-result').textContent=e.message;}}
$('kd-off-search').onclick=async()=>{if(!candidateContext)return;const context=candidateContext;const b=$('kd-off-search');b.disabled=true;try{const r=await req('off',{},candidateParams());if(candidateContext===context){candidateRows.push(...r.rows.filter(x=>!candidateRows.some(y=>y.gtin===x.gtin)));showCandidates();}}catch(e){$('kd-match-result').textContent=e.message;}finally{b.disabled=false;}};
$('kd-ean-confirm').onclick=()=>confirmCode($('kd-ean').value.trim());$('kd-match-close').onclick=()=>{$('kd-match').hidden=true;candidateContext=null;};$('kd-compare-close').onclick=()=>{$('kd-compare').hidden=true;};
$('kd-region-load').onclick=()=>run(async()=>{region=currentRegion().key;selected.clear();$('kd-detail').hidden=true;$('kd-match').hidden=true;$('kd-compare').hidden=true;await loadList();});$('kd-discover').onclick=()=>run(async()=>{const r=currentRegion();region=r.key;selected.clear();$('kd-detail').hidden=true;$('kd-match').hidden=true;$('kd-compare').hidden=true;const x=await req('discover',{},r);msg(`Найдено ${x.brochures} каталогов.`);await loadList();});
$('kd-import-all').onclick=()=>run(async()=>{const list=rows.filter(r=>selected.has(r.retailer)&&!r.snapshot&&Date.parse(r.end)>=Date.now());let i=0;for(const r of list){msg(`Импорт ${++i} / ${list.length}: ${r.retailer}…`);await new Promise(resolve=>setTimeout(resolve,3000));await importOne(r.id);await loadList();}msg(list.length?`Импорт завершён: ${list.length} каталогов.`:'У выбранных сетей нет новых каталогов.');});
$('kd-auto').onclick=()=>run(async()=>{await req('auto',{},cfg.enabled?{enabled:false}:{enabled:true,region,retailers:[...selected]});msg(cfg.enabled?'Автосбор выключен.':'Автосбор включён. Один запрос каждые 6 часов; новые каталоги постепенно добавляются.');});
$('kd-analyze').onclick=()=>run(async()=>{if(!snapshot)throw Error('Сначала открой каталог.');suggestions=new Map();let cursor=0,checked=0;do{const r=await req('suggestions',{snapshot,after:cursor});for(const candidate of r.rows){if(!suggestions.has(candidate.product_key))suggestions.set(candidate.product_key,[]);suggestions.get(candidate.product_key).push(candidate);}checked+=r.checked;cursor=r.next;$('kd-analyze-result').textContent=`Проверено ${checked}, кандидаты найдены для ${suggestions.size}.`;}while(cursor!==null);renderOffers();$('kd-analyze-result').textContent=`${suggestions.size} из ${checked} уникальных описаний имеют кандидатов в справочнике. Это не подтверждённые EAN.`;});
$('kd-csv-import').onclick=()=>run(async()=>{const file=$('kd-csv').files?.[0];if(!file||file.size>30*1024*1024)throw Error('Выбери CSV до 30 МБ.');const list=parseCSV(await file.text());let imported=0,skipped=0;for(let i=0;i<list.length;i+=400){const r=await req('reference',{}, {rows:list.slice(i,i+400)});imported+=r.imported;skipped+=r.skipped;msg(`Справочник: ${Math.min(i+400,list.length)} / ${list.length}.`);}msg(`Принято ${imported} записей, пропущено ${skipped} некорректных. Это кандидаты, а не подтверждённые связи.`);});
$('kd-retailer').onchange=renderCatalogs;$('kd-catalog-phase').onchange=renderCatalogs;$('kd-snapshot').onchange=()=>run(()=>loadOffers($('kd-snapshot').value));for(const id of ['kd-search','kd-offer-phase','kd-offer-kind','kd-sort'])$(id).addEventListener(id==='kd-search'?'input':'change',()=>{page=0;renderOffers();});$('kd-prev').onclick=()=>{page--;renderOffers();};$('kd-next').onclick=()=>{page++;renderOffers();};
window.addEventListener('retailomnix:catalogs-open',async()=>{if(!initialized){initialized=true;await run(async()=>{await status();if(cfg.region){region=cfg.region;const [lat,lng]=region.split(',');$('kd-lat').value=lat;$('kd-lng').value=lng;selected=new Set(cfg.retailers||[]);}await loadList();});}try{const records=await RetailCloud.records();const map=new Map();for(const r of records)for(const i of r.items||[])if(i.kind==='product'&&i.name){const n=normalize(i.name);if(n.length>3)map.set(n,{name:i.name,normalized:n});}prefs=[...map.values()];if(snapshot)renderOffers();}catch{} });
})(globalThis);
