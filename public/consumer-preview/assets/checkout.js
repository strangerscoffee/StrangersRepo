import { orderImagePath } from './account-store.js';
import { escapeHtml as html } from './html.js';
import { FREE_SHIPPING, money } from './store.js';
import { tampingMarkup } from './checkout-motion.js';
import { collectionDateLabel, collectionHoursLabel, collectionPickerMarkup } from './collection.js';

export const sizeNames = { '250g': '250 g', '500g': '500 g', '1kg': '1 kg', '300g': '300 g', one: 'One size' };
export const grindLabel = grind => grind === 'Whole bean' ? 'Beans' : grind === 'N/A' ? '' : grind;
export function lineOptions(line) {
  return [sizeNames[line.size] ?? line.size, grindLabel(line.grind)].filter(Boolean).join(' · ');
}

// data-edit names in this file are the editor's fixed names for each place (docs/shop-editor.md). Saved wording depends
// on them: move or restyle an element freely, but keep its name with it.
export function orderTotals({ subtotal, shipping, total }, method, deliveryLabel = 'Royal Mail Tracked 48', place = 'checkout') {
  const collecting = method === 'collection';
  return `<dl class="totals" data-fulfilment="${collecting ? 'collection' : 'delivery'}">
    <div><dt data-edit="${place}.subtotal">Subtotal</dt><dd>${money(subtotal)}</dd></div>
    <div><dt${place === 'cart' && !collecting ? ' data-edit="cart.shipping"' : ''}>${collecting ? 'Collection' : html(deliveryLabel)}</dt><dd>${shipping ? money(shipping) : 'Free'}</dd></div>
    <div class="grand-total"><dt data-edit="${place}.total">Total</dt><dd>${money(total)}</dd></div>
  </dl>`;
}

export function fulfilmentMethod(value) {
  return value === 'delivery' || value === 'collection' ? value : '';
}

export function shippingProgress({ subtotal }) {
  const target = FREE_SHIPPING + 1;
  const remaining = target - subtotal;
  return `<div class="shipping-progress" aria-live="polite">
    <span>${remaining > 0 ? `<strong>${money(remaining)}</strong> to free UK delivery` : '<strong>Free UK delivery unlocked</strong>'}</span>
    <progress aria-label="Progress towards free UK delivery" max="${target}" value="${Math.min(subtotal, target)}"></progress>
  </div>`;
}

export function fulfilmentEstimate(method) {
  return method === 'collection' ? 'Collect from your chosen location once it’s ready' : 'Estimated delivery 2–3 working days from dispatch';
}

const dispatchEstimate = 'Orders placed before 6am GMT on a working day usually dispatch that day. Dispatch runs Monday to Friday, excluding bank holidays.';

// England and Wales bank holidays from https://www.gov.uk/bank-holidays.json, retrieved 13 December 2026.
const bankHolidays = new Set([
  '2026-01-01', '2026-04-03', '2026-04-06', '2026-05-04', '2026-05-25', '2026-08-31', '2026-12-25', '2026-12-28',
  '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30', '2027-12-27', '2027-12-28',
  '2028-01-03', '2028-04-14', '2028-04-17', '2028-05-01', '2028-05-29', '2028-08-28', '2028-12-25', '2028-12-26',
  '2029-01-01', '2029-03-30', '2029-04-02', '2029-05-07', '2029-05-28', '2029-08-27', '2029-12-25', '2029-12-26',
]);
const dispatchDayFormat = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const dateKey = date => date.toISOString().slice(0, 10);

function workingDay(date, lastWeekday) {
  return date.getUTCDay() > 0 && date.getUTCDay() <= lastWeekday && !bankHolidays.has(dateKey(date));
}

function nextWorkingDay(date, lastWeekday) {
  const next = new Date(date);
  do { next.setUTCDate(next.getUTCDate() + 1); } while (!workingDay(next, lastWeekday));
  return next;
}

export function deliveryWindow(now = new Date()) {
  const today = new Date(now);
  if (!Number.isFinite(today.getTime())) return null;
  today.setUTCHours(0, 0, 0, 0);
  if (today.getUTCFullYear() < 2026 || today.getUTCFullYear() > 2029) return null;
  const dispatch = now.getUTCHours() < 6 && workingDay(today, 5) ? today : nextWorkingDay(today, 5);
  // The shipping policy lists Saturday deliveries and weekday dispatch.
  const earliest = nextWorkingDay(nextWorkingDay(dispatch, 6), 6);
  const latest = nextWorkingDay(earliest, 6);
  return latest.getUTCFullYear() <= 2029 ? { dispatch, earliest, latest } : null;
}

function dateMarkup(date) {
  return `<time datetime="${dateKey(date)}">${dispatchDayFormat.format(date)}</time>`;
}

export function fulfilmentTiming(method, now) {
  const estimate = method === 'delivery' ? deliveryWindow(now) : null;
  return `${estimate ? `<dl class="retail-checkout-delivery-dates">
    <div><dt data-edit="checkout.estimated-dispatch-label">Estimated dispatch</dt><dd>${dateMarkup(estimate.dispatch)}</dd></div>
    <div><dt data-edit="checkout.estimated-delivery-label">Estimated delivery</dt><dd>${dateMarkup(estimate.earliest)} – ${dateMarkup(estimate.latest)}</dd></div>
  </dl>` : ''}
  <p class="retail-checkout-delivery-note fulfilment-estimate" data-method="${method}" data-edit="checkout.${method}-estimate">${estimate ? 'Usually 2–3 working days from dispatch' : fulfilmentEstimate(method)}</p>
  ${method === 'delivery' && !estimate ? `<p class="retail-checkout-dispatch-note">${dispatchEstimate}</p>` : ''}`;
}

export function progress(step) {
  const names = ['Details', 'Review', 'Confirmation'];
  return `<ol class="retail-checkout-progress" aria-label="Checkout progress">
    ${names.map((name, index) => `<li ${step === index ? 'aria-current="step"' : step > index ? 'class="is-complete"' : ''}><span data-step-caption data-edit="checkout.step-${name.toLowerCase()}">${name}</span></li>`).join('')}
  </ol>`;
}

function lineItems(lines) {
  return `<ul class="retail-checkout-lines">${lines.map(line => `<li>
    <img src="${html(orderImagePath(line.product?.image) || '/consumer-preview/assets/mark.svg')}" alt="" width="54" height="54">
    <div><strong>${html(line.product?.name ?? line.id)}</strong><small>${html(lineOptions(line))} · Qty ${html(line.qty)}</small></div>
    <b>${money(line.qty * line.unitPrice)}</b>
  </li>`).join('')}</ul>`;
}

export function summary(lines, pricing, method, action = '', { showEstimate = true, showProgress = false, deliveryLabel } = {}) {
  const count = lines.reduce((sum, line) => sum + line.qty, 0);
  return `<section class="retail-checkout-summary" aria-labelledby="retail-summary-heading">
    <div class="retail-checkout-summary-title"><h2 id="retail-summary-heading" tabindex="-1" data-edit="checkout.summary-heading">Order summary</h2><span>${count} ${count === 1 ? 'item' : 'items'}</span></div>
    <button type="button" class="retail-checkout-summary-mobile" data-toggle-summary aria-controls="retail-checkout-summary-body" aria-expanded="false">
      <span data-edit="checkout.summary-heading@mobile">Order summary</span><strong>${money(pricing.total)}<svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 4 4 4-4"/></svg></strong>
    </button>
    <div class="retail-checkout-summary-body" id="retail-checkout-summary-body">
      ${lineItems(lines)}
      ${orderTotals(pricing, method, deliveryLabel)}
      ${showEstimate ? `<p class="retail-checkout-delivery-note" data-method="${method}" data-edit="checkout.${method}-estimate@summary">${fulfilmentEstimate(method)}</p>` : ''}
      ${showProgress && method === 'delivery' ? shippingProgress(pricing) : ''}
    </div>
    ${action}
  </section>`;
}

function field(name, label, value, attributes, className = '', place = name + '-label') {
  return `<div class="field ${className}"><label for="retail-checkout-${name}"${place ? ` data-edit="checkout.${place}"` : ''}>${label}</label><input id="retail-checkout-${name}" name="${name}" value="${html(value)}" ${attributes}></div>`;
}

export function methodChoice(value, method, name, deliveryCharge) {
  const collecting = value === 'collection';
  const label = collecting ? 'Collect in Norwich' : 'UK delivery';
  const detail = collecting ? 'Café collection' : 'Royal Mail Tracked 48';
  const charge = collecting ? 0 : deliveryCharge;
  // The cart drawer repeats these choices with the shop's own wording, so only the checkout form's are named.
  const place = part => name === 'method' ? ` data-edit="checkout.${value}-${part}"` : '';
  return `<label class="fulfilment-choice">
    <input type="radio" name="${name}" value="${value}"${method === value ? ' checked' : ''}>
    <span><strong${place('option')}>${label}</strong><small${place('help')}>${detail}</small></span>
    <b data-fulfilment-rate="${value}">${charge ? money(charge) : 'Free'}</b>
  </label>`;
}

export function detailsForm({ cafes, method, cafe, collectionDate, contact, signedIn, deliveryCharge, savedAddress }) {
  const collecting = method === 'collection';
  return `<form id="retail-checkout-form" class="retail-checkout-fields">
    <fieldset class="retail-checkout-card">
      <legend data-edit="checkout.fulfilment-legend">Delivery or collection</legend>
      <div class="retail-checkout-options">
        ${methodChoice('delivery', method, 'method', deliveryCharge)}
        ${methodChoice('collection', method, 'method', deliveryCharge)}
      </div>
      <div class="retail-checkout-timing" aria-live="polite">${fulfilmentTiming(method)}</div>
    </fieldset>
    <fieldset class="retail-checkout-card" id="retail-checkout-collection"${collecting ? '' : ' hidden disabled'}>
      <legend data-edit="checkout.collection-legend">Collection location</legend>
      ${collectionPickerMarkup(cafes, cafe, collectionDate)}
    </fieldset>
    <fieldset class="retail-checkout-card" id="retail-checkout-contact">
      <legend data-edit="checkout.details-legend">Contact details</legend>
      ${signedIn ? `<p class="retail-checkout-hint" data-saved-details>${savedAddress ? 'Your saved details are filled in. You can change them for this order.' : 'Checking your saved details…'}</p>` : `<div class="retail-checkout-guest"><p data-edit="checkout.guest-intro">Continue as a guest.</p><a class="text-button" href="/account/?return_to=%2Fcheckout%2F" data-checkout-signin data-edit="checkout.guest-signin">Sign in</a></div>`}
      <div class="retail-checkout-field-grid">
        ${field('name', 'Full name', contact.name, 'required maxlength="120" autocomplete="shipping name"')}
        ${field('email', 'Email address', contact.email, 'required type="email" inputmode="email" maxlength="254" autocomplete="shipping email" autocapitalize="none"')}
        ${field('phone', '<span data-edit="checkout.phone-label">Phone</span> <small data-edit="checkout.phone-optional">Optional</small>', contact.phone, 'type="tel" inputmode="tel" maxlength="32" autocomplete="shipping tel"', 'retail-checkout-span', '')}
      </div>
    </fieldset>
    <fieldset class="retail-checkout-card" id="retail-checkout-delivery"${collecting ? ' hidden disabled' : ''}>
      <legend data-edit="checkout.address-legend">Delivery address</legend>
      <div class="retail-checkout-field-grid">
        ${field('address', 'Street address', contact.address, 'required maxlength="160" autocomplete="shipping address-line1"', 'retail-checkout-span', 'street-label')}
        <button type="button" class="retail-checkout-address-option retail-checkout-span" data-checkout-address${savedAddress ? '' : ' hidden'}>
          <strong data-edit="checkout.saved-address-action">Use saved address</strong>
          <span>${html(savedAddress ?? '')}</span>
        </button>
        <p class="sr-only" role="status" data-checkout-address-status></p>
        ${field('town', 'Town or city', contact.town, 'required maxlength="80" autocomplete="shipping address-level2"')}
        ${field('postcode', 'UK postcode', contact.postcode, 'required maxlength="8" autocapitalize="characters" autocomplete="shipping postal-code" pattern="(?:[Gg][Ii][Rr]|[A-Za-z]{1,2}[0-9][0-9A-Za-z]?)[ ]?[0-9][A-Za-z]{2}"')}
      </div>
    </fieldset>
  </form>`;
}

export function reviewDetails({ contact, method, cafe, collection }) {
  const destination = cafe ? [cafe.name, cafe.address] : [contact.address, contact.town, contact.postcode];
  return `<div class="retail-checkout-fields">
    <section class="retail-checkout-card retail-review-card">
      <h2 data-review-method="${method}" data-edit="checkout.review-${method}">${method === 'collection' ? 'Norwich collection' : 'UK delivery'}</h2>
      <address>${destination.map(html).join('<br>')}</address>
      ${method === 'delivery' ? `<div class="retail-checkout-timing">${fulfilmentTiming(method)}</div>` : ''}
      ${collection && cafe ? `<p class="retail-checkout-hint">${html(collectionDateLabel(collection.date))} · ${html(collectionHoursLabel(collection))}</p>
      <a class="text-button" href="${html(cafe.map)}" target="_blank" rel="noopener noreferrer">Directions <span aria-hidden="true">↗</span></a>` : ''}
    </section>
    <section class="retail-checkout-card retail-review-card">
      <h2 data-contact-heading data-edit="checkout.contact-summary">Contact details</h2>
      <p>${html(contact.name)}<br>${html(contact.email)}${contact.phone ? '<br>' + html(contact.phone) : ''}</p>
    </section>
    <section class="retail-checkout-card retail-review-card retail-checkout-test">
      <div class="retail-test-card" aria-hidden="true"><span></span><b>••••</b></div>
      <div><h2>Test payment</h2><p>No card details are needed. No payment will be taken.</p></div>
    </section>
  </div>`;
}

export function processingMarkup() {
  return `<div class="retail-checkout-message retail-checkout-processing" role="status">
    ${tampingMarkup()}
    <h2 tabindex="-1" data-edit="checkout.processing-heading">Preparing your receipt</h2>
    <p>We’re saving your test order.</p>
  </div>`;
}

export function recoveryStage({ message, signIn = false, blocked = false, expired = false, count, method, total, guest }) {
  const order = count ? `<dl class="retail-checkout-recovery-order">
    <div><dt>Items in this attempt</dt><dd>${count}</dd></div>
    ${method ? `<div><dt>Fulfilment</dt><dd>${method === 'collection' ? 'Norwich collection' : 'UK delivery'}</dd></div>` : ''}
    ${Number.isSafeInteger(total) && total >= 0 ? `<div><dt>Reviewed total</dt><dd>${money(total)}</dd></div>` : ''}
  </dl>` : '';
  return `${progress(1)}<section class="retail-checkout-message retail-checkout-recovery" aria-labelledby="retail-recover-heading">
    <div class="retail-checkout-recovery-copy">
      <h2 id="retail-recover-heading" tabindex="-1"${signIn || blocked ? '' : ' data-edit="checkout.recovery-heading"'}>${blocked ? 'Check for your test order' : 'Confirm your test order'}</h2>
      <p role="status">${html(message)}</p>
      <p>No payment was taken.</p>
    </div>
    ${order}
    <div class="retail-checkout-receipt-actions">
      ${signIn ? '<a class="button" href="/account/?mode=login&amp;return_to=%2Fcheckout%2F">Sign in to continue</a> <button type="button" class="button outline" data-checkout-recheck>Check again</button>'
        : blocked ? (guest ? '<a class="button" href="/contact/">Get order help</a>' : '<a class="button" href="/account/#orders">Check order history</a>')
        : '<button type="button" class="button" data-retry-retail-order data-edit="checkout.recovery-action">Confirm order</button>'}
      ${expired && guest ? '<button class="button outline" type="button" data-checkout-reset-attempt>Start a new checkout</button>' : ''}
    </div>
  </section>`;
}

export const emptyCheckoutMarkup = `<div class="retail-checkout-message" data-checkout-empty><h2 tabindex="-1" data-edit="checkout.empty-heading">Your cart is empty</h2>
        <p data-edit="checkout.empty-intro">Choose a coffee to begin.</p><a class="button" href="/coffee/" data-edit="checkout.empty-action">Shop coffee</a></div>`;

export function priceAction(kind, price, unready = false) {
  const button = kind === 'details'
    ? 'type="submit" form="retail-checkout-form"'
    : 'type="button" data-place-retail-order';
  return `<div class="retail-checkout-action">
    <span class="retail-checkout-action-total"><small data-edit="checkout.total@action">Total</small><strong>${money(price.total)}</strong></span>
    <button class="button" ${button}${unready ? ' disabled' : ''} data-edit="checkout.${kind === 'details' ? 'review' : 'place'}-action">${kind === 'details' ? 'Review order' : 'Place test order'}</button>
  </div>`;
}

export function detailsStage(options, failure = '', summaryMarkup = '') {
  return `${progress(0)}<section class="retail-checkout-stage" aria-labelledby="retail-checkout-stage-title">
      <div class="retail-checkout-stage-head">
        <h2 id="retail-checkout-stage-title" data-checkout-focus tabindex="-1" data-edit="checkout.details-heading">Delivery and contact</h2>
      </div>
      <div class="retail-checkout-preview">
        <p><strong>Preview checkout</strong><span>No payment will be taken.</span></p>
        <button type="button" class="button outline" data-checkout-sample data-edit="checkout.sample-action">Fill sample details</button>
      </div>
      <section class="retail-checkout-express" aria-labelledby="retail-checkout-express-title"${options.express ? '' : ' hidden'}>
        <div>
          <h3 id="retail-checkout-express-title" data-edit="checkout.express-heading">Express checkout</h3>
          <p id="retail-checkout-express-hint" data-edit="checkout.express-intro">Review the details filled in below.</p>
        </div>
        <button type="button" class="button" data-checkout-express aria-describedby="retail-checkout-express-hint" data-edit="checkout.express-action">Express review</button>
      </section>
      <p class="retail-checkout-error" role="alert"${failure ? '' : ' hidden'}>${html(failure)}</p>
      <p class="retail-checkout-error" data-cart-message hidden>A coffee in your cart is unavailable. Remove it before continuing.</p>
      <div class="retail-checkout-layout">
        <div>${detailsForm(options)}</div>
        <div data-checkout-summary>${summaryMarkup}</div>
      </div>
      <button type="button" class="text-button retail-checkout-cart" data-bag data-edit="checkout.back-to-cart">Back to cart</button>
    </section>`;
}

export function reviewStage(options, summaryMarkup = '') {
  return `${progress(1)}<section class="retail-checkout-stage" aria-labelledby="retail-review-title">
      <div class="retail-checkout-stage-head">
        <h2 id="retail-review-title" tabindex="-1" data-checkout-focus data-edit="checkout.review-heading">Review your order</h2>
        <button type="button" class="button outline" data-checkout-edit data-edit="checkout.edit-action">Edit details</button>
        <p data-edit="checkout.review-instruction">Check your details before placing the test order.</p>
      </div>
      <div class="retail-checkout-layout">${reviewDetails(options)}<div data-checkout-summary>${summaryMarkup}</div></div>
    </section>`;
}
