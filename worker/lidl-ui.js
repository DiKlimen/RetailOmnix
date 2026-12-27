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
    lidl_auto_refresh_required:"Для фоновой загрузки нужен действующий refresh token. Подключи Lidl заново.",
    lidl_auto_check_required:"Сначала выполни успешную ручную проверку чеков.",
    lidl_auto_interrupted:"Предыдущий автоматический запуск был прерван. Проверь вручную и включи автозагрузку заново.",
    lidl_auto_invalid:"Не удалось сохранить настройку автозагрузки.",
    lidl_account_invalid:"Аккаунт не найден.",
    lidl_account_already_connected:"Этот Lidl Plus уже подключён под другим именем. Используй приватное окно для входа в другой аккаунт.",
    lidl_account_mismatch:"Это другой аккаунт Lidl. Для новой учётной записи используй «Добавить аккаунт».",
    lidl_account_name_invalid:"Укажи название от 1 до 48 символов.",
    lidl_account_name_duplicate:"Аккаунт с таким названием уже есть.",
    lidl_account_limit:"Можно добавить до пяти аккаунтов.", 
    lidl_busy:"Другая операция Lidl уже выполняется. Дождись завершения.",
    database_unavailable:"Облачная база недоступна.",
    invalid_origin:"Запрос вне адреса RetailOmnix отклонён."
  };
  let busy=false,lastState=null,account="main",accounts=[];
  const selected=()=>accounts.find(a=>a.id===account)?.label||"Основной";
  function hideLogin(){byId("lidl-login-steps").hidden=true;byId("lidl-login-link").removeAttribute("href");byId("lidl-callback").value="";}
  async function loadAccounts(){
    accounts=(await api("accounts")).accounts;
    if(!accounts.some(a=>a.id===account))account=accounts[0]?.id||"main";
    const select=byId("lidl-account");
    select.replaceChildren(...accounts.map(a=>new Option(a.label,a.id)));select.value=account;
  }
  function show(text,error=false){el.textContent=text;el.classList.toggle("error",error);}
  function summary(r){
    if(!r)return "";
    const tail=r.reason==="limit"?" Достигнут лимит новых чеков; нажми загрузку ещё раз для продолжения.":r.reason==="page_limit"?" Проверены первые 3 страницы списка.":r.reason==="first_page"?" Проверена первая доступная страница.":r.reason==="repeated_list"?" Lidl повторил страницу; полнота списка не подтверждена.":"";
    return "Добавлено: "+r.loaded+" · уже есть: "+r.skipped+" · страниц: "+r.pages+"."+tail;
  }
  async function api(route,body,id=account){
    const opts={credentials:"same-origin",cache:"no-store",redirect:"manual"};
    if(body!==undefined){opts.method="POST";opts.headers={"content-type":"application/json"};opts.body=JSON.stringify(body);}
    let res;
    try{res=await fetch("/api/lidl/"+route+"?"+new URLSearchParams({account:id}),opts);}catch{throw Error("Не удалось связаться с RetailOmnix.");}
    if(res.type==="opaqueredirect"||res.status===401)throw Error("Сеанс доступа истёк. Обнови страницу.");
    if(!res.headers.get("content-type")?.includes("application/json"))throw Error("Сервер вернул неожиданный ответ. Обнови страницу.");
    const data=await res.json();
    if(!res.ok){
      const error=Error((messages[data.error]||"Ошибка синхронизации.")+
        (data.upstream_status&&data.upstream_status!==403&&data.upstream_status!==429?" HTTP "+data.upstream_status+".":"")+
        (data.retry_after?" Повтори не раньше чем через "+Math.ceil(data.retry_after/60)+" мин.":""));
      error.result=data.result;error.code=data.error;throw error;
    }return data;
  }
  function autoControls(){
    const available=!!lastState?.configured, enabled=!!lastState?.auto_enabled;
    const button=byId("lidl-auto"), status=byId("lidl-auto-status");
    button.textContent=enabled?"Выключить автозагрузку":"Включить автозагрузку";
    button.disabled=busy||!available||(!enabled&&(!lastState?.connected||!lastState?.can_refresh||lastState?.cooldown_until>Date.now()||lastState?.last_result?.status!=="done"));
    status.textContent=!available?"Сначала настрой подключение Lidl.":enabled
      ?"Включена. Следующая проверка — около "+new Date(lastState.next_auto_at).toLocaleString("ru-RU")+"."
      :lastState?.auto_paused_reason?"Приостановлена: "+(messages[lastState.auto_paused_reason]||"Выполни ручную проверку.")
      :!lastState?.connected?"Выключена. Сначала подключи Lidl."
      :!lastState?.can_refresh?"Выключена. Lidl не выдал refresh token."
      :lastState?.last_result?.status!=="done"?"Выключена. Сначала проверь чеки вручную."
      :"Выключена.";
  }
  function controls(){
    byId("lidl-account").disabled=busy;
    byId("lidl-add").disabled=busy||!lastState?.configured||accounts.length>=5;
    byId("lidl-rename").disabled=busy||!lastState?.configured;
    byId("lidl-start").disabled=busy||!lastState?.configured;
    byId("lidl-finish").disabled=busy;
    byId("lidl-sync").disabled=busy||!lastState?.connected||lastState.cooldown_until>Date.now();
    byId("lidl-disconnect").disabled=busy||!lastState?.configured;
    byId("lidl-disconnect").hidden=!lastState?.expires_at;
    byId("lidl-sync").hidden=!lastState?.connected;
    byId("lidl-sync-all").hidden=accounts.length<2;
    byId("lidl-sync-all").disabled=busy||!lastState?.configured||lastState?.cooldown_until>Date.now();
    byId("lidl-start").textContent=lastState?.connected?"Повторить вход":"Подключить Lidl";
    autoControls();
  }
  async function state({preserve=false}={}){
    try{
      lastState=await api("status");
      if(!preserve){
        if(!lastState.configured)show(messages.lidl_key_required,true);
        else if(lastState.connected)show(selected()+": Lidl Plus подключён. "+(lastState.can_refresh?"Обновление токена поддерживается.":"После истечения токена потребуется повторный вход."));
        else show(selected()+": Lidl Plus не подключён. Нажми «Подключить Lidl».");
      }
      const last=byId("lidl-last");
      last.textContent=lastState.last_sync_at?"Последняя проверка ("+(lastState.last_result?.source==="auto"?"автоматически":"вручную")+"): "+new Date(lastState.last_sync_at).toLocaleString("ru-RU")+". "+summary(lastState.last_result)+(lastState.last_result?.status==="error"?" "+(messages[lastState.last_result.reason]||"Синхронизация остановлена."):""):"";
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
  byId("lidl-account").onchange=()=>action(async()=>{
    account=byId("lidl-account").value;lastState=null;hideLogin();await state();
  });
  byId("lidl-add").onclick=()=>action(async()=>{
    const label=prompt("Имя нового аккаунта Lidl, например имя члена семьи:");if(label===null)return;
    const added=await api("add",{label});account=added.id;lastState=null;hideLogin();await loadAccounts();await state();
    window.dispatchEvent(new Event("retailomnix:receipts-updated"));
  });
  byId("lidl-rename").onclick=()=>action(async()=>{
    const label=prompt("Название аккаунта:",selected());if(label===null)return;
    await api("rename",{label});await loadAccounts();await state();
    window.dispatchEvent(new Event("retailomnix:receipts-updated"));
  });
  byId("lidl-start").onclick=()=>action(async()=>{
    show("Создаём защищённую ссылку входа…");
    const result=await api("start",{});
    const url=new URL(result.url);
    if(url.origin!=="https://accounts.lidl.com"||url.pathname!=="/connect/authorize")throw Error("Неожиданный адрес входа Lidl.");
    byId("lidl-login-link").href=url.href;
    byId("lidl-callback").value="";
    byId("lidl-login-steps").hidden=false;
    show("Ссылка действительна 10 минут. Войди именно в аккаунт «"+selected()+"».");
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
    show(selected()+": Lidl Plus подключён. Нажми «Загрузить новые чеки».");
  });
  byId("lidl-sync").onclick=()=>action(async()=>{
    show("Проверяем список чеков Lidl. Подожди…");
    try{const r=await api("sync",{});show("Проверка завершена. "+summary(r));}
    finally{window.dispatchEvent(new Event("retailomnix:receipts-updated"));await state({preserve:true});}
  });
  byId("lidl-sync-all").onclick=()=>action(async()=>{
    const reports=[];let failed=false;
    try{
      for(const a of accounts){
        show("Проверяем чеки: "+a.label+"…");
        try{
          const info=await api("status",undefined,a.id);
          if(!info.connected){reports.push(a.label+": не подключён");continue;}
          if(info.cooldown_until>Date.now()){reports.push(a.label+": действует пауза запросов");failed=true;break;}
          const result=await api("sync",{},a.id);
          reports.push(a.label+": "+summary(result));
        }catch(e){reports.push(a.label+": "+e.message+(e.result?" "+summary(e.result):""));failed=true;if(["lidl_rate_limited","lidl_access_denied","lidl_busy"].includes(e.code))break;}
      }
      show(reports.join(" | "),failed);
    }finally{window.dispatchEvent(new Event("retailomnix:receipts-updated"));await state({preserve:true});}
  });
  byId("lidl-auto").onclick=()=>action(async()=>{
    const enabled=!lastState?.auto_enabled;
    await api("auto",{enabled});
    await state({preserve:true});
    show(enabled?"Автоматическая загрузка включена (каждые 6 часов).":"Автоматическая загрузка выключена.");
  });
  byId("lidl-disconnect").onclick=()=>action(async()=>{
    if(!confirm("Отключить Lidl для аккаунта «"+selected()+"»? Его чеки в D1 останутся."))return;
    await api("disconnect",{});
    byId("lidl-login-steps").hidden=true;byId("lidl-login-link").removeAttribute("href");byId("lidl-callback").value="";
    await state();
  });
  document.addEventListener("visibilitychange",async()=>{
    if(document.visibilityState!=="visible"||busy)return;
    const previous=lastState?.last_sync_at;
    await state({preserve:true});
    if(previous!==lastState?.last_sync_at&&lastState?.last_result?.source==="auto"){
      window.dispatchEvent(new Event("retailomnix:receipts-updated"));
    }
  });
  action(async()=>{await loadAccounts();await state();});
})();
