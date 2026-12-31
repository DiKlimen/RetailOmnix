"use strict";
(() => {
  const $=id=>document.getElementById(id);
  if(!$("edeka-panel"))return;
  let cfg=null,busy=false;
  const messages={
    edeka_key_missing:"Добавь EDEKA_TOKEN_KEY в Secret Cloudflare Workers.",
    edeka_key_mismatch:"Ключ шифрования изменён. Подключение недоступно.",
    edeka_consent_required:"Выбери владельца, введи 15 цифр ID тестового устройства и подтверди условия.",
    edeka_state_invalid:"Ссылка устарела или state не совпадает. Начни новый вход.",
    edeka_callback_invalid:"Нужен полный edeka://main/auth/redirect с code и state.",
    edeka_registration_already_attempted:"Для этого тестового устройства облачная регистрация уже запускалась. Не повторяй запрос; проверь результат.",
    edeka_network_error:"Ошибка соединения с EDEKA. Не повторяй регистрацию.",
    edeka_access_denied:"Сервер EDEKA отклонил запрос. Остановка без обхода.",
    edeka_rate_limited:"EDEKA ограничила частоту. Автозагрузка остановлена.",
    edeka_reauth_required:"Ключи EDEKA больше не принимаются сервером.",
    edeka_format_changed:"Формат ответа EDEKA изменился или чек требует ручной проверки. Запрос остановлен.",
    edeka_manual_check_required:"Сначала успешно загрузи чеки вручную.",
    edeka_owner_conflict:"Чек уже сохранён за другим владельцем.",
    edeka_busy:"Уже выполняется другая операция."
  };
  async function req(path,data){const options={credentials:"same-origin",cache:"no-store",redirect:"manual"};if(data!==undefined)Object.assign(options,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(data)});const res=await fetch("/api/edeka/"+path,options);if(res.type==="opaqueredirect"||!res.headers.get("content-type")?.includes("application/json"))throw Error("Обнови страницу и войди снова.");const v=await res.json();if(!res.ok)throw Error(messages[v.error]||("Ошибка EDEKA: "+(v.error||res.status))+(v.upstream_status?" (HTTP "+v.upstream_status+")":""));return v;}
  async function status(){
    cfg=await req("status");const s=$("edeka-status");
    s.textContent=!cfg.key_configured?"Настрой Secret EDEKA_TOKEN_KEY в Cloudflare.":cfg.connected?(cfg.blocked_reason?messages[cfg.blocked_reason]||"Подключение остановлено.":"EDEKA подключена.") :cfg.registration_blocked?"Регистрация остановлена с неопределённым результатом; не повторяй запрос.":"EDEKA ещё не подключена.";
    $("edeka-connect-fields").hidden=!cfg.key_configured||cfg.connected||cfg.registration_blocked;
    $("edeka-controls").hidden=!cfg.connected;
    $("edeka-start").disabled=busy||!cfg.key_configured||cfg.registration_blocked;
    $("edeka-sync").disabled=busy||!!cfg.blocked_reason;
    $("edeka-auto").disabled=busy||!!cfg.blocked_reason||(!cfg.auto_enabled&&(cfg.last_result?.status!=="done"||cfg.last_result?.source!=="manual"));
    $("edeka-auto").textContent=cfg.auto_enabled?"Выключить автозагрузку":"Включить автозагрузку";
    $("edeka-disconnect").disabled=busy;$("edeka-diagnostic").disabled=busy;
    if(cfg.last_result){const r=cfg.last_result;$("edeka-last").textContent=r.status==="done"?"Последняя загрузка: "+r.loaded+" новых, "+r.skipped+" уже в базе."+(r.more_possible?" Возможны ещё чеки.":""):(messages[r.reason]||"Загрузка остановлена.")}else $("edeka-last").textContent="";
    if(!cfg.connected&&cfg.key_configured){const sel=$("edeka-account"),prev=sel.value;const accounts=await RetailCloud.accounts();sel.replaceChildren(...accounts.map(a=>new Option(a.label,a.id)));if(accounts.some(a=>a.id===prev))sel.value=prev;}
  }
  async function run(fn){if(busy)return;busy=true;for(const id of ["edeka-start","edeka-finish","edeka-sync","edeka-auto","edeka-disconnect","edeka-diagnostic"])$(id).disabled=true;
    let error="";try{await fn();}catch(e){error=e.message;}finally{busy=false;$("edeka-finish").disabled=false;try{await status();}catch(e){error=error||e.message;}if(error)$("edeka-last").textContent=error;}}
  $("edeka-start").onclick=()=>run(async()=>{
    const r=await req("start",{account:$("edeka-account").value,device_id:$("edeka-device").value.trim(),consent:$("edeka-consent").checked});
    const url=new URL(r.url);if(url.origin!=="https://login.edeka")throw Error("Неожиданная ссылка авторизации.");
    $("edeka-login-link").href=url.href;$("edeka-login").hidden=false;$("edeka-callback").value="";
  });
  $("edeka-finish").onclick=()=>run(async()=>{
    const cb=$("edeka-callback").value;$("edeka-callback").value="";
    await req("finish",{callback:cb});$("edeka-login").hidden=true;$("edeka-device").value="";$("edeka-consent").checked=false;
  });
  $("edeka-diagnostic").onclick=()=>run(async()=>{
    const r=await req("diagnostic",{}),out=$("edeka-diagnostic-result");
    out.textContent=(r.cached?"Сохранённая проверка: ":"Проверка из Cloudflare: ")+(r.status===null?"нет HTTP-ответа":"HTTP "+r.status)+", сервер: "+r.server+", тип: "+r.content_type+", challenge: "+(r.challenge?"да":"нет")+(r.metadata_matches===null?"":", OAuth metadata: "+(r.metadata_matches?"совпадает":"не совпадает"))+". Только публичные данные; вход и регистрация не выполнялись.";
  });
  $("edeka-sync").onclick=()=>run(async()=>{await req("sync",{});window.dispatchEvent(new Event("retailomnix:receipts-updated"));});
  $("edeka-auto").onclick=()=>run(async()=>{await req("auto",{enabled:!cfg.auto_enabled});});
  $("edeka-disconnect").onclick=()=>{if(confirm("Удалить сохранённые ключи EDEKA? Чеки сохранятся, но устройство на сервере EDEKA не отзывается автоматически."))run(async()=>{await req("disconnect",{});$("edeka-login").hidden=true;});};
  status().catch(e=>{$("edeka-status").textContent=e.message;});
})();
