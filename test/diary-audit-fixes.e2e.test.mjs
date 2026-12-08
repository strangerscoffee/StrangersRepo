import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { after, before, test } from "node:test";
import { SETUP_CODE, serverTimeIs, startServer } from "./harness.mjs";

const { chromium, webkit } = createRequire(import.meta.url)("playwright");
const day = "2026-12-02", stamp = Date.parse(day + "T08:00:00Z");
let server, browser, owner, staff;
const cookieOf = response => response.headers.getSetCookie().find(cookie => cookie.startsWith("sfbb_session=")).split(";")[0];
async function post(path, data, cookie = owner) {
  const response = await fetch(server.base + path, {
    method: "POST", headers: { "content-type": "application/json", cookie: cookie || "" }, body: JSON.stringify(data),
  });
  assert.ok(response.ok, await response.clone().text());
  return response;
}
const set = (path, data) => post("/api/db/set", { path, data });

before(async () => {
  server = await startServer({ vars: { COOKIE_DOMAIN: "" } });
  browser = process.env.UI_BROWSER === "webkit" ? await webkit.launch() :
    await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  owner = cookieOf(await post("/api/auth/setup", { code: SETUP_CODE, name: "Test Owner", username: "owner", password: "owner-test-password" }));
  await post("/api/admin/users", { name: "Sam Patel", username: "sam", role: "staff", password: "initial-test-password" });
  staff = cookieOf(await post("/api/auth/change", { username: "sam", password: "initial-test-password", newPassword: "new-test-password" }));
  await set("settings/main", {
    units: [{ id: "f1", name: "Counter fridge", kind: "fridge" }, { id: "f2", name: "Prep freezer", kind: "freezer" }],
    opening: [{ id: "sink", t: "Check the handwash station" }], closing: [{ id: "bins", t: "Empty the bins" }],
    closedDays: [], weekly: [], startDate: "2026-11-20", startSet: true,
  });
  await set("days/2026-12-01", { date: "2026-12-01", opening: { items: { sink: true } } });
  await set("cleaning/espresso", { name: "Deep-clean espresso machine", freq: "daily", lastAt: stamp - 3 * 864e5 });
});
after(async () => { await browser?.close(); await server?.stop(); });

test("past diary corrections keep the original reading and flag previous sign-off for review", { timeout:90000 }, async t => {
  const old="2026-12-01", at=stamp-86400000;
  await set("days/"+old,{date:old,temps:{f1:{am:{v:12,by:"web:Test Owner",at}}},signed:{by:"web:Test Owner",name:"Test Owner",at}});
  const context=await browser.newContext({viewport:{width:390,height:844},reducedMotion:"reduce"});
  const [name,value]=staff.split("=");
  await context.addCookies([{name,value,url:server.base}]);
  try {
    const page=await context.newPage();
    await page.clock.setFixedTime(stamp);await serverTimeIs(page,stamp);
    await page.goto(server.base+"/?site=roastery#day");
    await page.locator("#daySteps button").first().waitFor();
    await page.locator("#dayPrev").click();
    await page.getByRole("heading",{name:"Yesterday",exact:true}).waitFor();
    await page.locator("#daySteps").getByRole("button",{name:/Temps: to do/}).click();
    const row=page.locator("#t_f1").locator("xpath=ancestor::div[contains(@class,'tf')][1]");
    await page.locator("#t_f1").fill("4.2");
    await row.getByRole("button",{name:"Save reading"}).click();
    await page.locator("#toast",{hasText:"Say why the reading is being changed"}).waitFor();
    await row.getByRole("textbox",{name:/Reason for changing/}).fill("Rechecked after recalibration");
    await row.getByRole("button",{name:"Save reading"}).click();
    await t.waitFor(async()=>{
      const d=(await (await post("/api/db/get",{path:"days/"+old})).json()).data;
      assert.equal(d.temps.f1.am.v,4.2);
      assert.equal(d.temps.f1.am.was.v,12);
      assert.equal(d.temps.f1.am.amended,true);
      assert.equal(d.temps.f1.am.note,"Rechecked after recalibration");
      assert.equal(d.signed.name,"Test Owner");
    },{timeout:10000});
    await page.getByRole("heading",{name:"Checks changed after sign-off"}).waitFor();
    await page.reload();
    await page.locator("#dayPrev").click();
    await page.getByRole("heading",{name:"Checks changed after sign-off"}).waitFor();
  } finally { await context.close(); }
});

test("an older queued check applied after sign-off gets a later server review stamp", async () => {
  const old="2026-11-30", signature=Date.now()-1000, previouslyTyped=signature-10000;
  await set("days/"+old,{date:old,opening:{items:{sink:true}},signed:{by:"web:Test Owner",name:"Test Owner",at:signature}});
  // The date of entry travels from the offline device unchanged; replay itself occurs after the signature.
  await post("/api/db/update",{path:"days/"+old,patch:{
    opening:{items:{sink:false},by:"web:Sam Patel",at:previouslyTyped},checksAt:previouslyTyped,
  }},staff);
  const d=(await (await post("/api/db/get",{path:"days/"+old})).json()).data;
  assert.equal(d.signed.at,signature);
  assert.equal(d.opening.at,previouslyTyped);
  assert.ok(d.checksAt>d.signed.at);
});

test("a newer temperature correction wins over a submitted stale form", { timeout:60000 }, async () => {
  const old="2026-11-30", at=stamp-1000;
  await set("days/"+old,{date:old,temps:{f1:{am:{v:4.2,by:"web:Test Owner",at,was:{v:12,by:"web:Test Owner",at},amended:true}}}});
  const context=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:"reduce"});
  const [name,value]=staff.split("=");
  await context.addCookies([{name,value,url:server.base}]);
  const held=Promise.withResolvers(), captured=Promise.withResolvers();
  try {
    const page=await context.newPage();
    await page.clock.setFixedTime(stamp);await serverTimeIs(page,stamp);
    await page.goto(server.base+"/?site=roastery#day");
    await page.locator("#daySteps button").first().waitFor();
    await page.locator("#dayPrev").click();
    await page.getByRole("heading",{name:"Yesterday",exact:true}).waitFor();
    await page.locator("#dayPrev").click();
    await page.getByRole("heading",{name:"Diary",exact:true}).waitFor();
    await page.locator("#daySteps").getByRole("button",{name:/Temps: to do/}).click();
    const row=page.locator("#t_f1").locator("xpath=ancestor::div[contains(@class,'tf')][1]");
    await page.locator("#t_f1").fill("3.8");
    await row.getByRole("textbox",{name:/Reason for changing/}).fill("Older edit");
    await page.route("**/api/db/update",async route=>{
      if(!route.request().postData()?.includes("Older edit"))return route.continue();
      captured.resolve();await held.promise;return route.continue();
    });
    await row.getByRole("button",{name:"Save reading"}).click();
    await captured.promise;
    await post("/api/db/update",{path:"days/"+old,patch:{temps:{f1:{am:{v:2.1,by:"web:Test Owner",at,note:"Newer correction",amended:true}}}}});
    held.resolve();
    await page.locator("#toast",{hasText:"Someone else changed this"}).waitFor();
    const d=(await (await post("/api/db/get",{path:"days/"+old})).json()).data;
    assert.equal(d.temps.f1.am.v,2.1);
    assert.equal(d.temps.f1.am.note,"Newer correction");
    assert.equal(d.temps.f1.am.was.v,12);
  }finally{held.resolve();await context.close()}
});

test("cached Diary saves cannot overwrite or remove an existing historical temperature",async()=>{
  const day="2026-11-29", at=stamp-5*86400000, path="days/"+day;
  await set(path,{date:day,temps:{f1:{am:{v:12,by:"web:Test Owner",at}}}});
  const write=patch=>fetch(server.base+"/api/db/update",{method:"POST",headers:{"content-type":"application/json",cookie:staff},body:JSON.stringify({path,patch})});
  assert.equal((await write({temps:{f1:{am:{v:12}}}})).status,200,"an unchanged reading is allowed");
  assert.equal((await write({temps:{f2:{am:{v:-18,by:"web:Sam Patel",at}}}})).status,200,"a first reading is allowed");
  for(const am of [{v:3.5},null]){
    const res=await write({temps:{f1:{am}}});
    assert.equal(res.status,409);
    assert.equal((await res.json()).code,"temperature_amendment_required");
  }
  const d=(await (await post("/api/db/get",{path})).json()).data;
  assert.equal(d.temps.f1.am.v,12);
  assert.equal(d.temps.f2.am.v,-18);
});

test("later weekly check edits retain the signature and request review", {timeout:60000}, async t => {
  const week="2026-11-30", sig={by:"web:Test Owner",name:"Test Owner",at:stamp-1000};
  await post("/api/db/update",{path:"settings/main",patch:{weekly:[{id:"filter",t:"Clean the filter"}]}});
  await set("weeks/"+week,{week,items:{filter:true},signed:sig});
  const context=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:"reduce"});
  const [name,value]=staff.split("=");
  await context.addCookies([{name,value,url:server.base}]);
  try {
    const page=await context.newPage();
    await page.clock.setFixedTime(stamp);await serverTimeIs(page,stamp);
    await page.goto(server.base+"/?site=roastery#week");
    await page.getByRole("heading",{name:"Week signed off"}).waitFor();
    await page.locator("#wkCard > .sec").click();
    await page.getByRole("checkbox",{name:"Clean the filter",exact:true}).uncheck();
    await page.getByRole("heading",{name:"Checks changed after week sign-off"}).waitFor();
    await t.waitFor(async()=>{
      const d=(await (await post("/api/db/get",{path:"weeks/"+week})).json()).data;
      assert.equal(d.items.filter,false);
      assert.deepEqual(d.signed,sig);
      assert.ok(d.checksAt>sig.at);
    },{timeout:10000});
  } finally {await context.close()}
});

test("undoing a task tick does not restore an older due date over a newer completion", {timeout:60000}, async t => {
  const path="cleaning/espresso", made=stamp+1000;
  const context=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:"reduce"});
  const [name,value]=staff.split("=");
  await context.addCookies([{name,value,url:server.base}]);
  try {
    const page=await context.newPage();
    await page.clock.setFixedTime(stamp);await serverTimeIs(page,stamp);
    await page.goto(server.base+"/?site=roastery#cleaning");
    await page.locator("#kList .xrow").getByRole("button",{name:"Done",exact:true}).click();
    const undo=page.locator("#toast").getByRole("button",{name:"Undo"});
    await undo.waitFor();
    const d=(await (await post("/api/db/get",{path})).json()).data;
    assert.equal(d.lastAt,stamp);
    const remote={at:made,by:"web:Test Owner",note:"Other shift"};
    await post("/api/db/update",{path,patch:{lastAt:made,lastBy:remote.by,lastSet:false,log:{$op:"prepend",items:[remote],key:"at",order:"desc",max:30}}});
    await undo.click();
    await t.waitFor(async()=>{
      const actual=(await (await post("/api/db/get",{path})).json()).data;
      assert.equal(actual.lastAt,made);
      assert.equal(actual.lastBy,remote.by);
      assert.deepEqual(actual.log,[remote]);
      assert.ok(!Object.hasOwn(actual,"taskIfLatest"));
    },{timeout:10000});
  }finally{await context.close()}
});

test("an older task completion replay keeps the newer employee credited",async()=>{
  const path="cleaning/late", old=stamp-1000;
  const recent={at:stamp,by:"web:Test Owner",note:"Latest"};
  const late={at:old,by:"web:Sam Patel",note:"Offline earlier"};
  await set(path,{name:"Fixture task",freq:"daily",lastAt:stamp,lastBy:recent.by,lastSet:true,log:[recent]});
  await post("/api/db/update",{path,patch:{
    lastAt:{$op:"max",value:old},lastBy:late.by,lastSet:false,taskIfNotNewer:old,
    log:{$op:"prepend",items:[late],key:"at",order:"desc",max:30},
  }},staff);
  const d=(await (await post("/api/db/get",{path})).json()).data;
  assert.equal(d.lastAt,stamp);
  assert.equal(d.lastBy,recent.by);
  assert.equal(d.lastSet,true);
  assert.deepEqual(d.log,[recent,late]);
  assert.ok(!Object.hasOwn(d,"taskIfNotNewer"));
});

const bulkScopes = {
  day:{foot:"#openFoot",card:"#openCard",path:"days/"+day,field:"opening",later:"#dayPrev"},
  week:{foot:"#wkFoot",card:"#wkCard",path:"weeks/2026-11-30",field:"items",later:"#wkPrev"},
};
async function bulkFixture(tab, width, run) {
  const cfg=bulkScopes[tab];
  const context=await browser.newContext({viewport:{width,height:900},reducedMotion:"reduce"});
  const [name,value]=staff.split("=");
  await context.addCookies([{name,value,url:server.base}]);
  const page=await context.newPage();
  await page.clock.setFixedTime(stamp);await serverTimeIs(page,stamp);
  try {
    await page.goto(server.base+"/?site=roastery#"+tab);
    await page.locator(cfg.foot+" button").first().waitFor({state:"attached"});
    const tick=page.locator(cfg.foot).getByRole("button",{name:/Tick all/});
    if(!(await tick.isVisible()))await page.locator(cfg.card+" > .sec").click();
    await run(page,tick,cfg,context);
  } finally {await context.close()}
}
const dbWriteURL=/\/api\/db\/(?:set|update)$/;
async function seedBulk(tab) {
  if(tab==="day")await set(bulkScopes.day.path,{date:day,opening:{items:{sink:false}}});
  else{
    await post("/api/db/update",{path:"settings/main",patch:{weekly:[{id:"filter",t:"Clean the filter"}]}});
    await set(bulkScopes.week.path,{week:"2026-11-30",items:{filter:false},signed:null});
  }
}

for(const [tab,width] of [["day",390],["week",1440]]) test(`Tick all on ${tab} does not offer success or Undo for a refused save`,{timeout:30000},async()=>{
  await seedBulk(tab);
  await bulkFixture(tab,width,async(page,tick,cfg)=>{
    const caught=Promise.withResolvers(),reply=Promise.withResolvers();
    await page.route(dbWriteURL,async route=>{
      if(route.request().postDataJSON().path!==cfg.path)return route.fallback();
      caught.resolve();await reply.promise;
      return route.fulfill({status:403,json:{code:"permission_denied",message:"These checks could not be saved."}});
    });
    try {
      await tick.click();await caught.promise;
      assert.equal(await page.locator("#toast").getByRole("button",{name:"Undo"}).isVisible(),false,
        "pending write cannot offer the Undo for a completed save");
      reply.resolve();
      await page.locator("#toast",{hasText:"These checks could not be saved."}).waitFor({timeout:5000});
      assert.equal(await page.locator("#toast").getByRole("button",{name:"Undo"}).count(),0);
      const d=(await (await post("/api/db/get",{path:cfg.path})).json()).data;
      assert.equal(tab==="day"?d.opening.items.sink:d.items.filter,false);
    } finally {reply.resolve()}
  });
});

for(const destination of ["date","site"]) test(`Tick all does not offer delayed success or Undo after changing ${destination}`,{timeout:30000},async t=>{
  await seedBulk("day");
  await bulkFixture("day",390,async(page,tick,cfg)=>{
    const caught=Promise.withResolvers(),reply=Promise.withResolvers();
    await page.route(dbWriteURL,async route=>{
      if(route.request().postDataJSON().path!==cfg.path)return route.fallback();
      caught.resolve();await reply.promise;await route.fallback();
    });
    try{
      await tick.click();await caught.promise;
      if(destination==="date"){
        await page.locator(cfg.later).click();
        await page.getByRole("heading",{name:"Yesterday",exact:true}).waitFor();
      }else{
        await page.getByRole("button",{name:"Site: Roastery. Change site"}).first().click();
        await page.locator('#siteList [data-site="cafe"]').click();
      }
      reply.resolve();
      await t.waitFor(async()=>{
        const d=(await(await post("/api/db/get",{path:cfg.path})).json()).data;
        assert.equal(d.opening.items.sink,true,"original shop and date received the edit");
      },{timeout:6000});
      await page.waitForFunction(()=>!Object.keys(localStorage).some(k=>k.startsWith("sfbb.queue.")&&localStorage[k]?.includes('"path":"days/2026-12-02"')));
      assert.equal(await page.locator("#toast").getByRole("button",{name:"Undo"}).isVisible(),false);
      assert.equal(await page.locator("#toast",{hasText:"All opening checks done"}).isVisible(),false);
    }finally{reply.resolve()}
  });
});

test("Tick all journals offline without claiming server success, and syncs after reconnect",{timeout:30000},async t=>{
  await seedBulk("week");
  await bulkFixture("week",390,async(page,tick,cfg)=>{
    const rejected=Promise.withResolvers();
    const unavailable=async route=>{
      if(route.request().postDataJSON().path!==cfg.path)return route.fallback();
      rejected.resolve();await route.abort("internetdisconnected");
    };
    await page.route(dbWriteURL,unavailable);
    try{
      await tick.click();await rejected.promise;
      await page.locator("#toast",{hasText:"Sync not yet confirmed."}).waitFor({timeout:8000});
      assert.equal(await page.locator("#toast").getByRole("button",{name:"Undo"}).count(),0);
      const d=(await(await post("/api/db/get",{path:cfg.path})).json()).data;
      assert.equal(d.items.filter,false,"the offline edit hasn't been sent");
      assert.ok(await page.evaluate(path=>Object.keys(localStorage).some(k=>k.startsWith("sfbb.queue.")&&localStorage[k]?.includes('"path":"'+path+'"')),cfg.path));
    }finally{await page.unroute(dbWriteURL,unavailable)}
    await page.evaluate(()=>dispatchEvent(new Event("online")));
    await t.waitFor(async()=>{
      const d=(await(await post("/api/db/get",{path:cfg.path})).json()).data;
      assert.equal(d.items.filter,true,"the original offline edit still syncs");
    },{timeout:12000});
  });
});

test("Tick all never offers Undo after saving against a newer checklist",{timeout:30000},async()=>{
  await post("/api/db/update",{path:"settings/main",patch:{opening:[{id:"sink",t:"Check the handwash station"},{id:"filter",t:"Clean the filter"}]}});
  await set(bulkScopes.day.path,{date:day,opening:{items:{sink:false,filter:false}}});
  await bulkFixture("day",1440,async(page,tick,cfg)=>{
    const caught=Promise.withResolvers(),reply=Promise.withResolvers();
    let n=0;
    await page.route(dbWriteURL,async route=>{
      if(route.request().postDataJSON().path!==cfg.path||n++)return route.fallback();
      caught.resolve();await reply.promise;await route.fallback();
    });
    try{
      await tick.click();await caught.promise;
      await post("/api/db/update",{path:cfg.path,patch:{opening:{items:{filter:true}}}});
      reply.resolve();
      await page.locator("#toast",{hasText:"All opening checks done"}).waitFor({timeout:5000});
      assert.equal(await page.locator("#toast").getByRole("button",{name:"Undo"}).count(),0);
      const d=(await(await post("/api/db/get",{path:cfg.path})).json()).data;
      assert.deepEqual(d.opening.items,{sink:true,filter:true});
      assert.ok(n>=2,"validly merged with the other staff member's earlier check");
    }finally{reply.resolve()}
  });
});

test("Tick all Undo will not clear a check after another member updates the accepted version",{timeout:30000},async t=>{
  await set(bulkScopes.day.path,{date:day,opening:{items:{sink:false,filter:true}}});
  await bulkFixture("day",1440,async(page,tick,cfg)=>{
    await tick.click();
    const undo=page.locator("#toast").getByRole("button",{name:"Undo"});
    await undo.waitFor({timeout:6000});
    const edited=await post("/api/db/update",{path:cfg.path,patch:{opening:{items:{filter:false}}}});
    const after=await edited.json();
    await undo.click();
    await page.locator("#toast",{hasText:"wasn't saved"}).waitFor({timeout:6000});
    await t.waitFor(async()=>{
      const result=(await(await post("/api/db/get",{path:cfg.path})).json());
      assert.deepEqual(result.data.opening.items,{sink:true,filter:false});
      assert.equal(result.ver,after.ver,"rejected Undo didn't add a write");
    },{timeout:6000});
  });
});

test("a confirmed Tick all can undo only checks it newly ticked",{timeout:30000},async t=>{
  await post("/api/db/update",{path:"settings/main",patch:{opening:[{id:"sink",t:"Check the handwash station"},{id:"filter",t:"Clean the filter"}]}});
  await set(bulkScopes.day.path,{date:day,opening:{items:{sink:false,filter:true}}});
  await bulkFixture("day",390,async(page,tick,cfg)=>{
    await tick.click();
    const undo=page.locator("#toast").getByRole("button",{name:"Undo"});
    await undo.waitFor({timeout:6000});
    const before=(await(await post("/api/db/get",{path:cfg.path})).json()).data;
    assert.deepEqual(before.opening.items,{sink:true,filter:true});
    await undo.click();
    await t.waitFor(async()=>{
      const after=(await(await post("/api/db/get",{path:cfg.path})).json()).data;
      assert.deepEqual(after.opening.items,{sink:false,filter:true});
      assert.equal(after.opening.allDone,null);
    },{timeout:6000});
  });
});

test("a held Tick all reports local status within a bounded wait, without Undo",{timeout:30000},async t=>{
  await seedBulk("week");
  await bulkFixture("week",1440,async(page,tick,cfg)=>{
    const caught=Promise.withResolvers(),reply=Promise.withResolvers();
    await page.route(dbWriteURL,async route=>{
      if(route.request().postDataJSON().path!==cfg.path)return route.fallback();
      caught.resolve();await reply.promise;await route.fallback();
    });
    try{
      await tick.click();await caught.promise;
      await page.locator("#toast",{hasText:"Sync not yet confirmed."}).waitFor({timeout:8000});
      assert.equal(await page.locator("#toast").getByRole("button",{name:"Undo"}).count(),0);
      reply.resolve();
      await t.waitFor(async()=>{
        const after=(await(await post("/api/db/get",{path:cfg.path})).json()).data;
        assert.equal(after.items.filter,true);
      },{timeout:6000});
      assert.equal(await page.locator("#toast").getByRole("button",{name:"Undo"}).count(),0);
    }finally{reply.resolve()}
  });
});

test("a storage-blocked Tick all does not say it will survive closing the page",{timeout:30000},async()=>{
  await seedBulk("day");
  await bulkFixture("day",390,async(page,tick,cfg)=>{
    await page.evaluate(()=>{
      const set=Storage.prototype.setItem;
      Storage.prototype.setItem=function(key,value){
        if(key.startsWith("sfbb.queue."))throw new DOMException("Storage blocked","QuotaExceededError");
        return set.call(this,key,value);
      };
    });
    await page.route(dbWriteURL,route=>route.request().postDataJSON().path===cfg.path
      ? route.abort("internetdisconnected") : route.fallback());
    await tick.click();
    const warning=page.locator("#toast",{hasText:"Keep this page open."});
    await warning.waitFor({timeout:8000});
    assert.equal(await warning.getByRole("button",{name:"Undo"}).count(),0);
    assert.equal(await page.evaluate(path=>Object.keys(localStorage).some(k=>k.startsWith("sfbb.queue.")&&localStorage[k]?.includes('"path":"'+path+'"')),cfg.path),false);
  });
});

test("explicit Tick all still ticks every check after a concurrent untick before retry",{timeout:30000},async()=>{
  await post("/api/db/update",{path:"settings/main",patch:{opening:[{id:"sink",t:"Check the handwash station"},{id:"filter",t:"Clean the filter"}]}});
  await set(bulkScopes.day.path,{date:day,opening:{items:{sink:false,filter:true}}});
  await bulkFixture("day",1440,async(page,tick,cfg)=>{
    const caught=Promise.withResolvers(),reply=Promise.withResolvers();
    let n=0;
    await page.route(dbWriteURL,async route=>{
      if(route.request().postDataJSON().path!==cfg.path||n++)return route.fallback();
      caught.resolve();await reply.promise;await route.fallback();
    });
    try{
      await tick.click();await caught.promise;
      await post("/api/db/update",{path:cfg.path,patch:{opening:{items:{filter:false}}}});
      reply.resolve();
      await page.locator("#toast",{hasText:"All opening checks done"}).waitFor({timeout:6000});
      assert.equal(await page.locator("#toast").getByRole("button",{name:"Undo"}).count(),0);
      const d=(await(await post("/api/db/get",{path:cfg.path})).json()).data;
      assert.deepEqual(d.opening.items,{sink:true,filter:true});
      assert.ok(d.opening.allDone,"the completion stamp still matches every check");
      assert.ok(n>=2,"retried against the intervening untick");
    }finally{reply.resolve()}
  });
});

test("Tick all refuses Undo based on rendered checklist bits older than a known conflict", {timeout:30000}, async()=>{
  await set(bulkScopes.day.path,{date:day,opening:{items:{sink:false}},closing:{items:{bins:false}}});
  await bulkFixture("day",1440,async(page,tick,cfg)=>{
    await page.route("**/api/db/poll",route=>route.fulfill({json:{seq:1,results:{}}}));
    await tick.click();
    const undo=page.locator("#toast").getByRole("button",{name:"Undo"});
    await undo.waitFor({timeout:6000});
    // Another operator ticks the closing item; a slow poll has not delivered that update.
    await post("/api/db/update",{path:cfg.path,patch:{closing:{items:{bins:true}}}});
    await undo.click();
    await page.locator("#toast",{hasText:"wasn't saved"}).waitFor({timeout:6000});
    const close=page.locator("#closeFoot").getByRole("button",{name:/Tick all/});
    if(!(await close.isVisible()))await page.locator("#closeCard > .sec").click();
    await close.click();
    await page.locator("#toast",{hasText:"All closing checks done"}).waitFor({timeout:6000});
    assert.equal(await undo.count(),0,"before allowing Undo, establish displayed state really reflects the accepted base revision");
  });
});

for(const width of [390,1440]) test(`History keeps the selected exception through a live update at ${width}px`,{timeout:30000},async()=>{
  const old=width===390?"2026-11-28":"2026-11-27", path="days/"+old, at=Date.parse(old+"T08:00:00Z");
  const dateLabel=width===390?"Sat.*28 Nov":"Fri.*27 Nov";
  const temps={f1:{am:{v:12,at,by:"web:Test Owner"}},f2:{am:{v:null,at,was:{v:-10,at:at-1000}}}};
  await set(path,{date:old,temps,problems:{text:"Door seal loose"}});
  const context=await browser.newContext({viewport:{width,height:844},reducedMotion:"reduce"});
  const [name,value]=owner.split("=");
  await context.addCookies([{name,value,url:server.base}]);
  try{
    const page=await context.newPage();
    await page.clock.setFixedTime(stamp);await serverTimeIs(page,stamp);
    await page.goto(server.base+"/?site=roastery");
    if(width===390){
      await page.locator('#tabbar [data-diary-nav="more"]').click();
      await page.locator('#moreHub [data-diary-nav="history"]').click();
    }else await page.locator('#snav [data-diary-nav="history"]').click();
    const exceptions=page.locator("#excList");
    const issue=exceptions.getByRole("button",{name:/Door seal loose/});
    await issue.focus();
    await exceptions.getByRole("button",{name:new RegExp("Counter fridge read 12°C.*"+dateLabel)}).waitFor();
    assert.equal(await exceptions.getByRole("button",{name:new RegExp("Prep freezer read.*"+dateLabel)}).count(),0);
    await post("/api/db/update",{path,patch:{problems:{text:"Door seal replaced"}}});
    const updated=exceptions.getByRole("button",{name:/Door seal replaced/});
    await updated.waitFor({timeout:8000});
    assert.equal(await updated.evaluate(button=>button===document.activeElement),true,
      "the edited exception retains focus even with other exceptions on the same date");

    await post("/api/db/update",{path,patch:{problems:{text:""}}});
    await updated.waitFor({state:"detached",timeout:8000});
    const dayButton=page.locator("#strip").getByRole("button",{name:new RegExp(dateLabel)});
    assert.equal(await dayButton.evaluate(button=>button===document.activeElement),true,
      "when a focused exception disappears, focus moves to that date");
    await page.keyboard.press("Enter");
    await page.getByRole("heading",{name:"Diary",exact:true}).waitFor();
    assert.equal(await page.locator("#dayDate").inputValue(),old);
  }finally{await context.close()}
});

test("a restored Maintenance report shows its sync status without disturbing a new draft", {timeout:30000}, async()=>{
  const context=await browser.newContext({viewport:{width:390,height:844},reducedMotion:"reduce"});
  const [name,value]=staff.split("=");
  await context.addCookies([{name,value,url:server.base}]);
  const title="Service the fixture grinder", draft="Check the fixture fridge";
  const busyReply=Promise.withResolvers();
  try{
    let path;
    const writeURL="**/api/db/set";
    const url=server.base+"/?site=roastery#maintenance";
    const initial=await context.newPage();
    await initial.route(writeURL,route=>{
      const body=route.request().postDataJSON();
      if(body.data?.title!==title)return route.continue();
      path=body.path;
      return route.fulfill({status:503,json:{code:"unavailable"}});
    });
    await initial.goto(url);
    await initial.getByRole("button",{name:"Report a job"}).click();
    await initial.getByLabel("What needs doing").fill(title);
    let unavailableReplies=0;
    await Promise.all([
      initial.waitForResponse(response=>response.status()===503&&response.url().endsWith("/api/db/set")&&
        response.request().postDataJSON().data?.title===title&&++unavailableReplies===2,{timeout:6000}),
      initial.getByRole("button",{name:"Save job"}).click(),
    ]);
    await initial.locator("#conn",{hasText:"1 change waiting"}).waitFor({timeout:6000});
    await initial.close();

    const page=await context.newPage();
    let busy=true;
    await page.route(writeURL,async route=>{
      if(!busy||route.request().postDataJSON().path!==path)return route.continue();
      busy=false;
      await busyReply.promise;
      return route.fulfill({status:429,json:{code:"rate_limited",message:"Try again later."}});
    });
    await page.goto(url);
    await page.locator("#mList .xmain",{hasText:title}).waitFor({timeout:6000});
    const banner=page.locator("#conn"),status=page.getByRole("status").and(page.locator("#connStatus"));
    await banner.filter({hasText:"Saving 1 change…"}).waitFor({timeout:4000});
    assert.equal(await status.textContent(),"Saving 1 change…");
    assert.equal((await(await post("/api/db/get",{path})).json()).exists,false);

    await page.getByRole("button",{name:"Report a job"}).click();
    const draftTitle=page.getByLabel("What needs doing");
    await draftTitle.fill(draft);
    await draftTitle.evaluate(input=>input.setSelectionRange(2,9,"backward"));
    busyReply.resolve();
    await banner.filter({hasText:"Sync delayed · 1 change waiting"}).waitFor({timeout:4000});
    assert.equal(await status.textContent(),"Sync delayed · 1 change waiting");
    await page.evaluate(()=>dispatchEvent(new Event("online")));
    await page.locator("#conn[hidden]").waitFor({state:"attached",timeout:8000});
    assert.equal(await status.textContent(),"");
    assert.equal((await(await post("/api/db/get",{path})).json()).data.title,title);
    assert.equal(await page.locator("#toast",{hasText:"Back online"}).isVisible(),false);
    assert.deepEqual(await draftTitle.evaluate(input=>[
      input.value,input.selectionStart,input.selectionEnd,input.selectionDirection,document.activeElement===input,
    ]),[draft,2,9,"backward",true]);
  }finally{busyReply.resolve();await context.close()}
});
