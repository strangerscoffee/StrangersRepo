import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { after, before, test } from "node:test";
import { SETUP_CODE, startServer } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let server, browser, cookie;
async function post(endpoint, data) {
  const response=await fetch(server.base+endpoint,{method:"POST",headers:{"content-type":"application/json",cookie:cookie||""},body:JSON.stringify(data)});
  assert.ok(response.ok,await response.clone().text());
  return response;
}
before(async()=>{
  server=await startServer({vars:{COOKIE_DOMAIN:""}});
  browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
  cookie=(await post("/api/auth/setup",{code:SETUP_CODE,name:"Fixture Owner",username:"fixture.owner",password:"fixture-test-password"}))
    .headers.getSetCookie().find(value=>value.startsWith("sfbb_session=")).split(";")[0];
});
after(async()=>{await browser?.close();await server?.stop()});

for(const width of [390,1440])test("Prove it saves once and keeps a newer draft at "+width+"px",{timeout:60000},async t=>{
  const context=await browser.newContext({viewport:{width,height:850},reducedMotion:"reduce"});
  t.after(()=>context.close());
  await context.addCookies([{name:"sfbb_session",value:cookie.slice("sfbb_session=".length),url:server.base}]);
  const page=await context.newPage(), held=Promise.withResolvers(), resume=Promise.withResolvers(), writes=[];
  await page.route("**/api/db/set",async route=>{
    const body=route.request().postDataJSON();
    if(!/(?:^|\/)proveit\//.test(body.path))return route.continue();
    const first=writes.length===0;
    writes.push(body);
    if(first){held.resolve();await resume.promise}
    await route.continue();
  });
  await page.goto(server.base+"/#prove");
  await page.locator('[data-panel="prove"][aria-busy="false"]').waitFor();
  const first="Fixture submitted "+width,next="Fixture newer draft "+width;
  await page.locator("#pFood").fill(first);
  await page.locator("#pReading").fill("80");
  await page.locator("#pSave").click();
  try{
    await held.promise;
    await page.locator("#pSave").evaluate(button=>button.click());
    await page.locator("#pFood").fill(next);
    await page.locator("#pReading").fill("83");
    await page.locator("#pAction").fill("Keep this newer note");
  }finally{resume.resolve()}
  await page.locator("#pList .xrow",{hasText:first}).first().waitFor();
  await page.locator("#toast").filter({hasText:"Saved: "+first}).waitFor();
  if(process.env.PROVE_EVIDENCE){
    await mkdir(process.env.PROVE_EVIDENCE,{recursive:true});
    await page.locator("#pFormPanel").screenshot({path:`${process.env.PROVE_EVIDENCE}/prove-${width}.png`,animations:"disabled"});
  }
  assert.equal(await page.locator("#pFood").inputValue(),next,"the first response must not clear newer form inputs");
  assert.equal(await page.locator("#pReading").inputValue(),"83");
  assert.equal(await page.locator("#pAction").inputValue(),"Keep this newer note");
  assert.equal(writes.length,1,"repeat click must not save another record");
  assert.equal(writes[0].data.food,first);
  await page.locator("#toast button",{hasText:"Undo"}).click();
  await page.locator("#pList .xrow",{hasText:first}).waitFor({state:"detached"});
  assert.equal(await page.locator("#pFood").inputValue(),next,"Undo must not clear the draft");
  await page.locator("#pSave").click();
  await page.locator("#pList .xrow",{hasText:next}).waitFor();
  await page.locator("#toast").filter({hasText:"Saved: "+next}).waitFor();
  assert.equal(await page.locator("#pFood").inputValue(),"","an unchanged successful draft still clears");
  assert.equal(writes.length,2);
  assert.equal(writes[1].data.action,"Keep this newer note");
});

for(const scenario of ["switch","return","refusal"])test("Prove it keeps the current site visit after a held "+scenario,{timeout:60000},async t=>{
  const context=await browser.newContext({viewport:{width:390,height:850},reducedMotion:"reduce"});
  t.after(()=>context.close());
  await context.addCookies([{name:"sfbb_session",value:cookie.slice("sfbb_session=".length),url:server.base}]);
  const page=await context.newPage(), held=Promise.withResolvers(),resume=Promise.withResolvers();
  await page.route("**/api/db/set",async route=>{
    const body=route.request().postDataJSON();
    if(!/(?:^|\/)proveit\//.test(body.path))return route.continue();
    held.resolve(body);await resume.promise;
    if(scenario==="refusal")await route.fulfill({status:409,json:{code:"conflict",message:"Fixture stale roastery refusal"}});
    else await route.continue();
  });
  await page.goto(server.base+"/#prove");
  await page.locator('[data-panel="prove"][aria-busy="false"]').waitFor();
  await page.locator("#pFood").fill("Fixture roastery reading");
  await page.locator("#pReading").fill("80");
  await page.locator("#pSave").click();
  const write=await held.promise;
  const replied=page.waitForResponse(r=>r.url().endsWith("/api/db/set")&&r.request().postDataJSON().path===write.path);
  const draft=scenario==="return"?"Fixture returned roastery draft":"Fixture cafe draft";
  try{
    await page.locator("[data-sitebtn]:visible").click();
    await page.locator('#siteList [data-site="cafe"]').click();
    await page.locator('[data-panel="prove"][aria-busy="false"]').waitFor();
    if(scenario==="return"){
      await page.locator("[data-sitebtn]:visible").click();
      await page.locator('#siteList [data-site="roastery"]').click();
      await page.locator('[data-panel="prove"][aria-busy="false"]').waitFor();
    }
    await page.locator("#pFood").fill(draft);
    await page.locator("#pReading").fill("82");
    assert.match(write.path,/^proveit\//);
  }finally{resume.resolve()}
  await replied;
  await page.waitForFunction(()=>document.getElementById("pSave").textContent==="Save record");
  assert.equal(await page.locator("#pFood").inputValue(),draft);
  assert.equal(await page.locator("#pReading").inputValue(),"82");
  assert.equal(await page.locator("#toast button",{hasText:"Undo"}).isVisible(),false);
  assert.equal(await page.locator("#toast",{hasText:"Fixture stale roastery refusal"}).isVisible(),false);
  const origin=await (await post("/api/db/get",{path:write.path})).json();
  if(scenario==="refusal")assert.equal(origin.exists,false);
  else assert.equal(origin.data.food,"Fixture roastery reading");
  assert.equal((await (await post("/api/db/get",{path:"sites/cafe/"+write.path})).json()).exists,false);
});

test("a refused Prove it write keeps its draft and can be retried",{timeout:60000},async t=>{
  const context=await browser.newContext({viewport:{width:390,height:850},reducedMotion:"reduce"});
  t.after(()=>context.close());
  await context.addCookies([{name:"sfbb_session",value:cookie.slice("sfbb_session=".length),url:server.base}]);
  const page=await context.newPage();
  let attempts=0;
  await page.route("**/api/db/set",route=>{
    if(!/(?:^|\/)proveit\//.test(route.request().postDataJSON().path))return route.continue();
    if(++attempts===1)return route.fulfill({status:409,json:{code:"conflict",message:"Fixture save refused"}});
    return route.continue();
  });
  await page.goto(server.base+"/#prove");
  await page.locator('[data-panel="prove"][aria-busy="false"]').waitFor();
  await page.locator("#pFood").fill("Fixture retry reading");
  await page.locator("#pReading").fill("80");
  await page.locator("#pSave").click();
  await page.locator("#toast").filter({hasText:"Fixture save refused"}).waitFor();
  assert.equal(await page.locator("#pFood").inputValue(),"Fixture retry reading");
  assert.equal(await page.locator("#pReading").inputValue(),"80");
  await page.locator("#pSave").click();
  await page.locator("#pList .xrow",{hasText:"Fixture retry reading"}).waitFor();
  assert.equal(attempts,2);
});

for(const [method,invalid,corrected] of [["Other check","unreadable",""],["Cooling – minutes to below 8°C","-5","22"]]){
  test(`Prove it keeps an invalid ${method} reading out of the log`,{timeout:30000},async t=>{
    const context=await browser.newContext({viewport:{width:390,height:844}});
    t.after(()=>context.close());
    await context.addCookies([{name:"sfbb_session",value:cookie.slice("sfbb_session=".length),url:server.base}]);
    const page=await context.newPage(),writes=[];
    page.on('request',request=>{if(request.url().endsWith('/api/db/set')&&request.postDataJSON()?.path.startsWith('proveit/'))writes.push(request.postDataJSON().data)});
    await page.goto(server.base+'/#prove');
    await page.getByRole('radio',{name:method,exact:true}).click();
    const name=method+' input check';
    const reading=page.locator('#pReading');
    await page.locator('#pFood').fill(name);
    await reading.fill(invalid);
    assert.equal(await page.locator('#pResult').isVisible(),false,'an invalid reading must not earn a pass');
    await page.locator('#pSave').click();
    assert.equal(await reading.evaluate(node=>node===document.activeElement),true);
    assert.ok(await page.locator('#pMsg').innerText());
    assert.equal(await reading.inputValue(),invalid);
    assert.equal(writes.length,0);
    await reading.fill(corrected);
    await page.locator('#pSave').click();
    await page.locator('#pList .xrow',{hasText:name}).waitFor();
    assert.equal(writes.length,1);
    assert.equal(writes[0].reading,corrected===''?null:Number(corrected));
    assert.equal(writes[0].pass,true);
  });
}

test('a Prove it draft belongs to the site where it was entered',{timeout:30000},async t=>{
  const context=await browser.newContext({viewport:{width:390,height:844}});
  t.after(()=>context.close());
  await context.addCookies([{name:'sfbb_session',value:cookie.slice('sfbb_session='.length),url:server.base}]);
  const page=await context.newPage();
  await page.goto(server.base+'/?site=roastery#prove');
  await page.getByRole('radio',{name:'Other check'}).click();
  const defaultDate=await page.locator('#pDate').inputValue();
  await page.locator('#pFood').fill('Roastery equipment only');
  await page.locator('#pReading').fill('49');
  await page.locator('#pManual').selectOption('fail');
  await page.locator('#pAction').fill('Roastery follow-up');
  await page.locator('#pDate').fill('2025-06-01');
  await page.locator('[data-sitebtn]:visible').click();
  await page.locator('#siteList [data-site="cafe"]').click();
  await page.locator('[data-panel="prove"][aria-busy="false"]').waitFor();
  for(const id of ['#pFood','#pReading','#pAction']) assert.equal(await page.locator(id).inputValue(),'');
  assert.equal(await page.locator('#pManual').inputValue(),'pass');
  assert.equal(await page.locator('#pDate').inputValue(),defaultDate);
  assert.equal(await page.locator('#pResult').isVisible(),false);
  await page.locator('#pSave').click();
  assert.equal((await(await post('/api/db/query',{path:'sites/cafe/proveit'})).json()).docs.length,0);
});

test("A delayed Prove it deletion never offers Undo at a different site", { timeout: 60000 }, async t => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  t.after(() => context.close());
  await context.addCookies([{ name: "sfbb_session", value: cookie.split("=")[1], url: server.base }]);
  const page = await context.newPage(), held = Promise.withResolvers(), resume = Promise.withResolvers();
  await page.goto(server.base + "/#prove");
  await page.locator("#pFood").fill("Delayed deletion");
  await page.locator("#pReading").fill("82");
  await page.locator("#pSave").click();
  const row = page.locator("#pList .xrow", { hasText: "Delayed deletion" });
  await row.locator(".xmain").click();
  await page.route("**/api/db/delete", async route => { held.resolve(); await resume.promise; await route.continue(); });
  const remove = row.locator(".danger");
  await remove.click();
  await remove.click();
  try {
    await held.promise;
    await page.locator("[data-sitebtn]:visible").click();
    await page.locator('#siteList [data-site="cafe"]').click();
    await page.locator('[data-panel="prove"][aria-busy="false"]').waitFor();
    const reply = page.waitForResponse("**/api/db/delete");
    resume.resolve();
    await (await reply).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator("#toast button", { hasText: "Undo" }).isVisible(), false);
  } finally { resume.resolve(); }
});
