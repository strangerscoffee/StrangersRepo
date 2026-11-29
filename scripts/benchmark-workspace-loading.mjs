// Run with Node 24 and Playwright. Build both local checkouts first (npm run build).
// node scripts/benchmark-workspace-loading.mjs /path/to/baseline /path/to/candidate [rounds] [staff|default]
// Each Worker uses a disposable local database. Output is JSON Lines, one row per cold or repeat visit.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const [before, after, repetitions = '7', profile = 'default'] = process.argv.slice(2);
const rounds = Number(repetitions);
if (!before || !after || !Number.isInteger(rounds) || rounds < 1) {
  throw new Error('Supply the baseline directory, candidate directory and a positive run count.');
}
if (!['default', 'staff'].includes(profile)) throw new Error('Choose the default or staff benchmark profile.');
const totalCustomers = 60, totalOrders = 180, colleagues = 24;
const targetOrder = 'WS-00000000000000000000000000000001';
const otherOrder = 'WS-00000000000000000000000000000004';
const now = Date.now();
const series = count => 'WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<' + count + ')';
const quote = value => "'" + String(value).replaceAll("'", "''") + "'";

async function fixture(directory) {
  const { startServer, SETUP_CODE } = await import(pathToFileURL(join(resolve(directory), 'test/harness.mjs')));
  const server = await startServer({ writeLimit: 4000 });
  async function request(path, data, cookie = '', method = 'POST') {
    const res = await fetch(server.base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(data) });
    assert.ok(res.ok, path + ' ' + res.status);
    return { data: await res.json(), cookie: res.headers.getSetCookie().find(line => /^sfbb_session=[\w-]/.test(line))?.split(';')[0] };
  }
  try {
    const { cookie: admin } = await request('/api/auth/setup', { name: 'Timing owner', username: 'timing.owner', password: 'timing-local-123', code: SETUP_CODE });
    const { data: { user } } = await request('/api/admin/users', { name: 'Timing staff', username: 'timing.staff', password: 'temporary-timing-123', role: 'staff' }, admin);
    const { cookie: staff } = await request('/api/auth/change', { username: 'timing.staff', password: 'temporary-timing-123', newPassword: 'changed-timing-123' });
    assert.ok(staff && admin);
    if (profile === 'staff') {
      await request('/api/admin/users/' + user.id + '/orders-access', { enabled: true, ifVersion: 0 }, admin, 'PUT');
      await request('/api/rota/leave/settings', { enabled: true, yearStart: '04-01', bankHolidayPolicy: 'credit-worked', limits: {}, ifVersion: 0 }, admin, 'PUT');
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
      const year = Number(today.slice(0, 4)) - (today.slice(5) < '04-01' ? 1 : 0);
      await request('/api/rota/leave/allowances', {
        userId: user.id, from: year + '-04-01', to: (year + 1) + '-03-31', unit: 'days', entitlement: 28,
        weekly: [1, 1, 1, 1, 1, 0, 0], changeReason: 'Benchmark leave year', ifVersion: 0
      }, admin, 'PUT');
    }
    await request('/api/db/set', { path: 'settings/main', data: { units: [], opening: [{ id: 'o1', t: 'Check the brew scales' }], closing: [], weekly: [], closedDays: [], info: {}, startDate: '2020-01-01', startSet: true } }, admin);
    // Initialise the wholesale schema before seeding. All records are synthetic.
    assert.ok((await fetch(server.base + '/api/admin/wholesale', { headers: { cookie: admin } })).ok);
    server.sql([
      `${series(totalCustomers)} INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
       SELECT 'customer','customer-'||i,json_object('business','Timing Coffee '||i,'contact','Timing contact '||i,
       'phone','0000','address','Fixture road '||i,'postcode','NR1 1AA','delivery','Roastery collection','active',json('true')),1,${now}-i FROM n`,
      `${series(totalOrders)} INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
       SELECT 'order',printf('WS-%032X',i),json_object('customerId','customer-'||((i-1)%${totalCustomers}+1),'business','Timing Coffee '||((i-1)%${totalCustomers}+1),
       'delivery','Roastery collection','status',CASE WHEN i%3=0 THEN 'Dispatched' WHEN i%3=2 THEN 'Ready' ELSE 'New' END,
       'preview',json('false'),'reference','FIXTURE-'||i,'createdAt',${now}-i*1000,'grams',1000,'packs',1,'pence',1800,'totalPence',1800,'deliveryPence',0,
       'lines',json_array(json_object('productId','brazil','title','Brazil','pack','kilo','grind','beans','quantity',1,'grams',1000)),
       'customerSnapshot',json_object('business','Timing Coffee '||((i-1)%${totalCustomers}+1))),1,${now}-i*1000 FROM n`,
      `${series(colleagues)} INSERT INTO users(id,name,name_key,username,role,pin_hash,pin_salt,created_at,updated_at)
       SELECT 'worker-'||i,'Fixture colleague '||i,'fixture colleague '||i,'fixture.'||i,'staff','','',${now},${now} FROM n`,
      `${series(48)}, crew(u) AS (SELECT id FROM users WHERE role='staff') INSERT INTO rota_shifts(id,site,day,start,end,user_id,updated_at,updated_by)
       SELECT 'shift-'||i||'-'||u,'roastery',date('now',printf('%+d days',i-16)),'08:00','16:00',u,${now},'fixture' FROM n CROSS JOIN crew`,
      `${series(16)} INSERT INTO rota_shifts(id,site,day,start,end,updated_at,updated_by)
       SELECT 'open-'||i,'roastery',date('now',printf('+%d days',i)),
       CASE WHEN i%2=0 THEN '12:00' ELSE '16:00' END,'20:00',${now},'fixture' FROM n`,
      `INSERT OR IGNORE INTO rota_weeks(week,published_at) SELECT DISTINCT date(day,'-6 days','weekday 1'),${now} FROM rota_shifts`,
      ...['contacts', 'suppliers', 'allergens', 'deliveries', 'proveit', 'weeks'].map(kind => `${series(30)} INSERT INTO docs(path,collection,doc_id,data,updated_at,source,seq)
       SELECT ${quote(kind)}||'/'||printf('sample-%02d',i),${quote(kind)},printf('sample-%02d',i),
       json_object('name','Fixture record '||i,'date',date('now',printf('-%d days',i)),'notes','Synthetic shift record '||i),${now}-i,'web',i FROM n`),
      "UPDATE meta SET v=100 WHERE k='seq'",
    ].join(';\n'));
    assert.ok(user.id);
    return { server, admin, staff };
  } catch (error) { await server.stop(); throw error; }
}

const defaultJourneys = [
  { name: 'admin-to-order', path: '/admin', role: 'admin', mobile: true },
  { name: 'desktop-orders', path: '/admin#wholesale/orders', role: 'admin', mobile: false },
  { name: 'diary-today', path: '/#day', role: 'staff', mobile: true },
  { name: 'my-shifts', path: '/rota/#mine', role: 'staff', mobile: true },
];
const staffJourneys = [
  { name: 'staff-orders', path: '/orders', role: 'staff', mobile: true },
  { name: 'staff-packing-desk', path: '/orders', role: 'staff', mobile: false },
  { name: 'staff-customers', path: '/orders#customers', role: 'staff', mobile: true },
  ...defaultJourneys.filter(journey => journey.role === 'staff'),
  { name: 'staff-holidays', path: '/rota/#leave', role: 'staff', mobile: true },
];
const journeys = profile === 'staff' ? staffJourneys : defaultJourneys;
async function measure(browser, system, journey) {
  const context = await browser.newContext({
    viewport: journey.mobile ? { width: 393, height: 852 } : { width: 1440, height: 900 },
    isMobile: journey.mobile, hasTouch: journey.mobile, reducedMotion: 'reduce'
  });
  try {
    const [name, value] = system[journey.role].split('=');
    await context.addCookies([{ name, value, url: system.server.base }]);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 70, downloadThroughput: 5e6 / 8, uploadThroughput: 2e6 / 8, connectionType: 'cellular4g' });
    await page.addInitScript(({ journey, order, otherOrder }) => {
      const marks = {};
      window.benchmarkMarks = marks;
      if (journey === 'staff-orders') document.addEventListener('click', event => {
        const id = event.target.closest?.('#orderList [data-order-id]')?.dataset.orderId;
        if (id === order) marks.firstTap = Math.round(performance.now());
        if (id === otherOrder) marks.otherTap = Math.round(performance.now());
      }, true);
      const observe = () => {
        const record = key => { marks[key] ??= Math.round(performance.now()); };
        const main = document.querySelector('#main[aria-busy="false"]');
        if (journey === 'admin-to-order' && main?.querySelector('[data-act="overview-wholesale"]')) record('overview');
        if (main?.querySelector('button[data-act="wh-order"][data-id="' + order + '"]')) record('queue');
        if (journey === 'admin-to-order' && !document.querySelector('#scrim')?.hidden && document.querySelector('#sheetTitle')?.textContent === 'Order details') record('details');
        if (journey === 'diary-today' && document.querySelector('[data-panel="day"][aria-busy="false"]:not([inert])') &&
          document.querySelector('#openList')?.textContent.includes('Check the brew scales')) record('today');
        if (journey === 'my-shifts' && document.querySelector('body[data-page="mine"] #page[aria-busy="false"] .nextshift')) record('shifts');
        if (journey === 'staff-holidays' && document.querySelector('body[data-page="leave"] #page[aria-busy="false"] .leave-calendar-panel') &&
            document.querySelector('#leave_year')) record('holidays');
        const wholesale = document.querySelector('#ordersContent:not([hidden])');
        if (wholesale && !document.documentElement.hasAttribute('data-orders-locked')) {
          if (wholesale.querySelector('#orderList[aria-busy="false"] [data-order-id="' + order + '"]')) record('staffQueue');
          if (journey === 'staff-packing-desk' && wholesale.querySelector('#packingDesk .desk-panel-body')?.textContent.includes('Brazil')) record('packing');
          if (journey === 'staff-customers' && wholesale.querySelector('#customersView:not([hidden]) #customerList[aria-busy="false"]')?.textContent.includes('Timing Coffee 1')) record('customers');
          if (journey === 'staff-orders' && document.querySelector('#orderDetail')?.textContent.includes('Brazil')) {
            const id = document.querySelector('#orderDialog[open] #orderDetail .detail-id')?.textContent;
            if (id === order) record('staffDetails');
            if (id === otherOrder) record('otherDetails');
          }
        }
      };
      new MutationObserver(observe).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    }, { journey: journey.name, order: targetOrder, otherOrder });
    const samples = [];
    for (const visit of ['cold', 'repeat']) {
      // Returning from a blank document reuses public assets but starts a fresh authenticated page.
      if (visit === 'repeat') await page.goto('about:blank');
      await page.goto(system.server.base + journey.path, { waitUntil: 'commit' });
      const wait = key => page.waitForFunction(k => Number.isFinite(window.benchmarkMarks?.[k]), key, { timeout: 15000 });
      let last;
      if (journey.name === 'admin-to-order') {
        await wait('overview');
        await page.getByRole('button', { name: 'Open order queue' }).click();
        await wait('queue');
        await page.locator('button[data-act="wh-order"][data-id="' + targetOrder + '"]').first().click();
        last = 'details';
      } else if (journey.name === 'staff-orders') {
        await wait('staffQueue');
        await page.locator('#orderList [data-order-id="' + targetOrder + '"]').click();
        await wait('staffDetails');
        await page.locator('#doneOrder').click();
        await page.locator('#orderList [data-order-id="' + otherOrder + '"]').click();
        last = 'otherDetails';
      } else last = { 'desktop-orders': 'queue', 'diary-today': 'today', 'my-shifts': 'shifts',
        'staff-packing-desk': 'packing', 'staff-customers': 'customers', 'staff-holidays': 'holidays' }[journey.name];
      await wait(last);
      const sample = await page.evaluate(last => {
        const marks = window.benchmarkMarks;
        // Completed same-origin API bodies through the readiness milestone, excluding HTTP headers.
        const requests = performance.getEntriesByType('resource').filter(r =>
          r.responseEnd <= marks[last] + 1 && new URL(r.name).pathname.startsWith('/api/'));
        const bytes = entries => entries.reduce((sum, entry) => sum + entry.decodedBodySize, 0);
        return {
          marks, apiRequests: requests.length, apiBodyBytes: bytes(requests),
          wholesaleBodyBytes: bytes(requests.filter(entry => new URL(entry.name).pathname.startsWith('/api/admin/wholesale'))),
          diaryPollBytes: bytes(requests.filter(entry => new URL(entry.name).pathname === '/api/db/poll')),
          staffOrdersBodyBytes: bytes(requests.filter(entry => new URL(entry.name).pathname.startsWith('/api/staff-orders/'))),
          ...(marks.staffQueue === undefined ? {} : { queueBodyBytes: bytes(requests.filter(entry =>
            entry.responseEnd <= marks.staffQueue + 1 && new URL(entry.name).pathname.startsWith('/api/staff-orders/'))) }),
          scriptStyleBodyBytes: bytes(performance.getEntriesByType('resource').filter(entry =>
            entry.responseEnd <= marks[last] + 1 && /\.(?:js|css)$/.test(new URL(entry.name).pathname))),
        };
      }, last);
      samples.push({ visit, ...sample });
    }
    return samples;
  } finally { await context.close(); }
}
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const systems = [];
try {
  for (const directory of [before, after]) systems.push(await fixture(directory));
  for (let round = 1; round <= rounds; round++) {
    for (const journey of journeys) {
      for (const i of (round % 2 ? [0, 1] : [1, 0])) {
        const variant = i ? 'after' : 'before';
        const results = await measure(browser, systems[i], journey).catch(error => {
          throw new Error(`Round ${round}, ${variant}, ${journey.name}: ${error.message}`, { cause: error });
        });
        for (const result of results) {
          console.log(JSON.stringify({ round, variant, journey: journey.name, ...result }));
        }
      }
    }
  }
} finally {
  await browser.close();
  for (const system of systems) await system.server.stop();
}
