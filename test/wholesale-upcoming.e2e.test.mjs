import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { startServer, SETUP_CODE } from './harness.mjs';
import { openWholesaleOrders } from './wholesale-ui-helpers.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const cookie = response => response.headers.getSetCookie().find(value => /^sf(?:bb|_wholesale)_session=[\w-]/.test(value))?.split(';')[0];

test('buyers see upcoming confirmed and projected dates across locations and can retry on phone and desktop', { timeout:120_000 }, async t => {
  const fixture = await startServer();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const api = (method, path, data, auth) => fetch(fixture.base + path, {
    method, headers:{'content-type':'application/json', ...(auth ? {cookie:auth} : {})}, body:data && JSON.stringify(data),
  });
  const setup = await api('POST','/api/auth/setup',{name:'Calendar Owner',username:'owner',password:'calendar-owner-password',code:SETUP_CODE});
  assert.equal(setup.status, 200);
  const admin = cookie(setup);
  const customers = [];
  for (const name of ['buyer','other']) {
    const created = await api('POST','/api/admin/wholesale/customers',{business:'Calendar ' + name,contact:'Buyer',email:name + '@example.test',status:'Active'},admin);
    const { customer } = await created.json();
    const account = await api('POST', '/api/admin/wholesale/customers/' + customer.id + '/account',{username:'calendar.' + name},admin);
    const { temporaryPassword } = await account.json();
    const signedIn = await api('POST','/api/wholesale/auth/change-password',{username:'calendar.' + name,password:temporaryPassword,newPassword:'calendar-password-' + name});
    assert.equal(signedIn.status,200);
    customers.push({ id:customer.id, cookie:cookie(signedIn) });
  }
  const [buyer, other] = customers;
  const day = ahead => new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0,10);
  const rows = [
    [buyer.id,'CONFIRMED-CAFÉ','Market café','Preparing',day(2),{every:1,seriesId:'cafe-series',run:3}, false],
    [buyer.id,'COUNTER-PICKUP','Roastery','Ready',day(3),null,false],
    [buyer.id,'NO-DATE','Market café','New',null,null,false],
    [buyer.id,'SKIPPED','Market café','Cancelled',day(1),{every:1,seriesId:'cafe-series',run:2},false],
    [buyer.id,'OLD-DELIVERY','Market café','Dispatched',day(1),{every:1,seriesId:'cafe-series',run:2},false],
    [buyer.id,'STAFF-ONLY','Hidden branch','New',day(1),null,true],
    [other.id,'OTHER-ACCOUNT','Hidden branch','Preparing',day(2),{every:1,seriesId:'other-series',run:1},false],
  ];
  const values = rows.map(([customerId,reference,name,status,dispatchDate,standing,preview], i) => {
    const data = {customerId,preview,reference,status,dispatchDate,standing,locationSnapshot:{name,address:'Hidden address'},
      lines:[], packs:0, createdAt:Date.now(), delivery:reference==='COUNTER-PICKUP'?'Roastery collection':'Delivery',note:'Private staff note'};
    return `('order','WS-${String(i).padStart(32,'0')}','${JSON.stringify(data)}',1,${Date.now()})`;
  });
  fixture.sql('INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES' + values.join(','));
  const endpoint = '/api/wholesale/orders/upcoming';
  const result = await api('GET', endpoint, null, buyer.cookie);
  assert.equal(result.status,200);
  const schedule = await result.json();
  assert.equal(schedule.customerId,buyer.id);
  assert.deepEqual(schedule.events.filter(event => !event.projected).map(event => event.reference),['CONFIRMED-CAFÉ','COUNTER-PICKUP','NO-DATE']);
  assert.ok(schedule.events.some(event => event.projected && event.date===day(9) && event.branch==='Market café'));
  assert.doesNotMatch(JSON.stringify(schedule), /Hidden address|Private staff note|OTHER-ACCOUNT|STAFF-ONLY/);
  assert.equal((await api('GET', endpoint, null, admin)).status,404);
  assert.equal((await api('GET', endpoint)).status,401);
  const wrongIdentity = await fetch(fixture.base + endpoint, { headers:{ cookie:buyer.cookie, 'x-expected-ordering-id':'another-buyer' } });
  assert.equal(wrongIdentity.status,409);
  assert.equal((await api('GET', endpoint, null, other.cookie).then(response => response.json())).events[0].reference, 'OTHER-ACCOUNT');

  for (const [device,width] of [['phone',320],['desktop',1440]]) {
    const context = await browser.newContext({ viewport:{width,height:900}, reducedMotion:'reduce' });
    try {
      const [name,value] = buyer.cookie.split('=');
      await context.addCookies([{ name,value,url:fixture.base }]);
      const page = await context.newPage();
      let failure = false;
      await page.route('**' + endpoint, route => failure
        ? route.fulfill({ status:503,json:{ message:'Temporary failure' } }) : route.continue());
      await page.goto(fixture.base + '/wholesale/');
      await openWholesaleOrders(page);
      await page.getByRole('button',{name:'Upcoming',exact:true}).click();
      const panel = page.getByRole('region',{name:'Upcoming deliveries'});
      await panel.getByText('CONFIRMED-CAFÉ',{exact:true}).waitFor();
      await panel.getByText('Roastery · Collect from the Roastery',{exact:true}).waitFor();
      const confirmed = panel.getByText('Confirmed',{exact:true});
      assert.equal(await confirmed.count(),2);
      const projected = panel.getByText('Projected',{exact:true});
      assert.ok(await projected.count() >= 4);
      for (const label of [...await confirmed.all(), ...await projected.all()]) {
        assert.equal(await label.evaluate(node => {
          const text = document.createRange();
          text.selectNodeContents(node);
          return text.getClientRects().length;
        }),1,'a schedule status stays on one line');
      }
      await panel.getByText('Awaiting a date',{exact:true}).waitFor();
      assert.equal(await panel.getByText('OTHER-ACCOUNT').count(),0);
      assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth));
      const box = await panel.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width);
      const artifacts = process.env.WHOLESALE_UPCOMING_ARTIFACTS;
      if (artifacts) { await mkdir(artifacts,{recursive:true}); await page.screenshot({path:`${artifacts}/${device}.png`}); }
      failure = true;
      const refresh = panel.getByRole('button',{name:'Refresh upcoming deliveries'});
      await refresh.press('Enter');
      await panel.getByText('Refresh unavailable. Showing the last loaded schedule.').waitFor();
      assert.equal(await refresh.evaluate(node => node === document.activeElement),true);
      await panel.getByText('CONFIRMED-CAFÉ',{exact:true}).waitFor();
      failure = false;
      await refresh.press('Enter');
      await panel.getByText(/^Up to /).waitFor();
    } finally {
      await context.close();
    }
  }
});
