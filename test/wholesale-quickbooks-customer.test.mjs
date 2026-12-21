// Find in QuickBooks on the Admin customer form (the owner's request, 16 Dec 2026; src/quickbooks/customerLookup.ts):
// search QuickBooks Live customers by name and link one to a wholesale business, admins only, QuickBooks only read.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "wrangler";
import { ROOT, SETUP_CODE, localConfig } from "./harness.mjs";
import { startQuickBooksProvider, quickBooksVars } from "./quickbooks-provider.mjs";

let srv, db, provider, ADMIN, STAFF;
const root = "/api/admin/wholesale";
const cookieOf = r => (r.headers.getSetCookie().find(v => /^sfbb_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await srv.fetch(path, { method, redirect: "manual", headers: { connection: "close", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, text, cookie: cookieOf(r) };
}
async function ok(method, path, body, cookie = ADMIN) { const r = await call(method, path, body, cookie); assert.ok(r.status >= 200 && r.status < 300, `${method} ${path}: ${r.status} ${r.text}`); return r; }
const sql = async (statement, ...params) => (await (params.length ? db.prepare(statement).bind(...params) : db.prepare(statement)).all()).results;

before(async () => {
  provider = await startQuickBooksProvider();
  srv = createTestHarness({ root: ROOT, workers: [{ configPath: localConfig(), vars: {
    ADMIN_HOST: "", PREVIEW_HOST: "", WRITE_LIMIT_PER_15_MIN: "4000", SETUP_CODE, ...quickBooksVars(provider.origin),
    QUICKBOOKS_REDIRECT_URI: "http://127.0.0.1" + root + "/quickbooks/callback",
  } }] });
  await srv.listen();
  ({ DB: db } = await srv.getWorker().getEnv());
  ADMIN = (await ok("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  await ok("POST", "/api/admin/users", { name: "Pat", username: "pat", role: "manager", password: "temporary-password" });
  STAFF = (await ok("POST", "/api/auth/change", { username: "pat", password: "temporary-password", newPassword: "pat-password-1" }, null)).cookie;
});
after(async () => { try { await srv?.close(); } finally { await provider?.stop(); } });

async function connectLive() {
  const config = root + "/quickbooks";
  const { body: started } = await ok("POST", config + "/connect?environment=production", {});
  const state = new URL(started.authorizeUrl).searchParams.get("state");
  assert.equal((await call("GET", config + "/callback?code=test-code&realmId=1234567890&state=" + state)).status, 303);
  const { body: pending } = await ok("GET", config + "/status?environment=production");
  await ok("POST", config + "/confirm?environment=production", { ifVersion: pending.connection.version, vatNumber: "GB123456789", confirmed: true });
  await sql("UPDATE quickbooks_settings SET active_environment='production',version=version+1 WHERE id=1");
}

test("Find in QuickBooks searches Live customers and links one to a business, never changing QuickBooks", async () => {
  const add = async business => (await ok("POST", root + "/customers", { business, contact: "", email: "", address: "1 Road", postcode: "NR1 1AA", status: "Active" })).body.customer;
  const cafe = await add("Corner Cafe"), deli = await add("Market Deli");
  const search = (q, customer = cafe.id, cookie = ADMIN) => call("GET", `${root}/customers/quickbooks?${new URLSearchParams({ q, customer })}`, undefined, cookie);

  assert.ok([401, 403].includes((await search("Example", cafe.id, null)).status), "signed out");
  assert.equal((await search("Example", cafe.id, STAFF)).status, 403, "managers can't search");
  assert.equal((await call("PUT", `${root}/customers/${cafe.id}/quickbooks`, { quickbooksCustomer: "1" }, STAFF)).status, 403, "or link");
  const before = await search("Example");
  assert.deepEqual([before.status, before.body.code], [409, "quickbooks_live_required"], "only against QuickBooks Live");

  await connectLive();
  assert.equal((await search("E")).status, 400, "two letters at least");
  const found = (await ok("GET", `${root}/customers/quickbooks?q=${encodeURIComponent("customer 10")}&customer=${cafe.id}`)).body;
  assert.deepEqual(found.customers.map(c => c.name), ["Example customer 10", "Example customer 100", "Example customer 101"]);
  assert.deepEqual(found.customers[0], { id: "10", name: "Example customer 10", company: "", email: "private@example.test", postcode: "", town: "", active: true, gbp: true });
  assert.equal(found.customers[1].gbp, false, "the euro customer is shown as not in pounds");
  assert.equal(found.linkedId, "");
  assert.equal(JSON.stringify(found).includes("DO-NOT-RETURN"), false, "QuickBooks' private notes never come back");
  const query = provider.state.calls.filter(c => c.path.includes("/query")).map(c => decodeURIComponent(c.query)).find(p => p.includes("LIKE"));
  assert.match(query, /DisplayName LIKE '%customer 10%'/);
  assert.equal((await ok("GET", `${root}/customers/quickbooks?q=${encodeURIComponent("50% off_")}`)).body.customers.length, 0, "wildcards typed are taken as spaces");

  // Linking: refused for the wrong currency or a missing customer; otherwise the QuickBooks name is saved on the business.
  assert.equal((await call("PUT", `${root}/customers/${cafe.id}/quickbooks`, { quickbooksCustomer: "100" })).status, 409, "not in pounds");
  assert.equal((await call("PUT", `${root}/customers/${cafe.id}/quickbooks`, { quickbooksCustomer: "999" })).status, 409, "gone from QuickBooks");
  assert.equal((await call("PUT", `${root}/customers/${cafe.id}/quickbooks`, { quickbooksCustomer: "x" })).status, 400);
  const linked = (await ok("PUT", `${root}/customers/${cafe.id}/quickbooks`, { quickbooksCustomer: "10" })).body;
  assert.deepEqual([linked.linked, linked.quickbooksName, linked.quickbooksCustomer], [false, "Example customer 10", { id: "10", name: "Example customer 10" }],
    "with no Mappings yet it's matched by its QuickBooks name");
  assert.equal((await sql("SELECT json_extract(data,'$.quickbooksName') AS n FROM wholesale_preview WHERE id=?", cafe.id))[0].n, "Example customer 10");
  const edited = (await ok("GET", root + "/customers?" + new URLSearchParams({ q: "Corner" }))).body;
  assert.ok(JSON.stringify(edited).includes("Corner Cafe"));

  // With Mappings, the link itself is saved, and a QuickBooks customer belongs to one business only.
  const realm = "1234567890";
  await sql(`INSERT OR REPLACE INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at)
    VALUES('production','${realm}',json_object('customerLinks',json_object(),'coffeeItemId','1','deliveryItemId','','taxMappings',json_array(),'termLinks',json_object()),3,${Date.now()})`);
  assert.equal((await ok("PUT", `${root}/customers/${cafe.id}/quickbooks`, { quickbooksCustomer: "10" })).body.linked, true);
  assert.equal((await sql(`SELECT json_extract(data,'$.customerLinks."${cafe.id}"') AS link FROM quickbooks_environment_mappings`))[0].link, "10");
  const taken = await call("PUT", `${root}/customers/${deli.id}/quickbooks`, { quickbooksCustomer: "10" });
  assert.deepEqual([taken.status, taken.body.code], [409, "quickbooks_linked"]);
  assert.match(taken.body.error || taken.text, /Corner Cafe/);
  assert.equal((await sql("SELECT json_extract(data,'$.quickbooksName') AS n FROM wholesale_preview WHERE id=?", deli.id))[0].n, null, "a refused link saves nothing");
  assert.equal((await call("PUT", `${root}/customers/${cafe.id}/quickbooks`, { quickbooksCustomer: "11" })).body.code, "quickbooks_linked", "already linked elsewhere");
  const shown = (await ok("GET", `${root}/customers/quickbooks?q=${encodeURIComponent("customer 10")}&customer=${deli.id}`)).body.customers[0];
  assert.equal(shown.linkedTo, "Corner Cafe", "the list says who has it");
  assert.equal((await ok("GET", `${root}/customers/quickbooks?q=${encodeURIComponent("customer 10")}&customer=${cafe.id}`)).body.linkedId, "10");

  // A later save of the business keeps its QuickBooks name (the form can't change it).
  const now = (await sql("SELECT version FROM wholesale_preview WHERE id=?", cafe.id))[0].version;
  await ok("PUT", `${root}/customers/${cafe.id}`, { business: "Corner Cafe Ltd", contact: "", email: "", address: "1 Road", postcode: "NR1 1AA", status: "Active", quickbooksName: "Something else", ifVersion: now });
  assert.equal((await sql("SELECT json_extract(data,'$.quickbooksName') AS n FROM wholesale_preview WHERE id=?", cafe.id))[0].n, "Example customer 10");

  assert.ok(provider.state.calls.filter(c => /\/customer/.test(c.path)).every(c => c.method === "GET"), "QuickBooks is only read");
  assert.ok((await sql("SELECT count(*) AS n FROM audit_log WHERE kind='wholesale_quickbooks_customer'"))[0].n >= 2);
});
