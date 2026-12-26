// Initial connectivity check only. No personal data routes until authentication
// and receipt storage are implemented and tested.
function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra
    }
  });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { Allow: "GET" });
    if (pathname === "/") {
      return json({ app: "RetailOmnix", stage: "cloud-bootstrap", receipts_enabled: false });
    }
    if (pathname === "/api/health") {
      try {
        const row = await env.DB.prepare("SELECT 1 AS ok").first();
        if (row?.ok !== 1) throw new Error("D1 is not ready");
        return json({ status: "ok", database: "connected" });
      } catch {
        return json({ status: "unavailable", database: "unavailable" }, 503);
      }
    }
    return json({ error: "not_found" }, 404);
  }
};
