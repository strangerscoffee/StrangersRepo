import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, ADMIN, STAFF, MANAGER, A, B, config, sourceOrder, secondOrder, issued, issuedPayload, originalPdf, immutableData;
const cookieOf = (response) => (response.headers.getSetCookie().find((value) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(value)) || "").split(";")[0];
const statementPath = "/api/wholesale/invoices/statement/pdf";
const pdfText = bytes => [...bytes.toString("latin1").matchAll(/<([0-9a-f]+)>\s*Tj/g)]
  .map(([, hex]) => Buffer.from(hex, "hex").toString("latin1")).join("\n");
async function call(method, path, body, cookie = ADMIN, headers = {}) {
  const response = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const bytes = Buffer.from(await response.arrayBuffer()); let data; try { data = JSON.parse(bytes.toString()); } catch {}
  return { status: response.status, body: data, bytes, headers: response.headers, cookie: cookieOf(response) };
}
async function customer(username) {
  const credentials = { username, password: username + "-password" };
  assert.equal((await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: username + " business", contact: "Invoice Buyer", email: username + "@example.com" }, null)).status, 201);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((row) => row.username === username);
  assert.equal((await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { ifVersion: account.version, username, active: true, approvalStatus: "approved" })).status, 200);
  const login = await call("POST", "/api/wholesale/auth/login", credentials, null);
  assert.equal(login.status, 200);
  return { cookie: login.cookie, ...(await call("GET", "/api/wholesale/session", undefined, login.cookie)).body };
}
async function newOrder(reference = "INV-PO", buyer = A) {
  const session = (await call("GET", "/api/wholesale/session", undefined, buyer.cookie)).body;
  const result = await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), customerVersion: session.customer.version, orderingIdentity: session.me.id, locationId: "primary", lines: [{ productId: "brazil", pack: "quarter", grind: "beans", quantity: 3, price: 500 }, { productId: "brazil", pack: "kilo", grind: "filter", quantity: 1, price: 1800 }], delivery: "Roastery collection", reference }, buyer.cookie);
  assert.equal(result.status, 201); return result.body.order;
}
async function saveSettings(fields = {}) {
  const current = (await call("GET", "/api/admin/wholesale/invoice-settings")).body;
  const result = await call("PUT", "/api/admin/wholesale/invoice-settings", { ...current.settings, ifVersion: current.version, ...fields });
  if (result.status === 200) config = result.body;
  return result;
}
const validSettings = () => ({ seller: { legalName: "TEST Supplier Limited", address: "1 Test Street\nNorwich NR1 1AA", vatNumber: "TEST-GB123456789", companyNumber: "TEST0001", email: "test@example.com", phone: "01603 000000" }, priceBasis: "exclusive", vatRates: [{ id: "zero", label: "Zero", basisPoints: 0 }, { id: "reduced", label: "Reduced", basisPoints: 500 }, { id: "standard", label: "Standard", basisPoints: 2000 }], defaultCoffeeRateId: "standard", deliveryRateId: "standard", invoicePrefix: "TEST-", firstInvoiceNumber: 1000, paymentInstructions: "TEST instructions only: quote invoice number.", confirmed: true });
const invoiceRequest = (order = sourceOrder, fields = {}) => ({ orderVersion: order.version, settingsVersion: config.version, invoiceDate: "2020-01-01", supplyDate: "2020-01-01", ...fields });
before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  const setup = await call("POST", "/api/auth/setup", { name: "Invoice Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null);
  assert.equal(setup.status, 200); ADMIN = setup.cookie;
  for (const role of ["staff", "manager"]) {
    await call("POST", "/api/admin/users", { name: role, username: role, role, password: "temporary-password" });
    const response = await call("POST", "/api/auth/change", { username: role, password: "temporary-password", newPassword: role + "-own-password" }, null);
    assert.equal(response.status, 200); if (role === "staff") STAFF = response.cookie; else MANAGER = response.cookie;
  }
  A = await customer("invoice.a"); B = await customer("invoice.b");
  const profile = await call("PUT", "/api/wholesale/account", { ifVersion: A.customer.version, address: "10 Buyer Street", postcode: "NR2 2AA", phone: "01603 111111" }, A.cookie);
  assert.equal(profile.status, 200);
  const raw = (await call("GET", "/api/admin/wholesale")).body.customers.find((row) => row.id === A.customer.id);
  assert.equal((await call("PUT", "/api/admin/wholesale/customers/" + raw.id, { ...raw, ifVersion: raw.version, paymentTerms: "net-14", paymentNote: "14 days from invoice" })).status, 200);
  sourceOrder = await newOrder(); secondOrder = await newOrder("SECOND-PO");
});
after(async () => { await srv?.stop(); });

test("wholesale invoices: supplier/VAT settings remain draft until explicitly complete and confirmed; edits are versioned", async () => {
  const empty = (await call("GET", "/api/admin/wholesale/invoice-settings")).body;
  assert.equal(empty.version, 0); assert.equal(empty.ready, false); assert.equal(empty.settings.priceBasis, null); assert.deepEqual(empty.settings.vatRates, []); assert.equal(empty.settings.seller.vatNumber, "");
  assert.equal((await saveSettings()).status, 200); assert.equal(config.ready, false); assert.ok(config.reasons.length >= 5);
  const incomplete = await call("POST", `/api/admin/wholesale/orders/${sourceOrder.id}/invoice/preview`, invoiceRequest());
  assert.equal(incomplete.status, 409); assert.equal(incomplete.body.code, "invoice_settings_incomplete");
  assert.equal((await call("PUT", "/api/admin/wholesale/invoice-settings", { ...validSettings(), ifVersion: 0 })).status, 409);
  assert.equal((await saveSettings({ ...validSettings(), confirmed: false })).status, 200); assert.equal(config.ready, false);
  assert.equal((await saveSettings({ confirmed: true })).status, 200); assert.equal(config.ready, true);
  assert.deepEqual(config.reasons, []);
});

test("wholesale invoices: preview uses fixed saved lines, exact inclusive/exclusive/mixed VAT and net-term calendar dates without allocating numbers", async () => {
  const path = `/api/admin/wholesale/orders/${sourceOrder.id}/invoice/preview`;
  const exclusive = (await call("POST", path, invoiceRequest(sourceOrder, { deliveryCharge: { pence: 555, vatRateId: "standard" }, lineVatRateIds: ["standard", "zero"] }))).body.invoice;
  // Order lines are canonically sorted: kilo first (1800), then three quarter bags (1500).
  assert.deepEqual(exclusive.totals, { netPence: 3855, vatPence: 471, grossPence: 4326 });
  assert.equal(exclusive.id, null); assert.equal(exclusive.number, null); assert.equal(exclusive.dueDate, "2020-01-15"); assert.equal(exclusive.orderReference, "INV-PO");
  assert.equal(exclusive.billTo.name, A.customer.business); assert.equal(exclusive.billTo.address, "10 Buyer Street"); assert.equal(exclusive.lines[0].quantity, sourceOrder.lines[0].quantity); assert.equal(exclusive.lines[0].unitPricePence, sourceOrder.lines[0].price);
  assert.equal((await saveSettings({ priceBasis: "inclusive" })).status, 200);
  const inclusive = (await call("POST", path, invoiceRequest(sourceOrder, { deliveryCharge: { pence: 555, vatRateId: "standard" } }))).body.invoice;
  assert.deepEqual(inclusive.totals, { netPence: 3212, vatPence: 643, grossPence: 3855 });
  assert.equal((await saveSettings({ priceBasis: "exclusive", defaultCoffeeRateId: "reduced" })).status, 200);
  const reduced = (await call("POST", path, invoiceRequest(sourceOrder, { deliveryCharge: { pence: 555, vatRateId: "standard" } }))).body.invoice;
  assert.deepEqual(reduced.totals, { netPence: 3855, vatPence: 276, grossPence: 4131 });
  const leap = (await call("POST", path, invoiceRequest(sourceOrder, { invoiceDate: "2024-02-29", supplyDate: "2024-02-29" }))).body.invoice;
  assert.equal(leap.dueDate, "2024-03-14");
  for (const fields of [{ invoiceDate: "2026-02-30" }, { supplyDate: "2026-02-29" }, { dueDate: "2020-01-20" }, { lineVatRateIds: ["standard"] }, { deliveryCharge: { pence: -1 } }]) assert.equal((await call("POST", path, invoiceRequest(sourceOrder, fields))).status, 400);
  const draftPdf = await call("POST", path + "/pdf", invoiceRequest());
  assert.equal(draftPdf.status, 200); assert.match(draftPdf.headers.get("content-type"), /application\/pdf/); assert.ok(draftPdf.bytes.subarray(0, 4).equals(Buffer.from("%PDF")));
  assert.equal(srv.sql("SELECT COUNT(*) AS n FROM wholesale_invoices")[0].n, 0);
  assert.equal(srv.sql("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='wholesale_invoices'),0) AS n")[0].n, 0);
  assert.equal((await saveSettings({ defaultCoffeeRateId: "standard" })).status, 200);
});

test("wholesale invoices: concurrent issue/retry creates one immutable invoice per order and consecutive unique numbers", async () => {
  issuedPayload = invoiceRequest();
  const otherPayload = invoiceRequest(secondOrder);
  const [first, retry, other] = await Promise.all([
    call("POST", `/api/admin/wholesale/orders/${sourceOrder.id}/invoice`, issuedPayload),
    call("POST", `/api/admin/wholesale/orders/${sourceOrder.id}/invoice`, issuedPayload),
    call("POST", `/api/admin/wholesale/orders/${secondOrder.id}/invoice`, otherPayload),
  ]);
  assert.ok([first.status, retry.status].every((status) => status === 200 || status === 201)); assert.equal(other.status, 201);
  assert.equal(first.body.invoice.id, retry.body.invoice.id); issued = first.body.invoice;
  assert.deepEqual([issued.number, other.body.invoice.number].sort(), ["TEST-001000", "TEST-001001"]);
  assert.equal(srv.sql("SELECT COUNT(*) AS n FROM wholesale_invoices")[0].n, 2); assert.equal(srv.sql("SELECT seq FROM sqlite_sequence WHERE name='wholesale_invoices'")[0].seq, 2);
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${sourceOrder.id}/invoice`, { ...issuedPayload, invoiceDate: "2020-01-02" })).status, 409);
  assert.deepEqual((await call("POST", `/api/admin/wholesale/orders/${sourceOrder.id}/invoice`, issuedPayload)).body.invoice, issued);
  immutableData = srv.sql(`SELECT data FROM wholesale_invoices WHERE seq=${issued.id}`)[0].data;
  const pdf = await call("GET", `/api/admin/wholesale/invoices/${issued.id}/pdf`); assert.equal(pdf.status, 200); originalPdf = pdf.bytes;
});

test("wholesale invoices: stale reviews, cancelled/deleted/test orders, missing billing details and unsafe numbering cannot issue invoices", async () => {
  assert.equal((await saveSettings({ firstInvoiceNumber: 9999 })).status, 400);
  const oldVersion = config.version;
  assert.equal((await saveSettings({ seller: { ...config.settings.seller, legalName: "Changed TEST Supplier", address: "A different legal address" }, priceBasis: "inclusive", defaultCoffeeRateId: "zero" })).status, 200);
  assert.equal((await call("GET", `/api/admin/wholesale/invoices/${issued.id}`)).body.invoice.seller.legalName, "TEST Supplier Limited");
  const fresh = await newOrder("Stale review");
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${fresh.id}/invoice`, invoiceRequest(fresh, { settingsVersion: oldVersion }))).status, 409);
  const updated = (await call("PATCH", `/api/admin/wholesale/orders/${fresh.id}`, { ifVersion: fresh.version, status: "Preparing", customerId: fresh.customerId, note: "" })).body.order;
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${fresh.id}/invoice`, invoiceRequest(fresh))).status, 409);
  assert.equal((await call("GET", `/api/admin/wholesale/orders/${fresh.id}/invoice`)).body.invoice, null);
  const cancelled = await newOrder("Cancelled");
  await call("PATCH", `/api/admin/wholesale/orders/${cancelled.id}`, { ifVersion: cancelled.version, status: "Cancelled", customerId: cancelled.customerId, note: "" });
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${cancelled.id}/invoice`, invoiceRequest(cancelled))).status, 400);
  const deleted = await newOrder("Deleted before invoice"); await call("DELETE", `/api/admin/wholesale/orders/${deleted.id}`, { ifVersion: deleted.version });
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${deleted.id}/invoice`, invoiceRequest(deleted))).status, 404);
  const staffOrder = (await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 1, price: 1800 }], business: "Staff test", delivery: "Roastery collection" }, STAFF)).body.order;
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${staffOrder.id}/invoice`, invoiceRequest(staffOrder))).status, 400);
  const noBilling = { ...updated.customerSnapshot, address: "", postcode: "" };
  srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.customerSnapshot',json('${JSON.stringify(noBilling).replaceAll("'", "''")}')) WHERE kind='order' AND id='${updated.id}'`);
  // An order saved without an address is billed to the business's current address…
  const fallback = await call("POST", `/api/admin/wholesale/orders/${updated.id}/invoice/preview`, invoiceRequest(updated));
  assert.equal(fallback.status, 200); assert.equal(fallback.body.invoice.billTo.address, "10 Buyer Street");
  // …and with no address anywhere it can't be invoiced.
  srv.sql(`UPDATE wholesale_preview SET data=json_remove(json_set(data,'$.address',''),'$.locations') WHERE kind='customer' AND id='${updated.customerId}'`);
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${updated.id}/invoice/preview`, invoiceRequest(updated))).status, 400);
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${updated.id}/invoice/preview`, invoiceRequest(updated, { billTo: { name: "Legal Buyer", address: "An explicit billing address", postcode: "NR3 3AA" } }))).status, 200);
  assert.equal(srv.sql("SELECT COUNT(*) AS n FROM wholesale_invoices")[0].n, 2);
  assert.equal(srv.sql("SELECT seq FROM sqlite_sequence WHERE name='wholesale_invoices'")[0].seq, 2);
});

test("wholesale invoices: only admins configure/issue/record payment; customers and PDFs remain scoped to their own business", async () => {
  const paths = [["GET", "/api/admin/wholesale/invoice-settings"], ["PUT", "/api/admin/wholesale/invoice-settings", {}], ["GET", "/api/admin/wholesale/invoices"], ["GET", `/api/admin/wholesale/invoices/${issued.id}/pdf`], ["POST", `/api/admin/wholesale/orders/${sourceOrder.id}/invoice`, issuedPayload], ["PATCH", `/api/admin/wholesale/invoices/${issued.id}/payment`, { ifVersion: 1, paid: true }]];
  for (const [method, path, body] of paths) {
    assert.equal((await call(method, path, body, null)).status, 401);
    assert.equal((await call(method, path, body, A.cookie)).status, 401);
    for (const cookie of [STAFF, MANAGER]) assert.equal((await call(method, path, body, cookie)).status, 403);
  }
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${sourceOrder.id}/invoice`, issuedPayload, ADMIN, { origin: "https://foreign.example" })).status, 403);
  const list = await call("GET", "/api/wholesale/invoices", undefined, A.cookie);
  assert.equal(list.headers.get("cache-control"), "no-store");
  const own = list.body;
  assert.equal(own.count, 2); assert.equal(own.summary.count, 2); assert.equal(own.summary.overdueCount, 2);
  assert.equal((await call("GET", "/api/wholesale/invoices", undefined, B.cookie)).body.count, 0);
  for (const path of ["/api/wholesale/session", "/api/wholesale/catalogue"]) {
    const preview = (await call("GET", path, undefined, STAFF)).body;
    assert.equal(preview.preview, true);
    assert.equal(preview.invoices, false);
  }
  for (const path of [`/api/wholesale/invoices/${issued.id}`, `/api/wholesale/invoices/${issued.id}/pdf`, `/api/wholesale/orders/${sourceOrder.id}/invoice`, `/api/wholesale/orders/${sourceOrder.id}/invoice/pdf`]) {
    const allowed = await call("GET", path, undefined, A.cookie);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("cache-control"), path.endsWith("/pdf") ? "private, no-store" : "no-store");
    if (path.endsWith("/pdf")) assert.deepEqual(allowed.bytes, originalPdf);
    assert.equal((await call("GET", path, undefined, null)).status, 401);
    const foreign = await call("GET", path, undefined, B.cookie);
    assert.equal(foreign.status, 404);
    assert.deepEqual(foreign.body, { code: "not_found", message: "Invoice not found." });
    assert.equal((await call("GET", path, undefined, STAFF)).status, 403);
  }
  assert.equal((await call("PATCH", `/api/wholesale/invoices/${issued.id}`, {}, A.cookie)).status, 403);
  const history = (await call("GET", "/api/wholesale/orders", undefined, A.cookie)).body.orders.find((order) => order.id === sourceOrder.id);
  assert.deepEqual(history.invoice, { id: issued.id, number: issued.number });
});

test("wholesale order history uses only current, visible invoice links for the signed-in business", async () => {
  const otherOrder = await newOrder("OTHER-UNBILLED", B);
  const previewOrder = (await call("GET", "/api/wholesale/orders", undefined, STAFF)).body.orders[0];
  const orderIds = [sourceOrder.id, otherOrder.id, previewOrder.id].map(id => `'${id}'`).join(",");
  // Model stale invoice links in restored orders and a legacy coverage row with a different owner.
  srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.invoice',json_object('id',999,'number','STALE-RESTORED-LINK'))
    WHERE kind='order' AND id IN (${orderIds})`);
  srv.sql(`INSERT INTO wholesale_invoice_coverage(order_id,invoice_id) VALUES('${otherOrder.id}',${issued.id})`);
  try {
    const ownHistory = (await call("GET", "/api/wholesale/orders", undefined, A.cookie)).body.orders;
    const otherHistory = await call("GET", "/api/wholesale/orders", undefined, B.cookie);
    assert.deepEqual(ownHistory.find(order => order.id === sourceOrder.id).invoice, { id: issued.id, number: issued.number });
    assert.equal(otherHistory.status, 200);
    assert.equal(otherHistory.body.orders.find(order => order.id === otherOrder.id).invoice, undefined);
    assert.ok(!otherHistory.bytes.toString().includes(issued.number));
    const previewHistory = await call("GET", "/api/wholesale/orders", undefined, STAFF);
    assert.equal(previewHistory.status, 200);
    assert.equal(previewHistory.body.orders.find(order => order.id === previewOrder.id).invoice, undefined);
    for (const { cookie } of [A, B]) {
      assert.equal((await call("GET", `/api/wholesale/orders/${otherOrder.id}/invoice`, undefined, cookie)).status, 404);
      assert.equal((await call("GET", `/api/wholesale/orders/${otherOrder.id}/invoice/pdf`, undefined, cookie)).status, 404);
    }
    assert.equal((await call("GET", `/api/wholesale/invoices/${issued.id}`, undefined, A.cookie)).status, 200);
    srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.hidePrices',json('true')) WHERE kind='customer' AND id='${A.customer.id}'`);
    const hiddenHistory = await call("GET", "/api/wholesale/orders", undefined, A.cookie);
    assert.equal(hiddenHistory.status, 200);
    assert.equal(hiddenHistory.body.orders.find(order => order.id === sourceOrder.id).invoice, undefined);
    assert.ok(!hiddenHistory.bytes.toString().includes("STALE-RESTORED-LINK"));
  } finally {
    srv.sql(`DELETE FROM wholesale_invoice_coverage WHERE order_id='${otherOrder.id}'`);
    srv.sql(`UPDATE wholesale_preview SET data=json_remove(data,'$.invoice') WHERE kind='order' AND id IN (${orderIds})`);
    srv.sql(`UPDATE wholesale_preview SET data=json_remove(data,'$.hidePrices') WHERE kind='customer' AND id='${A.customer.id}'`);
  }
});

test("customer statements are private, read-only and always scoped to the signed-in wholesale business", async () => {
  assert.equal((await call("GET", "/api/wholesale/invoices", undefined, A.cookie)).body.statementAvailable, true);
  const own = await call("GET", statementPath, undefined, A.cookie);
  assert.equal(own.status, 200);
  assert.equal(own.headers.get("content-type"), "application/pdf");
  assert.equal(own.headers.get("cache-control"), "private, no-store");
  assert.match(own.headers.get("content-disposition"), /^attachment; filename="[^"]+\.pdf"$/);
  const text = pdfText(own.bytes);
  for (const field of [A.customer.business, "TEST-001000", "TEST-001001"]) assert.ok(text.includes(field), field);
  assert.doesNotMatch(text, /invoice\.b|invoice\.a@example|Invoice Owner|10 Buyer Street|TEST instructions/);
  const empty = await call("GET", statementPath, undefined, B.cookie);
  assert.equal(empty.status, 200);
  assert.ok(pdfText(empty.bytes).includes(B.customer.business));
  assert.doesNotMatch(pdfText(empty.bytes), /invoice\.a|TEST-00100/);
  for (const key of ["customerId", "branch", "review"]) {
    assert.equal((await call("GET", statementPath + "?" + key + "=" + A.customer.id, undefined, B.cookie)).status, 400);
  }
  assert.equal((await call("GET", statementPath, undefined, B.cookie, { "x-expected-ordering-id": A.me.id })).status, 409);
  assert.equal((await call("GET", statementPath, undefined, null)).status, 401);
  for (const staff of [STAFF, MANAGER, ADMIN]) assert.equal((await call("GET", statementPath, undefined, staff)).status, 403);
  assert.equal((await call("POST", statementPath, {}, A.cookie)).status, 403);
});

test("buyer statements exclude unverified QuickBooks amounts and internal fields, and inactive sessions lose access", async () => {
  const now = Date.now();
  srv.sql(`UPDATE wholesale_accounts SET active=0 WHERE customer_id='${B.customer.id}';
    INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,
      payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
      VALUES('production','internal-company','Private company','',${issued.id},'statement-proof','test','{}',
      'test','test','test','{}','[]','test',1,'linked','internal-invoice',${now},${now});
    INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,reason,read_started_at,observed_at,due_date)
      SELECT id,'review',91234,100,'Internal reason',${now},${now},'2028-10-25' FROM quickbooks_exports WHERE request_id='statement-proof'`);
  try {
    assert.equal((await call("GET", statementPath, undefined, B.cookie)).status, 401);
    const result = await call("GET", statementPath, undefined, A.cookie);
    assert.equal(result.status, 200);
    const text = pdfText(result.bytes);
    assert.ok(text.includes(issued.number));
    assert.match(text, /unconfirmed/i);
    assert.doesNotMatch(text, /91[23]\.34|2028|Internal reason|Private company|internal-(company|invoice)/);
  } finally {
    srv.sql(`DELETE FROM quickbooks_observations WHERE export_id IN (SELECT id FROM quickbooks_exports WHERE request_id='statement-proof');
      DELETE FROM quickbooks_exports WHERE request_id='statement-proof';
      UPDATE wholesale_accounts SET active=1 WHERE customer_id='${B.customer.id}'`);
  }
});

test("wholesale invoices: admins can switch invoices off for customers; the customer side follows and admin invoicing keeps working", async () => {
  const path = "/api/admin/wholesale/invoice-settings/customers";
  const current = (await call("GET", "/api/admin/wholesale/invoice-settings")).body;
  assert.equal(current.settings.customersSeeInvoices, undefined, "on unless switched off");
  assert.equal((await call("GET", "/api/wholesale/session", undefined, A.cookie)).body.invoices, true);
  for (const cookie of [null, A.cookie]) assert.equal((await call("PUT", path, { ifVersion: current.version, enabled: false }, cookie)).status, 401);
  for (const cookie of [STAFF, MANAGER]) assert.equal((await call("PUT", path, { ifVersion: current.version, enabled: false }, cookie)).status, 403);
  assert.equal((await call("PUT", path, { ifVersion: current.version, enabled: "no" })).status, 400);
  assert.equal((await call("PUT", path, { ifVersion: current.version + 5, enabled: false })).status, 409);
  const off = await call("PUT", path, { ifVersion: current.version, enabled: false });
  assert.equal(off.status, 200, JSON.stringify(off.body)); assert.equal(off.body.settings.customersSeeInvoices, false);
  config = off.body;
  assert.equal((await call("GET", "/api/wholesale/session", undefined, A.cookie)).body.invoices, false);
  assert.equal((await call("GET", "/api/wholesale/catalogue", undefined, A.cookie)).body.invoices, false);
  for (const route of ["/api/wholesale/invoices", statementPath, `/api/wholesale/invoices/${issued.id}`, `/api/wholesale/invoices/${issued.id}/pdf`, `/api/wholesale/orders/${sourceOrder.id}/invoice`]) {
    const refused = await call("GET", route, undefined, A.cookie);
    assert.equal(refused.status, 403, route); assert.equal(refused.body.code, "invoices_unavailable", route);
  }
  const history = (await call("GET", "/api/wholesale/orders", undefined, A.cookie)).body.orders.find((order) => order.id === sourceOrder.id);
  assert.equal(history.invoice, undefined, "orders don't link to hidden invoices");
  assert.equal((await call("GET", "/api/admin/wholesale/invoices")).status, 200, "admins still see invoices");
  assert.equal((await call("GET", `/api/admin/wholesale/invoices/${issued.id}/pdf`)).status, 200);
  const saved = await saveSettings({ paymentInstructions: "Pay by bank transfer." });
  assert.equal(saved.status, 200); assert.equal(saved.body.settings.customersSeeInvoices, false, "saving invoice details keeps the switch");
  const on = await call("PUT", path, { ifVersion: config.version, enabled: true });
  assert.equal(on.status, 200); assert.equal(on.body.settings.customersSeeInvoices, true); config = on.body;
  assert.equal((await call("GET", "/api/wholesale/invoices", undefined, A.cookie)).status, 200);
  assert.equal((await call("GET", "/api/wholesale/session", undefined, A.cookie)).body.invoices, true);
  srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.hidePrices',json('true')) WHERE kind='customer' AND id='${issued.customerId}'`);
  try {
    assert.equal((await call("GET", "/api/wholesale/session", undefined, A.cookie)).body.invoices, false);
    assert.equal((await call("GET", "/api/wholesale/catalogue", undefined, A.cookie)).body.invoices, false);
    assert.equal((await call("GET", "/api/wholesale/session", undefined, B.cookie)).body.invoices, true);
    const history = (await call("GET", "/api/wholesale/orders", undefined, A.cookie)).body.orders;
    assert.equal(history.find(order => order.id === sourceOrder.id).invoice, undefined);
    assert.equal((await call("GET", `/api/wholesale/invoices/${issued.id}/pdf`, undefined, A.cookie)).status, 403);
    assert.equal((await call("GET", statementPath, undefined, A.cookie)).status, 403);
    assert.equal((await call("GET", `/api/admin/wholesale/invoices/${issued.id}/pdf`)).status, 200);
  } finally {
    srv.sql(`UPDATE wholesale_preview SET data=json_remove(data,'$.hidePrices') WHERE kind='customer' AND id='${issued.customerId}'`);
  }
});
test("wholesale invoices: manual paid/unpaid records use CAS, update outstanding/overdue totals and preserve all financial data/PDF bytes", async () => {
  const before = (await call("GET", "/api/wholesale/invoices", undefined, A.cookie)).body.summary;
  const paid = await call("PATCH", `/api/admin/wholesale/invoices/${issued.id}/payment`, { ifVersion: issued.payment.version, paid: true, paidDate: "2020-02-01", reference: "TEST manual bank record" });
  assert.equal(paid.status, 200); assert.equal(paid.body.invoice.payment.status, "paid"); assert.equal(paid.body.invoice.payment.outstandingPence, 0);
  assert.equal((await call("PATCH", `/api/admin/wholesale/invoices/${issued.id}/payment`, { ifVersion: issued.payment.version, paid: false })).status, 409);
  const after = (await call("GET", "/api/wholesale/invoices", undefined, A.cookie)).body.summary;
  assert.equal(after.outstandingPence, before.outstandingPence - issued.totals.grossPence); assert.equal(after.overdueCount, before.overdueCount - 1);
  assert.equal((await call("PATCH", `/api/admin/wholesale/invoices/${issued.id}/payment`, { ifVersion: paid.body.invoice.payment.version, paid: true, paidDate: "9999-01-01" })).status, 400);
  assert.equal(srv.sql(`SELECT data FROM wholesale_invoices WHERE seq=${issued.id}`)[0].data, immutableData);
  assert.deepEqual((await call("GET", `/api/admin/wholesale/invoices/${issued.id}/pdf`)).bytes, originalPdf);
  const base = `/api/wholesale/invoices/${issued.id}`;
  const documents = await call("GET", base + "/documents", undefined, A.cookie);
  assert.equal(documents.status, 200);
  assert.equal(documents.body.receiptAvailable, true);
  assert.deepEqual(documents.body.payments, [{date:"2020-02-01",amountPence:issued.totals.grossPence}]);
  assert.doesNotMatch(documents.bytes.toString(), /TEST manual bank record/);
  for (const path of ["status/pdf", "receipt/pdf", "documents"]) {
    assert.equal((await call("GET", base + "/" + path, undefined, B.cookie)).status, 404);
    assert.equal((await call("GET", base + "/" + path, undefined, STAFF)).status, 403);
    const admin = "/api/admin/wholesale/invoices/" + issued.id + "/" + path;
    assert.equal((await call("GET", admin + "?customer=" + B.customer.id)).status, 404);
    if (path === "documents") continue;
    const copy = await call("GET", base + "/" + path, undefined, A.cookie);
    assert.equal(copy.status, 200);
    assert.equal(copy.headers.get("cache-control"), "private, no-store");
    assert.match(pdfText(copy.bytes), path === "receipt/pdf" ? /Payment receipt/ : /PAID.*1 Feb 2020/);
    assert.doesNotMatch(pdfText(copy.bytes), /TEST manual bank record|Payment details/);
    assert.deepEqual((await call("GET", admin)).bytes, copy.bytes);
  }
  assert.equal((await call("GET", "/api/wholesale/invoices/adjustments?customer=" + B.customer.id, undefined, A.cookie)).status, 400);
  assert.equal((await call("GET", "/api/admin/wholesale/invoices/adjustments")).status, 404);
  assert.deepEqual((await call("GET", "/api/wholesale/invoices/adjustments", undefined, A.cookie)).body, {items:[],nextCursor:null});
  const unrecord = await call("PATCH", `/api/admin/wholesale/invoices/${issued.id}/payment`, { ifVersion: paid.body.invoice.payment.version, paid: false });
  assert.equal((await call("GET", base + "/receipt/pdf", undefined, A.cookie)).status, 404);
  assert.equal(unrecord.status, 200); assert.equal(unrecord.body.invoice.payment.status, "overdue"); assert.equal(unrecord.body.invoice.payment.paidDate, null); assert.equal(unrecord.body.invoice.payment.outstandingPence, issued.totals.grossPence);
  assert.equal(srv.sql(`SELECT COUNT(*) AS n FROM audit_log WHERE kind='wholesale_invoice_payment' AND text LIKE '%${issued.number}%'`)[0].n, 2);
});

test("cancelling after issue blocks collection instructions and excludes the affected invoice from customer totals", async () => {
  const path = "/api/wholesale/invoices/" + issued.id;
  const saved = srv.sql(`SELECT data FROM wholesale_preview WHERE kind='order' AND id='${sourceOrder.id}'`)[0].data;
  try {
    const before = (await call("GET", "/api/wholesale/invoices", undefined, A.cookie)).body.summary;
    srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.status','Cancelled') WHERE kind='order' AND id='${sourceOrder.id}'`);
    const owner = (await call("GET", path, undefined, A.cookie)).body.invoice;
    assert.ok(owner.cancellationReview.reason);
    assert.equal(owner.cancellationReview.orderIds, undefined);
    const admin = (await call("GET", "/api/admin/wholesale/invoices/" + issued.id)).body.invoice;
    assert.deepEqual(admin.cancellationReview.orderIds, [sourceOrder.id]);
    const statement = await call("GET", statementPath, undefined, A.cookie);
    assert.match(pdfText(statement.bytes), /Cancellation\s+review/);
    const after = (await call("GET", "/api/wholesale/invoices", undefined, A.cookie)).body.summary;
    assert.equal(after.outstandingPence, before.outstandingPence - issued.totals.grossPence);
    assert.equal(after.reviewCount, 1);
    const copy = await call("GET", path + "/status/pdf", undefined, A.cookie);
    assert.match(pdfText(copy.bytes), /ORDER CANCELLED/);
    assert.doesNotMatch(pdfText(copy.bytes), /Payment details|Payment terms|Amount due/);
    assert.deepEqual((await call("GET", path + "/pdf", undefined, A.cookie)).bytes, originalPdf);
  } finally {
    srv.sql(`UPDATE wholesale_preview SET data='${saved.replaceAll("'", "''")}' WHERE kind='order' AND id='${sourceOrder.id}'`);
  }
});

test("wholesale invoices: deleting the source order keeps issued invoices readable and exact issue retries immutable", async () => {
  assert.equal((await call("DELETE", `/api/admin/wholesale/orders/${sourceOrder.id}`, { ifVersion: sourceOrder.version })).status, 200);
  assert.equal((await call("GET", "/api/wholesale/orders/" + sourceOrder.id, undefined, A.cookie)).status, 404);
  assert.equal((await call("GET", `/api/wholesale/invoices/${issued.id}`, undefined, A.cookie)).status, 200);
  assert.equal((await call("GET", `/api/wholesale/orders/${sourceOrder.id}/invoice`, undefined, A.cookie)).status, 200);
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${sourceOrder.id}/invoice`, issuedPayload)).status, 200);
  assert.equal((await call("POST", `/api/admin/wholesale/orders/${sourceOrder.id}/invoice`, { ...issuedPayload, paymentInstructions: "Changed" })).status, 409);
  assert.equal((await call("DELETE", `/api/admin/wholesale/invoices/${issued.id}`, {})).status, 404);
  assert.equal((await call("PUT", `/api/admin/wholesale/invoices/${issued.id}`, {})).status, 404);
  assert.equal((await call("GET", "/api/wholesale/invoices", undefined, A.cookie)).body.count, 2);
  srv.sql(`DELETE FROM wholesale_preview WHERE kind='order' AND id='${sourceOrder.id}'`);
  assert.equal((await call("GET", `/api/wholesale/orders/${sourceOrder.id}/invoice`, undefined, A.cookie)).status, 200);
  const archivedPdf = await call("GET", `/api/wholesale/orders/${sourceOrder.id}/invoice/pdf`, undefined, A.cookie);
  assert.equal(archivedPdf.status, 200);
  assert.deepEqual(archivedPdf.bytes, originalPdf);
});

test("wholesale invoices: backups retain invoice settings, numbering sequence, immutable documents and separate payment records", async () => {
  const result = await call("POST", "/api/admin/backups", {}); assert.equal(result.status, 200);
  const backup = (await call("GET", "/api/admin/backups/" + result.body.backup.id)).body.wholesaleInvoices;
  assert.equal(backup.settings.length, 1); assert.equal(backup.sequence, 2); assert.equal(backup.invoices.length, 2);
  const retained = backup.invoices.find((row) => row.seq === issued.id);
  assert.equal(retained.data, immutableData); assert.equal(retained.payment_version, 3); assert.equal(retained.paid, 0);
  assert.equal(JSON.parse(retained.data).payment, undefined); assert.equal(JSON.parse(retained.data).seller.legalName, "TEST Supplier Limited");
  assert.equal(srv.sql("SELECT COUNT(*) AS n FROM audit_log WHERE kind='wholesale_invoice_issued'")[0].n, 2);
});

test("invoicing workspace groups monthly dispatches, saves a close and downloads the reviewed statement", async () => {
  const root = "/api/admin/wholesale/invoicing", account = root + "/accounts/" + A.customer.id;
  assert.ok([401, 403].includes((await call("GET", account, undefined, B.cookie)).status));
  assert.equal((await call("GET", account, undefined, STAFF)).status, 403);
  await saveSettings({ ...validSettings(), priceBasis: "inclusive", defaultCoffeeRateId: "zero" });
  const profile = (await call("GET", "/api/wholesale/session", undefined, A.cookie)).body.customer;
  assert.equal((await call("PUT", "/api/wholesale/account", { ifVersion: profile.version, address: "10 Buyer Street", postcode: "NR2 2AA", phone: "01603 111111" }, A.cookie)).status, 200);
  const schedule = await call("PUT", account + "/schedule", { ifVersion: 0, cadence: "monthly" });
  assert.equal(schedule.status, 200, JSON.stringify(schedule.body));
  assert.equal((await call("PUT", account + "/schedule", { ifVersion: 0, cadence: "dispatch" })).status, 409);

  const now = new Date();
  const dispatched = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 7, 12));
  const key = dispatched.toISOString().slice(0, 7), monthReview = root + "/reconciliation?period=" + key;
  const orders = [await newOrder("Monthly delivery A"), await newOrder("Monthly delivery B")];
  for (const order of orders) srv.sql(`UPDATE wholesale_preview SET version=version+1,
    data=json_set(data,'$.status','Dispatched','$.dispatchedAt',${dispatched.getTime()})
    WHERE kind='order' AND id='${order.id}'`);
  const initial = (await call("GET", monthReview)).body;
  assert.equal(initial.orders.monthly, 1, JSON.stringify(initial));
  assert.ok(initial.orders.unbilled >= 2);
  const snapshot = await call("POST", monthReview, { revision: initial.revision, checked: ["monthly"], note: "Monthly orders reviewed." });
  assert.equal(snapshot.status, 201, JSON.stringify(snapshot.body));
  const selections = await call("GET", root + "/batches?period=" + key);
  assert.equal(selections.status, 200, JSON.stringify(selections.body));
  const entry = selections.body.candidates.find(row => row.account === A.customer.id);
  assert.equal(entry.orders, 2); assert.equal(entry.monthly, true);

  const review = await call("POST", root + "/batches/preview", { period: key, delivery: "issue", selected: [entry.id] });
  assert.equal(review.status, 201, JSON.stringify(review.body));
  assert.equal(review.body.items[0].state, "waiting", JSON.stringify(review.body));
  assert.equal(review.body.items[0].grossPence, 6600);
  assert.equal(review.body.items[0].email, "invoice.a@example.com");
  const url = root + "/batches/" + review.body.id, run = url + "/items/" + review.body.items[0].id + "/run";
  assert.equal((await call("POST", run, {})).body.items[0].state, "waiting");
  assert.equal((await call("POST", url + "/approve", { reviewed: true })).status, 200);
  const attempts = await Promise.all([call("POST", run, {}), call("POST", run, {})]);
  assert.ok(attempts.every(item => item.status === 200), JSON.stringify(attempts.map(item => item.body)));
  const issued = (await call("GET", url)).body.items[0];
  assert.equal(issued.state, "issued", JSON.stringify(issued));
  for (const order of orders) {
    const path = "/api/wholesale/orders/" + order.id + "/invoice";
    assert.equal((await call("GET", path, undefined, A.cookie)).body.invoice.id, issued.invoiceId);
    assert.equal((await call("GET", path, undefined, B.cookie)).status, 404);
    assert.equal((await call("POST", "/api/admin/wholesale/orders/" + order.id + "/invoice", invoiceRequest(order))).status, 409);
  }
  const balance = await call("GET", account + "/statement");
  assert.equal(balance.status, 200, JSON.stringify(balance.body));
  assert.equal(balance.body.recipient, "invoice.a@example.com");
  const billed = balance.body.lines.find(item => item.id === issued.invoiceId);
  assert.equal(billed.balancePence, 6600);
  const pdfPath = account + "/statement/pdf?review=" + encodeURIComponent(balance.body.downloadToken);
  const pdf = await call("GET", pdfPath);
  assert.equal(pdf.status, 200, pdf.body?.message);
  assert.match(pdf.headers.get("content-type"), /application\/pdf/);
  assert.equal(pdf.bytes.subarray(0, 4).toString(), "%PDF");
  const invoice = (await call("GET", "/api/admin/wholesale/invoices/" + issued.invoiceId)).body.invoice;
  assert.equal((await call("PATCH", "/api/admin/wholesale/invoices/" + issued.invoiceId + "/payment", { ifVersion: invoice.payment.version, paid: true })).status, 200);
  assert.equal((await call("GET", pdfPath)).status, 409);
  const after = (await call("GET", monthReview)).body;
  assert.equal(after.orders.monthly, 0);
  assert.equal(after.orders.unbilled, initial.orders.unbilled - 2);
  assert.equal(after.snapshots[0].orders.unbilled, initial.orders.unbilled);
  assert.equal((await call("POST", monthReview, { revision: initial.revision, checked: ["monthly"] })).status, 409);
});

test("Payment Hub policy edits preserve booked order terms and apply the current invoice policy", async () => {
  assert.equal((await saveSettings(validSettings())).status, 200);
  const original = await newOrder("Terms saved before review", B);
  const path = "/api/admin/wholesale/customers/" + B.customer.id + "/billing";
  const previous = await call("GET", path);
  assert.equal(previous.status, 200);
  assert.equal(previous.body.terms.id, original.paymentTerms.id);
  const update = {
    ifVersion: previous.body.version, paymentTerms: "net-60", paymentNote: "Agreed sixty days.",
    accountsEmail: "accounts-b@example.com", noInvoice: false, hidePrices: false,
  };
  assert.equal((await call("PUT", path, update, MANAGER)).status, 403);
  assert.equal((await call("PUT", path, update)).status, 200);
  assert.equal((await call("PUT", path, update)).status, 409);

  const current = (await call("GET", path)).body;
  assert.equal(current.accountsEmail, update.accountsEmail);
  const next = await newOrder("Terms agreed after review", B);
  assert.equal(next.paymentTerms.id, "net-60");
  const saved = (await call("GET", "/api/admin/wholesale/orders?q=" + original.id)).body.orders[0];
  assert.deepEqual(saved.paymentTerms, original.paymentTerms);
  const change = await call("PUT", path, {...update, ifVersion:current.version, noInvoice:true});
  assert.equal(change.status, 200);
  assert.equal((await call("GET", "/api/wholesale/invoices", undefined, B.cookie)).body.statementAvailable, false);
  assert.equal((await call("GET", statementPath, undefined, B.cookie)).status, 403);
  const preview = await call("POST", "/api/admin/wholesale/orders/" + next.id + "/invoice/preview", invoiceRequest(next));
  assert.equal(preview.status, 409);
  assert.equal(preview.body.code, "no_invoice");
});
