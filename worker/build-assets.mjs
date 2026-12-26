import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const read = p => readFile(new URL(p, import.meta.url), "utf8");
const [html0, css, engine, app, cloud, lidlUI] = await Promise.all([
  read("../docs/index.html"), read("../docs/style.css"), read("../docs/engine.js"),
  read("../docs/app.js"), read("./cloud.js"), read("./lidl-ui.js")
]);
const key = s => createHash("sha256").update(s).digest("hex").slice(0,12);
function replaceOnce(s, a, b) {
  if (!s.includes(a) || s.indexOf(a) !== s.lastIndexOf(a)) throw Error("Cloud HTML anchor mismatch: " + a);
  return s.replace(a,b);
}
let html = replaceOnce(html0, "connect-src 'none'", "connect-src 'self'");
html = replaceOnce(html, `<script src="./app.js?v=${key(app)}" defer></script>`, `<script src="./cloud.js?v=${key(cloud)}" defer></script><script src="./app.js?v=${key(app)}" defer></script><script src="./lidl-ui.js?v=${key(lidlUI)}" defer></script>`);
html = replaceOnce(html, "Локальная база · v0.2.3", "Облачная база · v0.3.2");
html = replaceOnce(html, '<div class="job"><b>Новые чеки</b><p>Для загрузки из аккаунта Lidl пока используй проверенный Python-тестер v5. Затем импортируй новые файлы сюда. GitHub Pages не запускает Python.</p></div>', `<div class="job"><h2>Подключение Lidl Plus</h2><p id="lidl-status" role="status">Проверяем подключение…</p>
  <div class="toolbar"><button id="lidl-start" class="secondary" disabled>Подключить Lidl</button><button id="lidl-sync" class="primary" hidden disabled>Загрузить новые чеки</button><button id="lidl-disconnect" class="text-btn" hidden disabled>Отключить</button></div>
  <div id="lidl-login-steps" hidden><p><a id="lidl-login-link" href="#" target="_blank" rel="noopener noreferrer">Открыть официальный вход Lidl</a></p><p>В Chrome открой DevTools → Network, включи Keep log, затем выполни вход. В списке запросов найди callback и скопируй полный URL com.lidlplus.app://callback с code и state. Вставь его только в это поле.</p><label for="lidl-callback">Callback URL</label><input id="lidl-callback" type="password" autocomplete="off" spellcheck="false" placeholder="com.lidlplus.app://callback?…" /><button id="lidl-finish" class="secondary">Подключить аккаунт</button></div>
  <p id="lidl-last" class="muted small"></p>
  <div class="job"><h2>Автоматическая загрузка</h2><p id="lidl-auto-status" role="status">Проверяем расписание…</p>
  <button id="lidl-auto" class="secondary" disabled>Включить автозагрузку</button>
  <p class="muted small">Каждые 6 часов, даже при выключенном ПК. Проверяется первая доступная страница Lidl; до 3 новых чеков за запуск. При ошибке автоматические запросы прекращаются до ручного включения.</p></div>
  <p class="muted small">При ручной проверке — до 3 новых чеков за раз. Уже сохранённые ID пропускаются.</p></div>`);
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
  "/lidl-ui.js": { body:lidlUI, type:"text/javascript; charset=utf-8" },
  "/app.js": { body:app, type:"text/javascript; charset=utf-8" }
};
await writeFile(fileURLToPath(new URL("./generated-assets.mjs", import.meta.url)),
  "// Generated from public UI sources; no personal data.\nexport default " + JSON.stringify(assets) + ";\n");
console.log("Prepared protected Worker UI assets.");
