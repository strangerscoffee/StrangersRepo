import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { SETUP_CODE, startServer } from './harness.mjs';
import { quickBooksVars, startQuickBooksProvider } from './quickbooks-provider.mjs';
import { quarterHourJobs } from '../src/scheduledJobs.ts';

const wholesale = '/api/admin/wholesale';
const qb = wholesale + '/quickbooks';
const realm = '1234567890';
const verifier = 'fixture-only-change-flow-signature';
const privateNote = 'Fixture memo must stay in the simulated books';
const now = new Date();
const saleDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString().slice(0, 10);
const from = saleDay.slice(0, 7) + '-01';

function transaction(kind, number, customer, amount, updatedAt = saleDay + 'T08:00:00Z') {
  return {
    Id: '71', TxnDate: saleDay, DocNumber: number, CustomerRef: { value: customer },
    MetaData: { CreateTime: saleDay + 'T08:00:00Z', LastUpdatedTime: updatedAt },
    CurrencyRef: { value: 'GBP' }, GlobalTaxCalculation: 'TaxExcluded',
    TotalAmt: amount, TxnTaxDetail: { TotalTax: 0 }, ...(kind === 'Invoice' ? { Balance: amount } : {}),
    PrivateNote: privateNote, Line: [{ DetailType: 'SalesItemLineDetail', Amount: amount, SalesItemLineDetail: { Qty: 1, ItemRef: { value: '50' } } }],
  };
}

async function start(t) {
  const provider = await startQuickBooksProvider();
  t.after(() => provider.stop());
  const server = await startServer({ scheduled: true, writeLimit: 1000, vars: ({ base }) => ({
    ...quickBooksVars(provider.origin), QUICKBOOKS_REDIRECT_URI: base + qb + '/callback',
    QUICKBOOKS_PRODUCTION_WEBHOOK_TOKEN: verifier,
  }) });
  t.after(() => server.stop());
  let ownerCookie;
  async function request(path, { body, cookie = ownerCookie, method = body === undefined ? 'GET' : 'POST', status = 200 } = {}) {
    const response = await fetch(server.base + path, {
      method, redirect: 'manual', headers: {
        connection: 'close', ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin: server.base, 'content-type': 'application/json' } : {}),
      }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, status, method + ' ' + path + ' ' + text);
    return { response, data: text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null };
  }
  function cookie(response) { return response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value))?.split(';')[0]; }
  const setup = await request('/api/auth/setup', { body: { name: 'Fixture owner', username: 'owner', password: 'local-owner-password', code: SETUP_CODE } });
  ownerCookie = cookie(setup.response);
  assert.ok(ownerCookie);
  const live = (path, options) => request(qb + path + (path.includes('?') ? '&' : '?') + 'environment=production', options);
  const history = async () => (await live('/history')).data;
  const quarterHour = 15 * 60 * 1000;
  let scheduledAt = Math.floor(Date.now() / quarterHour) * quarterHour - 7 * 24 * 60 * 60 * 1000 + 2 * 60 * 1000;
  async function advanceVerificationCycle() {
    // Without a queue, four successive cron events cover the four verification jobs.
    for (let stage = 0; stage < 4; stage++) {
      scheduledAt += quarterHour;
      const params = new URLSearchParams({ cron: quarterHourJobs, time: String(scheduledAt), format: 'json' });
      const result = await request('/cdn-cgi/local/scheduled?' + params);
      assert.equal(result.data.outcome, 'ok');
    }
  }
  async function publishedAfter(previous) {
    for (let i = 0; i < 12; i++) {
      await request('/__scheduled?cron=' + encodeURIComponent('*/5 * * * *'));
      const state = await history();
      if (state.active && state.active.id !== previous && !state.draft) return state;
      assert.ok(!state.automation.error, state.automation.error);
      await delay(60);
    }
    assert.fail('The updated complete history did not publish');
  }
  async function comparePublished(run) {
    for (let i = 0; i < 5; i++) {
      await advanceVerificationCycle();
      const state = await server.sqlAsync('SELECT complete_run FROM qb_history_delta_state');
      if (state.some(row => row.complete_run === run.id)) return;
    }
    assert.fail('The shadow did not finish comparing the complete capture');
  }
  async function webhook(events, signedBytes = JSON.stringify(events)) {
    const reply = await fetch(server.base + '/api/quickbooks/webhook/production', {
      method: 'POST', headers: { connection: 'close', 'content-type': 'application/json',
        'intuit-signature': createHmac('sha256', verifier).update(signedBytes).digest('base64') },
      body: JSON.stringify(events),
    });
    const text = await reply.text();
    assert.ok(!text.includes(privateNote));
    return reply.status;
  }
  async function providerReadsAfter(begin, paths) {
    const read = path => provider.state.calls.slice(begin).some(call => call.method === 'GET' && call.path.endsWith(path));
    for (let i = 0; i < 20 && paths.some(path => !read(path)); i++) {
      await advanceVerificationCycle();
      await delay(60);
    }
    for (const path of paths) assert.ok(read(path), 'the notification caused a source read for ' + path);
  }
  return { provider, server, request, cookie, live, history, advanceVerificationCycle, publishedAfter, comparePublished, webhook, providerReadsAfter };
}

async function establishAccounts(t, { confirmAliases = false, mergeBeforeCapture = false } = {}) {
  const f = await start(t);
  const { provider, server } = f;
  const names = ['Acorn Mill', 'Juniper Coffee'];
  const local = {};
  for (const business of names) {
    local[business] = (await f.request(wholesale + '/customers', { status: 201, body: {
      business, contact: 'Fixture buyer', email: business.split(' ')[0].toLowerCase() + '@example.test',
      address: '1 Fixture Street', postcode: 'NR1 1AA', status: 'Active',
    } })).data.customer.id;
  }
  await f.live('/history/reliability', { cookie: null, status: 401 });
  await f.request('/api/admin/users', { body: { name: 'Fixture staff', username: 'staff', role: 'staff', password: 'temporary-staff-password' } });
  const staff = f.cookie((await f.request('/api/auth/change', { cookie: null, body: { username: 'staff', password: 'temporary-staff-password', newPassword: 'new-fixture-staff-password' } })).response);
  assert.ok(staff);
  await f.live('/history/reliability', { cookie: staff, status: 403 });
  assert.equal(provider.state.calls.length, 0, 'unauthorised readers cannot trigger a provider read');

  for (const feature of ['workspace', 'customers', 'sources.wholesale', 'account.billing', 'account.ledger']) {
    await f.request('/api/admin/crm/features/' + feature, { method: 'PUT', body: { enabled: true } });
  }
  await f.request('/api/admin/crm/sync', { body: {} });
  async function accountHistory(business) {
    const path = '/api/admin/crm/customers/' + encodeURIComponent('wholesale:' + local[business]) + '/account/ledger/history';
    const { data } = await f.request(path);
    return data.history;
  }
  const ledger = async business => ((await accountHistory(business))?.documents || []).map(row => row.number).sort();

  const authorization = new URL((await f.live('/connect', { body: {} })).data.authorizeUrl);
  assert.equal(authorization.origin, provider.origin);
  await f.request(qb + '/callback?' + new URLSearchParams({ code: 'test-code', realmId: realm, state: authorization.searchParams.get('state') }), { status: 303 });
  const pending = (await f.live('/status')).data.connection;
  await f.live('/confirm', { body: { ifVersion: pending.version, vatNumber: 'GB123456789', confirmed: true } });
  const company = (await f.live('/status')).data.connection;
  const docs = { SalesReceipt: [transaction('SalesReceipt', 'R-71', '5', 12)], Invoice: [transaction('Invoice', 'I-71', '6', 29)], CreditMemo: [], RefundReceipt: [] };
  provider.state.customers.splice(0, provider.state.customers.length, ...names.map((DisplayName, n) => ({
    Id: String(n + 5), Active: true, DisplayName, CurrencyRef: { value: 'GBP' },
  })));
  provider.state.historyTransactions = { production: docs };
  provider.state.historyCdc = { production: {} };
  if (confirmAliases) {
    for (const [index, name] of names.entries()) {
      const scope = (await f.live('/history/reliability')).data;
      await f.live('/history/aliases', { method: 'PUT', body: {
        localId: local[name], quickbooksId: String(5 + index), realmId: realm,
        connectionVersion: scope.connectionVersion, ifVersion: scope.mappingVersion, linkVersion: scope.linkVersion, confirmed: true,
      } });
    }
  }
  let earlyMergeTime;
  if (mergeBeforeCapture) {
    earlyMergeTime = new Date().toISOString();
    provider.state.customers[0].Active = false;
    for (const customer of provider.state.customers) customer.MetaData = { LastUpdatedTime: earlyMergeTime };
    docs.SalesReceipt[0] = transaction('SalesReceipt', 'R-71', '6', 12, earlyMergeTime);
  }
  const initial = await f.history();
  await f.live('/history/automation', { body: { enabled: true, realmId: realm, connectionVersion: company.version, ifVersion: initial.automation.version, from } });
  const baseline = await f.publishedAfter(null);
  async function matches(id) {
    const rows = (await f.live('/history/matches?id=' + encodeURIComponent(id))).data.matches;
    return Object.fromEntries(rows.map(row => [row.kind + ':' + row.documentId, [row.localId, row.netPence]]));
  }
  const initialRows = { 'Invoice:71': [local['Juniper Coffee'], 2900], 'SalesReceipt:71': [local[mergeBeforeCapture ? 'Juniper Coffee' : 'Acorn Mill'], 1200] };
  assert.deepEqual(await matches(baseline.active.id), initialRows);
  assert.deepEqual([baseline.customers, baseline.insights], [false, false]);
  assert.deepEqual(await ledger('Acorn Mill'), []);
  await f.live('/history/visibility', { body: { id: baseline.active.id, version: baseline.version, insights: false, customers: true } });
  assert.deepEqual(await ledger('Acorn Mill'), mergeBeforeCapture ? [] : ['R-71']);
  assert.deepEqual(await ledger('Juniper Coffee'), mergeBeforeCapture ? ['I-71', 'R-71'] : ['I-71']);
  return { f, provider, server, names, local, docs, baseline, matches, initialRows, accountHistory, ledger, earlyMergeTime };
}

test('signed history changes and daily catch-up protect customer ownership across private and verified reads', { timeout: 180000 }, async t => {
  const { f, provider, server, names, local, docs, baseline, matches, initialRows, accountHistory, ledger } = await establishAccounts(t);
  provider.state.historyReports = { production: { CustomerSales: params => ({
    Header: { ReportName: 'CustomerSales', Currency: 'GBP', ReportBasis: 'Accrual',
      StartPeriod: params.get('start_date'), EndPeriod: params.get('end_date'), SummarizeColumnsBy: 'Total' },
    Columns: { Column: [{ ColType: 'Customer', ColTitle: 'Customer' }, { ColType: 'Money', ColTitle: 'Total' }] },
    Rows: { Row: [
      { type: 'Data', ColData: [{ value: names[0], id: '5' }, { value: '12.00' }] },
      { type: 'Data', ColData: [{ value: names[1], id: '6' }, { value: '29.00' }] },
      { type: 'Section', group: 'GrandTotal', Summary: { ColData: [{ value: 'TOTAL' }, { value: '41.00' }] } },
    ] },
  }) } };
  await f.comparePublished(baseline.active);
  let closedMonth;
  for (let i = 0; i < 80; i++) {
    closedMonth = (await f.live('/history/reliability?month=' + from.slice(0, 7))).data.reports;
    if (closedMonth?.state === 'ready') break;
    await delay(50);
  }
  assert.equal(closedMonth.state, 'ready');
  assert.equal(closedMonth.period.from, from);
  assert.equal(closedMonth.sales.status, 'balanced');
  assert.deepEqual([closedMonth.sales.providerPence, closedMonth.sales.comparedPence, closedMonth.sales.differencePence], [4100, 4100, 0]);
  assert.equal(closedMonth.receivables.status, 'incomplete', 'an unavailable month-end control cannot be presented as a zero balance');
  assert.equal(closedMonth.receivables.providerPence, null);
  const reportCalls = provider.state.calls.filter(call => call.path.includes('/reports/'));
  assert.deepEqual(new Set(reportCalls.map(call => call.path.split('/').at(-1))),
    new Set(['CustomerSales', 'CustomerBalance', 'AgedReceivables', 'CustomerBalanceDetail']));
  assert.ok(reportCalls.every(call => call.method === 'GET' && call.path.includes('/' + realm + '/')));
  const salesRequest = new URLSearchParams(reportCalls.find(call => call.path.endsWith('/CustomerSales')).query);
  assert.equal(salesRequest.get('accounting_method'), 'Accrual');
  assert.equal(salesRequest.get('end_date'), closedMonth.period.to);

  const changedAt = new Date().toISOString();
  // The individual resource knows the new owner before QuickBooks' query service catches up.
  const current = structuredClone(docs);
  current.SalesReceipt[0] = transaction('SalesReceipt', 'R-71', '6', 15, changedAt);
  current.CreditMemo.push(transaction('CreditMemo', 'C-71', '5', 3, changedAt));
  provider.state.historyCurrent = { production: current };
  provider.state.historyCdc.production.CreditMemo = current.CreditMemo;
  // Bring the next daily check forward while retaining the real checkpoint and overlap.
  await server.sqlAsync("UPDATE qb_history_feed_cursors SET retry_at=0 WHERE realm='1234567890' AND entity='CreditMemo'");
  const event = { specversion: '1.0', id: 'receipt-change-71', source: 'intuit.fixture', type: 'qbo.salesreceipt.updated.v1',
    intuitaccountid: realm, intuitentityid: '71', time: changedAt, datacontenttype: 'application/json', data: {} };
  assert.equal(await f.webhook([event], JSON.stringify([event]) + ' '), 401);
  const foreign = { ...event, intuitaccountid: '8888888', intuitentityid: '777' };
  assert.equal(await f.webhook([foreign, event]), 200);
  assert.equal(await f.webhook([event]), 200);

  // Only the 15-minute integration job runs here. The existing full capture is checked separately below.
  for (let i = 0; i < 15; i++) {
    await f.advanceVerificationCycle();
    const reads = provider.state.calls;
    if (['/salesreceipt/71', '/creditmemo/71'].every(path => reads.some(c => c.path.endsWith(path)))) break;
    await delay(60);
  }
  for (const path of ['/salesreceipt/71', '/creditmemo/71']) {
    assert.ok(provider.state.calls.some(c => c.method === 'GET' && c.path.endsWith(path)), 'current provider document read for ' + path);
  }
  assert.ok(provider.state.calls.some(c => c.path.endsWith('/cdc') && new URLSearchParams(c.query).get('entities')?.split(',').includes('CreditMemo')));
  assert.ok(!provider.state.calls.some(c => c.path.endsWith('/777')), 'mixed-realm notification did not look up the unrelated reference');
  const events = await server.sqlAsync("SELECT entity,entity_id,realm,source FROM qb_history_feed_events WHERE entity_id IN ('71','777')");
  assert.equal(events.filter(row => row.entity === 'SalesReceipt' && row.source === 'webhook').length, 1, 'duplicate delivery stored one receipt change');
  assert.ok(events.some(row => row.entity === 'CreditMemo' && row.source === 'cdc'));
  assert.ok(events.every(row => row.realm === realm && row.entity_id === '71'));
  const reliability = (await f.live('/history/reliability')).data;
  assert.equal(reliability.realmId, realm);
  assert.ok(reliability.feed && reliability.shadow && reliability.reports);
  assert.ok(!JSON.stringify(reliability).includes(privateNote));
  const mirror = await server.sqlAsync("SELECT entity,customer_ref,owner,present FROM qb_history_delta_mirror WHERE realm='1234567890' AND remote_id='71'");
  assert.ok(mirror.some(row => row.entity === 'SalesReceipt' && row.customer_ref === '6' && row.present === 1));
  assert.ok(mirror.some(row => row.entity === 'CreditMemo' && row.customer_ref === '5' && row.present === 1));
  assert.deepEqual(await ledger('Acorn Mill'), [], 'the former owner immediately loses the reassigned receipt');
  assert.deepEqual(await ledger('Juniper Coffee'), ['I-71'], 'only verified sales are shown to the new business');
  assert.deepEqual(await matches(baseline.active.id), { 'Invoice:71': initialRows['Invoice:71'] });

  // A successful read of an older copy cannot give the former owner access again.
  await server.sqlAsync('UPDATE qb_history_automation SET next_at=0');
  const lagged = await f.publishedAfter(baseline.active.id);
  await f.comparePublished(lagged.active);
  assert.deepEqual(await ledger('Acorn Mill'), [], 'an older bulk read cannot overrule newer ownership evidence');
  assert.deepEqual(await ledger('Juniper Coffee'), ['I-71']);

  provider.state.historyTransactions.production = current;
  await server.sqlAsync('UPDATE qb_history_automation SET next_at=0');
  const verified = await f.publishedAfter(lagged.active.id);
  await f.comparePublished(verified.active);
  assert.deepEqual(await matches(verified.active.id), {
    'Invoice:71': [local['Juniper Coffee'], 2900], 'SalesReceipt:71': [local['Juniper Coffee'], 1500], 'CreditMemo:71': [local['Acorn Mill'], -300],
  });
  assert.deepEqual(await ledger('Acorn Mill'), ['C-71']);
  assert.deepEqual(await ledger('Juniper Coffee'), ['I-71', 'R-71']);
  assert.deepEqual([verified.customers, verified.insights], [true, false]);

  // QuickBooks erases a payment's invoice links on void. Both the payment and its reversal
  // must reread the same invoice and affect the recorded balance exactly once.
  let latest = verified;
  for (const [action, balance, linked] of [['created', 11, true], ['voided', 29, false]]) {
    const at = new Date().toISOString();
    provider.state.payments.production.set('95', { Id: '95', TxnDate: saleDay, TotalAmt: linked ? 18 : 0,
      CustomerRef: { value: '6' }, MetaData: { LastUpdatedTime: at },
      Line: linked ? [{ Amount: 18, LinkedTxn: [{ TxnId: '71', TxnType: 'Invoice' }] }] : [],
    });
    Object.assign(current.Invoice[0], { Balance: balance, MetaData: { ...current.Invoice[0].MetaData, LastUpdatedTime: at } });
    const begin = provider.state.calls.length;
    assert.equal(await f.webhook([{ ...event, id: 'payment-95-' + action, intuitentityid: '95', time: at, type: 'qbo.payment.' + action + '.v1' }]), 200);
    await f.providerReadsAfter(begin, ['/payment/95', '/invoice/71']);
    await server.sqlAsync('UPDATE qb_history_automation SET next_at=0');
    latest = await f.publishedAfter(latest.active.id);
    await f.comparePublished(latest.active);
    const { summary } = await accountHistory('Juniper Coffee');
    assert.deepEqual([summary.salesCount, summary.salesNet, summary.recordedBalance], [2, 4400, balance * 100]);
    assert.deepEqual(await ledger('Acorn Mill'), ['C-71']);
  }

  // A delayed event and a lagging paged inventory both briefly report the retired assignment.
  // Later a new edit genuinely transfers the receipt back to the original business.
  for (const delayed of [true, false]) {
    const at = delayed ? new Date(Date.parse(changedAt) - 10_000).toISOString() : new Date().toISOString();
    current.SalesReceipt[0] = transaction('SalesReceipt', 'R-71', '5', delayed ? 12 : 15, at);
    const begin = provider.state.calls.length;
    assert.equal(await f.webhook([{ ...event, id: delayed ? 'delayed-old-copy' : 'new-transfer-back', time: at }]), 200);
    await f.providerReadsAfter(begin, ['/salesreceipt/71']);
    await server.sqlAsync('UPDATE qb_history_automation SET next_at=0');
    latest = await f.publishedAfter(latest.active.id);
    if (delayed) assert.deepEqual(await ledger('Acorn Mill'), ['C-71'], 'a stale published owner is private immediately');
    await f.comparePublished(latest.active);
    assert.deepEqual(await ledger('Acorn Mill'), delayed ? ['C-71'] : ['C-71', 'R-71'],
      'only newer source evidence can transfer the same receipt back to its former owner');
    if (!delayed) assert.deepEqual(await ledger('Juniper Coffee'), ['I-71']);
  }
  assert.ok(provider.state.calls.every(call => call.method === 'GET' || (call.method === 'POST' && call.path === '/token')), 'the history flow issued only reads to accounting');
  const gate = Promise.withResolvers();
  const lateAt = new Date().toISOString();
  const late = { ...transaction('SalesReceipt', 'LATE-88', '6', 15, lateAt), Id: '88' };
  current.SalesReceipt.push(late);
  provider.state.readGate = { path: '/salesreceipt/88', once: true, wait: gate.promise };
  const delivery = f.webhook([{ ...event, id: 'in-flight-at-revocation', intuitentityid: '88', time: lateAt }]);
  const work = f.advanceVerificationCycle();
  try {
    for (let i = 0; i < 120 && provider.state.readGate; i++) await delay(25);
    assert.equal(provider.state.readGate, null, 'the provider read reached the old company before it was disconnected');
    const liveVersion = (await f.live('/status')).data.connection.version;
    await f.live('/disconnect', { body: { ifVersion: liveVersion } });
  } finally {
    gate.resolve();
    await work;
    assert.equal(await delivery, 200);
  }
  await f.advanceVerificationCycle();
  assert.deepEqual(await server.sqlAsync("SELECT remote_id FROM qb_history_delta_mirror WHERE remote_id='88'"), [],
    'a provider response received after revocation cannot populate the private mirror');
  const disconnected = (await f.live('/history/reliability')).data;
  assert.equal(disconnected.connected, false);
  assert.ok(!JSON.stringify(disconnected).includes('R-71'));
  assert.equal((await f.history()).active, null);
});

test('a signed Intuit merge between two confirmed businesses keeps transferred sales private across later full captures', { timeout: 150000 }, async t => {
  const { f, provider, server, docs, baseline, ledger } = await establishAccounts(t, { confirmAliases: true });
  await f.comparePublished(baseline.active);
  const mergedAt = new Date().toISOString();
  for (const customer of provider.state.customers) customer.MetaData = { LastUpdatedTime: mergedAt };
  provider.state.customers[0].Active = false;
  docs.SalesReceipt[0] = transaction('SalesReceipt', 'R-71', '6', 12, mergedAt);
  const event = { specversion: '1.0', id: 'two-confirmed-businesses-merge', type: 'qbo.customer.merged.v1',
    source: 'intuit.fixture', intuitaccountid: realm, intuitentityid: '6', time: mergedAt, data: { deletedid: '5' } };
  const begin = provider.state.calls.length;
  assert.equal(await f.webhook([event]), 200);
  await f.providerReadsAfter(begin, ['/customer/5', '/customer/6']);
  const [merge] = await server.sqlAsync('SELECT source_id,survivor_id FROM qb_history_delta_merges');
  assert.deepEqual(merge, { source_id: '5', survivor_id: '6' });

  let active = baseline.active;
  for (let pass = 0; pass < 3; pass++) {
    await server.sqlAsync('UPDATE qb_history_automation SET next_at=0');
    active = (await f.publishedAfter(active.id)).active;
    await f.comparePublished(active);
    await f.advanceVerificationCycle();
    assert.ok(!(await ledger('Juniper Coffee')).includes('R-71'), 'a transferred receipt still belongs to two contradictory local billing identities');
    assert.equal(await f.webhook([event]), 200, 'repeated notification retains the original set of affected sales');
  }
  assert.deepEqual(await ledger('Juniper Coffee'), ['I-71'], 'the unrelated invoice with the same ID remains visible');
  assert.deepEqual(await server.sqlAsync("SELECT remote_id FROM qb_history_aliases WHERE source='merge'"), []);
});

test('a delayed customer merge protects a historical sale first seen under the surviving customer', { timeout: 150000 }, async t => {
  const { f, server, baseline, ledger, earlyMergeTime } = await establishAccounts(t, { confirmAliases: true, mergeBeforeCapture: true });
  await f.comparePublished(baseline.active);
  const event = { specversion: '1.0', id: 'merge-before-first-capture', type: 'qbo.customer.merged.v1', source: 'intuit.fixture',
    intuitaccountid: realm, intuitentityid: '6', time: earlyMergeTime, data: { deletedid: '5' } };
  assert.equal(await f.webhook([event]), 200);
  assert.ok(!(await ledger('Juniper Coffee')).includes('R-71'), 'receiving the late notification immediately withdraws the unproven sale');
  await server.sqlAsync('UPDATE qb_history_automation SET next_at=0');
  const next = await f.publishedAfter(baseline.active.id);
  await f.comparePublished(next.active);
  assert.ok(!(await ledger('Juniper Coffee')).includes('R-71'), 'another capture after the merger cannot prove earlier ownership');
  assert.ok(!(await ledger('Acorn Mill')).includes('R-71'));
});
