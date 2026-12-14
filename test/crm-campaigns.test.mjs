import assert from "node:assert/strict";
import { test } from "node:test";
import { admin, startEditorFixture } from "./editor-integration-fixture.mjs";

test("a reviewed campaign queues only its approved eligible page and rechecks membership, destination and switches", async t => {
  const plain = value => ({type:"text",value});
  const f = await startEditorFixture({bindings:{
    CRM_CONSUMER_LIVE:plain("1"), CRM_EMAIL_FROM:plain("CRM <crm@staffstrangerscoffee.com>"), RESEND_API_KEY:plain("local-fixture"),
  }});
  t.after(()=>f.stop());
  const db = await f.runtime.getD1Database("DB");
  const call = (path,method="GET",body) => f.request(admin,"/api/admin/crm"+path,method,body,f.cookie);
  const ok = async result => {
    const response=await result, data=await response.json();
    assert.ok(response.ok,JSON.stringify(data)); return data;
  };
  const toggles = ["workspace","sources.consumer","messages","drafts","segments","campaigns","delivery","channel.email","occasion.general"];
  for(const key of toggles) await ok(call("/features/"+key,"PUT",{enabled:true}));
  const now=Date.now(), day=86_400_000;
  await db.prepare("UPDATE crm_sources SET mode='live',generation=1,active_generation=1,last_sync_at=? WHERE id='consumer'").bind(now).run();
  const profile=db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,last_order_at,orders_json)
    VALUES('consumer',1,?,?,?,?,'active',1,?,?)`);
  const address=i=>"review-"+(i===2?1:i===10?0:i)+"@crm-fixture.home.arpa";
  const paid=[{at:now-day,reference:"SC-TEST10",status:"completed",test:false,payment:"paid",netPaidPence:1200}];
  await db.batch(Array.from({length:12},(_,i)=> {
    const id="buyer-"+String(i).padStart(2,"0");
    return profile.bind(id,id,id,address(i),now-day,JSON.stringify(i===11?[]:paid));
  }));
  const body={subject:"A new roast",body:"Choose a bag for your next brew."};
  const draft=await ok(call("/drafts","POST",{...body,segmentId:"second-order"}));
  assert.equal(draft.matchedCount,11,"an incomplete history stays out of the first-paid-order audience");
  const path="/drafts/"+draft.id;
  const evidence="Confirmed this email and permission directly.";
  const grant = (i,granted=true) => call("/delivery/contacts/consumer%3Abuyer-"+String(i).padStart(2,"0")+"/consent","POST",
    {channel:"email",occasion:"general",confirmed:true,evidence,granted});
  for (const i of [0,1,2,3,4]) {
    await ok(call("/delivery/contacts/consumer%3Abuyer-0"+i+"/verify","POST",{channel:"email",confirmed:true,evidence,destination:address(i)}));
    await ok(grant(i));
  }
  const review=()=>ok(call(path+"/review","POST",{channel:"email"}));
  const approve=id=>call(path+"/queue","POST",{reviewId:id,confirmed:true});
  const first=await review();
  assert.deepEqual([first.matchedCount,first.eligibleCount,first.heldCount],[10,4,6]);
  assert.equal(first.nextCursor,"buyer-09");
  const last=await ok(call(path+"/review","POST",{channel:"email",after:first.nextCursor}));
  assert.deepEqual([last.matchedCount,last.eligibleCount,last.reviewId,last.nextCursor],[1,0,null,null]);
  assert.equal((await call(path+"/queue","POST",{reviewId:first.reviewId,confirmed:false})).status,400);
  await ok(call("/features/delivery","PUT",{enabled:false}));
  assert.equal((await approve(first.reviewId)).status,409);
  await ok(call("/features/delivery","PUT",{enabled:true}));
  assert.equal((await approve(first.reviewId)).status,409,"reactivating delivery cannot revive an approval");
  const active=await review();
  await ok(grant(1,false));
  await db.prepare("UPDATE crm_profiles SET last_order_at=?,order_count=2,orders_json=? WHERE external_id='buyer-03'")
    .bind(now,JSON.stringify([...paid,{...paid[0],reference:"SC-TEST11",at:now}])).run();
  await ok(call("/delivery/contacts/consumer%3Abuyer-04/verify","POST",{channel:"email",confirmed:true,evidence,destination:address(4)}));
  const sent=await ok(approve(active.reviewId));
  assert.deepEqual(sent,{queued:1,alreadyQueued:0,held:3});
  const again=await ok(approve(active.reviewId));
  assert.deepEqual(again,{queued:0,alreadyQueued:1,held:3});
  const jobs=await db.prepare("SELECT external_id,request_key,subject,state FROM crm_delivery_outbox").all();
  assert.deepEqual(jobs.results,[{external_id:"buyer-00",request_key:"campaign:"+draft.id,subject:body.subject,state:"queued"}]);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM email_delivery_messages").first("n"),0);
  await ok(call("/delivery/contacts/consumer%3Abuyer-10/verify","POST",
    {channel:"email",confirmed:true,evidence,destination:address(10)}));
  await ok(grant(10));
  await db.prepare("DELETE FROM crm_delivery_outbox").run();
  const reopened=await review();
  const sameCustomer=reopened.recipients.find(person=>person.id==="consumer:buyer-00");
  assert.deepEqual([sameCustomer.eligible,sameCustomer.alreadyQueued],[false,true]);
  assert.equal(reopened.alreadyQueuedCount,2,"buyer-10 moves onto the first page when buyer-03 leaves the segment");
  const next=await ok(call(path+"/review","POST",{channel:"email",after:first.nextCursor}));
  assert.deepEqual([next.matchedCount,next.eligibleCount,next.alreadyQueuedCount,next.heldCount,next.reviewId],[1,0,1,0,null]);
  assert.match(next.recipients[0].reason,/destination was already queued/);
  assert.deepEqual(await ok(approve(active.reviewId)),{queued:0,alreadyQueued:1,held:3},"pruning old message bodies cannot replay a campaign");
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM crm_delivery_outbox").first("n"),0);
  await ok(call(path,"DELETE",{}));
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM crm_campaign_recipients").first("n"),0);
});
