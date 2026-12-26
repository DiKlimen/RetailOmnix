import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.mjs";
const call = (path, env = {}, method = "GET", ctx = { access: {} }) =>
  worker.fetch(new Request("https://test.invalid" + path, { method }), env, ctx);

test("unauthenticated requests are denied before any database operation", async () => {
  const res = await call("/api/health", { DB: { prepare() { assert.fail("D1 must not be queried"); } } }, "GET", {});
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "access_required" });
  assert.equal((await call("/", {}, "GET", {})).status, 403);
});

test("bootstrap exposes status only", async () => {
  const res = await call("/");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { app: "RetailOmnix", stage: "cloud-bootstrap", access: "authenticated", receipts_enabled: false });
  assert.equal(res.headers.get("cache-control"), "no-store");
});
test("D1 health check executes a constant read-only query", async () => {
  const res = await call("/api/health", { DB: { prepare(sql) {
    assert.equal(sql, "SELECT 1 AS ok");
    return { async first() { return { ok: 1 }; } };
  } } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok", database: "connected" });
});
test("health failures do not expose internal errors", async () => {
  const res = await call("/api/health", { DB: { prepare() { throw new Error("private diagnostic"); } } });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { status: "unavailable", database: "unavailable" });
});
test("unimplemented receipt routes and mutations are rejected", async () => {
  assert.equal((await call("/api/receipts")).status, 404);
  assert.equal((await call("/api/receipts", {}, "POST")).status, 405);
  assert.equal((await call("/api/health", {}, "POST")).status, 405);
});
