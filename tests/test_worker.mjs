import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
execFileSync(process.execPath,[fileURLToPath(new URL("../worker/build-assets.mjs",import.meta.url))]);
const worker = (await import("../worker/index.mjs")).default;
const ORIGIN = "https://test.invalid";
const call = (path, env = {}, method = "GET", ctx = { access: {} }, init = {}) =>
  worker.fetch(new Request(ORIGIN + path, { method, ...init }), env, ctx);

function fixture(id = "test-1", totalAmount=2.49) {
  return { id, date:"2026-01-03T11:00:00", totalAmount, store:{name:"Test Shop"}, itemsLine:[{codeInput:"001",name:"Test item",quantity:1,currentUnitPrice:totalAmount,originalAmount:totalAmount}] };
}
// Real in-memory SQLite exercises the actual schema, parameter bindings,
// UPSERT and pagination; a compact adapter emulates D1's batch transaction.
function fixtureDB() {
  const sql = new DatabaseSync(":memory:");
  function prepare(code, args = []) {
    return {
      bind(...values) { return prepare(code, values); },
      async first() { return sql.prepare(code).get(...args); },
      execute() { const statement=sql.prepare(code);return /^\s*SELECT/i.test(code) ? { results:statement.all(...args) } : { meta:statement.run(...args) }; }
    };
  }
  return { sql, DB:{
    prepare,
    async batch(statements) {
      sql.exec("BEGIN");
      try { const result=statements.map(s=>s.execute()); sql.exec("COMMIT"); return result; }
      catch(e) { sql.exec("ROLLBACK"); throw e; }
    }
  } };
}
function save(env, raw, origin = ORIGIN) {
  return call("/api/receipts", env, "POST", { access:{} }, { headers:{"content-type":"application/json",origin},body:JSON.stringify(raw) });
}
test("unauthenticated requests are denied before any database operation", async () => {
  const env = { DB:{prepare(){ assert.fail("D1 must not be queried"); }} };
  for (const path of ["/", "/api/health", "/api/receipts", "/api/lidl/status", "/api/edeka/status", "/api/lidl/auto", "/api/offers/status", "/api/catalogs/status", "/api/catalogs/page", "/api/catalogs/translate", "/api/offers/snapshot", "/api/offers/archive", "/app.js", "/cloud.js"]) {
    const res = await call(path, env, "GET", {});
    assert.equal(res.status,403);
    assert.deepEqual(await res.json(),{error:"access_required"});
  }
  assert.equal((await call("/api/receipts", env, "POST", {})).status,403);
  assert.equal((await call("/api/edeka/diagnostic", env, "POST", {})).status,403);
});
test("cloud UI uses shared assets, same-origin API and no destructive controls", async () => {
  const res = await call("/");
  assert.equal(res.status,200);
  assert.match(res.headers.get("content-type"),/text\/html/);
  assert.match(res.headers.get("content-security-policy"),/connect-src 'self'/);
  assert.equal(res.headers.get("cache-control"),"no-store");
  const html = await res.text();
  assert.match(html,/Облачная база · v0\.7\.1/);
  assert.match(html,/cloud\.js\?v=/);
  assert.match(html,/lidl-ui\.js\?v=/);
  assert.match(html,/Подключение Lidl Plus/);
  assert.match(html,/Подключение EDEKA/);
  assert.match(html,/id="edeka-diagnostic"/);
  assert.match(html,/Автоматическая загрузка/);
  assert.match(html,/id="lidl-auto"/);
  for(const id of ["lidl-account","lidl-add","lidl-rename","lidl-sync-all","budget-account","import-account","account-breakdown-table"])assert.match(html,new RegExp('id="'+id+'"'));
  assert.match(html,/Акции Lidl/);
  assert.match(html,/offers-ui\.js\?v=/);
  assert.match(html,/<dialog id="kd-preview"/);
  assert.match(html,/id="kd-preview-original"/);
  assert.match(html,/catalogs-ui\.js\?v=/);
  for(const phase of ["active","future","expired"])assert.match(html,new RegExp('data-offer-phase="'+phase+'"'));
  assert.match(html,/id="offer-more-archive"/);
  assert.doesNotMatch(html,/offer-show-expired/);
  assert.match(html,/img-src 'self' data: https:\/\/static-coupons\.lidlplus\.com/);
  assert.match(html,/<section class="panel" hidden><h2>Управление базой/);
  assert.doesNotMatch(html,/connect-src 'none'/);
  assert.doesNotMatch(html,/Данные хранятся в этом браузере/);
  for (const path of ["/app.js","/cloud.js","/lidl-ui.js","/engine.js","/style.css","/offers-ui.js","/offers-model.js","/offers.css","/catalogs-ui.js","/catalogs.css"]) assert.equal((await call(path)).status,200);
  assert.equal((await call("/constructor")).status,404);
});
test("D1 health check executes a constant read-only query", async () => {
  const res = await call("/api/health",{ DB:{ prepare(sql){ assert.equal(sql,"SELECT 1 AS ok");return {async first(){return {ok:1};}}; } } });
  assert.equal(res.status,200);
  assert.deepEqual(await res.json(),{status:"ok",database:"connected"});
});
test("health and receipt failures do not expose internal errors", async () => {
  const env = { DB:{prepare(){throw Error("private diagnostic");}} };
  assert.deepEqual(await (await call("/api/health",env)).json(),{status:"unavailable",database:"unavailable"});
  const list=await call("/api/receipts",env);
  assert.equal(list.status,503);
  assert.deepEqual(await list.json(),{error:"database_unavailable"});
});
test("first list initializes an empty DB and saves original raw JSON without duplicates", async () => {
  const env=fixtureDB();
  assert.deepEqual(await (await call("/api/receipts",env)).json(),{receipts:[],owners:[],next:null});
  const sample=fixture();
  assert.equal((await save(env,sample)).status,200);
  assert.equal((await save(env,sample)).status,200);
  let list=await (await call("/api/receipts",env)).json();
  assert.deepEqual(list.receipts.map(JSON.parse),[sample]);
  assert.equal((await save(env,fixture("test-1",3.49))).status,200);
  list=await (await call("/api/receipts",env)).json();
  assert.equal(list.receipts.length,1);
  assert.equal(JSON.parse(list.receipts[0]).totalAmount,3.49);
  env.sql.close();
});
test("pagination walks every receipt exactly once", async () => {
  const env=fixtureDB();
  for(let i=0;i<19;i++)assert.equal((await save(env,fixture(String(i).padStart(3,"0")))).status,200);
  const ids=[]; let cursor="";
  do{
    const list=await (await call("/api/receipts?"+new URLSearchParams({after:cursor}),env)).json();
    ids.push(...list.receipts.map(x=>JSON.parse(x).id));cursor=list.next;
  }while(cursor!==null);
  assert.deepEqual(ids,Array.from({length:19},(_,i)=>String(i).padStart(3,"0")));
  env.sql.close();
});
test("mutations require same-origin JSON and reject malformed or oversized input", async () => {
  const env=fixtureDB();
  assert.equal((await save(env,fixture(),"https://other.invalid")).status,403);
  assert.equal((await call("/api/receipts",env,"POST",{access:{}},{headers:{origin:ORIGIN,"content-type":"text/plain"},body:"abc"})).status,415);
  assert.equal((await save(env,{id:"a",totalAmount:12})).status,400);
  assert.equal((await save(env,fixture("a\u0000"))).status,400);
  assert.equal((await save(env,{id:"x",totalAmount:1,htmlPrintedReceipt:"x".repeat(1024*1024)})).status,413);
  assert.equal((await call("/api/receipts",env,"DELETE")).status,405);
  assert.deepEqual(await (await call("/api/receipts",env)).json(),{receipts:[],owners:[],next:null});
  env.sql.close();
});

test("legacy receipt is attributed to main and another account cannot overwrite it",async()=>{
  const env=fixtureDB();
  // Simulate a database from before household account support.
  env.sql.exec("CREATE TABLE receipts_v1(retailer TEXT, receipt_id TEXT,raw_json TEXT,updated_at TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(retailer,receipt_id))");
  env.sql.prepare("INSERT INTO receipts_v1(retailer,receipt_id,raw_json) VALUES('lidl',?,?)").run("old",JSON.stringify(fixture("old")));
  let page=await (await call("/api/receipts",env)).json();
  assert.deepEqual(page.owners,[{id:"main",label:"Основной"}]);
  const second="12345678-1234-1234-1234-123456789abc";
  env.sql.prepare("UPDATE lidl_accounts_v1 SET label=? WHERE id='main'").run("First");
  env.sql.prepare("INSERT INTO lidl_accounts_v1 VALUES(?,?,?)").run(second,"Second",1);
  const saveAs=(raw,account)=>call("/api/receipts?"+new URLSearchParams({account}),env,"POST",{access:{}},{headers:{origin:ORIGIN,"content-type":"application/json"},body:JSON.stringify(raw)});
  assert.equal((await saveAs(fixture("old",99),second)).status,409);
  assert.equal((await saveAs(fixture("new",5),second)).status,200);
  assert.equal((await saveAs(fixture("new",77),"main")).status,409);
  assert.equal((await saveAs(fixture("new",6),second)).status,200);
  page=await (await call("/api/receipts",env)).json();
  assert.deepEqual(page.owners,[{id:second,label:"Second"},{id:"main",label:"First"}]);
  assert.deepEqual(page.receipts.map(x=>JSON.parse(x).totalAmount),[6,2.49]);env.sql.close();
});

test("EDEKA and Lidl receipt IDs remain separate; unified pagination and owner metadata",async()=>{
  const env=fixtureDB();
  assert.equal((await save(env,fixture("123"))).status,200);
  const raw={retailer:"edeka",id:"123",date:"2026-01-03T11:00:00",totalAmount:"0.79",savedAmount:"0",store:{id:"edeka:1",name:"Test",locality:"Test",address:"Test",postalCode:"00000"},edekaLines:[{lineType:"NORMAL",leftSide:"Test",rightSide:"0,79€"}]};
  assert.equal((await save(env,raw)).status,200);
  assert.equal((await save(env,raw)).status,200);
  const all=await (await call("/api/receipts?scope=all",env)).json();
  assert.equal(all.receipts.length,2);
  assert.equal(JSON.parse(all.receipts[0]).retailer,"edeka");
  assert.equal((await (await call("/api/receipts",env)).json()).receipts.length,1);
  env.sql.close();
});
