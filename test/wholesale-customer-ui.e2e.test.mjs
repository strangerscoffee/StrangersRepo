import { chooseWholesalePack, fillWholesaleSearch, openWholesaleOrders, openWholesaleAccount, openWholesaleBasket } from './wholesale-ui-helpers.mjs';
// Customer sorting retains configured coffee and refresh controls recover after failures.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { startServer, SETUP_CODE } from './harness.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');
let srv, browser, cookie;
async function api(path, body, auth = cookie) {
  const r = await fetch(srv.base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(auth ? { cookie: auth } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json(); assert.ok(r.ok, path + ': ' + JSON.stringify(data));
  return { data, cookie: (r.headers.getSetCookie().find(v => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || '').split(';')[0] };
}
before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  cookie = (await api('/api/auth/setup', { name: 'UI Owner', username: 'uiowner', password: 'ui-owner-password', code: SETUP_CODE })).cookie;
  const customer = (await api('/api/admin/wholesale/customers', { business: 'UI Coffee', contact: 'Buyer', email: 'buyer@example.test', address: '10 Coffee Street', postcode: 'NR1 1AA', status: 'Active' })).data.customer;
  const account = (await api(`/api/admin/wholesale/customers/${customer.id}/account`, { username: 'uicoffee' })).data;
  cookie = (await api('/api/wholesale/auth/change-password', { username: 'uicoffee', password: account.temporaryPassword, newPassword: 'ui-buyer-password' }, null)).cookie;
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await srv?.stop(); });
for (const [device, viewport] of [['phone', {width:393,height:852}], ['ipad', {width:820,height:1180}], ['desktop', {width:1440,height:1000}]]) for (const colorScheme of ['light','dark']) {
  test(`customer UI ${device} ${colorScheme}: price sorting, retained choices, refresh busy and failure recovery`, {timeout:120000}, async () => {
    const context = await browser.newContext({ viewport, colorScheme });
    const [name,value] = cookie.split('='); await context.addCookies([{name,value,url:srv.base}]);
    const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
    let release = () => {};
    try {
      await page.goto(srv.base + '/wholesale/');
      await page.locator('.product-config').first().waitFor();
      await page.locator('#products[aria-busy="false"]').waitFor();
      await page.locator('#sort-coffee').click();
      await page.locator('#sort-menu:popover-open').waitFor();
      await page.waitForFunction(() => document.activeElement?.matches('#sort-menu [aria-checked="true"]'));
      await page.keyboard.press('End'); assert.equal(await page.evaluate(()=>document.activeElement.dataset.sort), 'price-desc');
      await page.keyboard.press('Home'); assert.equal(await page.evaluate(()=>document.activeElement.dataset.sort), 'catalogue');
      const bounds = await page.locator('#sort-menu').boundingBox(); assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y >= 0 && bounds.y + bounds.height <= viewport.height, 'dropdown fits the viewport');
      await page.locator('#coffee-title').click(); await page.locator('#sort-menu:popover-open').waitFor({state:'hidden'});
      assert.equal(await page.locator('#sort-coffee').getAttribute('aria-expanded'),'false');
      const original = await page.locator('#products > article').evaluateAll(nodes => nodes.map(n => n.dataset.product));
      const prices = () => page.locator('#products > article').evaluateAll(nodes => nodes.map(n => Number(n.querySelector('[data-price]').textContent.replace(/[^0-9.]/g,''))));
      async function choose(value, apply=true) {
        await page.locator('#sort-coffee').click(); await page.locator('#sort-menu:popover-open').waitFor();
        if (apply) await page.locator(`#sort-menu [data-sort="${value}"]`).click();
        else { await page.keyboard.press('ArrowDown'); await page.keyboard.press('Escape'); }
        await page.locator('#sort-menu:popover-open').waitFor({state:'hidden'});
      }
      const order = () => page.locator('#products > article').evaluateAll(nodes => nodes.map(n => n.dataset.product));
      const packsShown = () => page.locator('#products input[name="pack"]:checked').evaluateAll(nodes => [...new Set(nodes.map(n => n.value))]);
      assert.deepEqual(await packsShown(), ['kilo'], '1 kg by default');
      await choose('price-asc'); let values = await prices(); assert.deepEqual(values, [...values].sort((a,b)=>a-b));
      await choose('price-desc', false); assert.deepEqual(await prices(), values, 'cancel does not change sorting');
      await choose('price-desc'); values = await prices(); assert.deepEqual(values, [...values].sort((a,b)=>b-a));
      // One switch moves every coffee to 250 g and sorts on 250 g prices; it's remembered after a reload.
      await page.locator('[data-bag-size="quarter"]').click();
      assert.deepEqual(await packsShown(), ['quarter']); assert.equal(await page.locator('[data-bag-size="quarter"]').getAttribute('aria-pressed'), 'true');
      values = await prices(); assert.deepEqual(values, [...values].sort((a,b)=>b-a), 'sorted on 250 g prices');
      assert.match(await page.locator('#sort-basis').textContent(), /250 g/);
      await page.locator('[data-bag-size="kilo"]').click(); assert.deepEqual(await packsShown(), ['kilo']);
      values = await prices(); assert.deepEqual(values, [...values].sort((a,b)=>b-a), 'sorted on 1 kg prices');
      // Changing one coffee's size, grind or quantity leaves the order alone (the card doesn't jump away).
      const before = await order(), card = page.locator('#products > article').nth(1), product = await card.getAttribute('data-product');
      await chooseWholesalePack(page, card, 'quarter');
      await card.locator('input[type="number"]').fill('3');
      await card.locator('[data-grind-open]').click(); await page.locator('#coffee-choice-menu [data-choice="filter"]').click();
      assert.deepEqual(await order(), before, 'one card changing size keeps the order');
      assert.equal(await page.locator('[data-bag-size][aria-pressed="true"]').count(), 0, 'mixed sizes: neither switch pressed');
      const retained = page.locator(`.product-config[data-product="${product}"]`);
      assert.equal(await retained.locator('input[name="pack"]:checked').inputValue(), 'quarter');
      assert.equal(await retained.locator('select[name="grind"]').inputValue(), 'filter');
      assert.equal(await retained.locator('input[type="number"]').inputValue(), '3');
      await page.locator('[data-bag-size="quarter"]').click(); await page.reload(); await page.locator('#products[aria-busy="false"]').waitFor();
      assert.deepEqual(await packsShown(), ['quarter'], 'bag size remembered');
      // A 250 g choice saved under the old key doesn't carry over: everyone started again on 1 kg.
      await page.evaluate(() => { localStorage.removeItem('sc.wholesale.bagSize.v2'); localStorage.setItem('sc.wholesale.bagSize', 'quarter'); });
      await page.reload(); await page.locator('#products[aria-busy="false"]').waitFor();
      assert.deepEqual(await packsShown(), ['kilo'], 'old saved 250 g is ignored'); await page.locator('[data-bag-size="kilo"]').click();
      await fillWholesaleSearch(page, 'brazil'); assert.ok(await page.locator('#products > article:visible').count());
      await fillWholesaleSearch(page, ''); await choose('catalogue');
      assert.deepEqual(await page.locator('#products > article').evaluateAll(nodes => nodes.map(n=>n.dataset.product)), original);
      async function refresh(id, path, fail) {
        let entered; const started = new Promise(r => entered=r), gate = new Promise(r=>release=r);
        await page.route('**'+path, async route => { entered(); await gate; if (fail) await route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({message:'Temporary test outage'})}); else await route.continue(); });
        const button = page.locator(id); await button.click(); await started;
        assert.equal(await button.getAttribute('aria-busy'), 'true'); assert.equal(await button.isDisabled(), true);
        assert.equal((await button.textContent()).trim(), ''); assert.ok(await button.getAttribute('aria-label'));
        assert.equal(await button.locator('svg').evaluate(n => getComputedStyle(n).animationName), 'refresh-spin');
        await page.emulateMedia({reducedMotion:'reduce'}); assert.equal(await button.locator('svg').evaluate(n=>getComputedStyle(n).animationName), 'none'); await page.emulateMedia({reducedMotion:'no-preference'});
        release(); await page.locator(id+'[aria-busy="false"]').waitFor(); assert.equal(await button.isEnabled(),true); await page.unroute('**'+path);
      }
      assert.equal(await page.locator('#refresh-catalogue').count(),0);
      assert.ok(await page.locator('#sort-coffee').getAttribute('aria-label'));
      const iconButton = await page.locator('#sort-coffee').boundingBox(); assert.ok(iconButton.width >= 44 && iconButton.width <= 48, 'compact accessible icon button');
      await openWholesaleOrders(page); await page.locator('#refresh-orders[aria-busy="false"]').waitFor();
      await refresh('#refresh-orders','/api/wholesale/orders',false);
      await page.locator('#history-invoices').click(); await page.locator('#refresh-invoices[aria-busy="false"]').waitFor();
      await refresh('#refresh-invoices','/api/wholesale/invoices',true);
      await refresh('#refresh-invoices','/api/wholesale/invoices',false);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
      if (process.env.WHOLESALE_SCREENSHOT_DIR) { await mkdir(process.env.WHOLESALE_SCREENSHOT_DIR,{recursive:true}); await page.screenshot({path:`${process.env.WHOLESALE_SCREENSHOT_DIR}/customer-sort-${device}-${colorScheme}-invoices.png`}); await page.locator('#orders-dialog [data-close]').click(); await page.evaluate(() => scrollTo(0,0)); await page.screenshot({path:`${process.env.WHOLESALE_SCREENSHOT_DIR}/customer-sort-${device}-${colorScheme}-catalogue.png`}); await page.locator('#sort-coffee').click(); await page.locator('#sort-menu:popover-open').waitFor(); await page.waitForTimeout(180); await page.screenshot({path:`${process.env.WHOLESALE_SCREENSHOT_DIR}/customer-sort-${device}-${colorScheme}-choices.png`}); }
      assert.deepEqual(errors,[]);
    } finally { release(); await context.close(); }
  });
}

test('wholesale menus dismiss when focus leaves in either direction on a landscape phone', async () => {
  const context = await browser.newContext({ viewport: { width: 667, height: 320 }, reducedMotion: 'reduce', hasTouch: true });
  try {
    const [name, value] = cookie.split('=');
    await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage();
    await page.goto(srv.base + '/wholesale/');
    await page.locator('#products[aria-busy="false"]').waitFor();
    for (const [triggerId, menuId] of [['sort-coffee', 'sort-menu'], ['account-toggle', 'wholesale-account']]) {
      const trigger = page.locator('#' + triggerId), openMenu = page.locator('#' + menuId + ':popover-open');
      const entered = () => page.waitForFunction(id => document.getElementById(id).contains(document.activeElement), menuId);
      for (const [edge, tab] of [['End', 'Tab'], ['Home', 'Shift+Tab']]) {
        await trigger.press('Enter');
        await entered();
        await page.keyboard.press(edge);
        await page.keyboard.press(tab);
        await openMenu.waitFor({ state: 'hidden', timeout: 3000 });
        assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
        if (tab === 'Shift+Tab') assert.ok(await trigger.evaluate(el => el === document.activeElement));
        else assert.ok(await trigger.evaluate(el => document.activeElement !== document.body && document.activeElement !== el));
      }
      await trigger.tap();
      await entered();
      await trigger.tap();
      await openMenu.waitFor({ state: 'hidden', timeout: 3000 });
    }
  } finally { await context.close(); }
});

test('customer order history shows partial delivery and a separate tracking link per box on a phone', async () => {
  const context = await browser.newContext({ viewport: {width: 360, height: 740} });
  try {
    const [name,value] = cookie.split('=');
    await context.addCookies([{name,value,url:srv.base}]);
    const page = await context.newPage();
    const references = ['AB123456789GB', 'AB123456780GB'];
    const links = references.map(ref => 'https://www.royalmail.com/track-your-item#/tracking-results/' + ref);
    await page.route('**/api/wholesale/orders', r => r.fulfill({json:{count:3, nextCursor:null, orders:[{
      id:'WS-00000000000000000000000000000A01', status:'Dispatched', preview:false, delivery:'Delivery', createdAt:1,
      packs:2, pence:5000, grams:2000, lines:[], version:3,
      deliveryProgress:{delivered:1,total:2},
      deliveryParcels:links.map((trackingUrl,i) => ({number:i+1,count:2,status:i ? 'returned' : 'delivered',trackingUrl,trackingNumber:references[i]})),
    }, {
      id:'WS-00000000000000000000000000000A02', status:'Dispatched', preview:false, delivery:'Delivery', createdAt:2,
      packs:1, pence:2000, grams:1000, lines:[], version:2, trackingUrl:links[0], trackingNumbers:[references[0]], deliveryProgress:{delivered:1,total:1},
    }, {
      id:'WS-00000000000000000000000000000A03', status:'Dispatched', preview:false, delivery:'Delivery', createdAt:3,
      packs:1, pence:2000, grams:1000, lines:[], version:2, trackingUrl:links[1], deliveryIssue:'returned',
    }]}}));
    await page.goto(srv.base+'/wholesale/');
    await openWholesaleOrders(page);
    const panel=page.getByRole('region',{name:'Parcel tracking'});
    await page.locator('#order-history[aria-busy="false"]').waitFor();
    assert.match(await page.locator('#order-history').innerText(), /Your 2 boxes/);
    await page.locator('.history-status').getByText('1 of 2 boxes delivered', {exact:true}).waitFor();
    const complete = page.locator('[data-history-order$="A02"]');
    assert.equal(await complete.locator('.order-state').innerText(), 'Delivered');
    assert.match(await complete.locator('.history-progress [aria-current=step]').innerText(), /Delivered/);
    assert.equal(await complete.getByRole('link',{name:/Track delivery/}).getAttribute('href'), links[0]);
    assert.deepEqual(await panel.locator('small').allTextContents(), ['Delivered','Returned to sender']);
    assert.deepEqual(await panel.locator('.history-reference').allTextContents(), references);
    assert.equal(await complete.locator('.history-reference strong').innerText(), references[0]);
    const returned = page.locator('[data-history-order$="A03"]');
    assert.equal(await returned.locator('.order-state').innerText(), 'Returned to sender');
    assert.equal(await returned.getByRole('link',{name:/Track delivery/}).getAttribute('href'), links[1]);
    // Measure the touch targets once the dialog and its history panel have settled.
    await page.locator('#orders-dialog, #orders-panel').evaluateAll(elements =>
      Promise.all(elements.flatMap(element => element.getAnimations().map(animation => animation.finished))));
    for (const [i,url] of links.entries()) {
      const link=panel.getByRole('link',{name:`Track box ${i+1} of 2 (opens in a new tab)`});
      assert.equal(await link.getAttribute('href'),url);
      assert.ok((await link.boundingBox()).height >=44);
    }
    assert.ok(await panel.evaluate(el => el.scrollWidth === el.clientWidth));
    await complete.locator('summary').click();
    await page.route('**/api/wholesale/orders', route => route.fulfill({status:503, json:{message:'Temporary outage'}}), {times:1});
    const failed = page.waitForResponse(response => response.url().endsWith('/api/wholesale/orders') && response.status() === 503);
    await page.locator('#refresh-orders').click();
    await failed;
    await page.locator('#order-history[aria-busy="false"]').waitFor();
    assert.equal(await complete.count(), 1, 'a failed refresh preserves the verified history already on screen');
    assert.equal(await complete.locator('details').evaluate(node => node.open), true);
    assert.match(await page.locator('#history-count').innerText(), /last loaded orders/i);
    await page.locator('#refresh-orders').click();
    await page.locator('#history-count').getByText('Showing 3 of 3 orders').waitFor();
    assert.equal(await complete.locator('details').evaluate(node => node.open), true);
  } finally { await context.close(); }
});

for (const width of [360, 1440]) test(`Trade collection history uses collection stages at ${width}px`, async () => {
  const context = await browser.newContext({ viewport: {width, height: 850} });
  try {
    const [name,value] = cookie.split('=');
    await context.addCookies([{name,value,url:srv.base}]);
    const page = await context.newPage();
    const trackingUrl = 'https://www.royalmail.com/track-your-item#/tracking-results/AB123456789GB';
    const orders = [
      ['C01', 'Ready', 'Roastery collection'],
      ['C02', 'Dispatched', 'Roastery collection'],
      ['C03', 'Dispatched', 'Delivery'],
      ['C04', 'Cancelled', 'Roastery collection'],
      ['C05', 'Dispatched', 'Local bike delivery'],
    ].map(([id, status, delivery], i) => ({
      id:'WS-' + '0'.repeat(29) + id, status, delivery, createdAt:i+1, preview:false,
      packs:1, pence:2000, grams:1000, lines:[], version:2, trackingUrl,
    }));
    await page.route('**/api/wholesale/orders', route => route.fulfill({json:{count:orders.length, nextCursor:null, orders}}));
    await page.goto(srv.base+'/wholesale/');
    await openWholesaleOrders(page);
    await page.locator('#order-history[aria-busy="false"]').waitFor();
    const card = id => page.locator(`[data-history-order$="${id}"]`);
    const state = id => card(id).locator('.order-state').innerText();
    const stage = id => card(id).locator('.history-progress [aria-current=step] > span:not(.progress-marker)').textContent();
    assert.equal(await state('C01'), 'Ready to collect');
    assert.match(await stage('C01'), /^Ready to collect,/);
    assert.match(await card('C01').locator('.history-status p').innerText(), /Roastery, 10 Dove Street, Norwich/);
    assert.equal(await state('C02'), 'Collected');
    assert.match(await stage('C02'), /^Collected,/);
    assert.doesNotMatch(await card('C02').innerText(), /Dispatched/);
    assert.equal(await card('C02').getByRole('link', {name:/Track delivery/}).count(), 0);
    assert.equal(await state('C03'), 'Dispatched');
    assert.match(await stage('C03'), /^Dispatched,/);
    assert.equal(await card('C03').getByRole('link', {name:/Track delivery/}).getAttribute('href'), trackingUrl);
    assert.equal(await state('C04'), 'Cancelled');
    assert.equal(await card('C04').locator('.history-progress').count(), 0);
    assert.equal(await state('C05'), 'Dispatched');
    assert.match(await card('C05').locator('.history-status p').innerText(), /Handed to the local bike courier/);
    assert.equal(await card('C05').getByRole('link', {name:/Track delivery/}).count(), 0);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  } finally { await context.close(); }
});

for (const [device, width] of [['phone', 393], ['desktop', 1440]]) {
  test(`reopening My orders replaces a pending earlier-page read on ${device}`, { timeout: 30000 }, async () => {
    const phone = device === 'phone';
    const context = await browser.newContext({ viewport: { width, height: 852 }, hasTouch: phone, reducedMotion: 'reduce' });
    const previousStarted = Promise.withResolvers(), releasePrevious = Promise.withResolvers();
    const currentStarted = Promise.withResolvers(), releaseCurrent = Promise.withResolvers();
    const previousCancelled = Promise.withResolvers();
    const page = await context.newPage();
    try {
      const [name, value] = cookie.split('=');
      await context.addCookies([{ name, value, url: srv.base }]);
      const order = (suffix, status, day) => ({
        id: `WS-${'0'.repeat(29)}${suffix}`, status, createdAt: Date.UTC(2026, 11, day),
        delivery: 'Delivery', packs: 1, pence: 2500, grams: 1000, lines: [],
      });
      const original = order('H01', 'New', 7);
      const updated = { ...original, status: 'Preparing' };
      const previous = order('H02', 'Dispatched', 5);
      const earlier = order('H03', 'Dispatched', 6);
      const result = (order, nextCursor) => ({ json: { count: 2, orders: [order], nextCursor } });
      const previousUrl = '/api/wholesale/orders?cursor=previous-page';
      let firstPages = 0;
      page.on('requestfailed', request => {
        if (request.url().endsWith(previousUrl)) previousCancelled.resolve();
      });
      // If the browser receives the old response, wait for its JSON handler and UI updates.
      await page.addInitScript(() => {
        const json = Response.prototype.json;
        Response.prototype.json = function (...args) {
          const parsed = json.apply(this, args);
          if (this.headers.has('x-fixture-previous-history')) parsed.then(() => setTimeout(() => {
            document.documentElement.dataset.previousHistorySettled = 'true';
          }, 0));
          return parsed;
        };
      });
      await page.route(url => url.pathname === '/api/wholesale/orders', async route => {
        if (route.request().method() !== 'GET') return route.abort();
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        if (cursor === 'previous-page') {
          previousStarted.resolve();
          await releasePrevious.promise;
          const response = phone ? { status: 503, json: { message: 'Previous history read failed' } } : result(previous, null);
          return route.fulfill({ ...response, headers: { 'x-fixture-previous-history': '1' } }).catch(() => {});
        }
        if (cursor === 'current-page') return route.fulfill(result(earlier, null));
        assert.equal(cursor, null);
        if (++firstPages === 1) return route.fulfill(result(original, 'previous-page'));
        if (firstPages === 2) {
          currentStarted.resolve();
          await releaseCurrent.promise;
          if (phone) return route.fulfill({ status: 503, json: { message: 'Current history read failed' } });
        }
        return route.fulfill(result(updated, 'current-page'));
      });
      async function settlePrevious() {
        releasePrevious.resolve();
        await Promise.race([
          previousCancelled.promise,
          page.locator('[data-previous-history-settled]').waitFor({ state: 'attached', timeout: 8000 }),
        ]);
      }

      await page.goto(srv.base + '/wholesale/');
      await openWholesaleOrders(page);
      const count = page.locator('#history-count');
      const more = page.getByRole('button', { name: 'Load earlier orders' });
      const refresh = page.getByRole('button', { name: 'Refresh orders' });
      const history = page.locator('#order-history');
      const card = id => history.locator(`[data-history-order="${id}"]`);
      await card(original.id).locator('.order-state').getByText('Received', { exact: true }).waitFor();
      await more.click();
      await previousStarted.promise;
      const close = page.getByRole('button', { name: 'Close my orders' });
      if (phone) await close.tap(); else await close.press('Escape');
      await openWholesaleOrders(page);
      await count.getByText('Loading orders…', { exact: true }).waitFor({ timeout: 5000 });
      await currentStarted.promise;
      assert.equal(await card(original.id).count(), 0, 'the reopened sheet is loading its own first page');

      if (phone) {
        const invoices = page.getByRole('button', { name: 'Invoices', exact: true });
        await invoices.tap();
        await settlePrevious();
        assert.equal(await history.getAttribute('aria-busy'), 'true', 'the previous error cannot clear the current load');
        assert.equal(await count.textContent(), 'Loading orders…');
        releaseCurrent.resolve();
        await history.getByText('Current history read failed', { exact: true }).waitFor({ state: 'attached' });
        assert.equal(await invoices.getAttribute('aria-pressed'), 'true', 'the current read finishes behind the Invoices tab');
        await page.getByRole('button', { name: 'Orders', exact: true }).tap();
        assert.equal(await history.getByText('Current history read failed', { exact: true }).isVisible(), true);
        await refresh.tap();
      } else {
        releaseCurrent.resolve();
      }

      await card(updated.id).getByText('Preparing', { exact: true }).waitFor();
      const summary = card(updated.id).locator('summary');
      await summary.press('Enter');
      if (!phone) await settlePrevious();
      assert.equal(await card(updated.id).locator('.order-state').innerText(), 'Preparing');
      assert.equal(await card(previous.id).count(), 0, 'an earlier page from the closed sheet cannot overwrite this one');
      assert.equal(await count.textContent(), 'Showing 1 of 2 orders');
      assert.equal(await summary.evaluate(node => node.parentElement.open && document.activeElement === node), true);
      await more.press('Enter');
      await card(earlier.id).waitFor();
      assert.equal(await count.textContent(), 'Showing 2 of 2 orders');
      assert.equal(firstPages, phone ? 3 : 2);
    } finally {
      releasePrevious.resolve();
      releaseCurrent.resolve();
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await context.close();
    }
  });
}

for (const [device, viewport, leave] of [
  ['phone', {width:393,height:852}, 'close'],
  ['desktop', {width:1440,height:1000}, 'invoices'],
  ['desktop', {width:1440,height:1000}, 'back to Orders'],
  ['desktop', {width:1440,height:1000}, 'refresh'],
]) {
  test(`customer order history does not open a late repeat review after leaving on ${device} (${leave})`, {timeout:30000}, async () => {
    const context = await browser.newContext({ viewport, hasTouch: device === 'phone', reducedMotion:'reduce' });
    const release = Promise.withResolvers();
    try {
      const [name,value] = cookie.split('=');
      await context.addCookies([{name,value,url:srv.base}]);
      const page = await context.newPage(), errors = []; page.on('pageerror', error => errors.push(error.message));
      const {data:catalogue} = await api('/api/wholesale/catalogue');
      const coffee = catalogue.products.find(product => product.active !== false && product.inStock !== false &&
        Number.isFinite(product.prices.kilo) && (product.packs?.length !== 1 || product.packs[0] === 'kilo'));
      assert.ok(coffee, 'fixture has an orderable coffee');
      const id = 'WS-00000000000000000000000000000E01';
      const order = { id, status:'Dispatched', delivery:'Delivery', createdAt:Date.UTC(2026,11,1), packs:1, pence:coffee.prices.kilo, grams:1000,
        lines:[{productId:coffee.id, title:coffee.name, pack:'kilo', packLabel:'1 kg bag', grind:'beans', grindLabel:'Beans', quantity:1, price:coffee.prices.kilo}] };
      let placed = 0, historyReads = 0;
      // In the refresh case the old button is removed entirely. A test-only
      // signal from the held response's JSON body waits for the repeat handler
      // to settle, rather than seeing the new button already enabled.
      if (leave === 'refresh') await page.addInitScript(() => {
        const json = Response.prototype.json;
        Response.prototype.json = function (...args) {
          const parsed = json.apply(this, args);
          if (this.headers.has('x-test-held-repeat')) parsed.then(() => setTimeout(() => {
            document.documentElement.dataset.heldRepeatSettled = 'true';
          }, 0));
          return parsed;
        };
      });
      await page.route('**/api/wholesale/orders', route => {
        if (route.request().method() !== 'GET') { placed++; return route.abort(); }
        const shown = ++historyReads > 1 && leave === 'refresh'
          ? {...order, packs:2, grams:2000, pence:2*order.pence, lines:[{...order.lines[0], quantity:2}]}
          : order;
        return route.fulfill({json:{count:1,nextCursor:null,orders:[shown]}});
      });
      await page.goto(srv.base+'/wholesale/');
      await openWholesaleOrders(page);
      const reorder = page.locator('[data-reorder="'+id+'"]');
      await reorder.waitFor();
      const entered = Promise.withResolvers();
      let held = true;
      await page.route('**/api/wholesale/catalogue', async route => {
        if (!held) return route.continue();
        held = false; entered.resolve(); await release.promise;
        return route.fulfill({json:catalogue,headers:{'x-test-held-repeat':'true'}});
      });
      if (device === 'phone') await reorder.tap(); else await reorder.click();
      await entered.promise;
      assert.equal(await reorder.isDisabled(), true);
      if (device === 'phone') {
        await page.getByRole('button',{name:'Close my orders'}).tap();
        await page.locator('#orders-dialog[open]').waitFor({state:'detached'});
      } else if (leave === 'refresh') {
        await page.getByRole('button',{name:'Refresh orders',exact:true}).click();
        await page.locator('[data-history-order="'+id+'"]').getByText(/^WS-000000 · 2 bags · Delivery$/).waitFor();
      } else {
        await page.getByRole('button',{name:'Invoices',exact:true}).click();
        await page.locator('#invoices-panel').waitFor();
        if (leave === 'back to Orders') await page.getByRole('button',{name:'Orders',exact:true}).click();
      }
      release.resolve();
      if (leave === 'refresh') await page.locator('[data-held-repeat-settled="true"]').waitFor({state:'attached'});
      else await page.waitForFunction(id => document.querySelector('[data-reorder="'+id+'"]')?.disabled === false, id);
      if (process.env.WHOLESALE_SCREENSHOT_DIR && ['close','invoices'].includes(leave)) {
        await mkdir(process.env.WHOLESALE_SCREENSHOT_DIR,{recursive:true});
        await page.screenshot({path:`${process.env.WHOLESALE_SCREENSHOT_DIR}/repeat-after-leaving-${device}.png`});
      }
      assert.equal(await page.locator('#reorder-dialog[open]').count(), 0, 'a late result cannot take the customer back into a repeat review');
      if (device === 'phone') {
        assert.equal(await page.locator('#orders-dialog[open]').count(), 0);
        await openWholesaleOrders(page);
      } else if (leave === 'invoices') {
        assert.equal(await page.locator('#invoices-panel').isVisible(), true);
        assert.equal(await page.locator('#history-invoices').evaluate(node => node === document.activeElement), true);
        await page.getByRole('button',{name:'Orders',exact:true}).click();
      }
      if (device === 'phone') await reorder.tap(); else await reorder.click();
      const review = page.getByRole('dialog',{name:'Order again'});
      await review.waitFor();
      assert.equal(await review.getByText(coffee.name,{exact:true}).count(), 1);
      await review.getByRole('button',{name:leave === 'refresh' ? 'Add 2 bags to basket' : 'Add 1 bag to basket'}).click();
      await page.locator('#basket-dialog[open]').waitFor();
      assert.equal(placed, 0, 'repeat only builds a basket; it does not place an order');
      assert.deepEqual(errors, []);
    } finally { release.resolve(); await context.close(); }
  });
}

for (const [device, viewport] of [['phone', {width:393,height:852}], ['desktop', {width:1440,height:1000}]]) {
  test(`slow Trade Account opening respects newer views and drafts on ${device}`, { timeout: 30000 }, async () => {
    const context = await browser.newContext({ viewport, hasTouch: device === 'phone', isMobile: device === 'phone' });
    const [name,value] = cookie.split('='); await context.addCookies([{name,value,url:srv.base}]);
    const page = await context.newPage(), waiting = [];
    try {
      await page.goto(srv.base + '/wholesale/');
      await page.locator('#products[aria-busy="false"]').waitFor();
      const profile = await page.evaluate(() => fetch('/api/wholesale/session').then(r => r.json()));
      const account = page.locator('#account-dialog'), orders = page.locator('#orders-dialog');
      const contact = account.locator('[name=contact]');
      let requested;
      await page.route('**/api/wholesale/session', async route => {
        const notify = requested;
        // The shared session guard also reads this URL. Only delay the Account request.
        if (!notify || route.request().headers()['x-sc-session-check'] === '1') return route.continue();
        requested = null;
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        waiting.push(release);
        notify(release);
        const reply = await gate;
        const headers = { 'x-fixture-account-open': '1' };
        await route.fulfill(reply?.error
          ? { status: 503, headers, json: { message: reply.error } }
          : { headers, json: { ...profile, customer: { ...profile.customer, contact: reply } } }).catch(() => {});
      });
      async function begin(open = () => openWholesaleAccount(page)) {
        const started = new Promise(resolve => { requested = resolve; });
        await open();
        const release = await started;
        return async reply => {
          const response = page.waitForResponse(r => r.headers()['x-fixture-account-open'] === '1');
          release(reply);
          await (await response).finished();
          await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        };
      }
      // First request resolves over an open, higher-priority history dialog.
      let finish = await begin();
      await openWholesaleOrders(page);
      await orders.locator('#order-history[aria-busy="false"]').waitFor();
      await finish('Superseded account response');
      if (process.env.TRADE_ACCOUNT_RACE_SCREENSHOTS) {
        const dir = process.env.TRADE_ACCOUNT_RACE_SCREENSHOTS;
        await mkdir(dir, { recursive: true });
        await page.screenshot({ path: `${dir}/${device}.png`, animations: 'disabled' });
      }
      assert.equal(await account.count(), 1);
      assert.equal(await account.getAttribute('open'), null, 'a slow Account must not interrupt My orders');
      assert.equal(await orders.isVisible(), true);
      await orders.locator('[data-close]').click();

      // Even after the user leaves the other view, the original opening is obsolete.
      finish = await begin();
      await openWholesaleOrders(page);
      await orders.locator('[data-close]').click();
      await finish('Still obsolete after closing My orders');
      assert.equal(await account.getAttribute('open'), null, 'closing My orders does not resume a superseded opening');

      finish = await begin();
      await openWholesaleOrders(page);
      await finish({ error: 'Old Account timeout fixture' });
      assert.doesNotMatch(await page.locator('#toast').textContent(), /Old Account timeout fixture/);
      await orders.locator('[data-close]').click();
      finish = await begin();
      await finish({ error: 'Current Account timeout fixture' });
      assert.match(await page.locator('#toast').textContent(), /Current Account timeout fixture/);
      assert.equal(await account.getAttribute('open'), null);

      // Reopening Account expressly is allowed; an older reply cannot overwrite that draft.
      const finishOld = await begin();
      finish = await begin();
      await finish('Latest fixture buyer');
      await account.waitFor();
      assert.equal(await contact.inputValue(), 'Latest fixture buyer');
      await contact.fill('Retain this unsaved edit');
      await finishOld('Older fixture buyer');
      assert.equal(await contact.inputValue(), 'Retain this unsaved edit');

      // Checkout's intentional Review → Account handoff still works and keeps the basket.
      await account.locator('[data-close]').click();
      await page.getByRole('button', { name: 'Close without saving' }).click();
      await page.locator('.product-config button[type=submit]').first().click();
      await openWholesaleBasket(page);
      await page.locator('#review-order').click();
      const review = page.locator('#review-dialog');
      await review.waitFor();
      finish = await begin(async () => {
        // The guard can verify the session as Account opens. Let its request arrive first.
        const guard = page.waitForRequest(request => new URL(request.url()).pathname === '/api/wholesale/session'
          && request.headers()['x-sc-session-check'] === '1');
        await page.evaluate(() => { void SC.ensureSession({ force: true, afterPending: true }); });
        await guard;
        await review.locator('#review-account').click();
      });
      assert.equal(await review.getAttribute('open'), null);
      await finish('Checkout fixture buyer');
      await account.waitFor();
      assert.equal(await contact.inputValue(), 'Checkout fixture buyer');
      await account.locator('[data-close]').click();
      assert.equal(await page.locator('#review-order').isEnabled(), true);
    } finally {
      waiting.forEach(release => release('unused fixture'));
      await context.close();
    }
  });
}
