import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const root = fileURLToPath(new URL("../", import.meta.url));
const { outputFiles } = await build({
  stdin: { resolveDir: root, contents: `
    import { ensureSchema } from "./src/schema";
    import { connection } from "./src/quickbooks/connection";
    import { observeMatched } from "./src/quickbooks/matchedObservations";
    import { staffLabelEligibility, staffLabelEligibilityGuard } from "./src/wholesale/staffLabelEligibility";
    export default { async fetch(req, env) {
      await ensureSchema(env);
      if (new URL(req.url).pathname === "/matched-observation") {
        const { remoteId, invoice, startedAt } = await req.json();
        await observeMatched(env, await connection(env, "production"), remoteId, invoice, startedAt);
        return new Response(null, { status: 204 });
      }
      const order = await req.json();
      if (req.method === "PUT") {
        const guard = staffLabelEligibilityGuard(order);
        const result = await env.DB.prepare("UPDATE wholesale_preview SET version=version+1 WHERE kind='order' AND id=?" + guard.sql)
          .bind(order.id, ...guard.args).run();
        return Response.json({ claimed: result.meta.changes > 0 });
      }
      return Response.json(await staffLabelEligibility(env, order));
    }};
  ` },
  bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
});

test("staff label finance policy uses the saved order, current account and authoritative evidence", async t => {
  const worker = new Miniflare({ host: "127.0.0.1", port: 0, telemetry: { enabled: false }, cf: false, workers: [{ config: {
    name: "label-eligibility",
    compatibilityDate: "2026-10-01",
    manifest: { modulesRoot: root, mainModule: "index.js", modules: {
      "index.js": { type: "esm", contents: outputFiles[0].text },
    } },
    env: { DB: { type: "d1", name: "label-eligibility-test" } },
  } }] });
  t.after(() => worker.dispose());
  const account = "customer-1";
  const orderId = "WS-111";
  const order = { id: orderId, customerId: account };
  const call = async (data = order, method = "POST") => {
    const response = await worker.dispatchFetch("http://example.test/eligibility", { method, body: JSON.stringify(data) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const outcome = async (code, data) => {
    const result = await call(data);
    if (code) {
      assert.deepEqual(Object.keys(result).sort(), ["code", "eligible", "message"]);
      assert.equal(result.eligible, false);
      assert.equal(result.code, code);
      assert.doesNotMatch(result.message, /WS-|customer-1|invoice-1|9876/);
    } else {
      assert.deepEqual(result, { eligible: true });
    }
    assert.deepEqual(await call(data ?? order, "PUT"), { claimed: !code });
  };

  await outcome("royal_mail_payment_review");
  const db = await worker.getD1Database("DB");
  const run = (sql, ...args) => db.prepare(sql).bind(...args).run();
  const customer = (id, status = "Active", extra = {}) => run(
    "INSERT INTO wholesale_preview(kind,id,data,updated_at) VALUES('customer',?,?,0) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
    id, JSON.stringify({ status, business: "Same display name", ...extra }));
  const terms = (id, historical = false) => run(
    "INSERT INTO wholesale_preview(kind,id,data,updated_at) VALUES('order',?,?,0) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
    orderId, JSON.stringify({ customerId: account, ...(id && (historical ? { customerSnapshot: { paymentTerms: { id } } } : { paymentTerms: { id } })) }));
  const invoice = async (number, ids, { due = "2099-01-01", paid = 0, total = 9876, owner = account } = {}) => {
    const row = await db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by,paid)
      VALUES(?,?,?,?,?,0,'admin-fixture',?) RETURNING seq`).bind("invoice-" + number, "TAB-" + number, owner, "request-" + number,
        JSON.stringify({ orderIds: ids, dueDate: due, totals: { grossPence: total } }), paid).first();
    return row.seq;
  };
  await customer(account, "Active", { paymentTerms: "net-30" });
  await customer("unrelated");
  await terms("net-30", true);
  await invoice(0, ["WS-000"], { due: "2000-01-01", owner: "unrelated" });
  await outcome(null);
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  const dueToday = await invoice(4, ["WS-555"], { due: today });
  await outcome(null);
  await run("UPDATE wholesale_invoices SET data=json_set(data,'$.dueDate','2099-02-30') WHERE seq=?", dueToday);
  await outcome("royal_mail_payment_review");
  await run("UPDATE wholesale_invoices SET paid=1 WHERE seq=?", dueToday);
  await outcome("royal_mail_payment_review", { ...order, customerId: "unrelated" });
  await customer(account, "On hold");
  await outcome("royal_mail_account_on_hold");
  await customer(account);
  const historical = await invoice(1, ["WS-222"], { due: "2000-01-01" });
  await outcome(null); // overdue no longer stops staff labels (30 Nov 2026)
  await run("UPDATE wholesale_invoices SET paid=1 WHERE seq=?", historical);
  await terms("before-dispatch");
  await outcome("royal_mail_payment_required");
  // Never invoice (the owner's decision, 30 Nov 2026): no invoice will ever confirm payment, so staff can label
  // whatever the terms; being on hold still stops them.
  await customer(account, "Active", { noInvoice: true });
  for (const term of ["before-dispatch", "custom", "to-agree", null, "net-30"]) {
    await terms(term);
    await outcome(null);
  }
  await customer(account, "On hold", { noInvoice: true });
  await outcome("royal_mail_account_on_hold");
  for (const flag of ["hidePrices"]) {
    await customer(account, "Active", { [flag]: true });
    await terms("before-dispatch");
    await outcome("royal_mail_payment_required");
    for (const term of ["custom", "to-agree", null]) {
      await terms(term);
      await outcome("royal_mail_payment_review");
    }
    await terms("net-30");
    await outcome(null);
  }
  await customer(account, "Active", { paymentTerms: "net-30" });
  await terms(null);
  await outcome("royal_mail_payment_review");
  await terms("before-dispatch");
  const current = await invoice(2, [orderId, "WS-333"]);
  await outcome("royal_mail_payment_required");
  await run("UPDATE wholesale_invoices SET paid=1 WHERE seq=?", current);
  await outcome(null);

  const exportInvoice = async (invoiceId, environment, state = "linked") => {
    const row = await db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,
      payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,created_at,updated_at,state,remote_id)
      VALUES(?,'realm-1','','',?,'request-1','','','','','','','','generation-1','',0,0,?,'remote-1') RETURNING id`)
      .bind(environment, invoiceId, state).first();
    return row.id;
  };
  const liveCompany = state => run("UPDATE quickbooks_connections SET status=?,realm_id='realm-1',country='GB',currency='GBP' WHERE environment='production'", state);
  const now = Date.now();
  const observe = (id, status, outstanding, due, read = now, voided = 0) => run(
    "INSERT OR REPLACE INTO quickbooks_observations(export_id,status,outstanding_pence,due_date,read_started_at,observed_at,payment_voided) VALUES(?,?,?,?,?,?,?)",
    id, status, outstanding, due, read, read, voided);
  const sandbox = await exportInvoice(current, "sandbox");
  await observe(sandbox, "review", null, null);
  await outcome(null);
  const live = await exportInvoice(current, "production", "uncertain");
  await outcome("royal_mail_payment_review");
  await run("UPDATE quickbooks_exports SET state='linked' WHERE id=?", live);
  await liveCompany("connected");
  await outcome("royal_mail_payment_review");
  await observe(live, "part-paid", 4321, "2000-01-01");
  await outcome("royal_mail_payment_required"); // overdue no longer stops staff labels; this order still awaits payment
  await observe(live, "part-paid", 4321, "2099-01-01");
  await outcome("royal_mail_payment_required");
  await observe(live, "paid", 0, null, now - 25 * 60 * 60 * 1000);
  await outcome("royal_mail_payment_review");
  await observe(live, "paid", 0, null);
  await outcome(null);
  await liveCompany("disconnected");
  await outcome("royal_mail_payment_review");
  await liveCompany("connected");
  await run("UPDATE quickbooks_connections SET realm_id='realm-2' WHERE environment='production'");
  await outcome("royal_mail_payment_review");
  await liveCompany("connected");
  await run("INSERT INTO quickbooks_payment_links(export_id,payment_id) VALUES(?,'payment-1')", live);
  await run(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES('payment-fixture','production','realm-1','Payment','payment-1','void',?,?)`, now + 10, now + 10);
  await outcome("royal_mail_payment_review");
  await run("UPDATE quickbooks_events SET state='done'");
  await run("INSERT INTO quickbooks_payment_voids(environment,realm_id,payment_id,confirmed_at) VALUES('production','realm-1','payment-1',?)", now + 20);
  await outcome("royal_mail_payment_review");
  await observe(live, "paid", 0, null, now + 30, 1);
  await outcome(null);
  await run(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES('cdc:fixture','production','realm-1','Invoice','remote-1','refresh',?,?)`, now + 40, now + 40);
  await outcome("royal_mail_payment_review");
  for (const state of ["processing", "review", "paused"]) {
    await run("UPDATE quickbooks_events SET state=? WHERE event_key='cdc:fixture'", state);
    await outcome("royal_mail_payment_review");
  }
  await run("UPDATE quickbooks_events SET state='done'");
  await outcome(null);
  await observe(live, "voided", 0, null, now + 50);
  await outcome("royal_mail_payment_review");
  await run("DELETE FROM wholesale_invoice_coverage WHERE order_id=?", orderId);
  await terms("net-30");
  await outcome(null);

  const linkElsewhere = (id, owner = account, customerRef = "301") => run(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,
    txn_date,total_pence,order_total_pence,actor,created_at,remote_customer_id) VALUES(?,?,'production','realm-1','9001','EXT-9001','2026-07-01',9876,9876,'admin-fixture',0,?)`, id, owner, customerRef);
  await linkElsewhere("WS-444", "unrelated", "302");
  await outcome(null);
  await linkElsewhere("WS-999");
  await outcome("royal_mail_payment_review");
  await run("DELETE FROM wholesale_invoiced_elsewhere WHERE order_id='WS-999'");
  await linkElsewhere(orderId);
  await outcome("royal_mail_payment_review");
  await run("UPDATE wholesale_invoiced_elsewhere SET remote_id='remote-1' WHERE order_id=?", orderId);
  await observe(live, "paid", 0, null, now + 50, 1);
  await terms("before-dispatch");
  await outcome(null);

  // A QuickBooks invoice matched by hand (not one the website made): its balance, once read, decides like the
  // website's own; unread or unclear still needs review, and overdue no longer stops staff (30 Nov 2026).
  await run("DELETE FROM wholesale_invoiced_elsewhere");
  await terms("net-30");
  let revision = 0;
  const refreshMatch = async (fields, startedAt = Date.now()) => {
    const invoice = fields===null ? null : { Id: "9001", SyncToken: String(++revision), DocNumber: "EXT-9001", TxnDate: "2026-07-01",
      CustomerRef: { value: "301" }, TotalAmt: 98.76, ...fields };
    const response = await worker.dispatchFetch("http://example.test/matched-observation", {
      method: "POST", body: JSON.stringify({ remoteId:"9001", invoice, startedAt }),
    });
    assert.equal(response.status, 204, await response.text());
  };
  // The actual v82 Worker used this UPSERT and read the status/amount directly, without either new ownership field.
  const legacyWrite = (token,status="paid",amount=0,at=Date.now()) => run(`INSERT INTO quickbooks_matched_observations
    (environment,realm_id,remote_id,status,outstanding_pence,due_date,sync_token,read_started_at,observed_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(environment,realm_id,remote_id) DO UPDATE SET status=excluded.status,
      outstanding_pence=excluded.outstanding_pence,due_date=excluded.due_date,sync_token=excluded.sync_token,
      read_started_at=excluded.read_started_at,observed_at=excluded.observed_at
    WHERE excluded.read_started_at>=quickbooks_matched_observations.read_started_at`,
    "production","realm-1","9001",status,amount,null,token,at,at);
  const cache = () => db.prepare(`SELECT status,outstanding_pence,sync_token,ownership_issue,observed_at
    FROM quickbooks_matched_observations WHERE environment='production' AND realm_id='realm-1' AND remote_id='9001'`).first();
  const timing = () => db.prepare(`SELECT read_started_at,read_floor_at FROM quickbooks_matched_observations
    WHERE environment='production' AND realm_id='realm-1' AND remote_id='9001'`).first();
  await linkElsewhere("WS-777");
  await outcome("royal_mail_payment_review");
  await refreshMatch({ Balance: 98.76, DueDate: "2099-01-01" });
  await outcome(null);
  await refreshMatch({ Balance: 98.76, DueDate: "2000-01-01" });
  await outcome(null);
  await refreshMatch({}); // Incomplete invoice: no confirmed balance.
  await outcome("royal_mail_payment_review");
  await refreshMatch({ Balance: 0 });
  await outcome(null);
  // Moving the same invoice to this order invalidates the old paid observation. An unproven legacy owner stays on hold.
  await run("DELETE FROM wholesale_invoiced_elsewhere");
  await linkElsewhere(orderId, account, "");
  await terms("before-dispatch");
  await outcome("royal_mail_payment_review");
  await legacyWrite("4");
  assert.deepEqual(await cache(),{status:"review",outstanding_pence:null,sync_token:"4",ownership_issue:"unverified",observed_at:0});
  await refreshMatch({ Balance: 0 });
  await outcome("royal_mail_payment_review");
  await run("DELETE FROM wholesale_invoiced_elsewhere WHERE order_id=?", orderId);
  await linkElsewhere(orderId);
  await outcome("royal_mail_payment_review");
  await refreshMatch({ Balance: 0 }, now - 25 * 60 * 60 * 1000);
  await outcome("royal_mail_payment_review");
  await refreshMatch({ Balance: 0, CustomerRef: { value: "302" } });
  await outcome("royal_mail_payment_review");
  await legacyWrite(String(revision));
  assert.equal((await cache()).ownership_issue,"changed");
  assert.equal((await cache()).status,"review");
  await outcome("royal_mail_payment_review");
  await refreshMatch({ Balance: 0, CustomerRef: null });
  await outcome("royal_mail_payment_review");
  await refreshMatch({ Balance: 0 });
  await outcome(null);
  await refreshMatch({ Balance: 98.76, DueDate: "2099-01-01" });
  await outcome("royal_mail_payment_required");

  const first="900000000000000000002",between="900000000000000000003",latest="900000000000000000005";
  await refreshMatch({Balance:0,SyncToken:first});
  await legacyWrite("900000000000000000001","unpaid",9876);
  await legacyWrite(first,"unpaid",9876);
  assert.deepEqual(await cache(),{status:"paid",outstanding_pence:0,sync_token:first,ownership_issue:"",observed_at:0});
  await outcome(null); // A stale or equal revision cannot replace a verified amount.
  await legacyWrite(latest);
  await refreshMatch({Balance:0,SyncToken:between});
  assert.deepEqual(await cache(),{status:"review",outstanding_pence:null,sync_token:latest,ownership_issue:"unverified",observed_at:0});
  await outcome("royal_mail_payment_review");
  await refreshMatch({Balance:0,SyncToken:latest});
  assert.ok((await cache()).observed_at>0);
  await outcome(null);

  const unknownAt=Date.now(),next="900000000000000000006";
  await legacyWrite("","paid",0,unknownAt);
  await refreshMatch({Balance:0,SyncToken:next},unknownAt-1);
  await outcome("royal_mail_payment_review"); // An earlier read cannot resolve a later unversioned observation.
  await refreshMatch({Balance:0,SyncToken:next},unknownAt+1);
  await outcome(null);

  await run("UPDATE quickbooks_connections SET status='disconnected',realm_id='',generation='next',version=version+1 WHERE environment='production'");
  await legacyWrite(next);
  assert.deepEqual(await cache(),{status:"review",outstanding_pence:null,sync_token:next,ownership_issue:"unverified",observed_at:0});
  await outcome("royal_mail_payment_review");
  await liveCompany("connected");
  await outcome("royal_mail_payment_review");
  await refreshMatch({Balance:0,SyncToken:next});
  await outcome(null);

  const missingAt=Date.now(),changed="900000000000000000008",recovered="900000000000000000009";
  await refreshMatch(null,missingAt); // The owning Worker itself gets a later 404 without an invoice revision.
  for (const started of [missingAt-1,missingAt]) {
    await refreshMatch({Balance:0,SyncToken:"900000000000000000007"},started);
    await outcome("royal_mail_payment_review");
  }
  await refreshMatch({Balance:0,CustomerRef:{value:"302"},SyncToken:changed},missingAt-4);
  assert.equal((await cache()).sync_token,changed);
  await refreshMatch({Balance:0,SyncToken:recovered},missingAt-2);
  await outcome("royal_mail_payment_review");
  await refreshMatch({Balance:0,SyncToken:recovered},missingAt+1);
  await outcome(null);

  // Each row begins from a fresh independent match. Exercise all orderings against the real owning Worker.
  const floor=Date.now()-1000;
  const holds=[
    {name:"old Worker, no revision",base:"20",token:"20",set:()=>legacyWrite("","paid",0,floor)},
    {name:"old Worker, higher revision",base:"20",token:"21",set:()=>legacyWrite("21","paid",0,floor)},
    {name:"current Worker, not found",base:"20",token:"20",set:()=>refreshMatch(null,floor)},
    {name:"current Worker, owner changed",base:"20",token:"21",set:()=>refreshMatch({Balance:0,CustomerRef:{value:"302"},SyncToken:"21"},floor)},
    {name:"current Worker, incomplete financial record",base:"20",token:"20",set:()=>refreshMatch({SyncToken:undefined},floor)},
    {name:"no prior version",base:undefined,token:"",set:()=>refreshMatch(null,floor)},
  ];
  for (const hold of holds) for (const offset of [-1,0,1]) for (const candidate of [undefined,"19",hold.token||"20","22"]) {
    await run("DELETE FROM quickbooks_matched_observations WHERE environment='production' AND realm_id='realm-1' AND remote_id='9001'");
    await refreshMatch({Balance:0,SyncToken:hold.base},floor-5);
    await hold.set();
    await refreshMatch({Balance:0,SyncToken:candidate},floor+offset);
    const eligible=offset>0 && (!hold.token || (candidate!==undefined && Number(candidate)>=Number(hold.token)));
    const result=await cache(), description=`${hold.name}, offset ${offset}, revision ${candidate??"missing"}`;
    assert.equal(result.status,eligible?"paid":"review",description);
    assert.equal(result.outstanding_pence,eligible?0:null,description);
    assert.equal((await timing()).read_floor_at,Math.max(floor,floor+offset),description);
    assert.equal(result.sync_token,[hold.token,candidate??""].sort().at(-1),description);
  }

  // An early unpaid v30 blocks a later paid v29, but cannot itself resolve the time fence.
  await run("DELETE FROM quickbooks_matched_observations WHERE remote_id='9001'");
  await refreshMatch({Balance:98.76,SyncToken:"25"},floor-5);
  await legacyWrite("","paid",0,floor);
  await refreshMatch({Balance:98.76,SyncToken:"30"},floor-1);
  assert.equal((await cache()).sync_token,"30");
  await refreshMatch({Balance:0,SyncToken:"29"},floor+1);
  await outcome("royal_mail_payment_review");
  await refreshMatch({Balance:0,SyncToken:"31"},floor+1);
  await outcome("royal_mail_payment_review");
  await refreshMatch({Balance:98.76,DueDate:"2099-01-01",SyncToken:"31"},floor+2);
  await outcome("royal_mail_payment_required");

  // Stale revisions advance the observation-time boundary without re-dating the previously accepted balance.
  await refreshMatch({Balance:0,SyncToken:"35"},floor+3);
  await refreshMatch({Balance:98.76,SyncToken:"32"},floor+10);
  assert.deepEqual(await timing(),{read_started_at:floor+3,read_floor_at:floor+10});
  await refreshMatch({Balance:0,SyncToken:"36",CustomerRef:{value:"302"}},floor+5);
  await refreshMatch({Balance:0,SyncToken:"37"},floor+8);
  await outcome("royal_mail_payment_review");
  await refreshMatch({Balance:0,SyncToken:"37"},floor+11);
  await outcome(null);
});
