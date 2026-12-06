import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { startServer, SETUP_CODE } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

for (const {width,revisit} of [{width:390},{width:1440},{width:390,revisit:true}]) test('Fire checklist setup stays with its original site at '+width+'px'+(revisit?' on a round trip':''), {timeout:90000}, async t => {
  const server=await startServer({vars:{COOKIE_DOMAIN:''}});
  let browser;
  t.after(async()=>{await browser?.close();await server.stop()});
  const auth=await fetch(server.base+'/api/auth/setup',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'Fixture Owner',username:'fixture.owner',password:'fixture-test-password',code:SETUP_CODE}),
  });
  assert.equal(auth.status,200);
  const [name,value]=auth.headers.getSetCookie().find(v=>v.startsWith('sfbb_session=')).split(';')[0].split('=');
  browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
  const context=await browser.newContext({viewport:{width,height:850},reducedMotion:'reduce'});
  await context.addCookies([{name,value,url:server.base}]);
  const page=await context.newPage();
  const held=Promise.withResolvers(), resume=Promise.withResolvers();
  const writes=[];
  const isFire=body=>/^(?:sites\/[^/]+\/)?fire\//.test(body.path);
  await page.route('**/api/db/set', async route=>{
    const body=route.request().postDataJSON();
    if(!isFire(body))return route.continue();
    writes.push(body);
    if(writes.length===1){held.resolve();await resume.promise}
    await route.continue();
  });
  const open=async site=>{
    await page.locator('[data-sitebtn]:visible').click();
    await page.locator('#siteList [data-site="'+site+'"]').click();
    await page.locator('[data-panel="fire"][aria-busy="false"]').waitFor();
    await page.locator('[data-sitebtn]:visible',{hasText:site==='cafe'?'Cafe':'Roastery'}).waitFor();
  };
  await page.goto(server.base+'/?site=roastery#fire');
  await page.locator('[data-panel="fire"][aria-busy="false"]').waitFor();
  const add=page.getByRole('button',{name:'Add the usual fire safety checks'});
  const panel=page.locator('#fList');
  await add.click();
  let finished;
  try{
    await held.promise;
    await open('cafe');
    if(revisit){
      assert.equal(await add.isEnabled(),true,'a different site may start its own setup');
      await open('roastery');
      assert.equal(await add.isDisabled(),true,'returning during a write cannot start the same checklist twice');
      await add.evaluate(button=>button.click());
      await open('cafe');
    }
    finished=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/db/set' &&
      r.request().postDataJSON()?.data?.name==='Staff fire training');
  }finally{resume.resolve()}
  const last=await finished;
  assert.ok(last.ok());
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  if(process.env.FIRE_EVIDENCE&&!revisit){
    await mkdir(process.env.FIRE_EVIDENCE,{recursive:true});
    // Wait until the incorrect Cafe snapshot updates, if this is the baseline.
    if(writes.some(w=>w.path.startsWith('sites/cafe/')))await panel.getByText('Staff fire training',{exact:true}).waitFor();
    await page.screenshot({path:`${process.env.FIRE_EVIDENCE}/fire-${width}.png`,animations:'disabled'});
  }
  assert.equal(writes.length,10);
  assert.ok(writes.every(w=>w.path.startsWith('fire/')&&w.data.sites.length===1&&w.data.sites[0]==='roastery'),
    'all ten checklist entries must be written for the originally chosen Roastery');
  assert.equal(await add.isVisible(),true,'Cafe must still offer its own setup');
  assert.doesNotMatch(await page.locator('#toast').textContent(),/Added 10 fire safety checks/,'success must not appear over Cafe');
  await open('roastery');
  await panel.getByText('Staff fire training',{exact:true}).waitFor();
  assert.equal(await panel.locator('.xrow').count(),10);
});
