import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { startServer, SETUP_CODE } from './harness.mjs';
import { startQuickBooksProvider, quickBooksVars } from './quickbooks-provider.mjs';

const wholesale = '/api/admin/wholesale';
const quickbooks = wholesale + '/quickbooks';
const crm = '/api/admin/crm';
const realm = '1234567890';
const period = { from: '2025-01-01', to: '2025-12-31' };
const date = '2025-06-15';
const timestamp = date + 'T12:00:00Z';
const secret = 'PRIVATE FIXTURE MEMO AND EMAIL';
const localHistory = id => `${crm}/customers/${encodeURIComponent('wholesale:' + id)}/account/ledger/history`;
const accounting = `${wholesale}/insights/accounting?year=2025`;
const quoted = value => "'" + String(value).replaceAll("'", "''") + "'";

function transaction(kind, id, customerRef, number, net, gross, extra = {}) {
  return {
    Id: id, TxnDate: date, DocNumber: number,
    CustomerRef: { value: customerRef, name: 'North Roast Market' },
    CurrencyRef: { value: 'GBP' }, GlobalTaxCalculation: 'TaxExcluded',
    TotalAmt: gross / 100, TxnTaxDetail: { TotalTax: (gross - net) / 100 },
    ...(kind === 'Invoice' ? { Balance: gross / 100 } : {}),
    Line: [{ DetailType: 'SalesItemLineDetail', Amount: net / 100, SalesItemLineDetail: { Qty: 1, ItemRef: { value: '50' } } }],
    MetaData: { CreateTime: timestamp, LastUpdatedTime: timestamp }, PrivateNote: secret, BillEmail: { Address: secret },
    ...extra,
  };
}

function forms() {
  return {
    Invoice: [
      transaction('Invoice', '1100', '5', 'MARKET-INVOICE', 1000, 1200),
      ...Array.from({ length: 24 }, (_, n) => transaction('Invoice', String(1200 + n), '5', `MARKET-COFFEE-${n}`, 100, 120)),
      transaction('Invoice', '1300', '6', 'ANNEX-INVOICE', 20500, 24600),
      transaction('Invoice', '1400', '7', 'UNLINKED-CUSTOMER', 83250, 99900),
      transaction('Invoice', '1500', '9', 'AMBIGUOUS-CUSTOMER', 64750, 77700),
      transaction('Invoice', '16', '5', 'PAST-PERIOD', 750, 900, { TxnDate: '2024-12-31' }),
      transaction('Invoice', '1600', '5', 'CREATED-AFTER-CAPTURE', 750, 900, {
        MetaData: { CreateTime: '2099-01-01T12:00:00Z', LastUpdatedTime: '2099-01-01T12:00:00Z' },
      }),
      transaction('Invoice', '1700', '5', 'SITE-LINKED', 5000, 6000),
      transaction('Invoice', '1701', '5', 'SITE-OVERLAP', 7000, 8400),
      transaction('Invoice', '1800', '5', 'BAD-HEADER-VAT', 100, 120, { TxnTaxDetail: { TotalTax: 800 } }),
    ],
    SalesReceipt: [transaction('SalesReceipt', '1100', '5', 'MARKET-RECEIPT', 500, 600)],
    CreditMemo: [transaction('CreditMemo', '1100', '5', 'MARKET-CREDIT', 300, 360)],
    RefundReceipt: [transaction('RefundReceipt', '1100', '5', 'MARKET-REFUND', 200, 240)],
  };
}

function cookieOf(response) {
  return response.headers.getSetCookie().find(value => /^sf(?:bb|_wholesale)_session=[\w-]/.test(value))?.split(';')[0];
}

async function fixture(t, { scheduled = false } = {}) {
  const provider = await startQuickBooksProvider();
  let server;
  t.after(async () => { await server?.stop(); await provider.stop(); });
  server = await startServer({ scheduled, writeLimit: 5000, vars: ({ base }) => ({ ...quickBooksVars(provider.origin), QUICKBOOKS_REDIRECT_URI: base + quickbooks + '/callback' }) });
  let admin;
  // Synchronous Wrangler D1 fixture commands can outlast a pooled HTTP socket's keep-alive.
  async function call(method, path, body, cookie = admin, headers = {}) {
    const response = await fetch(server.base + path, {
      method, redirect: 'manual', headers: {
        'content-type': 'application/json', connection: 'close', ...(method !== 'GET' ? { origin: server.base } : {}),
        ...(cookie ? { cookie } : {}), ...headers,
      }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { /* OAuth redirects have no response body. */ }
    return { status: response.status, headers: response.headers, text, data, cookie: cookieOf(response) };
  }
  async function ok(method, path, body, cookie, headers) {
    const reply = await call(method, path, body, cookie, headers);
    assert.ok(reply.status >= 200 && reply.status < 300, `${method} ${path} ${reply.status}: ${reply.text}`);
    return reply;
  }
  admin = (await ok('POST', '/api/auth/setup', { name: 'QuickBooks history owner', username: 'owner', password: 'fixture-admin-password', code: SETUP_CODE }, null)).cookie;
  assert.ok(admin);
  const url = (action = '', environment = 'production') => quickbooks + '/history' + action + '?environment=' + environment;
  const history = async (method = 'GET', action = '', body) => (await ok(method, url(action), body)).data;
  const connection = async () => (await ok('GET', quickbooks + '/status?environment=production')).data.connection;
  async function connect() {
    const { data } = await ok('POST', quickbooks + '/connect?environment=production', {});
    const target = new URL(data.authorizeUrl);
    assert.equal(target.origin, provider.origin);
    const result = await call('GET', quickbooks + '/callback?' + new URLSearchParams({ code: 'test-code', realmId: provider.state.realmId || realm, state: target.searchParams.get('state') }));
    assert.equal(result.status, 303, result.text);
    const pending = await connection();
    await ok('POST', quickbooks + '/confirm?environment=production', { ifVersion: pending.version, vatNumber: 'GB123456789', confirmed: true });
    return connection();
  }
  async function customer(name, index, email = 'shared@example.test') {
    return (await ok('POST', wholesale + '/customers', {
      business: name, contact: 'Fixture buyer', email, address: `${index} Test Road`, postcode: 'NR1 1AA', status: 'Active',
    })).data.customer;
  }
  return { provider, server, admin, call, ok, url, history, connection, connect, customer };
}

async function ready(f, state) {
  assert.ok(state.draft?.id, JSON.stringify(state));
  const id = state.draft.id;
  for (let i = 0; i < 12 && state.draft.state !== 'ready'; i++) {
    state = await f.history('POST', '/next', { id });
    assert.equal(state.draft.id, id);
  }
  assert.equal(state.draft.state, 'ready', JSON.stringify(state));
  return state;
}

function providerQueries(provider, since = 0) {
  return provider.state.calls.slice(since).filter(call => call.path.endsWith('/query'))
    .map(call => new URLSearchParams(call.query).get('query'));
}

function assertReadOnly(provider, since, until = provider.state.calls.length) {
  const writes = provider.state.calls.slice(since, until).filter(call => call.method !== 'GET');
  assert.ok(writes.every(call => call.method === 'POST' && call.path === '/token'), JSON.stringify(writes.map(({ path, method }) => ({ path, method }))));
}

async function whileReading(f, read, change) {
  const { promise, resolve } = Promise.withResolvers();
  f.provider.state.readGate = { path: '/query', once: true, wait: promise };
  const before = f.provider.state.calls.length;
  const result = read();
  try {
    for (let i = 0; i < 500 && !providerQueries(f.provider, before).length; i++) await delay(10);
    assert.ok(providerQueries(f.provider, before).length, 'a provider GET was held in flight');
    await change();
  } finally {
    f.provider.state.readGate = null;
    resolve();
  }
  return result;
}

test('the first automatic history check becomes overdue even if the scheduler never starts', { timeout: 90000 }, async t => {
  const f = await fixture(t);
  await f.connect();
  // Simulate both the immediate background start and scheduled wake not acquiring
  // work. The real enable/disable route and its persisted trigger still run.
  f.server.sql(`CREATE TRIGGER fixture_no_history_wake BEFORE UPDATE OF lease ON qb_history_automation
    WHEN NEW.lease<>'' AND NEW.lease<>OLD.lease BEGIN SELECT RAISE(IGNORE); END`);
  const configure = (state,enabled,from=period.from) => f.history('POST','/automation',{enabled,from,
    realmId:state.realmId,connectionVersion:state.connectionVersion,ifVersion:state.automation.version});
  const beforeEnable = Date.now();
  const enabled = await configure(await f.history(),true);
  assert.equal(enabled.automation.overdue,false,'a new schedule has a grace period');
  assert.equal(enabled.draft,null);
  assert.equal(enabled.active,null);
  assert.ok(enabled.automation.nextAt>=beforeEnable && enabled.automation.nextAt<=Date.now(),'the first check is due immediately');
  assert.deepEqual([enabled.automation.lastAttempt,enabled.automation.lastProgress],[0,0]);
  // Simulate an already-enabled installation whose older settings had no due time.
  f.server.sql('UPDATE qb_history_automation SET next_at=0');
  const generation = f.server.sql("SELECT generation FROM quickbooks_connections WHERE environment='production'")[0].generation;
  const age = elapsed => f.server.sql(`UPDATE qb_history_feed_watch SET enabled_since=${Date.now()-elapsed}
    WHERE realm=${quoted(realm)} AND generation=${quoted(generation)}`);
  const since = f.provider.state.calls.length;
  age(14*60_000);
  assert.equal((await f.history('GET','/progress')).automation.overdue,false,'the first scheduled window has not elapsed');
  age(16*60_000);
  assert.equal((await f.history('GET','/progress')).automation.overdue,true,'a missing first check is visible');
  assert.equal((await f.history()).automation.overdue,true,'the initial Admin view and progress agree');
  f.server.sql(`UPDATE qb_history_automation SET last_attempt=${Date.now()-60_000}`);
  assert.equal((await f.history('GET','/progress')).automation.overdue,false,'a recent scheduler attempt keeps its own grace period');
  f.server.sql(`UPDATE qb_history_automation SET last_attempt=${Date.now()-16*60_000}, next_at=${Date.now()+60_000}`);
  assert.equal((await f.history('GET','/progress')).automation.overdue,false,'a future retry is still not overdue');
  const enabledSince = () => f.server.sql(`SELECT enabled_since FROM qb_history_feed_watch
    WHERE realm=${quoted(realm)} AND generation=${quoted(generation)}`)[0].enabled_since;
  const originalFeedStart = enabledSince();
  const beforeReset = Date.now();
  const reset = await configure(await f.history(),true,'2025-02-01');
  assert.equal(reset.automation.overdue,false,'the newly queued reconfiguration has its own grace period');
  assert.ok(reset.automation.nextAt>=beforeReset && reset.automation.nextAt<=Date.now(),'the reconfigured check is due immediately');
  assert.deepEqual([reset.automation.lastAttempt,reset.automation.lastProgress],[0,0],'no attempt has been made yet');
  assert.equal(f.server.sql('SELECT from_day FROM qb_history_automation')[0].from_day,'2025-02-01');
  assert.equal(enabledSince(),originalFeedStart,'reconfiguring history does not reset change-feed age');
  assert.equal((await f.history('GET','/progress')).automation.overdue,false);
  f.server.sql(`UPDATE qb_history_automation SET next_at=${Date.now()-16*60_000}`);
  assert.equal((await f.history('GET','/progress')).automation.overdue,true,'a reconfigured check can also become overdue');
  const paused = await configure(await f.history(),false);
  assert.equal(paused.automation.overdue,false,'stopped automation is never overdue');
  const restarted = await configure(paused,true);
  assert.equal(restarted.automation.overdue,false,'re-enabling starts a fresh grace period');
  assert.equal(f.provider.state.calls.length,since,'status and configuration do not start a provider read');
});

test('QuickBooks history denies unauthorized, foreign-origin and Sandbox requests before contacting the provider', { timeout: 90000 }, async t => {
  const f = await fixture(t);
  const staffCookies = await Promise.all(['staff', 'manager'].map(async role => {
    await f.ok('POST', '/api/admin/users', { name: 'History ' + role, username: role, role, password: 'temporary-history-password' });
    return (await f.ok('POST', '/api/auth/change', { username: role, password: 'temporary-history-password', newPassword: role + '-history-password' }, null)).cookie;
  }));
  const customer = await f.customer('Unprivileged Buyer Coffee', 1);
  const { data: account } = await f.ok('POST', `${wholesale}/customers/${customer.id}/account`, { username: 'history.buyer' });
  const buyer = (await f.ok('POST', '/api/wholesale/auth/change-password', { username: 'history.buyer', password: account.temporaryPassword, newPassword: 'history-buyer-password' }, null)).cookie;
  for (const cookie of [null, ...staffCookies, buyer]) {
    for (const [method, path, body] of [
      ['GET', f.url('/withheld')+'&id='+crypto.randomUUID()],
      ['GET', f.url('/withheld')+'&view=documents&customerRef=25&reasonCode=unconfirmed&id='+crypto.randomUUID()],
      ['GET', f.url('/aliases')], ['GET', f.url('/alias-customer')+'&quickbooksId=25'], ['PUT', f.url('/aliases'), {}], ['DELETE', f.url('/aliases'), {}],
      ['GET', f.url()], ['GET', f.url('/progress')], ['POST', f.url('/start'), period], ['PUT', f.url('/customer-link'), {}],
      ['POST', f.url('/automation'), { enabled:true }], ['POST', f.url('/next'), {}], ['POST', f.url('/publish'), {}], ['POST', f.url('/visibility'), {}], ['POST', f.url('/discard'), {}],
      ['GET', localHistory(customer.id)], ['GET', accounting],
    ]) {
      const reply = await f.call(method, path, body, cookie);
      assert.ok([401, 403].includes(reply.status), `${method} ${path} ${reply.status}: ${reply.text}`);
    }
  }
  assert.equal((await f.call('POST', f.url('/start'), period, f.admin, { origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await f.call('GET', f.url(), undefined, f.admin, { 'x-expected-user-id': 'other' })).status, 409);
  const status = await f.history();
  assert.equal(status.connected, false);
  assert.deepEqual([status.insights, status.customers, status.active, status.draft], [false, false, null, null]);
  assert.ok([400, 409].includes((await f.call('POST', f.url('/start', 'sandbox'), period)).status));
  assert.equal((await f.call('GET', f.url('/progress','sandbox'))).status,400);
  assert.equal((await f.call('GET', f.url('/withheld','sandbox')+'&id='+crypto.randomUUID())).status,400);
  assert.ok([400, 409].includes((await f.call('POST', f.url('/start'), period)).status));
  assert.deepEqual(f.provider.state.calls, []);
});

test('QuickBooks history captures a reviewed Live snapshot and isolates customer visibility, identity and accounting', { timeout: 120000 }, async t => {
  const f = await fixture(t);
  const transactions = forms();
  f.provider.state.historyTransactions = { production: transactions };
  const customerRefs = { '5': 'North Roast Market', '6': 'North Roast Market Annex', '7': 'North Roast Market', '9': 'North Roast Market' };
  for (const record of f.provider.state.customers) {
    if (!customerRefs[record.Id]) continue;
    record.DisplayName = customerRefs[record.Id];
    record.PrimaryEmailAddr = { Address: 'shared@example.test' };
  }
  const [market, annex, oldLinkA, oldLinkB] = await Promise.all([
    f.customer('North Roast Market', 1), f.customer('North Roast Market Annex', 2),
    f.customer('Old North Roast Market', 3), f.customer('Old North Roast Annex', 4),
  ]);
  for (const key of ['workspace', 'customers', 'sources.wholesale', 'account.billing', 'account.ledger']) {
    await f.ok('PUT', crm + '/features/' + key, { enabled: true });
  }
  await f.ok('POST', crm + '/sync', {});

  const live = await f.connect();
  const initial = await f.history();
  assert.equal(initial.connected, true);
  assert.equal(initial.connectionVersion, live.version);
  assert.deepEqual([initial.insights, initial.customers, initial.active, initial.draft], [false, false, null, null]);
  const link = (customer, quickbooksId, state) => ({ localId: customer.id, quickbooksId, ifVersion: state.mappingVersion, linkVersion: state.linkVersion,
    connectionVersion: state.connectionVersion, confirmed: true });
  const outbound = () => f.server.sql(`SELECT data,version FROM quickbooks_environment_mappings WHERE environment='production' AND realm_id=${quoted(realm)}`);
  const linkedMarket = await f.history('PUT', '/customer-link', link(market, '5', initial));
  assert.equal(linkedMarket.mappingVersion, initial.mappingVersion);
  assert.ok(linkedMarket.linkVersion > initial.linkVersion);
  assert.deepEqual(outbound(), [], 'a history confirmation leaves outbound accounting unconfigured');
  assert.equal((await f.call('PUT', f.url('/customer-link'), link(annex, '6', initial))).status, 409, 'a stale version cannot replace a newer customer link');
  assert.ok([400, 409].includes((await f.call('PUT', f.url('/customer-link'), link(annex, '5', linkedMarket))).status), 'the same remote customer cannot be linked to both businesses');

  const generation = f.server.sql("SELECT generation FROM quickbooks_connections WHERE environment='production'")[0].generation;
  const outboundData = JSON.stringify({ customerLinks: { [oldLinkB.id]: '9' }, coffeeItemId: '51', deliveryItemId: '50',
    taxMappings: [{ rateId: 'standard', basisPoints: 2000, taxCodeId: '3' }], termLinks: { 'net-30': '30' } });
  f.server.sql(`INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at)
    VALUES ('production',${quoted(realm)},${quoted(outboundData)},1,${Date.now()});`);
  const existing = await f.history();
  const linked = await f.history('PUT', '/customer-link', link(annex, '6', existing));
  assert.ok(linked.linkVersion > existing.linkVersion);
  assert.equal(linked.mappingVersion, existing.mappingVersion);
  assert.deepEqual(outbound(), [{ data: outboundData, version: 1 }], 'history confirmation preserves outbound mapping data and version');
  const invoice = grossPence => quoted(JSON.stringify({ invoiceDate: date, totals: { grossPence } }));
  // Reproduce a stale conflicting owner and two earlier site-issued documents, one exactly linked.
  f.server.sql(`INSERT INTO qb_history_links(realm,generation,local_id,remote_id,confirmed_at) VALUES
      (${quoted(realm)},${quoted(generation)},${quoted(oldLinkA.id)},'9',${Date.now()});
    UPDATE qb_history_link_versions SET version=version+1 WHERE realm=${quoted(realm)} AND generation=${quoted(generation)};
    INSERT INTO wholesale_invoices (invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by) VALUES
      ('SITE-LINKED','site-order-1',${quoted(market.id)},'site-invoice-1',${invoice(6000)},${Date.now()},'Fixture admin'),
      ('SITE-OVERLAP','site-order-2',${quoted(market.id)},'site-invoice-2',${invoice(8400)},${Date.now()},'Fixture admin');
    INSERT INTO quickbooks_exports (environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
      SELECT 'production',${quoted(realm)},'Fixture','',seq,'site-existing-1','fixture','{}','fixture','fixture','Fixture admin','{}','[]',${quoted(generation)},1,'linked','1700',${Date.now()},${Date.now()}
      FROM wholesale_invoices WHERE invoice_number='SITE-LINKED';`);

  const first = await f.history('POST', '/start', period);
  const id = first.draft.id;
  assert.ok(id);
  assert.equal((await f.history('POST', '/start', period)).draft.id, id);
  assert.equal((await f.call('POST', f.url('/start'), { ...period, from: '2025-01-02' })).status, 409);
  assert.deepEqual([first.active, first.insights, first.customers], [null, false, false]);
  assert.deepEqual((await f.ok('GET', localHistory(market.id))).data, { history: null });
  assert.deepEqual((await f.ok('GET', accounting)).data, { accounting: null });

  const startedAt = f.provider.state.calls.length;
  const progressed = await whileReading(f, () => f.call('POST', f.url('/next'), { id }), async () => {
    const concurrent = await f.call('POST', f.url('/next'), { id });
    assert.ok([200, 409].includes(concurrent.status), concurrent.text);
  });
  assert.equal(progressed.status, 200, progressed.text);
  assert.equal(progressed.data.draft.checked, 20, 'concurrent reads commit the same incoming page only once');
  const complete = await ready(f, progressed.data);
  assert.equal(complete.draft.id, id);
  assert.deepEqual(complete.draft.counts, { matched: 29, unmatched: 1, conflict: 2, duplicate: 1, unsupported: 1 });
  const readyCalls = f.provider.state.calls.length;
  assert.deepEqual(await f.history('POST', '/next', { id }), complete);
  assert.equal(f.provider.state.calls.length, readyCalls, 'replaying Next on a ready draft uses the existing review');
  const { data: review } = await f.ok('GET', f.url('/review') + '&id=' + id);
  assert.equal(review.reviewTotal, 5);
  assert.deepEqual(Object.fromEntries(review.review.map(row => [row.number, row.disposition])), {
    'SITE-LINKED': 'duplicate', 'SITE-OVERLAP': 'conflict', 'UNLINKED-CUSTOMER': 'unmatched',
    'AMBIGUOUS-CUSTOMER': 'conflict', 'BAD-HEADER-VAT': 'unsupported',
  });
  const matches = filter => f.ok('GET', f.url('/matches') + '&' + new URLSearchParams({ id, q: filter })).then(reply => reply.data);
  const marketReview = await matches('5');
  assert.equal(marketReview.total, 28);
  assert.equal(marketReview.matches.length, 28);
  assert.ok(marketReview.matches.every(row => row.remoteCustomer === '5' && row.localId === market.id && row.business === market.business));
  const annexReview = await matches(annex.business);
  assert.deepEqual(annexReview.matches, [{ kind: 'Invoice', number: 'ANNEX-INVOICE', documentId: '1300', day: date, remoteCustomer: '6',
    localId: annex.id, business: annex.business, netPence: 20500, method: 'confirmed', uploadedReport: 0 }]);
  const heldReview = await matches('AMBIGUOUS-CUSTOMER');
  assert.deepEqual(heldReview.matches, []);
  const queries = providerQueries(f.provider, startedAt);
  for (const kind of ['Invoice', 'SalesReceipt', 'CreditMemo', 'RefundReceipt']) {
    assert.ok(queries.some(query => query.startsWith(`SELECT COUNT(*) FROM ${kind} WHERE`)), kind + ' counts');
    assert.ok(queries.some(query => query.startsWith(`SELECT * FROM ${kind} WHERE`)), kind + ' pages');
  }
  assert.ok(queries.some(query => /STARTPOSITION (?:[2-9]|\d{2,}) MAXRESULTS [1-9]\d*/.test(query)), 'more than one provider page');
  assert.ok(queries.every(query => query.includes(`TxnDate >= '${period.from}' AND TxnDate <= '${period.to}'`) && query.includes('MetaData.CreateTime <=')));

  const published = await f.history('POST', '/publish', { id });
  assert.equal(published.active?.id, id);
  assert.equal(published.draft, null);
  assert.deepEqual([published.insights, published.customers], [false, false]);
  const publishCalls = f.provider.state.calls.length;
  assert.deepEqual(await f.history('POST', '/publish', { id }), published, 'repeated Publish returns the existing snapshot');
  assert.equal(f.provider.state.calls.length, publishCalls);

  const visible = await f.history('POST', '/visibility', { id, version: published.version, insights: true, customers: false });
  assert.deepEqual([visible.insights, visible.customers], [true, false]);
  assert.deepEqual((await f.ok('GET', localHistory(market.id))).data, { history: null });
  assert.equal((await f.call('POST', f.url('/visibility'), { id, version: published.version, insights: false, customers: false })).status, 409);
  const both = await f.history('POST', '/visibility', { id, version: visible.version, insights: true, customers: true });
  assert.deepEqual([both.insights, both.customers], [true, true]);
  const afterPublication = f.provider.state.calls.length;

  const readMarket = await f.ok('GET', localHistory(market.id));
  assert.ok(!readMarket.text.includes(secret));
  const customerHistory = readMarket.data.history;
  assert.equal(customerHistory.summary.salesCount, 26);
  assert.equal(customerHistory.summary.creditCount, 2);
  assert.deepEqual([customerHistory.summary.salesNet, customerHistory.summary.salesGross, customerHistory.summary.creditsNet, customerHistory.summary.creditsGross],
    [3900, 4680, -500, -600]);
  assert.equal(customerHistory.documents.length, 25);
  assert.ok(customerHistory.next);
  const older = (await f.ok('GET', localHistory(market.id) + '?before=' + encodeURIComponent(customerHistory.next))).data.history;
  assert.equal(older.next, null);
  const numbers = [...customerHistory.documents, ...older.documents].map(row => row.number).sort();
  assert.deepEqual(numbers, ['MARKET-INVOICE', 'MARKET-RECEIPT', 'MARKET-CREDIT', 'MARKET-REFUND', ...Array.from({ length: 24 }, (_, n) => `MARKET-COFFEE-${n}`)].sort());
  const beta = (await f.ok('GET', localHistory(annex.id))).data.history;
  assert.deepEqual(beta.documents.map(row => row.number), ['ANNEX-INVOICE']);
  for (const business of [oldLinkA, oldLinkB]) {
    const data = (await f.ok('GET', localHistory(business.id))).data;
    assert.deepEqual(data.history?.documents || [], [], 'ambiguous legacy mapping is held from both businesses');
  }
  assert.equal((await f.call('GET', localHistory(market.id) + '?branch=primary')).status, 404, 'history is a whole-account record');
  assert.equal((await f.call('GET', localHistory(market.id) + '?before=broken')).status, 400);
  const scoped = (await f.ok('GET', accounting + '&account=' + market.id)).data.accounting;
  assert.equal(scoped.period.coverage, 'full');
  assert.equal(scoped.prior.coverage, 'missing');
  assert.deepEqual([scoped.period.netPence, scoped.period.grossPence, scoped.period.documents], [3400, 4080, 28]);
  const all = (await f.ok('GET', accounting)).data.accounting;
  assert.deepEqual([all.period.netPence, all.period.grossPence, all.period.documents], [23900, 28680, 29]);
  assert.equal(f.provider.state.calls.length, afterPublication, 'published reports read the reviewed local snapshot');
  const customersOnly = await f.history('POST', '/visibility', { id, version: both.version, insights: false, customers: true });
  assert.deepEqual((await f.ok('GET', accounting)).data, { accounting: null });
  assert.equal((await f.ok('GET', localHistory(market.id))).data.history.summary.salesCount, 26);
  await f.history('POST', '/visibility', { id, version: customersOnly.version, insights: true, customers: true });

  const replacement = await ready(f, await f.history('POST', '/start', period));
  assert.equal(replacement.active?.id, id, 'a fresh draft leaves the reviewed active snapshot available');
  const replacementId = replacement.draft.id;
  assert.notEqual(replacementId, id);
  transactions.Invoice[0].MetaData.LastUpdatedTime = '2099-01-01T12:00:00Z';
  const changed = await f.call('POST', f.url('/publish'), { id: replacementId });
  assert.ok(changed.status >= 400, changed.text);
  assert.ok(!changed.text.includes(secret));
  assert.equal((await f.history()).active?.id, id, 'changed provider documents cannot replace the prior reviewed results');
  transactions.Invoice[0].MetaData.LastUpdatedTime = timestamp;
  const discarded = await f.history('POST', '/discard', { id: replacementId });
  assert.equal(discarded.draft, null);
  assert.equal(discarded.active?.id, id);
  const stale = await ready(f, await f.history('POST', '/start', period));
  const changedLinks = await f.history('PUT', '/customer-link', link(annex, '8', stale));
  assert.ok(changedLinks.draft?.id);
  assert.notEqual(changedLinks.draft.id, stale.draft.id);
  assert.equal(changedLinks.draft.checked, stale.draft.checked, 'a reviewed account link reuses the captured documents with a new review identity');
  assert.equal((await f.call('POST', f.url('/publish'), { id: stale.draft.id })).status, 409);
  assert.deepEqual((await f.ok('GET', accounting)).data, { accounting: null });
  assert.deepEqual((await f.ok('GET', localHistory(market.id))).data, { history: null });
  assertReadOnly(f.provider, 0);
  assert.equal(f.server.sql('SELECT COUNT(*) AS count FROM wholesale_invoices')[0].count, 2);
});

test('QuickBooks history resumes provider failures and fences a publication racing a connected company change', { timeout: 90000 }, async t => {
  const f = await fixture(t);
  f.provider.state.historyTransactions = { production: forms() };
  const connection = await f.connect();
  const customer = await f.customer('Recovery Fixture Coffee', 1);
  const initial = await f.history();
  await f.history('PUT', '/customer-link', { localId: customer.id, quickbooksId: '5', ifVersion: initial.mappingVersion,
    linkVersion: initial.linkVersion, connectionVersion: initial.connectionVersion, confirmed: true });
  const draft = await f.history('POST', '/start', period);
  const id = draft.draft.id;
  const fail = async status => {
    f.provider.state.fail = { path: '/query', status, retryAfter: '1' };
    try { return await f.call('POST', f.url('/next'), { id }); } finally { f.provider.state.fail = null; }
  };
  const limited = await fail(429);
  assert.deepEqual([limited.status, limited.data.code], [429, 'quickbooks_busy'], limited.text);
  assert.ok(!limited.text.includes('FAKE-PROVIDER-SECRET'));
  assert.deepEqual(await f.history(), draft, 'the rate limit cannot advance the draft');
  const unavailable = await fail(502);
  assert.deepEqual([unavailable.status, unavailable.data.code], [503, 'quickbooks_unavailable'], unavailable.text);
  assert.ok(!unavailable.text.includes('FAKE-PROVIDER-SECRET'));
  assert.deepEqual(await f.history(), draft, 'a provider failure cannot advance the draft');
  f.provider.state.historyPageLimit = 6;
  const resumed = await f.history('POST', '/next', { id });
  assert.equal(resumed.draft.id, id);
  assert.equal(resumed.draft.checked, 20);
  await ready(f, resumed);
  const published = await f.history('POST', '/publish', { id });
  await f.history('POST', '/visibility', { id, version: published.version, insights: true, customers: false });
  assert.ok((await f.ok('GET', accounting)).data.accounting);

  const replacement = await ready(f, await f.history('POST', '/start', period));
  const replacementId = replacement.draft.id;
  assert.equal(replacement.active.id, id);
  const beforeDisconnect = f.provider.state.calls.length;
  const rejected = await whileReading(f, () => f.call('POST', f.url('/publish'), { id: replacementId }), async () => {
    // Use the actual disconnect route while publication is verifying the previous company.
    await f.ok('POST', quickbooks + '/disconnect?environment=production', { ifVersion: connection.version });
  });
  assert.equal(rejected.status, 409, rejected.text);
  assert.equal((await f.history()).connected, false);
  assert.deepEqual((await f.ok('GET', accounting)).data, { accounting: null });
  assertReadOnly(f.provider, 0, beforeDisconnect);
  assert.deepEqual(f.provider.state.calls.slice(beforeDisconnect).filter(call => call.method !== 'GET').map(call => [call.method, call.path]), [['POST', '/revoke']]);

  const reconnectAt = f.provider.state.calls.length;
  f.provider.state.realmId = '9876543210';
  f.provider.state.companyName = 'Another UK Live Company';
  const next = await f.connect();
  assert.equal(next.realmId, f.provider.state.realmId);
  const status = await f.history();
  assert.equal(status.connectionVersion, next.version);
  assert.deepEqual([status.active, status.insights, status.customers], [null, false, false]);
  assert.equal((await f.call('POST', f.url('/publish'), { id: replacementId })).status, 409);
  assert.deepEqual((await f.ok('GET', accounting)).data, { accounting: null });
  const newCompany = await f.history('POST', '/start', period);
  assert.notEqual(newCompany.draft?.id, replacementId);
  assertReadOnly(f.provider, reconnectAt);
});

test('automatic history adopts the saved review, checks existing sales and completes future captures with Settings closed', {timeout:150000}, async t => {
  const f = await fixture(t,{ scheduled:true });
  const market = await f.customer('Market & Mill Limited',1,'mill@example.test');
  const annex = await f.customer('Annex Coffee',2,'accounts@annex.example');
  const west = await f.customer('West Rooms',3,'group@example.test');
  await f.customer('East Rooms',4,'group@example.test');
  const company = await f.connect();
  const people = [
    {Id:'5',DisplayName:'Market and Mill Ltd.',PrimaryEmailAddr:{Address:'mill@example.test'}},
    {Id:'6',DisplayName:'Annex Trading',PrimaryEmailAddr:{Address:'accounts@annex.example'}},
    {Id:'7',DisplayName:'Rooms Group',PrimaryEmailAddr:{Address:'group@example.test'}},
  ].map(r=>({...r,Active:true,CurrencyRef:{value:'GBP'}}));
  const otherCustomers = Array.from({length:101},(_,i)=>({Id:String(200+i),Active:true,DisplayName:'ZZ archived reference '+i}));
  delete otherCustomers[0].Active; // An unknown active status can rule out a name, but cannot establish ownership.
  f.provider.state.customers.splice(0, f.provider.state.customers.length,...people,...otherCustomers);
  const invoices = [
    transaction('Invoice','100','5','PAPER-1',1000,1200),
    transaction('Invoice','101','6','ANNEX-2',3000,3600),
    transaction('Invoice','102','7','SHARED-3',1500,1800),
    transaction('Invoice','103','5','SITE-1',4000,4800),
  ];
  f.provider.state.historyTransactions = {production:{Invoice:invoices,SalesReceipt:[],CreditMemo:[],RefundReceipt:[]}};
  f.server.sql(`INSERT INTO sales_history(id,import_id,date,customer,product,qty,pence,doc,kind) VALUES
    ('l1','file','${date}','Market & Mill Limited','Coffee',1,750,'PAPER-1','Invoice'),
    ('l2','file','${date}','Market & Mill Limited','Delivery',1,250,'PAPER-1','Invoice')`);
  f.server.sql(`INSERT INTO wholesale_invoices(invoice_number,order_id,request_key,customer_id,data,issued_at,issued_by)
    VALUES('SITE-1','order-site-1','key-site-1',${quoted(market.id)},${quoted(JSON.stringify({invoiceDate:date,totals:{netPence:4000,grossPence:4800}}))},1,'fixture')`);
  const cron = async () => {
    const response = await fetch(f.server.base + '/__scheduled?cron=' + encodeURIComponent('*/5 * * * *'),{headers:{connection:'close'}});
    assert.equal(response.status,200,await response.text());
  };
  const finish = async (previousId) => {
    for(let n=0;n<8;n++) {
      await cron();
      const data = await f.history();
      if(data.active && data.active.id!==previousId && !data.draft)return data;
      if(data.automation.nextAt>Date.now() && data.automation.error)assert.fail(data.automation.error);
      await delay(100);
    }
    assert.fail('automatic refresh did not publish');
  };
  const before = f.provider.state.calls.length;
  const throughToday = {...period,to:new Date().toISOString().slice(0,10)};
  const preview = await ready(f,await f.history('POST','/start',throughToday));
  assert.equal(preview.draft.checked,4);
  assert.equal(preview.draft.counts.matched,0);
  assert.equal(preview.automation.enabled,false);
  const beforeAdoption=f.provider.state.calls.length;
  const enabled = await f.history('POST','/automation',{enabled:true,realmId:realm,connectionVersion:company.version,
    ifVersion:preview.automation.version,from:period.from});
  assert.equal(enabled.automation.enabled,true);
  const published = enabled.active ? enabled : await finish(null);
  assert.notEqual(published.active.id,preview.draft.id);
  assert.deepEqual(published.automation.summary,{checked:4,matched:2,duplicate:1,withheld:1,unmatched:0,conflict:1,unsupported:0,uploaded:1});
  assert.deepEqual([published.insights,published.customers],[false,false]);
  const adoptionQueries=providerQueries(f.provider,beforeAdoption);
  assert.ok(adoptionQueries.some(sql=>sql.includes('FROM Customer') && sql.includes('STARTPOSITION 101')));
  assert.deepEqual(adoptionQueries.filter(sql=>/^SELECT \* FROM (Invoice|SalesReceipt|CreditMemo|RefundReceipt)/.test(sql)
    && sql.includes('MetaData.CreateTime <=')),[], 'the stored preview is verified without downloading its transaction pages again');
  const matches = (await f.ok('GET', f.url('/matches')+'&id='+published.active.id)).data.matches;
  assert.deepEqual(Object.fromEntries(matches.map(m=>[m.number,[m.localId,m.method,m.uploadedReport]])),{
    'PAPER-1':[market.id,'name-email',1], 'ANNEX-2':[annex.id,'email',0],
  });
  assert.ok(!JSON.stringify(published).includes('accounts@annex.example'));
  await f.history('POST','/visibility',{id:published.active.id,version:published.version,insights:true,customers:false});
  assert.equal((await f.call('POST',f.url('/publish'),{id:preview.draft.id})).status,409);
  const original = published.active.id;
  // A company rename and an updated amount retain the IDs of the customer and document.
  people[0].DisplayName='Mill Trading Group';
  delete people[0].PrimaryEmailAddr;
  people[2].DisplayName='West Rooms';
  delete people[2].PrimaryEmailAddr;
  invoices[0]=transaction('Invoice','100','5','PAPER-1',1200,1440);
  invoices.push(transaction('Invoice','104','6','ANNEX-3',2000,2400));
  f.server.sql('UPDATE qb_history_automation SET next_at=0');
  f.provider.state.fail={path:'/query',status:429,retryAfter:'3600'};
  await cron();
  let retry = await f.history();
  for(let i=0;i<40 && !retry.automation.error;i++) {
    await delay(50);
    retry=await f.history();
  }
  assert.equal(retry.active.id,original);
  assert.equal(retry.insights,true);
  assert.match(retry.automation.error,/limited/);
  assert.ok(retry.automation.nextAt>Date.now()+55*60_000,'honour the provider retry time');
  f.provider.state.fail={path:'/query',status:503,retryAfter:'7200'};
  f.server.sql('UPDATE qb_history_automation SET next_at=0');
  const beforeSharedPause=f.provider.state.calls.length;
  await cron();
  assert.deepEqual(providerQueries(f.provider,beforeSharedPause),[],'a due full capture still respects the company-wide Retry-After');
  // Advance both independent persisted clocks to simulate the end of the first provider wait.
  f.server.sql('UPDATE qb_history_feed_state SET retry_at=0');
  await cron();
  for(let i=0;i<40 && retry.automation.nextAt<Date.now()+115*60_000;i++) {
    await delay(50);
    retry=await f.history();
  }
  assert.equal(retry.active.id,original);
  assert.ok(retry.automation.nextAt>Date.now()+115*60_000,'respect an outage Retry-After beyond the local backoff');
  const beforeEarlyTick=f.provider.state.calls.length;
  await cron();
  assert.ok(!providerQueries(f.provider,beforeEarlyTick).some(sql=>sql.includes('MetaData.CreateTime <=')));
  f.provider.state.fail=null;
  f.server.sql('UPDATE qb_history_feed_state SET retry_at=0');
  f.server.sql('UPDATE qb_history_automation SET next_at=0');
  const updated = await finish(original);
  assert.deepEqual([updated.insights,updated.customers],[true,false]);
  assert.deepEqual(updated.automation.summary,{checked:5,matched:4,duplicate:1,withheld:0,unmatched:0,conflict:0,unsupported:0,uploaded:0});
  const next = (await f.ok('GET',f.url('/matches')+'&id='+updated.active.id+'&q=PAPER-1')).data;
  assert.equal(next.total,1);
  assert.deepEqual([next.matches[0].method,next.matches[0].localId,next.matches[0].netPence],['remembered',market.id,1200]);
  const recovered = (await f.ok('GET',f.url('/matches')+'&id='+updated.active.id+'&q=SHARED-3')).data.matches;
  assert.equal(recovered[0].localId,west.id,'a formerly ambiguous record is rechecked automatically');
  assert.equal(f.server.sql("SELECT COUNT(*) AS n FROM qb_history_runs WHERE state='published'")[0].n,1);
  assert.equal(f.server.sql('SELECT COUNT(*) AS n FROM wholesale_invoices')[0].n,1,'reporting must not create invoices');
  assert.equal(f.server.sql('SELECT COUNT(*) AS n FROM quickbooks_exports')[0].n,0);
  // A changed mapping prompts a fresh verification on the next tick, even though the daily
  // check is not due. An empty source removes the previous sales without manual publication.
  f.provider.state.historyTransactions.production.Invoice=[];
  f.server.sql(`INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at)
    VALUES('production',${quoted(realm)},'{}',1,1)`);
  const empty = await finish(updated.active.id);
  assert.deepEqual(empty.automation.summary,{checked:0,matched:0,duplicate:0,withheld:0,unmatched:0,conflict:0,unsupported:0,uploaded:0});
  assert.equal(empty.insights,true);
  assert.equal(empty.customers,false);
  assertReadOnly(f.provider,before);
  // Stopping during an in-flight check fences publication and further scheduled reads.
  f.server.sql('UPDATE qb_history_automation SET next_at=0');
  await whileReading(f, cron, async () => {
    const stopped = await f.history('POST','/automation',{enabled:false,realmId:realm,
      connectionVersion:company.version,ifVersion:empty.automation.version});
    assert.equal(stopped.automation.enabled,false);
  });
  const stopped = await f.history();
  assert.equal(stopped.active.id,empty.active.id);
  const calls = f.provider.state.calls.length;
  await cron();
  assert.equal(providerQueries(f.provider,calls).filter(query=>query.includes('TxnDate >=')||query.includes('Active IN (true, false)')).length,0);
});

test('a changed directory retains 1,500 saved invoices and an interrupted publication retries atomically', {timeout:150000}, async t => {
  const f=await fixture(t,{scheduled:true});
  const business=await f.customer('Fixture Roasters',1,'accounts@fixture-roasters.example');
  const company=await f.connect();
  f.provider.state.customers[0].DisplayName='Fixture Roasters';
  f.provider.state.customers[0].PrimaryEmailAddr={Address:'accounts@fixture-roasters.example'};
  const invoices=Array.from({length:1500},(_,i)=>transaction('Invoice',String(2000+i),'1',
    i>=100 && i<280 ? '' : 'INV-'+String(i).padStart(4,'0'),100,120));
  f.provider.state.historyTransactions={production:{Invoice:invoices,SalesReceipt:[],CreditMemo:[],RefundReceipt:[]}};
  const before=f.provider.state.calls.length;
  const initial=await f.history();
  let enabled;
  await whileReading(f, () => {
    enabled=f.history('POST','/automation',{enabled:true,from:period.from,realmId:realm,connectionVersion:company.version,ifVersion:initial.automation.version});
    return enabled;
  }, async () => {
    await Promise.race([enabled,delay(3000).then(()=>{throw new Error('Enabling history waited for QuickBooks');})]);
    const captured=f.server.readSql('SELECT captured_at FROM qb_history_directory')[0].captured_at;
    f.provider.state.customers[0].MetaData={CreateTime:timestamp,LastUpdatedTime:new Date(captured+1).toISOString()};
  });
  const cron=async()=>{
    const response=await fetch(f.server.base+'/__scheduled?cron='+encodeURIComponent('*/5 * * * *'),{headers:{connection:'close'}});
    assert.equal(response.status,200,await response.text());
  };
  const progress=()=>f.history('GET','/progress');
  let state;
  for(let i=0;i<35;i++){
    await cron();
    state=await progress();
    if(state.automation.error)break;
    await delay(100);
  }
  assert.equal(state.draft.checked,1500);
  assert.equal(state.draft.phase,'directory');
  assert.equal(state.draft.savedInStage,100);
  assert.equal(state.draft.stageTotal,101);
  assert.ok(state.automation.lastAttempt && state.automation.lastProgress);
  assert.equal(state.automation.summary,null);
  assert.equal(Object.hasOwn(state.draft,'review'),false);
  assert.match(state.automation.error,/customer directory/);
  const oldId=state.draft.id, since=f.provider.state.calls.length;
  await progress();
  await cron();
  assert.deepEqual(providerQueries(f.provider,since).filter(q=>q.includes('MetaData.CreateTime <=')),[], 'status and a tick before retry do not read from QuickBooks');
  async function retryUntil(predicate) {
    f.server.sql('UPDATE qb_history_automation SET next_at=0');
    for(let n=0;n<18;n++){
      await cron();
      state=await progress();
      if(predicate(state))return;
      await delay(100);
    }
    assert.fail('The expected recovery checkpoint was not reached');
  }
  await retryUntil(s=>s.draft && s.draft.id!==oldId);
  assert.equal(state.draft.checked,1500);
  assert.equal(state.draft.savedInStage,0);
  assert.equal(f.server.readSql('SELECT COUNT(*) AS n FROM qb_history_docs')[0].n,1500);
  assert.equal(f.server.readSql("SELECT COUNT(DISTINCT remote_id) AS n FROM qb_history_docs WHERE doc_number=''")[0].n,180);
  assert.equal(f.server.readSql('SELECT COUNT(*) AS n FROM qb_history_identities')[0].n,0);
  assert.equal(state.active,null);
  // A local failure saving the next schedule must also roll back publication.
  f.server.sql("CREATE TRIGGER interrupt_history_commit BEFORE UPDATE OF last_success ON qb_history_automation WHEN NEW.last_success>0 BEGIN SELECT RAISE(ABORT,'test commit interruption'); END");
  await retryUntil(s=>s.draft?.state==='ready' && /could not finish/.test(s.automation.error));
  assert.equal(state.active,null);
  assert.equal(f.server.readSql("SELECT COUNT(*) AS n FROM qb_history_runs WHERE state='published'")[0].n,0);
  f.server.sql('DROP TRIGGER interrupt_history_commit');
  await retryUntil(s=>s.active && !s.draft);
  assert.ok(state.automation.lastSuccess && state.automation.nextAt>state.automation.lastSuccess);
  const full=await f.history();
  assert.equal(full.automation.summary.checked,1500);
  assert.equal(full.automation.summary.matched,1500);
  assert.deepEqual([full.insights,full.customers],[false,false]);
  assert.equal((await f.ok('GET',f.url('/matches')+'&id='+state.active.id+'&q=INV-0001')).data.matches[0].localId,business.id);
  assert.deepEqual(providerQueries(f.provider,since).filter(q=>q.startsWith('SELECT * FROM Invoice WHERE TxnDate >=')),[], 'directory recovery does not download invoices again');
  const late=Date.now()-20*60_000;
  f.server.sql(`UPDATE qb_history_automation SET last_attempt=${late},last_progress=${late},next_at=${late}`);
  assert.equal((await progress()).automation.overdue,true);
  f.server.sql(`UPDATE qb_history_automation SET next_at=${Date.now()+600_000}`);
  assert.equal((await progress()).automation.overdue,false,'a future provider retry is not overdue');
  assertReadOnly(f.provider,before);
});

test('Admin can verify and withdraw additional active or archived history IDs without rerouting invoices', async t=>{
  const f=await fixture(t); await f.connect();
  const local=await f.customer('Branch records',301),second=await f.customer('Second site',302);
  Object.assign(f.provider.state.customers.find(row=>row.Id==='25'),{DisplayName:'Former wholesale identity',Active:false});
  Object.assign(f.provider.state.customers.find(row=>row.Id==='27'),{DisplayName:'Wrong customer',Job:true,ParentRef:{value:'1'},FullyQualifiedName:'Another business:Wrong customer'});
  Object.assign(f.provider.state.customers.find(row=>row.Id==='29'),{Job:'true',ParentRef:{},FullyQualifiedName:''});
  const state=()=>f.history('GET','/aliases');
  const body=(s,remote,owner=local)=>({localId:owner.id,quickbooksId:remote,realmId:s.realmId,connectionVersion:s.connectionVersion,
    ifVersion:s.mappingVersion,linkVersion:s.linkVersion,confirmed:true});
  const mapping={customerLinks:{[local.id]:'4',[second.id]:'21'}};
  f.server.sql(`INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) VALUES('production',${quoted(realm)},${quoted(JSON.stringify(mapping))},2,0)`);
  const initial=await state(),sourceStart=f.provider.state.calls.length;
  const archived=(await f.ok('GET',f.url('/alias-customer')+'&quickbooksId=25')).data;
  assert.equal(archived.active,false);assert.equal(archived.realmId,realm);assert.ok(!JSON.stringify(archived).includes('private@example'));
  const put=async(s,q)=>(await f.ok('PUT',f.url('/aliases'),body(s,q))).data;
  assert.equal((await put(initial,'25')).linkVersion,initial.linkVersion+1);
  assert.equal((await f.call('DELETE',f.url('/aliases'),body(initial,'25'))).status,409);
  const after=await state();assert.equal(after.rows[0].source,'reviewed');
  await put(after,'26');const both=await state();
  assert.deepEqual(both.rows.map(row=>row.quickbooksId),['25','26']);
  assert.equal((await f.call('PUT',f.url('/aliases'),body(both,'21'))).status,409,'another current invoice owner cannot become an alias');
  assert.equal((await f.call('PUT',f.url('/aliases'),body(both,'27'))).status,409,'unverified branch must match the exact branch name');
  assert.equal((await f.call('PUT',f.url('/aliases'),body(both,'25',second))).status,409);
  assert.ok([400,422].includes((await f.call('PUT',f.url('/aliases'),body(both,'29'))).status),'malformed branch information is rejected');
  assert.equal((await f.call('DELETE',f.url('/aliases'),{...body(both,'25'),realmId:'another-company'})).status,409);
  const [a,b]=await Promise.all(['25','26'].map(remote=>f.call('DELETE',f.url('/aliases'),body(both,remote))));
  assert.deepEqual([a.status,b.status].sort(),[200,409],'only one operation on the same revision can succeed');
  const final=await state();assert.equal(final.rows.length,1);
  assert.equal(f.server.sql("SELECT COUNT(*) AS n FROM qb_history_aliases WHERE enabled=0")[0].n,1,'revocation is remembered');
  assert.deepEqual(JSON.parse(f.server.sql("SELECT data FROM quickbooks_environment_mappings WHERE environment='production'")[0].data),mapping);
  const gate=Promise.withResolvers(),logCount=()=>f.server.sql("SELECT COUNT(*) AS n FROM audit_log WHERE kind='quickbooks_history_alias'")[0].n;
  const recorded=logCount();
  f.provider.state.readGate={path:'/customer/',wait:gate.promise};
  const from=f.provider.state.calls.length;
  const pending=f.call('PUT',f.url('/aliases'),body(final,'28'));
  const {realmId:unused,...legacy}=body(final,'21',second);
  const earlierClient=f.call('PUT',f.url('/customer-link'),legacy);
  const inFlight=()=>['21','28'].every(id=>f.provider.state.calls.slice(from).some(call=>call.path.endsWith('/customer/'+id)));
  try {
    for(let i=0;i<500&&!inFlight();i++)await delay(10);
    assert.ok(inFlight(),'both Admin lookups are in flight');
    f.server.sql("UPDATE users SET active=0 WHERE username='owner'");
  }finally{gate.resolve();f.provider.state.readGate=null;}
  assert.ok([403,409].includes((await pending).status));
  assert.ok([403,409].includes((await earlierClient).status));
  assert.equal(f.server.sql("SELECT COUNT(*) AS n FROM qb_history_links")[0].n,0);
  assert.equal(logCount(),recorded,'a rejected write creates no success audit');
  assert.equal(f.server.sql("SELECT COUNT(*) AS n FROM qb_history_aliases WHERE remote_id='28'")[0].n,0);
  assert.equal(f.server.sql('SELECT version FROM qb_history_link_versions')[0].version,final.linkVersion);
  assertReadOnly(f.provider,sourceStart);
});

test('a payment and a corrected invoice during a 1,500-sale automatic capture preserve verified pages and reroute the correction', {timeout:150000}, async t=>{
  const f=await fixture(t,{scheduled:true});
  const original=await f.customer('River Coffee',1,'orders@river.example');
  const corrected=await f.customer('Norwich Bakery',2,'finance@norwich-bakery.example');
  const company=await f.connect();
  f.provider.state.customers.splice(0,f.provider.state.customers.length,...[original,corrected].map((customer,i)=>({
    Id:String(i+1),DisplayName:customer.business,PrimaryEmailAddr:{Address:customer.email},Active:true,CurrencyRef:{value:'GBP'},
  })));
  const invoices=Array.from({length:1500},(_,i)=>transaction('Invoice',String(2000+i),'1','INV-'+String(i).padStart(4,'0'),100,120));
  f.provider.state.historyTransactions={production:{Invoice:invoices,SalesReceipt:[],CreditMemo:[],RefundReceipt:[]}};
  f.provider.state.historyCdc={production:{Invoice:[]}};
  const calls=f.provider.state.calls.length;
  const initial=await f.history();
  await f.history('POST','/automation',{enabled:true,from:period.from,realmId:realm,connectionVersion:company.version,ifVersion:initial.automation.version});
  async function until(predicate) {
    for(const deadline=Date.now()+65_000;Date.now()<deadline;) {
      const state=await f.history('GET','/progress');
      if(predicate(state))return state;
      assert.ok(!state.automation.error || state.automation.nextAt<=Date.now(),state.automation.error);
      const response=await fetch(f.server.base+'/__scheduled?cron='+encodeURIComponent('*/5 * * * *'),{headers:{connection:'close'}});
      assert.equal(response.status,200,await response.text());
      await delay(150);
    }
    assert.fail('The expected checkpoint was not reached.');
  }
  const {draft}=await until(state=>state.draft?.checked>=180);
  const modified=new Date().toISOString();
  invoices[0]={...invoices[0],Balance:0,SyncToken:'1',MetaData:{CreateTime:timestamp,LastUpdatedTime:modified}};
  invoices[1499]=transaction('Invoice','3499','2','INV-1499',520,624,{
    SyncToken:'2',MetaData:{CreateTime:timestamp,LastUpdatedTime:modified},
  });
  f.provider.state.historyCdc.production.Invoice=[invoices[0],invoices[1499]];
  f.provider.state.fail={path:'/invoice/2000',status:429,retryAfter:'3600'};
  const paused=await until(state=>state.automation.error);
  assert.equal(paused.draft.id,draft.id);
  assert.equal(paused.draft.checked,1500);
  assert.equal(paused.draft.phase,'repair');
  assert.ok(paused.automation.nextAt>Date.now()+55*60_000,'respect Intuit’s delay during a repair');
  assert.equal(paused.active,null);
  f.provider.state.fail=null;
  f.server.sql('UPDATE qb_history_feed_state SET retry_at=0');
  f.server.sql('UPDATE qb_history_automation SET next_at=0');
  const resumedCalls=f.provider.state.calls.length;
  const end=await until(state=>state.active&&!state.draft);
  assert.equal(end.active.id,draft.id,'the original 1,500-sale draft published');
  // The feed can still be finishing background work. Inspect the running
  // fixture read-only so a second writable Wrangler cannot lock the database.
  const rows=f.server.readSql("SELECT remote_id,customer_ref,approved_owner,net,gross,balance FROM qb_history_docs WHERE remote_id IN ('2000','3499') ORDER BY remote_id");
  assert.deepEqual(rows.map(row=>({...row})),[
    {remote_id:'2000',customer_ref:'1',approved_owner:original.id,net:100,gross:120,balance:0},
    {remote_id:'3499',customer_ref:'2',approved_owner:corrected.id,net:520,gross:624,balance:624},
  ]);
  assert.equal(f.server.readSql('SELECT COUNT(*) AS n FROM qb_history_docs')[0].n,1500);
  assert.equal(providerQueries(f.provider,calls).filter(q=>q.includes('ORDERBY MetaData.CreateTime ASC')&&q.includes('FROM Invoice ')&&q.includes('STARTPOSITION 1 ')).length,1,'the full invoice cursor never restarted');
  const revisedQueries=providerQueries(f.provider,resumedCalls).filter(q=>q.startsWith('SELECT * FROM Invoice')&&q.includes('LastUpdatedTime >='));
  assert.equal(revisedQueries.length,1);
  assert.match(revisedQueries[0],/MAXRESULTS 2$/,'only the two changed invoices were fetched');
  assertReadOnly(f.provider,calls);
});

test('a late invoice deletion keeps the published snapshot until a fresh inventory verifies membership', {timeout:90000}, async t=>{
  const f=await fixture(t,{scheduled:true});
  await f.customer('Mill Bakery',1,'mill@example.test');
  const company=await f.connect();
  f.provider.state.customers.splice(0,f.provider.state.customers.length,
    {Id:'1',DisplayName:'Mill Bakery',PrimaryEmailAddr:{Address:'mill@example.test'},Active:true,CurrencyRef:{value:'GBP'}});
  const forms={Invoice:[transaction('Invoice','300','1','KEEP',100,120),transaction('Invoice','301','1','REMOVE',200,240)],
    SalesReceipt:[],CreditMemo:[],RefundReceipt:[]};
  f.provider.state.historyTransactions={production:forms};
  f.provider.state.historyCdc={production:{Invoice:[]}};
  const status=()=>f.history('GET','/progress');
  async function tick() {
    const response=await fetch(f.server.base+'/__scheduled?cron='+encodeURIComponent('*/5 * * * *'),{headers:{connection:'close'}});
    assert.equal(response.status,200,await response.text());
    return status();
  }
  async function until(predicate) {
    for(let i=0;i<15;i++){
      const state=await tick();
      if(predicate(state))return state;
      await delay(50);
    }
    assert.fail('Expected capture checkpoint was not reached.');
  }
  const initial=await f.history();
  await f.history('POST','/automation',{enabled:true,from:period.from,realmId:realm,connectionVersion:company.version,ifVersion:initial.automation.version});
  const first=await until(s=>s.active&&!s.draft);
  f.server.sql('UPDATE qb_history_automation SET next_at=0');
  const reading=await until(s=>s.draft?.checked===2);
  const old=first.active.id;
  assert.equal(reading.active.id,old);
  forms.Invoice.pop();
  f.provider.state.historyCdc.production.Invoice=[{Id:'301',status:'Deleted',MetaData:{LastUpdatedTime:new Date().toISOString()}}];
  const incomplete=await until(s=>!s.draft&&s.automation.error);
  assert.equal(incomplete.active.id,old);
  assert.equal(f.server.sql('SELECT COUNT(*) AS n FROM qb_history_docs WHERE run_id='+quoted(old))[0].n,2);
  f.server.sql('UPDATE qb_history_automation SET next_at=0');
  const recovered=await until(s=>s.active&&s.active.id!==old&&!s.draft);
  assert.notEqual(recovered.active.id,reading.draft.id);
  assert.deepEqual(f.server.sql('SELECT remote_id FROM qb_history_docs'),[{remote_id:'300'}]);
});
