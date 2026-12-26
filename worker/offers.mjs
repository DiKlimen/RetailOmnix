import { boundedText } from "./storage.mjs";

export const OFFERS_CRON="15 5 * * *";
const BASE="https://offers.lidlplus.com/app/api/v4/DE/";
const MAX_BYTES=1024*1024, INTERVAL=120000, ARCHIVE_BATCH=5;
const STORE=/^DE[0-9]{1,8}$/, ARTICLE=/^[0-9A-Za-z._-]{1,64}$/;
const enc=new TextEncoder();
const schema=[
  `CREATE TABLE IF NOT EXISTS lidl_offer_snapshots_v1 (
    id INTEGER PRIMARY KEY AUTOINCREMENT, store_id TEXT NOT NULL, captured_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL, fingerprint TEXT NOT NULL, offers_json TEXT NOT NULL,
    offer_count INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS lidl_offer_snapshots_store_v1 ON lidl_offer_snapshots_v1(store_id,id DESC)`,
  `CREATE TABLE IF NOT EXISTS lidl_offer_stores_v1 (
    store_id TEXT PRIMARY KEY, last_attempt INTEGER, last_success INTEGER, last_error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS lidl_offer_control_v1 (
    id INTEGER PRIMARY KEY CHECK(id=1), auto_store TEXT, enabled INTEGER NOT NULL DEFAULT 0,
    pause_reason TEXT, cooldown_until INTEGER NOT NULL DEFAULT 0,
    lock_owner TEXT, lock_until INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS lidl_offer_images_v1 (
    article_id TEXT PRIMARY KEY, image_url TEXT NOT NULL, title TEXT NOT NULL,
    store_id TEXT NOT NULL, offer_id TEXT NOT NULL, observed_at INTEGER NOT NULL
  )`
];
class Problem extends Error {
  constructor(code,status=409,upstream=null){super(code);this.code=code;this.status=status;this.upstream=upstream;}
}
const validStore=value=>typeof value==="string"&&STORE.test(value);
const trim=(v,n=1000)=>typeof v==="string"?v.trim().slice(0,n):"";
export function validImage(value){
  try{
    const u=new URL(value);
    return u.protocol==="https:"&&u.hostname==="static-coupons.lidlplus.com"&&!u.port&&!u.username&&!u.password&&!u.hash&&u.pathname.startsWith("/images/promotions/DE/")&&value.length<=2048;
  }catch{return false;}
}
const time=value=>typeof value==="string"&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
const cents=v=>typeof v==="number"&&Number.isFinite(v)&&v>=0&&v<=100000?Math.round(v*100):null;
export function normalizeOffers(payload){
  if(!payload||!Array.isArray(payload.offers)||payload.offers.length>500||
     !Number.isSafeInteger(payload.totalOffers)||payload.totalOffers!==payload.offers.length)throw new Problem("offers_format",502);
  const seen=new Set(), output=[];
  for(const o of payload.offers){
    if(!o||typeof o.id!=="string"||!o.id||o.id.length>120||seen.has(o.id)||
       !Array.isArray(o.productIds)||o.productIds.length>500||
       o.productIds.some(i=>typeof i!=="string"||!ARTICLE.test(i)))throw new Problem("offers_format",502);
    seen.add(o.id);
    const start=time(o.startValidityDateUTC||o.startValidityDate),end=time(o.endValidityDateUTC||o.endValidityDate);
    if(!start||!end||start>end||!trim(o.title,300))throw new Problem("offers_format",502);
    const price=o.priceBox||{};
    output.push({
      id:o.id,title:trim(o.title,300),brand:trim(o.brand,200),category:trim(o.category,100),
      productIds:[...new Set(o.productIds)].sort(),type:trim(o.offerType,100),channel:trim(o.redemptionChannel,100),
      imageUrl:validImage(o.imageUrl)?o.imageUrl:null, imageAlt:trim(o.imageAltText,300),
      start,end,packaging:trim(o.packaging,2000),pricePerUnit:trim(o.pricePerUnit,500),
      priceCents:cents(price.largePartNumeric),oldCents:cents(price.smallPartNumeric),
      priceText:trim(price.largePartString,200),oldText:trim(price.smallPartString,200),
      symbol:trim(price.priceSymbol,30),discount:trim(price.discountMessage,200),
      strikethrough:price.strikethrough===true,hasAsterisk:price.hasAsterisk===true
    });
  }
  return output.sort((a,b)=>a.id.localeCompare(b.id));
}
async function initialize(db){
  await db.batch([...schema.map(s=>db.prepare(s)),db.prepare("INSERT OR IGNORE INTO lidl_offer_control_v1(id) VALUES(1)")]);
}
const control=db=>db.prepare("SELECT * FROM lidl_offer_control_v1 WHERE id=1").first();
const storeStatus=(db,store)=>db.prepare("SELECT * FROM lidl_offer_stores_v1 WHERE store_id=?").bind(store).first();
async function setAuto(db,enabled,store=null,reason=null){
  await db.prepare("UPDATE lidl_offer_control_v1 SET enabled=?,auto_store=?,pause_reason=? WHERE id=1").bind(enabled?1:0,store,reason).run();
}
async function withLease(db,now,action){
  const owner=crypto.randomUUID(),t=now();
  const lock=await db.prepare("UPDATE lidl_offer_control_v1 SET lock_owner=?,lock_until=? WHERE id=1 AND lock_until<=?").bind(owner,t+90000,t).run();
  if(lock.meta?.changes!==1)throw new Problem("offers_busy");
  try{return await action();}finally{try{await db.prepare("UPDATE lidl_offer_control_v1 SET lock_owner=NULL,lock_until=0 WHERE id=1 AND lock_owner=?").bind(owner).run();}catch{}}
}
async function hash(text){
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(text))),n=>n.toString(16).padStart(2,"0")).join("");
}
async function persist(db,store,list,t){
  const raw=JSON.stringify(list);
  if(enc.encode(raw).length>MAX_BYTES)throw new Problem("offers_format",502);
  const digest=await hash(raw);
  const previous=await db.prepare("SELECT id,fingerprint FROM lidl_offer_snapshots_v1 WHERE store_id=? ORDER BY id DESC LIMIT 1").bind(store).first();
  const same=previous?.fingerprint===digest;
  const snapshot=same?
    db.prepare("UPDATE lidl_offer_snapshots_v1 SET last_seen_at=? WHERE id=?").bind(t,previous.id):
    db.prepare("INSERT INTO lidl_offer_snapshots_v1(store_id,captured_at,last_seen_at,fingerprint,offers_json,offer_count) VALUES(?,?,?,?,?,?)").bind(store,t,t,digest,raw,list.length);
  // Only one-product offers qualify for the persistent catalog illustration. The displayed
  // image is explicitly an offer illustration, not proof of a particular package variant.
  const images=db.prepare(`INSERT INTO lidl_offer_images_v1(article_id,image_url,title,store_id,offer_id,observed_at)
      SELECT json_extract(value,'$.productIds[0]'),json_extract(value,'$.imageUrl'),json_extract(value,'$.title'),?,json_extract(value,'$.id'),?
      FROM json_each(?)
      WHERE json_array_length(value,'$.productIds')=1 AND json_extract(value,'$.imageUrl') IS NOT NULL
        AND json_extract(value,'$.type')='StoreSpecialPriceDiscount'
      ON CONFLICT(article_id) DO UPDATE SET image_url=excluded.image_url,title=excluded.title,
        store_id=excluded.store_id,offer_id=excluded.offer_id,observed_at=excluded.observed_at
      WHERE excluded.observed_at>=lidl_offer_images_v1.observed_at`).bind(store,t,raw);
  const mark=db.prepare("UPDATE lidl_offer_stores_v1 SET last_success=?,last_error=NULL WHERE store_id=?").bind(t,store);
  // A snapshot, its image links and the last successful check are committed together.
  await db.batch([snapshot,images,mark]);
  return {status:"ok",store,offers:list.length,articles:new Set(list.flatMap(o=>o.productIds)).size,changed:!same,checked_at:t};
}
function retryAfter(response,now){
  const value=response.headers.get("retry-after");
  const seconds=value&&/^\d+$/.test(value)?Number(value):Math.ceil((Date.parse(value||"")-now())/1000);
  return Math.max(INTERVAL,Number.isFinite(seconds)?Math.min(seconds,Math.floor((8640000000000000-now())/1000))*1000:INTERVAL);
}
export function createOffersHandler({fetcher=(...args)=>fetch(...args),now=()=>Date.now()}={}){
  async function collect(db,store,source){
    const cfg=await control(db);
    if(cfg.cooldown_until>now())throw new Problem("offers_cooldown",429);
    const t=now();
    // Prevent unattended retries if Worker terminates. A manual retry requires explicit action.
    if(source==="auto")await setAuto(db,false,store,"offers_interrupted");
    await db.batch([
      db.prepare("UPDATE lidl_offer_control_v1 SET cooldown_until=? WHERE id=1").bind(t+INTERVAL),
      db.prepare(`INSERT INTO lidl_offer_stores_v1(store_id,last_attempt,last_error) VALUES(?,?,'offers_interrupted')
        ON CONFLICT(store_id) DO UPDATE SET last_attempt=excluded.last_attempt,last_error=excluded.last_error`).bind(store,t)
    ]);
    try{
      let response;
      try{response=await fetcher(BASE+store+"/offers",{method:"GET",headers:{Accept:"application/json","Accept-Language":"de-DE"},redirect:"manual",signal:AbortSignal.timeout(12000)});}
      catch{throw new Problem("offers_network",502);}
      if(!response.ok){
        if(response.status===429)await db.prepare("UPDATE lidl_offer_control_v1 SET cooldown_until=? WHERE id=1").bind(now()+retryAfter(response,now)).run();
        try{await response.body?.cancel();}catch{}
        throw new Problem(response.status===429?"offers_rate_limited":response.status===403?"offers_denied":"offers_upstream",response.status===429?429:502,response.status);
      }
      let list;
      try{list=normalizeOffers(JSON.parse(await boundedText(response,MAX_BYTES)));}catch(e){throw e instanceof Problem?e:new Problem("offers_format",502);}
      const result=await persist(db,store,list,now());
      if(source==="auto")await setAuto(db,true,store);
      return result;
    }catch(e){
      const error=e instanceof Problem?e:new Problem("database_unavailable",503);
      try{
        await db.prepare("UPDATE lidl_offer_stores_v1 SET last_error=? WHERE store_id=?").bind(error.code,store).run();
        const active=await control(db);
        if(active.enabled||source==="auto")await setAuto(db,false,active.auto_store||store,error.code);
      }catch{}
      throw error;
    }
  }
  async function scheduled(env){
    const db=env.DB;
    try{
      await initialize(db);
      if(!(await control(db)).enabled)return {status:"skipped",reason:"disabled"};
      return await withLease(db,now,async()=>{
        const cfg=await control(db);
        if(!cfg.enabled||!validStore(cfg.auto_store))return {status:"skipped",reason:"disabled"};
        if(cfg.cooldown_until>now())return {status:"skipped",reason:"cooldown"};
        return collect(db,cfg.auto_store,"auto");
      });
    }catch(e){return {status:"error",reason:e instanceof Problem?e.code:"database_unavailable"};}
  }
  async function handle(request,env,url,json){
    try{
      const route=url.pathname.split("/").at(-1);
      const methods={status:"GET",snapshots:"GET",snapshot:"GET",archive:"GET",images:"GET",article:"GET",sync:"POST",auto:"POST"};
      if(!Object.hasOwn(methods,route))return json({error:"not_found"},404);
      if(request.method!==methods[route])return json({error:"method_not_allowed"},405,{Allow:methods[route]});
      if(request.method==="POST"&&(request.headers.get("origin")!==url.origin||!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")||"")))return json({error:"invalid_origin"},403);
      const db=env.DB;
      await initialize(db);
      if(route==="status"){
        const c=await control(db),stores=(await db.prepare("SELECT * FROM lidl_offer_stores_v1 ORDER BY store_id").all()).results||[];
        return json({auto_enabled:!!c.enabled,auto_store:c.auto_store,pause_reason:c.pause_reason,cooldown_until:c.cooldown_until,stores});
      }
      if(route==="images"){
        const after=url.searchParams.get("after")||"";
        if(after&&!ARTICLE.test(after))throw new Problem("offers_invalid",400);
        const rows=(await db.prepare("SELECT article_id,image_url,title,observed_at FROM lidl_offer_images_v1 WHERE article_id>? ORDER BY article_id LIMIT 251").bind(after).all()).results||[];
        return json({rows:rows.slice(0,250),next:rows.length>250?rows[249].article_id:null});
      }
      if(route==="article"){
        const article=url.searchParams.get("article");
        if(typeof article!=="string"||!ARTICLE.test(article))throw new Problem("offers_invalid",400);
        const rows=(await db.prepare(`SELECT s.store_id,s.captured_at,s.last_seen_at,o.value AS offer_json
          FROM lidl_offer_snapshots_v1 s JOIN json_each(s.offers_json) o
          WHERE EXISTS (SELECT 1 FROM json_each(o.value,'$.productIds') a WHERE a.value=?)
          ORDER BY s.id DESC LIMIT 101`).bind(article).all()).results||[];
        return json({rows:rows.slice(0,100).map(r=>({store_id:r.store_id,captured_at:r.captured_at,last_seen_at:r.last_seen_at,offer:JSON.parse(r.offer_json)})),truncated:rows.length>100});
      }
      if(route==="archive"){
        const store=url.searchParams.get("store"),before=url.searchParams.get("before");
        if(!validStore(store)||before!==null&&(!/^\d+$/.test(before)||!Number.isSafeInteger(Number(before))||Number(before)<=0))throw new Problem("offers_invalid",400);
        // Read a bounded batch of saved snapshots, not the live Lidl API. Exact
        // duplicate normalized offers are collapsed; price/condition changes remain.
        const snapshots=(await db.prepare("SELECT id FROM lidl_offer_snapshots_v1 WHERE store_id=? AND id<? ORDER BY id DESC LIMIT ?")
          .bind(store,before===null?Number.MAX_SAFE_INTEGER:Number(before),ARCHIVE_BATCH+1).all()).results||[];
        const ids=snapshots.slice(0,ARCHIVE_BATCH),asOf=new Date(now()).toISOString();
        if(!ids.length)return json({rows:[],next:null,as_of:asOf});
        const rows=(await db.prepare(`SELECT o.value AS offer_json
          FROM lidl_offer_snapshots_v1 s JOIN json_each(s.offers_json) o
          WHERE s.store_id=? AND s.id>=? AND s.id<=? AND json_extract(o.value,'$.end')<?
          GROUP BY o.value ORDER BY json_extract(o.value,'$.end') DESC,o.value`)
          .bind(store,ids.at(-1).id,ids[0].id,asOf).all()).results||[];
        return json({rows:rows.map(r=>JSON.parse(r.offer_json)),next:snapshots.length>ARCHIVE_BATCH?ids.at(-1).id:null,as_of:asOf});
      }
      if(route==="snapshots"||route==="snapshot"){
        const store=url.searchParams.get("store");
        if(!validStore(store))throw new Problem("offers_invalid",400);
        if(route==="snapshots"){
          const before=url.searchParams.get("before");
          if(before!==null&&(!/^\d+$/.test(before)||!Number.isSafeInteger(Number(before))||Number(before)<=0))throw new Problem("offers_invalid",400);
          const rows=(await db.prepare("SELECT id,captured_at,last_seen_at,offer_count FROM lidl_offer_snapshots_v1 WHERE store_id=? AND id<? ORDER BY id DESC LIMIT 31").bind(store,before===null?Number.MAX_SAFE_INTEGER:Number(before)).all()).results||[];
          return json({rows:rows.slice(0,30),next:rows.length>30?rows[29].id:null});
        }
        const id=url.searchParams.get("id");
        if(id!==null&&(!/^\d+$/.test(id)||!Number.isSafeInteger(Number(id))||Number(id)<=0))throw new Problem("offers_invalid",400);
        const row=id===null?
          await db.prepare("SELECT * FROM lidl_offer_snapshots_v1 WHERE store_id=? ORDER BY id DESC LIMIT 1").bind(store).first():
          await db.prepare("SELECT * FROM lidl_offer_snapshots_v1 WHERE store_id=? AND id=?").bind(store,Number(id)).first();
        return json({snapshot:row?{id:row.id,captured_at:row.captured_at,last_seen_at:row.last_seen_at,offers:JSON.parse(row.offers_json)}:null});
      }
      let input;
      try{input=JSON.parse(await boundedText(request,4096));}catch{throw new Problem("offers_invalid",400);}
      return json(await withLease(db,now,async()=>{
        if(route==="auto"){
          if(typeof input?.enabled!=="boolean")throw new Problem("offers_invalid",400);
          if(!input.enabled){await setAuto(db,false);return {auto_enabled:false};}
          if(!validStore(input.store))throw new Problem("offers_invalid",400);
          const st=await storeStatus(db,input.store);
          if(!st?.last_success||st.last_error)throw new Problem("offers_check_required");
          await setAuto(db,true,input.store);
          return {auto_enabled:true,auto_store:input.store};
        }
        if(!validStore(input?.store))throw new Problem("offers_invalid",400);
        return collect(db,input.store,"manual");
      }));
    }catch(e){
      const err=e instanceof Problem?e:new Problem("database_unavailable",503);
      return json({error:err.code,...(err.upstream!==null?{upstream_status:err.upstream}:{})},err.status);
    }
  }
  handle.scheduled=scheduled;
  return handle;
}
export const handleOffers=createOffersHandler();
