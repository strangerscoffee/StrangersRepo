import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";
import { remoteDatabase } from "../scripts/migrate-d1.mjs";

// Keep the reminder token, guards, claim and send path real. Stand in for the provider read only.
const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    export { applySchema } from "./src/schema";
    export { handleInvoiceAdmin, handleInvoiceCustomer } from "./src/wholesaleInvoices";
    export { handleInvoiceReminders } from "./src/wholesaleInvoiceReminders";
    export { automaticAllowed } from "./src/quickbooks/autoPolicy";
    export { todayWorkspace } from "./src/invoicing/reconciliation";
    export { handleAccountBilling } from "./src/crmAccountBilling";` },
  bundle: true, platform: "node", format: "esm", write: false,
  plugins: [{ name: "balance-check", setup(b) {
    b.onResolve({ filter: /^\.\/quickbooks\/observations$/ }, args => args.importer.endsWith("/wholesaleInvoiceReminders.ts")
      ? { path: args.path, namespace: "provider" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "provider" }, () => ({ resolveDir: process.cwd(), contents: `
      export { cancellationReview } from "./src/quickbooks/observations";
      export const refreshObservation = (req,env,row) => env.DB.prepare(
        "UPDATE quickbooks_observations SET read_started_at=? WHERE export_id=? RETURNING *").bind(Date.now(),row.id).first();` }));
  } }],
});
const api = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const user = { id: "admin", name: "Admin", role: "admin" };
const site = "https://example.invalid/";
const buyer = { role: "wholesale", customerId: "c" };

async function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let cancelOnClaim = false;
  const status = (id, value) => db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.status',?) WHERE kind='order' AND id=?").run(value, id);
  const DB = remoteDatabase("0".repeat(32), "00000000-0000-0000-0000-000000000000", "test", async (_, req) => {
    const result = JSON.parse(req.body).batch.map(({ sql, params }) => {
      if (cancelOnClaim && sql.startsWith("INSERT INTO wholesale_invoice_reminders")) {
        cancelOnClaim = false;
        status("WS-2", "Cancelled");
      }
      return { success: true, results: db.prepare(sql).all(...params) };
    });
    return Response.json({ success: true, result });
  });
  const send = t.mock.method(globalThis, "fetch", async () => Response.json({ id: "fixture" }));
  const env = { DB, RESEND_API_KEY: "test" };
  await api.applySchema(env);
  db.exec(`
    INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at) VALUES('admin','Admin','admin','admin','','',1,1);
    INSERT INTO wholesale_preview(kind,id,data,updated_at,version) VALUES
      ('customer','c','{"business":"Coffee","email":"c@example.com","paymentTerms":"net-30"}',1,1),
      ('order','WS-1','{"customerId":"c","status":"Dispatched","preview":false}',1,1),
      ('order','WS-2','{"customerId":"c","status":"Dispatched","preview":false}',1,1),
      ('order','WS-3','{"customerId":"c","status":"Dispatched","preview":false}',1,1);
    INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES (1,'INV-1','WS-1','c','one','{"orderId":"WS-1","customerId":"c","billTo":{"name":"Coffee"},"invoiceDate":"2020-01-01","dueDate":"2020-01-10","totals":{"grossPence":1250}}',1,'Admin'),
      (2,'INV-2','TAB-group','c','two','{"orderId":"TAB-group","orderIds":["WS-2","WS-3"],"customerId":"c","billTo":{"name":"Coffee"},"seller":{},"invoiceDate":"2020-01-01","dueDate":"2020-01-10","totals":{"grossPence":2500}}',1,'Admin');
    UPDATE quickbooks_connections SET status='connected',realm_id='123',generation='gen',version=2,country='GB',currency='GBP' WHERE environment='production';
    INSERT INTO quickbooks_exports(id,environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,payload_hash,source_hash,created_by,
      preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
      VALUES (7,'production','123','Fixture','',2,'request','hash','{"CustomerRef":{"value":"42"}}','hash','hash','admin','{}','[]','gen',1,'linked','20',1,1);
    INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at,due_date)
      VALUES(7,'unpaid',2500,0,1,1,'2020-01-10');
    INSERT INTO wholesale_auto_invoicing VALUES (1,'{"issue":true,"quickbooks":true,"email":true,"enabledBy":"admin"}',1,1);
    INSERT INTO wholesale_auto_invoices(source,customer_id,invoice_id,state,created_at,updated_at) VALUES('tab:group','c',2,'issued',1,1);
  `);
  const reminders = (action, body) => api.handleInvoiceReminders(new Request(site, body && {
    method: action === "/hold" ? "PUT" : "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
  }), env, "invoices/2/reminders" + action, user).then(res => res.json());
  const review = () => api.handleInvoiceAdmin(new Request(site + "?queue=review"), env, "invoices", user.name).then(res => res.json());
  return { env, db, status, reminders, review, send, cancelAtClaim() { cancelOnClaim = true; } };
}

test("a cancelled invoice member opens one review, preserves evidence and blocks stale reminders and automatic sending", async t => {
  const { env, db, status, reminders, review } = await fixture(t);
  const snapshot = () => db.prepare("SELECT * FROM wholesale_invoices ORDER BY seq").all();
  const original = snapshot();
  const permitted = email => db.prepare("SELECT " + api.automaticAllowed("2", "'admin'", email) + " AS ok").get().ok;
  assert.equal(permitted(true), 1);
  const { token } = await reminders("/preview", {});
  status("WS-2", "Cancelled");
  assert.equal(permitted(false), 0);
  assert.equal(permitted(true), 0);
  const list = await review();
  assert.equal(list.summary.reviewCount, 1);
  assert.equal(list.summary.overduePence, 3750);
  assert.deepEqual(list.invoices.map(i => i.cancellationReview.orderIds), [["WS-2"]]);
  assert.deepEqual((await reminders("")).cancellationReview, list.invoices[0].cancellationReview);
  assert.match((await api.todayWorkspace(env)).issues[0].reason, /cancelled/);
  const customer = await (await api.handleInvoiceCustomer(new Request(site), env, "invoices", buyer)).json();
  assert.equal(customer.summary.overduePence, 1250);
  assert.equal(customer.summary.outstandingPence, 1250);
  assert.equal(customer.summary.reviewCount, 1);
  assert.deepEqual(Object.keys(customer.invoices[0].cancellationReview), ["reason"]);
  for (const [action, body] of [["/preview", {}], ["/send", { token }]]) {
    await assert.rejects(reminders(action, body), { status: 409, code: "reminder_cancelled_order" });
  }
  db.exec("INSERT INTO wholesale_invoice_reminder_holds(invoice_id,reason,version,actor,updated_at) VALUES(2,'Disputed',1,'Admin',1)");
  await assert.rejects(reminders("/hold", { held: false, ifVersion: 1 }), { code: "reminder_cancelled_order" });
  status("WS-3", "Cancelled");
  status("WS-1", "Cancelled");
  assert.deepEqual((await review()).invoices.map(i => i.cancellationReview.orderIds), [["WS-2","WS-3"], ["WS-1"]]);
  status("WS-2", "Dispatched");
  status("WS-3", "Dispatched");
  const state = await reminders("");
  assert.equal(state.cancellationReview, undefined);
  assert.equal(state.hold.reason, "Disputed");
  assert.deepEqual(snapshot(), original);
});

test("CRM review and branch statements respect the original location of every grouped order", async t => {
  const { db, env, status } = await fixture(t);
  for (const feature of ["workspace", "customers", "account.billing", "account.ledger", "sources.wholesale"]) {
    db.prepare("INSERT OR REPLACE INTO crm_features VALUES(?,1,1,1)").run(feature);
  }
  const account = { source: "wholesale", mode: "live", externalId: "c", business: { id: "c", business: "Coffee" } };
  const read = (path, query) => api.handleAccountBilling(new Request(site + "?" + query), env, account, path, user).then(r => r.json());
  const invoices = () => read("", "branch=primary&status=review").then(data => data.invoices);
  const statement = () => read("statement", "branch=primary");
  const before = await statement();
  assert.equal(before.balancePence, 3750);
  status("WS-2", "Cancelled");
  const [row] = await invoices();
  assert.equal(row.id, 2);
  assert.equal(row.cancellationReview, 1);
  assert.equal(row.canReviewReminder, false);
  const review = await statement();
  assert.equal(review.balancePence, 1250);
  assert.equal(review.unconfirmed, 1);
  await assert.rejects(read("statement/pdf", "branch=primary&review=" + before.downloadToken), { code: "statement_changed" });
  db.exec("UPDATE wholesale_preview SET data=json_set(data,'$.locationId','other') WHERE id='WS-3'");
  assert.deepEqual(await invoices(), []);
  assert.deepEqual((await statement()).lines.map(line => line.id), [1]);
  assert.equal((await read("", "status=review")).invoices[0].id, 2);
});

test("a cancellation between the balance check and the send claim prevents delivery", async t => {
  const { db, reminders, status, send, cancelAtClaim } = await fixture(t);
  const { token } = await reminders("/preview", {});
  cancelAtClaim();
  await assert.rejects(reminders("/send", { token }), { status: 409, code: "reminder_changed" });
  assert.equal(send.mock.callCount(), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wholesale_invoice_reminders").get().n, 0);
  status("WS-2", "Dispatched");
  const fresh = await reminders("/preview", {});
  assert.equal((await reminders("/send", { token: fresh.token })).reminder.status, "accepted");
  assert.equal(send.mock.callCount(), 1);
});

test("only verified full credit or confirmed void clears a cancelled, paid invoice", async t => {
  const { db, status, review } = await fixture(t);
  status("WS-3", "Cancelled");
  db.exec(`
    UPDATE quickbooks_observations SET status='paid',outstanding_pence=0,paid_pence=2500;
    INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,customer_id,customer_name,reference,
      txn_date,currency,total_pence,unapplied_pence,effect,status,reason,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
      VALUES('production','123','55','gen',2,'42','Coffee','','2020-01-01','GBP',2500,0,'cash','applied','',1,1,1,'','');
    INSERT INTO qb_payment_allocations VALUES('production','123','55',0,0,'Invoice','20',2500,0);
  `);
  assert.equal((await review()).count, 1);
  db.exec("UPDATE qb_payment_receipts SET effect='credit',total_pence=0; UPDATE qb_payment_allocations SET amount_pence=1000");
  assert.equal((await review()).count, 1);
  db.exec("UPDATE qb_payment_allocations SET amount_pence=2500");
  assert.equal((await review()).count, 0);
  db.exec(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES ('changed','production','123','Payment','55','update',2,2)`);
  assert.equal((await review()).count, 1);
  db.exec("UPDATE quickbooks_events SET state='done'; UPDATE qb_payment_receipts SET connection_version=1");
  assert.equal((await review()).count, 1);
  db.exec("UPDATE qb_payment_receipts SET connection_version=2; UPDATE qb_payment_allocations SET reversed=1");
  assert.equal((await review()).count, 1);
  db.exec("UPDATE quickbooks_observations SET status='voided',paid_pence=0");
  assert.equal((await review()).count, 0);
});
