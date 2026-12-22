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
    return `<li${index === current ? ' aria-current="step"' : index < current ? ' class="is-complete"' : ''}><span>${statusLabel(step, collecting)}</span>${at ? `<small>${at}</small>` : ''}</li>`;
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
  return `<div class="retail-confirmation-destination">
    <h3 data-receipt-method="collection" data-edit="checkout.receipt-collection">Collection location</h3>
    <address><strong>${html(cafe.name)}</strong><br>${html(cafe.address)}</address>
    ${date ? `<p>${html([date, hours].filter(Boolean).join(' · '))}</p>` : ''}
  </div>`;
}

function deliveryDetails(contact) {
  const address = [contact?.address, contact?.town, contact?.postcode].filter(Boolean);
  return `<div class="retail-confirmation-destination">
    <h3 data-receipt-method="delivery" data-edit="checkout.receipt-delivery">Delivery address</h3>
    <address>${address.map(html).join('<br>')}</address>
  </div>`;
}

function guestLinkActions(link) {
  return `<section class="retail-confirmation-private" aria-labelledby="retail-confirmation-private-title">
    <div><h2 id="retail-confirmation-private-title">Your private order link</h2><p>Save this link to check your order and view your receipt later.</p></div>
    <button type="button" class="button outline" data-copy-tracking data-edit="checkout.tracking-copy">Copy private order link</button>
    <div hidden data-tracking-fallback class="field"><label for="retail-tracking-link">Private order link</label><input id="retail-tracking-link" readonly value="${html(link)}"></div>
    <p role="status" data-tracking-copied class="retail-checkout-feedback"></p>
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
    ? `<a class="button${fulfilmentPrimary ? '' : ' outline'}" href="${html(fulfilmentAction)}" target="_blank" rel="noopener noreferrer">${tracking ? 'Track with Royal Mail' : 'Collection directions'}</a>` : '';
  const receiptAction = receipt ? `<a class="button${fulfilmentPrimary ? ' outline' : ''}" href="${html(receipt)}">View receipt</a>` : '';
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
        <section class="retail-confirmation-progress" aria-labelledby="retail-confirmation-progress-title">
          <header>
            <h2 data-updates-heading id="retail-confirmation-progress-title" data-edit="checkout.updates-heading">${collecting ? 'Collection progress' : 'Delivery progress'}</h2>
            ${!collecting ? `<p>${html(service)}</p>` : ''}
          </header>
          ${orderTimeline(order, status)}
          ${cafe ? collectionDetails(cafe) : !collecting && order.contact?.address ? deliveryDetails(order.contact) : ''}
          <div class="retail-checkout-receipt-actions">
            ${fulfilmentPrimary ? route + receiptAction : receiptAction + route}
            <a class="text-button" href="${html(help)}">Get order help</a>
          </div>
          <div class="retail-confirmation-refresh">
            <button type="button" class="text-button" data-checkout-refresh data-edit="checkout.refresh-action">Refresh order status</button>
            <p role="status" class="retail-checkout-feedback" data-track-feedback></p>
          </div>
        </section>
        ${summary(lines, pricing, method, '', { showEstimate: false, showProgress: false, deliveryLabel: service })}
      </div>
      ${guest && privateLink ? guestLinkActions(privateLink) : ''}
      <nav class="retail-confirmation-footer" aria-label="After your order">
        ${!guest ? '<a class="text-button" href="/account/#orders" data-edit="checkout.account-action">View My account</a>' : ''}
        <a class="text-button" href="/coffee/" data-edit="checkout.continue-shopping">Continue shopping</a>
      </nav>
    </section>`;
}

export function guestReceiptMarkup(order, back) {
  const { reference, createdAt, method, lines, pricing } = order;
  const date = dateFormat(createdAt, orderDate);
  return `<div class="retail-guest-receipt">
    <nav class="retail-guest-receipt-actions" aria-label="Receipt actions">
      <a class="button outline" href="${html(back)}">Back to order</a>
      <button type="button" class="button" data-download-guest-receipt>Download PDF</button>
      <p data-guest-pdf-feedback role="status" hidden></p>
    </nav>
    <section class="retail-guest-receipt-paper" aria-labelledby="retail-receipt-title">
      <header>
        <p><img src="/consumer-preview/assets/mark.svg" alt="" width="28" height="28">Strangers Coffee Company</p>
        <h2 id="retail-receipt-title" tabindex="-1">Order receipt</h2>
      </header>
      <div class="retail-guest-receipt-body">
        <dl class="retail-guest-receipt-meta">
          <div><dt>Order number</dt><dd>${html(reference)}</dd></div>
          ${date ? `<div><dt>Order date</dt><dd>${date}</dd></div>` : ''}
        </dl>
        ${isTestOrder(order) ? '<p>No payment was taken for this test order.</p>' : ''}
        <table aria-label="Order items">
          <thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col">Amount</th></tr></thead>
          <tbody>${lines.map(line => `<tr><th scope="row"><strong>${html(line.product?.name ?? line.id)}</strong><small>${html(lineOptions(line))}</small></th><td>${html(line.qty)}</td><td>${money(line.unitPrice * line.qty)}</td></tr>`).join('')}</tbody>
        </table>
        ${orderTotals(pricing, method, deliveryServiceLabel(order.deliveryService) || 'Delivery')}
      </div>
    </section>
  </div>`;
}
