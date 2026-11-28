import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const root = fileURLToPath(new URL("../", import.meta.url));
const orderId = n => "WS-" + String(n).padStart(32, "0");
const number = n => "AB" + String(n).padStart(9, "0") + "GB";

test("only physical custody of the complete current consignment can fulfil a customer order", async t => {
  const bundle = await build({ stdin: { resolveDir: root, contents: `
    import './public/shared/wholesale-preparation';
    import { applySchema } from './src/schema';
    import { completeScannedRoyalMailOrder, retryScannedRoyalMailOrders } from './src/wholesale/carrierDispatch';
    import { packingBasis } from './src/royalMailBoxContents';
    import { shippingFingerprint } from './src/wholesaleRoyalMail';
    import { customerParcelDeliveries } from './src/wholesale/customerParcels';
    import { get } from './src/wholesaleStore';
    import { updateOrderStatus } from './src/wholesale';
    export default { async fetch(req, bindings) {
      const env = { ...bindings, DISPATCH_EMAIL_QUEUE: { send: async () => {} } };
      const { pathname, searchParams } = new URL(req.url), id=searchParams.get('id');
      if (pathname === '/schema') { await applySchema(env); return new Response('ok'); }
      if (pathname === '/tick') return Response.json(await retryScannedRoyalMailOrders(env));
      if (pathname === '/complete') return Response.json(await completeScannedRoyalMailOrder(env, id));
      const o = await get(env,'order',id);
      if (pathname === '/customer') return Response.json((await customerParcelDeliveries(env,o.customerId,[o])).get(id));
      if (pathname === '/manual') { try { await updateOrderStatus(env,id,{...await req.json(),ifVersion:o.version,status:'Dispatched'},'Staff', {customerOnly:true});
        return new Response('ok'); } catch(e) { return Response.json({code:e.code},{status:e.status}); } }
      return Response.json({ fingerprint:await shippingFingerprint(o), basis:packingBasis(o) });
    }};
  ` }, bundle: true, write: false, format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"] });
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: {enabled:false},
    workers: [{ config: { name: "carrier-dispatch", compatibilityDate:"2026-10-01",
      manifest:{ modulesRoot:root, mainModule:"index.js", modules:{"index.js":{type:"esm",contents:bundle.outputFiles[0].text}} },
      env:{ DB:{type:"d1",name:"carrier-dispatch"}, RESEND_API_KEY:{type:"text",value:"fixture"},
        PREVIEW_HOST:{type:"text",value:"wholesale.example.test"} } },
    dev:{outboundService:{type:"fetcher",handler(){throw Error("Unexpected outbound request");}}} }] });
  t.after(() => runtime.dispose());
  const call = (path,id,options) => runtime.dispatchFetch("https://fixture.test/" + path + "?id=" + id,options);
  assert.equal((await call("schema","")).status,200);
  const db = await runtime.getD1Database("DB");
  const now=Date.now(), first=now-30000, second=now-15000;
  await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer','business',?,1,?)")
    .bind(JSON.stringify({business:"Example café",email:"orders@example.test"}),now).run();
  async function seed(n, changes={}) {
    const id=orderId(n), data={preview:false,status:"Ready",customerId:"business",business:"Example café",delivery:"Delivery",grams:1000,
      packs:1,pence:1200,createdAt:now-100000,lines:[{productId:"coffee",pack:"kilo",packLabel:"1 kg",grind:"beans",price:1200,grams:1000,
        quantity:1,title:"House coffee"}],...changes};
    await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)")
      .bind(id,JSON.stringify(data),now).run();
    return (await call("shape",id)).json();
  }
  async function shipment(id,n,shape,grams=1200) {
    await db.prepare(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,tracking_number,
      weight_grams,updated_at,requested_at,shipping_fingerprint,booking_connection) VALUES(?,'labelled',?,1,?,?,?,?,?,?,'account')`)
      .bind(id,"op-"+id,n,number(n),grams,now,now-60000,shape.fingerprint).run();
  }
  async function custody(id,n,at=first,operation="op-"+id) {
    await db.prepare(`INSERT INTO wholesale_royal_mail_custody(shipment_id,booking_operation,provider_id,number,booking_connection,
      event_at,event_code,observed_at) VALUES(?,?,?,?,'account',?,'ACCEPTED',?)`).bind(id,operation,n,number(n),at,now).run();
  }
  const snapshot = async id => JSON.parse(await db.prepare("SELECT data FROM wholesale_preview WHERE kind='order' AND id=?").bind(id).first("data"));
  const complete = async id => (await call("complete",id)).json();
  const mail = async id => (await db.prepare("SELECT state,payload FROM wholesale_email_outbox WHERE order_id=?").bind(id).all()).results;
  const id=orderId(1);
  await shipment(id,1,await seed(1));
  assert.equal(await complete(id),false);
  const spoof=await call("manual",id,{method:"POST",body:JSON.stringify({carrierScan:true,dispatchSource:"royal_mail_scan",dispatchedAt:first})});
  assert.equal(spoof.status,409);
  assert.equal((await spoof.json()).code,"royal_mail_awaiting_scan");
  await custody(id,1,first,"replaced-booking");
  assert.equal(await complete(id),false);
  await custody(id,1);
  assert.deepEqual((await Promise.all([complete(id),complete(id)])).sort(),[false,true]);
  const order=await snapshot(id);
  assert.equal(order.status,"Dispatched");
  assert.equal(order.dispatchSource,"royal_mail_scan");
  assert.equal(order.dispatchedAt,first);
  assert.ok(order.trackingUrl.endsWith(number(1)));
  assert.equal((await mail(id)).length,1);
  assert.ok(JSON.parse((await mail(id))[0].payload).mail.text.includes(order.trackingUrl));

  await db.prepare("UPDATE wholesale_preview SET version=version+1,data=json_set(data,'$.status','Ready') WHERE kind='order' AND id=?").bind(id).run();
  assert.equal(await complete(id),false, "a deliberate reopening does not consume the same scans again");
  assert.equal((await mail(id)).length,1);

  const multi=orderId(2), shape=await seed(2);
  await db.prepare(`INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint,contents)
    VALUES(?,'plan','[1100,1200]',?,?)`).bind(multi,shape.fingerprint,JSON.stringify({basis:shape.basis,quantities:[[1],[0]],goodsPence:[1200,0]})).run();
  await shipment(multi+"-B1",21,shape,1100); await shipment(multi+"-B2",22,shape);
  await custody(multi+"-B1",21);
  assert.equal(await complete(multi),false);
  assert.equal((await mail(multi)).length,0);
  await custody(multi+"-B2",22,second);
  // A stopped worker has saved the final scan. The next scheduled sweep recovers the transition.
  assert.equal(await (await call("tick","")).json(),1);
  assert.equal(await (await call("tick","")).json(),0);
  assert.equal((await snapshot(multi)).dispatchedAt,second);
  const boxes=await (await call("customer",multi)).json();
  assert.deepEqual(boxes.map(b=>b.trackingUrl.split("/").pop()),[number(21),number(22)]);
  assert.deepEqual(boxes.map(b=>b.status),["in_transit","in_transit"]);
  assert.equal((await mail(multi)).length,1);
  for(const n of [21,22]) assert.ok(JSON.parse((await mail(multi))[0].payload).mail.text.includes(number(n)));

  for(const [n, fields] of [[3,{status:"Cancelled"}],[4,{delivery:"Collection"}],[5,{preview:true}],
    [6,{skipped:{at:now}}],[7,{trackingUrl:"https://other.example.test/item"}]]) {
    const key=orderId(n);
    await shipment(key,n,await seed(n,fields));
    await custody(key,n);
    assert.equal(await complete(key),false);
    assert.equal((await mail(key)).length,0);
  }
  const changed=orderId(8);
  await shipment(changed,8,await seed(8)); await custody(changed,8);
  await db.prepare("UPDATE wholesale_preview SET version=version+1,data=json_set(data,'$.grams',8000) WHERE kind='order' AND id=?").bind(changed).run();
  assert.equal(await complete(changed),false);
  assert.equal((await snapshot(changed)).status,"Ready");
  const legacy=orderId(9), legacyShape=await seed(9);
  await shipment(legacy,9,legacyShape); await custody(legacy,9);
  await db.prepare("UPDATE wholesale_royal_mail_shipments SET shipping_fingerprint=NULL,requested_at=NULL,label_downloaded_at=? WHERE order_id=?")
    .bind(first-1000,legacy).run();
  assert.equal(await complete(legacy),true);
  assert.equal(await db.prepare("SELECT shipping_fingerprint FROM wholesale_royal_mail_shipments WHERE order_id=?").bind(legacy).first("shipping_fingerprint"),
    legacyShape.fingerprint, "verified historical label stays usable after the automatic order-version increment");

});
