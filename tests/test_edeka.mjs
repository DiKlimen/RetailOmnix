import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {createHash} from "node:crypto";
import {createEdekaHandler} from "../worker/edeka-sync.mjs";
import {readXML,receiptList,receiptDetail} from "../worker/edeka-xml.mjs";
import Engine from "../docs/engine.js";
const KEY=Buffer.alloc(32,5).toString("base64"), ORIGIN="https://test.invalid";
const response=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{"content-type":"application/json",...headers}});
const xml=(action,body="")=>'<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><'+action+'Response>'+body+'</'+action+'Response></soap:Body></soap:Envelope>';
const soap=(action,body)=>new Response(xml(action,body),{status:200,headers:{"content-type":"text/xml"}});
const list=xml("getAllReceiptsByApp","<receiptResponse><receipts><receipt><id>123</id><dateAndTime>2026-01-03T11:00:00</dateAndTime></receipt></receipts></receiptResponse>");
const detailBody="<formattedReceiptResponse><formattedReceipt><id>123</id><sum>1.58</sum><savedAmount>0.00</savedAmount><currency><symbol>€</symbol><positionLeft>false</positionLeft></currency><canceled>false</canceled><header>&lt;receiptInfos&gt;&lt;phone&gt;not-stored&lt;/phone&gt;&lt;/receiptInfos&gt;</header><footer>private-footer</footer><shopName>Test Center</shopName><shopNativeId>1234</shopNativeId><shopStreet>Test Street</shopStreet><shopCity>Test City</shopCity><shopZipCode>12345</shopZipCode><lineItems><item><lineType>NORMAL</lineType><leftSide>Test &amp; Product</leftSide><rightSide>0,79€</rightSide></item><item><lineType>SEPARATOR</lineType></item><item><lineType>NORMAL</lineType><leftSide>Test &amp; Product</leftSide><rightSide>0,79€</rightSide></item></lineItems><receiptTenders><receiptTender><tenderType>private-tender</tenderType></receiptTender></receiptTenders></formattedReceipt></formattedReceiptResponse>";
const detail=xml("getFormattedReceipt",detailBody);
function fixture(){
  const sql=new DatabaseSync(":memory:");function prepare(code,args=[]){return {bind(...values){return prepare(code,values);},async first(){return sql.prepare(code).get(...args)||null;},async run(){return {meta:sql.prepare(code).run(...args)};},execute(){return /^\s*SELECT/i.test(code)?{results:sql.prepare(code).all(...args)}:{meta:sql.prepare(code).run(...args)};}};}
  return {sql,DB:{prepare,async batch(statements){sql.exec("BEGIN");try{const result=statements.map(s=>s.execute());sql.exec("COMMIT");return result;}catch(e){sql.exec("ROLLBACK");throw e;}}},EDEKA_TOKEN_KEY:KEY};
}
function harness({failRegistration=false}={}){
  const env=fixture(),calls=[];let t=Date.now(), challenge,failSync=false;
  const h=createEdekaHandler({now:()=>t,sleep:async n=>{t+=n;},fetcher:async(url,opts)=>{
    calls.push({url,action:opts.headers?.SOAPAction});assert.equal(opts.redirect,"manual");
    if(url.endsWith("/token")){assert.equal(createHash("sha256").update(opts.body.get("code_verifier")).digest("base64url"),challenge);assert.equal(opts.body.get("code"),"test-code");return response({access_token:"test-access-secret"});}
    assert.match(url,/^https:\/\/www\.myvaluephone\.com\/vpserver\/ws\/mobile\//);
    const action=opts.headers.SOAPAction;
    if(action==="registerMobileApplicationForAnonymousUser"){assert.equal(opts.headers.Authorization,undefined);assert.ok(!opts.body.includes("test-access-secret"));return failRegistration?new Response("",{status:403}):soap(action,"<registrationResponse><username>anon-user</username><password>anon-secret</password></registrationResponse>");}
    if(action==="login"){assert.equal(opts.headers.Authorization,"Basic "+btoa("anon-user:anon-secret"));assert.match(opts.body,/test-access-secret/);return soap(action,"<loginResponse><username>test-user</username><password>test-soap-secret</password></loginResponse>");}
    assert.equal(opts.headers.Authorization,"Basic "+btoa("test-user:test-soap-secret"));
    if(action==="getAllReceiptsByApp"){if(failSync)return new Response("",{status:403});return new Response(list);}
    if(action==="getFormattedReceipt")return new Response(detail);
    assert.ok(["checkMobileApplicationRegistrationLogin","notifyPostLogin"].includes(action));return soap(action,"<return/>");
  }});
  async function call(path,body,origin=ORIGIN){const url=new URL("/api/edeka/"+path,ORIGIN),res=await h.handle(new Request(url,body===undefined?{}:{method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)}),env,url,response);return {status:res.status,data:await res.json()};}
  async function start(device="123456789012345"){const r=await call("start",{account:"main",device_id:device,consent:true});assert.equal(r.status,200);const u=new URL(r.data.url);assert.equal(u.origin,"https://login.edeka");challenge=u.searchParams.get("code_challenge");return "edeka://main/auth/redirect?"+new URLSearchParams({code:"test-code",state:u.searchParams.get("state")});}
  return {env,calls,call,start,failSync:()=>{failSync=true;},scheduled:()=>h.scheduled(env),advance:n=>{t+=n;}};
}
test("Observed SOAP shape, precise 2×0.79 reconciliation, no sensitive header or tender, separate name grouping",()=>{
  const summaries=receiptList(list),raw=receiptDetail(detail,summaries[0]),record=Engine.parse(raw);
  assert.equal(record.receipt.total_cents,158);assert.equal(record.receipt.delta_cents,0);assert.equal(record.receipt.status,"ok");
  assert.equal(record.receipt.receipt_id,"edeka:123");assert.equal(record.items.length,2);
  assert.equal(record.items[0].art_id,null);
  const products=Engine.dashboard([record]).products;assert.equal(products.length,1);assert.equal(products[0].quantity,"2");assert.equal(products[0].last_cents,79);
  assert.equal(Engine.history([record],products[0].product_key,products[0].name,"piece","","").length,2);
  assert.ok(!JSON.stringify(raw).includes("private-"));assert.ok(!JSON.stringify(raw).includes("not-stored"));
  assert.throws(()=>readXML("<!DOCTYPE x><x/>"));assert.throws(()=>readXML("<a></b>"));
});
test("Cloud auth requires opt-in and one-time PKCE; AES-sealed credentials; no network before confirmation; manual/auto sync",async()=>{
  const a=harness();
  assert.equal((await a.call("status")).data.connected,false);
  assert.equal((await a.call("start",{consent:false})).status,400);
  assert.equal((await a.call("start",{},"https://other.invalid")).status,403);
  const cb=await a.start();assert.equal(a.calls.length,0);
  assert.equal((await a.call("finish",{callback:"edeka://main/auth/redirect?code=test-code&state=wrong"})).status,400);assert.equal(a.calls.length,0);
  assert.equal((await a.call("finish",{callback:cb})).status,200);
  assert.ok(a.env.sql.prepare("SELECT sealed_credentials FROM edeka_connection_v1").get().sealed_credentials.startsWith("v1."));
  assert.ok(!JSON.stringify(a.env.sql.prepare("SELECT * FROM edeka_connection_v1").get()).includes("test-soap-secret"));
  assert.equal((await a.call("auto",{enabled:true})).data.error,"edeka_manual_check_required");
  assert.equal((await a.call("sync",{})).data.loaded,1);
  assert.equal((await a.call("sync",{})).data.skipped,1);
  assert.equal(a.env.sql.prepare("SELECT COUNT(*) AS n FROM receipts_v1 WHERE retailer='edeka'").get().n,1);
  assert.equal((await a.call("auto",{enabled:true})).data.auto_enabled,true);
  a.advance(6*3600000);a.failSync();
  assert.equal((await a.scheduled()).reason,"edeka_access_denied");
  assert.equal((await a.call("status")).data.auto_enabled,false);
  assert.equal((await a.call("status")).data.blocked_reason,"edeka_access_denied");
  assert.equal((await a.call("disconnect",{})).status,200);
  assert.equal(a.env.sql.prepare("SELECT COUNT(*) AS n FROM receipts_v1").get().n,1);
  a.env.sql.close();
});
test("Registration access denial is not retried and prevents a new device registration",async()=>{
  const a=harness({failRegistration:true}),cb=await a.start();
  assert.equal((await a.call("finish",{callback:cb})).data.error,"edeka_access_denied");
  assert.equal(a.calls.length,2);assert.equal((await a.call("status")).data.registration_blocked,true);
  assert.equal((await a.call("start",{account:"main",device_id:"987654321098765",consent:true})).data.error,"edeka_registration_already_attempted");
  assert.equal(a.calls.length,2);
  a.env.sql.close();
});
test("Public Cloudflare diagnostic is authenticated by Worker route, same-origin POST, no codes or registration, cached cooldown, sanitized output",async()=>{
  const env=fixture(),calls=[];let t=Date.now();
  const h=createEdekaHandler({now:()=>t,fetcher:async(url,opts)=>{
    calls.push({url,opts});
    assert.equal(url,"https://login.edeka/auth/realms/b2c/.well-known/openid-configuration");
    assert.equal(opts.method,"GET");assert.equal(opts.redirect,"manual");
    assert.deepEqual(opts.headers,{Accept:"application/json"});assert.equal(opts.body,undefined);
    return new Response("PRIVATE BODY", {status:403,headers:{server:"cloudflare","cf-mitigated":"challenge","content-type":"text/html","set-cookie":"PRIVATE COOKIE"}});
  }});
  async function call(origin=ORIGIN){const url=new URL("/api/edeka/diagnostic",ORIGIN);return h.handle(new Request(url,{method:"POST",headers:{origin,"content-type":"application/json"},body:"{}"}),env,url,response);}
  assert.equal((await call("https://other.invalid")).status,403);assert.equal(calls.length,0);
  const a=await (await call()).json();assert.equal(a.status,403);assert.equal(a.server,"cloudflare");assert.equal(a.challenge,true);assert.equal(a.content_type,"html");assert.equal(a.metadata_matches,null);assert.ok(!JSON.stringify(a).includes("PRIVATE"));
  assert.equal((await (await call()).json()).cached,true);assert.equal(calls.length,1);
  t+=900001;assert.equal((await (await call()).json()).status,403);assert.equal(calls.length,2);
  assert.equal(env.sql.prepare("SELECT COUNT(*) AS n FROM edeka_registration_v1").get().n,0);
  assert.equal(env.sql.prepare("SELECT COUNT(*) AS n FROM edeka_pending_v1").get().n,0);
  env.sql.close();
});
test("Successful public OIDC discovery is validated without returning metadata or account data",async()=>{
  const env=fixture();
  const h=createEdekaHandler({fetcher:async()=>response({
    issuer:"https://login.edeka/auth/realms/b2c",
    token_endpoint:"https://login.edeka/auth/realms/b2c/protocol/openid-connect/token",
    authorization_endpoint:"https://login.edeka/auth/realms/b2c/protocol/openid-connect/auth",
    test:"NOT EXPOSED"
  })});
  const url=new URL("/api/edeka/diagnostic",ORIGIN);
  const a=await (await h.handle(new Request(url,{method:"POST",headers:{origin:ORIGIN,"content-type":"application/json"},body:"{}"}),env,url,response)).json();
  assert.equal(a.status,200);assert.equal(a.metadata_matches,true);assert.ok(!JSON.stringify(a).includes("NOT EXPOSED"));env.sql.close();
});
