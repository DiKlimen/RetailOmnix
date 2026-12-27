import { boundedText } from './storage.mjs';

// KaufDA is a public, undocumented read-only source. Keep all personal data local.
export const CATALOG_CRON = '35 */6 * * *';
const SHELF='https://www.kaufda.de/api/shelf', VIEW='https://content-viewer-be.kaufda.de/v1/brochures/';
const OFF='https://world.openfoodfacts.org/cgi/search.pl';
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i, HASH=/^[a-f0-9]{64}$/;
const enc=new TextEncoder(), MAX_UPSTREAM=20*1024*1024, PAUSE=2500;
const TRANSLATOR='@cf/meta/m2m100-1.2b', TRANSLATION_LIMIT=80, TRANSLATION_CHARS=1100;
const schema=[
 `CREATE TABLE IF NOT EXISTS kd_brochures_v1 (region TEXT NOT NULL,id TEXT NOT NULL,retailer TEXT NOT NULL,meta TEXT NOT NULL,discovered_at INTEGER NOT NULL,PRIMARY KEY(region,id))`,
 `CREATE TABLE IF NOT EXISTS kd_snapshots_v1 (id TEXT PRIMARY KEY,region TEXT NOT NULL,brochure_id TEXT NOT NULL,captured_at INTEGER NOT NULL,last_seen_at INTEGER NOT NULL,offer_count INTEGER NOT NULL,product_count INTEGER NOT NULL,meta TEXT NOT NULL)`,
 `CREATE INDEX IF NOT EXISTS kd_snapshot_catalog_v1 ON kd_snapshots_v1(region,brochure_id,captured_at DESC)`,
 `CREATE TABLE IF NOT EXISTS kd_offers_v1 (snapshot_id TEXT NOT NULL,id TEXT NOT NULL,page INTEGER NOT NULL,offer TEXT NOT NULL,PRIMARY KEY(snapshot_id,id))`,
 `CREATE TABLE IF NOT EXISTS kd_products_v1 (snapshot_id TEXT NOT NULL,offer_id TEXT NOT NULL,position INTEGER NOT NULL,product_key TEXT NOT NULL,term TEXT NOT NULL,brand TEXT NOT NULL,PRIMARY KEY(snapshot_id,offer_id,position))`,
 `CREATE INDEX IF NOT EXISTS kd_products_key_v1 ON kd_products_v1(product_key)`,
 `CREATE TABLE IF NOT EXISTS kd_links_v1 (product_key TEXT NOT NULL,gtin TEXT NOT NULL,confirmed_at INTEGER NOT NULL,PRIMARY KEY(product_key,gtin))`,
 `CREATE INDEX IF NOT EXISTS kd_links_gtin_v1 ON kd_links_v1(gtin)`,
 `CREATE TABLE IF NOT EXISTS kd_reference_v1 (gtin TEXT NOT NULL,source TEXT NOT NULL,name TEXT NOT NULL,brand TEXT NOT NULL,quantity TEXT NOT NULL,search TEXT NOT NULL,PRIMARY KEY(gtin,source))`,
 `CREATE TABLE IF NOT EXISTS kd_reference_terms_v1 (term TEXT NOT NULL,gtin TEXT NOT NULL,source TEXT NOT NULL,PRIMARY KEY(term,gtin,source))`,
 `CREATE TABLE IF NOT EXISTS kd_page_assets_v1 (snapshot_id TEXT PRIMARY KEY,images TEXT NOT NULL)`,
 `CREATE TABLE IF NOT EXISTS kd_translations_v1 (key TEXT PRIMARY KEY,translation TEXT NOT NULL)`,
 `CREATE TABLE IF NOT EXISTS kd_translation_quota_v1 (id INTEGER PRIMARY KEY CHECK(id=1),day TEXT NOT NULL,used INTEGER NOT NULL)`,
 `CREATE TABLE IF NOT EXISTS kd_control_v1 (id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 0,region TEXT,retailers TEXT,lock_until INTEGER NOT NULL DEFAULT 0,lock_owner TEXT,cooldown_until INTEGER NOT NULL DEFAULT 0,off_until INTEGER NOT NULL DEFAULT 0,last_success INTEGER,last_error TEXT)`
];
class Problem extends Error{constructor(code,status=400,upstream=null){super(code);this.code=code;this.status=status;this.upstream=upstream;}}
const invalid=()=>new Problem('catalog_invalid');
const format=()=>new Problem('catalog_format',502);
const clean=(v,n=1000)=>typeof v==='string'?v.trim().slice(0,n):'';
const time=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))?new Date(v).toISOString():null;
const cents=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=100000?Math.round(v*100):null;
const safeImg=v=>{try{const u=new URL(v);return u.protocol==='https:'&&u.hostname==='content-media.bonial.biz'&&!u.username&&!u.password&&!u.port&&!u.hash&&v.length<=2048?v:null;}catch{return null;}};
export const normalizeText=v=>String(v??'').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/ß/g,'ss').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
export function validGTIN(v){if(typeof v!=='string'||!/^\d{8}$|^\d{12,14}$/.test(v)||/^0+$/.test(v))return false;let sum=0;for(let i=v.length-2,w=3;i>=0;i--,w=4-w)sum+=Number(v[i])*w;return (10-sum%10)%10===Number(v.at(-1));}
const canonicalGTIN=v=>validGTIN(v)?v.padStart(14,'0'):null;
const regionOf=(lat,lng)=>{if(typeof lat!=='number'||typeof lng!=='number'||!Number.isFinite(lat)||!Number.isFinite(lng)||lat<47||lat>55.2||lng<5.5||lng>15.5)throw invalid();return `${lat.toFixed(2)},${lng.toFixed(2)}`;};
function parseRegion(s){if(typeof s!=='string')throw invalid();const a=s.split(',');if(a.length!==2||a.some(x=>!/^\d{1,2}\.\d{2}$/.test(x))||regionOf(+a[0],+a[1])!==s)throw invalid();return a;}
const queryRegion=s=>{const [lat,lng]=parseRegion(s);return new URLSearchParams({lat,lng});};
const terms=v=>[...new Set(normalizeText(v).split(' ').filter(x=>x.length>2))];
const termOf=v=>terms(v).sort((a,b)=>b.length-a.length||a.localeCompare(b))[0]||'';
const productKey=(retailer,p)=>JSON.stringify([normalizeText(retailer),normalizeText(p.brand),normalizeText(p.name),normalizeText(p.description)]);
export function normalizeShelf(payload){
 if(!Array.isArray(payload?.contents)||payload.contents.length>200)throw format();
 const map=new Map();for(const x of payload.contents){const c=x?.content;if(c?.type!=='BROCHURE')continue;
 const start=time(c.validFrom),end=time(c.validUntil),retailer=clean(c.publisher?.name,160);
 if(!UUID.test(c.contentId??'')||!retailer||!start||!end||start>end||!Number.isInteger(c.pageCount)||c.pageCount<1||c.pageCount>500)throw format();
 const s=c.closestStore||{};map.set(c.contentId,{id:c.contentId,retailer,title:clean(c.title,300),start,end,published:time(c.publishedFrom),pages:c.pageCount,image:safeImg(c.brochureImage?.url),store:[clean(s.street,160),clean(s.streetNumber,30),clean(s.zip,20),clean(s.city,160)].filter(Boolean).join(' ')});
 }return [...map.values()];
}
export function normalizeCatalog(payload,meta){
 if(!Array.isArray(payload?.contents)||payload.contents.length!==meta.pages)throw format();
 const seenPages=new Set(),map=new Map();
 for(const page of payload.contents){if(!Number.isInteger(page?.number)||page.number<0||page.number>=meta.pages||seenPages.has(page.number)||!Array.isArray(page.offers))throw format();seenPages.add(page.number);
 for(const slot of page.offers){const o=slot?.content;if(!o||!UUID.test(o.id??'')||!Array.isArray(o.products)||!o.products.length||o.products.length>100||!Array.isArray(o.deals)||o.deals.length>100)throw format();
 if(o.parentContent?.id!==meta.id)throw format();
 const profiles=(o.publicationProfiles||[]).map(p=>({start:time(p.validity?.startDate),end:time(p.validity?.endDate)})).filter(p=>p.start&&p.end&&p.start<=p.end);
 if(!profiles.length)profiles.push({start:meta.start,end:meta.end});
 const products=o.products.map(p=>{const product={name:clean(p.name,300),brand:clean(p.brandName,150),description:Array.isArray(p.description)?p.description.map(d=>clean(d?.paragraph,1000)).filter(Boolean).join(' · ').slice(0,2000):clean(p.description,2000),category:(Array.isArray(p.categoryPaths)?p.categoryPaths:[]).map(c=>clean(c.name,200)).filter(Boolean),image:(p.images||[]).map(i=>safeImg(i.url)).find(Boolean)||null,gtin:canonicalGTIN(p.gtin??p.ean??p.barcode)};if(!product.name)throw format();product.key=productKey(meta.retailer,product);product.term=termOf(product.name);product.brandKey=normalizeText(product.brand);return product;});
 const deals=o.deals.map(d=>({type:clean(d.type,80),min:cents(d.min),max:cents(d.max),currency:clean(d.currencyCode,8),unit:clean(d.priceByBaseUnit,300),description:clean(d.description,500),frequency:clean(d.frequency,50),conditions:(Array.isArray(d.conditions)?d.conditions:[]).map(c=>({text:clean(c?.other,500),loyalty:clean(c?.loyaltyProgram?.name,100),isCard:c?.loyaltyProgram?.isCard===true})).filter(c=>c.text||c.loyalty)}));
 const offer={id:o.id,page:page.number+1,pages:[page.number+1],image:safeImg(o.image),products,deals,discount:o.discountLabel?{type:clean(o.discountLabel.type,60),value:clean(String(o.discountLabel.value??''),60)}:null,profiles,area:o.parentContent?.page?.area||null};
 if(map.has(o.id)){const prev=map.get(o.id);if(JSON.stringify(prev.products)!==JSON.stringify(products)||JSON.stringify(prev.deals)!==JSON.stringify(deals)||JSON.stringify(prev.profiles)!==JSON.stringify(profiles))throw format();prev.pages.push(offer.page);prev.page=Math.min(prev.page,offer.page);continue;}
 map.set(o.id,offer);
 }}if(map.size>4500)throw format();return [...map.values()].sort((a,b)=>a.page-b.page||a.id.localeCompare(b.id));
}
// Pages have independent image assets; choose the largest size advertised by KaufDA.
export function normalizePageImages(payload,meta){
 const result=Array(meta.pages).fill(null),seen=new Set();
 if(!Array.isArray(payload?.contents)||payload.contents.length!==meta.pages)throw format();
 for(const p of payload.contents){
  if(!Number.isInteger(p?.number)||p.number<0||p.number>=meta.pages||seen.has(p.number))throw format();seen.add(p.number);
  const candidates=(Array.isArray(p.images)?p.images:[]).flatMap(i=>{const url=safeImg(i?.url),m=typeof i?.size==='string'&&i.size.match(/^(\d{1,5})x(\d{1,5})$/);return url?[{url,area:m?+m[1]*+m[2]:0}]:[];}).sort((a,b)=>b.area-a.area);
  result[p.number]=candidates[0]?.url||null;
 }
 return result;
}
// Only public offer fields enter the model. Prices, dates and loyalty identifiers remain original.
export function translationParts(o){
 const lines=[],seen=new Set(),add=v=>{if(typeof v==='string'&&v.trim()&&!seen.has(v.trim())){seen.add(v.trim());lines.push(v.trim());}};
 for(const p of o.products){add([p.brand,p.name].filter(Boolean).join(' '));add(p.description);for(const c of p.category)add(c);}
 for(const d of o.deals){for(const c of d.conditions){add(c.loyalty);add(c.text);}add(d.description);add(d.unit);}
 return lines;
}
export function splitTranslation(lines){
 const original=lines.join('\n'), chunks=[];
 if(original.length>6000)throw new Problem('catalog_translation_too_long',413);
 for(let remaining=original;remaining;){let i=remaining.length<=TRANSLATION_CHARS?remaining.length:remaining.lastIndexOf('\n',TRANSLATION_CHARS)+1;
  if(i<TRANSLATION_CHARS/2&&remaining.length>TRANSLATION_CHARS){i=remaining.lastIndexOf(' ',TRANSLATION_CHARS)+1;if(i<TRANSLATION_CHARS/2)i=TRANSLATION_CHARS;}
  const part=remaining.slice(0,i).trim();if(part)chunks.push(part);remaining=remaining.slice(i);
 }
 return chunks;
}
const hash=async s=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(s))),x=>x.toString(16).padStart(2,'0')).join('');
const initialize=db=>db.batch([...schema.map(s=>db.prepare(s)),db.prepare('INSERT OR IGNORE INTO kd_control_v1(id) VALUES(1)')]);
const control=db=>db.prepare('SELECT * FROM kd_control_v1 WHERE id=1').first();
const all=async(stmt)=>(await stmt.all()).results||[];
const setAuto=(db,enabled,error=null)=>db.prepare('UPDATE kd_control_v1 SET enabled=?,last_error=? WHERE id=1').bind(enabled?1:0,error).run();
async function lease(db,now,action){const owner=crypto.randomUUID(),t=now();const lock=await db.prepare('UPDATE kd_control_v1 SET lock_owner=?,lock_until=? WHERE id=1 AND lock_until<=?').bind(owner,t+90000,t).run();if(lock.meta?.changes!==1)throw new Problem('catalog_busy',409);try{return await action();}finally{await db.prepare('UPDATE kd_control_v1 SET lock_owner=NULL,lock_until=0 WHERE id=1 AND lock_owner=?').bind(owner).run();}}
function batches(list,n){const out=[];for(let i=0;i<list.length;i+=n)out.push(list.slice(i,i+n));return out;}
export function createCatalogHandler({fetcher=(...a)=>fetch(...a),now=()=>Date.now()}={}){
 async function get(db,url,off=false){const cfg=await control(db);if((off?cfg.off_until:cfg.cooldown_until)>now())throw new Problem('catalog_cooldown',429);const field=off?'off_until':'cooldown_until';
 await db.prepare(`UPDATE kd_control_v1 SET ${field}=? WHERE id=1`).bind(now()+(off?7000:PAUSE)).run();let response;
 try{response=await fetcher(url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(20000),headers:{Accept:'application/json','Accept-Language':'de-DE','User-Agent':'RetailOmnix/0.5 (https://github.com/DiKlimen/RetailOmnix)'}});}catch{throw new Problem('catalog_network',502);}
 if(!response.ok){if(response.status===429||response.status===403){const h=response.headers.get('retry-after'),delay=h&&/^\d+$/.test(h)?Number(h)*1000:Date.parse(h||'')-now();await db.prepare(`UPDATE kd_control_v1 SET ${field}=? WHERE id=1`).bind(now()+Math.max(60000,Number.isFinite(delay)?Math.min(delay,86400000):60000)).run();}try{await response.body?.cancel();}catch{}throw new Problem(response.status===429?'catalog_rate_limited':response.status===403?'catalog_denied':'catalog_upstream',response.status===429?429:502,response.status);}
 try{return JSON.parse(await boundedText(response,off?2*1024*1024:MAX_UPSTREAM));}catch{throw format();}
 }
 async function discover(db,region,auto=false){const qs=queryRegion(region);qs.set('size','100');qs.set('page','0');qs.set('sectorIds','');const raw=await get(db,SHELF+'?'+qs);const rows=normalizeShelf(raw);if(!rows.length)throw format();
 // The public shelf returned one page for Nuremberg. Fail visibly on additional pages instead of pretending completeness.
 const pages=raw.page?.totalPages??raw.totalPages??1;if(pages>1)throw new Problem('catalog_shelf_more',502);
 const t=now();const stmt=db.prepare(`INSERT INTO kd_brochures_v1(region,id,retailer,meta,discovered_at) SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.retailer'),value,? FROM json_each(?) WHERE 1 ON CONFLICT(region,id) DO UPDATE SET retailer=excluded.retailer,meta=excluded.meta,discovered_at=excluded.discovered_at`).bind(region,t,JSON.stringify(rows));await stmt.run();return {region,brochures:rows.length,retailers:[...new Set(rows.map(r=>r.retailer))].sort(),checked_at:t};}
 async function sync(db,region,id){parseRegion(region);if(!UUID.test(id??''))throw invalid();const row=await db.prepare('SELECT meta FROM kd_brochures_v1 WHERE region=? AND id=?').bind(region,id).first();if(!row)throw new Problem('catalog_discover_first',409);const meta=JSON.parse(row.meta),qs=queryRegion(region);qs.set('partner','kaufda_web');const raw=await get(db,VIEW+id+'/pages?'+qs);const offers=normalizeCatalog(raw,meta);if(!offers.length)throw format();const t=now(),snapshot=await hash(JSON.stringify([region,id,meta,offers])),count=offers.reduce((n,o)=>n+o.products.length,0);
 const pageAssets=db.prepare('INSERT OR IGNORE INTO kd_page_assets_v1(snapshot_id,images) VALUES(?,?)').bind(snapshot,JSON.stringify(normalizePageImages(raw,meta)));
 const old=await db.prepare('SELECT id FROM kd_snapshots_v1 WHERE id=?').bind(snapshot).first();if(old){await db.batch([db.prepare('UPDATE kd_snapshots_v1 SET last_seen_at=? WHERE id=?').bind(t,snapshot),pageAssets]);return {snapshot,offers:offers.length,products:count,changed:false};}
 const stmts=[db.prepare('INSERT INTO kd_snapshots_v1(id,region,brochure_id,captured_at,last_seen_at,offer_count,product_count,meta) VALUES(?,?,?,?,?,?,?,?)').bind(snapshot,region,id,t,t,offers.length,count,JSON.stringify(meta)),pageAssets];
 for(const batch of batches(offers,125)){const data=JSON.stringify(batch);if(enc.encode(data).length>1024*1024)throw format();stmts.push(db.prepare(`INSERT INTO kd_offers_v1(snapshot_id,id,page,offer) SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.page'),value FROM json_each(?)`).bind(snapshot,data));stmts.push(db.prepare(`INSERT INTO kd_products_v1(snapshot_id,offer_id,position,product_key,term,brand) SELECT ?,json_extract(o.value,'$.id'),CAST(p.key AS INTEGER),json_extract(p.value,'$.key'),json_extract(p.value,'$.term'),json_extract(p.value,'$.brandKey') FROM json_each(?) o JOIN json_each(o.value,'$.products') p`).bind(snapshot,data));}
 await db.batch(stmts);return {snapshot,offers:offers.length,products:count,changed:true};}
 async function guarded(db,action){try{const r=await action();await db.prepare('UPDATE kd_control_v1 SET last_success=?,last_error=NULL WHERE id=1').bind(now()).run();return r;}catch(e){if(e instanceof Problem&&['catalog_denied','catalog_rate_limited','catalog_network','catalog_format','catalog_upstream','catalog_shelf_more'].includes(e.code))await setAuto(db,false,e.code);throw e;}}
 async function scheduled(env){const db=env.DB;try{await initialize(db);if(!(await control(db)).enabled)return {status:'skipped',reason:'disabled'};return await lease(db,now,async()=>{const cfg=await control(db);if(!cfg.enabled||cfg.cooldown_until>now())return {status:'skipped',reason:'cooldown'};const region=cfg.region,retailers=JSON.parse(cfg.retailers||'[]');parseRegion(region);
 // One bounded request per scheduled run. Rediscover weekly offers every 24h; otherwise import the oldest pending selected brochure.
 const pending=await db.prepare(`SELECT b.id FROM kd_brochures_v1 b WHERE b.region=? AND b.retailer IN (SELECT value FROM json_each(?)) AND json_extract(b.meta,'$.end')>=? AND NOT EXISTS(SELECT 1 FROM kd_snapshots_v1 s WHERE s.region=b.region AND s.brochure_id=b.id) ORDER BY b.discovered_at,b.id LIMIT 1`).bind(region,JSON.stringify(retailers),new Date(now()).toISOString()).first();
 const last=await db.prepare('SELECT MAX(discovered_at) AS t FROM kd_brochures_v1 WHERE region=?').bind(region).first();if(last?.t&&now()-last.t<=86400000&&!pending)return {status:'skipped',reason:'up_to_date'};await setAuto(db,false,'catalog_interrupted');
 const result=await guarded(db,()=>!last?.t||now()-last.t>86400000||!pending?discover(db,region,true):sync(db,region,pending.id));await setAuto(db,true);return {status:'ok',...result};});}catch(e){return {status:'error',reason:e instanceof Problem?e.code:'database_unavailable'};}}
 async function handle(request,env,url,json){try{const route=url.pathname.split('/').at(-1);const methods={status:'GET',list:'GET',snapshots:'GET',offers:'GET',compare:'GET',candidates:'GET',suggestions:'GET',discover:'POST',sync:'POST',auto:'POST',reference:'POST',confirm:'POST',unconfirm:'POST',off:'POST',page:'POST',translate:'POST'};if(!Object.hasOwn(methods,route))return json({error:'not_found'},404);if(request.method!==methods[route])return json({error:'method_not_allowed'},405,{Allow:methods[route]});if(request.method==='POST'&&(request.headers.get('origin')!==url.origin||!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')||'')))return json({error:'invalid_origin'},403);
 const db=env.DB;await initialize(db);const param=k=>url.searchParams.get(k);const snapshotFor=async id=>{if(!HASH.test(id??''))throw invalid();const s=await db.prepare('SELECT * FROM kd_snapshots_v1 WHERE id=?').bind(id).first();if(!s)throw invalid();return s;};
 if(route==='status'){const c=await control(db);return json({enabled:!!c.enabled,region:c.region,retailers:JSON.parse(c.retailers||'[]'),last_success:c.last_success,last_error:c.last_error,cooldown_until:c.cooldown_until});}
 if(route==='list'){const region=param('region');parseRegion(region);const rows=await all(db.prepare(`SELECT b.meta,b.discovered_at,s.id AS snapshot,s.offer_count,s.product_count,s.captured_at,s.last_seen_at FROM kd_brochures_v1 b LEFT JOIN kd_snapshots_v1 s ON s.id=(SELECT id FROM kd_snapshots_v1 WHERE region=b.region AND brochure_id=b.id ORDER BY last_seen_at DESC,captured_at DESC,id DESC LIMIT 1) WHERE b.region=? ORDER BY b.retailer,json_extract(b.meta,'$.start') DESC`).bind(region));return json({rows:rows.map(r=>({...JSON.parse(r.meta),discovered_at:r.discovered_at,snapshot:r.snapshot,offer_count:r.offer_count,product_count:r.product_count,captured_at:r.captured_at,last_seen_at:r.last_seen_at}))});}
 if(route==='snapshots'){const region=param('region'),id=param('id');parseRegion(region);if(!UUID.test(id??''))throw invalid();return json({rows:await all(db.prepare('SELECT id,captured_at,last_seen_at,offer_count,product_count FROM kd_snapshots_v1 WHERE region=? AND brochure_id=? ORDER BY captured_at DESC LIMIT 100').bind(region,id))});}
 if(route==='offers'){const s=await snapshotFor(param('snapshot')),after=Number(param('after')||0);if(!Number.isInteger(after)||after<0||after>4500)throw invalid();const rows=await all(db.prepare('SELECT offer FROM kd_offers_v1 WHERE snapshot_id=? ORDER BY page,id LIMIT 101 OFFSET ?').bind(s.id,after));const shown=rows.slice(0,100).map(r=>JSON.parse(r.offer));const links=await all(db.prepare('SELECT DISTINCT l.product_key,l.gtin FROM kd_products_v1 p JOIN kd_links_v1 l ON l.product_key=p.product_key WHERE p.snapshot_id=?').bind(s.id));return json({rows:shown,links,next:rows.length>100?after+100:null,meta:JSON.parse(s.meta)});}
 if(route==='compare'){const gtin=canonicalGTIN(param('gtin')),region=param('region');parseRegion(region);if(!gtin)throw invalid();const rows=await all(db.prepare(`SELECT DISTINCT o.offer,s.meta,s.captured_at FROM kd_links_v1 l JOIN kd_products_v1 p ON p.product_key=l.product_key JOIN kd_offers_v1 o ON o.snapshot_id=p.snapshot_id AND o.id=p.offer_id JOIN kd_snapshots_v1 s ON s.id=p.snapshot_id WHERE l.gtin=? AND s.region=? AND s.id=(SELECT id FROM kd_snapshots_v1 WHERE region=s.region AND brochure_id=s.brochure_id ORDER BY last_seen_at DESC,captured_at DESC,id DESC LIMIT 1) ORDER BY s.captured_at DESC LIMIT 201`).bind(gtin,region));return json({rows:rows.slice(0,200).map(r=>({offer:JSON.parse(r.offer),catalog:JSON.parse(r.meta),captured_at:r.captured_at})),truncated:rows.length>200});}
 const product=async input=>{await snapshotFor(input.snapshot);if(!UUID.test(input.offer??'')||!Number.isInteger(input.position)||input.position<0||input.position>99)throw invalid();const r=await db.prepare('SELECT offer FROM kd_offers_v1 WHERE snapshot_id=? AND id=?').bind(input.snapshot,input.offer).first();const p=r&&JSON.parse(r.offer).products[input.position];if(!p)throw invalid();return p;};
 if(route==='suggestions'){const snap=await snapshotFor(param('snapshot')),after=Number(param('after')||0);if(!Number.isInteger(after)||after<0||after>10000)throw invalid();const keys=await all(db.prepare('SELECT product_key,term,brand FROM kd_products_v1 WHERE snapshot_id=? GROUP BY product_key,term,brand ORDER BY product_key LIMIT 51 OFFSET ?').bind(snap.id,after));const selected=keys.slice(0,50);const matches=selected.length?await all(db.prepare(`WITH wanted AS (SELECT json_extract(value,'$.product_key') AS product_key,json_extract(value,'$.term') AS term,json_extract(value,'$.brand') AS brand FROM json_each(?)), ranked AS (SELECT w.product_key,r.gtin,r.source,r.name,r.brand,r.quantity,ROW_NUMBER() OVER (PARTITION BY w.product_key ORDER BY r.gtin) AS rank FROM wanted w JOIN kd_reference_terms_v1 t ON t.term=w.term JOIN kd_reference_v1 r ON r.gtin=t.gtin AND r.source=t.source WHERE w.brand<>'' AND instr(r.search,w.brand)>0) SELECT product_key,gtin,source,name,brand,quantity FROM ranked WHERE rank<=10`).bind(JSON.stringify(selected))):[];return json({rows:matches,checked:selected.length,next:keys.length>50?after+50:null});}
 if(route==='candidates'){const p=await product({snapshot:param('snapshot'),offer:param('offer'),position:Number(param('position'))});const brand=normalizeText(p.brand),term=termOf(p.name);if(!term)return json({rows:[]});const rows=await all(db.prepare(`SELECT r.gtin,r.source,r.name,r.brand,r.quantity FROM kd_reference_terms_v1 t JOIN kd_reference_v1 r ON r.gtin=t.gtin AND r.source=t.source WHERE t.term=? AND (?='' OR instr(r.search,?)>0) LIMIT 100`).bind(term,brand,brand));return json({rows});}
 let input;try{input=JSON.parse(await boundedText(request,route==='reference'?1024*1024:8192));}catch{throw invalid();}
 if(route==='page'||route==='translate'){
  const snap=await snapshotFor(input?.snapshot);
  if(!UUID.test(input?.offer??''))throw invalid();
  const stored=await db.prepare('SELECT offer FROM kd_offers_v1 WHERE snapshot_id=? AND id=?').bind(snap.id,input.offer).first();
  if(!stored)throw invalid();const o=JSON.parse(stored.offer);
  if(route==='page'){
   const page=input.page;if(!Number.isInteger(page)||!o.pages.includes(page))throw invalid();
   const readPages=async()=>{const r=await db.prepare('SELECT images FROM kd_page_assets_v1 WHERE snapshot_id=?').bind(snap.id).first();return r?JSON.parse(r.images):null;};
   let images=await readPages();
   if(images===null)images=await lease(db,now,async()=>{const cached=await readPages();if(cached!==null)return cached;
    // A pre-upgrade snapshot lacks page assets. Read the same brochure once and only
    // attach images if the original snapshot content still matches.
    const meta=JSON.parse(snap.meta),qs=queryRegion(snap.region);qs.set('partner','kaufda_web');
    const raw=await guarded(db,()=>get(db,VIEW+snap.brochure_id+'/pages?'+qs));
    const offers=normalizeCatalog(raw,meta);
    if(await hash(JSON.stringify([snap.region,snap.brochure_id,meta,offers]))!==snap.id)throw new Problem('catalog_page_changed',409);
    const assets=normalizePageImages(raw,meta);
    await db.prepare('INSERT OR IGNORE INTO kd_page_assets_v1(snapshot_id,images) VALUES(?,?)').bind(snap.id,JSON.stringify(assets)).run();return assets;
   });
   const image=safeImg(images[page-1]);if(!image)throw new Problem('catalog_page_missing',404);
   return json({page,image});
  }
  const lines=translationParts(o),chunks=splitTranslation(lines),original=lines.join('\n');
  if(!chunks.length)return json({original,translation:'',cached:true});
  const key=await hash(JSON.stringify([TRANSLATOR,'de','ru',chunks]));
  const cached=await db.prepare('SELECT translation FROM kd_translations_v1 WHERE key=?').bind(key).first();
  if(cached)return json({original,translation:cached.translation,cached:true});
  if(typeof env.AI?.run!=='function')throw new Problem('catalog_translation_unavailable',503);
  // Limit model requests (including failed requests) daily. No automatic translation.
  const day=new Date(now()).toISOString().slice(0,10);
  const claim=await db.batch([db.prepare('INSERT OR IGNORE INTO kd_translation_quota_v1(id,day,used) VALUES(1,?,0)').bind(day),db.prepare('UPDATE kd_translation_quota_v1 SET day=?,used=0 WHERE id=1 AND day<>?').bind(day,day),db.prepare('UPDATE kd_translation_quota_v1 SET used=used+? WHERE id=1 AND used+?<=?').bind(chunks.length,chunks.length,TRANSLATION_LIMIT)]);
  if(claim[2].meta?.changes!==1)throw new Problem('catalog_translation_limit',429);
  const translated=[];
  try{for(const text of chunks){const r=await env.AI.run(TRANSLATOR,{text,source_lang:'de',target_lang:'ru'});const value=r?.translated_text;if(typeof value!=='string'||!value.trim()||value.length>10000)throw Error('translation');translated.push(value.trim());}}
  catch{throw new Problem('catalog_translation_unavailable',502);}
  const translation=translated.join('\n');
  await db.prepare('INSERT OR IGNORE INTO kd_translations_v1(key,translation) VALUES(?,?)').bind(key,translation).run();
  return json({original,translation,cached:false});
 }
 if(route==='reference'){if(!Array.isArray(input?.rows)||input.rows.length<1||input.rows.length>500)throw invalid();const rows=input.rows.flatMap(r=>{const gtin=canonicalGTIN(r.ean);const name=clean(r.name,300),brand=clean(r.brand,150),quantity=clean(r.quantity,300);return gtin&&name?[{gtin,source:'REWE CSV',name,brand,quantity,search:normalizeText([brand,name,quantity].join(' ')),terms:terms([brand,name].join(' '))}]:[];});if(rows.length)await db.batch([db.prepare(`INSERT INTO kd_reference_v1(gtin,source,name,brand,quantity,search) SELECT json_extract(value,'$.gtin'),json_extract(value,'$.source'),json_extract(value,'$.name'),json_extract(value,'$.brand'),json_extract(value,'$.quantity'),json_extract(value,'$.search') FROM json_each(?) WHERE 1 ON CONFLICT(gtin,source) DO UPDATE SET name=excluded.name,brand=excluded.brand,quantity=excluded.quantity,search=excluded.search`).bind(JSON.stringify(rows)),db.prepare(`INSERT OR IGNORE INTO kd_reference_terms_v1(term,gtin,source) SELECT t.value,json_extract(r.value,'$.gtin'),json_extract(r.value,'$.source') FROM json_each(?) r JOIN json_each(r.value,'$.terms') t`).bind(JSON.stringify(rows))]);return json({imported:rows.length,skipped:input.rows.length-rows.length});}
 if(route==='confirm'||route==='unconfirm'){const p=await product(input),gtin=canonicalGTIN(input.gtin);if(!gtin)throw invalid();if(route==='confirm')await db.prepare('INSERT OR IGNORE INTO kd_links_v1(product_key,gtin,confirmed_at) VALUES(?,?,?)').bind(p.key,gtin,now()).run();else await db.prepare('DELETE FROM kd_links_v1 WHERE product_key=? AND gtin=?').bind(p.key,gtin).run();return json({gtin});}
 if(route==='off'){const p=await product(input);return json(await lease(db,now,async()=>{const q=new URLSearchParams({search_terms:[p.brand,p.name].filter(Boolean).join(' '),search_simple:'1',action:'process',json:'1',page_size:'30',fields:'code,product_name,brands,quantity,countries_tags'});const raw=await get(db,OFF+'?'+q,true);if(!Array.isArray(raw.products))throw format();return {rows:raw.products.flatMap(r=>{const gtin=canonicalGTIN(r.code);return gtin?[{gtin,name:clean(r.product_name,300),brand:clean(r.brands,150),quantity:clean(r.quantity,300),source:'Open Food Facts',german:!!r.countries_tags?.includes('en:germany')}]:[];})};}));}
 return json(await lease(db,now,async()=>{if(route==='discover')return guarded(db,()=>discover(db,regionOf(input?.lat,input?.lng)));if(route==='sync')return guarded(db,()=>sync(db,input?.region,input?.id));if(route==='auto'){if(typeof input?.enabled!=='boolean')throw invalid();if(!input.enabled){await setAuto(db,false);return {enabled:false};}parseRegion(input.region);if(!Array.isArray(input.retailers)||!input.retailers.length||input.retailers.length>40||input.retailers.some(x=>typeof x!=='string'||x.length>160))throw invalid();const last=await db.prepare('SELECT COUNT(*) AS n FROM kd_snapshots_v1 WHERE region=?').bind(input.region).first();if(!last?.n)throw new Problem('catalog_sync_first',409);await db.prepare('UPDATE kd_control_v1 SET enabled=1,region=?,retailers=?,last_error=NULL WHERE id=1').bind(input.region,JSON.stringify([...new Set(input.retailers)])).run();return {enabled:true};}throw invalid();}));
 }catch(e){const err=e instanceof Problem?e:new Problem('database_unavailable',503);return json({error:err.code,...(err.upstream!==null?{upstream_status:err.upstream}:{})},err.status);}}
 return {handle,scheduled};
}
export const handleCatalogs=createCatalogHandler();
