import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { admin, startEditorFixture, openLocalBrowser } from './editor-integration-fixture.mjs';

async function overviewContrasts(page, { hash, source, name, colorScheme }) {
  const result = await page.waitForFunction(({ hash, source, name, colorScheme, previous }) => {
    const selector = `.ac-workspace[data-source="${source}"][data-overview="true"] .ac-hero`;
    const hero = document.querySelector(selector);
    if (location.hash !== hash || !matchMedia(`(prefers-color-scheme: ${colorScheme})`).matches ||
        !hero?.isConnected || hero.querySelector('h1')?.textContent !== name) {
      previous.hero = null;
      return;
    }
    const bounds = hero.getBoundingClientRect();
    const stable = previous.hero === hero && ['x', 'y', 'width', 'height'].every(key => bounds[key] === previous.bounds[key]);
    previous.hero = hero;
    previous.bounds = bounds;
    if (!stable || !bounds.width || !bounds.height) return;

    // Let Chromium convert computed CSS colors, including modern color spaces, to sRGB.
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const pixel = canvas.getContext('2d', { willReadFrequently: true });
    function rgba(value) {
      if (!CSS.supports('color', value)) throw new Error(`Cannot measure CSS color "${value}"`);
      pixel.clearRect(0, 0, 1, 1);
      pixel.fillStyle = value;
      pixel.fillRect(0, 0, 1, 1);
      return Array.from(pixel.getImageData(0, 0, 1, 1).data, channel => channel / 255);
    }
    function over([r, g, b, alpha], background) {
      return [r, g, b].map((channel, index) => channel * alpha + background[index] * (1 - alpha));
    }
    function luminance(rgb) {
      const [r, g, b] = rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return r * 0.2126 + g * 0.7152 + b * 0.0722;
    }
    function surfaces(element) {
      if (!element) throw new Error('Could not find an opaque background under the account header');
      const { backgroundColor, backgroundImage } = getComputedStyle(element);
      const base = rgba(backgroundColor);
      const behind = () => base[3] === 1 ? [base] : surfaces(element.parentElement).map(surface => over(base, surface));
      if (backgroundImage === 'none') return behind();

      const gradient = backgroundImage.match(/^linear-gradient\((.+)\)$/);
      if (!gradient) throw new Error(`Cannot measure account header background "${backgroundImage}"`);
      // Computed color functions can contain commas, so split only between gradient arguments.
      const stops = gradient[1].split(/,(?![^()]*\))/).flatMap(stop => {
        const [color] = stop.trim().match(/^[\w-]+\([^()]*\)|^\S+/);
        return CSS.supports('color', color) ? [rgba(color)] : [];
      });
      if (stops.length < 2) throw new Error(`Could not find color stops in "${backgroundImage}"`);
      return stops.flatMap(stop => stop[3] === 1 ? [stop] : behind().map(surface => over(stop, surface)));
    }
    return Array.from(hero.querySelectorAll('h1, .ac-eyebrow, .ac-monogram, p, dt, dd'), element => {
      const ink = rgba(getComputedStyle(element).color);
      const ratios = surfaces(element).map(surface => {
        const background = luminance(surface);
        const foreground = luminance(over(ink, surface));
        return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
      });
      return [element.textContent, Math.min(...ratios)];
    });
  }, { hash, source, name, colorScheme, previous: {} });
  try {
    return await result.jsonValue();
  } finally {
    await result.dispose();
  }
}

test('History shows supported figures and labels whole-account activity at every location', async t => {
  const fixture = await startEditorFixture({ assetsDirectory: process.env.STRANGERS_TEST_ASSETS_DIRECTORY });
  t.after(() => fixture.stop());
  for (const feature of ['workspace', 'customers', 'sources.wholesale', 'sources.consumer', 'activity', 'insights', 'account.tasks']) {
    const response = await fixture.request(admin, '/api/admin/crm/features/' + feature, 'PUT', { enabled: true }, fixture.cookie);
    assert.ok(response.ok, feature);
  }
  const db = await fixture.runtime.getD1Database('DB');
  const now = Date.now();
  await db.prepare('UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=?').bind(now).run();
  const reference = 'WS-' + 'ABCDEF'.repeat(15);
  const gross = 123456789012;
  const account = 'history-coffee';
  const branch = '3de48494-a841-46c2-af6c-380d74b6b380';
  const business = {
    business: 'History Coffee', status: 'Active', address: '12 Riverside Road', postcode: 'NR1 2AA',
    locations: [{ id: branch, name: 'Market Hall', address: '18 Market Lane', postcode: 'NR2 1AA' }],
  };
  for (const [id, name] of [[account, business.business], ['sparse-history', 'Sparse History Coffee']]) {
    await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)")
      .bind(id, JSON.stringify({ ...business, business: name }), now).run();
  }
  const orders = Array.from({ length: 5 }, (_, i) => ({
    reference: i ? 'WS-HISTORY-' + i : reference,
    at: now - (1 + 7 * i) * 86_400_000,
    status: 'Dispatched', payment: 'paid', test: false,
    totalPence: i ? 14900 : gross, netPaidPence: i ? 14900 : gross - 500,
  }));
  async function profile(source, id, name, history) {
    await db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,last_order_at,orders_json)
      VALUES(?,1,?,?,?,?,'active',?,?,?)`)
      .bind(source, id, name, name.toLowerCase(), id + '@example.test', history.length, history[0]?.at ?? null, JSON.stringify(history)).run();
  }
  await profile('wholesale', account, business.business, orders);
  await profile('wholesale', 'sparse-history', 'Sparse History Coffee', orders.slice(1, 2));
  await profile('consumer', 'preview-history', 'Preview History', [{
    at: orders[0].at, reference: 'SC-PREVIEW-101', status: 'Delivered', payment: 'test', test: true,
    totalPence: 1200, netPaidPence: null,
  }]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const output = process.env.CRM_HISTORY_SCREENSHOTS;
  if (output) await mkdir(output, { recursive: true });
  for (const [device, width, height] of [['desktop', 1440, 980], ['phone', 390, 844]]) {
    const context = await openLocalBrowser(fixture, browser, { width, height }, true, { hasTouch: device === 'phone' });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.emulateMedia({ colorScheme: device === 'phone' ? 'dark' : 'light' });
    const pattern = page.locator('.crm-card').filter({ has: page.getByRole('heading', { name: 'Purchase pattern' }) });
    const activity = page.locator('.crm-card').filter({ has: page.getByRole('heading', { name: 'Order activity' }) });
    const go = async (source, id, name, tab = '') => {
      const hash = '#crm/customers/' + encodeURIComponent(source + ':' + id) + tab;
      await page.goto(admin + '/' + hash);
      const workspace = page.locator(`.ac-workspace[data-source="${source}"][data-overview="${!tab}"]`)
        .filter({ has: page.getByRole('heading', { level: 1, name, exact: true }) });
      await workspace.locator('.ac-hero h1').waitFor();
      return hash;
    };
    async function capture(state) {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), device + ' ' + state);
      if (output) await page.screenshot({ path: output + '/' + device + '-' + state + '.png', fullPage: true, animations: 'disabled' });
    }

    await go('wholesale', account, business.business, '?tab=history');
    await page.getByLabel('Location', { exact: true }).selectOption(branch);
    await capture('full');
    for (const card of [activity, pattern]) await card.getByText(/Across all account locations/).waitFor();
    assert.equal(await activity.getByRole('listitem').count(), orders.length);
    const order = activity.getByRole('listitem').filter({ hasText: reference });
    for (const text of [reference, 'Dispatched', 'Paid', '£1,234,567,890.12', '£1,234,567,885.12 paid']) {
      await order.getByText(text, { exact: true }).waitFor();
    }
    for (const text of ['Average net paid', 'Average interval', 'Expected next order', /Expected window/,
      /Estimated next 90 days/, /High confidence.*recent intervals between fulfilled orders/]) {
      await pattern.getByText(text).waitFor();
    }
    await go('wholesale', 'sparse-history', 'Sparse History Coffee', '?tab=history');
    await capture('sparse');
    await pattern.getByText('Average net paid', { exact: true }).waitFor();
    await pattern.getByText('There is too little recent order history for a forecast.').waitFor();
    assert.equal(await pattern.locator('dt').count(), 1);
    await go('consumer', 'preview-history', 'Preview History', '?tab=history');
    await capture('preview');
    await pattern.getByText('Test orders appear in history. Forecasts need live purchases.').waitFor();
    assert.equal(await pattern.locator('dt').count(), 0);
    await activity.getByText('SC-PREVIEW-101', { exact: true }).waitFor();
    await activity.getByText('Delivered', { exact: true }).waitFor();
    await activity.getByText('Test order', { exact: true }).waitFor();
    for (const [source, id, name] of [['consumer', 'preview-history', 'Preview History'], ['wholesale', account, business.business]]) {
      const hash = await go(source, id, name);
      for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        const contrasts = await overviewContrasts(page, { hash, source, name, colorScheme });
        await capture(source + '-overview-' + colorScheme);
        for (const [label, ratio] of contrasts) {
          assert.ok(ratio >= 4.5, `${device} ${source} ${colorScheme} ${label}: ${ratio.toFixed(2)}:1`);
        }
      }
    }
    await context.close();
  }
});
