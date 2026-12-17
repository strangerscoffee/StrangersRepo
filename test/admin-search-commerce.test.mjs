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

test("order search combines saved clues, London dates, status and exact totals before the result limit", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const search = async (q, opts = {}) => {
    const response = await fixture.request(admin, "/api/admin/search", "POST", { q, scope:"orders", ...opts }, fixture.cookie);
    assert.equal(response.status, 200, q);
    const data = await response.json();
    assert.deepEqual(data.unavailable, [], q);
    return data.results;
  };
  const ids = async (q, opts) => (await search(q, opts)).map(hit => hit.id);
  // British Summer Time starts on 29 March. The London date lasts only 23 hours.
  const from = Date.parse("2026-03-29T00:00:00Z");
  const until = Date.parse("2026-03-29T23:00:00Z");
  const base = {
    business:"Orchard Café", customerId:"orchard", reference:"PO-4578",
    locationSnapshot:{id:branch,name:"North Kiosk",postcode:"NR2 1AB"},
    status:"Preparing", preview:false, createdAt:from, pence:2000, deliveryPence:495,
  };
  const insert = db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)");
  const order = (id, extra = {}) => insert.bind("order",id,JSON.stringify({...base,...extra}),extra.createdAt ?? from);
  await db.batch([
    ...["workspace","customers","sources.wholesale","sources.consumer","account.access","account.billing","account.people"]
      .map(id => db.prepare("INSERT INTO crm_features VALUES(?,1,?,1)").bind(id,from)),
    insert.bind("customer","orchard",JSON.stringify({
      business:"Orchard Café",status:"Active",contact:"Niamh Green",accountsEmail:"invoices@orchard.example",postcode:"NR5 8RT",
      locations:[{...base.locationSnapshot, contact:"Paula James"}],
    }),from),
    insert.bind("customer","different",JSON.stringify({business:"Different business",contact:"Milo Smith"}),from),
    db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json) VALUES('wholesale',0,'orchard','Orchard Café','orchard café','Active',1,'[]')"),
    ...[["live","Clara Jones",0],["preview","Wrong Mode",0],["live","Old Contact",1]].map(([mode,title,complete]) =>
      db.prepare("INSERT INTO crm_account_records VALUES('wholesale',?,'orchard',?,'all','contact',?,'','',?,'Secret note',?,1,?)")
        .bind(mode,title,title,complete,JSON.stringify({email:"office@orchard.example"}),from)),
    db.prepare("UPDATE quickbooks_connections SET status='connected',generation='active',realm_id='999',country='GB',currency='GBP' WHERE environment='production'"),
    db.prepare("INSERT INTO qb_history_aliases VALUES('999','active','23','orchard',1,'reviewed','Fruit Supplier','fixture',?,'seed')").bind(from),
    order(orderId),
    order(previewId,{preview:true}),
    order(deletedId,{deletedAt:from}),
    order(olderOrderId,{createdAt:from-1}),
    order(otherBranchOrderId,{createdAt:until}),
    ...Array.from({length:9},(_,i) => order("WS-" + String(i+1).padStart(32,"0"),{createdAt:from+i+1,status:"Dispatched"})),
    db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json) VALUES('consumer',0,'shop-customer','Alder Lane','alder lane','Active',2,?)")
      .bind(JSON.stringify([
        {reference:shopId,at:until-1,status:"placed",totalPence:3000},
        {reference:"SC-ABCD1234",at:until,status:"completed",totalPence:0},
      ])),
  ]);
  const query = "orders to-pack on:2026-03-29 £24.95";
  const [match] = await search(query);
  assert.equal(match.id,orderId);
  assert.equal(match.amountPence,2495);
  assert.equal(match.details.find(item => item.label === "Placed").value,"29 Mar 2026");
  assert.match(match.details.at(-1).value,/Order total.*Order date.*Order status/);
  for (const clue of ["Orchard", "cafe north PO-4578", "Fruit Supplier", "NR21AB", orderId, orderId.slice(0,11)]) {
    assert.deepEqual(await ids(query + " " + clue),[orderId],clue);
    assert.deepEqual(await ids(query.replace("24.95","24.94") + " " + clue),[],clue);
    assert.deepEqual(await ids(query.replace("to-pack","ready") + " " + clue),[],clue);
  }
  assert.deepEqual(await ids("status:preparing from:29/03/2026 to:29/03/2026"),[orderId]);
  assert.deepEqual(await ids("order " + orderId + " on:30/03/2026"),[]);
  assert.deepEqual(await ids("orders to-pack £30 29 Mar 2026"),[shopId]);
  assert.deepEqual(await ids("orders new Lane BEEF £30 on:29/03/2026"),[shopId]);
  assert.deepEqual(await ids("orders completed £0 30 Mar 2026"),["SC-ABCD1234"]);
  assert.deepEqual(await ids("order " + shopId + " status:ready"),[]);
  assert.deepEqual(await ids("order " + shopId + " £30.01"),[]);
  assert.deepEqual(await ids("order " + shopId + " 30/03/2026"),[]);
  assert.deepEqual(await ids(query,{hidden:true}),[]);
  assert.deepEqual(await ids(query,{site:"roastery"}),[]);
  assert.deepEqual(await ids("orders to-pack 29 Mar 2026",{source:"Shop orders"}),[shopId]);

  const customers = {scope:"customers"};
  const branchId = "wholesale:orchard:" + branch;
  for (const clue of ["North Orchard","NR2 1AB","nr21ab","Orchard James"]) {
    assert.deepEqual(await ids(clue,customers),[branchId],clue);
  }
  for (const clue of ["Orchard Cafe","NR58RT","Niamh Orchard","invoices@orchard.example","Orchard Clara","office@orchard.example"]) {
    const results = await search(clue,customers);
    assert.deepEqual(results.map(hit=>hit.id),["wholesale:orchard"],clue);
    assert.doesNotMatch(JSON.stringify(results),/Niamh|Clara|NR5|@orchard/);
  }
  for (const clue of ["NR2","Orchard Milo","Wrong Mode","Old Contact","Secret note"]) {
    assert.deepEqual(await ids(clue,customers),[],clue);
  }
  await db.prepare("UPDATE crm_features SET enabled=0 WHERE id IN ('account.billing','account.people')").run();
  for (const clue of ["NR21AB","Clara","office@orchard.example","Niamh","invoices@orchard.example","Paula"]) {
    assert.deepEqual(await ids(clue,customers),[],clue);
  }
  assert.deepEqual(await ids("Orchard north",customers),[branchId]);
  await db.prepare("INSERT INTO qb_history_links VALUES('999','active','different','23',1)").run();
  assert.deepEqual(await ids("Fruit Supplier",customers),[],"A conflicting alias cannot identify an account");
  assert.deepEqual(await ids(query + " Fruit Supplier"),[],"A conflicting alias cannot find that account's orders");
  assert.deepEqual(await ids(query + " " + orderId),[orderId],"The direct order record remains searchable");
});

test("expanded commerce search keeps per-source limits, permissions and exact total boundaries", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const {outputFiles:[bundle]} = await build({
    absWorkingDir:ROOT, entryPoints:["src/adminSearchCommerce.ts"], bundle:true, write:false,
    format:"esm", platform:"node", logLevel:"silent",
  });
  const {commerceSearchSources} = await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64"));
  const sources = new Map(commerceSearchSources.map(s => [s.name,s]));
  const statements = [];
  const env = {DB:{prepare(sql) { statements.push(sql); return db.prepare(sql); }}, CRM_CONSUMER_LIVE:"0"};
  const read = async (source,q,options={},hidden=false) =>
    sources.get(source).search(env,q,hidden,undefined,{intent:null,...options})
      .catch(error => { throw new Error(source + ": " + error.message); });
  const now = Date.now();
  const insert = db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)");
  const profile = db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json)
    VALUES('consumer',0,?,?,?,'Active',1,?)`);
  const wsId = i => "WS-" + String(100 + i).padStart(32,"0");
  const scId = i => "SC-" + String(100 + i).padStart(8,"0");
  const range = {minPence:2000,maxPence:2495,resultLimit:31};
  await db.batch(["workspace","customers","sources.wholesale","sources.consumer","account.access","account.people","account.billing"]
    .map(id => db.prepare("INSERT INTO crm_features VALUES(?,1,?,1)").bind(id,now)));
  // Repeated names, emails and contact values must still return distinct customers. Order ownership comes only from the corresponding ID.
  const totals = [0,1999,2000,2495,2496,null,-1,"2300",Number.MAX_SAFE_INTEGER + 1];
  const orders = Array.from({length:43},(_,i) => {
    const name = "Amber Goods " + i;
    const pence = i < totals.length ? totals[i] : 2100;
    const amount = i === 3 ? {pence:2000,deliveryPence:495} : {totalPence:pence};
    return [
      insert.bind("customer","client-" + i,JSON.stringify({business:name,email:name,contact:name,accountsEmail:name,
        quickbooksName:"TradingAlias " + i,status:"Active"}),now+i),
      insert.bind("order",wsId(i),JSON.stringify({business:"SavedName " + i,customerId:"client-" + i,preview:false,
        status:"Ready",createdAt:now+i, ...amount}),now+i),
      profile.bind("shop-" + i,"Coral " + i,"coral " + i,
        JSON.stringify([{reference:scId(i),at:now+i,status:"ready",totalPence:pence}])),
    ];
  });
  for (let i=0;i<orders.length;i+=15) await db.batch(orders.slice(i,i+15).flat());
  for (const [source,q] of [["Customers","Amber"],["Wholesale orders","SavedName"],["Shop orders","Coral"]]) {
    for (const [resultLimit,count] of [[undefined,6],[9,9],[31,31],[501,6]]) {
      const hits = await read(source,q,{resultLimit});
      assert.equal(new Set(hits.map(h => h.id)).size,count,source + " " + resultLimit);
    }
  }
  for (const [source,id] of [["Wholesale orders",wsId],["Shop orders",scId]]) {
    for (const [index,total] of [[1,null],[2,2000],[3,2495],[4,null]]) {
      const rows = await read(source,id(index),range);
      assert.deepEqual(rows.map(h => h.amountPence),total === null ? [] : [total]);
      if (total !== null) assert.match(rows[0].details.at(-1).value,/Order total/);
    }
    const zero = await read(source,"",{maxPence:0});
    assert.deepEqual(zero.map(h => h.id),[id(0)]);
    const min = await read(source,"",{minPence:2496});
    assert.deepEqual(min.map(h => h.id),[id(4)]);
    assert.deepEqual(await read(source,id(3),{...range,status:"dispatched"}),[]);
    for (const options of [{minPence:2500,maxPence:2400},{maxPence:Number.MAX_SAFE_INTEGER+1},
      {minPence:2494.99},{minPence:-1},{minPence:2000,amountPence:2495}]) {
      assert.deepEqual(await read(source,id(3),options),[]);
    }
    statements.length=0;
    for (const options of [range,{minPence:0},{maxPence:0},{amountPence:2000}]) {
      assert.deepEqual(await read(source,id(2),options,true),[]);
    }
    assert.equal(statements.length,0,"No amount lookups with figures hidden");
  }
  statements.length=0;
  const aliasHits = await read("Wholesale orders","TradingAlias",{resultLimit:31});
  assert.equal(aliasHits.length,31);
  assert.ok(aliasHits.every(h => h.details.at(-1).value === "QuickBooks name"));
  assert.equal(statements.length,3,"One direct, one customer and one joined lookup for all alias hits");
  assert.deepEqual((await read("Wholesale orders","TradingAlias",{minPence:2495,maxPence:2495})).map(h=>h.id),[wsId(3)],
    "An account outside the first page of names can have the only matching order");

  const search = async body => {
    const res = await fixture.request(admin,"/api/admin/search","POST",body,fixture.cookie);
    assert.equal(res.status,200);
    const data = await res.json();
    assert.deepEqual(data.unavailable,[]);
    return data;
  };
  for (const [source,scope,q] of [
    ["Wholesale orders","orders","orders £20-£24.95"],
    ["Shop orders","orders","orders min:£20 max:£24.95"],
    ["Customers","customers","Amber"],
  ]) {
    const first = await search({q,scope,source});
    assert.equal(first.results.length,8,source);
    assert.deepEqual(first.more,[source]);
    const expanded = await search({q,scope,source,expand:true});
    assert.equal(expanded.results.length,30,source);
    assert.deepEqual(expanded.capped,[source]);
    assert.deepEqual(expanded.results.slice(0,8),first.results);
    if (scope === "orders") assert.ok(expanded.results.every(row => row.amountPence >= 2000 && row.amountPence <= 2495));
    assert.deepEqual((await search({q,scope,source,expand:true,hidden:true})).results,[]);
  }
});
