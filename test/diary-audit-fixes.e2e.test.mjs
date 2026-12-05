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
