import assert from 'node:assert/strict';
import { test } from 'node:test';
import { establishAccounts, from, privateNote, realm, transaction } from './fixtures/quickbooks-history-change-flow.mjs';

const monthBefore = new Date(from + 'T00:00:00Z');
monthBefore.setUTCMonth(monthBefore.getUTCMonth() - 1);
const olderMonth = monthBefore.toISOString().slice(0, 7);
const olderDay = olderMonth + '-15';

function sourceCustomer(id, name) {
  return { Id: id, Active: true, DisplayName: name, CurrencyRef: { value: 'GBP' } };
}

function olderTransaction(kind, number, customer, amount, id = '71') {
  return { ...transaction(kind, number, customer, amount), Id: id, TxnDate: olderDay,
    MetaData: { CreateTime: olderDay + 'T08:00:00Z', LastUpdatedTime: olderDay + 'T08:00:00Z' } };
}

function salesControl(params, customers) {
  const total = customers.reduce((sum, [, amount]) => sum + amount, 0);
  return {
    Header: { ReportName: 'CustomerSales', Currency: 'GBP', ReportBasis: 'Accrual',
      StartPeriod: params.get('start_date'), EndPeriod: params.get('end_date'), SummarizeColumnsBy: 'Total' },
    Columns: { Column: [{ ColType: 'Customer', ColTitle: 'Customer' }, { ColType: 'Money', ColTitle: 'Total' }] },
    Rows: { Row: [
      ...customers.map(([id, amount]) => ({ type: 'Data', ColData: [{ id, value: 'Business ' + id }, { value: amount.toFixed(2) }] })),
      { type: 'Section', group: 'GrandTotal', Summary: { ColData: [{ value: 'TOTAL' }, { value: total.toFixed(2) }] } },
    ] },
  };
}

async function completedMonth(f, month, after = 0) {
  let last;
  for (let attempt = 0; attempt < 8; attempt++) {
    last = (await f.live('/history/reliability?month=' + month)).data.reports;
    if (last?.state === 'ready' && last.checkedAt > after) return last;
    await f.advanceVerificationCycle();
  }
  assert.fail('Expected a newly completed QuickBooks comparison for ' + month + ': ' + JSON.stringify(last));
}

test('a backdated correction and a newly matched wholesale credit reconcile across Settings and customer ledgers', { timeout: 180000 }, async t => {
  let invoiceTotal = 29;
  const { f, provider, server, docs, local, baseline, ledger, accountHistory, matches } = await establishAccounts(t, {
    captureFrom: olderMonth + '-01',
    prepareCapture(state, documents) {
      state.customers.push(sourceCustomer('7', 'Maple Garden'), sourceCustomer('8', 'Orchard Grove'));
      documents.Invoice[0] = olderTransaction('Invoice', 'I-71', '6', 29);
      documents.CreditMemo.push(olderTransaction('CreditMemo', 'C-71', '7', 6));
      documents.RefundReceipt.push(olderTransaction('RefundReceipt', 'RF-82', '8', 4, '82'));
      state.historyReports = { production: { CustomerSales: params => salesControl(params,
        params.get('start_date').startsWith(olderMonth) ? [['6', invoiceTotal], ['7', -6], ['8', -4]] : [['5', 12]]) } };
    },
  });
  const withheld = async (run, filter = {}) => (await f.live('/history/withheld?' + new URLSearchParams({ id: run.id, ...filter }))).data;
  const before = await withheld(baseline.active);
  assert.equal(before.withheldCount, 2);
  assert.equal(before.knownNetPence, -1000);
  assert.equal(before.release.previousPublishedAt, null);
  const group = before.groups.find(row => row.customerRef === '7');
  assert.ok(group?.reasonCode);
  const detail = await withheld(baseline.active, { view: 'documents', customerRef: group.customerRef, businessId: group.businessId || '', reasonCode: group.reasonCode });
  assert.deepEqual(detail.documents.map(row => [row.kind, row.id, row.number, row.netPence]), [['CreditMemo', '71', 'C-71', -600]]);
  assert.ok(!JSON.stringify(detail).includes(privateNote));

  await completedMonth(f, from.slice(0, 7));
  // Age only the local completion time to run the hourly backfill during this test.
  await server.sqlAsync('UPDATE qb_history_report_months SET checked_at=checked_at-7200000 WHERE checked_at>0');
  const historical = await completedMonth(f, olderMonth);
  assert.deepEqual([historical.sales.status, historical.sales.providerPence, historical.sales.comparedPence, historical.sales.excludedPence],
    ['balanced', 1900, 2900, -1000]);

  // A real account is opened for an existing QuickBooks buyer. Its historical credit must
  // stay private until the new capture confirms ownership, even though its ID also exists on an invoice.
  local['Maple Garden'] = (await f.request('/api/admin/wholesale/customers', { status: 201, body: {
    business: 'Maple Garden', contact: 'Maple buyer', email: 'maple@example.test',
    address: '8 Fixture Lane', postcode: 'NR1 1AA', status: 'Active',
  } })).data.customer.id;
  await f.request('/api/admin/crm/sync', { body: {} });
  assert.deepEqual(await ledger('Maple Garden'), []);
  invoiceTotal = 31;
  const changedAt = new Date().toISOString();
  docs.Invoice[0] = olderTransaction('Invoice', 'I-71', '6', invoiceTotal);
  docs.Invoice[0].MetaData.LastUpdatedTime = changedAt;
  const event = { specversion: '1.0', id: 'fixture-correct-older-invoice-71', source: 'intuit.fixture',
    type: 'qbo.invoice.updated.v1', intuitaccountid: realm, intuitentityid: '71', time: changedAt, data: {} };
  const start = provider.state.calls.length;
  assert.equal(await f.webhook([event]), 200);
  assert.equal(await f.webhook([event]), 200);
  const rechecking = (await f.live('/history/reliability?month=' + olderMonth)).data.reports;
  assert.equal(rechecking.state, 'rechecking');
  assert.deepEqual([rechecking.checkedAt, rechecking.sales.providerPence], [historical.checkedAt, 1900]);
  await f.providerReadsAfter(start, ['/invoice/71']);
  const feed = (await f.live('/history/reliability')).data.feed;
  assert.ok(feed.checkpoints.find(row => row.entity === 'Invoice').lastSignedReceivedAt > 0);
  assert.equal(feed.checkpoints.find(row => row.entity === 'CreditMemo').lastSignedReceivedAt, null);
  await server.sqlAsync('UPDATE qb_history_automation SET next_at=0');
  const current = await f.publishedAfter(baseline.active.id);
  await f.comparePublished(current.active);

  const nowWithheld = await withheld(current.active);
  assert.deepEqual([nowWithheld.withheldCount, nowWithheld.knownNetPence], [1, -400]);
  assert.deepEqual(nowWithheld.groups.map(row => row.customerRef), ['8']);
  assert.equal(nowWithheld.release.count, 1);
  assert.deepEqual(current.automation.release, nowWithheld.release);
  assert.ok(nowWithheld.release.previousPublishedAt > 0);
  assert.deepEqual(await matches(current.active.id), {
    'Invoice:71': [local['Juniper Coffee'], 3100],
    'SalesReceipt:71': [local['Acorn Mill'], 1200],
    'CreditMemo:71': [local['Maple Garden'], -600],
  });
  assert.deepEqual(await ledger('Maple Garden'), ['C-71']);
  const juniper = await accountHistory('Juniper Coffee');
  assert.deepEqual([juniper.documents.map(row => row.number), juniper.summary.salesNet, juniper.summary.recordedBalance], [['I-71'], 3100, 3100]);
  const corrected = await completedMonth(f, olderMonth, historical.checkedAt);
  assert.deepEqual([corrected.sales.status, corrected.sales.providerPence, corrected.sales.comparedPence,
    corrected.sales.excludedPence, corrected.sales.differencePence], ['balanced', 2100, 2500, -400, 0]);
  assert.equal(corrected.receivables.comparedPence, null);
  assert.ok(provider.state.calls.every(call => call.method === 'GET' || (call.method === 'POST' && call.path === '/token')));
});
