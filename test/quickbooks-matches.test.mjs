// Orders already invoiced in QuickBooks (the owner's request, 26 Nov 2026): invoices raised by hand in QuickBooks before
// automatic invoicing are matched to their orders, so the orders stop showing as unbilled, without the website issuing,
// posting or emailing anything.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { pairUp, ukDay } from "../src/invoicing/quickbooksMatchMath.ts";
import { createTestHarness } from "wrangler";
import { ROOT, SETUP_CODE, localConfig } from "./harness.mjs";
import { startQuickBooksProvider, quickBooksVars } from "./quickbooks-provider.mjs";

const at = (date, time = "10:00") => Date.parse(`${date}T${time}:00Z`);
const order = (id, business, totalPence, created, dispatched, extra = {}) => ({ id, version: 3, customerId: "c-" + business, business, quickbooksName: null,
  totalPence, createdAt: at(created), dispatchedAt: dispatched ? at(dispatched) : null, onTab: 0, ...extra });
const invoice = (id, customerName, totalPence, date, number = id) => ({ id, number, date, totalPence, customerId: "q-" + customerName, customerName, balancePence: totalPence });

test("pairs each order with one QuickBooks invoice: same customer and total, dated around the order", () => {
  const orders = [
    order("A", "The Old Dairy", 49600, "2026-11-16", null),
    order("B", "The Old Dairy", 49600, "2026-11-17", "2026-11-24"),
    order("C", "The Green Grocers", 61725, "2026-11-23", "2026-11-24"),
    order("D", "The Weavers Arms", 1800, "2026-11-19", "2026-11-19"),
    order("E", "Ribs", 10800, "2026-11-16", "2026-11-24", { quickbooksName: "The Ribs of Beef" }),
    order("F", "SRAM", 2400, "2026-11-23", "2026-11-23"),
    order("G", "Linked Ltd", 5000, "2026-11-20", "2026-11-20"),
    order("H", "Café Ümlaut", 3000, "2026-11-20", "2026-11-20"),
  ];
  const remote = [
    invoice("10237", "The Old Dairy", 49600, "2026-11-23"),
    invoice("10205", "The Old Dairy", 49600, "2026-11-17"),
    invoice("10231", "The Green Grocers", 54225, "2026-11-23"),
    invoice("10197", "The Weavers Arms", 1800, "2026-11-16"),
    invoice("10206", "The Ribs of Beef", 10800, "2026-11-17"),
    invoice("10225", "SRAM", 0, "2026-11-23"),
    { ...invoice("900", "Something else in QuickBooks", 5000, "2026-11-21"), customerId: "q-linked" },
    invoice("901", "Cafe Umlaut", 3000, "2026-11-20"),
    invoice("902", "Cafe Umlaut", 3000, "2026-11-20", "already-used"),
  ];
  const result = Object.fromEntries(pairUp(orders, remote, { "c-Linked Ltd": "q-linked" }, new Set(["902"]), "2026-11-26").map(s => [s.orderId, s]));
  for (const suggestion of [result.A, result.B]) {
    assert.deepEqual([suggestion.match, suggestion.invoice, suggestion.candidates?.map(candidate => candidate.id)],
      ["ambiguous", null, ["10205", "10237"]], "overlapping equal orders need a choice even with two available invoices");
  }
  assert.deepEqual([result.C.match, result.C.invoice.id], ["amount", "10231"], "a different total is offered, not assumed");
  assert.equal(result.D.match, "none", "an invoice from before the order was placed isn't its invoice");
  assert.deepEqual([result.E.match, result.E.invoice.id], ["exact", "10206"], "the QuickBooks name is used");
  assert.equal(result.F.match, "none", "a voided (£0) invoice never counts");
  assert.deepEqual([result.G.match, result.G.invoice.id], ["exact", "900"], "a linked QuickBooks customer matches whatever it's called");
  assert.deepEqual([result.H.match, result.H.invoice.id], ["exact", "901"], "accents and punctuation are ignored; used invoices aren't offered again");
});

test("an exact invoice contested by another order cannot be offered to a differing-total order", () => {
  const today = "2026-11-26";
  const orders = [
    order("A", "Weekly Cafe", 6000, "2026-11-17", "2026-11-18"),
    order("B", "Weekly Cafe", 6000, "2026-11-24", "2026-11-25"),
    order("C", "Weekly Cafe", 6400, "2026-11-24", "2026-11-25"),
  ];
  const suggestions = pairUp(orders, [invoice("1", "Weekly Cafe", 6000, today)], {}, new Set(), today);
  assert.deepEqual(suggestions.map(({ match, invoice, candidateCount }) => [match, invoice, candidateCount]),
    [["ambiguous", null, 1], ["ambiguous", null, 1], ["none", null, 0]]);
});

test("one order with two exact invoices requires a choice", () => {
  const today = "2026-11-26";
  const local = order("A", "Weekly Cafe", 6000, today, today);
  const remote = [invoice("2", "Weekly Cafe", 6000, today), invoice("1", "Weekly Cafe", 6000, "2026-11-25")];
  const [result] = pairUp([local], remote, {}, new Set(), today);
  assert.deepEqual([result.match, result.invoice, result.candidateCount, result.candidates.map(candidate => candidate.id)],
    ["ambiguous", null, 2, ["1", "2"]]);
});

test("an invoice too long after dispatch, or for another customer, isn't offered", () => {
  const [late] = pairUp([order("A", "Flint", 12000, "2026-11-01", "2026-11-02")], [invoice("1", "Flint", 12000, "2026-11-20")], {}, new Set(), "2026-11-26");
  assert.equal(late.match, "none");
  const [other] = pairUp([order("A", "Flint", 12000, "2026-11-21", "2026-11-21")], [invoice("1", "Flintstones", 12000, "2026-11-21")], {}, new Set(), "2026-11-26");
  assert.equal(other.match, "none");
});

test("verified links win over a matching name, while fallback rejects ambiguous identities and foreign currency", () => {
  const today = "2026-11-26";
  const local = order("A", "Café 1", 12000, today, today);
  const named = invoice("1", "Cafe 1", 12000, today);
  const collision = { ...named, id: "2", customerId: "different" };
  const linked = { ...named, id: "3", customerId: "verified", customerName: "Another name" };
  assert.equal(pairUp([local], [named], { [local.customerId]: "verified" }, new Set(), today)[0].match, "none");
  assert.equal(pairUp([local], [named, linked], { [local.customerId]: "verified" }, new Set(), today)[0].invoice.id, "3");
  assert.equal(pairUp([local], [named, collision], {}, new Set(["2"]), today)[0].match, "none");
  assert.equal(pairUp([local], [named], { "another-local": named.customerId }, new Set(), today)[0].match, "none");
  assert.equal(pairUp([local], [{ ...named, currency: "EUR" }], {}, new Set(), today)[0].match, "none");
  assert.equal(pairUp([local], [{ ...named, currency: "" }], {}, new Set(), today)[0].match, "none");
  assert.equal(pairUp([local], [named], {}, new Set(), today, [local, { ...local, customerId: "other" }])[0].match, "none");
});

let srv, worker, db, base, provider, ADMIN, STAFF;
const root = "/api/admin/wholesale";
const cookieOf = r => (r.headers.getSetCookie().find(v => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await srv.fetch(path, { method, redirect: "manual", headers: { connection:"close", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, text, cookie: cookieOf(r) };
}
async function ok(method, path, body, cookie = ADMIN) { const r = await call(method, path, body, cookie); assert.ok(r.status >= 200 && r.status < 300, `${method} ${path}: ${r.status} ${r.text}`); return r; }
before(async () => {
  provider = await startQuickBooksProvider();
  // Keep the requests, scheduled work and fixture SQL on one ephemeral D1 binding.
  // A separate `wrangler d1 execute` process opens the same SQLite file and can take a conflicting snapshot.
  srv = createTestHarness({ root: ROOT, workers: [{ configPath: localConfig(), vars: {
    ADMIN_HOST: "", PREVIEW_HOST: "", WHOLESALE_MINIMUM_ORDER_GRAMS: "0", WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: "no",
    WRITE_LIMIT_PER_15_MIN: "4000", SETUP_CODE, ...quickBooksVars(provider.origin),
    QUICKBOOKS_REDIRECT_URI: "http://127.0.0.1" + root + "/quickbooks/callback",
  } }] });
  base = (await srv.listen()).url.origin;
  worker = srv.getWorker();
  ({ DB: db } = await worker.getEnv());
  ADMIN = (await ok("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  await ok("POST", "/api/admin/users", { name: "Pat", username: "pat", role: "staff", password: "temporary-password" });
  STAFF = (await ok("POST", "/api/auth/change", { username: "pat", password: "temporary-password", newPassword: "pat-password-1" }, null)).cookie;
});
after(async () => {
  try { await srv?.close(); } finally { await provider?.stop(); }
});

async function sql(statement, ...params) {
  const query = db.prepare(statement);
  return (await (params.length ? query.bind(...params) : query).all()).results;
}

test("a matched order stops showing as unbilled and can be taken back; only admins, only with QuickBooks Live", async () => {
  const customer = (await ok("POST", root + "/customers", { business: "Matched Cafe", contact: "Sam", email: "matched@example.test", address: "1 Road", postcode: "NR1 1AA", status: "Active" })).body.customer;
  const account = (await ok("POST", `${root}/customers/${customer.id}/account`, { username: "matchedcafe" })).body;
  const buyer = (await ok("POST", "/api/wholesale/auth/change-password", { username: "matchedcafe", password: account.temporaryPassword, newPassword: "buyer-password-1" }, null)).cookie;
  const profile = (await ok("GET", "/api/wholesale/session", undefined, buyer)).body.customer;
  let placed = (await ok("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), customerVersion: profile.version, delivery: "Roastery collection", lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 2, price: 1800 }] }, buyer)).body.order;
  placed = (await ok("PATCH", `${root}/orders/${placed.id}`, { ifVersion: placed.version, status: "Dispatched", customerId: placed.customerId, note: "" })).body.order;
  const period = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date()).slice(0, 7);
  const unbilled = async () => (await ok("GET", `${root}/invoicing/reconciliation?period=${period}`)).body.orders.unbilled;
  const candidates = async () => (await ok("GET", `${root}/invoicing/batches?period=${period}`)).body.candidates.map(c => c.id);
  assert.equal(await unbilled(), 1);
  assert.deepEqual(await candidates(), [placed.id]);

  for (const cookie of [null, STAFF]) assert.ok([401, 403].includes((await call("GET", root + "/invoicing/quickbooks-matches", undefined, cookie)).status));
  assert.ok([401, 403].includes((await call("POST", root + "/invoicing/quickbooks-matches", { matches: [] }, STAFF)).status));
  const notLive = await call("GET", root + "/invoicing/quickbooks-matches");
  assert.deepEqual([notLive.status, notLive.body.code], [409, "quickbooks_live_required"], "never matched against Sandbox");
  assert.equal((await call("POST", root + "/invoicing/quickbooks-matches", { matches: [{ orderId: "nope" }] })).status, 400);

  // What a confirmed match records (the Live read itself is covered by the pairing tests above).
  await sql(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,txn_date,total_pence,order_total_pence,actor,created_at)
    VALUES ('${placed.id}','${customer.id}','production','realm','58925','10224','2026-11-21',3600,3600,'Owner',${Date.now()})`);
  assert.equal(await unbilled(), 0, "no longer an unbilled dispatch");
  assert.deepEqual(await candidates(), [], "not offered for a batch");
  const old = (await ok("GET", root + "/invoice-settings")).body;
  const config = (await ok("PUT", root + "/invoice-settings", { ifVersion: old.version, seller: { legalName: "Example Merchant Ltd", address: "Test merchant address", vatNumber: "GB123456789", companyNumber: "", email: "accounts@merchant.example", phone: "" }, priceBasis: "inclusive", vatRates: [{ id: "standard", label: "Standard", basisPoints: 2000 }, { id: "zero", label: "Zero rated", basisPoints: 0 }], defaultCoffeeRateId: "zero", deliveryRateId: "standard", invoicePrefix: "AU-", firstInvoiceNumber: 1, paymentInstructions: "Test bank instructions", confirmed: true })).body;
  const issue = await call("POST", `${root}/orders/${placed.id}/invoice`, { orderVersion: placed.version, settingsVersion: config.version, invoiceDate: "2026-11-21", supplyDate: "2026-11-21" });
  assert.equal(issue.status, 409, "and the website won't invoice it again: " + issue.text);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM wholesale_invoices"))[0].n, 0, "no invoice or number used");

  const undone = await ok("DELETE", `${root}/invoicing/quickbooks-matches/${placed.id}`);
  assert.equal(undone.body.removed, true);
  assert.equal(await unbilled(), 1, "taking it back makes it unbilled again");
  assert.equal((await call("DELETE", `${root}/invoicing/quickbooks-matches/${placed.id}`)).status, 404);
  assert.ok((await sql("SELECT COUNT(*) AS n FROM audit_log WHERE kind='wholesale_invoiced_elsewhere'"))[0].n >= 1);
});

async function connectFixture() {
  const config = root + "/quickbooks";
  const { body: started } = await ok("POST", config + "/connect?environment=production", {});
  const url = new URL(started.authorizeUrl);
  assert.equal(url.origin, provider.origin);
  const callback = await call("GET", config + "/callback?code=test-code&realmId=1234567890&state=" + url.searchParams.get("state"));
  assert.equal(callback.status, 303, callback.text);
  const { body: pending } = await ok("GET", config + "/status?environment=production");
  await ok("POST", config + "/confirm?environment=production", { ifVersion: pending.connection.version, vatNumber: "GB123456789", confirmed: true });
  await sql("UPDATE quickbooks_settings SET active_environment='production',version=version+1 WHERE id=1");
}

async function whileReading(work, change, path = "/query") {
  const { promise: wait, resolve: release } = Promise.withResolvers();
  const gate = { path, once: true, wait };
  provider.state.readGate = gate;
  const pending = work();
  try {
    const deadline = performance.now() + 5_000;
    const finished = pending.then(() => true);
    while (provider.state.readGate === gate && performance.now() < deadline) {
      if (await Promise.race([finished, delay(10, false)])) break;
    }
    assert.notEqual(provider.state.readGate, gate, `The local provider did not start reading ${path}`);
    await change();
  } finally {
    if (provider.state.readGate === gate) provider.state.readGate = null;
    release();
    await pending.catch(() => {});
  }
  return pending;
}

test("the Live order pages and confirmations use the same pairing, with all-or-none writes against concurrent changes", async () => {
  await connectFixture();
  const route = root + "/invoicing/quickbooks-matches", now = Date.now(), date = ukDay(now), day = 86400000;
  const { body: { customer } } = await ok("POST", root + "/customers", { business: "Bulk Coffee", address: "1 Road", postcode: "NR1 1AA", status: "Active" });
  const { body: { customer: sibling } } = await ok("POST", root + "/customers", { business: "Bulk Coffee Wholesale", address: "2 Road", postcode: "NR1 1AA", status: "Active" });
  const links = JSON.stringify({ customerLinks: { [customer.id]: "5", [sibling.id]: "5" } });
  await sql(`INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at)
    VALUES ('production','1234567890','${links}',1,${now})`);
  await sql(`WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<201)
    INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
    SELECT 'order','WS-' || printf('%032X',n),json_object('preview',0,'status','Dispatched',
      'createdAt',CASE WHEN n=201 THEN ${now - day} ELSE ${now - 8 * day} END,'dispatchedAt',CASE WHEN n=201 THEN ${now} ELSE ${now - 7 * day} END,
      'customerId',CASE WHEN n=201 THEN '${sibling.id}' ELSE '${customer.id}' END,'totalPence',n+2000),1,${now} FROM counter`);
  const remote = provider.state.invoices.production;
  remote.set("1201", { Id: "1201", DocNumber: "1201", TxnDate: date, TotalAmt: 22.01, Balance: 0, CustomerRef: { value: "5", name: "Bulk Coffee" } });
  const one = (await ok("GET", route + "?limit=1")).body;
  assert.equal(one.suggestions[0].match, "none", "a linked sibling's exact match on a later page takes precedence over an amount suggestion");
  const siblingOrder = "WS-" + (201).toString(16).toUpperCase().padStart(32, "0");
  await ok("PATCH", `${root}/orders/${siblingOrder}`, { ifVersion: 1, status: "Cancelled", customerId: sibling.id });
  const amount = (await ok("GET", route + "?limit=1")).body;
  assert.equal(amount.suggestions[0].match, "amount");
  const peerAdded = await whileReading(() => call("POST", route, { limit: 1, review: amount.review,
    matches: [{ orderId: amount.suggestions[0].orderId, version: amount.suggestions[0].version, remoteId: "1201" }] }),
  () => ok("PATCH", `${root}/orders/${siblingOrder}`, { ifVersion: 2, status: "Dispatched", customerId: sibling.id }));
  assert.deepEqual([peerAdded.status, peerAdded.body.code], [409, "quickbooks_match_changed"], peerAdded.text);
  for (let n = 1; n <= 10000; n++) {
    const id = String(n + 2000);
    remote.set(id, { Id: id, TxnDate: date, TotalAmt: 1, Balance: 0, CustomerRef: { value: "6", name: "Other Coffee" } });
  }
  const incomplete = (await ok("GET", route + "?limit=1")).body;
  assert.deepEqual([incomplete.complete, incomplete.suggestions.length, incomplete.review], [false, 0, null]);
  assert.ok(incomplete.next, "review can move past an incomplete page");
  const refused = await call("POST", route, { review: one.review, limit: 1, matches: [{ orderId: one.suggestions[0].orderId, version: 1, remoteId: "1201" }] });
  assert.deepEqual([refused.status, refused.body.code], [409, "quickbooks_match_incomplete"]);
  remote.clear();
  for (let n = 1; n <= 201; n++) {
    const id = String(n + 1000);
    remote.set(id, { Id: id, DocNumber: id, TxnDate: n === 201 ? date : ukDay(now - 7 * day), TotalAmt: (n + 2000) / 100, Balance: 0, CustomerRef: { value: "5", name: "Bulk Coffee" }, CurrencyRef: { value: "GBP" } });
  }
  const first = (await ok("GET", route)).body;
  assert.equal(first.complete, true);
  assert.equal(first.suggestions.length, 200);
  const second = (await ok("GET", route + "?after=" + first.next)).body;
  assert.ok(second.suggestions.some(entry => entry.invoice?.id === "1201"));
  const matches = first.suggestions.map(({ orderId, version, invoice }) => ({ orderId, version, remoteId: invoice.id }));
  const before = provider.state.calls.length;
  const stale = await whileReading(() => call("POST", route, { matches, review: first.review }),
    () => ok("PATCH", `${root}/orders/${matches[1].orderId}`, { ifVersion: matches[1].version, status: "Dispatched", customerId: customer.id, note: "Updated during confirmation" }));
  assert.deepEqual([stale.status, stale.body.code], [409, "quickbooks_match_changed"], stale.text);
  assert.equal((await sql("SELECT count(*) AS n FROM wholesale_invoiced_elsewhere"))[0].n, 0);

  const fresh = (await ok("GET", route)).body;
  const request = { review: fresh.review, matches: fresh.suggestions.map(({ orderId, version, invoice }) => ({ orderId, version, remoteId: invoice.id })) };
  const confirmations = await Promise.all([call("POST", route, request), call("POST", route, request)]);
  assert.deepEqual(confirmations.map(result => result.status).sort(), [200, 409], JSON.stringify(confirmations));

  const remaining = (await ok("GET", route)).body;
  const last = remaining.suggestions.find(entry => entry.invoice?.id === "1201");
  const { body: { modeVersion } } = await ok("GET", root + "/quickbooks/status?environment=production");
  const switched = await whileReading(() => call("POST", route, { review: remaining.review, matches: [{ orderId: last.orderId, version: last.version, remoteId: "1201" }] }),
    () => ok("PUT", root + "/quickbooks/mode", { environment: "sandbox", ifVersion: modeVersion, reviewed: true }));
  assert.deepEqual([switched.status, switched.body.code], [409, "quickbooks_match_changed"], switched.text);
  assert.equal((await sql("SELECT count(*) AS n FROM wholesale_invoiced_elsewhere"))[0].n, 200);
  assert.equal((await sql("SELECT count(*) AS n FROM wholesale_invoiced_elsewhere WHERE remote_customer_id='5'"))[0].n,200);
  assert.ok(provider.state.calls.slice(before).every(c => c.method === "GET"), "matching only reads from QuickBooks");
});

test("a matched invoice's balance is read from QuickBooks, so it can show paid or overdue (30 Nov 2026)", async () => {
  // Runs after the Live test above: QuickBooks Live is connected as company 1234567890.
  const remote = provider.state.invoices.production, realm = "1234567890";
  const local = (await sql("SELECT id FROM wholesale_preview WHERE kind='customer' AND data->>'$.business'='Bulk Coffee'"))[0].id;
  await sql("DELETE FROM wholesale_invoiced_elsewhere");
  await sql("DELETE FROM quickbooks_events");
  remote.set("1201", { ...remote.get("1201"), TotalAmt: 22.01, Balance: 22.01, DueDate: "2000-01-01", SyncToken: "3" });
  await sql(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,txn_date,total_pence,order_total_pence,actor,created_at)
    VALUES ('WS-${"E".repeat(32)}','${local}','production','${realm}','1201','1201','${remote.get('1201').TxnDate}',2201,2201,'Owner',${Date.now()})`);
  await sql(`UPDATE quickbooks_environment_mappings SET data=json_object('customerLinks',json_object('${local}','5')) WHERE environment='production' AND realm_id='${realm}'`);
  await sql("UPDATE quickbooks_reconciliation SET updated_at=0,retry_at=0,lease_until=0");
  const events = () => sql(`SELECT event_key,state,attempts,retry_at,lease_until,last_error FROM quickbooks_events
    WHERE entity_id='1201' ORDER BY created_at,event_key`);
  const cron = async () => {
    // Wrangler's legacy /__scheduled responds after the handler returns, before ctx.waitUntil work finishes.
    const result = await worker.scheduled({ cron: "*/5 * * * *" });
    assert.equal(result.outcome, "ok", JSON.stringify(result));
  };
  const seen = async () => (await sql("SELECT status,outstanding_pence,due_date FROM quickbooks_matched_observations WHERE remote_id='1201'"))[0];
  await sql(`CREATE TRIGGER interrupt_matched_write BEFORE INSERT ON quickbooks_matched_observations
    WHEN NEW.remote_id='1201' BEGIN SELECT RAISE(ABORT,'fixture interrupted write'); END`);
  let interrupted;
  for (let tick = 0; tick < 4 && !interrupted; tick++) {
    await cron();
    interrupted = (await events()).find(row => row.state === "queued" && row.retry_at > 0);
  }
  assert.ok(interrupted, `The interrupted balance write did not queue a retry: ${JSON.stringify(await events())}`);
  assert.equal(await seen(), undefined);
  assert.equal((await sql("SELECT remote_customer_id FROM wholesale_invoiced_elsewhere WHERE remote_id='1201'"))[0].remote_customer_id, "");
  await sql("DROP TRIGGER interrupt_matched_write");
  // Advance the deliberate failure's retry without waiting a minute or modifying its state.
  await sql("UPDATE quickbooks_events SET retry_at=0 WHERE event_key=? AND state='queued'", interrupted.event_key);
  await cron();
  assert.deepEqual(await seen(), { status: "unpaid", outstanding_pence: 2201, due_date: "2000-01-01" }, "a new match is read without waiting for the daily sweep");
  assert.equal((await sql("SELECT remote_customer_id FROM wholesale_invoiced_elsewhere WHERE remote_id='1201'"))[0].remote_customer_id, "5",
    "legacy invoice pinned only after independent mapping and invoice checks");
  async function recheck(tag, duringRead) {
    const key = "cdc:fixture-" + tag;
    const now = Date.now();
    await sql(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
      VALUES(?,'production',?,'Invoice','1201','refresh',?,?)`, key, realm, now, now);
    if (duringRead) {
      await whileReading(cron, async () => {
        assert.equal((await events()).find(row => row.event_key === key)?.state, "processing");
        await duringRead();
      }, "/invoice/1201");
    } else await cron();
    const rows = await events();
    assert.equal(rows.find(row => row.event_key === key)?.state, "done", `The ${tag} payment event did not finish: ${JSON.stringify(rows)}`);
  }
  provider.state.pay("production", "1201", 0);
  await recheck("paid", async () => {
    // Deliberately overlap another scheduled turn while the first owns the invoice lease.
    await cron();
    const held = (await events()).find(row => row.event_key === "cdc:fixture-paid");
    assert.deepEqual([held?.state, held?.attempts], ["processing", 1]);
    assert.equal((await seen()).status, "unpaid");
  });
  assert.deepEqual(await seen(), { status: "paid", outstanding_pence: 0, due_date: "2000-01-01" });
  const invoice=remote.get("1201");
  invoice.CustomerRef={ value:"7",name:"A different business" };
  invoice.SyncToken="184467440737095516160";
  invoice.Balance=22.01;
  await recheck('moved');
  assert.deepEqual(await seen(),{status:"review",outstanding_pence:null,due_date:null});
  const health=(await ok("GET",root+"/quickbooks/status?environment=production")).body.health;
  assert.equal(health.ownership[0].reason,"changed");
  assert.equal(health.ownership[0].invoiceNumber,"1201");
  invoice.CustomerRef={value:"5",name:"Bulk Coffee"};
  invoice.SyncToken="184467440737095516159";
  await recheck('stale');
  assert.equal((await seen()).status,"review","an older provider revision cannot reinstate another customer's balance");
  delete invoice.SyncToken;
  await recheck('unversioned');
  assert.equal((await seen()).status,"review","an unversioned read cannot supersede a known reassignment");
  invoice.SyncToken="184467440737095516161";
  await recheck('restored');
  assert.equal((await seen()).status,"unpaid");
  await sql("UPDATE wholesale_invoiced_elsewhere SET remote_customer_id='' WHERE remote_id='1201'");
  await sql("DELETE FROM quickbooks_environment_mappings WHERE environment='production'");
  invoice.SyncToken="184467440737095516162";
  await recheck('unproven');
  assert.deepEqual(await seen(),{status:"review",outstanding_pence:null,due_date:null});
  assert.ok(provider.state.calls.filter(c => c.path.includes("/invoice/1201")).every(c => c.method === "GET"), "only read, never changed");
});

test("a paired QuickBooks invoice shows on the business's Billing tab; Check QuickBooks confirms its customer (7 Dec 2026)", async () => {
  // Runs after the balance test: invoice 1201 belongs to QuickBooks customer 5 (Bulk Coffee), was paired before
  // pairings recorded the customer, and isn't linked, so its balance is unconfirmed.
  const realm = "1234567890", remote = provider.state.invoices.production.get("1201");
  const local = (await sql("SELECT id FROM wholesale_preview WHERE kind='customer' AND data->>'$.business'='Bulk Coffee'"))[0].id;
  const other = (await sql("SELECT id FROM wholesale_preview WHERE kind='customer' AND id<>'" + local + "' LIMIT 1"))[0].id;
  // Restore the fixture state even if a preceding balance assertion failed.
  await sql("DROP TRIGGER IF EXISTS interrupt_matched_write");
  await sql("DELETE FROM quickbooks_matched_observations WHERE remote_id='1201'");
  Object.assign(remote, { Balance: 22.01, TotalAmt: 22.01, DueDate: "2999-01-01", SyncToken: String(Number(remote.SyncToken || 0) + 1) });
  remote.CustomerRef = { value: "5", name: "Bulk Coffee" };
  await sql("UPDATE quickbooks_settings SET active_environment='production',version=version+1 WHERE id=1");
  await sql(`UPDATE wholesale_invoiced_elsewhere SET remote_customer_id='' WHERE remote_id='1201'`);
  await sql(`INSERT OR REPLACE INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at)
    VALUES('production','${realm}',json_object('customerLinks',json_object(),'coffeeItemId','1','deliveryItemId','','taxMappings',json_array(),'termLinks',json_object()),4,${Date.now()})`);
  const crm = (path, method = "GET", body, cookie = ADMIN) => srv.fetch("/api/admin/crm/" + path, { method,
    headers: { connection: "close", "content-type": "application/json", origin: base, cookie }, body: body === undefined ? undefined : JSON.stringify(body) })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
  for (const k of ["workspace", "customers", "sources.wholesale", "account.billing"]) assert.equal((await crm("features/" + k, "PUT", { enabled: true })).status, 200, k);
  await sql(`UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=${Date.now()}`);
  await sql(`INSERT OR REPLACE INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,last_order_at,net_paid_pence,outstanding_pence,orders_json)
    VALUES('wholesale',1,'${local}','Bulk Coffee','bulk coffee','bulk@example.test','active',1,${Date.now()},NULL,NULL,'[]')`);
  const account = "customers/" + encodeURIComponent("wholesale:" + local) + "/account";
  const order = "WS-" + "E".repeat(32);
  const listed = async () => (await crm(account)).body.wholesale.quickbooksInvoices;

  let [shown] = await listed();
  assert.deepEqual([shown.orderId, shown.number, shown.status, shown.issue, shown.canCheck], [order, "1201", "unconfirmed", "unread", true]);
  assert.equal((await crm(account + "/quickbooks/check", "POST", { order }, STAFF)).status, 403, "admins only");
  const checked = (await crm(account + "/quickbooks/check", "POST", { order })).body;
  assert.deepEqual(checked.quickbooksCustomer, { id: "5", name: "Bulk Coffee" });
  assert.deepEqual([checked.canConfirm, checked.linkNew, checked.problem], [true, true, ""]);
  assert.equal(checked.invoice.status, "unconfirmed", "checking alone doesn't trust it");
  assert.equal((await crm(account + "/quickbooks/confirm", "POST", { order, quickbooksCustomer: "7" })).status, 409, "only the customer QuickBooks shows");
  assert.equal((await crm(account + "/quickbooks/confirm", "POST", { order: "WS-" + "F".repeat(32), quickbooksCustomer: "5" })).status, 404);

  const confirmed = (await crm(account + "/quickbooks/confirm", "POST", { order, quickbooksCustomer: "5" })).body;
  assert.deepEqual([confirmed.saved, confirmed.linked, confirmed.invoice.status], [true, true, "unpaid"]);
  assert.equal((await sql("SELECT remote_customer_id FROM wholesale_invoiced_elsewhere WHERE remote_id='1201'"))[0].remote_customer_id, "5");
  assert.equal((await sql(`SELECT json_extract(data,'$.customerLinks."${local}"') AS link FROM quickbooks_environment_mappings WHERE environment='production'`))[0].link, "5",
    "linked for future automatic invoices");
  [shown] = await listed();
  assert.deepEqual([shown.status, shown.issue, shown.outstandingPence], ["unpaid", "", 2201]);
  assert.equal((await crm(account + "/quickbooks/confirm", "POST", { order, quickbooksCustomer: "5" })).status, 409, "already confirmed");
  const again = (await crm(account + "/quickbooks/check", "POST", { order })).body;
  assert.deepEqual([again.canConfirm, again.problem], [false, ""], "a later check just reads the balance");
  assert.ok((await sql("SELECT count(*) AS n FROM audit_log WHERE kind='wholesale_invoiced_elsewhere' AND text LIKE '%Confirmed QuickBooks customer Bulk Coffee%'"))[0].n >= 1);

  // Never confirms against another business's QuickBooks customer, or a business already linked elsewhere.
  await sql(`UPDATE wholesale_invoiced_elsewhere SET remote_customer_id='' WHERE remote_id='1201'`);
  await sql(`UPDATE quickbooks_environment_mappings SET data=json_set(data,'$.customerLinks',json_object('${other}','5')) WHERE environment='production'`);
  const taken = (await crm(account + "/quickbooks/check", "POST", { order })).body;
  assert.equal(taken.canConfirm, false);
  assert.match(taken.problem, /already linked to/);
  assert.equal((await crm(account + "/quickbooks/confirm", "POST", { order, quickbooksCustomer: "5" })).status, 409);
  await sql(`UPDATE quickbooks_environment_mappings SET data=json_set(data,'$.customerLinks',json_object('${local}','9')) WHERE environment='production'`);
  const elsewhere = (await crm(account + "/quickbooks/check", "POST", { order })).body;
  assert.match(elsewhere.problem, /linked to a different QuickBooks customer/);
  assert.equal((await sql("SELECT remote_customer_id FROM wholesale_invoiced_elsewhere WHERE remote_id='1201'"))[0].remote_customer_id, "");
  assert.ok(provider.state.calls.filter(c => c.path.includes("/invoice/1201")).every(c => c.method === "GET"), "QuickBooks is only read");
});

test("overlapping weekly £60 orders on different pages need an explicit QuickBooks invoice selection", async () => {
  const realm = "1234567890";
  const status = (await ok("GET", root + "/quickbooks/status?environment=production")).body;
  if (status.connection.status !== "connected") await connectFixture();
  else if (status.activeEnvironment !== "production") {
    await sql("UPDATE quickbooks_settings SET active_environment='production',version=version+1 WHERE id=1");
  }
  const business = "Weekly Cafe";
  const { body: { customer } } = await ok("POST", root + "/customers", { business, address: "3 Road", postcode: "NR1 1AA", status: "Active" });
  const day = 86400000;
  const created = Date.now() - 60 * day;
  const local = ["A", "B", "C"].map((character, index) => ({
    id: "WS-" + character.repeat(32),
    reference: "WEEK-" + (index + 1),
    createdAt: created + index * 7 * day,
    total: index === 2 ? 7500 : 6000,
  }));
  for (const { id, reference, createdAt, total } of local) {
    await sql(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
      VALUES ('order','${id}',json_object('preview',0,'status','Dispatched','customerId','${customer.id}',
        'reference','${reference}','totalPence',${total},'createdAt',${createdAt},'dispatchedAt',${createdAt}),1,${createdAt})`);
  }
  const date = ukDay(local[1].createdAt);
  const remote = provider.state.invoices.production;
  const manual = { Id: "9101", DocNumber: "MANUAL-61", TxnDate: date, TotalAmt: 60, Balance: 60, CustomerRef: { value: "51", name: business }, CurrencyRef: { value: "GBP" } };
  const add = (id, extra = {}) => remote.set(id, { ...manual, Id: id, ...extra });
  add("9101");
  add("9102", { DocNumber: "USED" });
  add("9103", { CurrencyRef: { value: "EUR" } });
  add("9104", { CustomerRef: { value: "52", name: "Another Cafe" } });
  add("9105", { PrivateNote: "sc-qbo-invoice-v1" });
  add("9107", { TotalAmt: 75, TxnDate: ukDay(local[2].createdAt) });
  await sql(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,txn_date,total_pence,order_total_pence,actor,created_at)
    VALUES ('WS-${"D".repeat(32)}','${customer.id}','production','${realm}','9102','USED','${date}',6000,6000,'Owner',${created})`);

  const route = root + "/invoicing/quickbooks-matches";
  const read = async (after, limit = 1) => (await ok("GET", route + "?" + new URLSearchParams({ limit, ...(after ? { after } : {}) }))).body;
  const beforeReads = provider.state.calls.length;
  const first = await read();
  const second = await read(first.next);
  const unique = await read(second.next);
  const summarize = page => page.suggestions.map(row => [row.orderId, row.orderReference, row.match, row.invoice?.id, row.candidateCount, row.candidates?.map(candidate => candidate.id)]);
  assert.deepEqual([summarize(first), summarize(second), summarize(unique)], [
    [[local[0].id, "WEEK-1", "ambiguous", undefined, 1, ["9101"]]],
    [[local[1].id, "WEEK-2", "ambiguous", undefined, 1, ["9101"]]],
    [[local[2].id, "WEEK-3", "exact", "9107", 0, []]],
  ]);
  assert.equal(second.suggestions[0].invoice, null);
  assert.deepEqual(second.suggestions[0].candidates[0], {
    id: "9101", number: "MANUAL-61", date, totalPence: 6000, balancePence: 6000,
    customerId: "51", customerName: business, currency: "GBP",
  });

  const picked = (row, remoteId) => ({ orderId: row.orderId, version: row.version, remoteId });
  const confirm = (page, matches, after) => call("POST", route, { review: page.review, limit: page.limit, after, matches });
  const selected = picked(second.suggestions[0], "9101");
  add("9106", { TotalAmt: 64 });
  const withDifferentTotal = await read(first.next);
  const both = await read(undefined, 2);
  assert.equal((await confirm(both, both.suggestions.map(row => picked(row, "9101")))).status, 400, "one invoice cannot be selected twice");
  for (const id of ["9102", "9103", "9104", "9105", "9106", "9107"]) {
    const refused = await confirm(withDifferentTotal, [picked(withDifferentTotal.suggestions[0], id)], first.next);
    assert.deepEqual([refused.status, refused.body.code], [409, "quickbooks_match_changed"], `invoice ${id}: ${refused.text}`);
  }
  const outsidePage = await confirm(await read(), [selected]);
  assert.deepEqual([outsidePage.status, outsidePage.body.code], [409, "quickbooks_match_changed"], outsidePage.text);

  const extraExact = Array.from({ length: 20 }, (_, index) => String(9201 + index));
  for (const id of extraExact) add(id, { DocNumber: "MANUAL-" + id });
  const capped = await read(undefined, 200);
  const cappedOrder = capped.suggestions.find(row => row.orderId === local[1].id);
  assert.deepEqual([cappedOrder.candidateCount, cappedOrder.candidates.map(candidate => candidate.id)],
    [21, ["9101", ...extraExact.slice(0, -1)]]);
  const lastCandidate = extraExact.at(-1);
  const hidden = await confirm(capped, [picked(cappedOrder, lastCandidate)]);
  assert.deepEqual([hidden.status, hidden.body.code], [409, "quickbooks_match_changed"], hidden.text);
  const expanded = (await read(first.next)).suggestions[0];
  assert.deepEqual([expanded.candidateCount, expanded.candidates.map(candidate => candidate.id)], [21, ["9101", ...extraExact]]);
  for (const id of extraExact) remote.delete(id);

  const beforeChange = await read(first.next);
  remote.get("9101").DocNumber = "MANUAL-61-CORRECTED";
  const stale = await confirm(beforeChange, [selected], first.next);
  assert.deepEqual([stale.status, stale.body.code], [409, "quickbooks_match_changed"], stale.text);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM wholesale_invoiced_elsewhere WHERE remote_id='9101'"))[0].n, 0);

  const fresh = await read(first.next);
  const confirmed = await confirm(fresh, [selected], first.next);
  assert.deepEqual([confirmed.status, confirmed.body.recorded], [200, 1], confirmed.text);
  const recorded = await sql("SELECT order_id,doc_number,total_pence FROM wholesale_invoiced_elsewhere WHERE remote_id='9101'");
  assert.deepEqual(recorded, [{ order_id: local[1].id, doc_number: "MANUAL-61-CORRECTED", total_pence: 6000 }]);
  assert.equal((await sql(`SELECT COUNT(*) AS n FROM wholesale_billed_orders WHERE order_id='${local[0].id}'`))[0].n, 0);
  const reused = await confirm(fresh, [selected], first.next);
  assert.deepEqual([reused.status, reused.body.code], [409, "quickbooks_match_changed"], reused.text);
  assert.ok(provider.state.calls.slice(beforeReads).every(call => call.method === "GET"), "matching only reads from QuickBooks");
});
