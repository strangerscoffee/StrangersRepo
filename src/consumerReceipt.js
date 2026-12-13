import { deliveryServiceLabel, isTestOrder } from "../public/consumer-preview/assets/account.js";
import { receiptPath } from "../public/consumer-preview/assets/account-store.js";
import { lineOptions } from "../public/consumer-preview/assets/checkout.js";
import { escapeHtml as html } from "../public/consumer-preview/assets/html.js";
import { money } from "../public/consumer-preview/assets/store.js";

export { receiptPath, receiptRoute } from "../public/consumer-preview/assets/account-store.js";

const dateFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "Europe/London" });
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value, limit) => typeof value === "string" && value.length <= limit;
const isPence = value => Number.isSafeInteger(value) && value >= 0;

export function consumerReceiptFromOrder(order, reference) {
  if (!isObject(order) || order.reference !== reference || !Array.isArray(order.lines) ||
    order.lines.length < 1 || order.lines.length > 250 || !isObject(order.pricing) ||
    (order.method !== "delivery" && order.method !== "collection")) return null;
  const { subtotal, shipping, total } = order.pricing;
  if (![subtotal, shipping, total].every(isPence) || subtotal + shipping !== total) return null;

  const lines = [];
  let itemsTotal = 0;
  for (const line of order.lines) {
    if (!isObject(line) || !isObject(line.product) || !isText(line.product.name, 512) || !line.product.name.trim() ||
      !Number.isInteger(line.qty) || line.qty < 1 || line.qty > 99 || !isPence(line.unitPrice)) return null;
    const amount = line.unitPrice * line.qty;
    if (!isPence(amount)) return null;
    const size = isText(line.size, 80) && !Object.hasOwn(Object.prototype, line.size) ? line.size : undefined;
    const grind = isText(line.grind, 80) ? line.grind : undefined;
    lines.push({ name: line.product.name, options: lineOptions({ size, grind }), quantity: line.qty, amount });
    itemsTotal += amount;
  }
  if (itemsTotal !== subtotal) return null;

  const date = isText(order.createdAt, 64) ? Date.parse(order.createdAt) : NaN;
  const service = deliveryServiceLabel(isText(order.deliveryService, 128) ? order.deliveryService : undefined);
  return {
    reference,
    date: Number.isFinite(date) ? dateFormat.format(date) : "",
    test: isTestOrder(order),
    shippingLabel: order.method === "collection" ? "Collection" : service || "Delivery",
    lines,
    pricing: { subtotal, shipping, total },
  };
}

function heading(title) {
  return `<header class="receipt-header">
    <div class="brand"><img src="/consumer-preview/assets/mark.svg" width="53" height="51" alt=""><span>Strangers Coffee Company</span></div>
    <h1 id="receipt-title">${html(title)}</h1>
  </header>`;
}

function document(title, body, protect = false) {
  return `<!doctype html>
<html lang="en-GB">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow, noarchive">
  <meta name="color-scheme" content="light">
  <title>${html(title)} | Strangers Coffee Company</title>
  <link rel="icon" type="image/svg+xml" href="/consumer-preview/assets/mark.svg">
  <link rel="preload" href="/consumer-preview/assets/nunito-sans.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/consumer-preview/assets/norwich.css">
  <link rel="stylesheet" href="/consumer-preview/assets/style.css">
  <link rel="stylesheet" href="/consumer-preview/assets/receipt.css">
  ${protect ? '<script type="module" src="/consumer-preview/assets/receipt.js"></script>' : ''}
</head>
<body>
  ${body}
</body>
</html>`;
}

export function renderConsumerReceipt(receipt) {
  const { date, lines, pricing, reference, shippingLabel, test } = receipt;
  const body = `<div data-private-receipt>
    <nav class="receipt-actions" aria-label="Receipt actions">
      <a class="button outline" href="/account/#orders">Back to orders</a>
      <a class="button" href="${html(receiptPath(reference) + "pdf")}">Download PDF</a>
    </nav>
    <main class="receipt-document" aria-labelledby="receipt-title">
      ${heading("Order receipt")}
      <div class="receipt-paper">
        <dl class="receipt-meta">
          <div><dt>Order number</dt><dd class="reference">${html(reference)}</dd></div>
          ${date ? `<div><dt>Order date</dt><dd>${html(date)}</dd></div>` : ''}
        </dl>
        ${test ? '<p class="test-note">No payment was taken for this test order.</p>' : ''}
        <table aria-label="Order items">
          <thead><tr><th scope="col">Item</th><th scope="col" class="quantity">Qty</th><th scope="col" class="amount">Amount</th></tr></thead>
          <tbody>${lines.map(line => `<tr>
            <th scope="row"><strong>${html(line.name)}</strong>${line.options ? `<small>${html(line.options)}</small>` : ''}</th>
            <td class="quantity">${line.quantity}</td>
            <td class="amount">${money(line.amount)}</td>
          </tr>`).join('')}</tbody>
        </table>
        <div class="settlement">
          <dl class="charges">
            <div><dt>Subtotal</dt><dd>${money(pricing.subtotal)}</dd></div>
            <div><dt>${html(shippingLabel)}</dt><dd>${money(pricing.shipping)}</dd></div>
          </dl>
          <dl class="total"><div><dt>Order total</dt><dd>${money(pricing.total)}</dd></div></dl>
        </div>
        <footer class="receipt-footer">
          <span>Order enquiries</span>
          <a href="mailto:sales@strangerscoffee.com">sales@strangerscoffee.com</a>
        </footer>
      </div>
    </main>
  </div>
  <p class="receipt-refresh" id="receipt-refresh" role="status" hidden>Checking access to your receipt…</p>`;
  return document(`Order receipt ${reference}`, body, true);
}

export function renderReceiptNotice(title, message, action) {
  return document(title, `<main class="receipt-document" aria-labelledby="receipt-title">
    ${heading(title)}
    <div class="receipt-paper receipt-notice">
      <p>${html(message)}</p>
      <a class="button" href="${html(action.href)}">${html(action.label)}</a>
    </div>
  </main>`);
}
