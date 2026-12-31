/* Cloud-only storage adapter. Loaded before app.js, after engine.js. */
"use strict";
globalThis.RetailCloud = (() => {
  let cached = null;
  const invalidate = () => { cached = null; };
  async function request(path, options = {}) {
    let result;
    try {
      result = await fetch(path, { ...options, credentials:"same-origin", cache:"no-store", redirect:"manual" });
    } catch { throw Error("Не удалось связаться с облачной базой. Проверь интернет."); }
    if (result.type === "opaqueredirect" || result.status === 401 || result.status === 403)
      throw Error("Сеанс доступа истёк. Обнови страницу и войди снова.");
    const json = result.headers.get("content-type")?.includes("application/json");
    if (!json) throw Error("Сервер не вернул данные JSON. Обнови страницу или проверь статус Worker.");
    const data = await result.json();
    if (!result.ok) {
      const messages = {
        receipt_too_large:"Чек слишком большой для облачной базы (до 1 МБ).",
        invalid_receipt:"Некорректный исходный JSON чека.",
        database_unavailable:"Облачная база временно недоступна.",
        invalid_cursor:"Ошибка постраничной загрузки.",
        lidl_account_invalid:"Аккаунт не найден.",
        receipt_owner_conflict:"Этот чек уже сохранён за другим аккаунтом; владелец не изменён."
      };
      throw Error(messages[data.error] || "Облачное хранилище: ошибка HTTP " + result.status + ".");
    }
    return data;
  }
  async function load() {
    const all = [];
    let cursor = "";
    do {
      const { receipts, owners, next } = await request("/api/receipts?" + new URLSearchParams({ after:cursor, scope:"all" }));
      if (!Array.isArray(receipts) || (next !== null && (typeof next !== "string" || !next || next === cursor)))
        throw Error("Неожиданный формат ответа облачной базы.");
      if(owners!==undefined&&(!Array.isArray(owners)||owners.length!==receipts.length))throw Error("Неожиданный формат владельцев чеков.");
      receipts.forEach((raw,i)=>{
        const record=RetailEngine.parse(JSON.parse(raw));
        const owner=owners?.[i]||{id:"main",label:"Основной"};
        record.receipt.account_id=owner.id;record.receipt.account_label=owner.label;
        all.push(record);
      });
      cursor = next;
    } while (cursor !== null);
    return all;
  }
  function records() {
    if (!cached) {
      const promise = load();
      cached = promise;
      promise.catch(() => { if (cached === promise) invalidate(); });
    }
    return cached;
  }
  async function putRecords(list) {
    for (const row of list) {
      await request("/api/receipts"+(row.receipt.account_id?"?"+new URLSearchParams({account:row.receipt.account_id}):""), {
        method:"POST", headers:{"content-type":"application/json"},
        body:JSON.stringify(row.raw)
      });
      invalidate();
    }
  }
  async function accounts(){return (await request("/api/lidl/accounts")).accounts;}
  return { records, putRecords, invalidate, accounts };
})();

