import { boundedText, getEdekaReceiptId, knownReceipts, storeReceipt, MAX_RECEIPT_BYTES } from "./storage.mjs";
import { listAccounts, findAccount, validAccount } from "./accounts.mjs";
import { soapRequest, soapResponse, one, val, receiptList, receiptDetail } from "./edeka-xml.mjs";

const OIDC="https://login.edeka/auth/realms/b2c/protocol/openid-connect/", SOAP="https://www.myvaluephone.com/vpserver/ws/mobile/";
const DISCOVERY="https://login.edeka/auth/realms/b2c/.well-known/openid-configuration";
const CLIENT="edeka-app", REDIRECT="edeka://main/auth/redirect", APP="OVERALLKBP", VERSION="5.10.1", PLATFORM="37", SDK="6.93.0";
const CTX={countryAlpha2:"DE",languageAlpha2:"de"};
const OPERATIONS={
  registerMobileApplicationForAnonymousUser:["OpenMobileDeviceRegistrationManager","http://registration.open.mobile.server.valuephone.com/"],
  login:["MobileSSOServiceManager","http://sso.mobile.vpserverapp.valuephone.com/"],
  checkMobileApplicationRegistrationLogin:["OpenMobileDeviceRegistrationManager","http://registration.open.mobile.server.valuephone.com/"],
  notifyPostLogin:["MobileUserManager","http://user.server.valuephone.com/"],
  getAllReceiptsByApp:["MobileReceiptServiceManager","http://receipt.mobile.server.valuephone.com/"],
  getFormattedReceipt:["MobileReceiptServiceManager","http://receipt.mobile.server.valuephone.com/"]
};
export const EDEKA_CRON="45 */6 * * *";
const INTERVAL=6*3600000, te=new TextEncoder(), td=new TextDecoder();
class Problem extends Error{constructor(code,status=409,upstream=null,delay=0){super(code);Object.assign(this,{code,status,upstream,delay});}}
const schemas=[
  "CREATE TABLE IF NOT EXISTS edeka_connection_v1(id INTEGER PRIMARY KEY CHECK(id=1),account_id TEXT NOT NULL,sealed_credentials TEXT NOT NULL,auto_enabled INTEGER NOT NULL DEFAULT 0,last_sync_at INTEGER,last_result TEXT,blocked_reason TEXT,cooldown_until INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS edeka_pending_v1(id INTEGER PRIMARY KEY CHECK(id=1),state_hash TEXT NOT NULL,sealed_data TEXT NOT NULL,expires_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS edeka_lease_v1(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,expires_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS edeka_registration_v1(device_hash TEXT PRIMARY KEY,attempted_at INTEGER NOT NULL,outcome TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS edeka_diagnostic_v1(id INTEGER PRIMARY KEY CHECK(id=1),checked_at INTEGER NOT NULL,result TEXT NOT NULL)"
];
const init=async db=>db.batch(schemas.map(s=>db.prepare(s)));
const conn=db=>db.prepare("SELECT * FROM edeka_connection_v1 WHERE id=1").first();
function b64(a){let s="";for(let i=0;i<a.length;i+=4096)s+=String.fromCharCode(...a.subarray(i,i+4096));return btoa(s).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");}
function from64(s){if(typeof s!=="string"||! /^[A-Za-z0-9+/_-]+={0,2}$/.test(s))throw Error("encoding");const x=s.replace(/-/g,"+").replace(/_/g,"/");return Uint8Array.from(atob(x+"=".repeat((4-x.length%4)%4)),c=>c.charCodeAt(0));}
const rand=n=>b64(crypto.getRandomValues(new Uint8Array(n)));
const hash=async s=>b64(new Uint8Array(await crypto.subtle.digest("SHA-256",te.encode(s))));
async function keyFrom(s){try{const bytes=from64(s?.trim());if(bytes.length!==32)return null;return crypto.subtle.importKey("raw",bytes,"AES-GCM",false,["encrypt","decrypt"]);}catch{return null;}}
async function seal(key,purpose,data){const iv=crypto.getRandomValues(new Uint8Array(12));const c=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:te.encode("RetailOmnix EDEKA "+purpose+" v1")},key,te.encode(JSON.stringify(data)));return "v1."+b64(iv)+"."+b64(new Uint8Array(c));}
async function open(key,purpose,value){try{const [v,iv,c,...rest]=value.split(".");if(v!=="v1"||rest.length)throw Error();return JSON.parse(td.decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:from64(iv),additionalData:te.encode("RetailOmnix EDEKA "+purpose+" v1")},key,from64(c))));}catch{throw new Problem("edeka_key_mismatch");}}
function callback(text){try{if(typeof text!=="string"||text.length>8192)throw Error();const u=new URL(text.trim());const c=u.searchParams.getAll("code"),s=u.searchParams.getAll("state");if(u.protocol!=="edeka:"||u.hostname!=="main"||u.pathname!=="/auth/redirect"||u.username||u.password||u.port||u.hash||u.searchParams.has("error")||c.length!==1||s.length!==1||!c[0]||c[0].length>4096||!s[0]||s[0].length>256)throw Error();return {code:c[0],state:s[0]};}catch{throw new Problem("edeka_callback_invalid",400);}}
function pair(node){const username=val(node,"username"),password=val(node,"password");if(!username||!password||username.length>4096||password.length>4096||username.includes(":")||/[\x00-\x1f\x7f]/.test(username+password))throw new Problem("edeka_format_changed",502);return {username,password};}
function delaySeconds(header,now){const n=Number(header),at=Date.parse(header||"");return Math.max(60,Math.min(86400,header&&Number.isFinite(n)?Math.ceil(n):Number.isFinite(at)?Math.ceil((at-now)/1000):3600));}
export function createEdekaHandler({fetcher=(...args)=>fetch(...args),now=()=>Date.now(),sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
  async function lease(db,fn){const owner=rand(16),t=now();const r=await db.prepare("INSERT INTO edeka_lease_v1(id,owner,expires_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE edeka_lease_v1.expires_at<=?").bind(owner,t+300000,t).run();if(r.meta?.changes!==1)throw new Problem("edeka_busy");try{return await fn();}finally{try{await db.prepare("DELETE FROM edeka_lease_v1 WHERE id=1 AND owner=?").bind(owner).run();}catch{}}}
  // Public OIDC metadata only. No account data, OAuth code, tokens, registration or redirects.
  // Reserve the cooldown before fetching so failed requests cannot be repeated immediately.
  async function diagnostic(db){
    const t=now();
    const cached=await db.prepare("SELECT checked_at,result FROM edeka_diagnostic_v1 WHERE id=1").first();
    if(cached&&t-cached.checked_at<900000){
      try{return {...JSON.parse(cached.result),cached:true};}catch{throw new Problem("edeka_busy");}
    }
    await db.prepare("INSERT INTO edeka_diagnostic_v1(id,checked_at,result) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at,result=excluded.result").bind(t,JSON.stringify({checked_at:t,status:null,error:"pending"})).run();
    const result={checked_at:t,status:null,server:"unknown",challenge:false,content_type:"unknown",metadata_matches:null};
    try{
      const response=await fetcher(DISCOVERY,{method:"GET",headers:{Accept:"application/json"},redirect:"manual",signal:AbortSignal.timeout(15000)});
      result.status=response.status;
      if(response.headers.get("server")?.toLowerCase().includes("cloudflare"))result.server="cloudflare";
      result.challenge=response.headers.get("cf-mitigated")?.toLowerCase()==="challenge";
      const type=response.headers.get("content-type")?.toLowerCase()||"";
      result.content_type=type.includes("json")?"json":type.includes("html")?"html":type.includes("text/plain")?"text":type.includes("xml")?"xml":"other";
      if(response.ok&&result.content_type==="json"){
        try{
          const metadata=JSON.parse(await boundedText(response,65536));
          result.metadata_matches=metadata.issuer==="https://login.edeka/auth/realms/b2c"&&metadata.token_endpoint===OIDC+"token"&&metadata.authorization_endpoint===OIDC+"auth";
        }catch{result.metadata_matches=false;}
      }else{try{await response.body?.cancel();}catch{}}
    }catch{result.error="network_error";}
    await db.prepare("UPDATE edeka_diagnostic_v1 SET result=? WHERE id=1 AND checked_at=?").bind(JSON.stringify(result),t).run();
    return result;
  }
  async function upstream(url,options,limit=MAX_RECEIPT_BYTES){
    try{
      const response=await fetcher(url,{...options,redirect:"manual",signal:AbortSignal.timeout(20000)});
      if(!response.ok){
        try{await response.body?.cancel();}catch{}
        if(response.status===429)throw new Problem("edeka_rate_limited",429,429,delaySeconds(response.headers.get("retry-after"),now()));
        if(response.status===403)throw new Problem("edeka_access_denied",502,403);
        if(response.status===401)throw new Problem("edeka_reauth_required",409,401);
        throw new Problem("edeka_upstream_error",502,response.status);
      }
      return await boundedText(response,limit);
    }catch(e){if(e instanceof Problem)throw e;throw new Problem("edeka_network_error",502);}
  }
  async function soap(action,fields,credentials=null){
    const [service,ns]=OPERATIONS[action];
    const headers={"Content-Type":"text/xml; charset=UTF-8",SOAPAction:action,"User-Agent":"kSOAP/2.0; "+PLATFORM+"; EDEKA; "+VERSION,"X-VPVersion":"App version : "+VERSION+" SDK version : "+SDK,"X-Application-Type":APP};
    if(credentials){let binary="";for(const b of te.encode(credentials.username+":"+credentials.password))binary+=String.fromCharCode(b);headers.Authorization="Basic "+btoa(binary);}
    const xml=await upstream(SOAP+service,{method:"POST",headers,body:soapRequest(action,ns,fields)});
    try{soapResponse(xml,action);}catch{throw new Problem("edeka_format_changed",502);}
    await sleep(1000);return xml;
  }
  async function start(db,key,input){
    if(await conn(db))throw new Problem("edeka_already_connected");
    if(input.consent!==true||!validAccount(input.account)||typeof input.device_id!=="string"||!/^\d{15}$/.test(input.device_id))throw new Problem("edeka_consent_required",400);
    await listAccounts(db);if(!await findAccount(db,input.account))throw new Problem("edeka_account_invalid",400);
    if(await db.prepare("SELECT outcome FROM edeka_registration_v1 WHERE outcome='uncertain' LIMIT 1").first())throw new Problem("edeka_registration_already_attempted");
    const deviceHash=await hash(input.device_id);if(await db.prepare("SELECT outcome FROM edeka_registration_v1 WHERE device_hash=?").bind(deviceHash).first())throw new Problem("edeka_registration_already_attempted");
    const state=rand(32),verifier=rand(64),url=new URL(OIDC+"auth");
    url.search=new URLSearchParams({client_id:CLIENT,response_type:"code",redirect_uri:REDIRECT,scope:"profile email offline_access",state,nonce:rand(24),prompt:"login",code_challenge:await hash(verifier),code_challenge_method:"S256"});
    await db.prepare("INSERT INTO edeka_pending_v1(id,state_hash,sealed_data,expires_at) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET state_hash=excluded.state_hash,sealed_data=excluded.sealed_data,expires_at=excluded.expires_at").bind(await hash(state),await seal(key,"pending",{verifier,device_id:input.device_id,account:input.account}),now()+600000).run();
    return {url:url.href,expires_in:600};
  }
  async function finish(db,key,input){
    if(await conn(db))throw new Problem("edeka_already_connected");
    const {code,state}=callback(input.callback);
    const pending=await db.prepare("SELECT * FROM edeka_pending_v1 WHERE id=1 AND state_hash=? AND expires_at>?").bind(await hash(state),now()).first();
    if(!pending)throw new Problem("edeka_state_invalid",400);
    const p=await open(key,"pending",pending.sealed_data);
    await db.prepare("DELETE FROM edeka_pending_v1 WHERE id=1").run();
    const deviceHash=await hash(p.device_id);
    if(await db.prepare("SELECT outcome FROM edeka_registration_v1 WHERE outcome='uncertain' LIMIT 1").first())throw new Problem("edeka_registration_already_attempted");
    if(await db.prepare("SELECT outcome FROM edeka_registration_v1 WHERE device_hash=?").bind(deviceHash).first())throw new Problem("edeka_registration_already_attempted");
    const raw=await upstream(OIDC+"token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","Accept":"application/json"},body:new URLSearchParams({grant_type:"authorization_code",client_id:CLIENT,code,redirect_uri:REDIRECT,code_verifier:p.verifier})},65536);
    let access;try{access=JSON.parse(raw).access_token;}catch{}
    if(typeof access!=="string"||!access||access.length>16384)throw new Problem("edeka_format_changed",502);
    // The local tester already established this particular virtual identity.
    // Mark registration before the first side effect, even if the request times out.
    await db.prepare("INSERT INTO edeka_registration_v1(device_hash,attempted_at,outcome) VALUES(?,?,'uncertain')").bind(deviceHash,now()).run();
    const registration={mobileApplication:APP,brand:"EDEKA",applicationVersion:VERSION,platform:"ANDROID",platformVersion:PLATFORM,imei:p.device_id,serialNumber:p.device_id,manufacturer:"RetailOmnix",model:"Local API Tester",...CTX};
    const a=await soap("registerMobileApplicationForAnonymousUser",{registrationRequest:registration});
    const temporary=pair(one(soapResponse(a,"registerMobileApplicationForAnonymousUser"),"registrationResponse"));
    const b=await soap("login",{mobileSSOContext:{brandId:"EDEKA",accessToken:access},mobileDeviceRegistrationRequest:{brand:"EDEKA",countryAlpha2:"DE",phoneName:registration.model,serialNumber:p.device_id},mobileApplicationRegistrationRequest:registration},temporary);
    access=null;
    const creds=pair(one(soapResponse(b,"login"),"loginResponse"));
    await soap("checkMobileApplicationRegistrationLogin",{registrationUsername:creds.username,registrationPassword:creds.password},creds);
    await soap("notifyPostLogin",{...CTX,currentApplicationVersion:VERSION,currentPlatform:"ANDROID",currentPlatformVersion:PLATFORM},creds);
    await db.batch([db.prepare("INSERT INTO edeka_connection_v1(id,account_id,sealed_credentials) VALUES(1,?,?)").bind(p.account,await seal(key,"credentials:"+p.account,creds)),
      db.prepare("UPDATE edeka_registration_v1 SET outcome='connected' WHERE device_hash=?").bind(deviceHash)]);
    return {connected:true};
  }
  async function sync(db,key,source){
    const row=await conn(db);if(!row)throw new Problem("edeka_not_connected");
    if(row.blocked_reason)throw new Problem(row.blocked_reason);
    if(row.cooldown_until>now())throw new Problem("edeka_rate_limited",429);
    const result={status:"done",source,loaded:0,skipped:0,pages:0,more_possible:false};
    try{
      const creds=await open(key,"credentials:"+row.account_id,row.sealed_credentials),seen=new Set();
      for(let page=0;page<(source==="auto"?1:3);page++){
        const records=receiptList(await soap("getAllReceiptsByApp",{mobileContext:CTX,limit:50,offset:page*50},creds));result.pages++;
        if(!records.length)break;
        const fresh=records.filter(r=>!seen.has(r.id));if(!fresh.length){result.more_possible=true;break;}
        fresh.forEach(r=>seen.add(r.id));
        const known=await knownReceipts(db,fresh.map(r=>r.id),"edeka");
        for(const record of fresh){
          if(known.has(record.id)){result.skipped++;continue;}
          if(result.loaded>=3){result.more_possible=true;break;}
          const detail=receiptDetail(await soap("getFormattedReceipt",{mobileContext:CTX,receiptId:record.id},creds),record);
          if(getEdekaReceiptId(detail)!==record.id)throw new Problem("edeka_format_changed",502);
          if(!await storeReceipt(db,record.id,JSON.stringify(detail),row.account_id,"edeka"))throw new Problem("edeka_owner_conflict");
          result.loaded++;
        }
        if(result.loaded>=3){result.more_possible=true;break;}
        if(records.length<50)break;
        if(page===(source==="auto"?0:2))result.more_possible=true;
      }
      await db.prepare("UPDATE edeka_connection_v1 SET last_sync_at=?,last_result=? WHERE id=1").bind(now(),JSON.stringify(result)).run();
      return result;
    }catch(e){
      const error=e instanceof Problem?e:new Problem("edeka_format_changed",502);
      const block=["edeka_access_denied","edeka_reauth_required","edeka_key_mismatch"].includes(error.code)?error.code:null;
      await db.prepare("UPDATE edeka_connection_v1 SET auto_enabled=0,last_sync_at=?,last_result=?,blocked_reason=?,cooldown_until=? WHERE id=1")
        .bind(now(),JSON.stringify({...result,status:"failed",reason:error.code}),block,error.delay?now()+error.delay*1000:0).run();
      throw error;
    }
  }
  async function status(db,key){
    const row=await conn(db);let last=null;try{last=JSON.parse(row?.last_result||"null");}catch{}
    const registrationBlocked=!!await db.prepare("SELECT outcome FROM edeka_registration_v1 WHERE outcome='uncertain' LIMIT 1").first();
    return {key_configured:!!key,connected:!!row,registration_blocked:registrationBlocked,account_id:row?.account_id||null,auto_enabled:!!row?.auto_enabled,
      last_sync_at:row?.last_sync_at||null,last_result:last,blocked_reason:row?.blocked_reason||null,cooldown_until:row?.cooldown_until||0};
  }
  async function handle(request,env,url,json){
    try{
      await init(env.DB);const key=await keyFrom(env.EDEKA_TOKEN_KEY),path=url.pathname.slice("/api/edeka/".length);
      if(path==="status"&&request.method==="GET")return json(await status(env.DB,key));
      if(request.method!=="POST")return json({error:"method_not_allowed"},405,{Allow:"POST"});
      if(request.headers.get("origin")!==url.origin)return json({error:"invalid_origin"},403);
      if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")||""))return json({error:"invalid_receipt"},415);
      let input;try{input=JSON.parse(await boundedText(request,16384));if(!input||typeof input!=="object"||Array.isArray(input))throw Error();}catch{return json({error:"edeka_invalid_input"},400);}
      return await lease(env.DB,async()=>{
        if(path==="diagnostic")return json(await diagnostic(env.DB));
        if(path==="disconnect"){await env.DB.batch([env.DB.prepare("DELETE FROM edeka_connection_v1 WHERE id=1"),env.DB.prepare("DELETE FROM edeka_pending_v1 WHERE id=1")]);return json({connected:false});}
        if(!key)throw new Problem("edeka_key_missing");
        if(path==="start")return json(await start(env.DB,key,input));
        if(path==="finish")return json(await finish(env.DB,key,input));
        if(path==="sync")return json(await sync(env.DB,key,"manual"));
        if(path==="auto"){
          const row=await conn(env.DB);if(!row)throw new Problem("edeka_not_connected");
          if(typeof input.enabled!=="boolean")throw new Problem("edeka_invalid_input",400);
          let last;try{last=JSON.parse(row.last_result||"null");}catch{}
          if(input.enabled&&(row.blocked_reason||last?.status!=="done"||last?.source!=="manual"))throw new Problem("edeka_manual_check_required");
          await env.DB.prepare("UPDATE edeka_connection_v1 SET auto_enabled=? WHERE id=1").bind(input.enabled?1:0).run();
          return json({auto_enabled:input.enabled});
        }
        return json({error:"not_found"},404);
      });
    }catch(e){const error=e instanceof Problem?e:new Problem("edeka_operation_failed",502);return json({error:error.code,...(error.upstream?{upstream_status:error.upstream}:{})},error.status);}
  }
  async function scheduled(env){
    try{
      await init(env.DB);const row=await conn(env.DB);if(!row?.auto_enabled||row.blocked_reason||row.cooldown_until>now()||(row.last_sync_at&&now()-row.last_sync_at<INTERVAL-120000))return {status:"skipped"};
      const key=await keyFrom(env.EDEKA_TOKEN_KEY);if(!key){await env.DB.prepare("UPDATE edeka_connection_v1 SET auto_enabled=0 WHERE id=1").run();return {status:"failed",reason:"edeka_key_missing"};}
      return await lease(env.DB,()=>sync(env.DB,key,"auto"));
    }catch(e){return {status:"failed",reason:e instanceof Problem?e.code:"edeka_operation_failed"};}
  }
  return {handle,scheduled};
}
export const handleEdeka=createEdekaHandler();
