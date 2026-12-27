import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { createLidlHandler } from "../worker/lidl-sync.mjs";
import { storeReceipt } from "../worker/storage.mjs";
const ORIGIN="https://test.invalid";
const KEY=Buffer.alloc(32,7).toString("base64"); // synthetic test key only
const ACCESS="synthetic-access-token", REFRESH="synthetic-refresh-token";
const reply=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{"content-type":"application/json",...headers}});
const receipt=id=>({id,date:"2026-01-01",totalAmount:2.49,itemsLine:[{codeInput:"01",name:"Test product",quantity:1,currentUnitPrice:2.49,originalAmount:2.49}]});
function dbFixture(){
  const sql=new DatabaseSync(":memory:");
  function statement(code,args=[]){
    return{
      bind(...values){return statement(code,values);},
      async first(){return sql.prepare(code).get(...args)||null;},
      async run(){return {meta:sql.prepare(code).run(...args)};},
      execute(){return /^\s*SELECT/i.test(code)?{results:sql.prepare(code).all(...args)}:{meta:sql.prepare(code).run(...args)};}
    };
  }
  return{sql,DB:{prepare:statement,async batch(statements){sql.exec("BEGIN");try{const r=statements.map(s=>s.execute());sql.exec("COMMIT");return r;}catch(e){sql.exec("ROLLBACK");throw e;}}},LIDL_TOKEN_KEY:KEY};
}
function harness(fetcher){
  const env=dbFixture(), calls=[];
  let now=Date.now();
  const handler=createLidlHandler({now:()=>now,sleep:async ms=>{now+=ms;},fetcher:async(url,opts)=>{
    calls.push({url,opts,t:now});
    return fetcher(url,opts,calls);
  }});
  async function call(route,body,override={}){
    const url=new URL("/api/lidl/"+route,ORIGIN);
    const method=body===undefined?"GET":"POST";
    const request=new Request(url,{method,headers:method==="POST"?{"origin":ORIGIN,"content-type":"application/json"}:undefined,body:method==="POST"?JSON.stringify(body):undefined,...override});
    const result=await handler(request,env,url,reply);return {status:result.status,data:await result.json()};
  }
  return{env,calls,call,scheduled:()=>handler.scheduled(env),advance:ms=>{now+=ms;},close:()=>env.sql.close()};
}
async function connect(h,account="main"){
  const suffix=account==="main"?"":"?account="+account;
  const start=await h.call("start"+suffix,{});
  assert.equal(start.status,200);
  const u=new URL(start.data.url);
  assert.equal(u.origin,"https://accounts.lidl.com");assert.equal(u.pathname,"/connect/authorize");
  assert.equal(u.searchParams.get("code_challenge_method"),"S256");
  const callback="com.lidlplus.app://callback?"+new URLSearchParams({code:"test-auth-code",state:u.searchParams.get("state")});
  const result=await h.call("finish"+suffix,{callback});assert.equal(result.status,200);
  return{result,callback,url:u};
}
test("setup requires a private key, and cross-origin mutations are rejected",async()=>{
  const h=harness(()=>{assert.fail("no external request");});
  delete h.env.LIDL_TOKEN_KEY;
  assert.deepEqual((await h.call("status")).data,{configured:false,connected:false});
  assert.equal((await h.call("start",{})).data.error,"lidl_key_required");
  h.env.LIDL_TOKEN_KEY=KEY;
  assert.equal((await h.call("start",{}, {headers:{origin:"https://other.invalid","content-type":"application/json"}})).status,403);
  h.close();
});
test("PKCE and one-time state are enforced; tokens and verifier are encrypted",async()=>{
  let loginUrl;
  const h=harness((url,opts)=>{
    assert.equal(url,"https://accounts.lidl.com/connect/token");
    assert.equal(opts.redirect,"manual");
    assert.equal(opts.body.get("grant_type"),"authorization_code");
    assert.equal(opts.body.get("code"),"test-auth-code");
    assert.equal(opts.body.get("redirect_uri"),"com.lidlplus.app://callback");
    const verifier=opts.body.get("code_verifier");
    assert.equal(createHash("sha256").update(verifier).digest("base64url"),loginUrl.searchParams.get("code_challenge"));
    return reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600});
  });
  const start=await h.call("start",{});
  loginUrl=new URL(start.data.url);
  assert.equal((await h.call("finish",{callback:"https://example.invalid/?code=x&state=y"})).data.error,"lidl_callback_invalid");
  assert.equal((await h.call("finish",{callback:"com.lidlplus.app://callback?code=x&state=wrong"})).data.error,"lidl_state_invalid");
  assert.equal(h.calls.length,0);
  const pending=h.env.sql.prepare("SELECT * FROM lidl_pending_v2").get();
  assert.ok(pending.sealed_verifier.startsWith("v1."));
  assert.notEqual(pending.state_hash,loginUrl.searchParams.get("state"));
  const callback="com.lidlplus.app://callback?"+new URLSearchParams({code:"test-auth-code",state:loginUrl.searchParams.get("state")});
  const finished=await h.call("finish",{callback});
  assert.equal(finished.status,200);assert.equal(finished.data.connected,true);
  assert.ok(!JSON.stringify(finished.data).includes(ACCESS));
  assert.equal((await h.call("finish",{callback})).data.error,"lidl_state_invalid");
  assert.equal(h.calls.length,1);
  const stored=h.env.sql.prepare("SELECT * FROM lidl_connection_v2").get();
  assert.ok(stored.sealed_tokens.startsWith("v1."));
  assert.ok(!JSON.stringify(stored).includes(ACCESS));
  assert.ok(!JSON.stringify(stored).includes(REFRESH));
  assert.equal(h.env.sql.prepare("SELECT COUNT(*) AS n FROM lidl_pending_v2").get().n,0);
  const status=await h.call("status");
  assert.equal(status.data.connected,true); assert.equal(status.data.can_refresh,true);
  assert.ok(!JSON.stringify(status.data).includes(ACCESS));
  h.close();
});
test("expired login state is rejected without contacting Lidl",async()=>{
  const h=harness(()=>{assert.fail("no external request");});
  const u=new URL((await h.call("start",{})).data.url);
  h.advance(600001);
  assert.equal((await h.call("finish",{callback:"com.lidlplus.app://callback?code=x&state="+u.searchParams.get("state")})).data.error,"lidl_state_invalid");
  h.close();
});
test("sync skips known receipts, enforces bounded downloads, and preserves raw data",async()=>{
  const ids=["known","new1","new2","new3","new4"];
  const h=harness((url,opts)=>{
    if(url.endsWith("/connect/token"))return reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600});
    assert.equal(opts.headers.Authorization,"Bearer "+ACCESS);
    const u=new URL(url);assert.equal(u.origin,"https://tickets.lidlplus.com");
    if(u.pathname.endsWith("/tickets"))return reply(u.searchParams.get("skip")==="0"?ids.map(id=>({id})):[]);
    return reply(receipt(u.pathname.split("/").at(-1)));
  });
  await connect(h);
  await storeReceipt(h.env.DB,"known",JSON.stringify(receipt("known")));
  const first=await h.call("sync",{});assert.equal(first.status,200);assert.equal(first.data.loaded,3);assert.equal(first.data.skipped,1);assert.equal(first.data.more_possible,true);
  const second=await h.call("sync",{});assert.equal(second.status,200);assert.equal(second.data.loaded,1);
  assert.equal(h.env.sql.prepare("SELECT COUNT(*) AS n FROM receipts_v1").get().n,5);
  assert.equal(h.calls.filter(c=>c.url.includes("/v3/")&&c.url.endsWith("/known")).length,0);
  const result=await h.call("disconnect",{});
  assert.equal(result.data.connected,false);assert.equal(h.env.sql.prepare("SELECT COUNT(*) AS n FROM receipts_v1").get().n,5);
  h.close();
});
test("refresh rotation is persisted before sync; no token is returned to the browser",async()=>{
  let rotations=0;
  const h=harness((url,opts)=>{
    if(url.endsWith("/connect/token")){
      if(opts.body.get("grant_type")==="authorization_code")return reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:1});
      assert.equal(opts.body.get("grant_type"),"refresh_token");
      assert.equal(opts.body.get("refresh_token"),rotations===0?REFRESH:"rotated-refresh-"+rotations);
      rotations++;return reply({access_token:"rotated-access-"+rotations,refresh_token:"rotated-refresh-"+rotations,expires_in:1});
    }
    assert.equal(opts.headers.Authorization,"Bearer rotated-access-"+rotations);
    return reply([]);
  });
  await connect(h);h.advance(1001);
  assert.equal((await h.call("sync",{})).data.loaded,0);
  h.advance(1001);
  assert.equal((await h.call("sync",{})).status,200);
  assert.equal(rotations,2);
  assert.ok(!JSON.stringify((await h.call("status")).data).includes("rotated"));
  h.close();
});
test("403 denial stops sync without a retry or access workaround",async()=>{
  const h=harness((url)=>url.endsWith("/connect/token")?reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600}):reply({},403));
  await connect(h);
  const r=await h.call("sync",{});
  assert.equal(r.data.error,"lidl_access_denied");assert.equal(r.data.upstream_status,403);assert.equal(h.calls.length,2);
  h.close();
});
test("429 establishes a cooldown and subsequent clicks make no external requests",async()=>{
  const h=harness(url=>url.endsWith("/connect/token")?reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600}):reply({},429,{"retry-after":"120"}));
  await connect(h);
  const first=await h.call("sync",{});assert.equal(first.status,429);assert.equal(first.data.retry_after,120);
  const second=await h.call("sync",{});assert.equal(second.status,429);assert.equal(h.calls.length,2);
  h.close();
});
test("expired refresh token requires a fresh login and prevents repeated requests",async()=>{
  const h=harness((url,opts)=>opts.body?.get("grant_type")==="authorization_code"?reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:1}):reply({error:"invalid_grant"},400));
  await connect(h);h.advance(1001);
  assert.equal((await h.call("sync",{})).data.error,"lidl_reauth_required");
  assert.equal((await h.call("status")).data.connected,false);
  assert.equal((await h.call("sync",{})).data.error,"lidl_reauth_required");assert.equal(h.calls.length,2);h.close();
});
test("a mismatched receipt is rejected without saving or continuing",async()=>{
  const h=harness(url=>url.endsWith("/connect/token")?reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600}):url.includes("/v2/")?reply([{id:"wanted"}]):reply(receipt("other")));
  await connect(h);
  assert.equal((await h.call("sync",{})).data.error,"lidl_receipt_mismatch");
  assert.equal(h.env.sql.prepare("SELECT COUNT(*) AS n FROM receipts_v1").get().n,0);
  h.close();
});
test("an active sync lease prevents simultaneous token use",async()=>{
  const h=harness(()=>{assert.fail("no external request");});
  await h.call("status");
  h.env.sql.prepare("INSERT INTO lidl_lease_v1 VALUES (1,?,?)").run("other",Date.now()+60000);
  assert.equal((await h.call("start",{})).data.error,"lidl_busy");
  h.close();
});
test("wrong encryption key cannot access stored tokens or contact Lidl",async()=>{
  const h=harness(url=>{assert.equal(url,"https://accounts.lidl.com/connect/token");return reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600});});
  await connect(h);
  h.env.LIDL_TOKEN_KEY=Buffer.alloc(32,9).toString("base64");
  assert.equal((await h.call("sync",{})).data.error,"lidl_key_mismatch");
  assert.equal(h.calls.length,1);
  h.close();
});

test("schedule requires explicit opt-in, valid refresh support and successful manual sync",async()=>{
  const h=harness(url=>url.endsWith("/connect/token")?reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600}):reply([]));
  await connect(h);
  assert.equal((await h.call("status")).data.auto_enabled,false);
  assert.equal((await h.call("auto",{enabled:"yes"})).data.error,"lidl_auto_invalid");
  assert.equal((await h.call("auto",{enabled:true})).data.error,"lidl_auto_check_required");
  assert.equal((await h.scheduled()).reason,"disabled");
  assert.equal(h.calls.length,1);
  await h.call("sync",{});
  assert.equal((await h.call("auto",{enabled:true})).data.auto_enabled,true);
  const state=(await h.call("status")).data;
  assert.equal(state.auto_enabled,true);assert.ok(state.next_auto_at>0);
  assert.equal((await h.call("auto",{enabled:false})).data.auto_enabled,false);
  assert.equal((await h.scheduled()).reason,"disabled");
  assert.equal(h.calls.length,2);
  h.close();
});

test("scheduled sync refreshes expired token, checks one page, saves new receipts without duplicates",async()=>{
  let ids=["known"], rotations=0;
  const h=harness((url,opts)=>{
    if(url.endsWith("/connect/token")){
      if(opts.body.get("grant_type")==="refresh_token")rotations++;
      return reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600});
    }
    const u=new URL(url);
    if(u.pathname.endsWith("/tickets"))return reply(u.searchParams.get("skip")==="0"?ids.map(id=>({id})):[]);
    return reply(receipt(u.pathname.split("/").at(-1)));
  });
  await connect(h);
  await storeReceipt(h.env.DB,"known",JSON.stringify(receipt("known")));
  await h.call("sync",{});
  assert.equal((await h.call("auto",{enabled:true})).status,200);
  ids=["new1","new2","known"];h.advance(6*3600*1000);
  const first=await h.scheduled();
  assert.equal(first.status,"done");assert.equal(first.source,"auto");
  assert.equal(first.pages,1);assert.equal(first.loaded,2);assert.equal(first.skipped,1);
  assert.equal(rotations,1);
  const status=(await h.call("status")).data;
  assert.equal(status.last_result.source,"auto");assert.equal(status.auto_enabled,true);
  const second=await h.scheduled();assert.equal(second.loaded,0);assert.equal(second.skipped,3);
  assert.equal(h.env.sql.prepare("SELECT COUNT(*) AS n FROM receipts_v1").get().n,3);
  assert.equal((await h.call("disconnect",{})).status,200);
  assert.equal((await h.scheduled()).reason,"disabled");
  assert.equal(h.env.sql.prepare("SELECT COUNT(*) AS n FROM receipts_v1").get().n,3);
  h.close();
});

for (const upstream of [403,429,500]) test("scheduled upstream "+upstream+" pauses automatic calls until explicit recovery",async()=>{
  let fail=false;
  const h=harness(url=>url.endsWith("/connect/token")?reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600}):fail?reply({},upstream):reply([]));
  await connect(h);await h.call("sync",{});await h.call("auto",{enabled:true});
  fail=true;
  const result=await h.scheduled();assert.equal(result.status,"error");
  const count=h.calls.length;assert.equal((await h.call("status")).data.auto_enabled,false);
  h.advance(24*3600*1000);assert.equal((await h.scheduled()).reason,"disabled");assert.equal(h.calls.length,count);
  assert.equal((await h.call("auto",{enabled:true})).data.error,"lidl_auto_check_required");
  h.close();
});

test("manual failure pauses enabled automation; reauthorization does not enable it",async()=>{
  let fail=false;
  const h=harness(url=>url.endsWith("/connect/token")?reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600}):fail?reply({},403):reply([]));
  await connect(h);await h.call("sync",{});await h.call("auto",{enabled:true});
  fail=true;await h.call("sync",{});assert.equal((await h.call("status")).data.auto_enabled,false);
  fail=false;await connect(h);
  const status=(await h.call("status")).data;assert.equal(status.auto_enabled,false);assert.equal(status.last_result,null);
  assert.equal((await h.call("auto",{enabled:true})).data.error,"lidl_auto_check_required");
  h.close();
});

test("scheduled event skips if no key or another sync owns the lease",async()=>{
  const h=harness(url=>url.endsWith("/connect/token")?reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600}):reply([]));
  await connect(h);await h.call("sync",{});await h.call("auto",{enabled:true});
  const count=h.calls.length;
  h.env.sql.prepare("INSERT INTO lidl_lease_v1 VALUES (1,?,?)").run("other",Date.now()+60000);
  assert.equal((await h.scheduled()).reason,"lidl_busy");
  assert.equal((await h.call("status")).data.auto_enabled,true);
  delete h.env.LIDL_TOKEN_KEY;assert.equal((await h.scheduled()).reason,"lidl_key_required");
  assert.equal(h.calls.length,count);h.close();
});

test("legacy encrypted connection, pending state, automation and receipts migrate once without login",async()=>{
  const h=harness((url,opts)=>{
    if(url.endsWith("/connect/token"))return reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600});
    assert.equal(opts.headers.Authorization,"Bearer "+ACCESS);
    return reply([]);
  });
  await connect(h);await h.call("sync",{});await h.call("auto",{enabled:true});
  const pending=await h.call("start",{});
  const db=h.env.sql;
  // Recreate the actual v1 rows with ciphertext generated using the old AAD.
  db.exec(`INSERT INTO lidl_connection_v1 SELECT 1,sealed_tokens,expires_at,can_refresh,needs_reauth,cooldown_until,last_sync_at,last_result FROM lidl_connection_v2;
    INSERT INTO lidl_pending_v1 SELECT 1,state_hash,sealed_verifier,expires_at FROM lidl_pending_v2;
    INSERT INTO lidl_auto_v1 SELECT 1,enabled,paused_reason FROM lidl_auto_v2;
    DELETE FROM lidl_connection_v2;DELETE FROM lidl_pending_v2;DELETE FROM lidl_auto_v2;DELETE FROM lidl_migration_v2;`);
  const count=h.calls.length;
  const state=(await h.call("status")).data;
  assert.equal(state.connected,true);assert.equal(state.auto_enabled,true);
  assert.equal(h.calls.length,count);
  assert.equal((await h.call("sync",{})).status,200);
  const callback="com.lidlplus.app://callback?"+new URLSearchParams({code:"new",state:new URL(pending.data.url).searchParams.get("state")});
  assert.equal((await h.call("finish",{callback})).status,200);
  await h.call("disconnect",{});
  assert.equal((await h.call("status")).data.connected,false);
  assert.equal((await h.call("status")).data.auto_enabled,false);
  h.close();
});

test("separate login state, tokens, automatic settings and receipts for two named accounts",async()=>{
  let login=0, fail=false;
  const h=harness((url,opts)=>{
    if(url.endsWith("/connect/token")){login++;return reply({access_token:"access"+login,refresh_token:"refresh"+login,expires_in:3600});}
    const who=opts.headers.Authorization;
    assert.ok(["Bearer access1","Bearer access2"].includes(who));
    if(fail&&who==="Bearer access1")return reply({},401);
    const id=who==="Bearer access1"?"first":"second";
    if(url.includes("/v2/"))return reply([{id}]);
    return reply(receipt(id));
  });
  const primary=await connect(h);
  const added=await h.call("add",{label:"Second"});
  assert.equal(added.status,200);
  const a=added.data.id,q="?account="+a;
  assert.equal((await h.call("rename",{label:"First"})).status,200);
  assert.equal((await h.call("accounts")).data.accounts.length,2);
  assert.equal((await h.call("add",{label:"second"})).data.error,"lidl_account_name_duplicate");
  assert.equal((await h.call("status"+q)).data.connected,false);
  const p1=await h.call("start",{}),p2=await h.call("start"+q,{});
  const callback=p=>"com.lidlplus.app://callback?"+new URLSearchParams({code:"x",state:new URL(p.data.url).searchParams.get("state")});
  assert.equal((await h.call("finish"+q,{callback:callback(p1)})).data.error,"lidl_state_invalid");
  assert.equal((await h.call("finish"+q,{callback:callback(p2)})).status,200);
  assert.equal((await h.call("status")).data.connected,true);
  assert.equal((await h.call("sync",{})).data.loaded,1);
  assert.equal((await h.call("sync"+q,{})).data.loaded,1);
  assert.equal((await h.call("auto",{enabled:true})).status,200);
  assert.equal((await h.call("auto"+q,{enabled:true})).status,200);
  const owners=h.env.sql.prepare("SELECT receipt_id,account_id FROM receipt_owner_v1 ORDER BY receipt_id").all().map(r=>[r.receipt_id,r.account_id]);
  assert.deepEqual(owners,[["first","main"],["second",a]]);
  const r=await h.scheduled();assert.equal(r.accounts,2);
  fail=true;
  const interrupted=await h.scheduled();
  assert.equal(interrupted.accounts,2);assert.equal(interrupted.status,"error");
  assert.equal((await h.call("status")).data.connected,false);
  assert.equal((await h.call("status"+q)).data.connected,true);
  assert.equal((await h.call("status"+q)).data.auto_enabled,true);
  await h.call("disconnect"+q,{});
  assert.equal((await h.call("status"+q)).data.connected,false);
  assert.equal(h.env.sql.prepare("SELECT COUNT(*) AS n FROM receipts_v1").get().n,2);
  h.close();
});

test("429 cooldown is shared across accounts, not bypassed by switching",async()=>{
  const h=harness(url=>url.endsWith("/connect/token")?reply({access_token:ACCESS,refresh_token:REFRESH,expires_in:3600}):reply({},429,{"retry-after":"120"}));
  await connect(h);const a=(await h.call("add",{label:"Other"})).data.id;await connect(h,a);
  assert.equal((await h.call("sync",{})).status,429);
  const count=h.calls.length;
  assert.equal((await h.call("sync?account="+a,{})).status,429);
  assert.equal(h.calls.length,count);h.close();
});

test("a known token subject cannot be used for another member or replace a connected member",async()=>{
  const token=sub=>["e30",Buffer.from(JSON.stringify({iss:"https://accounts.lidl.com",sub})).toString("base64url"),"signature"].join(".");
  let subject="one";
  const h=harness(url=>url.endsWith("/connect/token")?reply({access_token:token(subject),refresh_token:REFRESH,expires_in:3600}):reply([]));
  await connect(h);
  const a=(await h.call("add",{label:"Other"})).data.id,q="?account="+a;
  const tryLogin=async suffix=>{
    const p=await h.call("start"+suffix,{});
    const callback="com.lidlplus.app://callback?"+new URLSearchParams({code:"x",state:new URL(p.data.url).searchParams.get("state")});
    return h.call("finish"+suffix,{callback});
  };
  assert.equal((await tryLogin(q)).data.error,"lidl_account_already_connected");
  subject="two";
  assert.equal((await tryLogin(q)).status,200);
  subject="three";
  assert.equal((await tryLogin("")).data.error,"lidl_account_mismatch");
  assert.equal((await h.call("status")).data.connected,true);
  assert.equal((await h.call("status"+q)).data.connected,true);
  h.close();
});
