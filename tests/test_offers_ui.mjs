import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import Model from "../worker/offers-model.js";
const src=readFileSync(new URL("../worker/offers-ui.js",import.meta.url),"utf8");
const build=readFileSync(new URL("../worker/build-assets.mjs",import.meta.url),"utf8");
class El {
  constructor(){this.value="";this.options=[];this.children=[];this.dataset={};this.hidden=false;this.disabled=false;this.classList={toggle(){}};this.innerHTML="";this.textContent="";this.attributes={};}
  replaceChildren(...items){this.children=items;this.options=items.filter(x=>x instanceof Opt);this.value=this.options[0]?.value||"";}
  add(o){this.options.push(o);if(this.options.length===1)this.value=o.value;}
  append(...items){this.children.push(...items);}
  prepend(x){this.children.unshift(x);}
  setAttribute(k,v){this.attributes[k]=v;}
  addEventListener(name,fn){this["on"+name]=fn;}
}
class Opt {constructor(label,value){this.label=label;this.value=value;}}
test("offer UI switches real rendered rows, preserves filters and reads archive pages",async()=>{
  let t=Date.parse("2026-12-26T12:00:00Z");
  class Clock extends Date {constructor(...a){super(...(a.length?a:[t]));}static now(){return t;}}
  const item=(id,title,start,end)=>({id,title,productIds:["001"],start,end,priceCents:59,symbol:"€",type:"StoreSpecialPriceDiscount",packaging:"300g",brand:"Test"});
  const active=item("a","CURRENT BREAD","2026-12-22T00:00:00Z","2026-12-27T23:59:59Z");
  const future=item("b","FUTURE BREAD","2026-12-28T00:00:00Z","2027-01-03T23:59:59Z");
  const expired=item("c","ARCHIVED BREAD","2026-12-01T00:00:00Z","2026-12-20T23:59:59Z");
  const older=item("d","OLDER BREAD","2026-11-01T00:00:00Z","2026-11-05T23:59:59Z");
  const s1={id:1,captured_at:t-1000,last_seen_at:t,offer_count:2,offers:[active,future]};
  const s2={id:2,captured_at:t-2000,last_seen_at:t-1000,offer_count:1,offers:[expired]};
  // Element IDs come from the actual cloud build template.
  const els=new Map([...build.matchAll(/id="([^"]+)"/g)].map(x=>[x[1],new El()]));
  els.set("products",new El());
  els.get("offer-filter").value="all";
  const tabs=["active","future","expired"].map(p=>Object.assign(new El(),{dataset:{offerPhase:p}}));
  const events={},calls=[];
  const fetch=async path=>{
    const url=new URL(path,"https://test.invalid"),route=url.pathname.split("/").at(-1);calls.push(route);
    let r;
    if(route==="images")r={rows:[],next:null};
    if(route==="status")r={stores:[{store_id:"DE1234",last_success:t}],auto_enabled:false,cooldown_until:0};
    if(route==="snapshots")r={rows:[s1,s2],next:null};
    if(route==="snapshot")r={snapshot:url.searchParams.get("id")==="2"?s2:s1};
    if(route==="archive")r=url.searchParams.has("before")?{rows:[expired,older],next:null,as_of:new Date(t).toISOString()}:{rows:[expired],next:2,as_of:new Date(t).toISOString()};
    assert.ok(r,route);
    return new Response(JSON.stringify(r),{headers:{"content-type":"application/json"}});
  };
  const doc={getElementById:id=>els.get(id),querySelectorAll:sel=>{assert.equal(sel,"[data-offer-phase]");return tabs;},createElement:()=>new El()};
  const ctx={document:doc,window:{addEventListener:(name,fn)=>{events[name]=fn;}},RetailCloud:{records:async()=>[{receipt:{receipt_id:"1",store_id:"DE1234",status:"ok",purchased_at:"2026-12-22"},items:[{kind:"product",art_id:"001",quantity:1,quantity_unit:"piece",name:"Bread",net_unit_cents:79}]}]},RetailEngine:{withStore:r=>r,stores:()=>[{id:"DE1234",label:"Test store"}]},RetailOfferModel:Model,fetch,URL,URLSearchParams,Option:Opt,Intl,Date:Clock,setTimeout,clearTimeout,setInterval:()=>0};
  vm.runInNewContext(src,ctx);
  await events["retailomnix:offers-open"]();
  const get=id=>els.get(id),table=()=>get("offer-table").innerHTML;
  assert.equal(get("offer-active-count").textContent,1);assert.equal(get("offer-future-count").textContent,1);
  assert.match(table(),/CURRENT BREAD/);assert.doesNotMatch(table(),/FUTURE BREAD|ARCHIVED BREAD/);
  assert.equal(get("offer-archive-count").textContent,"1+");
  await tabs[1].onclick();assert.match(table(),/FUTURE BREAD/);assert.doesNotMatch(table(),/CURRENT BREAD/);
  assert.equal(tabs[1].attributes["aria-pressed"],"true");
  get("offer-filter").value="mine";get("offer-filter").onchange();assert.match(table(),/FUTURE BREAD/);
  await tabs[2].onclick();assert.match(table(),/ARCHIVED BREAD/);assert.doesNotMatch(table(),/FUTURE BREAD/);
  assert.equal(get("offer-more-archive").hidden,false);
  await get("offer-more-archive").onclick();
  assert.match(table(),/OLDER BREAD/);assert.equal(get("offer-archive-count").textContent,"2");assert.equal(get("offer-more-archive").hidden,true);
  get("offer-snapshot").value="2";await get("offer-snapshot").onchange();
  assert.match(table(),/ARCHIVED BREAD/);assert.doesNotMatch(table(),/OLDER BREAD/);
  assert.match(get("offer-capture").textContent,/Сохранённый снимок/);
  await tabs[0].onclick();assert.match(table(),/CURRENT BREAD/);assert.equal(get("offer-history-controls").hidden,true);
  assert.ok(calls.every(r=>r!=="sync"),"tabs never make upstream requests");
});
