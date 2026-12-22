import './norwich-shop.js';
import { cartView, coffeeComparison, quantityMarkup, shelfProducts, giftProducts } from './storefront-views.js';
import { products, cafes, availability } from './products.js';
import { productPath } from './product-paths.js';
import { escapeHtml as html } from './html.js';
import { availableTastingFlight, finderActions, finderMarkup, finderMatches, finderOptions, finderVariant, tastingFlightId, updateFinderAnswers } from './finder.js';
import { createStore, money, CART_KEY } from './store.js';
import { fulfilmentMethod, grindLabel, sizeNames } from './checkout.js';
import { coffeeFilterParams, coffeeSearchLength, matchingCoffees, readCoffeeFilters } from './coffee-filters.js';
import { coffeePreferenceControls, readCoffeeSelection, readFinderAnswers, rememberCoffeeSelection,
  rememberFinderAnswers, setupCoffeePreferenceControls } from './shop-preferences.js';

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
let quickView;
const finderDefaults = { brew: '', taste: '', caffeine: 'regular' };
const validFinderAnswers = answers => Object.entries(finderOptions).every(([group, options]) =>
  options.some(option => option.value === answers?.[group]));
const savedAnswers = readFinderAnswers();
const finder = { ...finderDefaults, ...(validFinderAnswers(savedAnswers) ? savedAnswers : {}) };
let clearFinderDraft = false;
let comparisonBar;
let currentComparison;
const selectedCoffees = new Set();
let refreshCheckoutCart;
let cartMethod = 'delivery';
let bagMessage;
let renderProductPage;
let stockNotice;
let stockViewRevision = 0;
let cartStock;
let cartCheck;
let renderShopExtras;

function bagCount(cartEdited = false) {
  if (cartEdited) bagMessage = undefined;
  const count = store.selectionCount();
  document.querySelector('#bag-count').textContent = count;
  document.querySelector('[data-bag]').setAttribute('aria-label', `Cart, ${count} ${count === 1 ? 'item' : 'items'}`);
  refreshCheckoutCart?.(undefined, cartEdited);
}

function renderShelf() {
  for (const button of tasteFilters) button.setAttribute('aria-pressed', String(button.dataset.filter === filters.taste));
  if (!availability.known) return;
  const focusedComparison = shelf.contains(document.activeElement) && document.activeElement.dataset.compareCoffee;
  const shown = matchingCoffees(products.filter(product => !product.category), filters);
  const selectedFilters = coffeeFilterParams(filters);
  clearFilters.hidden = !shown.length || !selectedFilters.size;
  if (!shown.length) {
    shelf.replaceChildren(document.querySelector('#empty-shelf').content.cloneNode(true));
  } else {
    shelf.innerHTML = shelfProducts(shown, true, selectedFilters);
  }
  document.querySelector('#shelf-status').textContent = `${shown.length} ${shown.length === 1 ? 'coffee' : 'coffees'}`;
  renderComparisonBar();
  if (focusedComparison) {
    const toggle = shelf.querySelector(`[data-compare-coffee="${CSS.escape(focusedComparison)}"]`);
    (toggle ?? search).focus({ preventScroll: true });
  }
}

function renderComparisonBar(message) {
  const missing = [...selectedCoffees].filter(id => !currentProduct(id) || currentProduct(id).category);
  for (const id of missing) selectedCoffees.delete(id);
  if (!comparisonBar) return;
  for (const control of shelf.querySelectorAll('[data-compare-coffee]')) {
    control.setAttribute('aria-pressed', String(selectedCoffees.has(control.dataset.compareCoffee)));
  }
  const count = selectedCoffees.size;
  comparisonBar.hidden = false;
  comparisonBar.classList.toggle('has-selection', count > 0);
  const open = comparisonBar.querySelector('[data-compare-open]');
  const clear = comparisonBar.querySelector('[data-compare-clear]');
  const focusWasClear = clear === document.activeElement;
  open.disabled = count < 2;
  clear.hidden = count === 0;
  const choices = [...selectedCoffees].map(id => currentProduct(id).name);
  const status = comparisonBar.querySelector('[role="status"]');
  const description = message ?? (missing.length ? 'A selected coffee has left the range.' : '');
  status.textContent = [description, count === 2 ? choices.join(' and ')
    : count === 1 ? `${choices[0]} selected. Choose one more.` : 'Pick two coffees to compare.'].filter(Boolean).join(' ');
  if (focusWasClear && clear.hidden) (shelf.querySelector('[data-compare-coffee]') ?? search).focus({ preventScroll: true });
}

function toggleComparison(id) {
  if (!availability.known || !currentProduct(id) || currentProduct(id).category) return;
  if (!selectedCoffees.delete(id)) {
    if (selectedCoffees.size === 2) {
      renderComparisonBar('Clear or deselect a coffee to change your choices.');
      return;
    }
    selectedCoffees.add(id);
  }
  renderComparisonBar();
}

function comparisonView(fromFinder) {
  const coffees = fromFinder ? finderMatches(products, finder).slice(0, 2) : [...selectedCoffees].map(currentProduct).filter(Boolean);
  const options = { forFinder: fromFinder, brew: fromFinder ? finder.brew : undefined };
  if (!fromFinder && shelf) {
    options.filters = coffeeFilterParams(filters);
    const sort = new URLSearchParams(location.search).get('sort');
    if (sort) options.filters.set('sort', sort);
  }
  return coffeeComparison(coffees, options);
}

function showComparison(opener, fromFinder) {
  if (!availability.known) {
    checkDrawerStock(opener, () => showComparison(undefined, fromFinder));
    return;
  }
  currentComparison = fromFinder;
  showPanel('comparison', 'Compare coffees', comparisonView(fromFinder), opener);
}

function refreshComparison() {
  if (!dialog.open || dialog.dataset.view !== 'comparison' || dialog.classList.contains('is-closing')) return;
  const focused = document.activeElement;
  const restoreFocus = body.contains(focused);
  const offset = body.scrollTop;
  const href = focused.getAttribute('href');
  body.innerHTML = comparisonView(currentComparison);
  body.scrollTop = offset;
  if (restoreFocus) {
    const next = href ? [...body.querySelectorAll('a')].find(link => link.getAttribute('href') === href)
      : focused.matches('[data-finder-back]') ? body.querySelector('[data-finder-back]') : null;
    (next ?? body.querySelector('[data-panel-focus]')).focus({ preventScroll: true });
  }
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

// The drawer's title belongs to whichever view is open, so its fixed editor name changes with the view.
const titlePlaces = { bag: 'cart.title', finder: 'finder.title' };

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
  if (Object.hasOwn(titlePlaces, view)) title.dataset.edit = titlePlaces[view];
  else delete title.dataset.edit;
  body.innerHTML = markup;
  setPanelActions(actions);
  body.scrollTop = 0;
  // On a very short screen the whole drawer scrolls, not just its middle.
  dialog.scrollTop = 0;
  if (!dialog.open) dialog.showModal();
  const focusTarget = body.querySelector('[data-panel-focus], .finder-heading') ?? closeButton;
  focusTarget.focus({ preventScroll: true });
}

function panelReturnTarget() {
  if (returnFocus?.isConnected && !returnFocus.disabled && returnFocus.getClientRects().length) return returnFocus;
  if (returnFocus === menuButton) return document.querySelector('.desktop-nav [data-find]');
  if (returnFocus?.closest('.desktop-nav') && returnFocus.dataset.find !== undefined) return menuButton;
  // A stock check can replace the opener while the shopper is in the dialog.
  const retry = stockNotice?.isConnected ? stockNotice.querySelector('button:not([hidden])') : null;
  if (returnFocus?.closest('#retail-product-options')) {
    return productPage.querySelector('#retail-product-options [type=submit], .retail-product-config a, .retail-product-missing a')
      ?? retry;
  }
  if (returnFocus?.dataset.compareOpen !== undefined && shelf) {
    return shelf.querySelector('[data-compare-coffee][aria-pressed="true"]') ?? search;
  }
  if (returnFocus?.dataset.accountReorder) {
    return document.querySelector(`[data-order-reference="${CSS.escape(returnFocus.dataset.accountReorder)}"] summary`)
      ?? document.querySelector('#account-orders-title');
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

function showProduct(id, opener, { grind: suggestedGrind, size: suggestedSize, qty = 1, fromFinder = false, fromShelf = shelf?.contains(opener) } = {}) {
  if (!availability.known) {
    checkDrawerStock(opener, () => showProduct(id, undefined, { grind: suggestedGrind, fromFinder, fromShelf }));
    return;
  }
  const product = currentProduct(id);
  if (!product) {
    quickView = null;
    showPanel('product', 'Coffee unavailable', `<div class="stock-drawer sc-empty"><p role="status">This coffee has left the range.</p>
      <button type="button" class="sc-button" data-keep-shopping>Browse coffees</button></div>`, opener);
    return;
  }
  quickView = { product, fromFinder, fromShelf };
  productQty = qty;
  const detailsUrl = new URL(productPath(product), location.href);
  if (fromShelf) {
    saveShelfFilters();
    detailsUrl.search = coffeeFilterParams(filters).toString();
    const sort = new URLSearchParams(location.search).get('sort');
    if (sort) detailsUrl.searchParams.set('sort', sort);
  }
  const details = [product.region, product.process].filter(Boolean).map(html);
  const saved = readCoffeeSelection(product);
  const firstSize = suggestedSize ?? (saved && Object.hasOwn(product.prices, saved.size) ? saved.size : Object.keys(product.prices)[0]);
  const firstGrind = [suggestedGrind, saved?.grind, 'Whole bean', ...product.grinds].find(grind => product.grinds.includes(grind));
  const savedOptionMissing = saved && !suggestedSize && (saved.size !== firstSize || (!suggestedGrind && saved.grind !== firstGrind));
  const canPurchase = product.available !== false && firstSize !== undefined && firstGrind !== undefined;
  const actions = canPurchase ? `<div class="form-submit">${quantityMarkup(productQty, product.name)}
    <button class="sc-button" id="add-to-bag" type="submit" form="product-form">Add to cart · ${money(product.prices[firstSize])}</button></div>
    <p class="sc-problem" id="product-error" role="alert" hidden></p>` : '';
  showPanel('product', product.name, `<div class="product-detail" data-catalogue-id="${html(id)}">
    ${fromFinder ? '<button class="sc-button finder-product-back" data-kind="quiet" data-size="small" type="button" data-finder-back="match">Back to my match</button>' : ''}
    <div class="detail-media"><img src="${html(product.image)}" width="580" height="580" alt=""></div>
    <div class="detail-copy">
      <p class="sc-caption">${[product.country, product.profile].filter(Boolean).map(html).join(' · ')}</p>
      <p class="detail-notes sc-title">${html(product.shortCopy)}</p>
      ${details.length ? `<p class="sc-quiet">${details.join(' · ')}</p>` : ''}
    </div>
    ${canPurchase ? `<form class="detail-form" id="product-form" data-id="${html(id)}">
      <fieldset><legend class="sc-label">Weight</legend><div class="choices sc-choice" data-kind="boxes">${Object.entries(product.prices).map(([size, price], index) =>
        `<label><input type="radio" name="size" value="${html(size)}" aria-labelledby="quick-view-size-${index}" aria-describedby="quick-view-price-${index}"${size === firstSize ? ' checked' : ''}>
          <span><span id="quick-view-size-${index}">${html(sizeNames[size] ?? size)}</span><small id="quick-view-price-${index}">${money(price)}</small></span></label>`).join('')}</div></fieldset>
      <div class="field sc-field"><label class="sc-label" for="grind">Grind</label><span class="sc-select"><select class="sc-input" id="grind" name="grind">${product.grinds.map(grind =>
        `<option value="${html(grind)}" ${grind === firstGrind ? 'selected' : ''}>${html(grindLabel(grind))}</option>`).join('')}</select></span></div>
      ${savedOptionMissing ? '<p class="sc-notice" data-plain>A saved option is unavailable. Review the current weight and grind before adding.</p>' : ''}
      ${product.category ? '' : coffeePreferenceControls()}
      </form>` : '<p class="sc-notice" data-tone="bad" data-plain>This coffee is currently unavailable.</p>'}
    <div class="detail-story sc-quiet">
      ${product.story ? `<p>${html(product.story)}</p>` : ''}
      <a class="sc-button" data-kind="quiet" data-product-details href="${html(detailsUrl.pathname + detailsUrl.search)}">View the coffee</a>
    </div>
  </div>`, opener, actions);
  if (canPurchase) {
    const form = body.querySelector('#product-form');
    updateProductPrice(form);
    setupCoffeePreferenceControls(form);
  }
}

function setQuickViewStock(state) {
  const button = dock.querySelector('#add-to-bag');
  if (!button) return;
  const error = dock.querySelector('#product-error');
  if (!state) {
    delete button.dataset.stock;
    button.removeAttribute('aria-disabled');
    updateProductPrice(body.querySelector('#product-form'));
    return;
  }
  button.dataset.stock = state;
  button.setAttribute('aria-disabled', String(state === 'checking'));
  button.textContent = state === 'checking' ? 'Checking stock…' : 'Try again';
  error.textContent = state === 'failed' ? 'We couldn’t check coffee availability.' : '';
  error.hidden = !error.textContent;
}

function refreshQuickView() {
  if (!quickView || !dialog.open || dialog.dataset.view !== 'product' || dialog.classList.contains('is-closing')) return;
  const { product, fromFinder, fromShelf } = quickView;
  const fresh = currentProduct(product.id);
  const options = item => JSON.stringify([item.name, item.available, item.prices, item.grinds]);
  if (fresh && options(fresh) === options(product)) {
    if (dock.querySelector('#add-to-bag[data-stock]')) setQuickViewStock();
    return;
  }
  if (fresh && fresh.available !== false && body.querySelector('[data-choose-options]')) return;
  const form = body.querySelector('#product-form');
  const size = form?.elements.size.value;
  const grind = form?.elements.grind.value;
  if (form && fresh && fresh.available !== false && (!Object.hasOwn(fresh.prices, size) || !fresh.grinds.includes(grind))) {
    // Don't quietly substitute a different bag size or grind.
    quickView = { product: fresh, fromFinder, fromShelf };
    showPanel('product', fresh.name, `<div class="stock-drawer sc-empty"><p role="status">Your selected size or grind is no longer available.</p>
      <button class="sc-button" type="button" data-choose-options>Choose new options</button></div>`);
    return;
  }
  const offset = body.scrollTop;
  const focused = document.activeElement;
  const selector = focused.name === 'size' ? '[name=size]:checked' : focused.name === 'grind' ? '#grind'
    : focused.dataset.qty ? `[data-qty="${CSS.escape(focused.dataset.qty)}"]`
    : focused.matches('[data-product-details]') ? '[data-product-details]' : null;
  showProduct(product.id, undefined, { fromFinder, fromShelf, size, grind, qty: productQty });
  const notice = dock.querySelector('#product-error');
  if (!notice) return;
  notice.textContent = 'The coffee options or price changed. Review your selection before adding it.';
  notice.hidden = false;
  body.scrollTop = offset;
  if (selector) dialog.querySelector(selector)?.focus({ preventScroll: true });
}

function updateProductPrice(form) {
  const product = currentProduct(form.dataset.id);
  const { size, grind } = form.elements;
  const price = product?.prices[size.value];
  const media = body.querySelector('.detail-media');
  media?.style.setProperty('--norwich-pack-weight', /^\d{1,5}(?:g|kg)$/i.test(size.value) ? `"${size.value} NET"` : '""');
  const link = body.querySelector('[data-product-details]');
  const url = new URL(link.href);
  url.searchParams.set('product', form.dataset.id);
  url.searchParams.set('size', size.value);
  url.searchParams.set('grind', grind.value);
  url.searchParams.set('qty', productQty);
  link.href = url.pathname + url.search;
  const addButton = dock.querySelector('#add-to-bag');
  if (addButton.dataset.stock) return;
  addButton.textContent = price === undefined
    ? 'Add to cart' : `Add to cart · ${money(price * productQty)}`;
  dock.querySelector('#product-error').hidden = true;
}

function checkDrawerStock(opener, onSuccess, { force = false } = {}) {
  showPanel('stock', 'Coffee availability', `<section class="stock-drawer sc-empty">
    <svg class="sc-icon" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="10"/><path d="M16 10v6l4 2"/></svg>
    <p role="status">Checking coffee availability…</p>
    <button class="sc-button" type="button" data-retry-drawer-stock hidden>Try again</button>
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
  if (stockViewRevision === availability.revision) return;
  stockViewRevision = availability.revision;
  const resumeFromRetry = !availability.display && stockNotice?.contains(document.activeElement);
  if (!availability.display) stockNotice?.remove();
  store.refresh(availability.verified);
  if (shelf) {
    renderShelf();
    const gifts = document.querySelector('[data-catalogue-gifts]');
    if (gifts) {
      gifts.querySelectorAll('[data-catalogue-id]').forEach(card => card.remove());
      gifts.insertAdjacentHTML('beforeend', giftProducts(products.filter(item => item.category)));
    }
  }
  renderShopExtras?.();
  if (home) void import('./home.js').then(({ showHighlights }) => {
    showHighlights(availability.display ? products.map(product => ({...product, available:true})) : products);
  });
  renderProductPage?.();
  refreshQuickView();
  refreshFinderMatch();
  refreshComparison();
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
  if (clearFinderDraft) {
    Object.assign(finder, finderDefaults);
    clearFinderDraft = false;
  }
  moveFinder('brew', opener);
}

function moveFinder(step, opener) {
  showPanel('finder', 'Find my coffee', finderMarkup(step, products, finder), opener, finderActions(step, finder));
  setupCoffeePreferenceControls(body);
}

function finderOpeners() {
  return [menuButton, ...document.querySelectorAll('[data-find]'), document.querySelector('[data-bag]')];
}

function saveFinderReturn(event, link) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
      (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
  const product = link.dataset.finderProduct ?? link.dataset.comparisonProduct;
  if (link.dataset.comparisonProduct && !currentComparison) {
    saveShelfFilters();
    history.replaceState({
      ...history.state, retailShelfComparison: { ids: [...selectedCoffees], product },
    }, '');
    return;
  }
  history.replaceState({
    ...history.state,
    retailFinderReturn: {
      answers: { ...finder },
      product,
      opener: finderOpeners().indexOf(returnFocus),
    },
  }, '');
}

function takeFinderReturn() {
  const { retailFinderReturn, retailShelfComparison, ...state } = history.state ?? {};
  if (retailFinderReturn || retailShelfComparison) history.replaceState(state, '');
  return retailFinderReturn ?? retailShelfComparison;
}

function restoreFinderReturn() {
  const saved = takeFinderReturn();
  if (!saved || typeof saved.product !== 'string') return;
  if (shelf && Array.isArray(saved.ids) && saved.ids.length === 2 && saved.ids.every(id => typeof id === 'string')) {
    selectedCoffees.clear();
    for (const id of saved.ids) selectedCoffees.add(id);
    checkDrawerStock(comparisonBar.querySelector('[data-compare-open]'), () => {
      showComparison(undefined, false);
      const link = body.querySelector(`[data-comparison-product="${CSS.escape(saved.product)}"]`);
      link?.focus();
    }, { force: true });
    return true;
  }
  if (!validFinderAnswers(saved.answers)) return;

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
    : focused.matches('[data-compare-matches]') ? '[data-compare-matches]'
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
  const { finderSize: size, finderGrind: grind, finderPrice: shownPrice } = control.dataset;
  const available = product?.available !== false && product?.grinds.includes(grind) && Object.hasOwn(product.prices, size) &&
    (id !== tastingFlightId || availableTastingFlight(products));
  if (available && product.prices[size] !== Number(shownPrice)) {
    refreshFinderMatch();
    const updated = body.querySelector(`[data-finder-add="${CSS.escape(id)}"]`);
    const message = updated?.closest('article').querySelector('.finder-add-error');
    if (message) {
      message.hidden = false;
      message.textContent = 'The price has changed. Review it before adding.';
    }
    return;
  }
  if (available && store.add(id, size, grind)) {
    rememberCoffeeSelection(product, size, grind);
    bagCount();
    showBag(undefined, `${product.name} added to your cart.`);
    return;
  }
  const message = control.closest('article')?.querySelector('.finder-add-error');
  if (message) {
    message.hidden = false;
    message.textContent = available
      ? 'You can add up to 99 bags of each size and grind.'
      : 'This selection is no longer available. Choose another coffee or change your answers.';
  }
}

function showBag(opener, message) {
  bagMessage = message;
  store.refresh();
  bagCount();
  if (!availability.verified && !cartCheck) cartStock = undefined;
  const { content, actions } = cartView(store, Boolean(retailCheckout), message, cartMethod, cartAvailability());
  showPanel('bag', 'Your cart', content, opener, actions);
  if (!availability.verified && store.selectionCount()) void checkCartStock();
}

function cartAvailability() {
  return availability.verified ? '' : cartStock ?? 'checking';
}

async function checkCartStock() {
  if (cartCheck) return;
  if (cartStock === 'failed') {
    cartStock = 'retrying';
    updateBag('[data-retry-cart-stock]');
  }
  cartCheck = availability.refresh();
  const ok = await cartCheck;
  cartCheck = undefined;
  cartStock = ok ? undefined : 'failed';
  if (ok) refreshStockView();
  else if (dialog.open && dialog.dataset.view === 'bag' && !dialog.classList.contains('is-closing')) syncCart();
}

function updateBag(focusSelector, fallbackSelector = '[data-checkout],[data-keep-shopping]') {
  const offset = body.scrollTop;
  const { content, actions } = cartView(store, Boolean(retailCheckout), bagMessage, cartMethod, cartAvailability());
  body.innerHTML = content;
  setPanelActions(actions);
  body.scrollTop = offset;
  if (focusSelector === undefined) return;
  const selectors = Array.isArray(focusSelector) ? focusSelector : [focusSelector];
  const nextFocus = selectors.map(selector => selector && dialog.querySelector(selector + ':not(:disabled)')).find(Boolean)
    ?? (fallbackSelector && dialog.querySelector(fallbackSelector)) ?? closeButton;
  nextFocus.focus({ preventScroll: true });
}

export function reorderAccountOrder(order, opener, isCurrentAccount) {
  if (dialog.open) return;
  checkDrawerStock(opener, () => {
    if (!isCurrentAccount()) {
      closePanel();
      return;
    }
    const { added, skipped } = store.addMany(order.lines);
    if (!added) {
      showPanel('reorder', 'Order again', `<div class="stock-drawer sc-empty">
        <h3 class="sc-heading" data-panel-focus tabindex="-1">No items added</h3>
        <p>These options are unavailable or would exceed the cart’s limit of 99 per option.</p>
        <a class="sc-button" data-kind="quiet" href="/coffee/">Browse coffees</a>
      </div>`);
      return;
    }
    bagCount();
    const count = `${added} ${added === 1 ? 'item' : 'items'} added from your order at current prices.`;
    showBag(undefined, skipped ? `${count} Some options were unavailable or exceeded the cart limit.` : count);
  }, { force: true });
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
  comparisonBar = document.createElement('div');
  comparisonBar.className = 'shelf-comparison sc-ui sc-panel';
  comparisonBar.dataset.kind = 'inset';
  comparisonBar.hidden = true;
  comparisonBar.innerHTML = `<p role="status"></p><div class="shelf-comparison-actions">
    <button class="sc-button" data-kind="plain" data-size="small" type="button" data-compare-clear hidden>Clear comparison</button>
    <button class="sc-button" data-kind="quiet" data-size="small" type="button" data-compare-open disabled>Compare coffees</button>
  </div>`;
  shelf.before(comparisonBar);
  restoreShelfFilters();
  search.addEventListener('input', () => updateShelfFilters({ query: search.value }));
  stockFilter.addEventListener('change', () => updateShelfFilters({ inStock: stockFilter.checked }));
  shelf.addEventListener('click', event => {
    if (event.target.closest('.product-open')) saveShelfFilters();
  });
  window.addEventListener('popstate', restoreShelfFilters);
  if (!document.documentElement.hasAttribute('data-consumer-canvas')) {
    void Promise.all([import('./coffee-recommendations.js'), import('./coffee-restock.js')]).then(([picks, restock]) => {
      const recommendations = document.querySelector('[data-shop-recommendations]');
      const restockSection = document.querySelector('#coffee-restock');
      if (!recommendations || !restockSection) return;
      const restockPlan = restock.setupCoffeeRestock(restockSection, {
        products, availability, refresh: () => checkStock(true),
        addToCart({ id, size, grind, qty }, product, opener) {
          if (!store.add(id, size, grind, qty)) return false;
          rememberCoffeeSelection(product, size, grind);
          showBag(opener, `${product.name} added at the current price.`);
          return true;
        },
      });
      document.querySelector('[data-restock-jump]').hidden = false;
      function updatePicks() {
        if (availability.known) picks.renderRecommendations(recommendations, products);
        else recommendations.hidden = true;
      }
      renderShopExtras = () => {
        updatePicks();
        restockPlan();
      };
      document.addEventListener('retail-coffee-preferences-updated', updatePicks);
      document.addEventListener('retail-coffee-preferences-cleared', updatePicks);
      window.addEventListener('storage', updatePicks);
      window.addEventListener('pageshow', updatePicks);
      renderShopExtras();
      if (location.hash === '#coffee-restock') restockSection.scrollIntoView();
    });
  }
}

document.addEventListener('click', event => {
  const control = event.target.closest('button,a');
  if (!control || control.disabled || (dialog.classList.contains('is-closing') && dialog.contains(control))) return;
  const action = control.dataset;
  if (action.find !== undefined) showFinder(control);
  else if (action.bag !== undefined) showBag(control);
  else if (action.compareCoffee) toggleComparison(action.compareCoffee);
  else if (action.compareOpen !== undefined) showComparison(control, false);
  else if (action.compareMatches !== undefined) showComparison(control, true);
  else if (action.compareClear !== undefined) {
    selectedCoffees.clear();
    renderComparisonBar();
  }
  else if (action.retryCartStock !== undefined && cartStock === 'failed') void checkCartStock();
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
  else if (action.chooseOptions !== undefined) showProduct(quickView.product.id, control, { fromFinder: quickView.fromFinder, fromShelf: quickView.fromShelf });
  else if (action.finderBack !== undefined) moveFinder(action.finderBack);
  else if (action.finderAdd) addFinderCoffee(action.finderAdd, control);
  else if (action.finderProduct || action.comparisonProduct) saveFinderReturn(event, control);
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
    bagCount(store.remove(action.remove));
    const remaining = store.cart();
    const next = remaining[Math.min(Math.max(0, index), remaining.length - 1)];
    updateBag(next ? `[data-remove="${CSS.escape(next.key)}"]` : null);
  } else if (action.qty) {
    const delta = Number(action.qty);
    if (action.line === undefined) {
      productQty += delta;
      resizeQty(control.closest('.qty'), productQty);
      updateProductPrice(document.querySelector('#product-form'));
    } else {
      bagCount(store.adjustQty(action.line, delta));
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
    const next = form.dataset.step === 'brew' ? 'taste' : 'match';
    if (next === 'match') {
      rememberFinderAnswers(finder);
      clearFinderDraft = false;
    }
    moveFinder(next);
  }
  if (form.id === 'product-form') {
    const stock = dock.querySelector('#add-to-bag').dataset.stock;
    if (stock) {
      if (stock === 'failed') void checkStock(true);
      return;
    }
    const product = currentProduct(form.dataset.id);
    const { size, grind } = form.elements;
    const available = availability.known && product && product.available !== false &&
      Object.hasOwn(product.prices, size.value) && product.grinds.includes(grind.value);
    if (available && store.add(product.id, size.value, grind.value, productQty)) {
      rememberCoffeeSelection(product, size.value, grind.value);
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

document.addEventListener('retail-coffee-preferences-cleared', () => { clearFinderDraft = true; });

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
const displayCatalogue = !retailCheckout && document.body.hasAttribute('data-retail-catalogue-display');
let displayCheck;
async function checkStock(force = false) {
  setQuickViewStock('checking');
  const addButton = productPage?.querySelector('#retail-product-options [type=submit]');
  if (addButton) {
    addButton.setAttribute('aria-disabled', 'true');
    addButton.textContent = 'Checking stock…';
  }
  if (stockSurface && !stockNotice?.isConnected) {
    stockNotice = document.createElement('p');
    stockNotice.className = 'container checkout-note sc-notice';
    stockNotice.dataset.plain = '';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'sc-button';
    retry.dataset.kind = 'plain';
    retry.dataset.size = 'small';
    retry.textContent = 'Try again';
    retry.hidden = true;
    retry.addEventListener('click', () => {
      if (retry.getAttribute('aria-disabled') !== 'true') void checkStock(true);
    });
    stockNotice.append(status, ' ', retry);
    stockSurface.before(stockNotice);
  }
  const status = stockNotice?.querySelector('[role=status]');
  const retry = stockNotice?.querySelector('button');
  if (status) status.textContent = 'Checking coffee availability…';
  retry?.setAttribute('aria-disabled', 'true');
  clearTimeout(displayCheck);
  if (await availability.refresh(force, displayCatalogue)) {
    refreshStockView();
    if (availability.display && status && retry) {
      status.textContent = 'Showing the recently published range. Live prices and availability are temporarily unavailable.';
      retry.hidden = false;
      retry.removeAttribute('aria-disabled');
      displayCheck = setTimeout(() => {
        if (availability.display && document.visibilityState === 'visible') void checkStock(true);
      }, 30_000);
    }
    return availability.verified;
  } else {
    const focused = document.activeElement;
    setQuickViewStock('failed');
    renderProductPage?.();
    if (shelf) {
      shelf.replaceChildren();
      comparisonBar.hidden = true;
      document.querySelector('#shelf-status').textContent = '';
      clearFilters.hidden = true;
    }
    document.querySelectorAll('[data-catalogue-gifts] [data-catalogue-id]').forEach(card => card.remove());
    if (home) document.querySelector('#home-roasting-grid')?.replaceChildren();
    refreshCheckoutCart?.();
    renderShopExtras?.();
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
if (displayCatalogue) {
  document.addEventListener('retail-catalogue-display-expired', () => {
    if (productPage) {
      productPage.replaceChildren();
      productPage.removeAttribute('aria-busy');
    }
    shelf?.replaceChildren();
    if (comparisonBar) comparisonBar.hidden = true;
    document.querySelectorAll('[data-catalogue-gifts] [data-catalogue-id], #home-roasting-grid [data-catalogue-id]').forEach(card => card.remove());
    if (dialog.open && dialog.dataset.view !== 'bag') closePanel();
    if (stockNotice?.isConnected) {
      stockNotice.querySelector('[role=status]').textContent = 'We couldn’t check coffee availability.';
      const retry = stockNotice.querySelector('button');
      retry.hidden = false;
      retry.removeAttribute('aria-disabled');
    }
    syncCart();
  });
  document.addEventListener('visibilitychange', () => {
    if (availability.display && document.visibilityState === 'visible') void checkStock(true);
  });
}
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
  if (dialog.open && dialog.dataset.view === 'bag' && !dialog.classList.contains('is-closing')) {
    const focused = document.activeElement;
    const { line, qty, remove } = focused.dataset;
    const quantity = line && `[data-line="${CSS.escape(line)}"]`;
    const target = quantity ? [`${quantity}[data-qty="${qty}"]`, `${quantity}[data-qty="${-Number(qty)}"]`]
      : remove ? `[data-remove="${CSS.escape(remove)}"]`
      : focused.name === 'cart-method' ? `input[name="cart-method"][value="${CSS.escape(focused.value)}"]`
      : focused.matches('[data-keep-shopping]') ? '[data-keep-shopping]'
      : focused.matches('[data-checkout]') ? ['[data-checkout]', '[data-keep-shopping]'] : null;
    const retryFocused = focused.matches('[data-retry-cart-stock]');
    // Background cart updates should never move the user onto the Checkout action.
    updateBag(retryFocused ? '[data-retry-cart-stock]' : body.contains(focused) || dock.contains(focused) ? target : undefined, null);
    if (!availability.verified && !cartStock && store.selectionCount()) void checkCartStock();
  }
}
window.addEventListener('storage', event => {
  if (event.key === CART_KEY || event.key === null) {
    bagMessage = undefined;
    syncCart();
  }
});
window.addEventListener('pageshow', event => {
  if (event.persisted && !restoreFinderReturn()) {
    bagMessage = undefined;
    if (availability.known && (stockSurface || dialog.open)) {
      void checkStock(true);
      syncCart();
    } else {
      syncCart();
    }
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
