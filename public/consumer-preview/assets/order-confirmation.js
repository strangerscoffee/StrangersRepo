import { deliveryServiceLabel, isTestOrder, trackingLink } from './account.js';
import { receiptPath } from './account-store.js';
import { lineOptions, orderTotals, progress, summary } from './checkout.js';
import { escapeHtml as html } from './html.js';
import { money } from './store.js';

const orderDate = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Europe/London' });
const collectionDate = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeZone: 'Europe/London' });
const labels = {
  placed: 'Confirmed', preparing: 'Preparing', ready: 'Packed',
  dispatched: 'Dispatched', completed: 'Delivered', cancelled: 'Cancelled',
};

function statusLabel(status, collecting) {
  if (collecting && status === 'ready') return 'Ready to collect';
  if (collecting && status === 'dispatched') return 'Collection update';
  if (collecting && status === 'completed') return 'Collected';
  return labels[status];
}

function dateFormat(value, formatter) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? formatter.format(timestamp) : '';
}

function fulfilmentStatus(status, collecting, test) {
  switch (status) {
    case 'preparing': return ['Preparing your coffee', 'Check this page for the latest status.', 'preparing'];
    case 'ready': return collecting
      ? ['Ready to collect', 'Bring your order number to the café.', 'ready']
      : ['Packed at the roastery', 'Find parcel tracking here once the order has been dispatched.', 'preparing'];
    case 'dispatched': return collecting
      ? ['Collection in progress', 'Check with the café before travelling.', 'preparing']
      : ['Your coffee is on its way', 'Follow your parcel if tracking is available.', 'ready'];
    case 'completed': return [collecting ? 'Your order was collected' : 'Your order was delivered', '', 'check'];
    case 'cancelled': return ['Order cancelled', 'Get in touch if you need help with this order.', 'cancelled'];
    default: return [test ? 'Your test order is confirmed.' : 'Order confirmed',
      test ? '' : 'Check this page for the latest status.', 'check'];
  }
}

function orderTimeline(order, status) {
  const collecting = order.method === 'collection';
  const steps = collecting
    ? ['placed', 'preparing', 'ready', 'completed']
    : ['placed', 'preparing', 'ready', 'dispatched', 'completed'];
  const recorded = new Map([['placed', order.createdAt]]);
  if (!collecting && order.tracking?.shippedAt) recorded.set('dispatched', order.tracking.shippedAt);
  const timeline = Array.isArray(order.timeline) ? order.timeline : [];
  for (const event of timeline) {
    if (event?.at && Object.hasOwn(labels, event.status)) recorded.set(event.status, event.at);
  }
  if (status === 'cancelled') {
    const history = steps.filter(step => recorded.has(step));
    steps.splice(0, steps.length, ...history, 'cancelled');
  } else if (!steps.includes(status)) {
    // An older collection may have an intermediate dispatch event.
    steps.splice(steps.length - 1, 0, status);
  }
  const current = steps.indexOf(status);
  return `<ol class="retail-confirmation-timeline" aria-label="Order progress">${steps.map((step, index) => {
    const at = dateFormat(recorded.get(step), orderDate);
    return `<li${index === current ? ' aria-current="step"' : index < current ? ' class="is-complete"' : ''}><span>${statusLabel(step, collecting)}</span>${at ? `<small class="sc-hint">${at}</small>` : ''}</li>`;
  }).join('')}</ol>`;
}

function collectionLocation(order) {
  if (order.method !== 'collection') return null;
  return [order.collection, order.cafe].find(cafe => cafe?.name && cafe?.address) ?? null;
}

function directionsUrl(address) {
  return 'https://www.google.com/maps/dir/?' + new URLSearchParams({ api: '1', destination: address });
}

function collectionDetails(cafe) {
  const date = dateFormat(cafe.date, collectionDate);
  const hours = /^\d{2}:\d{2}$/.test(cafe.opens) && /^\d{2}:\d{2}$/.test(cafe.closes) ? `${cafe.opens}–${cafe.closes}` : '';
  return `<div class="retail-confirmation-destination sc-panel" data-kind="inset">
    <h3 class="sc-heading" data-receipt-method="collection" data-edit="checkout.receipt-collection">Collection location</h3>
    <address><strong>${html(cafe.name)}</strong><br>${html(cafe.address)}</address>
    ${date ? `<p>${html([date, hours].filter(Boolean).join(' · '))}</p>` : ''}
  </div>`;
}

function deliveryDetails(contact) {
  const address = [contact?.address, contact?.town, contact?.postcode].filter(Boolean);
  return `<div class="retail-confirmation-destination sc-panel" data-kind="inset">
    <h3 class="sc-heading" data-receipt-method="delivery" data-edit="checkout.receipt-delivery">Delivery address</h3>
    <address>${address.map(html).join('<br>')}</address>
  </div>`;
}

function guestLinkActions(link) {
  return `<section class="retail-confirmation-private sc-panel" aria-labelledby="retail-confirmation-private-title">
    <div><h2 class="sc-title" id="retail-confirmation-private-title">Your private order link</h2><p class="sc-quiet">Save this link to check your order and view your receipt later.</p></div>
    <button type="button" class="sc-button" data-kind="quiet" data-copy-tracking data-edit="checkout.tracking-copy">Copy private order link</button>
    <div hidden data-tracking-fallback class="field sc-field"><label class="sc-label" for="retail-tracking-link">Private order link</label><input class="sc-input" id="retail-tracking-link" readonly value="${html(link)}"></div>
    <p role="status" data-tracking-copied class="retail-checkout-feedback sc-hint"></p>
  </section>`;
}

export function receiptMarkup(order, { confirmed, trackingLink: privateLink, guestReceiptLink, guest }) {
  const { reference, method, lines, pricing } = order;
  const collecting = method === 'collection';
  const cafe = collectionLocation(order);
  const status = Object.hasOwn(labels, order.status) ? order.status : 'placed';
  const test = isTestOrder(order);
  const [heading, next, icon] = fulfilmentStatus(status, collecting, test);
  const service = deliveryServiceLabel(order.deliveryService) || 'Delivery';
  const tracking = trackingLink(order, status);
  const directions = cafe && status !== 'cancelled' && status !== 'completed' ? directionsUrl(cafe.address) : '';
  const receipt = guest ? guestReceiptLink : receiptPath(reference);
  const help = '/contact/?' + new URLSearchParams({ order: reference });
  const fulfilmentAction = tracking || directions;
  const fulfilmentPrimary = Boolean(fulfilmentAction) && (status === 'dispatched' && !collecting || status === 'ready' && collecting || !receipt);
  const route = fulfilmentAction
    ? `<a class="sc-button"${fulfilmentPrimary ? '' : ' data-kind="quiet"'} href="${html(fulfilmentAction)}" target="_blank" rel="noopener noreferrer">${tracking ? 'Track with Royal Mail' : 'Collection directions'}</a>` : '';
  const receiptAction = receipt ? `<a class="sc-button"${fulfilmentPrimary ? ' data-kind="quiet"' : ''} href="${html(receipt)}">View receipt</a>` : '';
  return `${confirmed ? progress(2) : ''}
    <section class="retail-confirmation" aria-labelledby="retail-receipt-title">
      <header class="retail-confirmation-banner">
        <div>
          <p class="retail-confirmation-reference">Order <span class="retail-checkout-reference">${html(reference)}</span></p>
          ${confirmed ? `<h2 id="retail-receipt-title" data-order-confirmed tabindex="-1" data-edit="checkout.confirmed-heading">${heading}</h2>`
            : `<h2 id="retail-receipt-title" class="sr-only" tabindex="-1">Order ${html(reference)}</h2><p class="retail-confirmation-status">${heading}</p>`}
          ${test ? '<p class="retail-confirmation-note">No payment was taken and no coffee will be sent.</p>' : next ? `<p class="retail-confirmation-note">${next}</p>` : ''}
        </div>
        <span class="retail-confirmation-mark" data-status-icon="${icon}" aria-hidden="true"></span>
      </header>
      <div class="retail-checkout-layout retail-confirmation-layout">
        <section class="retail-confirmation-progress sc-panel" aria-labelledby="retail-confirmation-progress-title">
          <header>
            <h2 class="sc-title" data-updates-heading id="retail-confirmation-progress-title" data-edit="checkout.updates-heading">${collecting ? 'Collection progress' : 'Delivery progress'}</h2>
            ${!collecting ? `<p class="sc-quiet">${html(service)}</p>` : ''}
          </header>
          ${orderTimeline(order, status)}
          ${cafe ? collectionDetails(cafe) : !collecting && order.contact?.address ? deliveryDetails(order.contact) : ''}
          <div class="retail-checkout-receipt-actions sc-buttons">
            ${fulfilmentPrimary ? route + receiptAction : receiptAction + route}
            <a class="shop-link sc-link" href="${html(help)}">Get order help</a>
          </div>
          <div class="retail-confirmation-refresh">
            <button type="button" class="sc-button" data-kind="plain" data-checkout-refresh data-edit="checkout.refresh-action">Refresh order status</button>
            <p role="status" class="retail-checkout-feedback sc-hint" data-track-feedback></p>
          </div>
        </section>
        ${summary(lines, pricing, method, '', { showEstimate: false, showProgress: false, deliveryLabel: service })}
      </div>
      ${guest && privateLink ? guestLinkActions(privateLink) : ''}
      <nav class="retail-confirmation-footer" aria-label="After your order">
        ${!guest ? '<a class="shop-link sc-link" href="/account/#orders" data-edit="checkout.account-action">View My account</a>' : ''}
        <a class="shop-link sc-link" href="/coffee/" data-edit="checkout.continue-shopping">Continue shopping</a>
      </nav>
    </section>`;
}

export function guestReceiptMarkup(order, back) {
  const { reference, createdAt, method, lines, pricing } = order;
  const date = dateFormat(createdAt, orderDate);
  return `<div class="retail-guest-receipt">
    <nav class="retail-guest-receipt-actions" aria-label="Receipt actions">
      <a class="sc-button" data-kind="quiet" href="${html(back)}">Back to order</a>
      <button type="button" class="sc-button" data-download-guest-receipt>Download PDF</button>
      <p class="sc-hint" data-guest-pdf-feedback role="status" hidden></p>
    </nav>
    <section class="retail-guest-receipt-paper sc-panel" data-kind="solid" aria-labelledby="retail-receipt-title">
      <header>
        <p><img src="/consumer-preview/assets/mark.svg" alt="" width="28" height="28">Strangers Coffee Company</p>
        <h2 id="retail-receipt-title" tabindex="-1">Order receipt</h2>
      </header>
      <div class="retail-guest-receipt-body">
        <dl class="retail-guest-receipt-meta sc-panel" data-kind="inset">
          <div><dt class="sc-quiet">Order number</dt><dd>${html(reference)}</dd></div>
          ${date ? `<div><dt class="sc-quiet">Order date</dt><dd>${date}</dd></div>` : ''}
        </dl>
        ${isTestOrder(order) ? '<p class="sc-notice" data-plain>No payment was taken for this test order.</p>' : ''}
        <table class="sc-table" aria-label="Order items">
          <thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col" data-number>Amount</th></tr></thead>
          <tbody>${lines.map(line => `<tr><th scope="row"><strong>${html(line.product?.name ?? line.id)}</strong><small class="sc-hint">${html(lineOptions(line))}</small></th><td>${html(line.qty)}</td><td data-number>${money(line.unitPrice * line.qty)}</td></tr>`).join('')}</tbody>
        </table>
        ${orderTotals(pricing, method, deliveryServiceLabel(order.deliveryService) || 'Delivery')}
      </div>
    </section>
  </div>`;
}
