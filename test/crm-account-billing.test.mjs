import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { admin, startEditorFixture } from "./editor-integration-fixture.mjs";

const customer = "fixture-billing";
const other = "fixture-unrelated";
const unindexed = "fixture-awaiting-sync";
const branch = "95e8b71f-2f06-48e3-8089-b5c3af4964a0";
const route = "/api/admin/crm/customers/" + encodeURIComponent("wholesale:" + customer) + "/account/ledger";
const id = n => "WS-" + n.toString(16).toUpperCase().padStart(32, "0");
const localDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
const localDate = offset => new Date(Date.parse(localDay.format(Date.now()) + "T12:00:00Z") + offset * 86400000).toISOString().slice(0, 10);

async function successful(response) {
  const value = await response.json();
  assert.ok(response.ok, JSON.stringify(value));
  return value;
}

test("CRM billing uses owned invoices, exact Live balances and branch allocation throughout review and download", async t => {
  const f = await startEditorFixture();
  t.after(() => f.stop());
  const db = await f.runtime.getD1Database("DB");
  const call = (path = "", method = "GET", body, cookie = f.cookie) => f.request(admin, route + path, method, body, cookie);
  const legacy = path => f.request(admin, "/api/admin/wholesale/invoicing/accounts" + path, "GET", undefined, f.cookie).then(successful);
  const flag = (id, enabled) => f.request(admin, "/api/admin/crm/features/" + id, "PUT", { enabled }, f.cookie).then(successful);
  const now = Date.now();
  const place = { id: branch, name: "Old Market", address: "2 Test Lane", postcode: "NR2 1AA", contact: "", phone: "", deliveryNotes: "" };
  const company = { business: "Ledger Fixture Coffee", status: "Active", contact: "Fixture", email: "orders@example.invalid",
    accountsEmail: "accounts@example.invalid", address: "Unit One, Test Way", postcode: "NR1 1AA", paymentTerms: "net-30", locations: [place] };
  const insert = db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)");
  const save = (kind, id, value) => insert.bind(kind, id, JSON.stringify(value), now);
  const order = (customerId, locationId, options = {}) => ({
    customerId, locationId, locationSnapshot: { id: locationId }, status: "Dispatched", preview: false,
    reference: "Test dispatch", createdAt: now - 86400000, dispatchedAt: now - 60000, ...options,
  });
  const invoice = (orderId, customerId, amount, locationId, orderIds) => ({
    orderId, customerId, orderReference: orderId, invoiceDate: localDate(0), supplyDate: localDate(0), dueDate: localDate(-1),
    seller: { legalName: "Strangers Coffee Company", address: "Norwich", vatNumber: "", companyNumber: "", email: "", phone: "" },
    billTo: { name: company.business, address: company.address, postcode: company.postcode, vatNumber: "" },
    deliveryLocation: locationId === "primary" ? { id: locationId, name: "Primary location" } : place,
    priceBasis: "inclusive", paymentTerms: { id: "net-30", label: "30 days", note: "" }, paymentInstructions: "Payment reference: invoice number.",
    totals: { netPence: amount, vatPence: 0, grossPence: amount }, vatBreakdown: [],
    lines: [{ kind: "coffee", description: "Fixture coffee", quantity: 1, unitPricePence: amount, rateId: "zero", rateLabel: "Zero rated",
      vatBasisPoints: 0, netPence: amount, vatPence: 0, grossPence: amount }],
    ...(orderIds ? { orderIds } : {}),
  });
  function issued(number, orderId, customerId, gross, locationId, orderIds) {
    return db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES(?,?,?,?,?,?,'Fixture Admin') RETURNING seq`)
      .bind(number, orderId, customerId, "fixture-" + number, JSON.stringify(invoice(orderId, customerId, gross, locationId, orderIds)), now).first("seq");
  }
  function link(invoiceId, environment) {
    return db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,
      payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
      VALUES (?,'fixture-company','Fixture','',?,?,'hash','{}','hash','hash','fixture','{}','[]','evidence',1,'linked',?,?,?)
      RETURNING id`).bind(environment, invoiceId, "test-" + invoiceId, "remote-" + invoiceId, now, now).first("id");
  }
  await db.batch([
    save("customer", customer, company), save("customer", other, { ...company, business: "Other Business" }),
    save("customer", unindexed, { ...company, business: "Awaiting CRM sync" }),
    ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => save("order", id(n), order(customer, n % 2 ? "primary" : branch))),
    save("order", id(9), order(other, branch)),
    save("order", id(10), order(customer, branch, { preview: true })),
    save("order", id(11), order(customer, branch, { deletedAt: now })),
    save("order", id(12), order(customer, branch, { status: "Ready" })),
    save("order", id(13), order(other, "other-business-branch")),
    db.prepare("UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=? WHERE id='wholesale'").bind(now),
    ...[[customer, company.business], [other, "Other Business"]].map(([id, name]) => db.prepare(`INSERT INTO crm_profiles(
      source,generation,external_id,name,sort_name,email,status,order_count,outstanding_pence,orders_json)
      VALUES('wholesale',1,?,?,?,?,'Active',1,999999,'[]')`).bind(id, name, name.toLowerCase(), company.email)),
  ]);
  const first = await issued("LEDGER-PRIMARY", id(1), customer, 1000, "primary");
  const second = await issued("LEDGER-SECOND", id(2), customer, 2000, branch);
  // A legacy coverage entry can disagree with the invoice's customer.
  const shared = await issued("LEDGER-SHARED", "TAB-fixture", customer, 3000, branch, [id(3), id(4), id(13)]);
  const unconfirmed = await issued("LEDGER-CHECK", id(6), customer, 4000, branch);
  const foreign = await issued("LEDGER-FOREIGN", id(9), other, 6000, branch);
  await link(first, "sandbox");
  const live = await link(second, "production");
  const voided = await link(shared, "production");
  await link(unconfirmed, "production");
  await db.batch([
    db.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at,due_date)
      VALUES(?,'part-paid',375,1625,?,?,?)`).bind(live, now, now, localDate(-3)),
    db.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at)
      VALUES(?,'voided',0,0,?,?)`).bind(voided, now, now),
  ]);
  await flag("workspace", true);
  await flag("customers", true);
  await flag("sources.wholesale", true);
  await flag("account.billing", true);
  assert.equal((await call()).status, 409, "the billing ledger has its own permission");
  const beforeHandoff = await legacy("?workspace=1");
  assert.equal(beforeHandoff.customerDirectory, false);
  assert.equal(beforeHandoff.accounts.length, 3);
  assert.equal((await legacy("/" + customer + "?workspace=1")).business, company.business);
  await flag("account.ledger", true);
  const handoff = await legacy("?workspace=1");
  assert.equal(handoff.customerDirectory, true);
  assert.equal(handoff.legacyAccounts, true);
  assert.deepEqual(handoff.accounts.map(account => account.id), [unindexed]);
  assert.equal((await legacy("?workspace=1&q=Ledger")).accounts.length, 0);
  assert.equal((await legacy("")).accounts.length, 3, "legacy API callers retain their full directory");
  assert.deepEqual(await legacy("/" + customer + "?workspace=1"), { id: customer, crmBilling: true });
  assert.equal((await legacy("/" + unindexed + "?workspace=1")).business, "Awaiting CRM sync");
  await flag("account.people", true);
  await flag("account.access", true);
  assert.deepEqual(await legacy("?workspace=1"), { accounts: [], next: null, customerDirectory: true, legacyAccounts: false });
  assert.deepEqual(await legacy("/" + unindexed + "?workspace=1"), { id: unindexed, crmBilling: true },
    "a directory account without a portal login can use CRM billing before its first import");
  await flag("account.access", false);
  assert.equal((await legacy("/" + customer)).business, company.business);
  assert.equal((await call("", "GET", undefined, "")).status, 401);
  const facts = await successful(await f.request(admin, route.replace(/\/ledger$/, ""), "GET", undefined, f.cookie));
  const branches = facts.wholesale.invoices.find(invoice => invoice.seq === shared).branches.split(",");
  assert.deepEqual(branches.sort(), [branch, "primary"]);
  const all = await successful(await call());
  assert.deepEqual(all.balance, { balancePence: 1375, overduePence: 1375, invoiceCount: 4, unconfirmed: 1, sharedCount: 0 });
  assert.deepEqual(all.invoices.map(row => row.id), [unconfirmed, shared, second, first]);
  assert.equal(all.invoices.find(row => row.id === first).source, "Strangers");
  assert.equal(all.invoices.find(row => row.id === shared).voided, 1);
  assert.equal(all.invoices.find(row => row.id === second).canReviewReminder, true);
  const scoped = await successful(await call("?branch=" + branch));
  assert.deepEqual(scoped.balance, { balancePence: 375, overduePence: 375, invoiceCount: 2, unconfirmed: 1, sharedCount: 1 });
  assert.deepEqual(scoped.invoices.map(row => row.id), [unconfirmed, second]);
  assert.equal(scoped.unbilled.count, 1);
  assert.equal(scoped.unbilled.orders[0].id, id(8));
  assert.equal(scoped.unbilled.orders[0].href, "https://staffstrangerscoffee.com/orders#" + id(8));
  assert.equal(all.unbilled.count, 3);
  assert.deepEqual((await successful(await call("?branch=" + branch + "&status=overdue"))).invoices.map(row => row.id), [second]);
  assert.deepEqual((await successful(await call("?branch=" + branch + "&before=" + unconfirmed))).invoices.map(row => row.id), [second]);
  assert.equal((await call("?branch=not-owned")).status, 400);
  for (const denied of [first, shared, foreign]) {
    assert.equal((await call("/invoices/" + denied + "/pdf?branch=" + branch)).status, 404);
    assert.equal((await call("/invoices/" + denied + "/reminders?branch=" + branch)).status, 404);
  }
  const ownedPdf = await call("/invoices/" + second + "/pdf?branch=" + branch);
  assert.equal(ownedPdf.status, 200);
  assert.equal(ownedPdf.headers.get("cache-control"), "private, no-store");
  assert.match(ownedPdf.headers.get("content-type"), /application\/pdf/);
  assert.equal((await ownedPdf.text()).slice(0, 4), "%PDF");
  const statement = await successful(await call("/statement?branch=" + branch));
  assert.equal(statement.balancePence, 375);
  assert.equal(statement.unconfirmed, 1);
  assert.equal(statement.business, company.business + " · " + place.name);
  assert.deepEqual(statement.lines.map(row => row.id), [unconfirmed, second]);
  const download = "/statement/pdf?branch=" + branch + "&review=" + encodeURIComponent(statement.downloadToken);
  const pdf = await call(download);
  assert.equal(pdf.status, 200);
  assert.equal((await pdf.text()).slice(0, 4), "%PDF");
  assert.equal((await call(download.replace(branch, "primary"))).status, 409);
  await db.prepare("UPDATE quickbooks_observations SET outstanding_pence=285 WHERE export_id=?").bind(live).run();
  assert.equal((await call(download)).status, 409, "the reviewed statement changed");
  const overview = await successful(await call("/invoices/" + second + "/reminders?branch=" + branch));
  assert.deepEqual(overview.history, []);
  const held = await successful(await call("/invoices/" + second + "/reminders/hold?branch=" + branch, "PUT",
    { ifVersion: 0, held: true, reason: "Customer queried delivery" }));
  assert.equal(held.hold.reason, "Customer queried delivery");
  const unavailable = await call("/invoices/" + second + "/reminders/preview?branch=" + branch, "POST", {});
  assert.equal(unavailable.status, 409);
  assert.equal((await unavailable.json()).code, "reminder_held");
  const followUp = "/invoices/" + second + "/reminders/follow-up";
  const scopedFollowUp = followUp + "?branch=" + branch;
  const finance = (suffix, method = "GET", body) => f.request(admin, "/api/admin/wholesale" + suffix, method, body, f.cookie);
  const options = await successful(await call(scopedFollowUp));
  assert.equal(options.balancePence, 285);
  assert.ok(options.owners.some(user => user.id === options.currentUserId));
  const promise = { ifVersion: held.hold.version, kind: "promise", amountPence: 285, note: "Part payment agreed",
    ownerId: options.currentUserId, reviewOn: localDate(0) };
  assert.equal((await call(followUp + "?branch=primary", "PUT", promise)).status, 404);
  assert.equal((await call(scopedFollowUp, "PUT", { ...promise, ownerId: "unknown" })).status, 409);
  assert.equal((await call(scopedFollowUp, "PUT", { ...promise, reviewOn: localDate(-1) })).status, 400);
  assert.equal((await call(scopedFollowUp, "PUT", { ...promise, reviewOn: "2099-02-30" })).status, 400);
  assert.equal((await call(scopedFollowUp, "PUT", { ...promise, amountPence: 286 })).status, 409);
  assert.equal((await call(scopedFollowUp, "PUT", { ...promise, amountPence: null })).status, 400);
  assert.equal((await call(scopedFollowUp.replace("/" + second + "/", "/" + unconfirmed + "/"), "PUT",
    { ...promise, ifVersion: 0 })).status, 409, "no promise against unconfirmed balance");
  const saved = await successful(await call(scopedFollowUp, "PUT", promise));
  assert.equal(saved.followUp.kind, "promise");
  assert.equal(saved.followUp.previousHold.reason, held.hold.reason);
  assert.equal((await finance(followUp, "PUT", promise)).status, 409, "stale writes rejected between hubs");
  const dueList = await successful(await finance("/invoices/follow-ups?mine=1"));
  assert.deepEqual(dueList.items.map(row => row.id), [second]);
  assert.equal(dueList.items[0].balancePence, 285);
  assert.equal(dueList.items[0].note, undefined, "the queue omits internal notes");
  assert.equal((await successful(await call("?branch=" + branch + "&summary=1"))).followUps[0].id, second);
  assert.equal((await successful(await call("?branch=primary&summary=1"))).followUps, undefined);
  assert.deepEqual((await successful(await call("?status=follow-ups"))).invoices.map(row => row.id), [second]);
  const missed = localDate(-3);
  await db.prepare(`UPDATE wholesale_invoice_reminder_holds SET collection_case=json_set(collection_case,
    '$.reviewOn',?,'$.ownerId','previous-admin','$.owner','Former Admin') WHERE invoice_id=?`).bind(missed, second).run();
  const reassignment = { ...promise, reviewOn: missed, ifVersion: saved.hold.version, note: "Check missed promise" };
  assert.equal((await call(scopedFollowUp, "PUT", { ...reassignment, reviewOn: localDate(-2) })).status, 400);
  assert.equal((await call(scopedFollowUp, "PUT", { ...reassignment, kind: "dispute" })).status, 400);
  const reassigned = await successful(await call(scopedFollowUp, "PUT", reassignment));
  assert.equal(reassigned.followUp.reviewOn, missed, "reassigning a promise keeps the overdue date");
  assert.equal(reassigned.followUp.ownerId, options.currentUserId);
  assert.equal((await successful(await finance("/invoices/follow-ups?mine=1"))).items[0].reviewOn, missed);
  // An invoice can still show a positive amount when fresh QuickBooks evidence needs review.
  for (const [issue, reason] of [["Invoice lines differ", ""], ["", "Payment evidence differs"]]) {
    await db.prepare("UPDATE quickbooks_observations SET status='unpaid',outstanding_pence=285,invoice_issue=?,reason=? WHERE export_id=?")
      .bind(issue, reason, live).run();
    assert.equal((await successful(await call(scopedFollowUp))).balancePence, null);
    assert.equal((await successful(await finance("/invoices/follow-ups"))).items[0].balancePence, null);
    assert.equal((await call(scopedFollowUp, "PUT", { ...promise, ifVersion: reassigned.hold.version })).status, 409,
      "a stale form cannot create or renew a promise while the balance needs review");
  }
  const incoming = await successful(await call(scopedFollowUp, "PUT", { ...promise, kind: "reported", ifVersion: reassigned.hold.version }));
  assert.equal(incoming.followUp.kind, "reported");
  const changed = await successful(await finance(followUp, "PUT", { ...promise, kind: "dispute", ifVersion: incoming.hold.version }));
  assert.equal(changed.followUp.amountPence, null);
  assert.equal((await call("/invoices/" + second + "/reminders/hold", "PUT",
    { ifVersion: changed.hold.version, held: false })).status, 409, "cannot resume around an open dispute");
  const blocked = await finance("/invoices/" + second + "/reminders/preview", "POST", {});
  assert.equal((await blocked.json()).code, "reminder_held");
  const resolved = await successful(await call(scopedFollowUp, "PUT", { ifVersion: changed.hold.version, resolve: true }));
  assert.equal(resolved.followUp, undefined);
  assert.equal(resolved.hold.reason, held.hold.reason, "resolving preserves a pre-existing hold");
  await db.prepare("UPDATE quickbooks_observations SET status='part-paid',invoice_issue='',reason='' WHERE export_id=?").bind(live).run();
  const firstTask = followUp.replace("/" + second + "/", "/" + first + "/");
  const reported = await successful(await finance(firstTask, "PUT", { ...promise, ifVersion: 0, kind: "reported" }));
  assert.equal(reported.followUp.kind, "reported");
  const closed = await successful(await finance(firstTask, "PUT", { ifVersion: reported.hold.version, resolve: true }));
  assert.equal(closed.hold.reason, "");
  assert.deepEqual((await successful(await finance("/invoices/follow-ups"))).items, []);
  assert.equal((await successful(await call())).balance.balancePence, 1285, "payment follow-ups never change the ledger");
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM wholesale_invoice_reminders").first("n"), 0);

  const schedule = { cadence: "monthly", ifVersion: 0 };
  assert.equal((await call("/schedule?branch=" + branch, "PUT", schedule)).status, 400);
  assert.deepEqual(await successful(await call("/schedule?branch=all", "PUT", schedule)), { cadence: "monthly", version: 1 });
  assert.equal((await call("/schedule?branch=all", "PUT", schedule)).status, 409);
  await db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.noInvoice',1) WHERE kind='customer' AND id=?").bind(unindexed).run();
  assert.deepEqual(await legacy("?workspace=1"), { accounts: [], next: null, customerDirectory: true, legacyAccounts: false });
  await db.prepare("UPDATE wholesale_preview SET data=json_remove(data,'$.noInvoice') WHERE kind='customer' AND id=?").bind(unindexed).run();
  await flag("account.ledger", false);
  assert.equal((await call(download)).status, 409);
  assert.equal((await call()).status, 409);
  assert.equal((await legacy("?workspace=1")).accounts.length, 3);
});

test("Payment Hub links to Customers and opens account billing in the correct workspace", async () => {
  const source = await readFile(new URL("../public/admin/wholesale-invoice-workspace.js", import.meta.url), "utf8");
  const hub = "#payment-hub/invoices";
  const location = { hash: hub };
  const window = {};
  let accountSearch = null;
  const document = { getElementById: id => id === "iwAccountSearch" ? accountSearch : null };
  runInNewContext(source, { window, document, location, URLSearchParams, encodeURIComponent, clearTimeout });
  const html = (strings, ...values) => strings.reduce((result, chunk, index) => result + chunk + String(values[index] ?? ""), "");
  const legacy = {
    id: unindexed, business: "Legacy Business", terms: { label: "30 days" }, address: "Norwich", postcode: "NR1 1AA",
    schedule: { cadence: "dispatch", version: 0 }, orders: [], invoices: [{ number: "LEGACY-1", id: 1, source: "Strangers", balancePence: 100 }],
    exception: { number: "LEGACY-1", id: 1, reason: "Review billing address" },
  };
  const accountsPath = "/api/admin/wholesale/invoicing/accounts";
  const directoryPath = accountsPath + "?workspace=1&includeDirectory=1&q=";
  const accountPath = id => accountsPath + "/" + id;
  const positionPath = id => "/api/admin/wholesale/quickbooks/receipts/account-position/" + id;
  let page = { customerDirectory: true, legacyAccounts: false, accounts: [], next: null };
  const liveSheets = [];
  const calls = [];
  let closes = 0;
  const workspace = window.WholesaleInvoiceWorkspace({
    api: async (method, path) => {
      calls.push([method, path]);
      if (path === directoryPath) return page;
      if (path === accountPath(customer) + "?workspace=1") return { id: customer, crmBilling: true };
      if (path === accountPath(unindexed) + "?workspace=1") return legacy;
      if (path === accountPath(customer)) return { ...legacy, id: customer, business: "CRM Billing Business" };
      if (path === positionPath(customer)) return { accountId: customer, status: "ownership-unconfirmed" };
      if (path === positionPath(unindexed)) return { accountId: unindexed, status: "ownership-unconfirmed" };
      assert.fail(`Unexpected billing request ${method} ${path}`);
    },
    html, raw: value => value, svg: () => "", date: value => value || "", money: value => String(value),
    title: (heading, name) => heading + " " + name, footer: () => "", show: (sheet, action, back) => liveSheets.push({sheet,back}),
    closeSheet: () => { closes++; },
  });
  const directory = await workspace.accountsView();
  assert.match(directory, /href="#crm\/customers\?source=wholesale"/);
  assert.doesNotMatch(directory, /Search billing accounts/);
  await workspace.act("account-sheet", customer);
  assert.equal(location.hash, "#payment-hub/invoices?tool=account&customer=" + customer + "&branch=all");
  assert.equal(closes, 1);
  assert.equal(liveSheets.length, 0);
  location.hash = hub;
  await workspace.act("account-sheet", unindexed);
  assert.equal(location.hash, hub);
  for (const action of ["Open invoice", "Review billing", "Billing schedule", "Preview statement"]) {
    assert.ok(liveSheets[0].sheet.includes(action));
  }
  assert.deepEqual(calls.splice(0), [
    ["GET", directoryPath],
    ["GET", accountPath(customer) + "?workspace=1"],
    ["GET", accountPath(unindexed) + "?workspace=1"],
    ["GET", positionPath(unindexed)],
  ]);
  assert.match(liveSheets[0].sheet, /Financial position/);
  let returns = 0;
  await workspace.openAccount(customer, () => { returns++; });
  assert.equal(location.hash, hub);
  assert.equal(closes, 1);
  liveSheets.at(-1).back();
  assert.equal(returns, 1, "contextual billing keeps the originating order or invoice as Back");
  assert.deepEqual(calls.splice(0), [["GET", accountPath(customer)], ["GET", positionPath(customer)]]);
  page = { customerDirectory: false, legacyAccounts: true, accounts: [], next: null };
  workspace.clear();
  const disabled = await workspace.accountsView();
  assert.doesNotMatch(disabled, /#crm\/customers/);
  assert.match(disabled, /Search billing accounts/);
  assert.deepEqual(calls.splice(0), [["GET", directoryPath]]);

  accountSearch = { id: "iwAccountSearch" };
  assert.equal(await workspace.accountsView(), disabled);
  assert.deepEqual(calls, [], "keep the current directory while inspecting an account");
  accountSearch = null;
  page = { customerDirectory: true, legacyAccounts: false, accounts: [], next: null };
  assert.equal(await workspace.accountsView(), directory, "refresh the directory on a new visit");
  assert.deepEqual(calls, [["GET", directoryPath]]);
});
