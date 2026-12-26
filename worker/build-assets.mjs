import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const read = p => readFile(new URL(p, import.meta.url), "utf8");
const [html0, css, engine, app, cloud] = await Promise.all([
  read("../docs/index.html"), read("../docs/style.css"), read("../docs/engine.js"),
  read("../docs/app.js"), read("./cloud.js")
]);
const key = s => createHash("sha256").update(s).digest("hex").slice(0,12);
function replaceOnce(s, a, b) {
  if (!s.includes(a) || s.indexOf(a) !== s.lastIndexOf(a)) throw Error("Cloud HTML anchor mismatch: " + a);
  return s.replace(a,b);
}
let html = replaceOnce(html0, "connect-src 'none'", "connect-src 'self'");
html = replaceOnce(html, `<script src="./app.js?v=${key(app)}" defer></script>`, `<script src="./cloud.js?v=${key(cloud)}" defer></script><script src="./app.js?v=${key(app)}" defer></script>`);
html = replaceOnce(html, "Локальная база · v0.2.3", "Облачная база · v0.3.0");
html = replaceOnce(html, "Для загрузки из аккаунта Lidl пока используй проверенный Python-тестер v5. Затем импортируй новые файлы сюда. GitHub Pages не запускает Python.", "Пока используй Python-тестер v5 для получения новых JSON. Автоматическую загрузку из Lidl подключим отдельно.");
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
  "/app.js": { body:app, type:"text/javascript; charset=utf-8" }
};
await writeFile(fileURLToPath(new URL("./generated-assets.mjs", import.meta.url)),
  "// Generated from public UI sources; no personal data.\nexport default " + JSON.stringify(assets) + ";\n");
console.log("Prepared protected Worker UI assets.");
