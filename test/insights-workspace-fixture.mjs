import assert from "node:assert/strict";
import { admin } from "./editor-integration-fixture.mjs";

export async function seedIntelligence(fixture) {
  const db = await fixture.runtime.getD1Database("DB");
  const now = Date.now();
  const day = 86400000;
  const names = ["Harbour Bridge Coffee", "Orchard Yard", "Meadow House", "Station Road Bakery", "Birch & Rye", "North Quay", "Elm Street Kitchen"];
  const ids = names.map((_,i) => "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"));
  const features = ["workspace", "sources.wholesale", "customers", "insights", "account.buying", "account.tasks"];
  for (const key of features) {
    const res = await fixture.request(admin, "/api/admin/crm/features/" + key, "PUT", { enabled: true }, fixture.cookie);
    assert.ok(res.ok, await res.text());
  }
  const put = (kind,id,data) => db.prepare("INSERT INTO wholesale_preview(kind,id,data,updated_at) VALUES (?,?,?,?)").bind(kind,id,JSON.stringify(data),now);
  const profile = (id, name, generation = 1) => db.prepare(`INSERT INTO crm_profiles(
    source,generation,external_id,name,sort_name,status,order_count,orders_json)
    VALUES('wholesale',?,?,?,?,'Active',0,'[]')`).bind(generation,id,name,name.toLowerCase());
  let orderNo = 0;
  const order = (index, age, totalPence, more = {}) => put("order", "WS-"+ String(++orderNo).padStart(32, "0"),
    { customerId: ids[index], createdAt: now - age*day, status:"Dispatched", preview:false, totalPence, lines:[], ...more });
  const task = (id, due, complete) => db.prepare(`INSERT INTO crm_account_records
    VALUES('wholesale','live',?,?,'all','task','Review order schedule','Alex',?,?,'','{}',1,?)`)
    .bind(ids[0], id, due, complete, now);
  await db.batch([
    db.prepare("UPDATE crm_sources SET active_generation=1,generation=1, last_sync_at=? WHERE id='wholesale'").bind(now),
    ...names.flatMap((business,i) => [
      profile(ids[i], business), put("customer",ids[i],{business, status:"Active",email:"private@example.test",locations:[]}),
    ]),
    profile(ids[0], "Obsolete business", 2),
    ...[22000,18000,24000,16000,23000,17000,15000,20000,12000,16500,13000,19500].map((p,i) => order(0,80-i*7,p)),
    order(1,50,20000),order(1,10,23000),order(2,60,36000),order(2,5,35000),
    order(3,3,undefined,{pence:20500,deliveryPence:650}),order(4,63,12500),order(4,5,undefined),
    order(6,70,45000),
    ...[{preview:true},{skipped:true},{deletedAt:now},{status:"Cancelled"},{status:"Ready"}].map(data => order(0,6,999999,data)),
    order(0,90,999999),order(0,0,999999),order(0,-1,999999),
    task("one","2026-12-21",0),task("two","2026-12-20",0),task("three","2026-12-15",1),
    db.prepare(`INSERT INTO errors (key,source,app,page,message,first_at,last_at,count)
      VALUES ('fixture-report','server','worker','/sample','private report',?,?,3)`).bind(now-2*day,now-60000),
  ]);
  return { db, ids, profile, order };
}

export async function seedIntelligenceInvoices(fixture, seed) {
  for (const key of ["account.billing","account.ledger"]) {
    const res = await fixture.request(admin,"/api/admin/crm/features/"+key,"PUT",{enabled:true},fixture.cookie);
    assert.ok(res.ok,await res.text());
  }
  const invoice = (customer, ref, age, totals = {netPence:10000,vatPence:2000,grossPence:12000}) =>
    seed.db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES (?,?,?,?,?,?,'Fixture')`).bind(ref,"WS-"+ref,seed.ids[customer],ref,JSON.stringify({totals}),Date.now()-age*86400000);
  await seed.db.batch([invoice(0,"11111",5), invoice(0,"11112",42), invoice(0,"11113",90), invoice(0,"11114",0), invoice(1,"11115",1)]);
  return invoice;
}
