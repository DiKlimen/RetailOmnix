import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const read = p => readFile(new URL(p, import.meta.url), "utf8");
const [html0, css, engine, app, cloud, lidlUI, offersUI, offersModel, offersCSS, catalogsUI, catalogsCSS, catalogsHTML, edekaUI] = await Promise.all([
  read("../docs/index.html"), read("../docs/style.css"), read("../docs/engine.js"),
  read("../docs/app.js"), read("./cloud.js"), read("./lidl-ui.js"), read("./offers-ui.js"), read("./offers-model.js"), read("./offers.css"), read("./catalogs-ui.js"), read("./catalogs.css"), read("./catalogs.html"), read("./edeka-ui.js")
]);
const key = s => createHash("sha256").update(s).digest("hex").slice(0,12);
function replaceOnce(s, a, b) {
  if (!s.includes(a) || s.indexOf(a) !== s.lastIndexOf(a)) throw Error("Cloud HTML anchor mismatch: " + a);
  return s.replace(a,b);
}
let html = replaceOnce(html0, "connect-src 'none'", "connect-src 'self'");
html = replaceOnce(html, "img-src 'self' data:;", "img-src 'self' data: https://static-coupons.lidlplus.com https://content-media.bonial.biz;");
html = replaceOnce(html, '</head>', `<link rel="stylesheet" href="./offers.css?v=${key(offersCSS)}"><link rel="stylesheet" href="./catalogs.css?v=${key(catalogsCSS)}"></head>`);
html = replaceOnce(html, `<script src="./app.js?v=${key(app)}" defer></script>`, `<script src="./cloud.js?v=${key(cloud)}" defer></script><script src="./app.js?v=${key(app)}" defer></script><script src="./lidl-ui.js?v=${key(lidlUI)}" defer></script><script src="./edeka-ui.js?v=${key(edekaUI)}" defer></script><script src="./offers-model.js?v=${key(offersModel)}" defer></script><script src="./offers-ui.js?v=${key(offersUI)}" defer></script><script src="./catalogs-ui.js?v=${key(catalogsUI)}" defer></script>`);
html = replaceOnce(html, "Локальная база · v0.2.3", "Облачная база · v0.7.1");
html = replaceOnce(html, '<div class="job"><b>Новые чеки</b><p>Для загрузки из аккаунта Lidl пока используй проверенный Python-тестер v5. Затем импортируй новые файлы сюда. GitHub Pages не запускает Python.</p></div>', `<div class="job"><h2>Подключение Lidl Plus</h2>
  <div class="toolbar"><label>Аккаунт <select id="lidl-account" aria-label="Аккаунт Lidl"><option value="main">Основной</option></select></label><button id="lidl-add" class="secondary" disabled>+ Добавить аккаунт</button><button id="lidl-rename" class="text-btn" disabled>Переименовать</button></div>
  <p id="lidl-status" role="status">Проверяем подключение…</p>
  <div class="toolbar"><button id="lidl-start" class="secondary" disabled>Подключить Lidl</button><button id="lidl-sync" class="primary" hidden disabled>Загрузить новые чеки</button><button id="lidl-sync-all" class="secondary" hidden disabled>Загрузить чеки всех аккаунтов</button><button id="lidl-disconnect" class="text-btn" hidden disabled>Отключить</button></div>
  <div id="lidl-login-steps" hidden><p><a id="lidl-login-link" href="#" target="_blank" rel="noopener noreferrer">Открыть официальный вход Lidl</a></p><p>Для другого аккаунта открой эту ссылку в приватном окне Chrome, чтобы не использовать сохранённый вход. Убедись, что авторизуешься именно в выбранном аккаунте.</p><p>В Chrome открой DevTools → Network, включи Keep log, затем выполни вход. В списке запросов найди callback и скопируй полный URL com.lidlplus.app://callback с code и state. Вставь его только в это поле.</p><label for="lidl-callback">Callback URL</label><input id="lidl-callback" type="password" autocomplete="off" spellcheck="false" placeholder="com.lidlplus.app://callback?…" /><button id="lidl-finish" class="secondary">Подключить аккаунт</button></div>
  <p id="lidl-last" class="muted small"></p>
  <div class="job"><h2>Автоматическая загрузка</h2><p id="lidl-auto-status" role="status">Проверяем расписание…</p>
  <button id="lidl-auto" class="secondary" disabled>Включить автозагрузку</button>
  <p class="muted small">Для выбранного аккаунта каждые 6 часов, даже при выключенном ПК. Проверяется первая доступная страница Lidl; до 3 новых чеков за запуск. При ошибке автоматические запросы прекращаются до ручного включения.</p></div>
  <p class="muted small">При ручной проверке — до 3 новых чеков за раз. Уже сохранённые ID пропускаются во всей семейной базе.</p></div>`);
html = replaceOnce(html, '<div class="import-picker">', '<div class="job" id="edeka-panel"><h2>Подключение EDEKA</h2><p id="edeka-status" role="status">Проверяем подключение…</p><div id="edeka-connect-fields" hidden><label>Владелец <select id="edeka-account"></select></label><p class="muted small">Используй только идентификатор ранее созданного тестового устройства с этого ПК (не IMEI своего телефона). Получить его можно в PowerShell командой: <code>(Get-Content "$env:LOCALAPPDATA\\RetailOmnix\\EdekaTester\\registration_attempt.json" | ConvertFrom-Json).test_registration_id</code>.</p><label for="edeka-device">ID тестового устройства</label><input id="edeka-device" inputmode="numeric" maxlength="15" autocomplete="off"><label><input type="checkbox" id="edeka-consent"> Мой аккаунт, мобильная оплата не подключена. Согласен на повторную регистрацию этого тестового устройства и зашифрованное хранение ключей в Cloudflare.</label><button id="edeka-start" class="secondary" disabled>Подключить EDEKA</button><div id="edeka-login" hidden><p><a id="edeka-login-link" target="_blank" rel="noopener noreferrer">Открыть официальный вход EDEKA</a></p><p>До входа открой F12 → Network, включи Keep log. Скопируй полный edeka://main/auth/redirect из Request URL или заголовка Location, вставь только в поле ниже. Не отправляй код в чат.</p><input id="edeka-callback" type="password" autocomplete="off" spellcheck="false" aria-label="Callback URL EDEKA"><button id="edeka-finish" class="primary">Завершить подключение</button></div></div><div class="toolbar" id="edeka-controls" hidden><button id="edeka-sync" class="primary">Загрузить новые чеки</button><button id="edeka-auto" class="secondary">Включить автозагрузку</button><button id="edeka-disconnect" class="text-btn">Отключить</button></div><p id="edeka-last" class="muted small"></p><div class="toolbar"><button id="edeka-diagnostic" class="secondary">Проверить доступ из Cloudflare</button></div><p id="edeka-diagnostic-result" class="muted small" role="status"></p><p class="muted small">Каждые 6 часов после ручной проверки. Без операций оплаты. Ключи потенциально разрешают оплату — не подключай мобильную оплату, пока активна интеграция. При отказе API или ошибке автозагрузка выключается. Названия товаров из EDEKA группируются без артикула.</p></div><div class="import-picker">');
html = replaceOnce(html, '<button data-page="sync" class="nav">', '<button data-page="offers" class="nav"><span>%</span> Акции Lidl</button><button data-page="catalogs" class="nav"><span>▤</span> Каталоги магазинов</button><button data-page="sync" class="nav">');
html = replaceOnce(html, '  <section id="sync" class="page" hidden>', `  <section id="offers" class="page" hidden>
    <div class="panel">
      <div class="section-head"><div><h2>Предложения Lidl</h2><p class="muted">Сопоставление с покупками по точному артикулу · независимый каталог</p></div></div>
      <div class="offers-controls"><label>Филиал<select id="offer-store" aria-label="Филиал"></select></label><button id="offer-sync" class="primary" disabled>Загрузить акции</button></div>
      <div class="offers-status"><div class="toolbar"><button id="offer-auto" class="secondary" disabled>Включить автосбор для филиала</button><span id="offer-auto-status" class="muted"></span></div>
      <p class="muted small">Одна проверка выбранного филиала в день. При ошибке автоматические запросы прекращаются. Токен Lidl Plus для каталога не нужен.</p>
      <p id="offer-last" class="muted"></p><p id="offer-message" role="status"></p></div>
      <div class="offer-tabs" role="group" aria-label="Период действия акций">
        <button type="button" class="offer-tab active" data-offer-phase="active" aria-pressed="true">Текущие <span id="offer-active-count" class="offer-tab-count">0</span></button>
        <button type="button" class="offer-tab" data-offer-phase="future" aria-pressed="false">Предстоящие <span id="offer-future-count" class="offer-tab-count">0</span></button>
        <button type="button" class="offer-tab" data-offer-phase="expired" aria-pressed="false">Архив <span id="offer-archive-count" class="offer-tab-count">—</span></button>
      </div>
      <div class="metrics offer-metrics" id="offer-metrics"></div>
      <div id="offer-history-controls" class="toolbar offers-history-toolbar" hidden><label for="offer-snapshot">История каталога</label><select id="offer-snapshot"><option value="">Все завершённые предложения</option></select><button id="offer-more-snapshots" class="secondary" hidden>Ещё даты</button></div>
      <p id="offer-capture" class="muted small"></p>
      <div class="toolbar offers-controls"><input id="offer-search" placeholder="Название, бренд или артикул" aria-label="Поиск акций"><select id="offer-filter" aria-label="Фильтр по покупкам"><option value="all">Все предложения</option><option value="mine">Уже покупали</option><option value="frequent">Частые покупки (от 3 чеков)</option><option value="cheaper">Цена ниже последней покупки</option></select></div>
      <div id="offer-table" class="table-wrap"></div><div id="offer-pagination" class="pagination"></div><button id="offer-more-archive" class="secondary" hidden>Загрузить ещё архив</button>
      <p class="muted small">Фото и цены из API Lidl, не подтверждение конкретной разновидности упаковки. Зачёркнутая цена — значение Lidl, не обязательно обычная цена. Сравнение с последней оплаченной ценой — ориентир для одиночных предложений с совпадающими единицами (проверенные чеки). Учитывай размер упаковки и условия акции.</p>
    </div>
  </section>
  <section id="sync" class="page" hidden>`);
html = replaceOnce(html, '  <section id="sync" class="page" hidden>', catalogsHTML + '  <section id="sync" class="page" hidden>');
html = replaceOnce(html, '<div id="filters" class="filterbar">', '<div id="filters" class="filterbar"><label>Аккаунт <select id="budget-account" aria-label="Аккаунт для аналитики"><option value="">Все аккаунты</option></select></label>');
html = replaceOnce(html, '<div class="metrics" id="metrics"></div>', '<div class="metrics" id="metrics"></div><section class="panel" id="account-breakdown" hidden><h2>Расходы по аккаунтам</h2><div id="account-breakdown-table" class="table-wrap"></div></section>');
html = replaceOnce(html, '<div class="import-picker">', '<div class="import-picker"><label>Владелец импортируемых чеков <select id="import-account"><option value="main">Основной</option></select></label>');
html = replaceOnce(html, 'ЛИЧНАЯ АНАЛИТИКА', 'СЕМЕЙНЫЙ БЮДЖЕТ');
html = replaceOnce(html, "Импортируй копию на другом устройстве или после очистки браузера.", "Копия позволяет восстановить историю. Облачные чеки доступны на других устройствах после входа.");
html = replaceOnce(html, '<button id="persist" class="text-btn">', '<button id="persist" class="text-btn" hidden disabled>');
html = replaceOnce(html, "Чеки остаются в IndexedDB этого браузера. Приложение не отправляет их в сеть. Доступа по паролю и автоматической синхронизации между устройствами в этой версии нет. Не используй общий браузерный профиль.", "Чеки хранятся в Cloudflare D1 и доступны после входа через Cloudflare Access. Не публикуй исходные чеки и токены на GitHub.");
html = replaceOnce(html, '<section class="panel"><h2>Управление базой</h2>', '<section class="panel" hidden><h2>Управление базой</h2>');
html = replaceOnce(html, "RetailOmnix · Данные хранятся в этом браузере", "RetailOmnix · Облачная база D1");
const assets = {
  "/": { body:html, type:"text/html; charset=utf-8" },
  "/index.html": { body:html, type:"text/html; charset=utf-8" },
  "/style.css": { body:css, type:"text/css; charset=utf-8" },
  "/engine.js": { body:engine, type:"text/javascript; charset=utf-8" },
  "/cloud.js": { body:cloud, type:"text/javascript; charset=utf-8" },
  "/catalogs.css": { body:catalogsCSS, type:"text/css; charset=utf-8" },
  "/catalogs-ui.js": { body:catalogsUI, type:"text/javascript; charset=utf-8" },
  "/offers.css": { body:offersCSS, type:"text/css; charset=utf-8" },
  "/offers-model.js": { body:offersModel, type:"text/javascript; charset=utf-8" },
  "/offers-ui.js": { body:offersUI, type:"text/javascript; charset=utf-8" },
  "/edeka-ui.js": { body:edekaUI, type:"text/javascript; charset=utf-8" },
  "/lidl-ui.js": { body:lidlUI, type:"text/javascript; charset=utf-8" },
  "/app.js": { body:app, type:"text/javascript; charset=utf-8" }
};
await writeFile(fileURLToPath(new URL("./generated-assets.mjs", import.meta.url)),
  "// Generated from public UI sources; no personal data.\nexport default " + JSON.stringify(assets) + ";\n");
console.log("Prepared protected Worker UI assets.");

