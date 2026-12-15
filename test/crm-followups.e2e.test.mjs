import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { admin, holdHashChange, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

async function openFollowup(row) {
  // The browser can scroll the row into view while performing the click.
  // Capture the position from the same activation that saves the return point.
  await row.evaluate(node => {
    node.addEventListener('click', () => {
      window.followupDepartureTop = node.getBoundingClientRect().top;
    }, {capture:true, once:true});
  });
  await row.click();
  const top = await row.page().evaluate(() => {
    const departure = window.followupDepartureTop;
    delete window.followupDepartureTop;
    return departure;
  });
  assert.ok(Number.isFinite(top),'the clicked row has a recorded viewport position');
  return top;
}

test('A follow-up opens its location, survives a failed save, and returns to the filtered queue', async t => {
  const fixture = await startEditorFixture({ assetsDirectory: process.env.CRM_FOLLOWUP_ASSETS });
  t.after(() => fixture.stop());
  for (const id of ['workspace', 'customers', 'sources.wholesale', 'followups', 'activity', 'account.tasks']) {
    const response = await fixture.request(admin, '/api/admin/crm/features/' + id, 'PUT', {enabled: true}, fixture.cookie);
    assert.ok(response.ok, await response.text());
  }
  const db = await fixture.runtime.getD1Database('DB');
  const now = Date.now();
  const locationId = 'ebd85d34-53f1-44df-a1dd-923b3dfc20f2';
  const business = 'fixture-followups';
  await db.prepare("UPDATE crm_sources SET mode='live',active_generation=1,generation=1,last_sync_at=? WHERE id='wholesale'").bind(now).run();
  await db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,orders_json)
    VALUES('wholesale',1,?,'Fixture Roastery','Fixture Roastery','orders@fixture.example','active',0,'[]')`).bind(business).run();
  await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)")
    .bind(business, JSON.stringify({ id: business, business: 'Fixture Roastery', email: 'orders@fixture.example',
      locations: [{id: locationId, name: 'North counter'}] }), now).run();
  for (const days of [28, 21, 14]) {
    await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)")
      .bind('fixture-order-' + days, JSON.stringify({ customerId: business, locationId, locationSnapshot: {name: 'North counter'},
        status: 'Dispatched', createdAt: now - days * 86_400_000, preview: false }), now).run();
  }
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const output = process.env.CRM_FOLLOWUP_SCREENSHOTS;
  if (output) await mkdir(output, {recursive: true});

  for (const [name, viewport] of [['phone', {width: 320, height: 780}], ['desktop', {width: 1440, height: 900}]]) {
    await t.test(name, async () => {
      await db.prepare("DELETE FROM crm_contacts_log WHERE external_id=?").bind(business).run();
      const context = await openLocalBrowser(fixture, browser, viewport, true, {hasTouch: name === 'phone'});
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        await page.goto(admin + '/#crm/followups?category=orders&status=ready');
        const api = /\/customers\/[^/]+\/followups$/;
        const arrived=Promise.withResolvers(), release=Promise.withResolvers();
        const suspense=async route=>{
          arrived.resolve();
          await release.promise;
          const response=await fixture.request(admin,new URL(route.request().url()).pathname,'GET',undefined,fixture.cookie);
          await route.fulfill({status:response.status,json:await response.json()});
        };
        if (name==='phone') await page.route(api,suspense);
        await page.getByRole('link', {name: /Fixture Roastery.*Usual reorder is due/}).click();
        const outer = page.locator('.ac-top').getByLabel('Location', {exact:true});
        if (name==='phone') {
          try {
            await arrived.promise;
            await outer.selectOption('primary');
          } finally {release.resolve();}
        }
        const location = page.getByLabel('Account or location', {exact: true});
        await location.waitFor().catch(async error => { throw new Error(page.url() + "\n" + await page.locator("main").first().innerText(), {cause: error}); });
        if (name==='phone') {
          await page.unroute(api,suspense);
          assert.equal(await location.inputValue(), 'primary', 'the late read uses the latest account location');
          await outer.selectOption(locationId);
        }
        assert.equal(await location.inputValue(), locationId);

        const update = page.getByText('Update follow-ups', {exact: true});
        await update.click();
        const note = page.getByLabel('Internal note');
        await note.fill('Discussed the next order at the North counter.');
        const save = page.getByRole('button', {name: 'Save follow-up'});
        await outer.selectOption('primary');
        assert.equal(await outer.inputValue(),locationId);
        await location.selectOption('');
        assert.equal(await location.inputValue(),locationId);
        assert.equal(await note.inputValue(), 'Discussed the next order at the North counter.');
        assert.ok(await page.getByRole('button', {name:'Discard draft'}).isVisible());
        const fail = route => route.request().method() === 'POST' ?
          route.fulfill({status: 503, json: {message: 'Fixture save interrupted.'}}) : route.fallback();
        await page.route(api, fail);
        await save.click();
        await page.getByRole('alert').filter({hasText: 'Fixture save interrupted.'}).waitFor();
        assert.equal(await note.inputValue(), 'Discussed the next order at the North counter.');
        assert.equal(await location.inputValue(), locationId);
        await page.unroute(api, fail);
        const failRefresh = route => route.request().method() === 'GET' ?
          route.fulfill({status: 503, json: {message: 'Fixture refresh interrupted.'}}) : route.fallback();
        if (name === 'desktop') await page.route(api, failRefresh);
        await save.click();
        if (name === 'desktop') {
          await page.getByRole('alert').filter({hasText: 'Change saved.'}).waitFor();
          await page.unroute(api, failRefresh);
          await page.getByRole('button', {name: 'Try again'}).click();
        }
        await page.getByText('Follow-up updated.', {exact: true}).waitFor();
        assert.equal(await location.inputValue(), locationId);
        assert.ok(await note.isVisible());
        assert.equal(await note.inputValue(), '');
        const {results: writes} = await db.prepare("SELECT location_id FROM crm_contacts_log WHERE external_id=?").bind(business).all();
        assert.deepEqual(writes.map(row => row.location_id), [locationId]);
        if (name === 'desktop') {
          await page.getByLabel('Action', {exact:true}).selectOption('snooze');
          const tomorrow=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit'})
            .format(now+86_400_000);
          await page.getByLabel('Through date (inclusive)').fill(tomorrow);
          await save.click();
          await page.getByText('Snooze', {exact:true}).click();
          await note.fill('An independent draft stays at this location.');
          await page.getByRole('button', {name:'Clear hold'}).click();
          await page.getByText('Follow-up updated.', {exact:true}).waitFor();
          assert.equal(await note.inputValue(),'An independent draft stays at this location.');
          assert.equal(await location.inputValue(),locationId);
          await page.getByRole('button', {name:'Discard draft'}).click();
          assert.equal(await note.inputValue(),'');
          await outer.selectOption('primary');
          assert.equal(await location.inputValue(),'primary');
          await outer.selectOption(locationId);
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (output) {
          await page.getByRole('heading', {name:'Customer follow-ups', exact:true}).evaluate(heading => heading.scrollIntoView({block:'center'}));
          await page.screenshot({path: output + '/' + name + '.png', animations: 'disabled'});
        }
        await page.getByRole('link', {name: /Follow-ups/}).filter({hasText:'‹'}).click();
        await page.getByText('No follow-ups match this view.', {exact: true}).waitFor();
        assert.equal(await page.getByLabel('Type', {exact: true}).inputValue(), 'orders');
        assert.equal(await page.getByLabel('Status', {exact: true}).inputValue(), 'ready');
        await page.getByLabel('Status', {exact: true}).selectOption('held');
        await page.getByRole('link', {name: /Fixture Roastery.*Usual reorder is due.*Held/}).waitFor();
      } finally {
        await context.close();
      }
    });
  }

  await t.test('filters apply before the old shortlist cutoff and pages report more matches', async volume => {
    const today = new Intl.DateTimeFormat('en-CA', {timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
    for (let start=0; start<84; start+=20) {
      const statements=Array.from({length:Math.min(20,84-start)},(_,index)=>{
        const id='queue-cafe-'+String(start+index).padStart(2,'0');
        return [
          db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,orders_json)
            VALUES('wholesale',1,?,?,?,NULL,'active',1,'[]')`).bind(id,id,id),
          db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)")
            .bind(id,JSON.stringify({customerId:id,locationId:'primary',status:'New',createdAt:now,
              preview:false,standing:{every:1},dispatchDate:today}),now),
        ];
      }).flat();
      await db.batch(statements);
    }
    const legacy=await fixture.request(admin,'/api/admin/crm/followups','GET',undefined,fixture.cookie).then(response=>response.json());
    assert.equal(legacy.followUps.length,80);
    assert.equal(legacy.followUps.some(item=>item.id==='wholesale:'+business),false);
    assert.equal(Object.hasOwn(legacy,'hasMore'),false);
    for (const [layout, viewport] of [['phone',{width:320,height:780}],['desktop',{width:1440,height:900}]]) {
      await volume.test(layout+' queue return', async () => {
        const context=await openLocalBrowser(fixture,browser,viewport,true,{hasTouch:layout==='phone'});
        try {
          const page=await context.newPage();
          page.setDefaultTimeout(8000);
          await page.goto(admin+'/#crm/followups?status=ready&category=orders');
          const queue=page.getByRole('list',{name:'Customer follow-ups'});
          await queue.getByRole('link',{name:/queue-cafe-00/}).waitFor();
          if (output) {
            await page.evaluate(()=>window.scrollTo(0,0));
            await page.screenshot({path:output+'/'+layout+'-filters.png',animations:'disabled'});
          }
          await page.getByRole('button',{name:'Next page'}).click();
          const picked=queue.getByRole('link',{name:/queue-cafe-45/});
          await picked.evaluate(node=>node.scrollIntoView({block:'center'}));
          if (output) await page.screenshot({path:output+'/'+layout+'-queue.png',animations:'disabled'});
          const top=await openFollowup(picked);
          await page.getByRole('link',{name:/‹\s*Follow-ups/}).waitFor();
          await page.goBack();
          await picked.waitFor({timeout:5000});
          assert.ok(await picked.evaluate(node=>node===document.activeElement));
          assert.ok(Math.abs(await picked.evaluate(node=>node.getBoundingClientRect().top)-top)<50);
          const returnTop=await openFollowup(picked);
          const back=page.getByRole('link',{name:/‹\s*Follow-ups/});
          const releaseHashChange=await holdHashChange(page,await back.getAttribute('href'));
          await back.click();
          await picked.waitFor();
          assert.ok(await picked.evaluate(node=>node===document.activeElement));
          await releaseHashChange();
          await picked.waitFor();
          assert.ok(await picked.evaluate(node=>node===document.activeElement),'the companion history event preserves focus');
          const restoredTop=await picked.evaluate(node=>node.getBoundingClientRect().top);
          assert.ok(Math.abs(restoredTop-returnTop)<50,`expected row near ${returnTop}px after the companion event, got ${restoredTop}px`);
          assert.match(new URL(page.url()).hash, /[?&]page=2(?:&|$)/);
          if (output) await page.screenshot({path:output+'/'+layout+'-returned.png',animations:'disabled'});
        } finally {await context.close();}
      });
    }
    const context=await openLocalBrowser(fixture,browser,{width:1440,height:900},true);
    try {
      const page=await context.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(admin+'/#crm/followups?category=orders&status=ready');
      const queue=page.getByRole('list',{name:'Customer follow-ups'});
      await queue.getByRole('link',{name:/queue-cafe-00/}).waitFor();
      assert.equal(await queue.getByRole('link').count(),40);
      await page.getByRole('button',{name:'Next page'}).click();
      await queue.getByRole('link',{name:/queue-cafe-40/}).waitFor();
      await page.getByRole('button',{name:'Next page'}).click();
      await queue.getByRole('link',{name:/queue-cafe-83/}).waitFor();
      assert.equal(await queue.getByRole('link').count(),4);
      assert.ok(await page.getByRole('button',{name:'Next page'}).isDisabled());
      await page.getByRole('button',{name:'Previous page'}).click();
      await queue.getByRole('link',{name:/queue-cafe-40/}).waitFor();

      const status=page.getByLabel('Status',{exact:true});
      await status.selectOption('held');
      const held=queue.getByRole('link',{name:/Fixture Roastery.*Usual reorder is due.*Held/});
      await held.waitFor();
      assert.equal(await queue.getByRole('link').count(),1);
      assert.equal(await page.getByRole('button',{name:'Next page'}).isVisible(),false);

      const delayed=Promise.withResolvers(), release=Promise.withResolvers(), replied=Promise.withResolvers();
      const route=async request=>{
        const url=new URL(request.request().url());
        if(url.searchParams.get('status')!=='ready') return request.fallback();
        delayed.resolve();
        await release.promise;
        const response=await fixture.request(admin,url.pathname+url.search,'GET',undefined,fixture.cookie);
        await request.fulfill({status:response.status,json:await response.json()});
        replied.resolve();
      };
      await page.route(/\/api\/admin\/crm\/followups\?/,route);
      try {
        await status.selectOption('ready');
        await delayed.promise;
        await status.selectOption('held');
        await held.waitFor();
      } finally {release.resolve();}
      await replied.promise;
      await held.waitFor();
      assert.equal(await queue.getByRole('link').count(),1);
      assert.equal(await status.inputValue(),'held');
      await page.unroute(/\/api\/admin\/crm\/followups\?/,route);

      await page.goto(admin+'/#crm/followups?status=ready&category=orders&page=3');
      await queue.getByRole('link',{name:/queue-cafe-81/}).click();
      const back=page.getByRole('link',{name:/‹\s*Follow-ups/});
      await back.waitFor();
      await db.prepare("DELETE FROM wholesale_preview WHERE kind='order' AND id BETWEEN 'queue-cafe-80' AND 'queue-cafe-83'").run();
      const pageRequests=[];
      page.on('request',request=>{
        const url=new URL(request.url());
        if(url.pathname==='/api/admin/crm/followups') pageRequests.push(url.searchParams.get('page'));
      });
      await back.click();
      const last=queue.getByRole('link',{name:/queue-cafe-79/});
      await last.waitFor();
      assert.ok(await last.evaluate(node=>node===document.activeElement),'focus resumes at the end of the surviving page');
      assert.match(new URL(page.url()).hash,/[?&]page=2(?:&|$)/);
      assert.deepEqual(pageRequests,['2','1'],'the empty page retries only the previous page');
    } finally {await context.close();}
  });

});
