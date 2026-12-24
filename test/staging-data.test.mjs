// The sample data for staging (src/stagingSeed.ts): who may fill it, that every step is small and safe to repeat, that
// Start again keeps accounts made by hand, and that nothing in it could be mistaken for a real person or reach one.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { SETUP_CODE, startServer } from "./harness.mjs";
import { LOGIN, ORIGIN, pair, PASSWORD, startStaging } from "./staging-fixture.mjs";

const PAGE = ORIGIN + "/staging/data";
// Workers Free allows 50 D1 queries a request; signing in and saving the place take a few of those.
const MOST_QUERIES = 42;
let site, db, admin, fresh;

const post = (body, cookie = admin, headers) => site.json("POST", PAGE, body, cookie, headers);
const rows = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
const tables = async () => (await rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")).map((r) => r.name);
async function counts() {
  const out = {};
  for (const name of await tables()) { const [{ n }] = await rows(`SELECT COUNT(*) AS n FROM "${name}"${name === "docs" ? " WHERE deleted=0" : ""}`); if (n) out[name] = n; }
  return out;
}
async function signIn(username, password) {
  const r = await site.json("POST", ORIGIN + "/api/auth/login", { username, password });
  return { ...r, cookie: r.status === 200 ? site.door + "; " + pair(r.response, "dev_sfbb_session") : null };
}
async function finish() {
  let most = 0, steps = 0, state;
  do {
    const r = await post({ action: "step" });
    assert.equal(r.status, 200, r.raw);
    state = r.data; steps++; most = Math.max(most, state.queries);
    assert.ok(steps < 600, "it ends");
  } while (state.phase !== "done");
  return { most, steps };
}

before(async () => {
  site = await startStaging();
  await site.open();
  admin = site.admin;
  db = await site.db();
  fresh = Object.keys(await counts());
});
after(async () => { await site?.stop(); });

test("only staging's own admin, from the page itself, can fill it", async () => {
  // Anyone past the door may read who to sign in as.
  const reads = async (cookie) => {
    const r = await site.fetchAt(PAGE, { cookie }), html = await r.text();
    assert.equal(r.status, 200); assert.match(html, /<strong>tilly\.marsh<\/strong>/); assert.match(html, /<strong>larkspur\.hotel<\/strong>/);
    assert.match(html, /Staging has no sample data yet\. Sign in as <strong>strangers<\/strong> to add it\./); assert.doesNotMatch(html, /<script|<form|<progress/);
  };
  await reads(site.door);
  assert.equal((await post({ action: "start" }, site.door)).status, 403);
  assert.equal((await site.json("POST", PAGE, { action: "start" }, admin.split("; ").pop())).status, 401, "the door still has to be open");
  for (const origin of ["https://staffstrangerscoffee.com", "https://rota.dev.staffstrangerscoffee.com", "https://shop.dev.staffstrangerscoffee.com", "null"]) assert.equal((await post({ action: "start" }, admin, { origin })).status, 403, origin);

  for (const role of ["staff", "manager", "admin"]) {
    await site.json("POST", ORIGIN + "/api/admin/users", { name: "Hand Made " + role, username: "hand." + role, role, password: "temporary-password" }, admin);
    const changed = await site.json("POST", ORIGIN + "/api/auth/change", { username: "hand." + role, password: "temporary-password", newPassword: "hand-made-password" });
    const cookie = site.door + "; " + pair(changed.response, "dev_sfbb_session");
    await reads(cookie);
    for (const body of [{ action: "start" }, { action: "step" }]) assert.equal((await post(body, cookie)).status, 403);
  }
  for (const body of [{ action: "step" }, { action: "clear" }, {}]) assert.equal((await post(body)).status, 400, JSON.stringify(body));
  assert.deepEqual(await rows("SELECT name FROM sqlite_master WHERE name='staging_seed' AND EXISTS (SELECT 1 FROM users WHERE username='tilly.marsh')"), [], "nothing was made");

  const page = await site.fetchAt(PAGE, { cookie: admin }), html = await page.text();
  assert.equal(page.status, 200); assert.match(html, /data-next="\/" data-start="start"/); assert.match(html, /<form id="again" hidden>/);
  for (const name of ["tilly.marsh", "larkspur.hotel"]) assert.match(html, new RegExp(`<strong>${name.replace(".", "\\.")}</strong>`));
  for (const next of ["https://evil.example/", "//evil.example", "https://staffstrangerscoffee.com/", "https://rota.dev.staffstrangerscoffee.com/", "/staging/door", "javascript:alert(1)"]) {
    assert.match(await (await site.fetchAt(PAGE + "?next=" + encodeURIComponent(next), { cookie: admin })).text(), /data-next="\/"/, next);
  }
  assert.match(await (await site.fetchAt(PAGE + "?next=" + encodeURIComponent("/shop/coffee/?a=1"), { cookie: admin })).text(), /data-next="\/shop\/coffee\/\?a=1"/);
  assert.match(page.headers.get("content-security-policy"), /script-src 'self';/); assert.doesNotMatch(page.headers.get("content-security-policy"), /script-src[^;]*unsafe/);
});

let filled;
test("it fills in small steps, one at a time, and carries on from where it got to", async () => {
  const started = await post({ action: "start" });
  assert.equal(started.status, 200, started.raw); assert.equal(started.data.phase, "filling");
  // Until it is finished, signing in leads back to it, and opening it carries on.
  assert.equal((await site.enter(PASSWORD, { next: "/rota/?a=1" })).headers.get("location"), "/staging/data?next=" + encodeURIComponent("/rota/?a=1"));
  assert.match(await (await site.fetchAt(PAGE, { cookie: admin })).text(), /data-start="step"/);
  // While one step is running, another page is told to wait; one that was cut off can be taken over after a minute.
  await db.prepare("UPDATE staging_seed SET lease=?").bind(Date.now() + 30_000).run();
  for (const body of [{ action: "step" }, { action: "start", again: true }]) assert.equal((await post(body)).data.code, "seed_busy");
  await db.prepare("UPDATE staging_seed SET lease=?").bind(Date.now() - 1).run();
  const both = await Promise.all([post({ action: "step" }), post({ action: "step" })]);
  for (const r of both) assert.ok(r.status === 200 || r.data.code === "seed_busy", r.raw);
  const { unit } = JSON.parse((await rows("SELECT data FROM staging_seed"))[0].data);
  assert.ok(unit > 0); assert.equal((await post({ action: "start" })).data.unit, unit, "started again by a reload, it keeps its place");
  assert.doesNotMatch(both.map((r) => r.raw).join(), /hash|salt/);

  const { most, steps } = await finish();
  assert.ok(most <= MOST_QUERIES, `the largest step ran ${most} queries`); assert.ok(steps > 20);
  const [{ data }] = await rows("SELECT data FROM staging_seed");
  assert.doesNotMatch(data, /hash|salt|p\d+:/, "never the hash");
  assert.equal((await site.enter(PASSWORD, { next: "/orders" })).headers.get("location"), "/orders");
  assert.deepEqual(site.outside, []); assert.deepEqual(site.logs.filter((l) => l.includes("staging_seed_failed") || l.includes("staging_outbound_refused")), []);
  filled = await counts();
  assert.match(await (await site.fetchAt(PAGE, { cookie: admin })).text(), /data-start="" hidden>[\s\S]*<form id="again"><h2>Start again/);
  assert.equal((await post({ action: "start" })).data.phase, "done", "a stale page fills nothing twice");
});

test("every sample person signs in with the same password as staging, in their own role and with no quick PIN", async () => {
  const people = await rows("SELECT username, role, quick_hash, must_change FROM users WHERE created_by='Sample data' ORDER BY username");
  assert.equal(people.length, 10);
  assert.deepEqual([...new Set(people.map((p) => p.role))].sort(), ["admin", "manager", "staff"]);
  for (const person of people) {
    assert.equal(person.quick_hash, null); assert.equal(person.must_change, 0);
    const { status, data, raw } = await signIn(person.username, PASSWORD);
    assert.equal(status, 200, person.username + raw); assert.equal((data.user ?? data).role, person.role);
  }
  const accounts = await rows("SELECT username, approval_status FROM wholesale_accounts");
  assert.equal(accounts.length, 13);
  for (const { username, approval_status } of accounts) {
    const r = await site.json("POST", ORIGIN + "/api/wholesale/auth/login", { username, password: PASSWORD });
    assert.equal(r.status, approval_status === "approved" ? 200 : 403, username + r.raw);
  }
  // At the one address, a business signed in on the same device comes before staging's admin, until it signs out.
  const session = async (cookie) => (await site.json("GET", ORIGIN + "/api/wholesale/session", undefined, cookie)).data;
  const customer = (await site.json("POST", ORIGIN + "/api/wholesale/auth/login", { username: "larkspur.hotel", password: PASSWORD }, admin)).response, both = admin + "; " + pair(customer, "dev_sf_wholesale_session");
  const [staff, business] = [await session(admin), await session(both)];
  assert.deepEqual([staff.me.role, staff.preview, staff.customer], ["admin", true, null]);
  assert.deepEqual([business.me.role, business.preview, business.customer.business], ["wholesale", false, "Larkspur Hotel"]);
  assert.equal((await site.json("GET", ORIGIN + "/api/auth/me", undefined, both)).data.user.name, "Staging admin", "still staff everywhere else");
});

test("each area has what its screens need", async () => {
  const get = async (url, cookie = admin) => { const r = await site.json("GET", url, undefined, cookie); assert.equal(r.status, 200, url + r.raw); return r.data; };
  const one = async (sql, ...args) => Object.values((await rows(sql, ...args))[0])[0];
  // Diary: three sites, with something overdue and something waiting.
  assert.deepEqual((await rows("SELECT DISTINCT collection FROM docs WHERE collection LIKE '%days' ORDER BY 1")).map((r) => r.collection), ["days", "sites/asg/days", "sites/cafe/days"]);
  for (const kind of ["cleaning", "extras", "fire", "handover", "deliveries", "maintenance", "accidents", "proveit", "allergens", "suppliers", "contacts", "staff", "reviews", "plans", "onboarding", "inspections", "weeks"]) assert.ok(filled.docs && await one("SELECT COUNT(*) FROM docs WHERE collection LIKE ? AND deleted=0", "%" + kind) > 0, kind);
  // Private records are verified, so the people they belong to can see them.
  assert.equal(await one("SELECT COUNT(*) FROM docs WHERE collection LIKE '%staff' AND deleted=0 AND employee_privacy_version IS NOT seq"), 0);

  // Rota: this week and next are published, the one after is a draft.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
  const monday = (n) => new Date(Date.parse(today) - ((new Date(today).getUTCDay() + 6) % 7) * 864e5 + n * 7 * 864e5).toISOString().slice(0, 10);
  const published = Object.fromEntries((await rows("SELECT week, published_at AS at FROM rota_weeks")).map((r) => [r.week, !!r.at]));
  assert.deepEqual([-1, 0, 1, 2].map((n) => published[monday(n)]), [true, true, true, false]);
  assert.ok(await one("SELECT COUNT(*) FROM rota_shifts WHERE user_id IS NULL AND day>?", today) > 0, "open shifts");
  assert.equal(await one("SELECT COUNT(*) FROM rota_requests WHERE status='open'"), 2);
  assert.equal(await one("SELECT COUNT(*) FROM rota_leave_allowances") >= 10, true);
  assert.equal(await one("SELECT COUNT(*) FROM rota_time_off WHERE status='requested'"), 2);
  assert.equal(await one("SELECT COUNT(*) FROM rota_sickness"), 2); assert.equal(await one("SELECT COUNT(*) FROM rota_extra_hours WHERE status='pending'"), 1);

  // Wholesale: every status, a year of dispatched orders, and invoices in every state.
  const orders = Object.fromEntries((await rows("SELECT json_extract(data,'$.status') AS s, COUNT(*) AS n FROM wholesale_preview WHERE kind='order' GROUP BY 1")).map((r) => [r.s, r.n]));
  for (const status of ["New", "Preparing", "Ready", "Dispatched", "Cancelled"]) assert.ok(orders[status] > 0, status);
  const total = Object.values(orders).reduce((a, b) => a + b); assert.ok(total >= 55 && total <= 75, `${total} orders`);
  assert.ok(await one("SELECT MIN(json_extract(data,'$.createdAt')) FROM wholesale_preview WHERE kind='order'") < Date.now() - 320 * 864e5);
  assert.equal(await one("SELECT COUNT(*) FROM wholesale_royal_mail_box_plans"), 1);
  const tabs = await get(ORIGIN + "/api/admin/wholesale/tabs"); assert.equal(tabs.open.length, 2); assert.equal(tabs.cleared.length, 1);
  const payments = new Set((await get(ORIGIN + "/api/admin/wholesale/invoices")).invoices.map((i) => i.payment.status));
  for (const status of ["paid", "part-paid", "overdue", "unpaid"]) assert.ok(payments.has(status), `${status} in ${[...payments]}`);
  assert.equal(await one("SELECT COUNT(*) FROM wholesale_preview WHERE kind='customer'"), 13);

  const insights = await get(ORIGIN + "/api/admin/wholesale/insights"); assert.ok(insights.weekly.length > 52); assert.ok(insights.customers.length > 5);
  assert.ok((await get(ORIGIN + "/api/staff-orders/orders", (await signIn("tilly.marsh", PASSWORD)).cookie)).orders.length > 0);
  // Some of the emails it would have sent are there to look at.
  assert.ok(await one("SELECT COUNT(*) FROM staging_outbox") >= 4);
});

test("it is all plainly made up", async () => {
  const text = [];
  for (const name of await tables()) if (!["schema_migrations", "secrets"].includes(name)) text.push(...(await rows(`SELECT * FROM "${name}"`)).map((r) => JSON.stringify(r)));
  const everything = text.join("\n");
  const emails = [...new Set(everything.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g))].filter((e) => !/(?:^|[@.])example\.com$/.test(e));
  assert.deepEqual(emails.filter((e) => !e.endsWith("@staffstrangerscoffee.com")), [], "example.com only, but for the site's own sender");
  const phones = [...new Set(everything.match(/\b0\d{4} ?\d{6}\b|\b0\d{4} \d{3} ?\d{3}\b/g))];
  assert.ok(phones.length > 10); assert.deepEqual(phones.filter((p) => !/^(?:01632 960\d{3}|07700 900\d{3})$/.test(p)), [], "Ofcom's numbers for drama");
  const postcodes = [...new Set((await rows("SELECT json_extract(data,'$.postcode') AS p FROM wholesale_preview WHERE kind='customer'")).map((r) => r.p))];
  assert.deepEqual(postcodes.filter((p) => !p.startsWith("ZZ")), []);
});

test("a step run twice changes nothing", async () => {
  // As if every answer had been lost: all of it again, over what is already there.
  await db.prepare("UPDATE staging_seed SET data=json_set(data,'$.phase','filling','$.unit',0)").run();
  await finish();
  const again = await counts();
  for (const name of ["audit_log", "rate_limits", "email_delivery_messages", "secrets", "wholesale_sessions"]) { delete again[name]; delete filled[name]; } // made by the requests and sign-ins themselves
  assert.deepEqual(again, filled);
});

test("Start again clears everything but staging's admin and accounts made by hand, then fills it afresh", async () => {
  await site.json("POST", ORIGIN + "/api/db/set", { path: "sites/cafe/handover/by-hand", data: { text: "Added by a tester", day: "2026-01-01", by: "web:Staging admin", at: 1, cleared: null } }, admin);
  assert.equal((await rows("SELECT path FROM docs WHERE path LIKE '%by-hand' AND deleted=0")).length, 1);
  const before = await counts(), started = await post({ action: "start", again: true });
  assert.equal(started.status, 200, started.raw); assert.equal(started.data.phase, "clearing");
  let state; do { state = (await post({ action: "step" })).data; } while (state.phase === "clearing");
  const cleared = await counts();
  const { KEEP } = await keepList();
  assert.deepEqual(Object.keys(cleared).filter((name) => !KEEP.has(name)), []);
  assert.deepEqual((await rows("SELECT username FROM users ORDER BY 1")).map((r) => r.username), ["hand.admin", "hand.manager", "hand.staff", "strangers"]);
  assert.equal((await site.json("GET", ORIGIN + "/api/auth/me", undefined, admin)).status, 200, "still signed in");
  assert.equal((await rows("SELECT data FROM docs WHERE path LIKE '%by-hand'"))[0].data, null, "a device that has it saved is told it's gone");
  await finish();
  const after = await counts();
  assert.equal(after.docs, before.docs - 1); assert.equal(after.users, before.users);
  for (const name of ["wholesale_preview", "wholesale_invoices", "rota_shifts", "rota_time_off", "crm_profiles", "sales_history", "shop_sales_days"]) assert.equal(after[name], before[name], name);
  assert.equal((await signIn("tilly.marsh", PASSWORD)).status, 200);
  const [{ pin_hash, pin_salt }] = await rows("SELECT pin_hash, pin_salt FROM users WHERE username='tilly.marsh'");
  assert.deepEqual([pin_salt, pin_hash], [LOGIN.kept.salt, LOGIN.kept.hash]);
  assert.deepEqual(site.outside, []);
});

// Read from the source: the module needs the Worker's own runtime.
test("a problem part way lets the admin out to put it right, and trying again carries on", async () => {
  const home = () => site.fetchAt(ORIGIN + "/", { cookie: admin, headers: { accept: "text/html" } });
  await post({ action: "start", again: true });
  let state; do { state = (await post({ action: "step" })).data; } while (state.phase === "clearing");
  await db.prepare("DELETE FROM users WHERE id LIKE '5a3b1e%'").run(); await db.prepare("UPDATE staging_seed SET data=json_set(data,'$.unit',0)").run();
  await db.prepare("UPDATE users SET name='Tilly Marsh', name_key='tilly marsh' WHERE username='hand.staff'").run();
  assert.equal((await home()).headers.get("location"), "/staging/data?next=" + encodeURIComponent("/"));
  const stopped = await post({ action: "step" });
  assert.equal(stopped.status, 500); assert.match(stopped.data.message, /An account you made is also called Tilly Marsh\. Rename it in Admin/);
  assert.equal((await home()).status, 200);
  await db.prepare("UPDATE users SET name='Hand Made staff', name_key='hand made staff' WHERE username='hand.staff'").run();
  assert.equal((await post({ action: "step" })).status, 200);
  assert.equal((await home()).status, 302, "part way again");
});

async function keepList() {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/stagingSeed.ts", import.meta.url), "utf8");
  return { KEEP: new Set([...source.match(/export const KEEP = new Set\(\[([\s\S]*?)\]\)/)[1].matchAll(/"(\w+)"/g)].map((m) => m[1])) };
}
test("rows a migration makes are kept by Start again", async () => {
  const { KEEP } = await keepList();
  assert.deepEqual(fresh.filter((name) => !KEEP.has(name) && name !== "audit_log"), [], "add the table to KEEP in src/stagingSeed.ts");
});

test("the live build has no such page", async () => {
  const live = await startServer();
  try {
    const made = await fetch(live.base + "/api/auth/setup", { method: "POST", headers: { origin: live.base, "content-type": "application/json" }, body: JSON.stringify({ name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }) });
    assert.equal(made.status, 200); const cookie = pair(made, "sfbb_session");
    for (const method of ["GET", "POST"]) {
      const r = await fetch(live.base + "/staging/data", { method, redirect: "manual", headers: { cookie, origin: live.base, "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify({ action: "start" }) } : {}) });
      assert.ok(r.status >= 400, `${method} ${r.status}`);
    }
    assert.deepEqual(live.sql("SELECT name FROM sqlite_master WHERE name LIKE 'staging%'"), []);
  } finally { await live.stop(); }
});
