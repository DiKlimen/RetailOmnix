import RetailEngine from "../docs/engine.js";
import { PRIMARY_ACCOUNT, accountSetup } from "./accounts.mjs";
export const MAX_RECEIPT_BYTES = 1024 * 1024;
export const SCHEMA = `CREATE TABLE IF NOT EXISTS receipts_v1 (
  retailer TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (retailer, receipt_id)
)`;

export const OWNER_SCHEMA = `CREATE TABLE IF NOT EXISTS receipt_owner_v1 (
  retailer TEXT NOT NULL, receipt_id TEXT NOT NULL, account_id TEXT NOT NULL,
  PRIMARY KEY(retailer,receipt_id)
)`;
export const receiptSetup = db => [...accountSetup(db), db.prepare(SCHEMA), db.prepare(OWNER_SCHEMA)];
export function validId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 256 && !/[\x00-\x1f\x7f]/.test(id);
}
export function getReceiptId(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!(typeof raw.id === "string" || (typeof raw.id === "number" && Number.isSafeInteger(raw.id)))) return null;
  const id = String(raw.id);
  if (!validId(id)) return null;
  if (!((Array.isArray(raw.itemsLine) && raw.itemsLine.length) || typeof raw.htmlPrintedReceipt === "string")) return null;
  if (!(typeof raw.totalAmount === "string" || (typeof raw.totalAmount === "number" && Number.isFinite(raw.totalAmount)))) return null;
  return id;
}
export function getEdekaReceiptId(raw) {
  try {
    if(raw?.retailer!=="edeka"||typeof raw.id!=="string"||!/^\d{1,20}$/.test(raw.id)||Object.keys(raw).some(k=>!["retailer","id","date","totalAmount","savedAmount","store","edekaLines"].includes(k)))return null;
    if(!raw.store||Object.keys(raw.store).some(k=>!["id","name","locality","address","postalCode"].includes(k)))return null;
    if(!Array.isArray(raw.edekaLines)||raw.edekaLines.some(row=>!row||Object.keys(row).some(k=>!["lineType","leftSide","rightSide"].includes(k))))return null;
    return RetailEngine.parse(raw).receipt.receipt_id==="edeka:"+raw.id?raw.id:null;
  }catch{return null;}
}
export async function boundedText(request, maxBytes=MAX_RECEIPT_BYTES) {
  const size = Number(request.headers.get("content-length"));
  if (size > maxBytes) throw new RangeError("receipt_too_large");
  if (!request.body) return "";
  const reader = request.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new RangeError("receipt_too_large");
      }
      text += decoder.decode(value, { stream:true });
    }
    return text + decoder.decode();
  } finally { reader.releaseLock(); }
}
// The upstream receipt ID remains the household-wide deduplication key.
 // Existing unlabelled receipts belong to the original account. Never silently
 // change the owner or replace a different account's receipt during import.
export async function storeReceipt(db, id, rawText, account=PRIMARY_ACCOUNT, retailer="lidl") {
  if(!["lidl","edeka"].includes(retailer))return false;
  const results=await db.batch([
    ...receiptSetup(db),
    db.prepare(`INSERT OR IGNORE INTO receipt_owner_v1(retailer,receipt_id,account_id)
      SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM receipts_v1 WHERE retailer=? AND receipt_id=?)
      AND EXISTS (SELECT 1 FROM lidl_accounts_v1 WHERE id=?)`).bind(retailer,id,account,retailer,id,account),
    db.prepare(`INSERT INTO receipts_v1 (retailer,receipt_id,raw_json)
      SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM lidl_accounts_v1 WHERE id=?)
      AND COALESCE((SELECT account_id FROM receipt_owner_v1 WHERE retailer=? AND receipt_id=?),'main')=?
      ON CONFLICT(retailer,receipt_id) DO UPDATE SET raw_json=excluded.raw_json,updated_at=CURRENT_TIMESTAMP
      WHERE receipts_v1.raw_json<>excluded.raw_json`).bind(retailer,id,rawText,account,retailer,id,account),
    db.prepare(`SELECT COALESCE(o.account_id,'main') AS account_id FROM receipts_v1 r
      LEFT JOIN receipt_owner_v1 o ON o.retailer=r.retailer AND o.receipt_id=r.receipt_id
      WHERE r.retailer=? AND r.receipt_id=?`).bind(retailer,id)
  ]);
  return results.at(-1).results?.[0]?.account_id===account;
}
export async function knownReceipts(db, ids, retailer="lidl") {
  if (!ids.length) return new Set();
  const [, result] = await db.batch([
    db.prepare(SCHEMA),
    db.prepare("SELECT receipt_id FROM receipts_v1 WHERE retailer = ? AND receipt_id IN ("+ids.map(()=>"?").join(",")+")").bind(retailer,...ids)
  ]);
  return new Set(result.results.map(r=>r.receipt_id));
}

