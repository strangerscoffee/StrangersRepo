import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { ROOT } from "./harness.mjs";
import { admin, startEditorFixture } from "./editor-integration-fixture.mjs";

const orderId = "WS-F0000000000000000000000000000001";
const previewId = "WS-F0000000000000000000000000000002";
const deletedId = "WS-F0000000000000000000000000000003";
const branch = "12345678-1234-1234-1234-123456789000";
const tracking = "ZZ345670921GB";
const olderOrderId = "WS-F0000000000000000000000000000004";
const otherBranchOrderId = "WS-F0000000000000000000000000000005";
const shopId = "SC-FEEDBEEF";

test("commerce search matches saved names, branches and exact references within source permissions", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const {outputFiles: [bundle]} = await build({
    absWorkingDir: ROOT, entryPoints: ["src/adminSearchCommerce.ts"], bundle: true, write: false,
    format: "esm", platform: "node", logLevel: "silent",
  });
  const {searchCommerce} = await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64"));
  const lookup = (q,scope = "all",hidden = false,consumerLive = false) =>
    searchCommerce({ DB:db, CRM_CONSUMER_LIVE:consumerLive ? "1" : "0" },q,scope,hidden)
      .catch(error => { throw new Error(`Search for ${q}: ${error.message}`); });
  const searchAdmin = async body => {
    const response = await fixture.request(admin,"/api/admin/search","POST",body,fixture.cookie);
    assert.equal(response.status,200);
    const data = await response.json();
    assert.deepEqual(data.unavailable,[]);
    return data.results;
  };
  const now = Date.now();
  const insert = db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)");
  const business = "Wren Foods Ltd trading as Wren Coffee";
  const order = {
    business, customerId:"wren", locationSnapshot:{id:branch,name:"Station kiosk",phone:"020 7946 0123"}, reference:"WREN-PO45",
    delivery:"Delivery", status:"Dispatched", preview:false, createdAt:now, totalPence:12600,
    trackingUrl:"https://www.royalmail.com/track-your-item#/tracking-results/" + tracking,
    note:"private-search-sentinel", customerNote:"other-private-search-sentinel",
  };
  await db.batch([
    ...["workspace","customers","sources.consumer","sources.wholesale","account.access","account.people","account.billing"].map(id =>
      db.prepare("INSERT INTO crm_features VALUES(?,1,?,1)").bind(id,now)),
    insert.bind("customer","wren",JSON.stringify({business, status:"Active", phone:"020 7946 0456", locations:[{id:"primary",name:"Main location",phone:"020 7946 0456"},{id:branch,name:"Station kiosk",phone:"+44 (0)20 7946-0123"}]}),now),
    insert.bind("customer","unrelated",JSON.stringify({business:"Wren Catering", status:"Active", phone:"016977 2345"}),now),
    insert.bind("customer","pending",JSON.stringify({business:"Pending account",phone:"020 7946 0777"}),now),
    db.prepare(`INSERT INTO wholesale_accounts(id,customer_id,username,password_hash,password_salt,approval_status,created_at,updated_at)
      VALUES('pending','pending','pending','unused','unused','pending',?,?)`).bind(now,now),
    db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json)
      VALUES('wholesale',0,'wren','Wren Coffee','wren coffee','Active',0,'[]')`),
    insert.bind("order",orderId,JSON.stringify(order),now),
    insert.bind("order",previewId,JSON.stringify({...order,preview:true}),now),
    insert.bind("order",deletedId,JSON.stringify({...order,deletedAt:now}),now),
    insert.bind("order",olderOrderId,JSON.stringify({business:"Historic order", preview:false, customerSnapshot:{phone:"0044 20 7946 0789"}}),now),
    insert.bind("order",otherBranchOrderId,JSON.stringify({...order,reference:"02079460123",locationSnapshot:{id:branch,name:"Station kiosk",phone:"020 7946 0222"}}),now),
    db.prepare("UPDATE quickbooks_connections SET status='connected',generation='active',realm_id='999',country='GB',currency='GBP' WHERE environment='production'"),
    ...[["active","23",1,"Wren Coffee Payroll Depot"],["active","24",0,"Withdrawn alias"],["old","25",1,"Former realm alias"]].map(([generation,remote,enabled,name]) =>
      db.prepare("INSERT INTO qb_history_aliases VALUES('999',?,?,'wren',?,'reviewed',?,'fixture',?,'seed')")
        .bind(generation,remote,enabled,name,now)),
    db.prepare(`INSERT INTO wholesale_royal_mail_shipments
      (order_id,state,operation,order_version,provider_id,tracking_number,booking_connection,weight_grams,label_downloaded_at,updated_at)
      VALUES(?,'dispatched','fixture',1,777,?,'fixture',1000,?,?)`).bind(orderId,tracking,now,now),
    db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,orders_json)
      VALUES('consumer',0,'shop-customer','Alder Lane','alder lane','alder@example.test','Active',1,?)`)
      .bind(JSON.stringify([{reference:shopId, at:now, status:"ready", totalPence:3000}])),
  ]);

  const byTradingName = await lookup("Wren Coffee");
  assert.equal(byTradingName.find(hit => hit.kind === "business").details[0].value,"Trading name");
  assert.equal(byTradingName.find(hit => hit.kind === "order").route,"#wholesale/orders?order=" + orderId);
  const byReorderedTradingName = await lookup("Coffee, Wren");
  assert.equal(byReorderedTradingName.find(hit => hit.kind === "business").details[0].value,"Trading name");
  assert.equal(byReorderedTradingName.find(hit => hit.kind === "order").id,orderId);
  assert.equal((await lookup("Ltd/Foods Wren","customers"))[0].id,"wholesale:wren");
  const atBranch = await lookup("Station kiosk");
  assert.equal(atBranch.find(hit => hit.kind === "business").route,"#crm/customers/wholesale%3Awren?branch=" + branch);
  assert.equal((await lookup("kiosk—station","customers"))[0].route,atBranch.find(hit => hit.kind === "business").route);
  assert.equal((await lookup("Payroll Depot","customers"))[0].details[0].value,"Confirmed QuickBooks alias");
  assert.equal((await lookup("Depot, Payroll","customers"))[0].details[0].value,"Confirmed QuickBooks alias");
  assert.deepEqual(await lookup("Withdrawn alias","customers"),[]);
  assert.deepEqual(await lookup("alias Withdrawn","customers"),[]);
  assert.deepEqual(await lookup("Former realm alias","customers"),[]);
  assert.deepEqual(await lookup("Wren station unrelated","customers"),[]);

  const branchRoute = "#crm/customers/wholesale%3Awren?branch=" + branch;
  const byBranchPhone = await searchAdmin({q:"+44 (20) 7946.0123"});
  assert.deepEqual(byBranchPhone.map(hit => [hit.kind,hit.route,hit.details.find(detail => detail.label === "Matched by").value]),[
    ["business",branchRoute,"Phone"],["order","#wholesale/orders?order=" + orderId,"Phone"],
  ]);
  assert.deepEqual((await searchAdmin({q:"00442079460456",scope:"customers"})).map(hit => hit.route),[
    "#crm/customers/wholesale%3Awren",
  ]);
  assert.deepEqual((await searchAdmin({q:"order: (020) 7946-0789",scope:"orders"})).map(hit => hit.id),[olderOrderId]);
  assert.deepEqual(await searchAdmin({q:"7946 0123"}),[]);
  assert.deepEqual((await searchAdmin({q:"+44 16977 2345",scope:"customers"})).map(hit => hit.id),["wholesale:unrelated"]);
  assert.ok(byBranchPhone.every(hit => !JSON.stringify(hit).includes("7946")));
  const byPhoneInHiddenMode = await searchAdmin({q:"+44 20 7946 0123",hidden:true});
  assert.deepEqual(byPhoneInHiddenMode.map(hit => [hit.kind,hit.id,hit.title]),[["order",orderId,"Order " + orderId]]);
  assert.ok(byPhoneInHiddenMode.every(hit => !Object.hasOwn(hit,"amountPence") && !Object.hasOwn(hit,"details")));
  const byNumericReference = await searchAdmin({q:"02079460123",scope:"orders"});
  assert.deepEqual(byNumericReference.map(hit => [hit.id,hit.details.at(-1).value]),[
    [otherBranchOrderId,"Order reference"],[orderId,"Phone"],
  ]);

  assert.deepEqual((await lookup("wren-po45","orders")).map(hit => [hit.id,hit.score,hit.amountPence]),[[orderId,100,12600]]);
  assert.deepEqual((await lookup(orderId.toLowerCase(),"orders")).filter(hit => hit.kind === "order").map(hit => hit.id),[orderId]);
  const compactOrderId = orderId.replace("-","");
  assert.deepEqual((await lookup(compactOrderId.toLowerCase(),"orders")).map(hit => [hit.kind,hit.score]),[["order",100],["parcel",48]]);
  assert.equal((await lookup("#" + orderId.slice(0,9).replace("-"," "),"orders")).find(hit => hit.kind === "order").id,orderId);
  assert.deepEqual(await lookup(previewId.replace("-",""),"orders"),[]);
  assert.deepEqual(await lookup(previewId,"orders"),[]);
  assert.deepEqual(await lookup(deletedId,"orders"),[]);
  assert.deepEqual(await lookup("private-search-sentinel","orders"),[]);
  assert.ok((await lookup("wren-po45","orders",true)).every(hit => !Object.hasOwn(hit,"amountPence")));

  const parcels = await lookup(tracking.toLowerCase(),"orders");
  assert.deepEqual(parcels.map(hit => [hit.kind,hit.route,hit.title]),[["parcel","#wholesale/orders?order=" + orderId,tracking]]);
  assert.deepEqual(await lookup(tracking.slice(0,-1),"orders"),[]);
  assert.deepEqual((await lookup(shopId.toLowerCase(),"orders")).map(hit => [hit.kind,hit.route]),[["shop","#consumer/orders?order=" + shopId]]);
  assert.deepEqual((await lookup("“sc feed beef”","orders",true)).map(hit => [hit.id,hit.score,Object.hasOwn(hit,"amountPence")]),[[shopId,100,false]]);
  assert.deepEqual((await lookup("scfeedbeef","orders")).map(hit => hit.id),[shopId]);
  assert.deepEqual((await lookup("Lane, Alder","orders")).map(hit => [hit.kind,hit.id]),[["shop",shopId]]);
  assert.equal((await lookup("Lane","customers")).find(hit => hit.kind === "business").id,"consumer:shop-customer");
  assert.deepEqual(await lookup("Lane, Fake","orders"),[]);
  assert.deepEqual(await lookup(shopId,"orders",false,true),[],"do not search the preview snapshot in Live mode");
  await db.prepare("UPDATE crm_features SET enabled=0 WHERE id='account.billing'").run();
  assert.deepEqual(await searchAdmin({q:"02079460456",scope:"customers"}),[]);
  assert.deepEqual(await searchAdmin({q:"02079460123",scope:"customers"}),[]);
  assert.equal((await searchAdmin({q:"02079460777",scope:"customers"}))[0].id,"wholesale:pending");
  assert.equal((await searchAdmin({q:"02079460789",scope:"orders"}))[0].id,olderOrderId);
  await db.prepare("UPDATE crm_features SET enabled=0 WHERE id='account.access'").run();
  assert.deepEqual(await searchAdmin({q:"02079460777",scope:"customers"}),[]);
  assert.deepEqual(await searchAdmin({q:"02079460123",scope:"customers"}),[]);
  await db.prepare("UPDATE crm_features SET enabled=1 WHERE id='account.billing'").run();
  assert.equal((await searchAdmin({q:"02079460123",scope:"customers"}))[0].route,branchRoute);
  await db.prepare("UPDATE crm_features SET enabled=0 WHERE id='customers'").run();
  assert.deepEqual(await lookup("Wren Coffee","customers"),[]);
  assert.deepEqual(await searchAdmin({q:"02079460123",scope:"customers"}),[]);
  assert.deepEqual(await lookup(shopId,"orders"),[]);
  assert.equal((await lookup(orderId,"orders")).find(hit => hit.kind === "order").id,orderId,"wholesale orders have their own admin access");
});

test("historical wholesale totals agree across order lists, order links, search and ready-to-invoice work", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const now = Date.now();
  const request = async (path, body) => {
    const response = await fixture.request(admin, path, body ? "POST" : "GET", body, fixture.cookie);
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const amounts = [
    [{pence:2000, deliveryPence:495}, 2495],
    [{pence:2000, deliveryPence:495, totalPence:0}, 0],
    [{pence:2000}, 2000],
    [{pence:2000, deliveryPence:0}, 2000],
    [{pence:2000, deliveryPence:"495"}, null],
    [{deliveryPence:495}, null],
  ];
  const orders = amounts.map(([fields, total], index) => ({
    id: "WS-" + (index + 1).toString().padStart(32, "0"),
    order: {business:"Legacy Café", customerId:"legacy", reference:"Legacy order " + (index + 1),
      delivery:"Delivery", status:"Dispatched", preview:false, createdAt:now, dispatchedAt:now, lines:[], ...fields},
    total,
  }));
  const insert = db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)");
  await db.batch([
    insert.bind("customer", "legacy", JSON.stringify({business:"Legacy Café", status:"Active"}), now),
    ...orders.map(({id, order}) => insert.bind("order", id, JSON.stringify(order), now)),
  ]);
  const list = (await request("/api/admin/wholesale/orders")).orders;
  const ready = (await request("/api/admin/wholesale/invoicing/today")).ready;
  for (const {id, total} of orders) {
    const [shown, hidden, detail] = await Promise.all([
      request("/api/admin/search", {q:id, scope:"orders"}),
      request("/api/admin/search", {q:id, scope:"orders", hidden:true}),
      request("/api/admin/wholesale/orders?q=" + id),
    ]);
    const searchHit = shown.results.find(row => row.id === id);
    assert.ok(searchHit, id);
    assert.deepEqual([
      searchHit.amountPence ?? null,
      list.find(row => row.id === id)?.totalPence,
      detail.orders.find(row => row.id === id)?.totalPence,
      ready.find(row => row.id === id)?.totalPence,
    ], [total, total, total, total], id);
    const hiddenHit = hidden.results.find(row => row.id === id);
    assert.ok(hiddenHit, id);
    assert.equal(Object.hasOwn(hiddenHit, "amountPence"), false, id);
  }
});
