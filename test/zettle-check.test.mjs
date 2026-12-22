// Zettle connection check (22 Dec 2026): admin-only, read-only, shows how receipts
// mark their site, never returns the key or the money.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, mock, ADMIN, STAFF;
const seen = [];
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sfbb_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, text, cookie: cookieOf(r) };
}

before(async () => {
  mock = createServer((rq, rs) => { let b = ""; rq.on("data", (d) => (b += d)); rq.on("end", () => {
    seen.push({ url: rq.url, body: b, auth: rq.headers.authorization || "" });
    rs.setHeader("content-type", "application/json");
    if (rq.url === "/token") {
      const ok = new URLSearchParams(b).get("assertion") === "test-api-key";
      rs.statusCode = ok ? 200 : 400; return rs.end(JSON.stringify(ok ? { access_token: "tok" } : { error: "invalid_grant" }));
    }
    if (rq.url === "/users/self") return rs.end(JSON.stringify({ uuid: "u", organizationUuid: "org-1" }));
    if (rq.url.startsWith("/purchases/v2")) return rs.end(JSON.stringify({ purchases: [
      { purchaseUUID1: "a", amount: 450, userDisplayName: "Dove till", siteUuid: "site-dove", gpsCoordinates: { latitude: 52.6301, longitude: 1.2912 }, products: [{ name: "Flat White", unitPrice: 350 }] },
      { purchaseUUID1: "b", amount: 1200, userDisplayName: "Pottergate till", siteUuid: "site-pot", products: [{ name: "Bom Jesus 250g" }] },
      { purchaseUUID1: "c", amount: 300, userDisplayName: "Dove till", siteUuid: "site-dove", products: [] },
    ] }));
    rs.statusCode = 404; rs.end("{}");
  }); });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  srv = await startServer({ vars: { SLACK_TEST_HOOKS: "1", ZETTLE_TEST_URL: `http://127.0.0.1:${mock.address().port}`, ZETTLE_CLIENT_ID: "test-client", ZETTLE_API_KEY: "test-api-key" } });
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const u = (await call("POST", "/api/admin/users", { name: "Sam Staff", username: "sam", role: "manager", password: "temporary-password" })).body.user;
  assert.ok(u);
  STAFF = (await call("POST", "/api/auth/change", { username: "sam", password: "temporary-password", newPassword: "sam-own-password" }, null)).cookie;
});
after(async () => { await srv?.stop(); mock?.close(); });

test("admins see how sales mark their site, with counts and no money or key", async () => {
  const r = await call("GET", "/api/admin/wholesale/insights/zettle/check");
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.purchases, 3);
  assert.equal(r.body.account.organizationUuid, "org-1");
  assert.deepEqual(r.body.values.siteUuid, { "site-dove": 2, "site-pot": 1 });
  assert.deepEqual(r.body.values.userDisplayName, { "Dove till": 2, "Pottergate till": 1 });
  assert.equal(r.body.values["gpsCoordinates (3 dp)"]["52.630,1.291"], 1);
  assert.equal(r.body.keys.amount, 3);
  assert.ok(!/450|1200|Flat White|Bom Jesus|test-api-key|test-client|"tok"/.test(r.text), "no amounts, products or secrets");
  const token = seen.find((s) => s.url === "/token");
  assert.match(token.body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/);
  assert.ok(seen.some((s) => s.url.startsWith("/purchases/v2") && s.auth === "Bearer tok"));
});

test("only admins may run it", async () => {
  assert.equal((await call("GET", "/api/admin/wholesale/insights/zettle/check", undefined, STAFF)).status, 403);
  assert.equal((await call("GET", "/api/admin/wholesale/insights/zettle/check", undefined, null)).status, 401);
});
