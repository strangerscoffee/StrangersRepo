import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = name => readFileSync(new URL('../public/admin/' + name + '.js', import.meta.url), 'utf8');
const admin = source('admin');
const base = '/api/admin/wholesale/invoices';
const invoice = {
  id: 15, number: 'INV-15', customerId: 'cafe', billTo: { name: 'Tea & Coffee' },
  orderId: 'WS-' + 'A'.repeat(32), orderReference: 'Order 15', invoiceDate: '2026-06-02', dueDate: '2026-07-02',
  payment: { source: 'quickbooks', status: 'overdue', overdue: true, outstandingPence: 4000 }, totals: { grossPence: 4000 },
};
const identity = { number: invoice.number, customer: invoice.customerId, business: invoice.billTo.name };
const evidence = {
  id: invoice.id, number: invoice.number, status: 'part-paid', balancePence: 1000, appliedPence: 3000,
  source: 'QuickBooks', receiptAvailable: true, checkedAt: Date.UTC(2026, 7, 1),
  payments: [{ date: '2026-07-07', amountPence: 2500 }], adjustments: [{ date: '2026-07-10', amountPence: 500 }],
};
const cancelled = { orderIds: [invoice.orderId], reason: 'Check this cancelled order. Payment reminders are on hold.' };

// Exercise the real Payment Hub renderers and delegated actions with a small sheet host.
function hub(read) {
  const calls = [];
  let panel;
  const window = { WholesaleQuickBooks: () => ({}), PaymentHubReceipts: () => ({ select() {} }) };
  const document = {
    addEventListener() {}, documentElement: { hasAttribute: () => false },
    querySelector: selector => selector === '#sheet .wi-sheet' ? panel : selector === '#sheetTitle' ? null : { addEventListener() {} },
  };
  const context = { window, document, location: { hash: '#payment-hub/invoices' }, URLSearchParams, AbortController, clearTimeout,
    MutationObserver: class { observe() {} disconnect() {} } };
  const markup = runInNewContext(admin.slice(admin.indexOf('const RAW ='), admin.indexOf('const P =')) +
    '({html,raw,put,part})', context);
  for (const name of ['wholesale-invoice-workflows', 'wholesale-invoice-workspace', 'wholesale-invoices']) {
    runInNewContext(source(name), context);
  }
  const api = (method, path) => {
    calls.push(method + ' ' + path);
    return read(method, path);
  };
  const closeSheet = () => { if (panel) panel.isConnected = false; };
  const openSheet = (content, handle) => {
    closeSheet();
    const body = {};
    panel = { markup: markup.part(content), body, handle, dataset: {}, isConnected: true,
      setAttribute() {}, removeAttribute() {}, contains: () => false, querySelectorAll: () => [],
      querySelector: selector => selector === '.wi-body' ? body : null };
  };
  const ui = window.WholesaleInvoices({ api, ...markup, svg: () => '', openSheet, closeSheet });
  const view = async (record, query = '') => {
    ui.selectRoute({ view: 'invoices', query });
    return markup.part(await ui.view(async path => path.endsWith('/invoice-settings') ? { ready: true }
      : path.startsWith(base + '/15') ? { invoice: record, evidence: {} } : { invoices: [record], count: 1 }));
  };
  return { calls, view, ui, sheet: () => panel.markup, body: () => panel.body.innerHTML,
    click: (name, dataset = {}) => panel.handle(name, { dataset, closest: () => panel }),
    documents: data => ui.act('wh-invoice-documents', '15', { dataset: { ...identity, ...data } }) };
}

test('Invoice documents are on demand, scoped to the selected branch and show cash and credits separately', async () => {
  const admin = hub(async () => evidence);
  const initial = await admin.view(invoice, 'customer=cafe&branch=market');
  assert.match(initial, /wh-invoice-documents/);
  assert.match(initial, /\/15\/pdf\?customer=cafe&amp;branch=market/);
  assert.match(initial, /Preview reminder/);
  assert.deepEqual(admin.calls, []);
  await admin.documents();
  assert.deepEqual(admin.calls, ['GET ' + base + '/15/documents?customer=cafe&branch=market']);
  assert.match(admin.sheet(), /INV-15 · Tea &amp; Coffee/);
  const files = admin.body();
  assert.match(files, /Credit applied[\s\S]*£5\.00[\s\S]*Payment received[\s\S]*£25\.00/);
  for (const suffix of ['/pdf', '/receipt/pdf', '/status/pdf']) {
    assert.ok(files.includes(base + '/15' + suffix + '?customer=cafe&amp;branch=market'));
  }
  assert.doesNotMatch(files, /data-sheet="account-adjustments"/);
  assert.match(files, /Whole account/);
  await admin.documents({ branch: 'station' });
  assert.equal(admin.calls.at(-1), 'GET ' + base + '/15/documents?customer=cafe&branch=station');
});

test('A cleared balance or a credit alone never offers a payment receipt', async () => {
  const admin = hub(async () => ({ ...evidence, payments: [], status: 'settled', balancePence: 0, receiptAvailable: false }));
  for (const status of ['paid', 'part-paid', 'review', 'settled', 'voided']) {
    const page = await admin.view({ ...invoice, payment: { status, outstandingPence: status === 'review' ? null : 0 } });
    assert.match(page, /\/15\/status\/pdf/);
  }
  await admin.documents();
  assert.match(admin.body(), /No payment due/);
  assert.match(admin.body(), /Credit applied/);
  assert.doesNotMatch(admin.body(), /receipt\/pdf|Payment received/);
});

test('Credit notes and refunds stay with the whole account when paging and returning to an invoice', async () => {
  const item = { day: '2026-07-06', grossPence: -1500, capturedAt: Date.UTC(2026, 6, 10) };
  const admin = hub(async (_, path) => path.endsWith('/documents') ? evidence : path.includes('cursor=')
    ? { items: [{ ...item, kind: 'refund', number: 'RF-5', id: 'r5' }] }
    : { items: [{ ...item, kind: 'credit', number: '<CN-2>', id: 'c2' }], nextCursor: 'more' });
  await admin.documents();
  await admin.click('account-adjustments');
  assert.equal(admin.calls.at(-1), 'GET ' + base + '/adjustments?customer=cafe');
  assert.match(admin.body(), /&lt;CN-2&gt;/);
  assert.match(admin.body(), /-£15\.00/);
  assert.match(admin.body(), /adjustments\/c2\/pdf\?customer=cafe/);
  await admin.click('earlier-documents', { cursor: 'more' });
  assert.equal(admin.calls.at(-1), 'GET ' + base + '/adjustments?customer=cafe&cursor=more');
  assert.match(admin.body(), /Refund PDF/);
  assert.match(admin.body(), /adjustments\/r5\/pdf\?customer=cafe/);
  await admin.click('newer-documents');
  assert.match(admin.body(), /Credit note PDF/);
  await admin.click('wi-back');
  assert.match(admin.sheet(), /Invoice documents/);
  assert.equal(admin.calls.at(-1), 'GET ' + base + '/15/documents');
});

test('Late and failed evidence reads cannot leave a receipt from another selection', async () => {
  const late = Promise.withResolvers();
  let reads = 0;
  const admin = hub(async () => {
    if (++reads === 1) return late.promise;
    if (reads === 2) throw new Error('Check again.');
    return { ...evidence, receiptAvailable: false, payments: [] };
  });
  const old = admin.documents();
  await admin.documents();
  assert.match(admin.body(), /Check again\./);
  assert.match(admin.body(), /Original PDF/);
  await admin.click('retry-documents');
  late.resolve(evidence);
  await old;
  assert.doesNotMatch(admin.body(), /receipt\/pdf|Check again/);
  assert.match(admin.body(), /Credit applied/);
});

test('Cancelled billed orders keep the recorded balance and suppress reminder previews and resumption', async () => {
  const record = { ...invoice, cancellationReview: cancelled };
  const admin = hub(async (_, path) => path.endsWith('/reminders')
    ? { cancellationReview: cancelled, history: [], hold: { reason: 'Manual check' } } : { invoice: record });
  const page = await admin.view(record);
  assert.match(page, /Review cancellation/);
  assert.match(page, /#wholesale\/orders\?order=WS-A{32}/);
  assert.match(page, /Payment reminders are on hold/);
  assert.match(page, /£40\.00/);
  assert.match(page, /\/15\/status\/pdf/);
  assert.doesNotMatch(page, /Preview reminder/);
  await admin.ui.act('wh-invoice-reminder', '15');
  assert.match(admin.sheet(), /Payment reminders are on hold/);
  assert.doesNotMatch(admin.sheet(), /Send reminder|Resume reminders|Check QuickBooks/);
  assert.ok(admin.calls.every(call => call.startsWith('GET ')));
});

test('A paid issued invoice opens its status copy and receipt and returns without payment instructions', async () => {
  const issued = {
    ...invoice, payment: { status: 'paid', paid: true, outstandingPence: 0 },
    paymentInstructions: 'Pay us now', paymentTerms: { label: '30 days' },
    lines: [{ quantity: 1, description: 'House coffee', vatBasisPoints: 0 }], vatBreakdown: [],
    totals: { netPence: 4000, vatPence: 0, grossPence: 4000 },
  };
  const admin = hub(async (_, path) => path.includes('/documents')
    ? { ...evidence, status: 'paid', balancePence: 0, appliedPence: 4000 } : { invoice: issued });
  await admin.view(issued, 'customer=cafe&branch=north');
  await admin.ui.act('wh-invoice-document', '15', { closest: () => ({}), isConnected: true });
  assert.match(admin.sheet(), /wiDownloadPdf" href="[^"]*\/15\/status\/pdf\?customer=cafe&amp;branch=north/);
  assert.doesNotMatch(admin.sheet(), /Pay us now|How to pay/);
  await admin.click('wi-documents');
  assert.match(admin.body(), /\/15\/receipt\/pdf\?customer=cafe&amp;branch=north/);
  await admin.click('wi-back');
  assert.match(admin.sheet(), /wiIssuedInvoice/);
});

test('Statement previews exclude cancelled invoices from the displayed overdue figure', async () => {
  const statement = { business: identity.business, asAt: Date.now(), balancePence: 700, unconfirmed: 1,
    lines: [
      { number: 'INV-15', totalPence: 4000, appliedPence: 999, balancePence: 3001, dueDate: '2020-05-05', cancellationReview: 1 },
      { number: 'INV-16', totalPence: 700, appliedPence: 0, balancePence: 700, dueDate: '2020-06-06' },
    ] };
  const admin = hub(async () => statement);
  const route = { view: 'invoices', query: 'customer=cafe&branch=all&statement=1' };
  admin.ui.selectRoute(route);
  await admin.ui.afterRoute(route);
  assert.match(admin.sheet(), /Review cancellation/);
  assert.match(admin.sheet(), /Overdue[\s\S]*£7\.00/);
  assert.doesNotMatch(admin.sheet(), /£37\.01|£9\.99|£30\.01/);
});
