"use strict";
const $ = id => document.getElementById(id);
let data = null, page = "overview", rp = 0, pp = 0, viewSerial=0, database=null;
const pageSize = 30;
const cloud = globalThis.RetailCloud || null;
let householdAccounts=[];
const selectedAccount=()=>$("budget-account")?.value||"";
const scoped=all=>all.filter(r=>(!selectedAccount()||r.receipt.account_id===selectedAccount())&&(!$("retailer-filter")?.value||$("retailer-filter").value===(r.receipt.retailer||"lidl")));
async function syncAccountOptions(){
  if(!cloud)return;
  householdAccounts=await cloud.accounts();
  for(const [id,allLabel] of [["budget-account","Все аккаунты"],["import-account",null]]){
    const select=$(id);if(!select)continue;
    const previous=select.value;
    select.replaceChildren(...(allLabel?[new Option(allLabel,"")]:[]),...householdAccounts.map(a=>new Option(a.label,a.id)));
    if([...select.options].some(o=>o.value===previous))select.value=previous;
  }
}
const fmt = new Intl.NumberFormat("ru-RU", {style:"currency",currency:"EUR"});
const money = v => v === null || v === undefined ? "—" : fmt.format(v/100);
const num = v => new Intl.NumberFormat("ru-RU").format(v ?? 0);
const esc = v => String(v ?? "—").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const date = v => v ? String(v).slice(0,16).replace("T"," ") : "—";
const unit = v => ({"piece":"шт.","kg":"кг","unknown":"ед."}[v] || "ед.");
const pill = s => s==="ok" ? '<span class="pill">Проверен</span>' : '<span class="pill review">Проверка</span>';
const blank = t => '<div class="empty">'+esc(t)+'</div>';
function toast(t,error=false){$("toast").hidden=false;$("toast").textContent=t;$("toast").className=error?"error":"";}
function clearToast(){$("toast").hidden=true;}
// IndexedDB persists across reloads and GitHub Pages updates, but not across devices.
const DB_NAME="retailomnix-lidl-local-v1";
function openDatabase(){
  return new Promise((resolve,reject)=>{
    if(!window.indexedDB){reject(Error("IndexedDB недоступна в этом браузере."));return;}
    const r=indexedDB.open(DB_NAME,1);
    r.onupgradeneeded=()=>{if(!r.result.objectStoreNames.contains("receipts"))r.result.createObjectStore("receipts",{keyPath:"receipt.receipt_id"});};
    r.onsuccess=()=>{r.result.onversionchange=()=>r.result.close();resolve(r.result);};
    r.onerror=()=>reject(Error("Не удалось открыть локальную базу. Проверь настройки браузера."));
    r.onblocked=()=>reject(Error("Закрой другие вкладки RetailOmnix и обнови страницу."));
  });
}
async function db(){if(!database)database=openDatabase().catch(e=>{database=null;throw e;});return database;}
async function records(){
  if(cloud)return cloud.records();
  const connection=await db();
  return new Promise((resolve,reject)=>{const tx=connection.transaction("receipts","readonly"),r=tx.objectStore("receipts").getAll();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(Error("Не удалось прочитать локальную базу."));});
}
async function putRecords(list){
  if(!list.length)return;
  if(cloud)return cloud.putRecords(list);
  const connection=await db();
  return new Promise((resolve,reject)=>{const tx=connection.transaction("receipts","readwrite");tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(Error("Не удалось сохранить чеки. Возможно, мало места в браузере."));const s=tx.objectStore("receipts");for(const r of list)s.put(r);});
}
async function removeAll(){
  if(cloud)throw Error("Удаление облачной базы отключено.");
  const connection=await db();
  return new Promise((resolve,reject)=>{const tx=connection.transaction("receipts","readwrite");tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(Error("Не удалось очистить базу."));tx.objectStore("receipts").clear();});
}
async function api(path){
  // The same analytics engine runs locally in both modes.
  const [route,query=""]=path.split("?"),q=new URLSearchParams(query),all=await records();
  if(route==="/api/dashboard")return RetailEngine.dashboard(scoped(all),q.get("start"),q.get("end"));
  if(route==="/api/receipt"){const r=all.find(x=>x.receipt.receipt_id===q.get("id"));if(!r)throw Error("Чек не найден.");return RetailEngine.withStore(r);}
  if(route==="/api/history")return RetailEngine.history(scoped(all),q.get("art"),q.get("name"),q.get("unit"),q.get("start"),q.get("end"));
  throw Error("Неизвестный локальный запрос.");
}
async function updateStorage(){
  if(cloud){try{$("storage-status").textContent="Cloudflare D1 · "+num((await records()).length)+" чеков. Доступны с других устройств после входа.";}catch(e){$("storage-status").textContent=e.message;}return;}
  try{const kept=await navigator.storage?.persisted?.();const estimate=await navigator.storage?.estimate?.();$("storage-status").textContent=(kept?"Постоянное хранение разрешено.":"Браузер может удалить данные при очистке или нехватке места.")+(estimate?.usage!=null?" Использовано origin: "+(estimate.usage/1048576).toFixed(1)+" МБ.":"");}catch{$("storage-status").textContent="Рекомендуется регулярно сохранять резервные копии.";}
}
function download(name,text,media){
  const u=URL.createObjectURL(new Blob([text],{type:media}));
  const a=document.createElement("a");a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),1000);
}
function setPage(p){page=p;const names={overview:"Обзор",receipts:"Чеки",products:"Товары и цены",offers:"Акции Lidl",catalogs:"Каталоги магазинов",sync:"Импорт и копии"};$("page-title").textContent=names[p];for(const el of document.querySelectorAll(".page"))el.hidden=el.id!==p;for(const el of document.querySelectorAll("[data-page]"))el.classList.toggle("active",el.dataset.page===p);$("filters").hidden=p==="sync"||p==="offers"||p==="catalogs";$("sync-top").hidden=p==="sync"||p==="offers"||p==="catalogs";if(data)render();if(p==="offers")window.dispatchEvent(new Event("retailomnix:offers-open"));if(p==="catalogs")window.dispatchEvent(new Event("retailomnix:catalogs-open"));}
for(const el of document.querySelectorAll("[data-page],[data-go]"))el.onclick=()=>setPage(el.dataset.page||el.dataset.go);
$("sync-top").onclick=()=>setPage("sync");
function range(){return new URLSearchParams({start:$("start").value,end:$("end").value});}
async function refresh(){const serial=++viewSerial;if(cloud)cloud.invalidate();try{if(cloud)await syncAccountOptions();const result=await api("/api/dashboard?"+range());if(serial!==viewSerial)return;data=result;rp=pp=0;render();}catch(e){if(serial===viewSerial)toast(e.message,true);}}
if($("budget-account"))$("budget-account").onchange=()=>refresh();
if($("retailer-filter"))$("retailer-filter").onchange=()=>refresh();
$("apply").onclick=()=>{clearToast();refresh();};$("reset").onclick=()=>{$("start").value=$("end").value="";clearToast();refresh();};
function table(host,headers,records,handler){
  if(!records.length){host.innerHTML=blank("Пока нет данных для отображения.");return;}
  host.innerHTML='<table><thead><tr>'+headers.map(h=>'<th'+(h[1]?' class="num"':'')+'>'+esc(h[0])+'</th>').join("")+'</tr></thead><tbody>'+records.map((r,i)=>'<tr '+(handler?'data-action="'+i+'" tabindex="0" role="button"':'')+'>'+r.map((v,j)=>'<td'+(headers[j][1]?' class="num"':'')+'>'+v+'</td>').join("")+'</tr>').join("")+'</tbody></table>';
  if(handler){for(const tr of host.querySelectorAll("[data-action]")){const activate=()=>handler(Number(tr.dataset.action));tr.onclick=activate;tr.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();activate();}};}}
}
const receiptHeaders=[["Дата"],["Магазин"],...(cloud?[["Аккаунт"]]:[]),["Сумма",1],["Статус"]];
function receiptRows(list){return list.map(r=>[esc(date(r.purchased_at)),esc(r.store_label||r.store_name||"Lidl"),...(cloud?[esc(r.account_label||"Основной")]:[]),esc(money(r.total_cents)),pill(r.status)]);}
function metric(label,value,sub){return '<div class="metric"><div class="label">'+esc(label)+'</div><div class="value">'+esc(value)+'</div><div class="sub">'+esc(sub)+'</div></div>';}
function render(){
  const s=data.stats;
  $("metrics").innerHTML=metric("Всего потрачено",money(s.total_cents),num(s.receipts)+" чеков")+metric("Уникальные товары",num(s.unique_codes),num(s.variants)+" вариантов")+metric("Скидки",money(s.discount_cents),"По строкам скидок")+metric("Возврат Pfand",money(s.deposit_return_cents),"Возвращённый залог");
  if(cloud&&$("account-breakdown")){
    const host=$("account-breakdown");host.hidden=!!selectedAccount();
    if(!host.hidden){
      const totals=new Map(householdAccounts.map(a=>[a.id,{label:a.label,count:0,total:0}]));
      for(const r of data.receipts){const id=r.account_id||"main",v=totals.get(id)||{label:r.account_label||"Основной",count:0,total:0};v.count++;v.total+=r.total_cents;totals.set(id,v);}
      table($("account-breakdown-table"),[["Аккаунт"],["Чеков",1],["Расходы",1]],[...totals.values()].map(v=>[esc(v.label),num(v.count),esc(money(v.total))]));
    }
  }
  const max=Math.max(1,...data.months.map(m=>m.total_cents));
  $("chart").innerHTML=data.months.length?data.months.slice(-18).map(m=>'<div class="chart-row"><span>'+esc(m.month)+'</span><progress max="'+max+'" value="'+Math.max(0,m.total_cents)+'"></progress><span class="num">'+esc(money(m.total_cents))+'</span></div>').join(""):blank("После импорта здесь появятся расходы.");
  $("quality").innerHTML='<div class="quality-number">'+(s.receipts?Math.round(s.reconciled/s.receipts*100)+"%":"—")+'</div><p class="muted">Чеков успешно сверено</p><div class="quality-line"><span>Проверено</span><b>'+num(s.reconciled)+'</b></div><div class="quality-line"><span>Требуют проверки</span><b>'+num(s.review)+'</b></div><div class="quality-line"><span>Сумма абсолютных расхождений</span><b>'+esc(money(s.absolute_delta_cents))+'</b></div><div class="quality-line"><span>Строк покупок</span><b>'+num(s.lines)+'</b></div>';
  const recent=data.receipts.slice(0,6);table($("recent"),receiptHeaders,receiptRows(recent),i=>showReceipt(recent[i]));
  renderStoreFilter();renderReceipts();renderProducts();
}
function paginate(host,count,index,update){const pages=Math.max(1,Math.ceil(count/pageSize));host.innerHTML='<span>'+num(count)+' записей · '+(index+1)+' / '+pages+'</span><button class="secondary" '+(index===0?'disabled':'')+'>←</button><button class="secondary" '+(index+1>=pages?'disabled':'')+'>→</button>';const buttons=host.querySelectorAll("button");buttons[0].onclick=()=>update(index-1);buttons[1].onclick=()=>update(index+1);}
function renderStoreFilter(){
  const select=$("receipt-store"),selected=select.value;
  select.replaceChildren(new Option("Все магазины",""));
  for(const st of RetailEngine.stores(data.receipts))select.add(new Option(st.label+" · "+st.id,st.id));
  if([...select.options].some(o=>o.value===selected))select.value=selected;
}
function renderReceipts(){
  if(!data)return;
  const q=$("receipt-search").value.toLocaleLowerCase(),status=$("receipt-status").value,store=$("receipt-store").value;
  const list=data.receipts.filter(r=>(!status||r.status===status)&&(!store||r.store_id===store)&&(!q||[r.store_label,r.store_name,r.store_city,r.store_address,r.store_postal_code,r.store_id,r.purchased_at,r.account_label,money(r.total_cents)].join(" ").toLocaleLowerCase().includes(q)));
  rp=Math.max(0,Math.min(rp,Math.ceil(list.length/pageSize)-1));const current=list.slice(rp*pageSize,(rp+1)*pageSize);
  table($("receipt-table"),receiptHeaders,receiptRows(current),i=>showReceipt(current[i]));paginate($("receipt-pagination"),list.length,rp,n=>{rp=n;renderReceipts();});
}
function renderProducts(){
  if(!data)return;
  const q=$("product-search").value.toLocaleLowerCase(),order=$("product-sort").value;
  const list=data.products.filter(p=>!q||(p.name+" "+(p.art_id||"")+" "+(p.retailer||"lidl")).toLocaleLowerCase().includes(q));
  list.sort((a,b)=>order==="name"?a.name.localeCompare(b.name):order==="last"?(b.last_cents??-1)-(a.last_cents??-1):order==="receipts"?b.receipts-a.receipts:b.spent_cents-a.spent_cents);
  pp=Math.max(0,Math.min(pp,Math.ceil(list.length/pageSize)-1));const current=list.slice(pp*pageSize,(pp+1)*pageSize);
  table($("product-table"),[["Название"],["Артикул"],["Количество",1],["Чеков",1],["Последняя цена",1],["Мин. цена",1],["Потрачено",1]],current.map(p=>[(p.retailer==="edeka"?"":(globalThis.RetailOffers?.imageMarkup(p.art_id)||""))+esc(p.name),esc(p.retailer==="edeka"?"EDEKA · без артикула":p.art_id),esc(p.quantity+" "+unit(p.unit)),num(p.receipts),esc(money(p.last_cents)),esc(money(p.min_cents)),esc(money(p.spent_cents))]),i=>showProduct(current[i]));paginate($("product-pagination"),list.length,pp,n=>{pp=n;renderProducts();});
}
$("receipt-search").oninput=$("receipt-status").onchange=$("receipt-store").onchange=()=>{rp=0;renderReceipts();};
$("product-search").oninput=$("product-sort").onchange=()=>{pp=0;renderProducts();};
function openDetail(title){$("detail-title").textContent=title;$("detail-body").textContent="Загрузка…";if(!$("detail").open)$("detail").showModal();}
$("close-detail").onclick=()=>$("detail").close();
function summary(items){return '<div class="dialog-summary">'+items.map(([k,v])=>'<div class="muted">'+esc(k)+'<b>'+esc(v)+'</b></div>').join("")+'</div>';}
async function showReceipt(r){
  openDetail("Чек · "+date(r.purchased_at));
  try{
    const d=await api("/api/receipt?"+new URLSearchParams({id:r.receipt_id})),t=d.receipt;
    $("detail-body").innerHTML='<p class="muted">'+esc(t.store_label||t.store_name||"Lidl")+(t.store_id?' · '+esc(t.store_id):'')+' · '+esc(date(t.purchased_at))+(cloud?' · '+esc(t.account_label||'Основной'):'')+'</p>'+summary([["Итого",money(t.total_cents)],["Сумма строк",money(t.calculated_cents)],["Расхождение",money(t.delta_cents)]])+'<div id="detail-items" class="table-wrap"></div><h3 class="detail-sub">Скидки и корректировки</h3><div id="detail-adjust" class="table-wrap"></div>';
    table($("detail-items"),[["Товар"],["Количество",1],["Цена до",1],["Скидка",1],["Итого",1]],d.items.map(i=>[esc(i.name),esc(i.quantity+" "+unit(i.quantity_unit)),esc(money(i.unit_cents)),esc(money(i.discount_cents)),esc(money(i.net_cents))]));
    table($("detail-adjust"),[["Описание"],["Сумма",1],["Тип"]],d.adjustments.map(a=>[esc(a.description),esc(money(a.amount_cents)),esc(a.kind==="deposit_return"?"Возврат Pfand":a.kind==="discount"?"Скидка":"Корректировка")]));
    const warnings=JSON.parse(t.warnings||"[]");if(warnings.length){const div=document.createElement("div");div.className="warning-list";div.textContent=warnings.join(" · ");$("detail-body").append(div);}
  }catch(e){$("detail-body").textContent=e.message;}
}
function historyChart(history){
  const layout=RetailEngine.priceHistoryLayout(history,$("detail-body").clientWidth);
  if(!layout)return "";
  const {width,height,min,max,points}=layout;
  const priceLabels=max===min
    ? '<text class="chart-label" x="0" y="67">'+esc(money(max))+'</text>'
    : '<text class="chart-label" x="0" y="24">'+esc(money(max))+'</text><text class="chart-label" x="0" y="109">'+esc(money(min))+'</text>';
  const axis=points.map(p=>'<line class="chart-tick" x1="'+p.x+'" x2="'+p.x+'" y1="119" y2="124"/><text class="chart-date" x="'+p.x+'" y="140" text-anchor="middle">'+esc(p.label)+'</text>').join("");
  const markers=points.map(p=>'<circle class="chart-point" cx="'+p.x+'" cy="'+p.y+'" r="4"><title>'+esc(date(p.date)+' · '+money(p.price))+'</title></circle>').join("");
  return '<div class="history-scroll" role="region" aria-label="График истории цен, при необходимости прокрутите горизонтально" tabindex="0"><svg class="history-chart" width="'+width+'" height="'+height+'" viewBox="0 0 '+width+' '+height+'" role="img" aria-label="История фактических цен по датам покупок">'+priceLabels+'<line class="chart-axis" x1="'+points[0].x+'" x2="'+points.at(-1).x+'" y1="119" y2="119"/><polyline class="chart-line" points="'+points.map(p=>p.x+","+p.y).join(" ")+'"/>'+markers+axis+'</svg></div>';
}
async function showProduct(p){
  openDetail(p.name);
  try{
    const h=await api("/api/history?"+new URLSearchParams({art:p.product_key??p.art_id,name:p.name,unit:p.unit,start:$("start").value,end:$("end").value}));
    $("detail-body").innerHTML='<p class="muted">'+(p.retailer==='edeka'?'EDEKA · группировка по точному названию, артикул не передан':'Артикул '+esc(p.art_id))+' · '+esc(unit(p.unit))+'</p>'+summary([["Последняя цена",money(p.last_cents)],["Минимум",money(p.min_cents)],["Максимум",money(p.max_cents)],["Потрачено",money(p.spent_cents)]])+historyChart(h)+'<h3 class="detail-sub">История покупок</h3><div id="detail-history" class="table-wrap"></div>';
    if(globalThis.RetailOffers&&p.retailer!=="edeka")globalThis.RetailOffers.addProductHistory(p,$("detail-body"));
    table($("detail-history"),[["Дата"],["Магазин"],...(cloud?[["Аккаунт"]]:[]),["Количество",1],["Цена до",1],["Цена после",1],["Статус"]],h.map(i=>[esc(date(i.purchased_at)),esc(i.store_label||i.store_name||"Lidl"),...(cloud?[esc(i.account_label||"Основной")]:[]),esc(i.quantity),esc(money(i.unit_cents)),esc(money(i.net_unit_cents)),pill(i.status)]));
  }catch(e){$("detail-body").textContent=e.message;}
}
$("files").onchange=()=>{$("folder").value="";};
$("folder").onchange=()=>{$("files").value="";};
let busy=false;
$("import").onclick=async()=>{
  if(busy)return;
  const files=[...$("files").files,...$("folder").files].filter(f=>/\.json$/i.test(f.name));
  if(!files.length){$("import-result").textContent="Выбери JSON-файлы.";return;}
  busy=true;const btn=$("import");btn.disabled=true;$("clear").disabled=true;
  let saved=0,review=0,failed=0,duplicates=0,lastError="";
  const importAccount=$("import-account")?.value||"main";
  try{
    const known=new Set((await records()).map(r=>r.receipt.receipt_id));
    for(let i=0;i<files.length;i++){
      $("import-result").textContent="Импорт "+(i+1)+" / "+files.length;
      let list,owners;try{if(files[i].size>64*1024*1024)throw Error("Файл слишком большой (64 МБ).");const payload=JSON.parse((await files[i].text()).replace(/^\uFEFF/,""));list=RetailEngine.unpack(payload);owners=new Map(Array.isArray(payload?.receipt_accounts)?payload.receipt_accounts.filter(x=>Array.isArray(x)&&x.length===2):[]);}catch{failed++;continue;}
      const batch=[];for(const raw of list){try{
        const row=RetailEngine.parse(raw);
        if(cloud){
          const owner=owners.get(row.receipt.receipt_id)??importAccount;
          if(!householdAccounts.some(a=>a.id===owner))throw Error("В резервной копии есть неизвестный аккаунт. Владелец чека не изменён.");
          row.receipt.account_id=owner;
        }
        batch.push(row);
      }catch(e){failed++;lastError=e.message;}}
      const count=row=>{if(known.has(row.receipt.receipt_id))duplicates++;known.add(row.receipt.receipt_id);saved++;review+=row.receipt.status!=="ok"?1:0;};
      if(cloud){
        // Count only individually acknowledged writes. Failed receipts can be re-imported safely.
        for(let j=0;j<batch.length;j++){
          $("import-result").textContent="Импорт "+(i+1)+" / "+files.length+" · чек "+(j+1)+" / "+batch.length;
          try{await putRecords([batch[j]]);count(batch[j]);}catch(e){failed++;lastError=e.message;}
        }
      }else{
        // Commit each local file atomically.
        try{await putRecords(batch);}catch(e){lastError=e.message;failed+=batch.length;break;}
        for(const row of batch)count(row);
      }
    }
    $("import-result").textContent="Обработано: "+saved+" · обновлено существующих: "+duplicates+" · требуют проверки: "+review+" · ошибок: "+failed;
    if(lastError)toast("Не все чеки сохранены. "+lastError,true);
    else if(saved)toast(cloud?"Импорт завершён. База сохранена в Cloudflare D1.":"Импорт завершён. База сохранена в браузере.");
  }catch(e){$("import-result").textContent=e.message;toast(e.message,true);}
  finally{busy=false;btn.disabled=false;$("clear").disabled=false;$("files").value="";$("folder").value="";await refresh();await updateStorage();}
};
$("backup").onclick=async()=>{try{const all=await records();if(!all.length)throw Error("В базе пока нет чеков.");download("retailomnix-backup.json",JSON.stringify({receipts:all.map(r=>r.raw),...(cloud?{receipt_accounts:all.map(r=>[r.receipt.receipt_id,r.receipt.account_id||"main"])}:{})}),"application/json");}catch(e){toast(e.message,true);}};
$("export").onclick=async()=>{
  try{
    const {receipts:rs}=RetailEngine.dashboard(scoped(await records()),$("start").value,$("end").value);
    const cell=v=>{let s=String(v??"");if(/^[\s]*[=+@\-]/.test(s)&&!/^[-+]?\d+(?:[.,]\d+)?$/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';};
    const lines=[["date","store",...(cloud?["account"]:[]),"total_eur","status","difference_eur","store_id","store_name","store_city","store_address","store_postal_code"],...rs.map(r=>[r.purchased_at,r.store_label,...(cloud?[r.account_label||"Основной"]:[]),(r.total_cents/100).toFixed(2),r.status,(r.delta_cents/100).toFixed(2),r.store_id,r.store_name,r.store_city,r.store_address,r.store_postal_code])];
    download("receipts.csv","\ufeff"+lines.map(r=>r.map(cell).join(";")).join("\r\n"),"text/csv;charset=utf-8");
  }catch(e){toast(e.message,true);}
};
$("persist").onclick=async()=>{if(cloud)return;try{const granted=await navigator.storage?.persist?.();toast(granted?"Браузер разрешил постоянное хранение.":"Браузер не гарантирует хранение. Используй резервные копии.",!granted);await updateStorage();}catch(e){toast("Не удалось запросить постоянное хранение.",true);}};
$("clear").onclick=async()=>{if(cloud||busy||!confirm("Удалить все чеки из локальной базы этого браузера? Восстановить их можно только из резервной копии или исходных JSON."))return;try{await removeAll();toast("Локальная база очищена.");await refresh();await updateStorage();}catch(e){toast(e.message,true);}};
window.addEventListener("focus",()=>{if(!busy)refresh();});
window.addEventListener("retailomnix:receipts-updated",()=>{if(cloud&&!busy){refresh();updateStorage();}});
(async()=>{setPage("overview");await refresh();await updateStorage();})();

