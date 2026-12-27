import { boundedText, getReceiptId, validId, knownReceipts, storeReceipt, MAX_RECEIPT_BYTES } from "./storage.mjs";
import { PRIMARY_ACCOUNT, MAX_ACCOUNTS, accountSetup, listAccounts, findAccount, accountLabel } from "./accounts.mjs";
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
// Copy legacy credentials and automation once, atomically, without deleting
// old tables or requiring the original account to sign in again.
const MULTI_SCHEMAS=[
  `CREATE TABLE IF NOT EXISTS lidl_connection_v2 (
    account_id TEXT PRIMARY KEY, sealed_tokens TEXT NOT NULL, expires_at INTEGER NOT NULL,
    can_refresh INTEGER NOT NULL, needs_reauth INTEGER NOT NULL DEFAULT 0,
    cooldown_until INTEGER NOT NULL DEFAULT 0, last_sync_at INTEGER, last_result TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS lidl_pending_v2 (
    account_id TEXT PRIMARY KEY, state_hash TEXT NOT NULL, sealed_verifier TEXT NOT NULL, expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS lidl_auto_v2 (
    account_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, paused_reason TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS lidl_migration_v2 (id INTEGER PRIMARY KEY CHECK(id=1))`,
  `CREATE TABLE IF NOT EXISTS lidl_global_v2 (id INTEGER PRIMARY KEY CHECK(id=1), cooldown_until INTEGER NOT NULL DEFAULT 0)`,
  `INSERT OR IGNORE INTO lidl_global_v2(id) VALUES(1)`,
  `INSERT OR IGNORE INTO lidl_connection_v2 SELECT 'main',sealed_tokens,expires_at,can_refresh,needs_reauth,cooldown_until,last_sync_at,last_result
      FROM lidl_connection_v1 WHERE id=1 AND NOT EXISTS(SELECT 1 FROM lidl_migration_v2 WHERE id=1)`,
  `INSERT OR IGNORE INTO lidl_pending_v2 SELECT 'main',state_hash,sealed_verifier,expires_at
      FROM lidl_pending_v1 WHERE id=1 AND NOT EXISTS(SELECT 1 FROM lidl_migration_v2 WHERE id=1)`,
  `INSERT OR IGNORE INTO lidl_auto_v2 SELECT 'main',enabled,paused_reason
      FROM lidl_auto_v1 WHERE id=1 AND NOT EXISTS(SELECT 1 FROM lidl_migration_v2 WHERE id=1)`,
  `UPDATE lidl_global_v2 SET cooldown_until=MAX(cooldown_until,COALESCE((SELECT cooldown_until FROM lidl_connection_v1 WHERE id=1),0))
      WHERE id=1 AND NOT EXISTS(SELECT 1 FROM lidl_migration_v2 WHERE id=1)`,
  `INSERT OR IGNORE INTO lidl_migration_v2(id) VALUES(1)`
];
const purpose=(kind,account)=>account===PRIMARY_ACCOUNT?kind:kind+"."+account;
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
async function init(db){await db.batch([...accountSetup(db),...AUTH_SCHEMAS.map(sql=>db.prepare(sql)),...MULTI_SCHEMAS.map(sql=>db.prepare(sql))]);}
async function connection(db,account){return db.prepare("SELECT * FROM lidl_connection_v2 WHERE account_id=?").bind(account).first();}
async function autoSettings(db,account){return db.prepare("SELECT enabled,paused_reason FROM lidl_auto_v2 WHERE account_id=?").bind(account).first();}
async function globalCooldown(db){return (await db.prepare("SELECT cooldown_until FROM lidl_global_v2 WHERE id=1").first())?.cooldown_until||0;}
async function setAuto(db,account,enabled,reason=null){
  await db.prepare(`INSERT INTO lidl_auto_v2(account_id,enabled,paused_reason) VALUES (?,?,?)
    ON CONFLICT(account_id) DO UPDATE SET enabled=excluded.enabled,paused_reason=excluded.paused_reason`).bind(account,enabled?1:0,reason).run();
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
// The token endpoint is trusted for authentication; JWT claims here are used
// only as an additional wrong-account guard, not as authorization evidence.
function tokenSubject(token){
  try{
    if(!tokenValue(token)||token.split(".").length!==3)return null;
    const {iss,sub}=JSON.parse(decoder.decode(fromB64(token.split(".")[1])));
    return typeof iss==="string"&&iss.length<=512&&typeof sub==="string"&&sub.length>0&&sub.length<=512?JSON.stringify([iss,sub]):null;
  }catch{return null;}
}
function tokenData(response,previous, now) {
  if(!response||!tokenValue(response.access_token))throw new LidlProblem("lidl_token_invalid",502);
  const refresh=tokenValue(response.refresh_token)?response.refresh_token:previous?.refresh_token||null;
  const seconds=Number(response.expires_in);
  const duration=Number.isFinite(seconds)&&seconds>0?Math.min(seconds,30*86400):300;
  const subject=tokenSubject(response.id_token)||tokenSubject(response.access_token)||previous?.subject||tokenSubject(previous?.access_token);
  const old=previous?.subject||tokenSubject(previous?.access_token);
  if(old&&subject&&old!==subject)throw new LidlProblem("lidl_account_mismatch",409);
  return {access_token:response.access_token,refresh_token:refresh,expires_at:now()+Math.floor(duration*1000),subject};
}
async function persistTokens(db,key,tokens,account) {
  const encrypted=await seal(key,purpose("tokens",account),tokens);
  await db.prepare(`INSERT INTO lidl_connection_v2 (account_id,sealed_tokens,expires_at,can_refresh,needs_reauth,cooldown_until)
    VALUES (?,?,?,?,0,0) ON CONFLICT(account_id) DO UPDATE SET sealed_tokens=excluded.sealed_tokens,
    expires_at=excluded.expires_at,can_refresh=excluded.can_refresh,needs_reauth=0,cooldown_until=0`)
    .bind(account,encrypted,tokens.expires_at,tokens.refresh_token?1:0).run();
  if(account===PRIMARY_ACCOUNT)await db.prepare("DELETE FROM lidl_connection_v1 WHERE id=1").run();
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
  async function begin(db,key,account) {
    const state=random(32),verifier=random(64),challenge=await hash(verifier);
    const url=new URL(AUTH);
    url.search=new URLSearchParams({client_id:CLIENT,redirect_uri:REDIRECT,response_type:"code",scope:SCOPE,state,nonce:random(32),code_challenge:challenge,code_challenge_method:"S256",Country:"DE",language:"de-DE",force:"false",track:"false",prompt:"login"});
    await db.prepare(`INSERT INTO lidl_pending_v2(account_id,state_hash,sealed_verifier,expires_at) VALUES (?,?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET state_hash=excluded.state_hash,sealed_verifier=excluded.sealed_verifier,expires_at=excluded.expires_at`).bind(account,await hash(state),await seal(key,purpose("pending",account),{verifier}),now()+600000).run();
    return {url:url.href,expires_in:600};
  }
  async function finish(db,key,input,account) {
    const {code,state}=parseCallback(input.callback);
    const pending=await db.prepare("SELECT * FROM lidl_pending_v2 WHERE account_id=? AND state_hash=? AND expires_at>?").bind(account,await hash(state),now()).first();
    if(!pending)throw new LidlProblem("lidl_state_invalid",400);
    // Consume the one-time authorization before communicating with Lidl.
    await db.prepare("DELETE FROM lidl_pending_v2 WHERE account_id=?").bind(account).run();
    const {verifier}=await unseal(key,purpose("pending",account),pending.sealed_verifier);
    const cooldown=await globalCooldown(db);
    if(cooldown>now())throw new LidlProblem("lidl_rate_limited",429,429,Math.ceil((cooldown-now())/1000));
    let tokens;
    try{tokens=await exchange({grant_type:"authorization_code",code,redirect_uri:REDIRECT,code_verifier:verifier});}
    catch(e){
      if(e.code==="lidl_rate_limited")await db.prepare("UPDATE lidl_global_v2 SET cooldown_until=MAX(cooldown_until,?) WHERE id=1").bind(now()+e.retrySeconds*1000).run();
      throw e;
    }
    if(tokens.subject){
      for(const {id} of await listAccounts(db)){
        const row=await connection(db,id);if(!row)continue;
        const old=await unseal(key,purpose("tokens",id),row.sealed_tokens);
        const subject=old.subject||tokenSubject(old.access_token);
        if(subject&&(id===account?subject!==tokens.subject:subject===tokens.subject))throw new LidlProblem(id===account?"lidl_account_mismatch":"lidl_account_already_connected",409);
      }
    }
    // A successful new login requires a new manual check and explicit opt-in.
    await setAuto(db,account,false);
    await persistTokens(db,key,tokens,account);
    await db.prepare("UPDATE lidl_connection_v2 SET last_sync_at=NULL,last_result=NULL WHERE account_id=?").bind(account).run();
    return {connected:true,can_refresh:!!tokens.refresh_token,expires_at:tokens.expires_at};
  }
  async function sync(db,key,account,source="manual") {
    const row=await connection(db,account);
    if(!row||row.needs_reauth)throw new LidlProblem("lidl_reauth_required",409);
    const cooldown=Math.max(row.cooldown_until,await globalCooldown(db));
    if(cooldown>now())throw new LidlProblem("lidl_rate_limited",429,429,Math.ceil((cooldown-now())/1000));
    const result={status:"done",source,loaded:0,skipped:0,pages:0,more_possible:false,reason:"end"};
    const maxPages=source==="auto"?1:MAX_PAGES;
    let lastUpstream=null;
    const wait=async()=>{if(lastUpstream!==null)await sleep(Math.max(0,1000-(now()-lastUpstream)));};
    async function recordResult(){
      await db.prepare("UPDATE lidl_connection_v2 SET last_sync_at=?,last_result=? WHERE account_id=?").bind(now(),JSON.stringify(result),account).run();
    }
    try{
      let tokens=await unseal(key,purpose("tokens",account),row.sealed_tokens);
      if(tokens.expires_at-now()<30000){
        if(!tokens.refresh_token)throw new LidlProblem("lidl_reauth_required",409);
        tokens=await exchange({grant_type:"refresh_token",refresh_token:tokens.refresh_token},tokens);
        // Persist rotated refresh token before further network requests.
        await persistTokens(db,key,tokens,account);lastUpstream=now();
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
          if(await storeReceipt(db,id,detail.raw,account))result.loaded++;else result.skipped++;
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
        if(["lidl_reauth_required","lidl_account_mismatch"].includes(error.code))await db.prepare("UPDATE lidl_connection_v2 SET needs_reauth=1 WHERE account_id=?").bind(account).run();
        if(error.code==="lidl_rate_limited"){
          const until=now()+error.retrySeconds*1000;
          await db.batch([db.prepare("UPDATE lidl_connection_v2 SET cooldown_until=? WHERE account_id=?").bind(until,account),
            db.prepare("UPDATE lidl_global_v2 SET cooldown_until=MAX(cooldown_until,?) WHERE id=1").bind(until)]);
        }
        // Both manual and scheduled failures pause automatic access; no unattended retries.
        const auto=await autoSettings(db,account);
        if(auto?.enabled||source==="auto")await setAuto(db,account,false,error.code);
        await recordResult();
      }catch{}
      error.result=result;throw error;
    }
  }
  async function scheduled(env) {
    const key=await importKey(env.LIDL_TOKEN_KEY);
    if(!key)return {status:"skipped",reason:"lidl_key_required"};
    const db=env.DB;
    try{
      await init(db);
      const accounts=await listAccounts(db), results=[];
      for(const {id:account} of accounts){
        if(!(await autoSettings(db,account))?.enabled)continue;
        if(await globalCooldown(db)>now())break;
        try{
          const r=await withLease(db,now,async()=>{
            if(!(await autoSettings(db,account))?.enabled)return {status:"skipped",reason:"disabled"};
            const row=await connection(db,account);
            if(!row||row.needs_reauth||!row.can_refresh){
              await setAuto(db,account,false,"lidl_auto_refresh_required");
              return {status:"skipped",reason:"lidl_auto_refresh_required"};
            }
            if(row.cooldown_until>now()||await globalCooldown(db)>now())return {status:"skipped",reason:"lidl_rate_limited"};
            await setAuto(db,account,false,"lidl_auto_interrupted");
            const result=await sync(db,key,account,"auto");
            await setAuto(db,account,true);
            return result;
          });
          results.push(r);
        }catch(e){
          results.push({status:e?.code==="lidl_busy"?"skipped":"error",reason:e instanceof LidlProblem?e.code:"database_unavailable"});
          // Do not switch accounts to get around rate limits or access denial.
          if(["lidl_busy","lidl_rate_limited","lidl_access_denied"].includes(e?.code))break;
        }
      }
      if(!results.length)return {status:"skipped",reason:await globalCooldown(db)>now()?"lidl_rate_limited":"disabled"};
      if(results.length===1)return results[0];
      return {status:results.some(r=>r.status==="error")?"error":"done",reason:"multiple_accounts",accounts:results.length,loaded:results.reduce((n,r)=>n+(r.loaded||0),0)};
    }catch(e){return {status:"error",reason:"database_unavailable"};}
  }
  async function handle(request,env,url,json){
    const route=url.pathname.split("/").at(-1);
    if(!["accounts","add","rename","status","start","finish","sync","disconnect","auto"].includes(route))return json({error:"not_found"},404);
    const method=["status","accounts"].includes(route)?"GET":"POST";
    if(request.method!==method)return json({error:"method_not_allowed"},405,{Allow:method});
    if(method==="POST"&&(request.headers.get("origin")!==url.origin||!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")||"")))return json({error:"invalid_origin"},403);
    const key=await importKey(env.LIDL_TOKEN_KEY);
    if(!key&&route!=="accounts"){return route==="status"?json({configured:false,connected:false}):json({error:"lidl_key_required"},409);}
    try{
      const db=env.DB;
      if(route==="accounts"){
        const accounts=await listAccounts(db);
        return json({accounts});
      }
      await init(db);
      const account=url.searchParams.get("account")??PRIMARY_ACCOUNT;
      if(!(await findAccount(db,account)))throw new LidlProblem("lidl_account_invalid",400);
      if(route==="status"){
        const row=await connection(db,account);
        const auto=await autoSettings(db,account);
        // Status never decrypts or returns credentials.
        const connected=!!row&&!row.needs_reauth&&(!!row.can_refresh||row.expires_at>now());
        return json({configured:true,connected,can_refresh:!!row?.can_refresh,expires_at:row?.expires_at??null,cooldown_until:Math.max(row?.cooldown_until??0,await globalCooldown(db)),last_sync_at:row?.last_sync_at??null,last_result:row?.last_result?JSON.parse(row.last_result):null,auto_enabled:!!auto?.enabled,auto_paused_reason:auto?.paused_reason??null,next_auto_at:auto?.enabled?(Math.floor(now()/AUTO_INTERVAL_MS)+1)*AUTO_INTERVAL_MS:null});
      }
      let input;
      try{input=JSON.parse(await boundedText(request,16384));if(!input||typeof input!=="object"||Array.isArray(input))throw Error("invalid");}
      catch{throw new LidlProblem("lidl_callback_invalid",400);}
      const result=await withLease(db,now,async()=>{
        if(route==="add"||route==="rename"){
          const label=accountLabel(input.label);
          if(!label)throw new LidlProblem("lidl_account_name_invalid",400);
          const accounts=await listAccounts(db);
          if(accounts.some(a=>a.label.toLocaleLowerCase()===label.toLocaleLowerCase()&&(route==="add"||a.id!==account)))throw new LidlProblem("lidl_account_name_duplicate",409);
          if(route==="add"){
            if(accounts.length>=MAX_ACCOUNTS)throw new LidlProblem("lidl_account_limit",409);
            const id=crypto.randomUUID();
            await db.prepare("INSERT INTO lidl_accounts_v1(id,label,created_at) VALUES(?,?,?)").bind(id,label,now()).run();
            return {id,label};
          }
          await db.prepare("UPDATE lidl_accounts_v1 SET label=? WHERE id=?").bind(label,account).run();
          return {id:account,label};
        }
        if(route==="start")return begin(db,key,account);
        if(route==="finish")return finish(db,key,input,account);
        if(route==="sync")return sync(db,key,account);
        if(route==="auto"){
          if(typeof input.enabled!=="boolean")throw new LidlProblem("lidl_auto_invalid",400);
          if(input.enabled){
            const row=await connection(db,account);
            if(!row||row.needs_reauth||!row.can_refresh)throw new LidlProblem("lidl_auto_refresh_required",409);
            const cooldown=Math.max(row.cooldown_until,await globalCooldown(db));
            if(cooldown>now())throw new LidlProblem("lidl_rate_limited",429,429,Math.ceil((cooldown-now())/1000));
            // An explicit successful manual check is required before scheduled access.
            if(!row.last_result||JSON.parse(row.last_result).status!=="done")throw new LidlProblem("lidl_auto_check_required",409);
          }
          await setAuto(db,account,input.enabled);
          return {auto_enabled:input.enabled};
        }
        await db.batch([db.prepare("DELETE FROM lidl_connection_v2 WHERE account_id=?").bind(account),db.prepare("DELETE FROM lidl_pending_v2 WHERE account_id=?").bind(account),db.prepare("DELETE FROM lidl_auto_v2 WHERE account_id=?").bind(account),
          // Never resurrect or retain an obsolete original account credential.
          ...(account===PRIMARY_ACCOUNT?[db.prepare("DELETE FROM lidl_connection_v1 WHERE id=1"),db.prepare("DELETE FROM lidl_pending_v1 WHERE id=1"),db.prepare("DELETE FROM lidl_auto_v1 WHERE id=1")]:[])]);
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
