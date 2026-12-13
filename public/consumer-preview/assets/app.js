import "./norwich.js";
import { cartView, quantityMarkup, shelfProducts, giftProducts } from './storefront-views.js';
import { products, cafes, availability } from './products.js';
import { productPath } from './product-paths.js';
import { escapeHtml as html } from './html.js';
import { availableTastingFlight, finderActions, finderMarkup, finderOptions, finderVariant, tastingFlightId, updateFinderAnswers } from './finder.js';
import { createStore, money, CART_KEY } from './store.js';
import { fulfilmentMethod, grindLabel, sizeNames } from './checkout.js';
import { coffeeFilterParams, coffeeSearchLength, matchingCoffees, readCoffeeFilters } from './coffee-filters.js';

const store = createStore(products);
const retailCheckout = document.querySelector('#retail-checkout');
const shelf = document.querySelector('#products');
const currentProduct = id => products.find(product => product.id === id);
const home = document.querySelector('.retail-home');
const cafeById = new Map(cafes.map(cafe => [cafe.id, cafe]));
const dialog = document.querySelector('#dialog');
const title = document.querySelector('#dialog-title');
const body = document.querySelector('#panel-body');
const dock = document.querySelector('#panel-actions');
const closeButton = document.querySelector('#close-dialog');
const siteMenu = document.querySelector('#mobile-menu');
const menuButton = document.querySelector('#menu-button');
const search = document.querySelector('#search');
const stockFilter = document.querySelector('#shelf-stock');
const tasteFilters = [...document.querySelectorAll('[data-filter]')];
const clearFilters = document.querySelector('[data-shelf-clear]');
const shortCafeNames = { pottergate: 'Pottergate', 'dove-street': 'Dove Street', 'all-saints-green': 'All Saints Green' };
let filters;
let shelfUrlTimer;
let activeCafe = 'pottergate';
let returnFocus;
let menuCloseSequence = 0;
let navigationFocus;
let dialogCloseSequence = 0;
let productQty = 1;
const finder = { brew: '', taste: '', caffeine: 'regular' };
let refreshCheckoutCart;
let cartMethod = 'delivery';
let renderProductPage;
let stockNotice;

function bagCount() {
  const count = store.totals().count;
  document.querySelector('#bag-count').textContent = count;
  document.querySelector('[data-bag]').setAttribute('aria-label', `Cart, ${count} ${count === 1 ? 'item' : 'items'}`);
  refreshCheckoutCart?.();
}

function renderShelf() {
  for (const button of tasteFilters) button.setAttribute('aria-pressed', String(button.dataset.filter === filters.taste));
  if (!availability.known) return;
  const shown = matchingCoffees(products.filter(product => !product.category), filters);
  const selectedFilters = coffeeFilterParams(filters);
  clearFilters.hidden = !shown.length || !selectedFilters.size;
  if (!shown.length) {
    shelf.replaceChildren(document.querySelector('#empty-shelf').content.cloneNode(true));
  } else {
    shelf.innerHTML = shelfProducts(shown, true, selectedFilters);
  }
  document.querySelector('#shelf-status').textContent = `${shown.length} ${shown.length === 1 ? 'coffee' : 'coffees'}`;
}

function saveShelfFilters() {
  clearTimeout(shelfUrlTimer);
  const url = new URL(location.href);
  const selected = coffeeFilterParams(filters);
  for (const key of ['taste', 'q', 'inStock']) {
    if (selected.has(key)) url.searchParams.set(key, selected.get(key));
    else url.searchParams.delete(key);
  }
  if (url.href !== location.href) history.replaceState(history.state, '', url);
}

function updateShelfFilters(changes) {
  filters = { ...filters, ...changes };
  renderShelf();
  if (changes.query === undefined || !changes.query) saveShelfFilters();
  else {
    clearTimeout(shelfUrlTimer);
    shelfUrlTimer = setTimeout(saveShelfFilters, 300);
  }
}

function restoreShelfFilters() {
  clearTimeout(shelfUrlTimer);
  filters = readCoffeeFilters(new URLSearchParams(location.search));
  search.value = filters.query;
  stockFilter.checked = filters.inStock;
  renderShelf();
}

function renderCafes() {
  const tabs = document.querySelector('#cafe-switch');
  if (!tabs.children.length) {
    tabs.innerHTML = cafes.map(cafe => `<button type="button" data-cafe="${cafe.id}">${shortCafeNames[cafe.id]}</button>`).join('');
  }
  tabs.querySelectorAll('[data-cafe]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.cafe === activeCafe));
  });
  const cafe = cafeById.get(activeCafe);
  document.querySelector('#cafe-detail').innerHTML = `<img class="cafe-image" src="${cafe.image}" alt="${cafe.name}" loading="lazy" width="740" height="470">
    <div class="cafe-copy"><h3>${cafe.name}</h3><p>${cafe.address}</p><p>${cafe.description}</p>
    <div class="cafe-hours"><strong>Opening hours</strong><ul>${cafe.hours.map(time => `<li>${time}</li>`).join('')}</ul></div>
    <a class="button outline" href="${cafe.map}" target="_blank" rel="noopener noreferrer">Get directions</a></div>`;
}

function menuOpen(open, restoreFocus = false) {
  const sequence = ++menuCloseSequence;
  siteMenu.classList.remove('is-closing');
  siteMenu.inert = !open;
  menuButton.setAttribute('aria-expanded', String(open));
  if (open) {
    siteMenu.hidden = false;
    return;
  }
  if (document.documentElement.dataset.motion === 'paused' || matchMedia('(prefers-reduced-motion: reduce)').matches || !menuButton.getClientRects().length) {
    siteMenu.hidden = true;
  } else if (!siteMenu.hidden) {
    siteMenu.classList.add('is-closing');
    setTimeout(() => {
      if (sequence === menuCloseSequence) {
        siteMenu.hidden = true;
        siteMenu.classList.remove('is-closing');
      }
    }, 190);
  }
  if (restoreFocus) menuButton.focus();
}

function setPanelActions(actions) {
  dock.innerHTML = actions;
  dock.hidden = !actions;
}

function showPanel(view, label, markup, opener, actions = '') {
  dialogCloseSequence += 1;
  dialog.classList.remove('is-closing');
  if (!dialog.open) returnFocus = opener ?? document.activeElement;
  if (!siteMenu.inert) {
    returnFocus = menuButton;
    menuOpen(false);
  }
  dialog.dataset.view = view;
  title.textContent = label;
  body.innerHTML = markup;
  setPanelActions(actions);
  body.scrollTop = 0;
  if (!dialog.open) dialog.showModal();
  const focusTarget = body.querySelector('[data-panel-focus], .finder-heading') ?? closeButton;
  focusTarget.focus({ preventScroll: true });
}

function panelReturnTarget() {
  if (returnFocus?.isConnected && returnFocus.getClientRects().length) return returnFocus;
  if (returnFocus === menuButton) return document.querySelector('.desktop-nav [data-find]');
  if (returnFocus?.closest('.desktop-nav') && returnFocus.dataset.find !== undefined) return menuButton;
  // A stock check can replace the opener while the shopper is in the dialog.
  const retry = stockNotice?.isConnected ? stockNotice.querySelector('button:not([hidden])') : null;
  if (returnFocus?.closest('#retail-product-options')) {
    return productPage.querySelector('#retail-product-options [type=submit], .retail-product-config a, .retail-product-missing a')
      ?? retry;
  }
  if (returnFocus?.dataset.product && shelf) {
    const card = shelf.querySelector(`[data-catalogue-id="${CSS.escape(returnFocus.dataset.product)}"]`);
    return card?.querySelector('[data-product]') ?? card?.querySelector('.product-open') ?? retry ?? search;
  }
}

function closePanel() {
  if (!dialog.open || dialog.classList.contains('is-closing')) return;
  takeFinderReturn();
  const sequence = ++dialogCloseSequence;
  const finish = () => {
    if (sequence !== dialogCloseSequence) return;
    dialog.classList.remove('is-closing');
    dialog.close();
    body.replaceChildren();
    setPanelActions('');
    (panelReturnTarget() ?? document.querySelector('[data-bag]')).focus({ preventScroll: true });
  };
  if (document.documentElement.dataset.motion === 'paused' || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    finish();
  } else {
    dialog.classList.add('is-closing');
    setTimeout(finish, 190);
  }
}

function resizeQty(group, qty) {
  group.querySelector('output').value = qty;
  const decrease = group.querySelector('[data-qty="-1"]');
  const increase = group.querySelector('[data-qty="1"]');
  decrease.disabled = qty === 1;
  increase.disabled = qty === 99;
  if (document.activeElement === document.body) {
    (qty === 1 ? increase : decrease).focus({ preventScroll: true });
  }
}

function showProduct(id, opener, { grind: suggestedGrind = 'Whole bean', fromFinder = false, fromShelf = shelf?.contains(opener) } = {}) {
  if (!availability.known) {
    checkDrawerStock(opener, () => showProduct(id, undefined, { grind: suggestedGrind, fromFinder, fromShelf }));
    return;
  }
  const product = currentProduct(id);
  if (!product) return;
  productQty = 1;
  const detailsUrl = new URL(productPath(product), location.href);
  if (fromShelf) {
    saveShelfFilters();
    detailsUrl.search = coffeeFilterParams(filters).toString();
    const sort = new URLSearchParams(location.search).get('sort');
    if (sort) detailsUrl.searchParams.set('sort', sort);
  }
  const details = [product.region, product.process].filter(Boolean).map(html);
  const firstSize = Object.keys(product.prices)[0];
  const canPurchase = product.available !== false && firstSize !== undefined && product.grinds.length > 0;
  const actions = canPurchase ? `<div class="form-submit">${quantityMarkup(productQty, product.name)}
    <button class="button" id="add-to-bag" type="submit" form="product-form">Add to cart · ${money(product.prices[firstSize])}</button></div>
    <p class="drawer-error" id="product-error" role="alert" hidden></p>` : '';
  showPanel('product', product.name, `<div class="product-detail" data-catalogue-id="${html(id)}">
    ${fromFinder ? '<button class="button outline finder-product-back" type="button" data-finder-back="match">Back to my match</button>' : ''}
    <div class="detail-media"><img src="${html(product.image)}" width="580" height="580" alt=""></div>
    <div class="detail-copy">
      <p class="eyebrow">${[product.country, product.profile].filter(Boolean).map(html).join(' · ')}</p>
      <p class="detail-notes">${html(product.shortCopy)}</p>
      ${details.length ? `<p class="detail-origin">${details.join(' · ')}</p>` : ''}
    </div>
    ${canPurchase ? `<form class="detail-form" id="product-form" data-id="${html(id)}">
      <fieldset><legend>Weight</legend><div class="choices">${Object.entries(product.prices).map(([size, price], index) =>
        `<label class="choice"><input type="radio" name="size" value="${html(size)}" aria-labelledby="quick-view-size-${index}" aria-describedby="quick-view-price-${index}"${size === firstSize ? ' checked' : ''}>
          <span class="choice-copy"><span id="quick-view-size-${index}">${html(sizeNames[size] ?? size)}</span><small id="quick-view-price-${index}">${money(price)}</small></span></label>`).join('')}</div></fieldset>
      <div class="field"><label for="grind">Grind</label><select id="grind" name="grind">${product.grinds.map(grind =>
        `<option value="${html(grind)}" ${grind === suggestedGrind ? 'selected' : ''}>${html(grindLabel(grind))}</option>`).join('')}</select></div>
      </form>` : '<p class="drawer-error">This coffee is currently unavailable.</p>'}
    <div class="detail-story">
      ${product.story ? `<p>${html(product.story)}</p>` : ''}
      <a class="button outline" data-product-details href="${html(detailsUrl.pathname + detailsUrl.search)}">View the coffee</a>
    </div>
  </div>`, opener, actions);
  if (canPurchase) updateProductPrice(body.querySelector('#product-form'));
}

function updateProductPrice(form) {
  const product = currentProduct(form.dataset.id);
  const { size, grind } = form.elements;
  const price = product?.prices[size.value];
  dock.querySelector('#add-to-bag').textContent = price === undefined
    ? 'Add to cart' : `Add to cart · ${money(price * productQty)}`;
  const link = body.querySelector('[data-product-details]');
  const url = new URL(link.href);
  url.searchParams.set('product', form.dataset.id);
  url.searchParams.set('size', size.value);
  url.searchParams.set('grind', grind.value);
  url.searchParams.set('qty', productQty);
  link.href = url.pathname + url.search;
  dock.querySelector('#product-error').hidden = true;
}

function checkDrawerStock(opener, onSuccess, { force = false } = {}) {
  showPanel('stock', 'Coffee availability', `<section class="stock-drawer">
    <div class="drawer-state-icon" aria-hidden="true"><svg viewBox="0 0 32 32" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="16" cy="16" r="10"/><path d="M16 10v6l4 2"/></svg></div>
    <p role="status">Checking coffee availability…</p>
    <button class="button" type="button" data-retry-drawer-stock hidden>Try again</button>
  </section>`, opener);
  const sequence = dialogCloseSequence;
  const isCurrent = () => dialog.open && dialog.dataset.view === 'stock' && sequence === dialogCloseSequence;
  const status = body.querySelector('[role="status"]');
  const retry = body.querySelector('[data-retry-drawer-stock]');
  async function check() {
    if (!isCurrent() || retry.getAttribute('aria-disabled') === 'true') return;
    // Keep the keyboard target in place on refusal, without allowing duplicate checks.
    retry.setAttribute('aria-disabled', 'true');
    if (!retry.hidden) status.textContent = 'Checking coffee availability…';
    const ok = await availability.refresh(force);
    if (!isCurrent()) return;
    if (ok) {
      refreshStockView();
      onSuccess();
    } else {
      status.textContent = 'We couldn’t check coffee availability.';
      retry.removeAttribute('aria-disabled');
      retry.hidden = false;
    }
  }
  retry.addEventListener('click', () => void check());
  void check();
}

function refreshStockView() {
  const resumeFromRetry = stockNotice?.contains(document.activeElement);
  stockNotice?.remove();
  store.refresh(true);
  if (shelf) {
    renderShelf();
    const gifts = document.querySelector('[data-catalogue-gifts]');
    if (gifts) {
      gifts.querySelectorAll('[data-catalogue-id]').forEach(card => card.remove());
      gifts.insertAdjacentHTML('beforeend', giftProducts(products.filter(item => item.category)));
    }
  }
  if (home) void import('./home.js').then(({ showHighlights }) => showHighlights(products));
  renderProductPage?.();
  refreshFinderMatch();
  syncCart();
  if (resumeFromRetry && document.activeElement === document.body) {
    const target = productPage?.querySelector('#retail-product-options input:checked, #retail-product-quantity, .retail-product-config a, .retail-product-missing a')
      ?? search ?? retailCheckout?.querySelector('[data-checkout-focus], h2[tabindex], a')
      ?? home?.querySelector('#coffee .home-section-head a');
    target?.focus();
  }
}

function showFinder(opener) {
  if (!availability.known) {
    checkDrawerStock(opener, () => showFinder());
    return;
  }
  moveFinder('brew', opener);
}

function moveFinder(step, opener) {
  showPanel('finder', 'Find my coffee', finderMarkup(step, products, finder), opener, finderActions(step, finder));
}

function finderOpeners() {
  return [menuButton, ...document.querySelectorAll('[data-find]'), document.querySelector('[data-bag]')];
}

function saveFinderReturn(event, link) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
      (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
  history.replaceState({
    ...history.state,
    retailFinderReturn: {
      answers: { ...finder },
      product: link.dataset.finderProduct,
      opener: finderOpeners().indexOf(returnFocus),
    },
  }, '');
}

function takeFinderReturn() {
  const { retailFinderReturn, ...state } = history.state ?? {};
  if (retailFinderReturn) history.replaceState(state, '');
  return retailFinderReturn;
}

function restoreFinderReturn() {
  const saved = takeFinderReturn();
  if (!saved || typeof saved.product !== 'string' || !Object.entries(finderOptions).every(([group, options]) =>
    options.some(option => option.value === saved.answers?.[group]))) return;

  const openers = finderOpeners();
  const opener = [openers[saved.opener], ...openers].find(control => control?.getClientRects().length);
  Object.assign(finder, saved.answers);
  checkDrawerStock(opener, () => {
    moveFinder('match');
    const link = body.querySelector(`[data-finder-product="${CSS.escape(saved.product)}"]`);
    (link ?? body.querySelector('.finder-change')).focus();
  }, { force: true });
  return true;
}

function refreshFinderMatch() {
  if (!dialog.open || dialog.classList.contains('is-closing') || !body.querySelector('#finder-result')) return;
  const focused = document.activeElement;
  const offset = body.scrollTop;
  const add = focused.dataset.finderAdd;
  const product = focused.dataset.finderProduct;
  const href = focused.getAttribute('href');
  const target = add ? `[data-finder-add="${CSS.escape(add)}"]`
    : product ? `[data-finder-product="${CSS.escape(product)}"]`
    : href ? `a[href="${CSS.escape(href)}"]`
    : focused.matches('.finder-change') ? '.finder-change' : '.finder-heading';
  const restoreFocus = body.contains(focused);

  body.innerHTML = finderMarkup('match', products, finder);
  body.scrollTop = offset;
  if (restoreFocus) (body.querySelector(target) ?? body.querySelector('.finder-change')).focus();
}

function addFinderCoffee(id, control) {
  if (!availability.known) {
    checkDrawerStock(control, () => moveFinder('match'));
    return;
  }
  const product = currentProduct(id);
  const variant = finderVariant(product, finder.brew);
  const available = id !== tastingFlightId || availableTastingFlight(products);
  if (variant && available && store.add(id, variant.size, variant.grind)) {
    bagCount();
    showBag(undefined, `${product.name} added to your cart.`);
    return;
  }
  const message = control.closest('article')?.querySelector('.finder-add-error');
  if (message) {
    message.hidden = false;
    message.textContent = variant && available
      ? 'You can add up to 99 bags of each size and grind.'
      : 'This selection is no longer available. Choose another coffee or change your answers.';
  }
}

function showBag(opener, message) {
  if (!availability.known) {
    checkDrawerStock(opener, () => showBag(undefined, message));
    return;
  }
  store.refresh();
  bagCount();
  const { content, actions } = cartView(store, Boolean(retailCheckout), message, cartMethod);
  showPanel('bag', 'Your cart', content, opener, actions);
}

function updateBag(focusSelector, fallbackSelector = '[data-checkout],[data-keep-shopping]') {
  const offset = body.scrollTop;
  const { content, actions } = cartView(store, Boolean(retailCheckout), undefined, cartMethod);
  body.innerHTML = content;
  setPanelActions(actions);
  body.scrollTop = offset;
  if (focusSelector === undefined) return;
  const selectors = Array.isArray(focusSelector) ? focusSelector : [focusSelector];
  const nextFocus = selectors.map(selector => selector && dialog.querySelector(selector + ':not(:disabled)')).find(Boolean)
    ?? (fallbackSelector && dialog.querySelector(fallbackSelector)) ?? closeButton;
  nextFocus.focus({ preventScroll: true });
}

function orderRetryMessage(opener) {
  const notice = opener.closest('.account-order-body')?.querySelector('.account-notice');
  if (notice?.isConnected) notice.textContent = 'Availability checked. Select Buy again to add these coffees.';
}

export function reorderAccountOrder(order, opener) {
  if (dialog.open) return;
  if (!availability.known) {
    checkDrawerStock(opener, () => {
      closePanel();
      // Reordering is a fresh action from the account after the stock check.
      orderRetryMessage(opener);
    });
    return 0;
  }
  let added = 0;
  let skipped = false;
  for (const line of order.lines) {
    if (store.add(line.id, line.size, line.grind, line.qty)) added += line.qty;
    else skipped = true;
  }
  if (!added) return 0;
  bagCount();
  const count = `${added} ${added === 1 ? 'bag' : 'bags'} added at current prices.`;
  showBag(opener, skipped ? `${count} Some coffees or quantities were unavailable.` : count);
  return added;
}

menuButton.addEventListener('click', () => menuOpen(siteMenu.inert));
function dismissMenuOutside(event) {
  if (!siteMenu.inert && !siteMenu.contains(event.target) && !menuButton.contains(event.target)) {
    menuOpen(false);
  }
}
document.addEventListener('click', dismissMenuOutside);
document.addEventListener('focusin', event => {
  dismissMenuOutside(event);
  navigationFocus = event.target.closest('.desktop-nav, .account-link, #mobile-menu, #menu-button') ? event.target : null;
});
matchMedia('(max-width: 960px)').addEventListener('change', event => {
  const focused = document.activeElement === document.body ? navigationFocus : document.activeElement;
  if (!event.matches && !siteMenu.inert) menuOpen(false);
  if (!focused || focused.getClientRects().length || dialog.open) return;
  if (event.matches && focused.closest('.desktop-nav, .account-link')) {
    menuButton.focus({ preventScroll: true });
  } else if (!event.matches && (siteMenu.contains(focused) || focused === menuButton)) {
    const desktop = document.querySelector('.desktop-nav');
    const equivalent = focused.dataset.find !== undefined ? desktop.querySelector('[data-find]')
      : focused.dataset.menuLink === 'account' ? document.querySelector('.account-link')
      : desktop.querySelector(`[data-menu-link="${CSS.escape(focused.dataset.menuLink ?? 'shop')}"]`);
    (equivalent ?? document.querySelector('.site-header .brand')).focus({ preventScroll: true });
  }
});
closeButton.addEventListener('click', closePanel);
dialog.addEventListener('cancel', event => {
  event.preventDefault();
  closePanel();
});
let backdropPress = false;
dialog.addEventListener('pointerdown', event => { backdropPress = event.target === dialog; });
dialog.addEventListener('click', event => { if (backdropPress && event.target === dialog) closePanel(); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !siteMenu.inert) menuOpen(false, true);
});
if (shelf) {
  search.maxLength = coffeeSearchLength;
  restoreShelfFilters();
  search.addEventListener('input', () => updateShelfFilters({ query: search.value }));
  stockFilter.addEventListener('change', () => updateShelfFilters({ inStock: stockFilter.checked }));
  shelf.addEventListener('click', event => {
    if (event.target.closest('.product-open')) saveShelfFilters();
  });
  window.addEventListener('popstate', restoreShelfFilters);
}

document.addEventListener('click', event => {
  const control = event.target.closest('button,a');
  if (!control || control.disabled || (dialog.classList.contains('is-closing') && dialog.contains(control))) return;
  const action = control.dataset;
  if (action.find !== undefined) showFinder(control);
  else if (action.bag !== undefined) showBag(control);
  else if (shelf && action.filter !== undefined) {
    updateShelfFilters({ taste: action.filter });
  } else if (shelf && action.reset !== undefined) {
    search.value = '';
    stockFilter.checked = false;
    updateShelfFilters({ taste: 'All', query: '', inStock: false });
    search.focus();
  } else if (action.cafe) {
    activeCafe = action.cafe;
    renderCafes();
  } else if (action.product) showProduct(action.product, control);
  else if (action.finderBack !== undefined) moveFinder(action.finderBack);
  else if (action.finderAdd) addFinderCoffee(action.finderAdd, control);
  else if (action.finderProduct) saveFinderReturn(event, control);
  else if (action.finderGuide !== undefined && location.pathname === '/brewguides/') closePanel();
  else if (action.match) showProduct(action.match, control, { grind: finder.brew, fromFinder: true });
  else if (action.returnCheckout !== undefined) closePanel();
  else if (action.keepShopping !== undefined) {
    if (!shelf) {
      window.location.assign('/coffee/#shelf-title');
      return;
    }
    returnFocus = document.querySelector('#shelf-title');
    closePanel();
    document.querySelector('#coffee').scrollIntoView();
  } else if (action.remove !== undefined) {
    const index = store.cart().findIndex(line => line.key === action.remove);
    store.remove(action.remove);
    bagCount();
    const next = store.cart()[Math.min(index, store.cart().length - 1)];
    updateBag(next ? `[data-remove="${CSS.escape(next.key)}"]` : null);
  } else if (action.qty) {
    const delta = Number(action.qty);
    if (action.line === undefined) {
      productQty += delta;
      resizeQty(control.closest('.qty'), productQty);
      updateProductPrice(document.querySelector('#product-form'));
    } else {
      store.adjustQty(action.line, delta);
      bagCount();
      const line = store.cart().find(item => item.key === action.line);
      const nextDelta = line?.qty === 1 ? 1 : line?.qty === 99 ? -1 : delta;
      updateBag(`[data-line="${CSS.escape(action.line)}"][data-qty="${nextDelta}"]`);
    }
  }
  if (siteMenu.contains(control) && control.matches('a')) menuOpen(false, true);
});

body.addEventListener('change', event => {
  if (event.target.name === 'cart-method') {
    const selected = fulfilmentMethod(event.target.value);
    if (!selected) return;
    cartMethod = selected;
    refreshCheckoutCart?.(selected);
    updateBag('input[name="cart-method"]:checked');
    return;
  }
  const form = event.target.form;
  if (form?.id === 'product-form') updateProductPrice(form);
  if (form?.id === 'finder-form') updateFinderAnswers(form, finder);
});

body.addEventListener('submit', event => {
  event.preventDefault();
  if (dialog.classList.contains('is-closing')) return;
  const form = event.target;
  if (form.id === 'finder-form' && updateFinderAnswers(form, finder)) {
    moveFinder(form.dataset.step === 'brew' ? 'taste' : 'match');
  }
  if (form.id === 'product-form') {
    const product = currentProduct(form.dataset.id);
    const { size, grind } = form.elements;
    const available = availability.known && product && product.available !== false &&
      Object.hasOwn(product.prices, size.value) && product.grinds.includes(grind.value);
    if (available && store.add(product.id, size.value, grind.value, productQty)) {
      bagCount();
      showBag(undefined, `${product.name} added to your cart.`);
    } else {
      const error = dock.querySelector('#product-error');
      error.textContent = available ? 'You can add up to 99 bags of each size and grind.'
        : availability.known ? 'This selection is no longer available. Open the coffee page to see the current options.'
        : 'Open the coffee page to check availability and try again.';
      error.hidden = false;
    }
  }
});

bagCount();
const productPage = document.querySelector('[data-retail-product]');
if (productPage) {
  void import('./product-page.js').then(({ setupProductPage }) => {
    const purchaseDraft = {};
    renderProductPage = () => setupProductPage(productPage, {
      store, availability, purchaseDraft,
      onAdd(product, opener) {
        bagCount();
        showBag(opener, `${product.name} added to your cart.`);
      },
    });
    renderProductPage();
  });
}
const stockSurface = shelf || productPage || retailCheckout || home && document.querySelector('#home-roasting-grid');
async function checkStock(force = false) {
  const addButton = productPage?.querySelector('#retail-product-options [type=submit]');
  if (addButton) {
    addButton.setAttribute('aria-disabled', 'true');
    addButton.textContent = 'Checking stock…';
  }
  if (stockSurface && !stockNotice?.isConnected) {
    stockNotice = document.createElement('p');
    stockNotice.className = 'container checkout-note';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'text-button';
    retry.textContent = 'Try again';
    retry.hidden = true;
    retry.addEventListener('click', () => {
      if (retry.getAttribute('aria-disabled') !== 'true') void checkStock();
    });
    stockNotice.append(status, ' ', retry);
    stockSurface.before(stockNotice);
  }
  const status = stockNotice?.querySelector('[role=status]');
  const retry = stockNotice?.querySelector('button');
  if (status) status.textContent = 'Checking coffee availability…';
  retry?.setAttribute('aria-disabled', 'true');
  if (await availability.refresh(force)) {
    refreshStockView();
    return true;
  } else {
    const focused = document.activeElement;
    renderProductPage?.();
    if (shelf) {
      shelf.replaceChildren();
      document.querySelector('#shelf-status').textContent = '';
      clearFilters.hidden = true;
    }
    document.querySelectorAll('[data-catalogue-gifts] [data-catalogue-id]').forEach(card => card.remove());
    if (home) document.querySelector('#home-roasting-grid')?.replaceChildren();
    refreshCheckoutCart?.();
    if (status && retry) {
      status.textContent = 'We couldn’t check coffee availability.';
      retry.hidden = false;
      retry.removeAttribute('aria-disabled');
      if (focused && !focused.isConnected && document.activeElement === document.body) retry.focus();
    }
  }
  return false;
}
if (performance.getEntriesByType('navigation')[0]?.type === 'back_forward') restoreFinderReturn();
else takeFinderReturn();
if (stockSurface) void checkStock();
if (home) {
  void import('./home.js').then(({ populateHome }) => populateHome());
}
if (document.querySelector('#cafe-detail')) renderCafes();
if (retailCheckout) {
  void import('./checkout-page.js').then(({ setupRetailCheckout }) => {
    refreshCheckoutCart = setupRetailCheckout(retailCheckout, {
      cafes, store, cartChanged: bagCount, availability,
      onMethodChange(method) { cartMethod = method; },
      refreshCatalogue: () => checkStock(true),
    });
  }).catch(() => {
    retailCheckout.innerHTML = '<p role="alert">Checkout couldn’t load. <a href="/checkout/">Try again</a>.</p>';
  });
}
function syncCart() {
  store.refresh();
  bagCount();
  if (dialog.open && dialog.dataset.view === 'bag') {
    const focused = document.activeElement;
    const { line, qty, remove } = focused.dataset;
    const quantity = line && `[data-line="${CSS.escape(line)}"]`;
    const target = quantity ? [`${quantity}[data-qty="${qty}"]`, `${quantity}[data-qty="${-Number(qty)}"]`]
      : remove ? `[data-remove="${CSS.escape(remove)}"]`
      : focused.name === 'cart-method' ? `input[name="cart-method"][value="${CSS.escape(focused.value)}"]`
      : focused.matches('[data-keep-shopping]') ? '[data-keep-shopping]'
      : focused.matches('[data-checkout]') ? ['[data-checkout]', '[data-keep-shopping]'] : null;
    // Background cart updates should never move the user onto the Checkout action.
    updateBag(body.contains(focused) || dock.contains(focused) ? target : undefined, null);
  }
}
window.addEventListener('storage', event => {
  if ((event.key === CART_KEY || event.key === null) && event.storageArea === localStorage) syncCart();
});
window.addEventListener('pageshow', event => {
  if (event.persisted && !restoreFinderReturn()) {
    if (availability.known && (stockSurface || dialog.open)) void checkStock(true);
    else syncCart();
  }
});

const espressoVideo = document.querySelector('[data-espresso-video]');
if (espressoVideo && /^[A-Za-z0-9_-]{11}$/.test(espressoVideo.dataset.espressoVideo)) {
  const play = espressoVideo.querySelector('[data-play-espresso]');
  play.hidden = false;
  play.addEventListener('click', () => {
    const frame = document.createElement('iframe');
    frame.src = `https://www.youtube-nocookie.com/embed/${espressoVideo.dataset.espressoVideo}?autoplay=1`;
    frame.title = 'Espresso brew guide';
    frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
    frame.allowFullscreen = true;
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    play.replaceWith(frame);
    frame.focus();
  }, { once: true });
}
