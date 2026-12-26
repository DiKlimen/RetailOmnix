import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {createOffersHandler, normalizeOffers, validImage} from "../worker/offers.mjs";
import Model from "../worker/offers-model.js";
const ORIGIN="https://test.invalid";
const STORE="DE1234";
const photo="https://static-coupons.lidlplus.com/images/promotions/DE/test.jpg?t=1";
const offer=(overrides={})=>({id:"synthetic-offer",title:"Test bread",brand:"Test",productIds:["0012345"],offerType:"StoreSpecialPriceDiscount",imageUrl:photo,
  startValidityDateUTC:"2026-12-20T00:00:00Z",endValidityDateUTC:"2026-12-31T23:59:59Z",packaging:"Je 300 g",pricePerUnit:"1 kg = 1.97",
  priceBox:{priceSymbol:"€",largePartNumeric:0.59,smallPartNumeric:0.79,discountMessage:"-25%",strikethrough:true},...overrides});
const payload=(...offers)=>({offers,totalOffers:offers.length});
const response=(body,status=200,headers={})=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json",...headers}});
function fixture(){
  const sql=new DatabaseSync(":memory:");
  function statement(code,args=[]){return{bind(...values){return statement(code,values);},async first(){return sql.prepare(code).get(...args)||null;},async all(){return {results:sql.prepare(code).all(...args)};},async run(){return {meta:sql.prepare(code).run(...args)};},execute(){return /^\s*SELECT/i.test(code)?{results:sql.prepare(code).all(...args)}:{meta:sql.prepare(code).run(...args)};}};}
  const DB={prepare:statement,async batch(stmts){sql.exec("BEGIN");try{const r=stmts.map(s=>s.execute());sql.exec("COMMIT");return r;}catch(e){sql.exec("ROLLBACK");throw e;}}};
  return {sql,DB};
}
function harness(fetcher){
  const env=fixture(),calls=[];let clock=Date.parse("2026-12-26T12:00:00Z");
  const handler=createOffersHandler({now:()=>clock,fetcher:async(...a)=>{calls.push(a);return fetcher(...a);}});
  async function call(route,params={},body,override={}){
    const url=new URL("/api/offers/"+route+"?"+new URLSearchParams(params),ORIGIN);
    const req=new Request(url,{method:body===undefined?"GET":"POST",headers:body===undefined?undefined:{origin:ORIGIN,"content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),...override});
    const res=await handler(req,env,url,response);return {status:res.status,data:await res.json()};
  }
  return {env,calls,call,scheduled:()=>handler.scheduled(env),advance:ms=>{clock+=ms;},close:()=>env.sql.close()};
}
test("normalize preserves leading zeros, unit prices, conditions, and group IDs",()=>{
  const [a]=normalizeOffers(payload(offer({productIds:["0012345","0009999","0012345"]})));
  assert.deepEqual(a.productIds,["0009999","0012345"]);
  assert.equal(a.priceCents,59);assert.equal(a.oldCents,79);assert.equal(a.imageUrl,photo);assert.equal(a.symbol,"€");
  assert.equal(normalizeOffers(payload(offer({imageUrl:"https://evil.invalid/x"})))[0].imageUrl,null);
  assert.equal(validImage("https://static-coupons.lidlplus.com.evil.invalid/images/promotions/DE/test.jpg"),false);
  assert.throws(()=>normalizeOffers({offers:[offer()],totalOffers:2}));
  assert.throws(()=>normalizeOffers(payload(offer({productIds:[12345]}))));
  assert.throws(()=>normalizeOffers(payload(offer(),offer())));
});
test("manual collection is read-only upstream, persists snapshots and links only single-ID illustrations",async()=>{
  let content=payload(offer(),offer({id:"group",productIds:["0012345","0087654"]}));
  const h=harness((url,opts)=>{
    assert.equal(url,"https://offers.lidlplus.com/app/api/v4/DE/DE1234/offers");assert.equal(opts.method,"GET");
    assert.equal(opts.redirect,"manual");assert.equal(opts.headers.Authorization,undefined);return response(content);
  });
  const first=await h.call("sync",{},{store:STORE});assert.equal(first.status,200);assert.equal(first.data.articles,2);assert.equal(first.data.changed,true);
  assert.equal((await h.call("sync",{},{store:STORE})).data.error,"offers_cooldown");assert.equal(h.calls.length,1);
  const img=(await h.call("images")).data.rows;
  assert.equal(img.length,1);assert.equal(img[0].article_id,"0012345");
  h.advance(121000);content=payload(...content.offers.toReversed());
  assert.equal((await h.call("sync",{},{store:STORE})).data.changed,false);
  let rows=(await h.call("snapshots",{store:STORE})).data.rows;assert.equal(rows.length,1);assert.ok(rows[0].last_seen_at>rows[0].captured_at);
  h.advance(121000);content=payload(offer({priceBox:{priceSymbol:"€",largePartNumeric:0.49}}));
  assert.equal((await h.call("sync",{},{store:STORE})).data.changed,true);
  rows=(await h.call("snapshots",{store:STORE})).data.rows;assert.equal(rows.length,2);
  assert.equal((await h.call("snapshot",{store:STORE,id:String(rows[1].id)})).data.snapshot.offers.length,2);
  assert.equal((await h.call("snapshot",{store:STORE})).data.snapshot.offers[0].priceCents,49);
  const history=(await h.call("article",{article:"0012345"})).data.rows;
  assert.equal(history.length,3);assert.equal(history[0].offer.priceCents,49);
  assert.equal((await h.call("article",{article:"12345"})).data.rows.length,0);
  assert.equal((await h.call("snapshot",{store:"DE9999",id:String(rows[0].id)})).data.snapshot,null);
  h.close();
});
test("automatic checks require successful manual collection and explicit opt-in; disabled makes no call",async()=>{
  const h=harness(()=>response(payload(offer())));
  assert.equal((await h.scheduled()).reason,"disabled");
  assert.equal((await h.call("auto",{},{enabled:true,store:STORE})).data.error,"offers_check_required");
  await h.call("sync",{},{store:STORE});
  assert.equal((await h.call("auto",{},{enabled:true,store:STORE})).status,200);
  assert.equal((await h.scheduled()).reason,"cooldown");
  h.advance(86400000);
  assert.equal((await h.scheduled()).status,"ok");
  assert.equal((await h.call("status")).data.auto_enabled,true);
  await h.call("auto",{},{enabled:false});
  assert.equal((await h.scheduled()).reason,"disabled");
  assert.equal(h.calls.length,2);h.close();
});
for(const code of [403,429,500])test("upstream "+code+" pauses automation without deleting history or retrying",async()=>{
  let fail=false;
  const h=harness(()=>fail?response({},code,{"retry-after":"600"}):response(payload(offer())));
  await h.call("sync",{},{store:STORE});await h.call("auto",{},{enabled:true,store:STORE});
  h.advance(86400000);fail=true;
  assert.equal((await h.scheduled()).status,"error");assert.equal((await h.call("status")).data.auto_enabled,false);
  assert.equal((await h.call("snapshots",{store:STORE})).data.rows.length,1);
  const count=h.calls.length;assert.equal((await h.scheduled()).reason,"disabled");assert.equal(h.calls.length,count);
  assert.equal((await h.call("auto",{},{enabled:true,store:STORE})).data.error,"offers_check_required");
  if(code===429)assert.equal((await h.call("sync",{},{store:STORE})).data.error,"offers_cooldown");
  h.close();
});
test("reject malformed/incomplete responses, invalid stores, foreign origin and unsafe query",async()=>{
  const h=harness(()=>response({offers:[],totalOffers:3}));
  assert.equal((await h.call("sync",{},{store:"https://example.invalid"})).data.error,"offers_invalid");
  assert.equal((await h.call("sync",{},{store:STORE},{headers:{origin:"https://evil.invalid","content-type":"application/json"}})).status,403);
  assert.equal(h.calls.length,0);
  assert.equal((await h.call("sync",{},{store:STORE})).data.error,"offers_format");
  assert.equal((await h.call("snapshot",{store:STORE})).data.snapshot,null);
  assert.equal((await h.call("article",{article:"' OR 1=1"})).status,400);
  h.close();
});
test("preferences count distinct receipts, preserve exact ID and avoid false price comparisons",()=>{
  const records=[
    {receipt:{receipt_id:"r1",status:"ok",purchased_at:"2026-12-20"},items:[{kind:"product",art_id:"0012345",name:"Bread",quantity:1,quantity_unit:"piece",net_unit_cents:79},{kind:"product",art_id:"0012345",name:"Bread",quantity:1,quantity_unit:"piece",net_unit_cents:79}]},
    {receipt:{receipt_id:"r2",status:"review",purchased_at:"2026-12-21"},items:[{kind:"product",art_id:"0012345",name:"Bread",quantity:1,quantity_unit:"piece",net_unit_cents:10}]},
    {receipt:{receipt_id:"r1",status:"ok",purchased_at:"2026-12-20"},items:[{kind:"product",art_id:"0087654",name:"Other",quantity:1,quantity_unit:"kg",net_unit_cents:99}]}
  ];
  const prefs=Model.preferences(records),[single]=normalizeOffers(payload(offer()));
  const m=Model.match(single,prefs);
  assert.equal(m.receipts,2);assert.equal(m.last.price,79);assert.equal(m.comparable,true);assert.equal(m.delta,-20);
  assert.equal(Model.match({...single,productIds:["12345"]},prefs).receipts,0);
  const group=Model.match({...single,productIds:["0012345","0087654"]},prefs);
  assert.equal(group.receipts,2);assert.equal(group.comparable,false);
  for(const x of [{symbol:"€/kg"},{type:"StoreXforYDiscount"},{discount:"Ab 2 Stück"},{packaging:"Je 200/250 g"},{priceCents:null}])assert.equal(Model.match({...single,...x},prefs).comparable,false);
  assert.equal(Model.validity(single,Date.parse("2027-01-01")),"expired");
});
