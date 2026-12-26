import { boundedText, getReceiptId, validId, knownReceipts, storeReceipt, MAX_RECEIPT_BYTES } from "./storage.mjs";
import RetailEngine from "../docs/engine.js";

const AUTH = "https://accounts.lidl.com/connect/authorize";
const TOKEN = "https://accounts.lidl.com/connect/token";
const TICKETS = "https://tickets.lidlplus.com/api";
const CLIENT = "LidlPlusNativeClient", REDIRECT = "com.lidlplus.app://callback";
const SCOPE = "openid profile offline_access lpprofile lpapis";
const PAGE_SIZE = 25, MAX_PAGES = 3, MAX_NEW = 3;
export const LIDL_AUTO_CRON = "0 */6 * * *";
const AUTO_INTERVAL_MS = 6 * 60 * 60 * 1000;
const encoder = new TextEncoder(), decoder = new TextDecoder();
const AUTH_SCHEMAS = [
  `CREATE TABLE IF NOT EXISTS lidl_connection_v1 (
    id INTEGER PRIMARY KEY CHECK(id=1), sealed_tokens TEXT NOT NULL, expires_at INTEGER NOT NULL,
    can_refresh INTEGER NOT NULL, needs_reauth INTEGER NOT NULL DEFAULT 0,
    cooldown_until INTEGER NOT NULL DEFAULT 0, last_sync_at INTEGER, last_result TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS lidl_pending_v1 (
    id INTEGER PRIMARY KEY CHECK(id=1), state_hash TEXT NOT NULL, sealed_verifier TEXT NOT NULL, expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS lidl_lease_v1 (
    id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS lidl_auto_v1 (
    id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0,
    paused_reason TEXT
  )`
];
class LidlProblem extends Error {
  constructor(code, status=409, upstreamStatus=null, retrySeconds=0) {
    super(code); this.code=code; this.status=status; this.upstreamStatus=upstreamStatus; this.retrySeconds=retrySeconds;
  }
}
function b64(bytes) {
  let out="";
  for(let i=0;i<bytes.length;i+=4096) out+=String.fromCharCode(...bytes.subarray(i,i+4096));
  return btoa(out).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
}
function fromB64(s) {
  if(typeof s!=="string"||! /^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) throw Error("invalid encoding");
  const input=s.replace(/-/g,"+").replace(/_/g,"/").replace(/=+$/,"");
  return Uint8Array.from(atob(input+"=".repeat((4-input.length%4)%4)),c=>c.charCodeAt(0));
}
function random(n) { return b64(crypto.getRandomValues(new Uint8Array(n))); }
async function hash(value) { return b64(new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(value)))); }
async function importKey(value) {
  try {
    const bytes=fromB64(value?.trim());
    if(bytes.length!==32)return null;
    return await crypto.subtle.importKey("raw",bytes,{name:"AES-GCM"},false,["encrypt","decrypt"]);
  } catch { return null; }
}
async function seal(key, purpose, value) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const result=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:encoder.encode("RetailOmnix Lidl "+purpose+" v1")},key,encoder.encode(JSON.stringify(value)));
  return "v1."+b64(iv)+"."+b64(new Uint8Array(result));
}
async function unseal(key,purpose,value) {
  try{
    const [version,iv,cipher,...extra]=value.split(".");
    if(version!=="v1"||extra.length)throw Error("version");
    const result=await crypto.subtle.decrypt({name:"AES-GCM",iv:fromB64(iv),additionalData:encoder.encode("RetailOmnix Lidl "+purpose+" v1")},key,fromB64(cipher));
    return JSON.parse(decoder.decode(result));
  }catch{throw new LidlProblem("lidl_key_mismatch",409);}
}
function parseCallback(input) {
  if (typeof input!=="string"||input.length>8192)throw new LidlProblem("lidl_callback_invalid",400);
  let u; try{u=new URL(input.trim().replace(/^"|"$/g,""));}catch{throw new LidlProblem("lidl_callback_invalid",400);}
  if(u.protocol!=="com.lidlplus.app:"||u.hostname!=="callback"||u.pathname!==""||u.username||u.password||u.port||u.hash)throw new LidlProblem("lidl_callback_invalid",400);
  const codes=u.searchParams.getAll("code"),states=u.searchParams.getAll("state");
  if(codes.length!==1||!codes[0]||codes[0].length>4096||states.length!==1||!states[0]||states[0].length>256||u.searchParams.has("error"))throw new LidlProblem("lidl_callback_invalid",400);
  return {code:codes[0],state:states[0]};
}
async function init(db){await db.batch(AUTH_SCHEMAS.map(sql=>db.prepare(sql)));}
async function connection(db){return db.prepare("SELECT * FROM lidl_connection_v1 WHERE id=1").first();}
async function autoSettings(db){return db.prepare("SELECT enabled,paused_reason FROM lidl_auto_v1 WHERE id=1").first();}
async function setAuto(db,enabled,reason=null){
  await db.prepare(`INSERT INTO lidl_auto_v1(id,enabled,paused_reason) VALUES (1,?,?)
    ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,paused_reason=excluded.paused_reason`).bind(enabled?1:0,reason).run();
}
async function withLease(db, now, action) {
  const owner=random(16), t=now();
  const lease=await db.prepare(`INSERT INTO lidl_lease_v1(id,owner,expires_at) VALUES (1,?,?)
     ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at
     WHERE lidl_lease_v1.expires_at <= ?`).bind(owner,t+180000,t).run();
  if(lease.meta?.changes!==1)throw new LidlProblem("lidl_busy",409);
  try{return await action();}finally{try{await db.prepare("DELETE FROM lidl_lease_v1 WHERE id=1 AND owner=?").bind(owner).run();}catch{/* Lease expires on its own. */}}
}
function tokenValue(s){return typeof s==="string"&&s.length>0&&s.length<=16384;}
function tokenData(response,previous, now) {
  if(!response||!tokenValue(response.access_token))throw new LidlProblem("lidl_token_invalid",502);
  const refresh=tokenValue(response.refresh_token)?response.refresh_token:previous?.refresh_token||null;
  const seconds=Number(response.expires_in);
  const duration=Number.isFinite(seconds)&&seconds>0?Math.min(seconds,30*86400):300;
  return {access_token:response.access_token,refresh_token:refresh,expires_at:now()+Math.floor(duration*1000)};
}
async function persistTokens(db,key,tokens) {
  const encrypted=await seal(key,"tokens",tokens);
  await db.prepare(`INSERT INTO lidl_connection_v1 (id,sealed_tokens,expires_at,can_refresh,needs_reauth,cooldown_until)
    VALUES (1,?,?,?,0,0) ON CONFLICT(id) DO UPDATE SET sealed_tokens=excluded.sealed_tokens,
    expires_at=excluded.expires_at,can_refresh=excluded.can_refresh,needs_reauth=0,cooldown_until=0`)
    .bind(encrypted,tokens.expires_at,tokens.refresh_token?1:0).run();
}
function retrySeconds(value,now) {
  let delay=Number(value);
  if(!value||!Number.isFinite(delay)){const time=Date.parse(value||"");delay=Number.isFinite(time)?(time-now())/1000:60;}
  return Math.min(86400,Math.max(60,Math.ceil(delay)));
}
function extractList(payload){
  const list=Array.isArray(payload)?payload:["tickets","items","data","results"].map(k=>payload?.[k]).find(Array.isArray);
  if(!list||list.length>80)throw new LidlProblem("lidl_format_changed",502);
  return list.map(row=>{
    if(!row||!(typeof row.id==="string"||(typeof row.id==="number"&&Number.isSafeInteger(row.id))))throw new LidlProblem("lidl_format_changed",502);
    const id=String(row.id);if(!validId(id)||id==="."||id==="..")throw new LidlProblem("lidl_format_changed",502);
    return id;
  });
}
function upstreamError(response,oauthError,now) {
  if(response.status===429)return new LidlProblem("lidl_rate_limited",429,429,retrySeconds(response.headers.get("retry-after"),now));
  if(response.status===403)return new LidlProblem("lidl_access_denied",502,403);
  if(response.status===401||(response.status===400&&oauthError==="invalid_grant"))return new LidlProblem("lidl_reauth_required",409,response.status);
  return new LidlProblem("lidl_upstream_error",502,response.status);
}
export function createLidlHandler({fetcher=(...args)=>fetch(...args),now=()=>Date.now(),sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}) {
  async function fetchJSON(url,options={},maxBytes=MAX_RECEIPT_BYTES,tokenRequest=false){
    try{
      const response=await fetcher(url,{...options,redirect:"manual",signal:AbortSignal.timeout(12000)});
      if(!response.ok){
        let oauthError;
        if(tokenRequest&&response.status===400){try{oauthError=JSON.parse(await boundedText(response,4096)).error;}catch{}}
        else {try{await response.body?.cancel();}catch{}}
        throw upstreamError(response,oauthError,now);
      }
      try{const raw=await boundedText(response,maxBytes);return {value:JSON.parse(raw),raw};}
      catch{throw new LidlProblem("lidl_format_changed",502);}
    }catch(e){if(e instanceof LidlProblem)throw e;throw new LidlProblem("lidl_network_error",502);}
  }
  async function exchange(form,previous=null) {
    const {value}=await fetchJSON(TOKEN,{
      method:"POST",headers:{"Accept":"application/json","Content-Type":"application/x-www-form-urlencoded","Authorization":"Basic "+btoa(CLIENT+":secret")},body:new URLSearchParams(form)
    },65536,true);
    return tokenData(value,previous,now);
  }
  async function begin(db,key) {
    const state=random(32),verifier=random(64),challenge=await hash(verifier);
    const url=new URL(AUTH);
    url.search=new URLSearchParams({client_id:CLIENT,redirect_uri:REDIRECT,response_type:"code",scope:SCOPE,state,nonce:random(32),code_challenge:challenge,code_challenge_method:"S256",Country:"DE",language:"de-DE",force:"false",track:"false"});
    await db.prepare(`INSERT INTO lidl_pending_v1(id,state_hash,sealed_verifier,expires_at) VALUES (1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state_hash=excluded.state_hash,sealed_verifier=excluded.sealed_verifier,expires_at=excluded.expires_at`).bind(await hash(state),await seal(key,"pending",{verifier}),now()+600000).run();
    return {url:url.href,expires_in:600};
  }
  async function finish(db,key,input) {
    const {code,state}=parseCallback(input.callback);
    const pending=await db.prepare("SELECT * FROM lidl_pending_v1 WHERE id=1 AND state_hash=? AND expires_at>?").bind(await hash(state),now()).first();
    if(!pending)throw new LidlProblem("lidl_state_invalid",400);
    // Consume the one-time authorization before communicating with Lidl.
    await db.prepare("DELETE FROM lidl_pending_v1 WHERE id=1").run();
    const {verifier}=await unseal(key,"pending",pending.sealed_verifier);
    // A new login requires a new manual check and explicit opt-in to automation.
    await setAuto(db,false);
    const tokens=await exchange({grant_type:"authorization_code",code,redirect_uri:REDIRECT,code_verifier:verifier});
    await persistTokens(db,key,tokens);
    await db.prepare("UPDATE lidl_connection_v1 SET last_sync_at=NULL,last_result=NULL WHERE id=1").run();
    return {connected:true,can_refresh:!!tokens.refresh_token,expires_at:tokens.expires_at};
  }
  async function sync(db,key,source="manual") {
    const row=await connection(db);
    if(!row||row.needs_reauth)throw new LidlProblem("lidl_reauth_required",409);
    if(row.cooldown_until>now())throw new LidlProblem("lidl_rate_limited",429,429,Math.ceil((row.cooldown_until-now())/1000));
    const result={status:"done",source,loaded:0,skipped:0,pages:0,more_possible:false,reason:"end"};
    const maxPages=source==="auto"?1:MAX_PAGES;
    let lastUpstream=null;
    const wait=async()=>{if(lastUpstream!==null)await sleep(Math.max(0,1000-(now()-lastUpstream)));};
    async function recordResult(){
      await db.prepare("UPDATE lidl_connection_v1 SET last_sync_at=?,last_result=? WHERE id=1").bind(now(),JSON.stringify(result)).run();
    }
    try{
      let tokens=await unseal(key,"tokens",row.sealed_tokens);
      if(tokens.expires_at-now()<30000){
        if(!tokens.refresh_token)throw new LidlProblem("lidl_reauth_required",409);
        tokens=await exchange({grant_type:"refresh_token",refresh_token:tokens.refresh_token},tokens);
        // Persist rotated refresh token before further network requests.
        await persistTokens(db,key,tokens);lastUpstream=now();
      }
      async function ticket(path) {
        await wait();
        try{return await fetchJSON(TICKETS+path,{headers:{Authorization:"Bearer "+tokens.access_token,Accept:"application/json","App-Version":"17.9.3","Operating-System":"Android",App:"com.lidl.eci.lidlplus","Accept-Language":"de"}});}
        finally{lastUpstream=now();}
      }
      const seen=new Set();let offset=0;
      for(let page=0;page<maxPages;page++){
        const {value}=await ticket("/v2/DE/tickets?"+new URLSearchParams({skip:String(offset),take:String(PAGE_SIZE)}));
        result.pages++;
        const ids=extractList(value);
        if(!ids.length)break;
        const unseen=[...new Set(ids)].filter(id=>!seen.has(id));
        if(!unseen.length){result.reason="repeated_list";result.more_possible=true;break;}
        offset+=ids.length;unseen.forEach(id=>seen.add(id));
        const known=await knownReceipts(db,unseen);
        for(const id of unseen){
          if(known.has(id)){result.skipped++;continue;}
          if(result.loaded>=MAX_NEW){result.more_possible=true;result.reason="limit";break;}
          const detail=await ticket("/v3/DE/tickets/"+encodeURIComponent(id));
          if(getReceiptId(detail.value)!==id)throw new LidlProblem("lidl_receipt_mismatch",502);
          try{RetailEngine.parse(detail.value);}catch{throw new LidlProblem("lidl_format_changed",502);}
          await storeReceipt(db,id,detail.raw);result.loaded++;
        }
        if(result.loaded>=MAX_NEW){result.more_possible=true;result.reason="limit";break;}
        if(page===maxPages-1){result.more_possible=true;result.reason=source==="auto"?"first_page":"page_limit";}
      }
      await recordResult();return result;
    }catch(e){
      const error=e instanceof LidlProblem?e:new LidlProblem("database_unavailable",503);
      result.status="error";result.reason=error.code;result.more_possible=true;
      if(error.upstreamStatus!==null)result.upstream_status=error.upstreamStatus;
      try{
        if(error.code==="lidl_reauth_required")await db.prepare("UPDATE lidl_connection_v1 SET needs_reauth=1 WHERE id=1").run();
        if(error.code==="lidl_rate_limited")await db.prepare("UPDATE lidl_connection_v1 SET cooldown_until=? WHERE id=1").bind(now()+error.retrySeconds*1000).run();
        // Both manual and scheduled failures pause automatic access; no unattended retries.
        const auto=await autoSettings(db);
        if(auto?.enabled||source==="auto")await setAuto(db,false,error.code);
        await recordResult();
      }catch{}
      error.result=result;throw error;
    }
  }
  async function scheduled(env) {
    // No HTTP entry point: only an actual Worker Cron event invokes this function.
    const key=await importKey(env.LIDL_TOKEN_KEY);
    if(!key)return {status:"skipped",reason:"lidl_key_required"};
    const db=env.DB;
    try{
      await init(db);
      if(!(await autoSettings(db))?.enabled)return {status:"skipped",reason:"disabled"};
      return await withLease(db,now,async()=>{
        // Recheck after acquiring the lease so a simultaneous disable is respected.
        if(!(await autoSettings(db))?.enabled)return {status:"skipped",reason:"disabled"};
        const row=await connection(db);
        if(!row||row.needs_reauth||!row.can_refresh){
          await setAuto(db,false,"lidl_auto_refresh_required");
          return {status:"skipped",reason:"lidl_auto_refresh_required"};
        }
        if(row.cooldown_until>now()){
          await setAuto(db,false,"lidl_rate_limited");
          return {status:"skipped",reason:"lidl_rate_limited"};
        }
        // Fail closed on abrupt Worker termination (CPU limit, etc.).
        await setAuto(db,false,"lidl_auto_interrupted");
        const result=await sync(db,key,"auto");
        await setAuto(db,true);
        return result;
      });
    }catch(e){
      return {status:e?.code==="lidl_busy"?"skipped":"error",reason:e instanceof LidlProblem?e.code:"database_unavailable"};
    }
  }
  async function handle(request,env,url,json){
    const route=url.pathname.split("/").at(-1);
    if(!["status","start","finish","sync","disconnect","auto"].includes(route))return json({error:"not_found"},404);
    const method=route==="status"?"GET":"POST";
    if(request.method!==method)return json({error:"method_not_allowed"},405,{Allow:method});
    if(method==="POST"&&(request.headers.get("origin")!==url.origin||!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")||"")))return json({error:"invalid_origin"},403);
    const key=await importKey(env.LIDL_TOKEN_KEY);
    if(!key){return route==="status"?json({configured:false,connected:false}):json({error:"lidl_key_required"},409);}
    try{
      const db=env.DB;
      await init(db);
      if(route==="status"){
        const row=await connection(db);
        const auto=await autoSettings(db);
        // Status never decrypts or returns credentials.
        const connected=!!row&&!row.needs_reauth&&(!!row.can_refresh||row.expires_at>now());
        return json({configured:true,connected,can_refresh:!!row?.can_refresh,expires_at:row?.expires_at??null,cooldown_until:row?.cooldown_until??0,last_sync_at:row?.last_sync_at??null,last_result:row?.last_result?JSON.parse(row.last_result):null,auto_enabled:!!auto?.enabled,auto_paused_reason:auto?.paused_reason??null,next_auto_at:auto?.enabled?(Math.floor(now()/AUTO_INTERVAL_MS)+1)*AUTO_INTERVAL_MS:null});
      }
      let input;
      try{input=JSON.parse(await boundedText(request,16384));if(!input||typeof input!=="object"||Array.isArray(input))throw Error("invalid");}
      catch{throw new LidlProblem("lidl_callback_invalid",400);}
      const result=await withLease(db,now,async()=>{
        if(route==="start")return begin(db,key);
        if(route==="finish")return finish(db,key,input);
        if(route==="sync")return sync(db,key);
        if(route==="auto"){
          if(typeof input.enabled!=="boolean")throw new LidlProblem("lidl_auto_invalid",400);
          if(input.enabled){
            const row=await connection(db);
            if(!row||row.needs_reauth||!row.can_refresh)throw new LidlProblem("lidl_auto_refresh_required",409);
            if(row.cooldown_until>now())throw new LidlProblem("lidl_rate_limited",429,429,Math.ceil((row.cooldown_until-now())/1000));
            // An explicit successful manual check is required before scheduled access.
            if(!row.last_result||JSON.parse(row.last_result).status!=="done")throw new LidlProblem("lidl_auto_check_required",409);
          }
          await setAuto(db,input.enabled);
          return {auto_enabled:input.enabled};
        }
        await db.batch([db.prepare("DELETE FROM lidl_connection_v1 WHERE id=1"),db.prepare("DELETE FROM lidl_pending_v1 WHERE id=1"),db.prepare("DELETE FROM lidl_auto_v1 WHERE id=1")]);
        return {connected:false};
      });
      return json(result);
    }catch(e){
      const err=e instanceof LidlProblem?e:new LidlProblem("database_unavailable",503);
      const body={error:err.code};
      if(err.upstreamStatus!==null)body.upstream_status=err.upstreamStatus;
      if(err.retrySeconds)body.retry_after=err.retrySeconds;
      if(err.result)body.result=err.result;
      return json(body,err.status);
    }
  }
  // Preserve the existing HTTP handler API and expose a private scheduled function for Worker/tests.
  handle.scheduled=scheduled;
  return handle;
}
export const handleLidl=createLidlHandler();
