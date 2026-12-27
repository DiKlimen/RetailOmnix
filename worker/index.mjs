import assets from "./generated-assets.mjs";
import { receiptSetup, validId, getReceiptId, boundedText, storeReceipt } from "./storage.mjs";
import { PRIMARY_ACCOUNT, validAccount, findAccount, listAccounts } from "./accounts.mjs";
import { handleLidl, LIDL_AUTO_CRON } from "./lidl-sync.mjs";
import { handleOffers, OFFERS_CRON } from "./offers.mjs";
import { handleCatalogs, CATALOG_CRON } from "./catalogs.mjs";

const PAGE_SIZE = 8;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: https://static-coupons.lidlplus.com https://content-media.bonial.biz; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'";
const securityHeaders = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": CSP
};
function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...securityHeaders,
      "content-type": "application/json; charset=utf-8",
      ...extra
    }
  });
}
function methodNotAllowed(allow) {
  return json({ error: "method_not_allowed" }, 405, { Allow: allow });
}
async function receipts(request, env, url) {
  if (request.method === "GET") {
    const after = url.searchParams.get("after") || "";
    if (after && !validId(after)) return json({ error:"invalid_cursor" }, 400);
    try {
      // The initial schema creation and read are one transaction. No destructive migration.
      const results = await env.DB.batch([
        ...receiptSetup(env.DB),
        env.DB.prepare(`SELECT r.receipt_id,r.raw_json,COALESCE(o.account_id,'main') AS account_id,
          COALESCE(a.label,'Основной') AS account_label FROM receipts_v1 r
          LEFT JOIN receipt_owner_v1 o ON o.retailer=r.retailer AND o.receipt_id=r.receipt_id
          LEFT JOIN lidl_accounts_v1 a ON a.id=COALESCE(o.account_id,'main')
          WHERE r.retailer=? AND r.receipt_id>? ORDER BY r.receipt_id LIMIT ?`).bind("lidl",after,PAGE_SIZE+1)
      ]);
      const page=results.at(-1);
      const rows = page.results || [], shown = rows.slice(0, PAGE_SIZE);
      return json({ receipts:shown.map(r=>r.raw_json), owners:shown.map(r=>({id:r.account_id,label:r.account_label})), next:rows.length > PAGE_SIZE ? shown.at(-1).receipt_id : null });
    } catch { return json({ error:"database_unavailable" }, 503); }
  }
  if (request.method !== "POST") return methodNotAllowed("GET, POST");
  // Only authenticated same-origin JSON requests can mutate the database.
  if (request.headers.get("origin") !== url.origin) return json({ error:"invalid_origin" }, 403);
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || ""))
    return json({ error:"invalid_receipt" }, 415);
  const account=url.searchParams.get("account")??PRIMARY_ACCOUNT;
  if(!validAccount(account))return json({error:"lidl_account_invalid"},400);
  let rawText, id;
  try {
    rawText = await boundedText(request);
    id = getReceiptId(JSON.parse(rawText));
  } catch (e) {
    return e instanceof RangeError && e.message === "receipt_too_large"
      ? json({ error:"receipt_too_large" }, 413) : json({ error:"invalid_receipt" }, 400);
  }
  if (!id) return json({ error:"invalid_receipt" }, 400);
  try {
    await listAccounts(env.DB);
    if(!(await findAccount(env.DB,account)))return json({error:"lidl_account_invalid"},400);
    if(!await storeReceipt(env.DB,id,rawText,account))return json({error:"receipt_owner_conflict"},409);
    return json({ status:"saved" });
  } catch { return json({ error:"database_unavailable" }, 503); }
}
export default {
  async scheduled(controller, env) {
    if(controller.cron===CATALOG_CRON){const result=await handleCatalogs.scheduled(env);console.log("KaufDA scheduled sync",result.status,result.reason||"");return;}
    if(controller.cron===OFFERS_CRON){
      const result=await handleOffers.scheduled(env);
      console.log("Lidl offers scheduled sync",result.status,result.reason||"");
      return;
    }
    if(controller.cron!==LIDL_AUTO_CRON)return;
    const result=await handleLidl.scheduled(env);
    // Diagnostic output contains only a fixed status and error code, never account data.
    console.log("Lidl scheduled sync",result.status,result.reason);
  },
  async fetch(request, env, ctx) {
    // All assets and APIs are behind Access; fail closed if policy is absent.
    if (!ctx?.access) return json({ error: "access_required" }, 403);
    const url = new URL(request.url), pathname = url.pathname;
    if (pathname.startsWith("/api/catalogs/")) return handleCatalogs.handle(request, env, url, json);
    if (pathname.startsWith("/api/offers/")) return handleOffers(request, env, url, json);
    if (pathname.startsWith("/api/lidl/")) return handleLidl(request, env, url, json);
    if (pathname === "/api/receipts") return receipts(request, env, url);
    if (request.method !== "GET") return methodNotAllowed("GET");
    if (pathname === "/api/health") {
      try {
        const row = await env.DB.prepare("SELECT 1 AS ok").first();
        if (row?.ok !== 1) throw Error("D1 is not ready");
        return json({ status:"ok", database:"connected" });
      } catch {
        return json({ status:"unavailable", database:"unavailable" }, 503);
      }
    }
    if (Object.hasOwn(assets, pathname)) {
      const asset = assets[pathname];
      return new Response(asset.body, { headers:{ ...securityHeaders, "content-type":asset.type } });
    }
    return json({ error:"not_found" }, 404);
  }
};
