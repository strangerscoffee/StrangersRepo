// A business's own billing address (the owner's request, 16 Dec 2026): set in Payment Hub's billing policy, used for new
// invoices and the account's billing card instead of the main location, without changing deliveries; admins only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, ADMIN, MANAGER, A, config, sourceOrder;
const cookieOf = (response) => (response.headers.getSetCookie().find((value) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(value)) || "").split(";")[0];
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
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Invoice Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  await call("POST", "/api/admin/users", { name: "Manager", username: "manager", role: "manager", password: "temporary-password" });
  MANAGER = (await call("POST", "/api/auth/change", { username: "manager", password: "temporary-password", newPassword: "manager-own-password" }, null)).cookie;
  A = await customer("billing.a");
  assert.equal((await call("PUT", "/api/wholesale/account", { ifVersion: A.customer.version, address: "10 Buyer Street", postcode: "NR2 2AA", phone: "01603 111111" }, A.cookie)).status, 200);
  assert.equal((await saveSettings({ ...validSettings(), confirmed: true })).status, 200);
  sourceOrder = await newOrder();
});
after(async () => { await srv?.stop(); });

test("an own billing address is saved from the billing policy, used for new invoices, kept by later saves and cleared back to the main location", async () => {
  const path = `/api/admin/wholesale/customers/${A.customer.id}/billing`;
  const policy = async () => (await call("GET", path)).body;
  const save = async (fields, cookie = ADMIN) => { const p = await policy(); return call("PUT", path, { ifVersion: p.version, paymentTerms: p.terms.id, paymentNote: p.terms.note, accountsEmail: p.accountsEmail, noInvoice: p.noInvoice, hidePrices: p.hidePrices, ...fields }, cookie); };
  const preview = async () => (await call("POST", `/api/admin/wholesale/orders/${sourceOrder.id}/invoice/preview`, invoiceRequest())).body.invoice.billTo;

  assert.deepEqual((await policy()).billing, { address: "10 Buyer Street", postcode: "NR2 2AA", source: "main" });
  assert.equal((await save({ billingAddress: { address: "Accounts Office\n2 Ledger Lane", postcode: "nr3 3aa" } }, MANAGER)).status, 403, "admins only");
  assert.equal((await save({ billingAddress: { address: "", postcode: "NR3 3AA" } })).status, 400, "a postcode needs an address");
  assert.equal((await save({ billingAddress: { address: "Accounts Office\n2 Ledger Lane", postcode: "nr3 3aa" } })).status, 200);
  assert.deepEqual((await policy()).billing, { address: "Accounts Office\n2 Ledger Lane", postcode: "NR3 3AA", source: "own" });
  const billTo = await preview();
  assert.deepEqual([billTo.address, billTo.postcode], ["Accounts Office\n2 Ledger Lane", "NR3 3AA"], "new invoices use it");
  const account = (await call("GET", `/api/admin/wholesale/invoicing/accounts/${A.customer.id}`)).body;
  assert.equal(JSON.stringify(account).includes("2 Ledger Lane"), true, "and the billing account shows it");

  // Saving the terms without it, or the customer record, keeps it; the business's own deliveries don't change.
  assert.equal((await save({ paymentTerms: "net-14", paymentNote: "" })).status, 200);
  assert.equal((await policy()).billing.source, "own");
  const raw = (await call("GET", "/api/admin/wholesale")).body.customers.find(row => row.id === A.customer.id);
  assert.equal((await call("PUT", "/api/admin/wholesale/customers/" + raw.id, { ...raw, ifVersion: raw.version })).status, 200);
  assert.equal((await policy()).billing.source, "own");
  const session = (await call("GET", "/api/wholesale/session", undefined, A.cookie)).body;
  assert.equal(session.customer.address, "10 Buyer Street");
  assert.equal(JSON.stringify(session).includes("Ledger Lane"), false, "customers never see it");

  assert.equal((await save({ billingAddress: { address: "", postcode: "" } })).status, 200);
  assert.deepEqual((await policy()).billing, { address: "10 Buyer Street", postcode: "NR2 2AA", source: "main" });
  assert.equal((await preview()).address, "10 Buyer Street");
});
