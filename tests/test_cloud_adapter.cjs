const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const E = require("../docs/engine.js");
const source=fs.readFileSync(path.join(__dirname,"../worker/cloud.js"),"utf8");
const raw=(id, totalAmount=2.49)=>({id,date:"2026-01-01",totalAmount,itemsLine:[{codeInput:"01",name:"Test item",quantity:1,currentUnitPrice:totalAmount,originalAmount:totalAmount}]});
function adapter(fetch) {
  const box=vm.createContext({fetch,URLSearchParams,RetailEngine:E});
  vm.runInContext(source,box);
  return box.RetailCloud;
}
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json"}});
test("cloud adapter reads all pages and caches until invalidated",async()=>{
  const paths=[];
  const cloud=adapter(async url=>{
    paths.push(url);
    const after=new URL(url,"https://test.invalid").searchParams.get("after");
    return after?json({receipts:[JSON.stringify(raw("B"))],next:null}):json({receipts:[JSON.stringify(raw("A"))],next:"A"});
  });
  const first=await cloud.records(),second=await cloud.records();
  assert.equal(first,second);
  assert.deepEqual(Array.from(first,x=>x.receipt.receipt_id),["A","B"]);
  assert.equal(paths.length,2);
  cloud.invalidate();
  await cloud.records();
  assert.equal(paths.length,4);
});
test("cloud writes send raw receipts to same origin and invalidate the cache",async()=>{
  let reads=0,stored=null;
  const cloud=adapter(async(url,opts)=>{
    assert.match(url,/^\/api\/receipts/);
    assert.equal(opts.credentials,"same-origin");
    assert.equal(opts.cache,"no-store");
    if(opts.method==="POST"){stored=JSON.parse(opts.body);return json({status:"saved"});}
    reads++;return json({receipts:stored?[JSON.stringify(stored)]:[],next:null});
  });
  assert.equal((await cloud.records()).length,0);
  await cloud.putRecords([E.parse(raw("X"))]);
  assert.equal(stored.id,"X");
  assert.equal((await cloud.records()).length,1);
  assert.equal(reads,2);
});
test("login failures do not masquerade as an empty database or successful write",async()=>{
  const cloud=adapter(async()=>json({error:"access_required"},403));
  await assert.rejects(cloud.records(),/Сеанс доступа истёк/);
  await assert.rejects(cloud.putRecords([E.parse(raw("X"))]),/Сеанс доступа истёк/);
});
