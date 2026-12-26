"use strict";
const $ = id => document.getElementById(id);
let csrf = "", data = null, page = "overview", rp = 0, pp = 0, jobTimer = null, previousJob = "idle", viewSerial=0;
const pageSize = 30;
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
async function api(path, {method="GET", body, auth=true}={}){
  const headers={};
  if(method!=="GET") {headers["Content-Type"]="application/json";headers["X-Retail-Client"]="1";if(csrf)headers["X-CSRF-Token"]=csrf;}
  const res=await fetch(path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),credentials:"same-origin",cache:"no-store"});
  let result;try{result=await res.json();}catch{result={detail:"Сервер не ответил корректно."};}
  if(!res.ok){
    if(res.status===401 && auth){showLogin();throw new Error("Сессия истекла. Войди снова.");}
    throw new Error(typeof result.detail==="string"?result.detail:"Ошибка запроса.");
  }
  return result;
}
function showLogin(){csrf="";data=null;viewSerial++;clearInterval(jobTimer);jobTimer=null;$("app-view").hidden=true;$("login-view").hidden=false;$("detail").close();$("callback").value="";$("oauth-link").hidden=true;$("oauth-link").removeAttribute("href");$("login-error").textContent="";}
function showApp(){ $("login-view").hidden=true;$("app-view").hidden=false;setPage("overview");refresh();if(!jobTimer)jobTimer=setInterval(checkJob,2000);checkJob();}
$("login-form").addEventListener("submit",async e=>{e.preventDefault();const button=e.submitter;button.disabled=true;$("login-error").textContent="";try{const result=await api("/api/login",{method:"POST",body:{password:$("password").value},auth:false});csrf=result.csrf;$("password").value="";showApp();}catch(err){$("login-error").textContent=err.message;}finally{button.disabled=false;}});
$("logout").onclick=async()=>{try{await api("/api/logout",{method:"POST"});}catch{}showLogin();};
function setPage(p){page=p;const names={overview:"Обзор",receipts:"Чеки",products:"Товары и цены",sync:"Синхронизация"};$("page-title").textContent=names[p];for(const el of document.querySelectorAll(".page"))el.hidden=el.id!==p;for(const el of document.querySelectorAll("[data-page]"))el.classList.toggle("active",el.dataset.page===p);$("filters").hidden=p==="sync";$("sync-top").hidden=p==="sync";if(data)render();}
for(const el of document.querySelectorAll("[data-page],[data-go]"))el.onclick=()=>setPage(el.dataset.page||el.dataset.go);
$("sync-top").onclick=()=>setPage("sync");
function range(){return new URLSearchParams({start:$("start").value,end:$("end").value});}
async function refresh(){const serial=++viewSerial;try{const result=await api("/api/dashboard?"+range());if(serial!==viewSerial)return;data=result;rp=pp=0;render();}catch(e){if(serial===viewSerial)toast(e.message,true);}}
$("apply").onclick=()=>{clearToast();refresh();};$("reset").onclick=()=>{$("start").value=$("end").value="";clearToast();refresh();};
function table(host,headers,records,handler){
  if(!records.length){host.innerHTML=blank("Пока нет данных для отображения.");return;}
  host.innerHTML='<table><thead><tr>'+headers.map(h=>'<th'+(h[1]?' class="num"':'')+'>'+esc(h[0])+'</th>').join("")+'</tr></thead><tbody>'+records.map((r,i)=>'<tr '+(handler?'data-action="'+i+'" tabindex="0" role="button"':'')+'>'+r.map((v,j)=>'<td'+(headers[j][1]?' class="num"':'')+'>'+v+'</td>').join("")+'</tr>').join("")+'</tbody></table>';
  if(handler){for(const tr of host.querySelectorAll("[data-action]")){const activate=()=>handler(Number(tr.dataset.action));tr.onclick=activate;tr.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();activate();}};}}
}
const receiptHeaders=[["Дата"],["Магазин"],["Сумма",1],["Статус"]];
function receiptRows(list){return list.map(r=>[esc(date(r.purchased_at)),esc(r.store_name||"Lidl"),esc(money(r.total_cents)),pill(r.status)]);}
function metric(label,value,sub){return '<div class="metric"><div class="label">'+esc(label)+'</div><div class="value">'+esc(value)+'</div><div class="sub">'+esc(sub)+'</div></div>';}
function render(){
  const s=data.stats;
  $("metrics").innerHTML=metric("Всего потрачено",money(s.total_cents),num(s.receipts)+" чеков")+metric("Уникальные товары",num(s.unique_codes),num(s.variants)+" вариантов")+metric("Скидки",money(s.discount_cents),"По строкам скидок")+metric("Возврат Pfand",money(s.deposit_return_cents),"Возвращённый залог");
  const max=Math.max(1,...data.months.map(m=>m.total_cents));
  $("chart").innerHTML=data.months.length?data.months.slice(-18).map(m=>'<div class="chart-row"><span>'+esc(m.month)+'</span><progress max="'+max+'" value="'+Math.max(0,m.total_cents)+'"></progress><span class="num">'+esc(money(m.total_cents))+'</span></div>').join(""):blank("После импорта или синхронизации здесь появятся расходы.");
  $("quality").innerHTML='<div class="quality-number">'+(s.receipts?Math.round(s.reconciled/s.receipts*100)+"%":"—")+'</div><p class="muted">Чеков успешно сверено</p><div class="quality-line"><span>Проверено</span><b>'+num(s.reconciled)+'</b></div><div class="quality-line"><span>Требуют проверки</span><b>'+num(s.review)+'</b></div><div class="quality-line"><span>Сумма абсолютных расхождений</span><b>'+esc(money(s.absolute_delta_cents))+'</b></div><div class="quality-line"><span>Строк покупок</span><b>'+num(s.lines)+'</b></div>';
  const recent=data.receipts.slice(0,6);table($("recent"),receiptHeaders,receiptRows(recent),i=>showReceipt(recent[i]));
  renderReceipts();renderProducts();
}
function paginate(host,count,index,update){const pages=Math.max(1,Math.ceil(count/pageSize));host.innerHTML='<span>'+num(count)+' записей · '+(index+1)+' / '+pages+'</span><button class="secondary" '+(index===0?'disabled':'')+'>←</button><button class="secondary" '+(index+1>=pages?'disabled':'')+'>→</button>';const buttons=host.querySelectorAll("button");buttons[0].onclick=()=>update(index-1);buttons[1].onclick=()=>update(index+1);}
function renderReceipts(){
  if(!data)return;
  const q=$("receipt-search").value.toLocaleLowerCase(),status=$("receipt-status").value;
  const list=data.receipts.filter(r=>(!status||r.status===status)&&(!q||((r.store_name||"")+" "+r.purchased_at+" "+money(r.total_cents)).toLocaleLowerCase().includes(q)));
  rp=Math.max(0,Math.min(rp,Math.ceil(list.length/pageSize)-1));const current=list.slice(rp*pageSize,(rp+1)*pageSize);
  table($("receipt-table"),receiptHeaders,receiptRows(current),i=>showReceipt(current[i]));paginate($("receipt-pagination"),list.length,rp,n=>{rp=n;renderReceipts();});
}
function renderProducts(){
  if(!data)return;
  const q=$("product-search").value.toLocaleLowerCase(),order=$("product-sort").value;
  const list=data.products.filter(p=>!q||(p.name+" "+p.art_id).toLocaleLowerCase().includes(q));
  list.sort((a,b)=>order==="name"?a.name.localeCompare(b.name):order==="last"?(b.last_cents??-1)-(a.last_cents??-1):order==="receipts"?b.receipts-a.receipts:b.spent_cents-a.spent_cents);
  pp=Math.max(0,Math.min(pp,Math.ceil(list.length/pageSize)-1));const current=list.slice(pp*pageSize,(pp+1)*pageSize);
  table($("product-table"),[["Название"],["Артикул"],["Количество",1],["Чеков",1],["Последняя цена",1],["Мин. цена",1],["Потрачено",1]],current.map(p=>[esc(p.name),esc(p.art_id),esc(p.quantity+" "+unit(p.unit)),num(p.receipts),esc(money(p.last_cents)),esc(money(p.min_cents)),esc(money(p.spent_cents))]),i=>showProduct(current[i]));paginate($("product-pagination"),list.length,pp,n=>{pp=n;renderProducts();});
}
$("receipt-search").oninput=$("receipt-status").onchange=()=>{rp=0;renderReceipts();};
$("product-search").oninput=$("product-sort").onchange=()=>{pp=0;renderProducts();};
function openDetail(title){$("detail-title").textContent=title;$("detail-body").textContent="Загрузка…";if(!$("detail").open)$("detail").showModal();}
$("close-detail").onclick=()=>$("detail").close();
function summary(items){return '<div class="dialog-summary">'+items.map(([k,v])=>'<div class="muted">'+esc(k)+'<b>'+esc(v)+'</b></div>').join("")+'</div>';}
async function showReceipt(r){
  openDetail("Чек · "+date(r.purchased_at));
  try{
    const d=await api("/api/receipt?"+new URLSearchParams({id:r.receipt_id})),t=d.receipt;
    $("detail-body").innerHTML='<p class="muted">'+esc(t.store_name||"Lidl")+' · '+esc(date(t.purchased_at))+'</p>'+summary([["Итого",money(t.total_cents)],["Сумма строк",money(t.calculated_cents)],["Расхождение",money(t.delta_cents)]])+'<div id="detail-items" class="table-wrap"></div><h3 class="detail-sub">Скидки и корректировки</h3><div id="detail-adjust" class="table-wrap"></div>';
    table($("detail-items"),[["Товар"],["Количество",1],["Цена до",1],["Скидка",1],["Итого",1]],d.items.map(i=>[esc(i.name),esc(i.quantity+" "+unit(i.quantity_unit)),esc(money(i.unit_cents)),esc(money(i.discount_cents)),esc(money(i.net_cents))]));
    table($("detail-adjust"),[["Описание"],["Сумма",1],["Тип"]],d.adjustments.map(a=>[esc(a.description),esc(money(a.amount_cents)),esc(a.kind==="deposit_return"?"Возврат Pfand":a.kind==="discount"?"Скидка":"Корректировка")]));
    const warnings=JSON.parse(t.warnings||"[]");if(warnings.length){const div=document.createElement("div");div.className="warning-list";div.textContent=warnings.join(" · ");$("detail-body").append(div);}
  }catch(e){$("detail-body").textContent=e.message;}
}
function historyChart(history){
  const prices=history.filter(h=>h.status==="ok"&&h.net_unit_cents!=null);
  if(!prices.length)return "";
  const min=Math.min(...prices.map(h=>h.net_unit_cents)),max=Math.max(...prices.map(h=>h.net_unit_cents));
  const span=Math.max(1,max-min),points=prices.map((h,i)=>[54+(prices.length===1?260:i/(prices.length-1)*520),20+(max-h.net_unit_cents)/span*85]);
  return '<svg class="history-chart" viewBox="0 0 640 145" role="img" aria-label="История фактических цен"><text class="chart-label" x="0" y="23">'+esc(money(max))+'</text><text class="chart-label" x="0" y="108">'+esc(money(min))+'</text><polyline class="chart-line" points="'+points.map(p=>p.join(",")).join(" ")+'"/>'+points.map(p=>'<circle class="chart-point" cx="'+p[0]+'" cy="'+p[1]+'" r="4"/>').join("")+'<text class="chart-label" x="54" y="135">'+esc(date(prices[0].purchased_at).slice(0,10))+'</text><text class="chart-label" x="574" y="135" text-anchor="end">'+esc(date(prices.at(-1).purchased_at).slice(0,10))+'</text></svg>';
}
async function showProduct(p){
  openDetail(p.name);
  try{
    const h=await api("/api/history?"+new URLSearchParams({art:p.art_id,name:p.name,unit:p.unit,start:$("start").value,end:$("end").value}));
    $("detail-body").innerHTML='<p class="muted">Артикул '+esc(p.art_id)+' · '+esc(unit(p.unit))+'</p>'+summary([["Последняя цена",money(p.last_cents)],["Минимум",money(p.min_cents)],["Максимум",money(p.max_cents)],["Потрачено",money(p.spent_cents)]])+historyChart(h)+'<h3 class="detail-sub">История покупок</h3><div id="detail-history" class="table-wrap"></div>';
    table($("detail-history"),[["Дата"],["Магазин"],["Количество",1],["Цена до",1],["Цена после",1],["Статус"]],h.map(i=>[esc(date(i.purchased_at)),esc(i.store_name||"Lidl"),esc(i.quantity),esc(money(i.unit_cents)),esc(money(i.net_unit_cents)),pill(i.status)]));
  }catch(e){$("detail-body").textContent=e.message;}
}
$("oauth-start").onclick=async()=>{const btn=$("oauth-start");btn.disabled=true;clearToast();try{const r=await api("/api/lidl/start",{method:"POST"});const url=new URL(r.url);if(url.protocol!=="https:"||url.hostname!=="accounts.lidl.com")throw new Error("Некорректная ссылка авторизации.");$("oauth-link").href=url.href;$("oauth-link").hidden=false;$("callback").value="";toast("Ссылка готова. Открой её ниже, когда включишь Keep log.");}catch(e){toast(e.message,true);}finally{btn.disabled=false;}};
$("oauth-finish").onclick=async()=>{const btn=$("oauth-finish");btn.disabled=true;clearToast();try{await api("/api/lidl/finish",{method:"POST",body:{callback:$("callback").value,start:$("sync-start").value,end:$("sync-end").value,limit:Number($("sync-limit").value),pause:Number($("sync-pause").value)}});$("callback").value="";$("oauth-link").removeAttribute("href");$("oauth-link").hidden=true;previousJob="running";await checkJob();}catch(e){$("callback").value="";toast(e.message,true);btn.disabled=false;}};
async function checkJob(){if(!csrf)return;try{const j=await api("/api/job");$("job").textContent=j.status==="idle"?"Нет активной синхронизации.":j.message+" · Новых: "+j.loaded+" · Уже в базе: "+j.skipped;$("oauth-finish").disabled=$("oauth-start").disabled=j.status==="running";if(previousJob==="running"&&j.status!=="running"){toast(j.message,j.status==="error");refresh();}previousJob=j.status;}catch{}}
$("import").onclick=async()=>{const btn=$("import");const files=Array.from($("files").files);if(!files.length){$("import-result").textContent="Выбери JSON-файлы.";return;}btn.disabled=true;let saved=0,review=0,failed=0;for(let i=0;i<files.length;i++){try{$("import-result").textContent="Импорт "+(i+1)+" / "+files.length;if(files[i].size>20*1024*1024)throw new Error("Слишком большой файл.");const result=await api("/api/import",{method:"POST",body:JSON.parse(await files[i].text())});saved+=result.saved;review+=result.review;failed+=result.failed;}catch(e){failed++;$("import-result").textContent=e.message;if(!csrf)break;}}$("import-result").textContent="Обработано: "+saved+" · требуют проверки: "+review+" · ошибок: "+failed;btn.disabled=false;$("files").value="";refresh();};
(async()=>{try{const r=await api("/api/session",{auth:false});csrf=r.csrf;showApp();}catch{showLogin();}})();
