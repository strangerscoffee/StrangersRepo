export const insightsRoot = "/api/admin/wholesale/insights";
export const accountA = "history-account-a", accountB = "history-account-b";
export const historyDate = { captured: Date.parse("2026-03-13T10:00:00Z"), published: Date.parse("2026-03-14T10:00:00Z") };

export async function seedAccountingInsights(db) {
  const realm = "701", generation = "verified-live-generation", id = "insights-history-run";
  const config = JSON.stringify({customerLinks:{ "outbound-only":"55" },coffeeItemId:"14",deliveryItemId:"15"});
  const put = (kind,key,data) => db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)")
    .bind(kind,key,JSON.stringify(data),historyDate.published);
  const entry = (kind,remote,date,owner,customer,net,gross,lines,issue="") => db.prepare(
    "INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines,approved_owner) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
  ).bind(id,kind,remote,date,customer,"QB-"+remote,net,gross,kind==="Invoice"?0:null,issue,JSON.stringify(lines),owner);
  const item = (item,qty,net) => ({item,qty,net});
  const map = (key,item,sku) => db.prepare(`INSERT INTO quickbooks_product_items(environment,realm_id,product_key,item_id,name,sku,created_at)
    VALUES('production',?,?,?,?,?,0)`).bind(realm,key,item,key,sku);
  await db.batch([
    db.prepare(`UPDATE quickbooks_connections SET status='connected',realm_id=?,generation=?,version=3,country='GB',currency='GBP'
      WHERE environment='production'`).bind(realm,generation),
    db.prepare("INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) VALUES('production',?,?,2,0)").bind(realm,config),
    ...[[accountA,"51"],[accountB,"52"]].map(([local,remote]) => db.prepare(
      "INSERT INTO qb_history_links(realm,generation,local_id,remote_id,confirmed_at) VALUES(?,?,?,?,0)",
    ).bind(realm,generation,local,remote)),
    db.prepare(`INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,from_day,to_day,created_at,state,published_at)
      VALUES(?,?,?,3,2,'2023-03-15','2026-03-12',?,'published',?)`).bind(id,realm,generation,historyDate.captured,historyDate.published),
    db.prepare("UPDATE qb_history_settings SET active_run=?,insights=0,customers=1 WHERE id=1").bind(id),
    ...[accountA,accountB,"outbound-only"].map(key => put("customer",key,{business:key==="outbound-only"?"An unconfirmed account":"Twin Cafés",status:"Active"})),
    put("order","site-history-fixture",{business:"Twin Cafés",customerId:accountA,preview:false,status:"Dispatched",date:"2025-08-01",
      createdAt:Date.parse("2025-08-01T12:00:00Z"),lines:[{productId:"campo",title:"Campo Santo",pack:"kilo",quantity:1,grams:1000,price:1600}]}),
    db.prepare("INSERT INTO sales_history VALUES('csv-line','csv-import','2025-01-10','Twin Cafés','Reviewed CSV item',3,4200,'QB-102','Invoice')"),
    db.prepare("INSERT INTO sales_history_products VALUES('Reviewed CSV item',?,1,0)")
      .bind(JSON.stringify({coffee:"campo",title:"Campo Santo",pack:"kilo",grams:1000})),
    db.prepare("INSERT INTO wholesale_product_numbers VALUES('campo',20,0),('rosalina',21,0)"),
    map("campo:kilo","10","SC20-1KG"),
    map("campo:half","11",""),
    map("campo:quarter","12","SC20-250G"),
    map("rosalina:quarter","12","SC21-250G"),
    map("rosalina:kilo","14","SC21-1KG"),
    entry("Invoice","101","2024-01-08",accountA,"51",12000,14400,[item("10",1,12000)]),
    entry("Invoice","102","2025-01-10",accountA,"51",20000,24000,[item("10",2,11000),item("11",1,2000),item("12",1,4000),item("14",1,3000)]),
    entry("CreditMemo","103","2025-02-07",accountA,"51",-3000,-3600,[item("10",-0.25,-3000)]),
    entry("SalesReceipt","104","2025-04-01",accountB,"52",9000,10800,[item("10",1,9000)]),
    entry("RefundReceipt","105","2025-12-31",accountB,"52",-1000,-1200,[item("13",-1,-1000)]),
    entry("SalesReceipt","106","2026-03-12",accountA,"51",5000,6000,[item("10",1,5000)]),
    entry("SalesReceipt","107","2026-03-13",accountA,"51",6000,7200,[item("10",1,6000)]),
    entry("SalesReceipt","108","2023-03-14",accountA,"51",6000,7200,[item("10",1,6000)]),
    entry("SalesReceipt","109","2023-03-15",accountA,"51",5500,6600,[item("10",1,5500)]),
    entry("Invoice","110","2025-05-01","outbound-only","55",9000,10800,[item("10",1,9000)]),
    entry("Invoice","111","2025-05-02",accountB,"51",9000,10800,[item("10",1,9000)]),
    entry("Invoice","112","2025-05-03",accountA,"51",9000,10800,[item("10",1,9000)]),
    entry("Invoice","113","2025-05-04",accountA,"51",9000,10800,[item("10",1,9000)],"Strangers invoice reference needs review"),
    db.prepare(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,txn_date,
      total_pence,order_total_pence,actor,created_at) VALUES('site-history-fixture',?,'production',?,'112','QB-112','2025-05-03',10800,10800,'fixture',0)`).bind(accountA,realm),
  ]);
  const enable = value => db.prepare("UPDATE qb_history_settings SET insights=? WHERE id=1").bind(Number(value)).run();
  return { enable };
}
