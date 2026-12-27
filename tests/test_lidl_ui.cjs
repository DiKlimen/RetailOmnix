const {test}=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");
const fs=require("node:fs");
const path=require("node:path");
const source=fs.readFileSync(path.join(__dirname,"../worker/lidl-ui.js"),"utf8");
test("account selection sends login and syncing requests to the intended account",async()=>{
  const primary={id:"main",label:"First"},second={id:"12345678-1234-1234-1234-123456789abc",label:"Second"};
  const members=[primary,second],calls=[],elements=new Map(),events=[];
  const get=id=>{
    if(!elements.has(id))elements.set(id,{value:"",textContent:"",hidden:false,disabled:false,options:[],classList:{toggle(){}},replaceChildren(...options){this.options=options;},removeAttribute(key){delete this[key];}});
    return elements.get(id);
  };
  const ctx=vm.createContext({
    document:{getElementById:get,addEventListener(){}},
    window:{dispatchEvent(e){events.push(e.type);}},
    Event,URL,URLSearchParams,Option:function(label,value){this.label=label;this.value=value;},
    setTimeout,confirm:()=>true,prompt:()=>null,
    fetch:async(url,opts)=>{
      const u=new URL(url,"https://test.invalid"),id=u.searchParams.get("account"),route=u.pathname.split("/").at(-1);
      calls.push({route,id,body:opts.body});
      let body;
      if(route==="accounts")body={accounts:members};
      else if(route==="status")body={configured:true,connected:true,can_refresh:true,expires_at:Date.now()+10000,auto_enabled:false,last_result:{status:"done"}};
      else if(route==="start")body={url:"https://accounts.lidl.com/connect/authorize?state=demo"};
      else if(route==="sync")body={status:"done",loaded:1,skipped:0,pages:1};
      else if(route==="disconnect")body={connected:false};
      else assert.fail("unexpected route "+route);
      return new Response(JSON.stringify(body),{headers:{"content-type":"application/json"}});
    }
  });
  vm.runInContext(source,ctx);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(get("lidl-account").value,"main");
  get("lidl-account").value=second.id;await get("lidl-account").onchange();
  await get("lidl-start").onclick();
  assert.equal(calls.findLast(x=>x.route==="start").id,second.id);
  assert.equal(get("lidl-login-steps").hidden,false);
  get("lidl-account").value="main";await get("lidl-account").onchange();
  assert.equal(get("lidl-login-steps").hidden,true);
  await get("lidl-sync-all").onclick();
  assert.deepEqual(calls.filter(x=>x.route==="sync").map(x=>x.id),["main",second.id]);
  assert.ok(get("lidl-status").textContent.includes("First"));
  assert.ok(get("lidl-status").textContent.includes("Second"));
  assert.ok(events.includes("retailomnix:receipts-updated"));
});
