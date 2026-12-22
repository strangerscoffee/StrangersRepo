import { productPath } from './product-paths.js';
import { escapeHtml as html } from './html.js';
import { money } from './store.js';
import { fulfilmentEstimate, grindLabel, lineOptions, methodChoice, orderTotals, shippingProgress, sizeNames } from './checkout.js';

export function shelfProducts(shown, known, filters = new URLSearchParams()) {
  const query = filters.size ? `?${filters}` : '';
  return shown.map(product => {
    const [bag, price] = Object.entries(product.prices).sort(([, a], [, b]) => a - b)[0] ?? [];
    const origin = [product.country, product.process || product.profile].filter(Boolean).join(' · ');
    const unavailable = product.available === false;
    return `<article class="product sc-panel" data-catalogue-id="${html(product.id)}">
      <div class="product-image"><img src="${html(product.image)}" width="580" height="410" alt="" loading="lazy">
      ${unavailable ? '<span class="product-stock-badge sc-status">Unavailable</span>' : ''}</div>
      <div class="product-info">
        ${origin ? `<p class="origin">${html(origin)}</p>` : ''}<h3>${html(product.name)}</h3>
        ${product.shortCopy ? `<p class="notes">${html(product.shortCopy)}</p>` : ''}
        ${unavailable || !bag ? '' : `<span class="product-from"><span>From ${money(price)}</span><span class="product-bag-size"> · ${html(sizeNames[bag] ?? bag)}</span></span>`}
        <div class="product-actions">
          <a class="product-open sc-button" data-kind="quiet" data-size="small" href="${html(productPath(product) + query)}" aria-label="View coffee · ${html(product.name)}"><span class="product-open-full" data-edit="shop.product-action@${html(product.id)}">View coffee</span><span class="product-open-short" data-edit="shop.product-action-short@${html(product.id)}">View</span><span aria-hidden="true"></span></a>
          ${known && !unavailable ? `<button class="product-quick-view sc-button" data-kind="quiet" data-size="small" type="button" data-product="${html(product.id)}" aria-label="Quick view ${html(product.name)}" data-edit="shop.quick-view-action@${html(product.id)}">Quick view</button>` : ''}
        </div>
        ${known ? `<button class="product-compare sc-button" data-kind="quiet" data-size="small" type="button" data-compare-coffee="${html(product.id)}" aria-pressed="false" aria-label="Compare ${html(product.name)}"><span aria-hidden="true"></span>Compare</button>` : ''}
      </div>
    </article>`;
  }).join('');
}

export function coffeeComparison(coffees, { filters, brew, forFinder } = {}) {
  if (coffees.length < 2) {
    return `<p class="comparison-empty sc-quiet" data-panel-focus tabindex="-1">A selected coffee is no longer in the range. Choose two current coffees to compare.</p>`;
  }
  const rows = [
    ['Tasting notes', coffee => coffee.notes.length ? html(coffee.notes.join(', ')) : 'Unlisted'],
    ['Origin', coffee => [coffee.country, coffee.region].filter(Boolean).map(html).join(' · ') || 'Unlisted'],
    ['Process', coffee => coffee.process ? html(coffee.process) : 'Unlisted'],
    ['Weight and price', coffee => {
      if (coffee.available === false) return 'Currently unavailable';
      const sizes = Object.entries(coffee.prices);
      return sizes.length ? `<ul>${sizes.map(([size, price]) => `<li>${html(sizeNames[size] ?? size)} · ${money(price)}</li>`).join('')}</ul>` : 'No bag options available';
    }],
    [brew ? 'Grind for your brew' : 'Grind options', coffee => {
      if (brew) return coffee.grinds.includes(brew) ? html(grindLabel(brew)) : 'Your preferred grind is unavailable';
      return coffee.grinds.length ? html(coffee.grinds.map(grindLabel).join(', ')) : 'No grind options available';
    }],
  ];
  const link = coffee => {
    const params = new URLSearchParams(filters);
    if (brew && coffee.grinds.includes(brew)) params.set('grind', brew);
    const query = params.size ? '?' + params : '';
    return productPath(coffee) + query;
  };
  return `<div class="coffee-comparison">
    <h3 class="sr-only" data-panel-focus tabindex="-1">Coffee comparison</h3>
    <table aria-label="Selected coffees">
      <thead><tr>${coffees.map(coffee => `<th scope="col">
        <div class="comparison-photo" data-catalogue-id="${html(coffee.id)}"><img src="${html(coffee.image)}" width="160" height="160" alt=""></div>
        <span>${html(coffee.name)}</span>${coffee.available === false ? '<small>Unavailable</small>' : ''}
      </th>`).join('')}</tr></thead>
      ${rows.map(([label, value]) => `<tbody><tr><th scope="rowgroup" colspan="2">${label}</th></tr>
        <tr>${coffees.map(coffee => `<td>${value(coffee)}</td>`).join('')}</tr></tbody>`).join('')}
      <tbody><tr>${coffees.map(coffee => `<td><a class="sc-button" data-kind="quiet" data-comparison-product="${html(coffee.id)}" aria-label="View coffee · ${html(coffee.name)}" href="${html(link(coffee))}">View coffee</a></td>`).join('')}</tr></tbody>
    </table>
    ${forFinder ? '<button type="button" class="sc-button" data-kind="quiet" data-finder-back="match">Back to my match</button>' : ''}
  </div>`;
}

export function quantityMarkup(qty, label, key, unavailable = false) {
  const line = key === undefined ? '' : ` data-line="${html(key)}"`;
  return `<div class="qty sc-stepper" role="group" aria-label="Quantity for ${html(label)}">
    <button type="button" data-qty="-1"${line} aria-label="Decrease quantity for ${html(label)}" ${qty === 1 ? 'disabled' : ''}>−</button>
    <output aria-live="polite">${qty}</output><button type="button" data-qty="1"${line} aria-label="Increase quantity for ${html(label)}" ${qty === 99 || unavailable ? 'disabled' : ''}>+</button></div>`;
}

export function cartView(store, retailCheckout, message, method = 'delivery', stock = '') {
  const cart = store.cart();
  const awaiting = store.selectionCount() - cart.reduce((count, line) => count + line.qty, 0);
  const storageNotice = store.savedAcrossVisits ? '' : 'Your changes are available here. This browser couldn’t save them for a later visit.';
  const notice = [message, store.notice, storageNotice].filter(Boolean).map(text => `<p role="status" class="sc-notice" data-plain>${html(text)}</p>`).join('');
  if (!cart.length && !awaiting) {
    return {
      content: `<div class="empty-bag sc-empty">
        <svg class="sc-icon" viewBox="0 0 32 32" aria-hidden="true"><path d="M7 10h18l2 17H5l2-17Z"/><path d="M12 12V8a4 4 0 0 1 8 0v4"/></svg>
        <h3 class="sc-title" data-edit="cart.empty-title">Your cart is empty.</h3>
        <p data-edit="cart.empty-copy">Start with one of the coffees on the shelf.</p>
        ${notice}
        <div class="drawer-actions"><button type="button" class="sc-button" data-keep-shopping data-edit="cart.empty-action">Browse coffee</button>
          <button type="button" class="sc-button" data-kind="quiet" data-find>Find my coffee</button></div>
      </div>`,
      actions: '',
    };
  }
  const totals = store.totals(method);
  const { shipping } = store.totals('delivery');
  const checkoutPath = '/checkout/?fulfilment=' + method;
  const unavailable = !stock && cart.some(line => line.product.available === false);
  const stockNotice = stock ? `<div class="sc-notice" data-plain>
    <p role="status">${stock === 'failed' ? 'We couldn’t check coffee availability.' : 'Checking current prices and availability…'}</p>
    ${stock === 'checking' ? '' : `<button type="button" class="sc-button" data-kind="plain" data-size="small" data-retry-cart-stock${stock === 'retrying' ? ' aria-disabled="true"' : ''}>Try again</button>`}
  </div>` : '';
  return {
    content: `<div class="drawer-content">
      ${notice}
      ${stockNotice}
      ${unavailable ? '<p class="sc-notice" data-tone="bad" data-plain role="status">Remove unavailable items before checking out.</p>' : ''}
      ${awaiting ? `<p role="status">${awaiting} saved ${awaiting === 1 ? 'item' : 'items'} will appear after we check the current catalogue.</p>` : ''}
      ${cart.length ? `<ul class="cart-lines" aria-label="Cart items">${cart.map((line, index) => `<li class="cart-line" data-catalogue-id="${html(line.id)}"><img data-norwich-size="${html(/^\d{1,5}(?:g|kg)$/i.test(line.size) ? line.size : '')}" src="${html(line.product.image)}" alt="" width="76" height="76" loading="lazy" decoding="async">
        <div><div class="cart-line-head"><div><h3 class="sc-heading">${html(line.product.name)}</h3><p class="sc-quiet">${html(lineOptions(line))}</p></div>${stock ? '' : `<strong class="line-price">${money(line.unitPrice * line.qty)}</strong>`}</div>
        ${!stock && line.product.available === false ? '<p class="sc-problem">Currently unavailable</p>' : ''}
        <div class="cart-controls">${quantityMarkup(line.qty, [line.product.name, lineOptions(line)].join(', '), line.key, !stock && line.product.available === false)}<button type="button" class="sc-button" data-kind="plain" data-size="small" data-remove="${html(line.key)}"><span data-cart-remove-label data-edit="cart.remove@${index + 1}">Remove</span><span class="sr-only"> ${html(line.product.name)}, ${html(lineOptions(line))}</span></button></div></div></li>`).join('')}</ul>` : ''}
      ${stock ? '' : `<section class="cart-summary sc-panel" data-kind="inset" aria-labelledby="cart-summary-title">
        <h3 class="sc-heading" id="cart-summary-title">Order summary</h3>
        <fieldset class="sc-stack fulfilment-options">
          <legend class="sr-only">Fulfilment method</legend>
          ${methodChoice('delivery', method, 'cart-method', shipping)}
          ${methodChoice('collection', method, 'cart-method', shipping)}
        </fieldset>
        <p class="sc-hint fulfilment-estimate">${fulfilmentEstimate(method)}</p>
        <div aria-live="polite">${orderTotals(totals, method, undefined, 'cart')}</div>
        ${method === 'delivery' ? shippingProgress(totals) : ''}
      </section>`}
    </div>`,
    actions: stock ? '' : `<div class="cart-dock-total" aria-hidden="true"><span data-edit="cart.total@dock">Total</span><strong>${money(totals.total)}</strong></div>
      <div class="drawer-actions">${retailCheckout ? '<button class="sc-button" type="button" data-checkout data-return-checkout data-edit="cart.resume-checkout">Resume checkout</button>' : unavailable ? '<button class="sc-button" type="button" disabled>Checkout</button>' : `<a class="sc-button" href="${checkoutPath}" data-checkout data-edit="cart.checkout">Checkout</a>`}
        <button class="sc-button" data-kind="quiet" type="button" data-keep-shopping data-edit="cart.keep-shopping">Keep shopping</button></div>`,
  };
}

export function giftProducts(gifts) {
  return gifts.map(product => `<article class="shop-gift sc-panel" data-catalogue-id="${html(product.id)}">
    <img src="${html(product.image)}" alt="${html(product.name)}" width="640" height="480" loading="lazy" data-edit="shop.gift-${html(product.id)}-photo">
    <div class="shop-gift-copy"><h3 data-edit="shop.gift-${html(product.id)}-title">${html(product.name)}</h3>
      <p class="gift-price">${product.available === false ? 'Unavailable' : money(Math.min(...Object.values(product.prices)))}</p>
      <div class="shop-gift-description"><p data-edit="shop.gift-${html(product.id)}-text">${html(product.shortCopy || product.story)}</p></div>
      <a class="sc-button" data-kind="quiet" href="${html(productPath(product))}" aria-label="View details · ${html(product.name)}" data-edit="shop.gift-${html(product.id)}-action">View details</a>
    </div></article>`).join('');
}
