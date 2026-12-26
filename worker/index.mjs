import assets from "./generated-assets.mjs";

const MAX_RECEIPT_BYTES = 1024 * 1024;
const PAGE_SIZE = 8;
const SCHEMA = `CREATE TABLE IF NOT EXISTS receipts_v1 (
  retailer TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (retailer, receipt_id)
)`;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'";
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
function validId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 256 && !/[\x00-\x1f\x7f]/.test(id);
}
function getReceiptId(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!(typeof raw.id === "string" || (typeof raw.id === "number" && Number.isSafeInteger(raw.id)))) return null;
  const id = String(raw.id);
  if (!validId(id)) return null;
  if (!((Array.isArray(raw.itemsLine) && raw.itemsLine.length) || typeof raw.htmlPrintedReceipt === "string")) return null;
  if (!(typeof raw.totalAmount === "string" || (typeof raw.totalAmount === "number" && Number.isFinite(raw.totalAmount)))) return null;
  return id;
}
async function boundedText(request) {
  const size = Number(request.headers.get("content-length"));
  if (size > MAX_RECEIPT_BYTES) throw new RangeError("receipt_too_large");
  if (!request.body) return "";
  const reader = request.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RECEIPT_BYTES) {
        try { await reader.cancel(); } catch {}
        throw new RangeError("receipt_too_large");
      }
      text += decoder.decode(value, { stream:true });
    }
    return text + decoder.decode();
  } finally { reader.releaseLock(); }
}
async function receipts(request, env, url) {
  if (request.method === "GET") {
    const after = url.searchParams.get("after") || "";
    if (after && !validId(after)) return json({ error:"invalid_cursor" }, 400);
    try {
      // The initial schema creation and read are one transaction. No destructive migration.
      const [, page] = await env.DB.batch([
        env.DB.prepare(SCHEMA),
        env.DB.prepare("SELECT receipt_id, raw_json FROM receipts_v1 WHERE retailer = ? AND receipt_id > ? ORDER BY receipt_id LIMIT ?").bind("lidl", after, PAGE_SIZE + 1)
      ]);
      const rows = page.results || [], shown = rows.slice(0, PAGE_SIZE);
      return json({ receipts:shown.map(r=>r.raw_json), next:rows.length > PAGE_SIZE ? shown.at(-1).receipt_id : null });
    } catch { return json({ error:"database_unavailable" }, 503); }
  }
  if (request.method !== "POST") return methodNotAllowed("GET, POST");
  // Only authenticated same-origin JSON requests can mutate the database.
  if (request.headers.get("origin") !== url.origin) return json({ error:"invalid_origin" }, 403);
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || ""))
    return json({ error:"invalid_receipt" }, 415);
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
    await env.DB.batch([
      env.DB.prepare(SCHEMA),
      env.DB.prepare(`INSERT INTO receipts_v1 (retailer, receipt_id, raw_json) VALUES (?, ?, ?)
        ON CONFLICT (retailer, receipt_id) DO UPDATE SET raw_json=excluded.raw_json, updated_at=CURRENT_TIMESTAMP
        WHERE receipts_v1.raw_json <> excluded.raw_json`).bind("lidl", id, rawText)
    ]);
    return json({ status:"saved" });
  } catch { return json({ error:"database_unavailable" }, 503); }
}
export default {
  async fetch(request, env, ctx) {
    // All assets and APIs are behind Access; fail closed if policy is absent.
    if (!ctx?.access) return json({ error: "access_required" }, 403);
    const url = new URL(request.url), pathname = url.pathname;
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
