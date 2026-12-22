// The admin section's API (src/adminView.ts, src/admin.ts) and its own address (ADMIN_HOST), against `wrangler dev`
// with a fresh local database. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, ADMIN, STAFF, MANAGER, ids = {};
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
const postJson = (base, url, body) => fetch(base + url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function call(method, path, body, cookie = ADMIN, base = srv.base) {
  const r = await fetch(base + path, { method, redirect: "manual", headers: { "content-type": "application/json", cookie }, body: body && JSON.stringify(body) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, body: json, text, headers: r.headers };
}
async function firstSignIn(username, temp, chosen) {
  await postJson(srv.base, "/api/auth/login", { username, password: temp });
  const r = await postJson(srv.base, "/api/auth/change", { username, password: temp, newPassword: chosen });
  assert.equal(r.status, 200);
  return cookieOf(r);
}
const today = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });

before(async () => {
  srv = await startServer();
  ADMIN = cookieOf(await postJson(srv.base, "/api/auth/setup", { name: "Sam Patel", username: "sam.patel", password: "admin-pass-1", code: SETUP_CODE }));
  for (const [name, username, role] of [["Alex Brown", "alex", "staff"], ["Max Moore", "max", "manager"]]) {
    ids[name] = (await call("POST", "/api/admin/users", { name, username, role, password: "temp-pass-1" })).body.user.id;
  }
  STAFF = await firstSignIn("alex", "temp-pass-1", "alex-own-pass");
  MANAGER = await firstSignIn("max", "temp-pass-1", "max-own-pass");
});
after(async () => { await srv?.stop(); });

test("admin page: at /admin for admins (no admin address here), others go back to the diary", async () => {
  const page = await fetch(srv.base + "/admin", { headers: { cookie: ADMIN } });
  assert.equal(page.status, 200);
  const htmlText = await page.text();
  const appScript = htmlText.match(/<script\b(?=[^>]*\bsrc="(?:\/admin\/admin\.js\?v=[0-9a-f]+|\/_releases\/[0-9a-f]{20}\/admin\/admin\.js)")[^>]*><\/script>/)?.[0];
  assert.ok(appScript, "ordered dependency linked by fingerprint");
  assert.match(appScript, /\btype="application\/x-sc-script"/);
  assert.match(appScript, /\bdata-sc-module="SCAdminStarted"/);
  assert.match(appScript, /\bdata-sc-required(?=\s|>)/);
  assert.doesNotMatch(htmlText, /<script>/, "no inline scripts (the CSP allows only the site's own files)");
  assert.equal(page.headers.get("cache-control"), "private, no-store");
  for (const cookie of [STAFF, MANAGER]) for (const p of ["/admin", "/admin/", "/admin.html", "/admin/index.html"]) {
    assert.equal((await call("GET", p, undefined, cookie)).headers.get("location"), "/", p);
  }
});

test("overview: what needs attention, today's diary and this week's rota", async () => {
  const settings = { units: [{ id: "u1", name: "Fridge", kind: "fridge" }], opening: [{ id: "o1", t: "Hands" }], closing: [{ id: "c1", t: "Bins" }], weekly: [], closedDays: [] };
  await call("POST", "/api/db/set", { path: "settings/main", data: settings });
  await call("POST", "/api/db/set", { path: "sites/cafe/settings/main", data: settings });
  await call("POST", "/api/db/set", { path: `sites/cafe/days/${today}`, data: { date: today, temps: { u1: { am: { v: 3 } } }, opening: { items: { o1: true } } } });
  await call("POST", "/api/rota/shifts", { site: "cafe", day: today, start: "08:00", end: "16:00", breakMins: 30, userId: ids["Alex Brown"] });
  const { status, body } = await call("GET", "/api/admin/overview");
  assert.equal(status, 200);
  const cafe = body.diaryToday.find((s) => s.id === "cafe");
  assert.deepEqual([cafe.pct, cafe.status], [50, "Closing checks to do"]);
  assert.equal(body.diaryToday.find((s) => s.id === "asg").setUp, false);
  assert.ok(body.attention.some((a) => a.title === "The ASG isn't set up"));
  assert.ok(body.attention.some((a) => /rota isn't published/.test(a.title)));
  assert.equal(body.rotaWeek.find((s) => s.id === "cafe").hours, 7.5);
  assert.equal(body.stats.people.active, 3);
});

test("overview: notices that happened (errors, failed emails, clocks) can be dismissed, and come back when there's a new one", async () => {
  const report = (message) => call("POST", "/api/errors", { app: "diary", page: "/#day", message });
  const errorsNotice = async () => (await call("GET", "/api/admin/overview")).body.attention.find((a) => /errors? on the site/.test(a.title));
  await report("TypeError: one");
  const n = await errorsNotice();
  assert.equal(n?.dismiss, "errors", "it can be dismissed");
  assert.ok(!(await call("GET", "/api/admin/overview")).body.attention.find((a) => /rota isn't published/.test(a.title))?.dismiss, "things still to do can't");
  assert.equal((await call("POST", "/api/admin/overview/dismiss", { key: "errors" })).status, 200);
  assert.equal(await errorsNotice(), undefined, "gone once dismissed");
  await new Promise((r) => setTimeout(r, 5));
  await report("TypeError: two");
  assert.match((await errorsNotice())?.title || "", /^1 error on the site/, "back for a new error, counting only what's new");
  for (const key of ["", "users", "clock:abc", "errors; DROP TABLE users"]) assert.equal((await call("POST", "/api/admin/overview/dismiss", { key })).status, 400, key);
  assert.equal((await call("POST", "/api/admin/overview/dismiss", { key: "errors" }, MANAGER)).status, 403, "admins only");
});

test("people: account, rota and training together; availability is admin-only", async () => {
  await call("POST", "/api/db/set", { path: "sites/cafe/staff/t1", data: { name: "alex brown", topics: { hygiene: { date: "2026-01-01" }, diary: { date: "2026-01-01" } }, signed: { by: "web:Alex Brown", at: 5 } } });
  await call("POST", "/api/db/set", { path: "staff/t2", data: { name: "Alex Brown", topics: { allergens: { date: "2026-01-01" } } } });
  assert.equal((await call("PUT", `/api/rota/people/${ids["Alex Brown"]}`, { sites: ["cafe"] }, MANAGER)).status, 403, "managers can't set availability");
  assert.equal((await call("PUT", `/api/rota/people/${ids["Alex Brown"]}`, { contractMin: 8, contractMax: 10, sites: ["cafe"], pattern: { sun: "off" } })).status, 200);
  const alex = (await call("GET", "/api/admin/people")).body.people.find((p) => p.name === "Alex Brown");
  assert.deepEqual(alex.training.topics, ["hygiene", "allergens", "diary"], "every site's record, matched by name");
  assert.equal(alex.training.signedAt, 5);
  assert.deepEqual([alex.rota.contractMax, alex.rota.sites, alex.rota.pattern.sun, alex.rota.weekHours], [10, ["cafe"], "off", 7.5]);
  assert.equal(alex.username, "alex");
  assert.ok(!("pin_hash" in alex) && !JSON.stringify(alex).includes("hash"), "never password or PIN hashes");
});

test("sites, and copying a Setup to a site that has none", async () => {
  const before = (await call("GET", "/api/admin/sites")).body.sites;
  assert.deepEqual(before.map((s) => s.setUp), [true, true, false, false]);
  assert.equal((await call("POST", "/api/admin/sites/cafe/copy-setup", { from: "roastery" })).body.code, "conflict", "only to a site with no Setup");
  assert.equal((await call("POST", "/api/admin/sites/factory/copy-setup", { from: "asg" })).body.code, "conflict", "only from a site with one");
  assert.equal((await call("POST", "/api/admin/sites/factory/copy-setup", { from: "roastery" })).status, 200);
  const copied = (await call("POST", "/api/db/get", { path: "sites/factory/settings/main" })).body.data;
  assert.equal(copied.units[0].name, "Fridge");
  assert.equal(copied.opening[0].from, today, "checks count from today at the new site");
  assert.equal(copied.info.address, "122 Ber Street, Norwich, NR1 3ES");
});

test("Activity searches displayed diary labels and omits private fields and non-text labels", async t => {
  const at = Date.now();
  srv.sql(`INSERT INTO docs(path,collection,doc_id,data,source,updated_at,updated_by) VALUES
    ('sites/cafe/maintenance/audit-1','sites/cafe/maintenance','audit-1','{"name":"Cold room gasket"}','web',${at},'web:Reviewer'),
    ('sites/cafe/accidents/audit-2','sites/cafe/accidents','audit-2','{"title":"Private incident detail"}','web',${at},'web:Reviewer'),
    ('sites/cafe/maintenance/audit-3','sites/cafe/maintenance','audit-3','{"name":{"text":"Private nested field"}}','web',${at},'web:Reviewer')`);
  t.after(() => { srv.sql("DELETE FROM docs WHERE path IN ('sites/cafe/maintenance/audit-1','sites/cafe/accidents/audit-2','sites/cafe/maintenance/audit-3')"); });
  const query = term => call("GET", "/api/admin/activity?kind=diary&q=" + encodeURIComponent(term));
  const visible = await query("gasket");
  assert.equal(visible.status,200);
  assert.equal(visible.body.items.length,1);
  assert.match(visible.body.items[0].text,/Cold room gasket/);
  assert.deepEqual((await query("Private incident detail")).body.items,[]);
  const all = await query("Reviewer");
  assert.equal(all.body.items.length,3);
  assert.doesNotMatch(all.text,/Private incident detail|Private nested field|\[object Object\]/);
});

test("Activity filters legacy errors and audit entries after redaction, preserving reference lookup and UK dates", async t => {
  const at = Date.now();
  const first = Date.UTC(new Date().getUTCFullYear() - 1, 6, 1, 23, 45);
  srv.sql(`INSERT INTO errors(key,source,app,page,message,first_at,last_at,count)
    VALUES ('redaction-fixture','page','admin','/sample?token=historicalsecret','Legacy example',${first},${at},2);
    INSERT INTO audit_log(at,kind,text) VALUES (${at},'redaction_fixture','Legacy example Bearer historicalsecret')`);
  t.after(() => { srv.sql("DELETE FROM errors WHERE key='redaction-fixture'; DELETE FROM audit_log WHERE kind='redaction_fixture'"); });
  const find = async (kind, q) => (await call("GET", "/api/admin/activity?kind=" + kind + "&q=" + encodeURIComponent(q))).body.items;
  for (const kind of ["account","errors"]) {
    assert.deepEqual(await find(kind, "historicalsecret"), []);
    const [event] = await find(kind, "legacy example");
    assert.ok(event);
    assert.doesNotMatch(JSON.stringify(event), /historicalsecret/);
    if (kind === "errors") {
      assert.match(event.where, /times since .*2 Jul/);
      assert.deepEqual(await find(kind, event.code), [event]);
    }
  }
});

test("account changes, lockouts and failed sign-ins are logged; activity and security show them", async () => {
  await call("PATCH", `/api/admin/users/${ids["Max Moore"]}`, { role: "staff" });
  await call("PATCH", `/api/admin/users/${ids["Max Moore"]}`, { role: "manager" });
  for (let i = 0; i < 5; i++) await postJson(srv.base, "/api/auth/login", { username: "alex", password: "wrong-pass-1" });
  await postJson(srv.base, "/api/auth/login", { username: "my-secret-password", password: "x" });
  const act = (await call("GET", "/api/admin/activity?kind=account")).body.items.map((i) => i.text);
  assert.ok(act.includes("Sam Patel made Max Moore staff"), act.join(" | "));
  assert.ok(act.includes("Alex Brown was locked out after 5 wrong passwords"));
  assert.ok(act.includes("Sam Patel copied the Roastery's diary Setup to the Factory"));
  assert.ok(!act.some((t) => /Wrong password/.test(t)), "failed sign-ins are on Security, not Activity");
  const all = (await call("GET", "/api/admin/activity")).body.items;
  assert.ok(all.some((i) => i.kind === "diary" && /Sam Patel updated the diary for/.test(i.text)));
  const sec = (await call("GET", "/api/admin/security")).body;
  assert.deepEqual(sec.locked.map((l) => l.name), ["Alex Brown"]);
  assert.ok(sec.failed24h >= 6);
  assert.ok(!JSON.stringify(sec).includes("my-secret-password"), "a typed username is never logged");
  await call("PATCH", `/api/admin/users/${ids["Alex Brown"]}`, { unlock: true });
  assert.equal((await call("GET", "/api/admin/security")).body.locked.length, 0);
});

test("exports: people and shifts as CSV, safe to open in a spreadsheet", async () => {
  await call("PATCH", `/api/admin/users/${ids["Alex Brown"]}`, { name: "=Alex Brown" });
  const people = await call("GET", "/api/admin/export/people.csv");
  assert.match(people.headers.get("content-type"), /text\/csv/);
  assert.match(people.text, /^"name","username","role"/);
  assert.match(people.text, /"'=Alex Brown"/, "a leading = can't run as a formula");
  assert.doesNotMatch(people.text, /hash|pin_/);
  await call("PATCH", `/api/admin/users/${ids["Alex Brown"]}`, { name: "Alex Brown" });
  const shifts = await call("GET", `/api/admin/export/shifts.csv?from=${today}&to=${today}`);
  assert.match(shifts.text, /"Cafe","Alex Brown","","08:00","16:00","30","","","","7.5",""/);
  assert.equal((await call("GET", "/api/admin/export/shifts.csv?from=2026-12-01&to=2026-01-01")).status, 400);
});

test("everyone: reset quick PINs and sign everyone out", async () => {
  assert.equal((await call("POST", "/api/auth/pin", { pin: "4826" }, MANAGER)).status, 200);
  assert.equal((await call("POST", "/api/admin/security/reset-pins")).body.reset, 1);
  assert.equal((await call("GET", "/api/admin/security")).body.quickPins, 0);
  assert.equal((await call("POST", "/api/admin/security/sign-out-all")).status, 200);
  assert.equal((await call("GET", "/api/admin/overview")).status, 401, "including the admin who did it");
  assert.equal((await call("GET", "/api/rota/me", undefined, STAFF)).status, 401);
  ADMIN = cookieOf(await postJson(srv.base, "/api/auth/login", { username: "sam.patel", password: "admin-pass-1" }));
  assert.ok((await call("GET", "/api/admin/activity?kind=account")).body.items.some((i) => i.text === "Sam Patel signed everyone out"));
});

// The admin section's own address, end to end: a second server whose ADMIN_HOST is the hostname the Worker sees
// under `wrangler dev`.
test("the admin host: admins only, its page at /, nothing of the diary's", async () => {
  const host = await startServer({ vars: { ADMIN_HOST: "staffstrangerscoffee.com" } });
  try {
    const setup = cookieOf(await postJson(host.base, "/api/auth/setup", { name: "Host Admin", username: "host", password: "admin-pass-1", code: SETUP_CODE }));
    const get = (p, cookie) => call("GET", p, undefined, cookie, host.base);
    assert.equal((await get("/")).headers.get("location"), "/signin", "signed out: sign in first");
    const home = await get("/", setup);
    assert.equal(home.status, 200);
    assert.match(home.text, /admin\.js/);
    const monitoring = ["/admin/crm-intelligence.js", "/admin/reliability.js"];
    const accountScripts = ["directory", "billing", "coffee", "shipping", "support"].map(area => `/admin/crm-account-${area}.js`);
    for (const p of [...monitoring, "/admin/people.js", "/admin/people.css", "/admin/admin-shell.css", "/admin/roasting.js", "/admin/roasting.css", "/admin/crm-intelligence.css", "/admin/reliability.css", "/admin/admin.js", "/admin/settings.js", "/admin/settings.css", "/admin/payment-hub-allocation.js", "/admin/payment-hub-receipts.js", "/admin/payroll-review.css", "/shared/payroll-review.js", ...accountScripts, "/admin/crm-account-consolidation.css", "/admin/crm-account.js", "/admin/crm-account.css", "/admin/crm.js", "/admin/crm.css", "/admin/overview.js", "/admin/overview.css", "/admin/bike-courier.js", "/admin/bike-courier.css", "/admin/quickbooks.js", "/admin/quickbooks-history.js", "/admin/quickbooks-history-withheld.js", "/admin/quickbooks-history-checks.js", "/admin/quickbooks-history.css", "/admin/wholesale-invoice-workflows.js", "/admin/wholesale-invoice-workspace.js", "/admin/wholesale-invoices.js", "/admin/wholesale-tools.js", "/admin/payment-hub.js", "/admin/wholesale.js", "/admin/admin.css", "/admin/wholesale-invoices.css", "/admin/wholesale-print.js", "/admin/wholesale-print.css", "/admin/wholesale-insights-import.js", "/admin/wholesale-tabs.js", "/admin/wholesale-tabs.css", "/admin/sickness.js", "/admin/sickness.css", "/admin/consumer-collection.js", "/admin/consumer.js", "/admin/consumer.css", "/admin/wholesale-import.js", "/admin/wholesale-insights.js", "/admin/wholesale-insights.css", "/shared/wholesale-packing.js", "/shared/wholesale-packing.css", "/shared/royal-mail-replace.js", "/shared/wholesale-boxes.js", "/shared/wholesale-boxes.css", "/admin/wholesale-shipping.js", "/shared/dispatch-queue.js", "/shared/dispatch-queue.css", "/shared/collection-handover.js", "/shared/collection-handover.css", "/admin/royal-mail-attention.js", "/admin/royal-mail-checks.js", "/admin/royal-mail-tracking.js", "/admin/royal-mail-tracking.css", "/admin/royal-mail-labels.js", "/admin/royal-mail-labels.css", "/admin/label-pdfjs.js", "/admin/label-pdf-worker.js", "/theme.css", "/icon-192.png", "/shared/core.js", "/shared/wholesale-preparation.js", "/shared/wholesale-preparation.css", "/shared/wholesale-order-entry.js", "/shared/wholesale-order-entry.css", "/wholesale/images/brazil.webp"]) assert.equal((await get(p, setup)).status, 200, p);
    const dependencies = [...home.text.matchAll(/<script type="application\/x-sc-script"[^>]+src="([^"]+)"><\/script>/g)].map(([, url]) => {
      const pinned = /^(?:\/_releases\/[0-9a-f]{20}(\/[^?]+)|(\/[^?]+)\?v=[0-9a-f]+)$/.exec(url);
      assert.ok(pinned, `Admin dependency must be pinned: ${url}`);
      return pinned[1] || pinned[2];
    });
    assert.deepEqual(dependencies, ["/shared/focus.js", "/shared/core.js", "/shared/payroll-review.js", "/shared/wholesale-preparation.js", "/shared/wholesale-order-entry.js", "/admin/bike-courier.js", "/admin/quickbooks.js", "/admin/quickbooks-history.js", "/admin/quickbooks-history-withheld.js", "/admin/quickbooks-history-checks.js", "/admin/wholesale-invoice-workflows.js", "/admin/payment-hub-allocation.js", "/admin/payment-hub-receipts.js", "/admin/wholesale-invoice-workspace.js", "/admin/wholesale-invoices.js", "/shared/wholesale-packing.js", "/admin/wholesale-print.js", "/admin/wholesale-insights-import.js", "/admin/wholesale-import.js", "/admin/wholesale-insights.js", "/admin/wholesale-tabs.js", "/admin/sickness.js", "/admin/consumer-collection.js", "/admin/consumer.js", "/shared/royal-mail-replace.js", "/shared/wholesale-boxes.js", "/admin/wholesale-shipping.js", "/shared/dispatch-queue.js", "/shared/collection-handover.js", "/admin/royal-mail-attention.js", "/admin/royal-mail-checks.js", "/admin/royal-mail-tracking.js", "/admin/royal-mail-labels.js", "/admin/wholesale-tools.js", "/admin/payment-hub.js", "/admin/wholesale.js", "/admin/settings.js", ...accountScripts, "/admin/crm-account.js", "/admin/crm.js", ...monitoring, "/shared/parts.js", "/admin/parts-look.js", "/admin/parts.js", "/admin/roasting.js", "/admin/people.js", "/admin/overview.js", "/admin/admin.js"], "the bootstrap keeps core and helpers before their dependants");
    for (const p of ["/diary/core.js", "/index.html", "/rota/", "/admin/"]) assert.equal((await get(p, setup)).headers.get("location"), "/", p + " goes to /");
    assert.equal((await call("POST", "/api/db/get", { path: "days/x" }, setup, host.base)).status, 404, "the diary's data API isn't here");
    assert.equal((await get("/api/admin/overview", setup)).status, 200);
    assert.equal((await get("/api/admin/wholesale/bike-courier", setup)).status, 200);
    assert.equal((await get("/api/admin/wholesale/bike-courier")).status, 401);
    const consumer = await get("/api/admin/consumer", setup);
    assert.equal(consumer.status, 200);
    assert.equal(consumer.body.connected, false, "consumer preview setup has no service token");
    assert.equal((await get("/api/admin/consumer")).status, 401);
    assert.equal((await get("/api/admin/consumer/collection")).status, 401);
    assert.equal((await get("/api/staff-orders/orders", setup)).status,404,"staff orders stay on the diary host");
    assert.equal((await get("/api/rota/links", setup)).body.admin, "/");
    // A member of staff who opens the admin address goes back to the diary; its API refuses them.
    await call("POST", "/api/admin/users", { name: "Kim Lee", username: "kim", role: "manager", password: "temp-pass-1" }, setup, host.base);
    await postJson(host.base, "/api/auth/login", { username: "kim", password: "temp-pass-1" });
    const kim = cookieOf(await postJson(host.base, "/api/auth/change", { username: "kim", password: "temp-pass-1", newPassword: "kim-own-pass" }));
    // To the diary's address (which `wrangler dev` rewrites to its own, local one).
    const diary = [host.base + "/", "https://staffstrangerscoffee.com/"];
    assert.ok(diary.includes((await get("/", kim)).headers.get("location")), "managers go to the diary");
    assert.equal((await get("/api/admin/people", kim)).status, 403);
    assert.equal((await get("/api/admin/wholesale/bike-courier", kim)).status, 403);
    assert.equal((await get("/api/admin/consumer", kim)).status, 403);
    assert.equal((await get("/api/admin/consumer/collection", kim)).status, 403);
    assert.equal((await get("/admin/admin.js", kim)).status, 200, "data-free code can verify an expired identity");
    assert.equal((await get("/shared/core.js", kim)).status, 200, "shared code has no account data");
  } finally { await host.stop(); }
});

test("with an admin address, /admin on the diary goes there", async () => {
  const host = await startServer({ vars: { ADMIN_HOST: "admin.example.test" } });
  try {
    const setup = cookieOf(await postJson(host.base, "/api/auth/setup", { name: "Host Admin", username: "host", password: "admin-pass-1", code: SETUP_CODE }));
    assert.equal((await call("GET", "/admin", undefined, setup, host.base)).headers.get("location"), "https://admin.example.test/");
    assert.equal((await call("GET", "/api/rota/links", undefined, setup, host.base)).body.admin, "https://admin.example.test/");
  } finally { await host.stop(); }
});
