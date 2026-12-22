import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { money } from '../public/wholesale/order.js';

// Run the same card renderers used by My orders, without booting the catalogue.
const source = readFileSync(new URL('../public/wholesale/wholesale.js', import.meta.url), 'utf8');
const ui = vm.createContext({ money });
vm.runInContext(source.slice(source.indexOf('const escape = '), source.indexOf('let storageAvailable')) +
  source.match(/^const (?:shortOrder|contactLink) = .*$/gm).join('\n') + '\n' +
  source.slice(source.indexOf('function customerInvoiceCard'), source.indexOf('function openInvoiceDocuments')), ui);

const base = {
  id: 42, number: 'INV-42', invoiceDate: '2026-12-01', orderId: 'WS-42', billTo: { name: 'Buyer' },
  totals: { grossPence: 5000, netPence: 5000, vatPence: 0 },
  paymentTerms: { label: '14 days' }, paymentInstructions: 'Quote the invoice number',
};
const paid = { status: 'paid', paid: true, outstandingPence: 0 };
const partial = { status: 'part-paid', paid: false, outstandingPence: 1500, overdue: true };
const card = (payment, props = {}) => ui.customerInvoiceCard({ ...base, payment, ...props }, new Set());
const position = (payment, record) => ui.customerPaymentStatus({ ...base, payment }, record).html;
const payment = { date: '2026-12-02', amountPence: 3000 };
const credit = { date: '2026-12-03', amountPence: 500 };

test('the dated paid badge and latest copy preserve the original protected invoice', () => {
  const html = card({ ...paid, paidDate: '2026-12-04' });
  assert.match(html, /invoice-state paid">Paid<.*invoice-paid-date">4 Dec 2026</);
  assert.match(html, /data-invoice-status-pdf href="\/api\/wholesale\/invoices\/42\/status\/pdf" target="_blank" rel="noopener"/);
  assert.match(html, /data-invoice-pdf href="\/api\/wholesale\/invoices\/42\/pdf" target="_blank" rel="noopener"/);
  assert.doesNotMatch(html, /How to pay|Quote the invoice|invoice-balance|receipt\/pdf/);
  assert.match(card(partial), /Part paid · Overdue[\s\S]*Remaining balance <strong>£15\.00/);
});

test('a zero balance alone does not imply a payment or a receipt', () => {
  const exported = { ...paid, source: 'quickbooks' };
  assert.match(card(exported), />Settled</);
  const credited = { status: 'settled', balancePence: 0, appliedPence: 5000, payments: [],
    adjustments: [{ ...credit, amountPence: 5000 }], receiptAvailable: true };
  assert.doesNotMatch(position(exported, credited), />Paid</);
  assert.doesNotMatch(ui.paymentHistoryHtml(base, credited), /receipt\/pdf/);
  const verified = { status: 'paid', balancePence: 0, payments: [payment, { date: '2026-12-05', amountPence: 2000 }], adjustments: [] };
  assert.match(position(exported, verified), />Paid<.*5 Dec 2026/);
});

test('payment history labels credits separately and uses the server’s receipt eligibility', () => {
  const record = { status: 'part-paid', balancePence: 1500, appliedPence: 3500,
    payments: [payment], adjustments: [credit], receiptAvailable: true };
  const html = ui.paymentHistoryHtml(base, record);
  assert.match(html, /Credit applied.*3 Dec 2026.*£5\.00.*Payment.*2 Dec 2026.*£30\.00.*Total applied.*£35\.00/);
  assert.match(html, /data-invoice-receipt-pdf href="\/api\/wholesale\/invoices\/42\/receipt\/pdf"/);
  assert.doesNotMatch(ui.paymentHistoryHtml(base, { ...record, receiptAvailable: false }), /receipt\/pdf/);
  assert.match(position(partial, { ...record, payments: [] }), /Part credited/);
});

test('cancellation, voids, reviews and pending checks avoid instructions to pay', () => {
  const cancellationReview = { reason: 'An order was cancelled. Payment reminders are on hold.' };
  const html = card(partial, { cancellationReview });
  assert.match(html, /Cancellation review[\s\S]*reminders are on hold/);
  assert.doesNotMatch(html, /How to pay|Quote the invoice|invoice-balance|Overdue|Refunded/);
  for (const state of [{ status: 'review', outstandingPence: null }, { status: 'voided', outstandingPence: 0 }]) {
    assert.doesNotMatch(card(state), /How to pay|Quote the invoice|invoice-balance|>Paid</);
  }
  const checks = [
    { status: 'review', balancePence: null },
    { status: 'part-paid', balancePence: 1500, incomingPayment: true },
    { status: 'part-paid', balancePence: 1500, cancellationReview: true },
    { status: 'paid', balancePence: 0 },
  ];
  for (const check of checks) {
    const updated = position(partial, { payments: [payment], adjustments: [], ...check });
    assert.match(updated, /invoice-state review/);
    assert.doesNotMatch(updated, /Remaining balance|Overdue|>Paid</);
  }
});

test('credit notes and refunds link only to account documents and escape display numbers', () => {
  const item = { id: '1-ab123', number: '<test>', day: '2026-12-01', grossPence: -2500 };
  for (const [kind, label] of [['credit', 'Credit note'], ['refund', 'Refund']]) {
    const html = ui.adjustmentHtml({ ...item, kind });
    assert.match(html, /href="\/api\/wholesale\/invoices\/adjustments\/1-ab123\/pdf"/);
    assert.ok(html.includes(label + ' &lt;test&gt;'));
    assert.match(html, /-£25\.00/);
    assert.doesNotMatch(html, /<test>|customer=|branch=/);
  }
  for (const invalid of [{ id: '../42' }, { kind: 'sale' }, { grossPence: 123 }]) {
    assert.throws(() => ui.adjustmentHtml({ ...item, kind: 'credit', ...invalid }));
  }
});
