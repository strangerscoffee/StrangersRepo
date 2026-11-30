import { lineOptions } from './checkout.js';
import { escapeHtml as html } from './html.js';
import { money } from './store.js';

const assetsPath = '/consumer-preview/assets/';
const latinRange = 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
const extendedRange = 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF';

async function getAsset(url, mime) {
  const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(8000) });
  if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== mime) {
    throw new Error('Receipt asset unavailable');
  }
  return response;
}

async function embedAsset(name, mime) {
  const response = await getAsset(assetsPath + name, mime);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const binary = Array.from(bytes, byte => String.fromCharCode(byte)).join('');
  return 'data:' + mime + ';base64,' + btoa(binary);
}

function fontFace(font, range) {
  if (!font) return '';
  return `@font-face {
    font-family: "DM Sans";
    src: url("${font}") format("woff2");
    font-weight: 400 800;
    unicode-range: ${range};
  }`;
}

function itemRow(line) {
  const options = lineOptions(line);
  return `<tr>
    <th scope="row"><strong>${html(line.product.name)}</strong>${options ? `<small>${html(options)}</small>` : ''}</th>
    <td class="quantity">${html(line.qty)}</td>
    <td class="amount">${money(line.unitPrice * line.qty)}</td>
  </tr>`;
}

function receiptDocument(order, { date, test, shippingLabel }, { logo, fonts, css }) {
  const { lines, pricing, reference } = order;
  return `<!doctype html>
<html lang="en-GB">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
  <title>Order receipt ${html(reference)} | Strangers Coffee Company</title>
  <style>${fonts}\n${css}</style>
</head>
<body>
  <main class="receipt" aria-labelledby="receipt-title">
    <header class="receipt-header">
      <div class="brand"><img src="${logo}" width="53" height="51" alt=""><span>Strangers Coffee Company</span></div>
      <h1 id="receipt-title">Order receipt</h1>
    </header>
    <div class="receipt-paper">
      <dl class="receipt-meta">
        <div><dt>Order number</dt><dd class="reference">${html(reference)}</dd></div>
        ${date ? `<div><dt>Order date</dt><dd>${date}</dd></div>` : ''}
      </dl>
      ${test ? '<p class="test-note">No payment was taken for this test order.</p>' : ''}
      <table aria-label="Order items">
        <thead><tr><th scope="col">Item</th><th scope="col" class="quantity">Qty</th><th scope="col" class="amount">Amount</th></tr></thead>
        <tbody>${lines.map(itemRow).join('')}</tbody>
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
</body>
</html>`;
}

export async function prepareReceiptDownload() {
  // Cache stationery only. The account page supplies the current order for each download.
  const [css, logo, latin, extended] = await Promise.all([
    getAsset(new URL('./receipt.css', import.meta.url), 'text/css').then(response => response.text()),
    embedAsset('mark.svg', 'image/svg+xml'),
    embedAsset('dm-sans.woff2', 'font/woff2').catch(() => ''),
    embedAsset('dm-sans-latin-ext.woff2', 'font/woff2').catch(() => ''),
  ]);
  const fonts = fontFace(extended, extendedRange) + fontFace(latin, latinRange);
  return (order, details) => {
    const content = receiptDocument(order, details, { css, logo, fonts });
    const href = URL.createObjectURL(new Blob([content], { type: 'text/html;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = href;
    link.download = `strangers-receipt-${order.reference}.html`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1500);
  };
}
