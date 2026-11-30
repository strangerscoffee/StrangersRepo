import { productPath } from './product-paths.js';
import { escapeHtml as html } from './html.js';
import { money } from './store.js';
import { fulfilmentEstimate, lineOptions, methodChoice, orderTotals, shippingProgress, sizeNames } from './checkout.js';

export function shelfProducts(shown, known, filters = new URLSearchParams()) {
  const query = filters.size ? `?${filters}` : '';
  return shown.map(product => {
    const [bag, price] = Object.entries(product.prices).sort(([, a], [, b]) => a - b)[0] ?? [];
    const origin = [product.country, product.process || product.profile].filter(Boolean).join(' · ');
    const unavailable = product.available === false;
    return `<article class="product" data-catalogue-id="${html(product.id)}">
      <div class="product-image"><img src="${html(product.image)}" width="580" height="410" alt="" loading="lazy">
      ${unavailable ? '<span class="product-stock-badge">Unavailable</span>' : known
        ? `<button class="product-quick-view" type="button" data-product="${html(product.id)}" aria-label="Quick view ${html(product.name)}">Quick view</button>` : ''}</div>
      <div class="product-info">
        ${origin ? `<p class="origin">${html(origin)}</p>` : ''}<h3>${html(product.name)}</h3>
        ${product.shortCopy ? `<p class="notes">${html(product.shortCopy)}</p>` : ''}
        <div class="product-actions">
          ${unavailable || !bag ? '' : `<span class="product-from"><span>From ${money(price)}</span><span class="product-bag-size"> · ${html(sizeNames[bag] ?? bag)}</span></span>`}
          <a class="product-open" href="${html(productPath(product) + query)}" aria-label="View ${html(product.name)}">View coffee<span aria-hidden="true"></span></a>
        </div>
      </div>
    </article>`;
  }).join('');
}

export function quantityMarkup(qty, label, key) {
  const line = key === undefined ? '' : ` data-line="${html(key)}"`;
  return `<div class="qty" role="group" aria-label="Quantity for ${html(label)}">
    <button type="button" data-qty="-1"${line} aria-label="Decrease quantity for ${html(label)}" ${qty === 1 ? 'disabled' : ''}>−</button>
    <output aria-live="polite">${qty}</output><button type="button" data-qty="1"${line} aria-label="Increase quantity for ${html(label)}" ${qty === 99 ? 'disabled' : ''}>+</button></div>`;
}

export function cartView(store, retailCheckout, message, method = 'delivery') {
  const cart = store.cart();
  const notice = [message, store.notice].filter(Boolean).map(text => `<p role="status" class="checkout-note">${html(text)}</p>`).join('');
  if (!cart.length) {
    return `<div class="empty-bag"><h3>Your cart is empty.</h3>${notice}<p>Start with one of the coffees on the shelf.</p>
      <div class="drawer-actions"><button type="button" class="button" data-keep-shopping>Browse coffee</button></div></div>`;
  }
  const totals = store.totals(method);
  const { shipping } = store.totals('delivery');
  const checkoutPath = '/checkout/?fulfilment=' + method;
  return `<div class="drawer-content">
    ${notice}
    <ul>${cart.map(line => `<li class="cart-line" data-catalogue-id="${html(line.id)}"><img src="${html(line.product.image)}" alt="" width="64" height="64">
      <div><div class="cart-line-head"><div><h3>${html(line.product.name)}</h3><p>${html(lineOptions(line))}</p></div><strong class="line-price">${money(line.unitPrice * line.qty)}</strong></div>
      <div class="cart-controls">${quantityMarkup(line.qty, [line.product.name, lineOptions(line)].join(', '), line.key)}<button type="button" class="remove" data-remove="${html(line.key)}"><span data-cart-remove-label>Remove</span><span class="sr-only"> ${html(line.product.name)}, ${html(lineOptions(line))}</span></button></div></div></li>`).join('')}</ul>
    <section class="cart-summary" aria-label="Order summary">
      <fieldset class="fulfilment-options">
        <legend>Fulfilment method</legend>
        ${methodChoice('delivery', method, 'cart-method', shipping)}
        ${methodChoice('collection', method, 'cart-method', shipping)}
      </fieldset>
      <p class="fulfilment-estimate">${fulfilmentEstimate(method)}</p>
      <div aria-live="polite">${orderTotals(totals, method)}</div>
      ${method === 'delivery' ? shippingProgress(totals) : ''}
    </section>
    <div class="drawer-actions">${retailCheckout ? '<button class="button" type="button" data-checkout data-return-checkout>Resume checkout</button>' : `<a class="button" href="${checkoutPath}" data-checkout>Checkout</a>`}
      <button class="button outline" type="button" data-keep-shopping>Keep shopping</button></div>
  </div>`;
}

export function giftProducts(gifts) {
  return gifts.map(product => `<article class="shop-gift" data-catalogue-id="${html(product.id)}">
    <img src="${html(product.image)}" alt="${html(product.name)}" width="640" height="480" loading="lazy">
    <div class="shop-gift-copy"><h3>${html(product.name)}</h3>
      <p class="gift-price">${product.available === false ? 'Unavailable' : money(Math.min(...Object.values(product.prices)))}</p>
      <div class="shop-gift-description"><p>${html(product.shortCopy || product.story)}</p></div>
      <a class="button outline" href="${html(productPath(product))}" aria-label="View ${html(product.name)}">View details</a>
    </div></article>`).join('');
}
