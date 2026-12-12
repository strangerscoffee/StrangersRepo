import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SETUP_CODE, startServer } from '../harness.mjs';
import { quickBooksVars, startQuickBooksProvider } from '../quickbooks-provider.mjs';
import { ukDay } from '../../src/insightsMath.ts';
import { quarterHourJobs } from '../../src/scheduledJobs.ts';

const wholesale = '/api/admin/wholesale';
const qb = wholesale + '/quickbooks';
export const realm = '1234567890';
const verifier = 'fixture-only-change-flow-signature';
export const privateNote = 'Fixture memo must stay in the simulated books';
const now = new Date(ukDay(Date.now()) + 'T12:00:00Z');
export const saleDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString().slice(0, 10);
export const from = saleDay.slice(0, 7) + '-01';

export function transaction(kind, number, customer, amount, updatedAt = saleDay + 'T08:00:00Z') {
  return {
    Id: '71', TxnDate: saleDay, DocNumber: number, CustomerRef: { value: customer },
    MetaData: { CreateTime: saleDay + 'T08:00:00Z', LastUpdatedTime: updatedAt },
    CurrencyRef: { value: 'GBP' }, GlobalTaxCalculation: 'TaxExcluded',
    TotalAmt: amount, TxnTaxDetail: { TotalTax: 0 }, ...(kind === 'Invoice' ? { Balance: amount } : {}),
    PrivateNote: privateNote, Line: [{ DetailType: 'SalesItemLineDetail', Amount: amount, SalesItemLineDetail: { Qty: 1, ItemRef: { value: '50' } } }],
  };
}

async function readComparedCapture(server) {
  // Wrangler can briefly hold the local database lock while the cron jobs finish.
  for (let attempt = 1; ; attempt++) {
    try {
      return await server.sqlAsync('SELECT complete_run FROM qb_history_delta_state');
    } catch (error) {
      if (attempt === 3 || !/database is locked: SQLITE_BUSY\b/.test(error.stderr ?? '')) throw error;
      await delay(attempt * 100);
    }
  }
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
      const state = await readComparedCapture(server);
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

export async function establishAccounts(t, { confirmAliases = false, mergeBeforeCapture = false, captureFrom = from, prepareCapture } = {}) {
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
  if (prepareCapture) prepareCapture(provider.state, docs);
  let earlyMergeTime;
  if (mergeBeforeCapture) {
    const mergedAt = Date.now();
    earlyMergeTime = new Date(mergedAt).toISOString();
    provider.state.customers[0].Active = false;
    for (const customer of provider.state.customers) customer.MetaData = { LastUpdatedTime: earlyMergeTime };
    docs.SalesReceipt[0] = transaction('SalesReceipt', 'R-71', '6', 12, earlyMergeTime);
    // The merger occurred on this connection and its posting second closed before capture.
    await delay(1001 - mergedAt % 1000);
  }
  const initial = await f.history();
  await f.live('/history/automation', { body: { enabled: true, realmId: realm, connectionVersion: company.version, ifVersion: initial.automation.version, from: captureFrom } });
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
