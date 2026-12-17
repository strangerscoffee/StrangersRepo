import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const business = 'harbour-layout-qa';
const businessName = 'Harbour Coffee and Bakery';
const contactEmail = 'superlongcustomeraccountscontact@harbourcoffeelayout.example';
const shop = 'layla-layout-qa';
const shopName = 'Layla Brook';
const market = '29bc44f0-e1bd-493b-bd67-9ba8d0082751';
const dispatch = 'WS-' + 'A'.repeat(32);
const tabOrder = 'WS-' + 'B'.repeat(32);
const tracking = 'AB123456789GB';
const accountHref = `${admin}/#crm/customers/${encodeURIComponent(`wholesale:${business}`)}`;
const accountApi = `/api/admin/crm/customers/${encodeURIComponent(`wholesale:${business}`)}/account`;
const day = ms => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);

async function seed(fixture) {
  const call = async (path, method, body) => {
    const response = await fixture.request(admin, path, method, body, fixture.cookie);
    assert.ok(response.ok, `${path} returned ${response.status}: ${await response.clone().text()}`);
    return response.json();
  };
  const switches = ['workspace', 'overview', 'customers', 'activity', 'followups', 'insights', 'sources.wholesale', 'sources.consumer',
    'account.billing', 'account.shipping', 'account.ledger', 'account.people', 'account.access', 'account.tab', 'account.rules', 'account.buying', 'account.preferences'];
  for (const id of switches) await call(`/api/admin/crm/features/${id}`, 'PUT', { enabled: true });

  const db = await fixture.runtime.getD1Database('DB');
  const now = Date.now();
  await db.prepare('UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=?').bind(now).run();
  const save = (kind, id, data) => db.prepare('INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES (?,?,?,1,?)')
    .bind(kind, id, JSON.stringify(data), now).run();
  const riverside = { id: 'primary', name: 'Riverside', address: '2 Harbour Walk', postcode: 'NR1 1AA', contact: 'Drew', phone: '' };
  const branch = { id: market, name: 'Market Hall', address: '18 Market Lane', postcode: 'NR2 1AA', contact: 'Ren', phone: '' };
  await save('customer', business, { business: businessName, status: 'Active', contact: 'Drew', email: contactEmail,
    accountsEmail: contactEmail, address: riverside.address, postcode: riverside.postcode, paymentTerms: 'net-30', locations: [riverside, branch],
    royalMailService: 'TPN24', defaultLocationId: 'primary', autoTab: true });
  const lines = [{ productId: 'brazil', title: 'Brazil Fazenda Bom Jesus Natural', pack: 'kilo', packLabel: '1 kg bag',
    grind: 'beans', grindLabel: 'Beans', quantity: 2, price: 1800, grams: 1000 }];
  const order = { customerId: business, business: businessName, delivery: 'Delivery', locationId: market, locationSnapshot: branch,
    status: 'Dispatched', preview: false, createdAt: now - 3 * 86400000, dispatchDate: day(now - 2 * 86400000),
    lines, grams: 2000, packs: 2, pence: 3600, totalPence: 3600,
    trackingUrl: `https://www.royalmail.com/track-your-item#/tracking-results/${tracking}` };
  await save('order', dispatch, order);
  await save('order', tabOrder, { ...order, trackingUrl: undefined, createdAt: now - 86400000, status: 'Ready',
    tab: { addedAt: now - 3600000 }, reference: 'HB-TAB-1025' });
  const invoice = { orderId: dispatch, customerId: business, orderReference: dispatch,
    invoiceDate: day(now - 86400000), supplyDate: order.dispatchDate, dueDate: day(now + 28 * 86400000),
    seller: { legalName: 'Strangers Coffee Company', address: 'Norwich' }, billTo: { name: businessName, address: riverside.address, postcode: riverside.postcode },
    deliveryLocation: branch, priceBasis: 'inclusive', paymentTerms: { id: 'net-30', label: '30 days from invoice', note: '' },
    paymentInstructions: 'Pay by bank transfer.', totals: { netPence: 3600, vatPence: 0, grossPence: 3600 },
    lines: [{ kind: 'coffee', description: lines[0].title, quantity: 2, unitPricePence: 1800, rateId: 'zero', rateLabel: 'Zero rate',
      vatBasisPoints: 0, netPence: 3600, vatPence: 0, grossPence: 3600, packLabel: '1 kg', grindLabel: 'Beans' }],
    vatBreakdown: [{ rateId: 'zero', rateLabel: 'Zero rate', basisPoints: 0, netPence: 3600, vatPence: 0, grossPence: 3600 }] };
  await db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES ('SC-8010',?,?,?, ?,?,'Local reviewer')`).bind(dispatch, business, 'consolidation-review', JSON.stringify(invoice), now).run();
  const contents = lines.map(line => JSON.stringify([line.productId, line.pack, line.grind, line.quantity, line.grams]));
  const fingerprint = createHash('sha256').update(JSON.stringify([business, market, businessName, 'Delivery', branch.address,
    branch.postcode, branch.contact, order.grams, contents])).digest('base64');
  const labelAt = now - 86400000;
  await db.prepare(`INSERT INTO wholesale_royal_mail_shipments (order_id,state,operation,order_version,provider_id,tracking_number,weight_grams,
      updated_at,requested_at,label_downloaded_at,booking_connection,service_code,destination_address,destination_postcode,shipping_fingerprint)
    VALUES (?,'labelled','fixture',1,98,?,2000,?,?,?,'fixture','TPN24','18 Market Lane','NR2 1AA',?)`)
    .bind(dispatch, tracking, labelAt, labelAt, labelAt, fingerprint).run();
  const history = { reference: dispatch, at: order.createdAt, status: 'Dispatched', totalPence: 3600, test: false, payment: 'unverified', netPaidPence: null };
  for (const [source, id, name, email, orders] of [
    ['wholesale', business, businessName, contactEmail, [history]],
    ['consumer', shop, shopName, 'layla@example.test', []],
  ]) {
    await db.prepare(`INSERT INTO crm_profiles (source,generation,external_id,name,sort_name,email,status,order_count,last_order_at,orders_json)
      VALUES (?,1,?,?,?,?,'active',?,?,?)`)
      .bind(source, id, name, name.toLowerCase(), email, orders.length, orders[0]?.at ?? null, JSON.stringify(orders)).run();
  }
  await call(`${accountApi}/records/${crypto.randomUUID()}`, 'PUT', {
    kind: 'contact', title: 'Ren at Market Hall', role: 'Delivery', email: 'market@harbourcoffeelayout.example', locations: [market],
    branch: 'all', revision: 0, complete: false,
  });
  return call;
}

async function fit(page, label) {
  const overflow = await page.evaluate(() => {
    if (document.documentElement.scrollWidth > innerWidth) return 'document overflows';
    const actions = document.querySelectorAll('main :is(.crm-directory-row,.ac-button,.ac-mobile-nav select,.ac-top select),dialog[open] .ac-button');
    for (const control of actions) {
      const bounds = control.getBoundingClientRect();
      if (bounds.width && (bounds.left < -1 || bounds.right > innerWidth + 1 || bounds.height < 43)) return control.outerHTML.slice(0, 130);
    }
    return null;
  });
  assert.equal(overflow, null, label);
}

test('Customers layout keeps source, branch, and parcel context through phone and desktop navigation', async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const call = await seed(fixture);
  const booked = await call(`${accountApi}/shipping/order/${dispatch}?branch=${market}`);
  assert.equal(booked.parcels[0]?.trackingNumber, tracking, JSON.stringify(booked.parcels));
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const snapshots = process.env.CRM_CONSOLIDATION_SCREENSHOTS;
  if (snapshots) await mkdir(snapshots, { recursive: true });

  for (const [width, height, colorScheme] of [[320, 780, 'dark'], [390, 844, 'light'], [1440, 950, 'light']]) {
    const context = await openLocalBrowser(fixture, browser, { width, height }, true, { hasTouch: width < 600 });
    const page = await context.newPage();
    try {
      page.setDefaultTimeout(10000);
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const fitScreen = async name => {
        await fit(page, `${width}px ${name}`);
        if (snapshots) {
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.screenshot({ path: `${snapshots}/${width}-${name}.png`, animations: 'disabled' });
        }
      };

      await page.goto(`${admin}/#crm/customers`);
      const commercial = page.getByRole('link', { name: new RegExp(businessName) });
      const retail = page.getByRole('link', { name: new RegExp(shopName) });
      await commercial.waitFor();
      const addCustomer = page.getByRole('link', { name: 'Add customer', exact: true });
      await addCustomer.waitFor();
      assert.equal(await page.locator('.crm-heading-tools [data-crm-add-customer]').count(), 1);
      assert.equal(await addCustomer.getAttribute('href'), '#crm/customers/new');
      assert.equal(await page.locator('#main').getByText(/^(?:New|Add) customer$/i).count(), 1, 'one customer creation action in the directory');
      assert.equal(await page.locator('.crm-direct[href="#payment-hub/payments"]').count(), 1);
      assert.match(await commercial.innerText(), /Wholesale/i);
      assert.match(await retail.innerText(), /Consumer/i);
      const source = page.getByRole('group', { name: 'Source', exact: true });
      const allSourceBounds = await source.getByRole('button', { name: 'All', exact: true }).boundingBox();
      assert.ok(allSourceBounds.width >= 44 && allSourceBounds.height >= 44, 'source controls have a 44 px touch target');
      await source.getByRole('button', { name: 'Consumer', exact: true }).click();
      await retail.waitFor();
      assert.equal(await commercial.count(), 0);
      await source.getByRole('button', { name: 'All', exact: true }).click();
      await commercial.waitFor();
      const layouts = await page.evaluate(() => [...document.styleSheets].filter(sheet => sheet.href).map(sheet => new URL(sheet.href).pathname));
      assert.ok(layouts.some(path => path.endsWith('/admin/crm-account-consolidation.css')), layouts.join(', '));
      await fitScreen('directory');
      const directoryLayout = await commercial.evaluate(row => {
        const bounds = selector => row.querySelector(selector).getBoundingClientRect();
        const email = row.querySelector('.crm-directory-email');
        return {
          email: email?.textContent,
          identityWidth: bounds('.crm-directory-identity').width,
          rowWidth: row.getBoundingClientRect().width,
          activityWidth: bounds('.crm-directory-activity').width,
          statusTop: bounds('.crm-directory-status').top,
          sourceTop: bounds('.crm-directory-source').top,
          sourceLeft: bounds('.crm-directory-source').left,
          sourceHeadingLeft: row.closest('.crm-directory').querySelector('.crm-directory-columns > :nth-child(2)').getBoundingClientRect().left,
        };
      });
      assert.equal(directoryLayout.email, contactEmail);
      if (width === 320) {
        assert.ok(directoryLayout.identityWidth >= directoryLayout.rowWidth - 12, 'identity spans the row at 320 px');
        assert.ok(directoryLayout.activityWidth >= 150, 'activity has room for a date at 320 px');
        assert.ok(Math.abs(directoryLayout.sourceTop - directoryLayout.statusTop) < 8, 'source and status share a line');
      }
      if (width >= 1024) {
        assert.ok(Math.abs(directoryLayout.sourceLeft - directoryLayout.sourceHeadingLeft) < 1, 'source shares a track with its heading');
      }

      const tools = page.locator('.crm-directory-tools summary');
      const toolsLink = page.getByRole('button', { name: 'Import from QuickBooks', exact: true });
      assert.equal(await toolsLink.isVisible(), false);
      await tools.scrollIntoViewIfNeeded();
      const layout = () => page.locator('.crm-directory-tools summary, .crm-directory-row').evaluateAll(nodes =>
        nodes.map(node => [node.offsetLeft, node.offsetTop, node.offsetWidth, node.offsetHeight]));
      const closed = await layout();
      await tools.click();
      await toolsLink.waitFor();
      await fit(page, `${width}px directory tools`);
      if (snapshots) await page.screenshot({ path: `${snapshots}/${width}-tools.png`, animations:'disabled' });
      assert.deepEqual(await layout(), closed, 'opening directory tools leaves the button and customers in place');
      await toolsLink.press('Escape');
      assert.equal(await toolsLink.isVisible(), false);
      assert.ok(await tools.evaluate(node => node === document.activeElement));
      await tools.press('Enter');
      await toolsLink.waitFor();
      await page.locator('.crm-directory-heading p').first().click();
      assert.equal(await toolsLink.isVisible(), false);
      const searchBox = page.getByRole('searchbox', { name:'Search customers' });
      await searchBox.press('ArrowDown');
      assert.ok(await commercial.evaluate(node => node === document.activeElement));
      await page.keyboard.press('ArrowDown');
      assert.ok(await retail.evaluate(node => node === document.activeElement));
      await page.keyboard.press('Escape');
      assert.ok(await searchBox.evaluate(node => node === document.activeElement));
      await searchBox.press('ArrowDown');
      await page.keyboard.press('Enter');
      await page.getByRole('heading', { name: businessName, exact: true }).waitFor();
      const overview = page.locator('.ac-overview-grid');
      await overview.getByText(contactEmail, { exact: true }).waitFor();
      await overview.getByText('Ren at Market Hall', { exact: true }).waitFor();
      assert.equal(await overview.getByRole('link', {name:contactEmail, exact:true}).getAttribute('href'), 'mailto:'+encodeURIComponent(contactEmail));
      assert.equal(await overview.getByRole('link', {name:'market@harbourcoffeelayout.example'}).getAttribute('href'), 'mailto:market%40harbourcoffeelayout.example');
      await fitScreen('account');
      const policy = await overview.getByRole('link', { name: 'Edit accounts email' }).getAttribute('href');
      assert.match(policy, /tool=policy&customer=harbour-layout-qa&branch=all/);
      await overview.getByRole('button', { name: 'Manage contacts' }).click();
      await page.getByRole('button', { name: 'Add contact', exact: true }).waitFor();

      await page.goto(`${accountHref}?tab=people&branch=${market}`);
      // The contact is already visible under All locations. Wait for the requested
      // branch to render after the hash change before checking the contact again.
      await page.waitForFunction(id => document.querySelector('.ac-top select')?.value === id, market);
      await page.getByText('Ren at Market Hall', { exact: true }).waitFor();
      assert.equal(await page.getByLabel('Location', { exact: true }).inputValue(), market);
      await fitScreen('people');
      await page.getByLabel('Location', { exact: true }).selectOption('primary');
      assert.equal(await page.getByText('Ren at Market Hall', { exact: true }).count(), 0);

      await page.goto(`${accountHref}?tab=billing`);
      const change = page.getByRole('button', { name: 'Change service', exact: true });
      await change.waitFor();
      await fitScreen('billing');
      await page.getByRole('link', { name: 'Open billing in Payment Hub' }).click();
      await page.waitForURL(url => url.hash.startsWith('#payment-hub/invoices?tool=account&'));
      await page.getByRole('button', { name: 'Preview statement' }).click();
      const statement = page.getByRole('dialog', { name: 'Account statement' });
      await statement.getByText('SC-8010', { exact: true }).waitFor();
      await fitScreen('statement');
      await statement.getByRole('button', { name: 'Done', exact: true }).click();
      await page.getByRole('link', { name: /Customer billing/ }).click();
      await change.waitFor();
      if (width === 390) {
        await change.click();
        const dialog = page.getByRole('dialog', { name: 'Change Royal Mail service' });
        await dialog.getByLabel('Business service').selectOption('TPS48');
        await fitScreen('service-editor');
        await dialog.getByRole('button', { name: 'Save business service' }).click();
        await dialog.waitFor({ state: 'hidden' });
        assert.equal((await call(`${accountApi}/shipping/service`)).serviceCode, 'TPS48');
      }

      await page.goto(`${accountHref}?tab=history&order=${dispatch}&branch=${market}`);
      await page.getByRole('heading', { name: 'Parcel evidence', exact: true }).waitFor();
      await page.getByRole('link', { name: `Track parcel ${tracking} on Royal Mail` }).waitFor();
      const evidence = page.locator('.ac-shipping-box');
      assert.match(await evidence.innerText(), /18 Market Lane/);
      assert.match(await evidence.innerText(), /TPN24/);
      assert.match(await evidence.innerText(), /No confirmed scan/);
      assert.match(await evidence.innerText(), /No check recorded/);
      await fitScreen('parcel-evidence');

      if (width < 600) await page.getByLabel('Account section', { exact: true }).selectOption('Coffee & orders');
      else await page.getByRole('navigation', { name: 'Account sections' }).getByRole('button', { name: 'Coffee & orders', exact: true }).click();
      await page.getByText('HB-TAB-1025', { exact: true }).waitFor();
      await fitScreen('ordering');

      await page.goto(`${admin}/#crm/customers/${encodeURIComponent(`consumer:${shop}`)}`);
      await page.getByRole('heading', { name: shopName, exact: true }).waitFor();
      assert.equal(await page.getByLabel('Location', { exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Change service', exact: true }).count(), 0);
      await fitScreen('consumer');
      if (width === 390) {
        await page.goto(`${admin}/#crm/customers`);
        await addCustomer.click();
        await page.locator('#wCustomerForm').getByRole('heading', { name: 'Add customer' }).waitFor();
        await fitScreen('new-customer');
      }
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
});
