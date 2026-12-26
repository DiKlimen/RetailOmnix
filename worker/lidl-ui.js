/* Private Lidl connection panel. Tokens and callback codes are never persisted by the browser. */
"use strict";
(()=>{
  const byId=id=>document.getElementById(id);
  const el=byId("lidl-status");
  if(!el)return;
  const messages={
    lidl_key_required:"В Cloudflare ещё не настроен секрет LIDL_TOKEN_KEY.",
    lidl_key_mismatch:"Ключ шифрования изменился. Восстанови первоначальный секрет или отключи подключение и войди заново.",
    lidl_callback_invalid:"Нужен полный callback URL из Chrome, включая code и state.",
    lidl_state_invalid:"Состояние входа не совпало или ссылка устарела. Начни вход заново.",
    lidl_reauth_required:"Lidl просит повторную авторизацию. Начни вход заново.",
    lidl_token_invalid:"Lidl не вернул ожидаемый токен.",
    lidl_access_denied:"Lidl отклонил запрос с облачного сервера (HTTP 403). Запросы остановлены.",
    lidl_rate_limited:"Lidl ограничил частоту запросов. Подожди перед следующей попыткой.",
    lidl_network_error:"Не удалось связаться с сервером Lidl. Повторных запросов не было.",
    lidl_upstream_error:"Lidl не принял запрос.",
    lidl_format_changed:"Формат ответа Lidl отличается от ожидаемого. Загрузка остановлена.",
    lidl_receipt_mismatch:"Ответ Lidl не совпал с запрошенным чеком. Загрузка остановлена.",
    lidl_busy:"Другая операция Lidl уже выполняется. Дождись завершения.",
    database_unavailable:"Облачная база недоступна.",
    invalid_origin:"Запрос вне адреса RetailOmnix отклонён."
  };
  let busy=false,lastState=null;
  function show(text,error=false){el.textContent=text;el.classList.toggle("error",error);}
  function summary(r){
    if(!r)return "";
    const tail=r.reason==="limit"?" Достигнут лимит новых чеков; нажми загрузку ещё раз для продолжения.":r.reason==="page_limit"?" Проверены первые 3 страницы списка.":r.reason==="repeated_list"?" Lidl повторил страницу; полнота списка не подтверждена.":"";
    return "Добавлено: "+r.loaded+" · уже есть: "+r.skipped+" · страниц: "+r.pages+"."+tail;
  }
  async function api(route,body){
    const opts={credentials:"same-origin",cache:"no-store",redirect:"manual"};
    if(body!==undefined){opts.method="POST";opts.headers={"content-type":"application/json"};opts.body=JSON.stringify(body);}
    let res;
    try{res=await fetch("/api/lidl/"+route,opts);}catch{throw Error("Не удалось связаться с RetailOmnix.");}
    if(res.type==="opaqueredirect"||res.status===401)throw Error("Сеанс доступа истёк. Обнови страницу.");
    if(!res.headers.get("content-type")?.includes("application/json"))throw Error("Сервер вернул неожиданный ответ. Обнови страницу.");
    const data=await res.json();
    if(!res.ok){
      const error=Error((messages[data.error]||"Ошибка синхронизации.")+
        (data.upstream_status&&data.upstream_status!==403&&data.upstream_status!==429?" HTTP "+data.upstream_status+".":"")+
        (data.retry_after?" Повтори не раньше чем через "+Math.ceil(data.retry_after/60)+" мин.":""));
      error.result=data.result;throw error;
    }return data;
  }
  function controls(){
    byId("lidl-start").disabled=busy||!lastState?.configured;
    byId("lidl-finish").disabled=busy;
    byId("lidl-sync").disabled=busy||!lastState?.connected||lastState.cooldown_until>Date.now();
    byId("lidl-disconnect").disabled=busy||!lastState?.configured;
    byId("lidl-disconnect").hidden=!lastState?.expires_at;
    byId("lidl-sync").hidden=!lastState?.connected;
    byId("lidl-start").textContent=lastState?.connected?"Повторить вход":"Подключить Lidl";
  }
  async function state({preserve=false}={}){
    try{
      lastState=await api("status");
      if(!preserve){
        if(!lastState.configured)show(messages.lidl_key_required,true);
        else if(lastState.connected)show("Lidl Plus подключён. "+(lastState.can_refresh?"Обновление токена поддерживается.":"После истечения токена потребуется повторный вход."));
        else show("Lidl Plus не подключён. Нажми «Подключить Lidl».");
      }
      const last=byId("lidl-last");
      last.textContent=lastState.last_sync_at?"Последняя проверка: "+new Date(lastState.last_sync_at).toLocaleString("ru-RU")+". "+summary(lastState.last_result)+(lastState.last_result?.status==="error"?" "+(messages[lastState.last_result.reason]||"Синхронизация остановлена."):""):"";
      if(lastState.cooldown_until>Date.now()){
        const delay=Math.max(0,lastState.cooldown_until-Date.now());
        if(!preserve)show("Запросы ограничены до "+new Date(lastState.cooldown_until).toLocaleTimeString("ru-RU")+".",true);
        setTimeout(controls,Math.min(delay+250,86400000));
      }
    }catch(e){if(!preserve)show(e.message,true);}
    controls();
  }
  async function action(fn){
    if(busy)return;
    busy=true;controls();
    try{await fn();}catch(e){show(e.message+(e.result?" "+summary(e.result):""),true);await state({preserve:true});}
    finally{busy=false;controls();}
  }
  byId("lidl-start").onclick=()=>action(async()=>{
    show("Создаём защищённую ссылку входа…");
    const result=await api("start",{});
    const url=new URL(result.url);
    if(url.origin!=="https://accounts.lidl.com"||url.pathname!=="/connect/authorize")throw Error("Неожиданный адрес входа Lidl.");
    byId("lidl-login-link").href=url.href;
    byId("lidl-callback").value="";
    byId("lidl-login-steps").hidden=false;
    show("Ссылка действительна 10 минут. Открой её и войди в аккаунт Lidl.");
  });
  byId("lidl-finish").onclick=()=>action(async()=>{
    const callback=byId("lidl-callback").value.trim();
    if(!callback)throw Error(messages.lidl_callback_invalid);
    byId("lidl-callback").value="";
    show("Проверяем код и подключаем Lidl…");
    await api("finish",{callback});
    byId("lidl-login-steps").hidden=true;
    byId("lidl-login-link").removeAttribute("href");
    await state();
    show("Lidl Plus подключён. Нажми «Загрузить новые чеки».");
  });
  byId("lidl-sync").onclick=()=>action(async()=>{
    show("Проверяем список чеков Lidl. Подожди…");
    try{const r=await api("sync",{});show("Проверка завершена. "+summary(r));}
    finally{window.dispatchEvent(new Event("retailomnix:receipts-updated"));await state({preserve:true});}
  });
  byId("lidl-disconnect").onclick=()=>action(async()=>{
    if(!confirm("Удалить сохранённое подключение Lidl? Чеки в D1 останутся."))return;
    await api("disconnect",{});
    byId("lidl-login-steps").hidden=true;byId("lidl-login-link").removeAttribute("href");byId("lidl-callback").value="";
    await state();
  });
  state();
})();
