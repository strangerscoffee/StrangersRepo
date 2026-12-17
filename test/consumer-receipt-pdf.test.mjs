import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consumerReceiptFromOrder, renderConsumerReceipt } from '../src/consumerReceipt.js';
import { pdf as financePdf } from '../src/financePdf.ts';
import { consumerReceiptPdf } from '../src/consumerReceiptPdf.ts';

const reference = 'SC-01ABCC50';
function receipt(overrides = {}) {
  return consumerReceiptFromOrder({
    reference, createdAt: '2026-07-16T23:30:00Z', paymentMode: 'test',
    contact: { name: 'Confidential shopper', email: 'private@example.test' },
    method: 'delivery', deliveryService: 'royal-mail-tracked-48',
    lines: [{ product: { name: 'Brazil · Bom Jesus' }, size: '250g', grind: 'Whole bean', qty: 2, unitPrice: 1400 }],
    pricing: { subtotal: 2800, shipping: 315, total: 3115 },
    ...overrides,
  }, reference);
}

// Read the actual page text and check its printed bounds, including continued tables.
function pagesOf(snapshot) {
  const raw = Buffer.from(consumerReceiptPdf(snapshot)).toString('latin1');
  const decoder = new TextDecoder('windows-1252');
  // Page content is uncompressed. Embedded fonts have a separate /FlateDecode stream.
  const pages = [...raw.matchAll(/<< \/Length \d+ >>\nstream\n([\s\S]*?)\nendstream/g)];
  assert.equal(pages.length, Number(raw.match(/\/Type \/Pages [^>]*\/Count (\d+)/)[1]));
  assert.ok(pages.length > 0);
  return pages.map(([, content]) => {
    const boxes = [];
    for (const [, font, pt, x, y, hex] of content.matchAll(/BT \/F(\d) ([\d.]+) Tf .*? ([\d.-]+) ([\d.-]+) Tm <([a-f0-9]+)> Tj ET/g)) {
      const text = decoder.decode(Buffer.from(hex, 'hex'));
      const size = Number(pt), left = Number(x), baseline = Number(y);
      const right = left + financePdf.width(text, size, font === '2', font === '3');
      assert.ok(left >= 24 && right < 572 && baseline >= 24 && baseline + size < 818, 'Inside A4 bounds: ' + text);
      for (const box of boxes) {
        const overlap = Math.min(box.right, right) - Math.max(box.left, left);
        if (overlap > 1) assert.ok(Math.abs(box.baseline - baseline) > Math.min(box.size, size) * .8, box.text + ' overlaps ' + text);
      }
      boxes.push({ left, right, baseline, size, text });
    }
    return boxes.map(box => box.text).join('\n');
  });
}

test('consumer receipt shows the approved UK date, unit and extended prices, delivery, total and test warning', () => {
  const doc = receipt();
  const saved = structuredClone(doc);
  const pages = pagesOf(doc);
  assert.equal(pages.length, 1);
  const [page] = pages;
  for (const label of ['Strangers Coffee Company', 'Order receipt', reference, '17 Jul 2026', 'Royal Mail Tracked 48',
    'Brazil · Bom Jesus', '250 g · Beans', 'Unit price', '£14.00', '£28.00', '£3.15', '£31.15', 'sales@strangerscoffee.com',
    'No payment was taken for this test order.']) assert.ok(page.includes(label), label);
  assert.doesNotMatch(page, /Confidential shopper|private@example|royal-mail-tracked-48|Payment received/);
  assert.deepEqual(doc, saved);
});

test('collection receipts omit unavailable dates and avoid unsupported payment claims', () => {
  const [page] = pagesOf(receipt({ method: 'collection', paymentMode: 'live', createdAt: null,
    pricing: { subtotal: 2800, shipping: 0, total: 2800 } }));
  assert.match(page, /Collection/);
  assert.match(page, /£0\.00/);
  assert.doesNotMatch(page, /Delivery|Royal Mail|Order date|test order|Payment received|Paid/i);
});

test('cancellation and test flags cannot establish a refund, even alongside live payment fields', () => {
  for (const flag of [{ paymentMode: 'test' }, { paymentStatus: 'test' }, { preview: true }, { test: true }]) {
    const doc = receipt({
      status: 'cancelled', timeline: [{ status: 'cancelled', at: '2026-07-17T23:30:00Z' }],
      paymentMode: 'live', paymentStatus: 'refunded', netPaidPence: 0, ...flag,
    });
    for (const output of [renderConsumerReceipt(doc), ...pagesOf(doc)]) {
      assert.match(output, /Order cancelled on 18 Jul 2026\. No payment was taken for this test order\./);
      assert.match(output, /Original total/);
      assert.match(output, /£31\.15/);
      assert.doesNotMatch(output, /refund|paid|payment received|thank you for your order/i);
    }
  }
});

test('only the current cancellation is shown and its date must be supported by the timeline', () => {
  const timeline = [{ status: 'cancelled', at: '2026-07-01T12:00:00Z' }];
  for (const status of ['cancelled', 'completed', 'dispatched']) {
    const doc = receipt({ paymentMode: 'live', status, timeline });
    for (const output of [renderConsumerReceipt(doc), ...pagesOf(doc)]) {
      if (status === 'cancelled') assert.match(output, /Order cancelled\./);
      else assert.doesNotMatch(output, /cancelled/);
      assert.doesNotMatch(output, /1 Jul 2026|refund|paid|payment received|test order/i);
    }
  }
});

test('reconciled live receipts retain the original order total, signed refund and exact net payment', () => {
  for (const [paymentStatus, netPaidPence, refund, net, label] of [
    ['partially_refunded', 2101, '-£10.14', '£21.01', 'Partially refunded.'],
    ['refunded', 0, '-£31.15', '£0.00', 'Fully refunded.'],
  ]) {
    const status = netPaidPence ? 'completed' : 'cancelled';
    const doc = receipt({ paymentMode: 'live', paymentStatus, status, netPaidPence });
    const [page] = pagesOf(doc);
    const html = renderConsumerReceipt(doc);
    for (const output of [page, html]) {
      assert.ok(output.includes(label));
      assert.equal(output.includes('Order cancelled.'), status === 'cancelled');
      assert.doesNotMatch(output, /test order|thank you for your order|balance due|Confidential shopper|private@example/i);
    }
    assert.ok(page.includes(`Original total\n£31.15\nRefunded\n${refund}\nNet paid\n${net}`));
    assert.ok(html.includes('<dt>Original total</dt><dd>£31.15</dd>'));
    assert.ok(html.includes(`<dt>Refunded</dt><dd>${refund}</dd>`));
    assert.ok(html.includes(`<dt>Net paid</dt><dd>${net}</dd>`));
  }
  const paid = receipt({ paymentMode: 'live', paymentStatus: 'paid', netPaidPence: 3115 });
  for (const output of [renderConsumerReceipt(paid), ...pagesOf(paid)]) {
    assert.match(output, /Paid in full\./);
    assert.doesNotMatch(output, /refund|test order/i);
  }
});

test('absent or inconsistent live evidence does not turn an order snapshot into a payment claim', () => {
  for (const fields of [
    { paymentMode: undefined }, { paymentStatus: 'unverified' }, { paymentStatus: 'pending' },
    { paymentStatus: 'paid' }, { paymentStatus: 'refunded' }, { netPaidPence: null },
    { netPaidPence: '100' }, { netPaidPence: 0 }, { netPaidPence: -1 }, { netPaidPence: 31.15 },
    { netPaidPence: 3115 }, { netPaidPence: 3116 }, { total: 1000 }, { totalPence: 1000 }, { payment: 'paid' },
  ]) {
    const doc = receipt({ status: 'completed', paymentMode: 'live', paymentStatus: 'partially_refunded',
      netPaidPence: 100, ...fields });
    for (const output of [renderConsumerReceipt(doc), ...pagesOf(doc)]) {
      assert.doesNotMatch(output, /refund|paid|payment received|test order/i);
      assert.match(output, /Order total/);
      assert.match(output, /£31\.15/);
    }
  }
});

test('refund breakdown stays together and cancellation is visible on all continued pages', () => {
  const count = 37;
  const doc = receipt({
    paymentMode: 'live', paymentStatus: 'partially_refunded', status: 'cancelled', netPaidPence: 125,
    lines: Array.from({ length: count }, (_, i) => ({
      product: { name: 'Coffee ' + (i + 1) }, qty: 1, unitPrice: 500, size: '1kg', grind: 'Espresso',
    })),
    pricing: { subtotal: 18500, shipping: 495, total: 18995 },
  });
  const pages = pagesOf(doc);
  assert.ok(pages.length > 1);
  for (const page of pages) assert.match(page, /Order cancelled\. Partially refunded\./);
  assert.match(pages.at(-1), /Subtotal\n£185\.00\nDelivery\n£4\.95\nOriginal total\n£189\.95\nRefunded\n-£188\.70\nNet paid\n£1\.25/);
  assert.doesNotMatch(pages.slice(0, -1).join(''), /Subtotal|Original total|Net paid/);
});

test('long receipts retain full product details, repeat the test notice and keep order totals together', () => {
  const count = 55;
  const doc = receipt({
    deliveryService: 'Premium '.repeat(14) + 'delivery service',
    lines: Array.from({ length: count }, (_, i) => ({
      product: { name: 'Coffee ' + (i + 1) + ' ' + 'W'.repeat(400) + ' End-' + (i + 1) },
      qty: 2, unitPrice: 500, size: '1kg', grind: 'Espresso',
    })),
    pricing: { subtotal: count * 1000, shipping: 495, total: count * 1000 + 495 },
  });
  const pages = pagesOf(doc);
  assert.ok(pages.length > 1);
  for (const [i, page] of pages.entries()) {
    assert.ok(page.includes('Page ' + (i + 1) + ' of ' + pages.length));
    assert.ok(page.includes(reference));
    assert.match(page, /No payment was taken for this test order/);
    if (/Coffee [0-9]+|End-/.test(page)) assert.match(page, /Unit price/);
  }
  const text = pages.join('\n');
  assert.deepEqual(text.match(/End-\d+/g), Array.from({ length: count }, (_, i) => 'End-' + (i + 1)));
  assert.equal(text.match(/Order total/g)?.length, 1);
  assert.match(pages.at(-1), /Subtotal\n£550\.00\nDelivery\n£4\.95\nOrder total\n£554\.95/);
});
