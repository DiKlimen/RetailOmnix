export const PRIMARY_ACCOUNT = "main";
export const MAX_ACCOUNTS = 5;
export const ACCOUNT_SCHEMA = `CREATE TABLE IF NOT EXISTS lidl_accounts_v1 (
  id TEXT PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL
)`;
export const accountSetup = db => [
  db.prepare(ACCOUNT_SCHEMA),
  db.prepare("INSERT OR IGNORE INTO lidl_accounts_v1(id,label,created_at) VALUES ('main','Основной',0)")
];
export function validAccount(id) {
  return typeof id === "string" && (id === PRIMARY_ACCOUNT || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id));
}
export function accountLabel(value) {
  if(typeof value !== "string") return null;
  const label=value.trim();
  return label && label.length<=48 && !/[\x00-\x1f\x7f]/.test(label) ? label : null;
}
export async function listAccounts(db) {
  const [, , result]=await db.batch([...accountSetup(db),db.prepare("SELECT id,label FROM lidl_accounts_v1 ORDER BY created_at,id")]);
  return result.results||[];
}
export async function findAccount(db,id) {
  if(!validAccount(id))return null;
  return db.prepare("SELECT id,label FROM lidl_accounts_v1 WHERE id=?").bind(id).first();
}
