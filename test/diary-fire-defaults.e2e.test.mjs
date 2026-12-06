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

async function fireResumeFixture(t,width,{writeLimit}={}){
  const server=await startServer({writeLimit,vars:{COOKIE_DOMAIN:''}});
  let browser;
  t.after(async()=>{await browser?.close();await server.stop()});
  const auth=await fetch(server.base+'/api/auth/setup',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'Fixture Owner',username:'fixture.owner',password:'fixture-test-password',code:SETUP_CODE}),
  });
  assert.equal(auth.status,200);
  const cookie=auth.headers.getSetCookie().find(v=>v.startsWith('sfbb_session=')).split(';')[0];
  const [name,value]=cookie.split('=');
  browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
  const context=await browser.newContext({viewport:{width,height:850},reducedMotion:'reduce'});
  await context.addCookies([{name,value,url:server.base}]);
  const page=await context.newPage();
  const panel=page.locator('#fList'),rows=panel.locator('.xrow');
  const add=page.getByRole('button',{name:'Add the usual fire safety checks'});
  const resume=page.getByRole('button',{name:'Resume fire safety setup'});
  const ready=()=>page.locator('[data-panel="fire"][aria-busy="false"]').waitFor();
  const open=async site=>{
    await page.locator('[data-sitebtn]:visible').click();
    await page.locator('#siteList [data-site="'+site+'"]').click();
    await ready();
    await page.locator('[data-sitebtn]:visible',{hasText:site==='cafe'?'Cafe':'Roastery'}).waitFor();
  };
  const db=async (op,body)=>{
    const response=await fetch(server.base+'/api/db/'+op,{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.ok(response.ok,JSON.stringify(await response.clone().json()));
    return response.json();
  };
  await page.goto(server.base+'/?site=roastery#fire');await ready();
  return {page,panel,rows,add,resume,ready,open,db,server};
}

const isFireWrite=body=>/^(?:sites\/[^/]+\/)?fire\//.test(body.path);
for(const width of [390,1440]) test('Resuming a refused fire checklist adds only the remaining checks at '+width+'px',{timeout:90000},async t=>{
  const {page,panel,rows,add,resume,open,db}=await fireResumeFixture(t,width);
  const writes=[],held=Promise.withResolvers(),release=Promise.withResolvers();
  await page.route('**/api/db/set',async route=>{
    const body=route.request().postDataJSON();
    if(!isFireWrite(body))return route.continue();
    writes.push(body);
    if(writes.length===3)return route.fulfill({status:429,json:{code:'rate_limited',message:'Too many changes in a short time. Wait a few minutes and try again.'}});
    if(writes.length===4){held.resolve();await release.promise}
    await route.continue();
  });
  await add.click();
  await page.locator('#toast').filter({hasText:'Wait a few minutes'}).waitFor({timeout:7000});
  await rows.nth(1).waitFor({timeout:7000});
  assert.equal(await rows.count(),2);
  assert.equal(writes.length,3,'no automatic retry or sends after refusal');
  if(process.env.FIRE_RESUME_EVIDENCE){
    await mkdir(process.env.FIRE_RESUME_EVIDENCE,{recursive:true});
    await page.screenshot({path:`${process.env.FIRE_RESUME_EVIDENCE}/fire-resume-${width}.png`,animations:'disabled'});
  }
  await resume.waitFor({timeout:2500});
  await open('cafe');
  assert.equal(await resume.isVisible(),false,'the other site must not inherit recovery');
  assert.equal(await add.isEnabled(),true);
  await open('roastery');
  await resume.waitFor();
  // This check is already present by the time the resume request reads, even if the visible subscription is stale.
  await db('set',{path:'fire/manual',data:{name:'  emergency   lighting TEST  ',how:'Fixture authored separately',freq:'monthly',createdAt:Date.now(),sites:['roastery']}});
  await db('delete',{path:writes[0].path});
  const completed=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/db/set'&&response.request().postDataJSON()?.data?.name==='Staff fire training');
  await resume.click();
  try{
    await held.promise;
    await resume.evaluate(button=>button.click());
    await open('cafe');
  }finally{release.resolve()}
  await completed;
  await open('roastery');
  await panel.getByText('Staff fire training',{exact:true}).waitFor();
  assert.equal(await resume.isVisible(),false);
  const saved=(await db('query',{path:'fire'})).docs;
  assert.equal(saved.length,9,'keep the intentional deletion and the independently added check');
  assert.ok(saved.some(row=>row.id==='manual'&&row.data.how==='Fixture authored separately'));
  assert.equal(writes.filter(row=>row.data.name==='Emergency lighting test').length,1,'the only attempt for this name was refused before writing');
  assert.equal(writes.filter(row=>row.data.name==='Fire alarm test').length,1,'do not re-add a starter item since removed');
  assert.ok(writes.every(row=>row.path.startsWith('fire/')&&row.data.sites[0]==='roastery'));
  assert.equal(await rows.count(),9);
});

test('The Worker rate limit leaves two saved fire checks and offers a scoped resume',{timeout:90000},async t=>{
  const {page,rows,add,resume,db}=await fireResumeFixture(t,390,{writeLimit:2});
  const refused=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/db/set'&&response.status()===429);
  await add.click();
  const rejection=await refused;
  assert.equal((await rejection.json()).code,'rate_limited');
  await resume.waitFor({timeout:3500});
  await rows.nth(1).waitFor();
  assert.equal((await db('query',{path:'fire'})).docs.length,2);
});

for(const scenario of ['manual list','ambiguous response','unstructured 429','first refusal']) test('Fire starter resume is not offered after '+scenario,{timeout:90000},async t=>{
  const {page,rows,add,resume,db}=await fireResumeFixture(t,390);
  if(scenario==='manual list'){
    await db('set',{path:'fire/manual',data:{name:'Fixture handmade check',freq:'monthly',createdAt:Date.now(),sites:['roastery']}});
    await rows.first().waitFor();
  }else{
    const stopAt=scenario==='first refusal'?1:3;
    let writes=0;
    await page.route('**/api/db/set',async route=>{
      const body=route.request().postDataJSON();
      if(!isFireWrite(body)||++writes!==stopAt)return route.continue();
      if(scenario==='ambiguous response'){
        const saved=await route.fetch();
        assert.ok(saved.ok());
        return route.fulfill({status:500,json:{code:'rate_limited',message:'Fixture response unavailable'}});
      }
      if(scenario==='unstructured 429')return route.fulfill({status:429,contentType:'text/plain',body:'Wait'});
      return route.fulfill({status:429,json:{code:'rate_limited',message:'Fixture first refusal'}});
    });
    await add.click();
    await page.locator('#toast:not([hidden])').waitFor({timeout:7000});
    if(scenario==='ambiguous response')await rows.nth(2).waitFor();
    if(scenario==='unstructured 429')await rows.nth(1).waitFor();
  }
  assert.equal(await resume.count(),0);
});

test('Fire resume stops on another refusal and drops recovery after an unconfirmed resumed write',{timeout:90000},async t=>{
  const {page,rows,add,resume,db}=await fireResumeFixture(t,390);
  const attempts=[];
  await page.route('**/api/db/set',async route=>{
    const body=route.request().postDataJSON();
    if(!isFireWrite(body))return route.continue();
    attempts.push(body);
    if(attempts.length===3||attempts.length===5)
      return route.fulfill({status:429,json:{code:'rate_limited',message:'Fixture limit refused this write'}});
    if(attempts.length===6){
      const saved=await route.fetch();
      assert.ok(saved.ok());
      // The caller cannot tell whether a real gateway timeout saved the write.
      return route.fulfill({status:504,body:'Fixture disconnected'});
    }
    await route.continue();
  });
  await add.click();
  await resume.waitFor({timeout:3500});
  assert.equal(attempts.length,3);
  const secondRefusal=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/db/set'&&response.status()===429);
  await resume.click();
  await secondRefusal;
  await resume.waitFor({timeout:3500});
  assert.equal(attempts.length,5);
  assert.equal(attempts[3].data.name,attempts[2].data.name);
  await db('delete',{path:attempts[3].path});
  await resume.click();
  await page.locator('#toast:not([hidden])').filter({hasText:'Check your connection'}).waitFor({timeout:3500});
  await resume.waitFor({state:'detached',timeout:3500});
  assert.equal(attempts.length,6,'the ambiguous response did not enter the ordinary offline queue');
  assert.equal(attempts[5].data.name,attempts[4].data.name,'start at the most recent refusal, not the first pause');
  const saved=(await db('query',{path:'fire'})).docs;
  assert.equal(saved.length,3);
  assert.ok(saved.some(row=>row.data.name===attempts[5].data.name));
  assert.ok(!saved.some(row=>row.data.name===attempts[3].data.name));
  await rows.nth(2).waitFor();
});

test('Changing sites while a fire resume reads names does not start writes for the abandoned visit',{timeout:90000},async t=>{
  const {page,add,resume,open}=await fireResumeFixture(t,390);
  const hit=Promise.withResolvers(),release=Promise.withResolvers();
  let held=false,writes=0;
  await page.route('**/api/db/set',async route=>{
    if(!isFireWrite(route.request().postDataJSON()))return route.continue();
    if(++writes===3)return route.fulfill({status:429,json:{code:'rate_limited',message:'Fixture limit refused this write'}});
    await route.continue();
  });
  await page.route('**/api/db/query',async route=>{
    if(held||route.request().postDataJSON().path!=='fire')return route.continue();
    held=true;hit.resolve();await release.promise;
    await route.continue();
  });
  await add.click();
  await resume.waitFor({timeout:3500});
  const fresh=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/db/query'&&response.request().postDataJSON().path==='fire');
  await resume.click();
  try{
    await hit.promise;
    await open('cafe');
    await open('roastery');
    assert.equal(await resume.isDisabled(),true);
  }finally{release.resolve()}
  await fresh;
  await page.waitForFunction(()=>!document.querySelector('#fList [data-fire-defaults]')?.disabled);
  assert.equal(await resume.isEnabled(),true);
  assert.equal(writes,3);
});

test('A local queue acknowledgement never counts as a confirmed starter prefix',{timeout:90000},async t=>{
  const {page,rows,add,resume,db}=await fireResumeFixture(t,390);
  const resumedFirst=Promise.withResolvers(),releaseReplay=Promise.withResolvers();
  const writes=[];
  // Hold the second starter add while the first entry's real offline replay drains. That makes the subsequent
  // refusal deterministic without replacing either the collection write or its version/acknowledgement.
  await page.evaluate(async()=>{
    const db=await window.claude.use('db'),collection=db.collection;
    const gate=Promise.withResolvers();window.fixtureReleaseNextFire=gate.resolve;
    db.collection=path=>{
      const current=collection(path);
      if(path==='fire'){
        const add=current.add;
        current.add=async data=>{
          if(data.name==='Escape routes and fire doors')await gate.promise;
          return add(data);
        };
      }
      return current;
    };
  });
  await page.route('**/api/db/set',async route=>{
    const body=route.request().postDataJSON();
    if(!isFireWrite(body))return route.continue();
    writes.push(body);
    if(writes.length===1)return route.fulfill({status:503,body:'Fixture temporarily disconnected'});
    if(writes.length===2){resumedFirst.resolve();await releaseReplay.promise}
    if(writes.length===4)return route.fulfill({status:429,json:{code:'rate_limited',message:'Fixture rate limit'}});
    await route.continue();
  });
  await add.click();
  try{
    await resumedFirst.promise;
    assert.equal(writes[0].path,writes[1].path,'the same queued entry is replayed');
    assert.ok(await page.evaluate(()=>Object.keys(localStorage).some(k=>k.startsWith('sfbb.queue.')&&localStorage.getItem(k)?.includes('"path":"fire/'))));
  }finally{releaseReplay.resolve()}
  await page.waitForFunction(()=>!Object.keys(localStorage).some(k=>k.startsWith('sfbb.queue.')&&localStorage.getItem(k)?.includes('"path":"fire/')));
  await page.evaluate(()=>window.fixtureReleaseNextFire());
  await page.locator('#toast:not([hidden])').filter({hasText:'Fixture rate limit'}).waitFor({timeout:3500});
  await rows.nth(1).waitFor();
  assert.equal(writes.length,4);
  assert.equal(await resume.count(),0,'the original offline acknowledgement was not a confirmed save');
  assert.equal((await db('query',{path:'fire'})).docs.length,2);
});

test('A fresh online Fire list is required before a paused checklist can write again',{timeout:90000},async t=>{
  const {page,add,resume}=await fireResumeFixture(t,390);
  let writes=0,failedQuery=false;
  await page.route('**/api/db/set',async route=>{
    if(!isFireWrite(route.request().postDataJSON()))return route.continue();
    if(++writes===3)return route.fulfill({status:429,json:{code:'rate_limited',message:'Fixture limit refused this write'}});
    await route.continue();
  });
  await page.route('**/api/db/query',async route=>{
    const body=route.request().postDataJSON();
    if(!failedQuery&&body.path==='fire'){
      failedQuery=true;
      return route.fulfill({status:503,body:'Fixture disconnected before name check'});
    }
    return route.continue();
  });
  await add.click();
  await resume.waitFor({timeout:3500});
  await resume.click();
  await page.locator('#toast:not([hidden])').filter({hasText:'Check your connection'}).waitFor({timeout:3500});
  assert.equal(failedQuery,true);
  assert.equal(writes,3,'never begin from a stale rendered snapshot when the online read fails');
  await resume.waitFor({timeout:3500});
  assert.equal(await resume.isEnabled(),true,'a failed read did not send a request; an explicit retry remains safe');
});
