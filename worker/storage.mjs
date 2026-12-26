export const MAX_RECEIPT_BYTES = 1024 * 1024;
export const SCHEMA = `CREATE TABLE IF NOT EXISTS receipts_v1 (
  retailer TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (retailer, receipt_id)
)`;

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
export async function storeReceipt(db, id, rawText) {
  await db.batch([
    db.prepare(SCHEMA),
    db.prepare(`INSERT INTO receipts_v1 (retailer, receipt_id, raw_json) VALUES (?, ?, ?)
      ON CONFLICT (retailer, receipt_id) DO UPDATE SET raw_json=excluded.raw_json, updated_at=CURRENT_TIMESTAMP
      WHERE receipts_v1.raw_json <> excluded.raw_json`).bind("lidl", id, rawText)
  ]);
}
export async function knownReceipts(db, ids) {
  if (!ids.length) return new Set();
  const [, result] = await db.batch([
    db.prepare(SCHEMA),
    db.prepare("SELECT receipt_id FROM receipts_v1 WHERE retailer = ? AND receipt_id IN ("+ids.map(()=>"?").join(",")+")").bind("lidl",...ids)
  ]);
  return new Set(result.results.map(r=>r.receipt_id));
}
