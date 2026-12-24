import { availableGrinds, grindLabel, grindHint, isGrindAvailable } from "./grinds.js";
import { LOCAL_BIKE_DELIVERY, customerDeliveryMethod, isPostalDelivery, isWholesaleDelivery, shippingFor, SHIPPING_PENCE, FREE_SHIPPING_FROM_PENCE } from "./shipping.js";
import { createCoffeeChoices, setupCatalogueSearch } from "./catalogue-ui.js";
import { ACCOUNT_FIELDS, PRIMARY_LOCATION_FIELDS, LOCATION_FIELDS, locationKey, accountDetails, mergeAccountDetails, reconcileAccountAdditions } from "./account-details.js";
// A fresh module URL avoids reusing a cached pre-migration model that imported the price snapshot.
// This is not a ?v= fingerprint: it retains the normal short revalidation period for future model changes.
import { products, setCatalogue, isAvailable, packs, packsFor, sizeFor, lineOrderable, grinds, MAX_QUANTITY, money, weight, productFor, lineKey, unitPrice, validQuantity, sanitiseBasket, addToBasket, totals } from "./order.js?bootstrap=wholesale";

let STORAGE_KEY = null;
let session = null;
let ready = false;
let requestId = null;
// Order again starts on the site the original order went to (when it's still one of the customer's locations).
let reorderSite = null;
let remainingReview = null;
let remainingBasket = null;
let basketReviewRevision = 0, basketReviewRequest = null;
function remainingKey() { return STORAGE_KEY + ".remaining-sites"; }
function sitePlan() {
  try {
    const plan = JSON.parse(localStorage.getItem(remainingKey()) || "null");
    return plan?.source?.identity === session?.me.id && Array.isArray(plan?.remaining) && Array.isArray(plan?.done) ? plan : null;
  } catch { return null; }
}
function storeSitePlan(plan) { localStorage.setItem(remainingKey(), JSON.stringify(plan)); }
function showBasketReviewProblem(message = "") {
  const notice = $("#remaining-sites-problem");
  if (!notice) return;
  notice.textContent = message;
  notice.hidden = !message;
  return notice;
}
function remainingBasketLoss(source, lines) {
  const wanted = source?.payload?.lines;
  if (!Array.isArray(wanted)) return "The saved basket for the remaining sites could not be restored.";
  const same = (before, after) => before && after && lineKey(before) === lineKey(after) && before.quantity === after.quantity;
  if (wanted.length === lines.length && wanted.every((line, index) => same(line, lines[index]))) return "";
  const missing = [...new Set(wanted.flatMap((line, index) => lines.some(item => same(line, item)) ? [] : source.summary?.[index]?.title || []))];
  return missing.length
    ? `No longer available in the saved basket: ${missing.join(", ")}.`
    : "Some items in the saved basket could not be restored.";
}
function siteChoices() {
  return locationsFor().filter(location => !remainingReview || remainingReview.remaining.includes(location.id));
}
let saving = false;
let pendingAttempt = null;
let reviewNeedsRefresh = false;
const $ = (selector) => document.querySelector(selector);
const escape = (value) => String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
let storageAvailable = true;
// Delivery or Roastery collection, chosen in the basket so its totals are right for collectors (no delivery
// charge), carried into the review and remembered on this device after an order (a convenience only).
const METHOD_KEY = "sc.wholesale.deliveryMethod";
let basketMethod = (() => { try { return localStorage.getItem(METHOD_KEY) === "collection" ? "collection" : "dispatch"; } catch { return "dispatch"; } })();
function setBasketMethod(method, remember = false) {
  basketMethod = method === "collection" ? "collection" : "dispatch";
  if (remember) try { localStorage.setItem(METHOD_KEY, basketMethod); } catch {}
}
let basket = [];
let currentFilter = "all";
let currentSort = "catalogue", catalogueLoading = false;
const sortLabels = { catalogue: "Catalogue order", "price-asc": "Price: low to high", "price-desc": "Price: high to low" };
// The bag size the whole catalogue shows (250 g or 1 kg). Price sorting always compares this size, so every coffee is
// ranked on the same bag and a card doesn't jump when one coffee's own size is changed. Remembered on this browser.
// v2: everyone starts again on 1 kg (the default); a customer who switches to 250 g is remembered from then on.
const BAG_SIZE_KEY = "sc.wholesale.bagSize.v2";
let bagSize = (() => { try { const saved = localStorage.getItem(BAG_SIZE_KEY); return Object.hasOwn(packs, saved) ? saved : "kilo"; } catch { return "kilo"; } })();
function refreshBusy(id, busy) {
  const button = $(id);
  button.setAttribute("aria-busy", String(busy));
  button.setAttribute("aria-disabled", String(busy));
}
let orderVisible = false;
let toastTimer;
let history = [];
let repeatOrder = null;
const addedTimers = new Map();
const catalogueSearch = setupCatalogueSearch();
const coffeeChoices = createCoffeeChoices({ allowed: () => ready && !pendingAttempt && !saving && !document.documentElement.hasAttribute('data-sc-session-locked'), locked: () => !ready || document.documentElement.hasAttribute('data-sc-session-locked') });
const photoIndexes = new Map();
// One name for each thing, wherever a customer sees it. The saved values ("New", "Roastery collection") never change.
const COLLECT_LABEL = "Collect from the Roastery";
const deliveryName = (delivery) => delivery === "Roastery collection" ? COLLECT_LABEL : delivery;
// Orders show a short number (WS-F3827F). The full one stays in the order's details, emails and invoices, and Strangers can search by either.
const shortOrder = (id) => String(id).replace(/^(WS|PREVIEW)-([0-9A-F]{6})[0-9A-F]{26}$/i, "$1-$2");
// A saved order keeps the coffee's name from the day it was placed. While that's still the coffee's own name, show it as the shop does.
const coffeeName = (line) => { const product = productFor(line.productId); return product && product.title === line.title ? product.name : line.title; };
// Two date styles: when something happened (22 Dec 2026), and the day something is due (Tuesday 22 December).
const pastDay = (at) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" });
const dueDay = (day) => new Date(day + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).replace(",", "")
  + (day.slice(0, 4) === SC.londonToday().slice(0, 4) ? "" : " " + day.slice(0, 4));
const bagCount = (value) => `${value} ${value === 1 ? "bag" : "bags"}`;
const contactLink = (order) => `<a class="sc-link" href="mailto:sales@strangerscoffee.com${order ? "?subject=" + encodeURIComponent("Order " + shortOrder(order.id)) : ""}">Contact Strangers</a>`;
const canOrder = () => session?.customer?.status !== "On hold";
// Strangers can hide prices from a business (its own shops): then the page shows bags and weights, never money.
const pricesShown = () => session?.showPrices !== false;
// Strangers can give a business free delivery (Admin); the server charges nothing for it either.
const freeDelivery = () => session?.freeDelivery === true;
const accountDelivery = () => customerDeliveryMethod("Delivery", session?.customer?.localBikeDelivery);
const deliveryCharge = (delivery, coffeePence) => freeDelivery() ? 0 : shippingFor(delivery, coffeePence);
const goSignIn = () => location.replace(location.pathname.startsWith("/wholesale/") ? "/wholesale/signin" : "/signin");

// Elevation follows the real scroll position without changing the header's size or focus.
const updateHeaderElevation = () => $(".site-header").toggleAttribute("data-scrolled", window.scrollY > 8);
window.addEventListener("scroll", updateHeaderElevation, { passive: true });
window.addEventListener("pageshow", updateHeaderElevation);
updateHeaderElevation();

let accountViewRevision = 0;
let accountLocations = [], accountDefaultLocation = "primary", editingLocation = null, removingLocation = null, accountSaving = false;
let accountBase = null, accountUnconfirmed = [], accountConflicts = [];
function locationsFor(customer = session?.customer) {
  if (!customer) return [];
  return (customer.locations?.length ? customer.locations : [{ id: "primary", name: customer.business || "Main location", ...Object.fromEntries(PRIMARY_LOCATION_FIELDS.map(key => [key, customer[key] || ""])) }]).map(location => ({ ...location }));
}
function locationSummary(location) {
  return [location?.contact, location?.phone, location?.address, location?.postcode, location?.deliveryNotes].filter(Boolean).join(" · ");
}
function reviewBusiness(business) {
  const customer = !!session.customer, input = $("#review-form").elements.business;
  $("#review-business-block").hidden = !customer;
  $("#review-business").textContent = business || "";
  $("#staff-business-field").hidden = customer;
  input.type = customer ? "hidden" : "text";
  input.value = business || "";
  input.readOnly = customer;
}
// Delivery needs an address: say so before Place order rather than after the server refuses (the owner's report,
// 26 Nov 2026: switching to collection after that refusal left Place order stuck until the basket was reopened).
const lacksDeliveryAddress = location => !String(location.address || "").trim() || !String(location.postcode || "").trim();
function reviewAddressMissing() {
  const form = $("#review-form"), customer = session?.customer;
  if (!customer || form.elements.delivery.value === "collection") return false;
  const location = locationsFor(customer).find(entry => entry.id === form.elements.locationId.value);
  return !!location && lacksDeliveryAddress(location);
}
function reviewSecondaryAddressesMissing() {
  if ($("#review-form").elements.delivery.value === "collection") return [];
  const selected = new Set(moreSites());
  return locationsFor().filter(location => selected.has(location.id) && lacksDeliveryAddress(location));
}
function updateReviewReady() {
  if (pendingAttempt) return;
  const missing = reviewAddressMissing();
  const secondary = reviewSecondaryAddressesMissing().map(location => location.name);
  const note = $("#review-more-address-note");
  $("#review-address-note").hidden = !missing;
  note.hidden = !secondary.length;
  note.textContent = secondary.length ? `Add a delivery address and postcode for ${secondary.join(", ")}, untick ${secondary.length === 1 ? "that site" : "those sites"}, or choose ${COLLECT_LABEL}.` : "";
  if (!missing && !secondary.length && /delivery address and postcode/.test($("#preview-submit-error").textContent)) $("#preview-submit-error").hidden = true;
  if (!saving) $("#submit-preview-order").disabled = reviewNeedsRefresh || missing || secondary.length > 0;
}
function renderReviewLocation() {
  const customer = session.customer, block = $("#review-location-block");
  block.hidden = !customer;
  if (!customer) { $("#delivery-summary").textContent = ""; return; }
  const field = $("#review-form").elements.locationId, locations = locationsFor(customer);
  const selected = locations.find(location => location.id === field.value) || locations.find(location => location.id === customer.defaultLocationId) || locations[0];
  field.value = selected.id;
  $("#review-location-label").textContent = $("#review-form").elements.delivery.value === "collection" ? "Business location" : "Delivery location";
  $("#review-location-name").textContent = selected.name;
  $("#delivery-summary").textContent = locationSummary(selected) || `Add delivery details in Business details, or choose ${COLLECT_LABEL}.`;
  renderMoreSites();
  updateReviewReady();
}
// "Send to more sites": the same bags as a separate order for each ticked location (one order per site).
function moreSites() { return [...document.querySelectorAll('#more-site-choices input:checked')].map(input => input.value); }
function renderMoreSites() {
  const box = $("#review-more-sites"), field = $("#review-form").elements.locationId;
  const others = session.customer && !session.preview && !pendingAttempt ? siteChoices().filter(location => location.id !== field.value) : [];
  const ticked = new Set(moreSites());
  box.hidden = !others.length;
  $("#more-site-choices").innerHTML = others.map(location => `<label class="more-site sc-tick" data-card><input type="checkbox" name="moreSites" value="${escape(location.id)}" ${ticked.has(location.id) ? "checked" : ""}><span><strong>${escape(location.name)}</strong><small class="sc-hint">${escape([location.address, location.postcode].filter(Boolean).join(" · ") || "Delivery address not yet added")}</small></span></label>`).join("");
  updatePlaceButton();
}
function updatePlaceButton() {
  if (pendingAttempt || saving) return;
  const n = moreSites().length + 1;
  $("#submit-preview-order").textContent = session?.preview ? "Save preview order" : n > 1 ? `Place ${n} orders` : "Place order";
  renderReviewDelivery();
  updateReviewReady();
}
function syncPrimaryLocation() {
  const primary = accountLocations.find(location => location.id === "primary"), form = $("#account-form");
  if (primary) for (const key of PRIMARY_LOCATION_FIELDS) primary[key] = form.elements[key].value;
}
function renderAccountLocations() {
  const openingDefault = accountBase?.defaultLocationId;
  const defaultId = accountDefaultLocation || (openingDefault && accountLocations.some(location => location.id === openingDefault) ? openingDefault : "primary");
  $("#account-locations").innerHTML = accountLocations.map(location => {
    const key = locationKey(location), primary = location.id === "primary", currentDefault = location.id === defaultId;
    return `<article class="saved-location sc-panel" data-kind="inset" data-account-location="${escape(key)}"><div class="location-row-heading"><strong>${escape(location.name)}</strong>${currentDefault ? '<span class="location-default sc-status" data-tone="info">Default</span>' : ""}</div><p>${escape([location.address, location.postcode].filter(Boolean).join(" · ") || "Add a delivery address")}</p><div class="location-row-actions"><button class="sc-button" data-kind="plain" type="button" data-location-edit="${escape(key)}">Edit location</button>${!currentDefault && location.id ? `<button class="sc-button" data-kind="plain" type="button" data-location-default="${escape(key)}">Make default</button>` : ""}${!primary ? `<button class="sc-button location-remove" data-kind="plain" type="button" data-location-remove="${escape(key)}">Remove</button>` : ""}</div>${!location.id ? '<p class="location-hint sc-hint">Not saved yet. Choose Save details.</p>' : ""}</article>`;
  }).join("");
  $("#add-location").disabled = accountLocations.length >= 20 || accountSaving;
  $("#location-limit-note").hidden = accountLocations.length < 20;
}
function openLocationEditor(key) {
  if (accountSaving) return;
  syncPrimaryLocation();
  const row = key ? accountLocations.find(location => locationKey(location) === key) : null;
  if (key && !row) return;
  if (!row && accountLocations.length >= 20) { toast("You can save up to 20 locations."); return; }
  editingLocation = row ? locationKey(row) : null;
  $("#location-title").textContent = row ? "Edit location" : "Add location";
  const form = $("#location-form");
  form.reset();
  for (const key of LOCATION_FIELDS) form.elements[key].value = row?.[key] || "";
  $("#location-dialog").showModal();
}

function loadBasket() {
  let stored;
  if (!STORAGE_KEY) return [];
  try { stored = localStorage.getItem(STORAGE_KEY); }
  catch { storageAvailable = false; return []; }
  try { return sanitiseBasket(JSON.parse(stored || "[]")); }
  catch { return []; }
}

function saveBasket() {
  if (!STORAGE_KEY) return;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(basket)); storageAvailable = true; }
  catch { storageAvailable = false; }
}

const basketKeyFor = identity => "strangers.wholesale-preview.v2." + identity;
const basketSnapshot = lines => JSON.stringify(sanitiseBasket(lines).sort((a, b) => lineKey(a).localeCompare(lineKey(b))));
function reconcileStoredBasket() {
  if (!ready || saving || pendingAttempt || $("#review-dialog").open || STORAGE_KEY !== basketKeyFor(session?.me.id)) return;
  let stored;
  try { stored = sanitiseBasket(JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]")); }
  catch { storageAvailable = false; return; }
  if (basketSnapshot(stored) === basketSnapshot(basket)) return;
  basket = stored;
  invalidateBasketReview();
  renderBasket();
}
window.addEventListener("storage", event => {
  // A different tab's pending-key removal is not evidence that this tab's request succeeded.
  try { if (event.storageArea === localStorage && (event.key === STORAGE_KEY || event.key === null)) reconcileStoredBasket(); } catch {}
});
async function reconcileVisibleBasket() {
  if (!ready || saving || document.visibilityState === "hidden") return;
  try { if (await confirmIdentity()) reconcileStoredBasket(); } catch {}
}
document.addEventListener("visibilitychange", reconcileVisibleBasket);
window.addEventListener("focus", reconcileVisibleBasket);
let basketChannel = null;
try {
  if ("BroadcastChannel" in window) {
    basketChannel = new BroadcastChannel("strangers.wholesale.basket");
    basketChannel.addEventListener("message", event => {
      if (event.data?.type === "order-confirmed" && event.data.identity === session?.me.id) reconcileStoredBasket();
    });
  }
} catch {}

function toast(message, { inBar = false } = {}) {
  clearTimeout(toastTimer);
  const element = $("#toast");
  element.textContent = message;
  // The order bar and the button already show what was added: say it to screen readers without covering the coffee.
  element.classList.toggle("in-bar", inBar);
  element.classList.add("visible");
  toastTimer = setTimeout(() => { element.classList.remove("visible"); element.textContent = ""; }, 3500);
}

// Tapping a quantity selects it, so typing a number replaces it. Selected at once (not after a delay, which
// could swallow the first key), and the release of that same tap mustn't move the caret and undo it.
let quantityJustFocused = null;
document.addEventListener("focusin", (event) => {
  if (!event.target.matches?.(".stepper input")) return;
  try { event.target.select(); } catch {}
  quantityJustFocused = event.target;
});
document.addEventListener("mouseup", (event) => { if (event.target === quantityJustFocused) event.preventDefault(); quantityJustFocused = null; });
document.addEventListener("keydown", () => { quantityJustFocused = null; });
const MINUS = '<svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12"/></svg>';
const PLUS = '<svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v12M6 12h12"/></svg>';
function stepper(id, quantity, label, errorId) {
  return `<div class="stepper sc-stepper">
    <button type="button" data-step="-1" data-for="${id}" aria-label="${escape(`Decrease bags of ${label}`)}" ${quantity <= 1 ? "disabled" : ""}>${MINUS}</button>
    <span class="sc-stepper-box"><input id="${id}" type="number" min="1" max="${MAX_QUANTITY}" step="1" inputmode="numeric" enterkeyhint="done" required value="${quantity}" title="Type a number of bags" aria-label="${escape(`Number of bags of ${label}`)}" aria-describedby="${errorId}"></span>
    <button type="button" data-step="1" data-for="${id}" aria-label="${escape(`Increase bags of ${label}`)}" ${quantity >= MAX_QUANTITY ? "disabled" : ""}>${PLUS}</button>
  </div>`;
}

function renderProducts(preserveDrafts) {
  // Reviewing an existing basket refreshes the catalogue, not the unadded choices on its cards.
  const drafts = preserveDrafts ? new Map([...document.querySelectorAll("#products .product-config")].map(form => [
    form.dataset.product, { pack: form.elements.pack.value, grind: form.elements.grind.value, quantity: form.querySelector(".stepper input").value },
  ])) : null;
  coffeeChoices.close();
  for (const timer of addedTimers.values()) clearTimeout(timer);
  addedTimers.clear();
  $("#products").innerHTML = products.map((product, index) => `<article class="product-card sc-panel${product.yours ? " yours" : ""}" data-product="${product.id}" aria-labelledby="name-${product.id}">
    <div class="product-gallery"><div class="product-image"><div class="product-photo">${product.imageUrls.length ? `<img data-product-photo src="${escape(product.imageUrls[Math.min(photoIndexes.get(product.id) || 0, product.imageUrls.length - 1)])}" alt="${escape(product.title)}" width="722" height="511" ${index > 1 ? 'loading="lazy"' : 'fetchpriority="high"'}>` : '<div class="image-placeholder"><svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h12v7a6 6 0 0 1-12 0V7Zm12 1h2a3 3 0 0 1 0 6h-2M3 22h15M8 4V1M12 4V1"/></svg><span>Photo coming soon</span></div>'}</div>${product.badge ? `<span class="product-badge">${escape(product.badge)}</span>` : ""}</div>
    ${product.imageUrls.length > 1 ? `<div class="photo-controls"><button class="sc-button" data-kind="plain" data-size="small" type="button" data-photo-step="-1" aria-label="Previous photo of ${escape(product.name)}">Previous</button><span data-photo-count>${Math.min(photoIndexes.get(product.id) || 0, product.imageUrls.length - 1) + 1} / ${product.imageUrls.length}</span><button class="sc-button" data-kind="plain" data-size="small" type="button" data-photo-step="1" aria-label="Next photo of ${escape(product.name)}">Next</button></div>` : ""}
    </div><div class="product-info">${product.yours ? '<p class="product-yours sc-status" data-tone="info">Your coffee</p>' : product.whiteLabel ? '<p class="product-yours sc-status" data-tone="info">White label</p>' : ""}<div class="product-meta"><p class="product-origin">${escape(product.origin)}</p>${product.inStock ? "" : '<p class="product-stock out sc-status" data-tone="bad">Out of stock</p>'}</div><h3 class="product-name" id="name-${product.id}">${escape(product.name)}</h3>${product.process && product.process !== product.badge ? `<p class="product-process">${escape(product.process)}</p>` : ''}<p class="tasting-notes">${escape(product.notes)}</p></div>
    <form class="product-config" data-product="${product.id}">
      <fieldset class="pack-options${packsFor(product).length === 1 ? " one-size" : ""}" hidden><legend>Bag weight for ${escape(product.name)}</legend>${packsFor(product).map(([id, pack]) => `<input type="radio" name="pack" value="${id}" ${id === sizeFor(product, bagSize) ? "checked" : ""} aria-label="${escape(pack.label)}">`).join("")}</fieldset>
      <div class="variant-fields"><button class="pack-picker" type="button" data-pack-open aria-haspopup="menu" aria-controls="coffee-choice-menu" aria-expanded="false" aria-labelledby="bag-choice-${product.id} name-${product.id}" ${packsFor(product).length === 1 ? 'disabled' : ''}><span id="bag-choice-${product.id}"><small>Bag weight</small> <strong data-pack-label>${escape(packs[sizeFor(product, bagSize)].short)} bag${packsFor(product).length === 1 ? 's only' : ''}</strong></span><svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>
      <div class="grind-field"><select name="grind" hidden aria-label="Grind for ${escape(product.name)}">${availableGrinds(product).map(option => `<option value="${escape(option.id)}">${escape(option.label)}</option>`).join("")}</select><button class="grind-picker" type="button" data-grind-open aria-haspopup="menu" aria-controls="coffee-choice-menu" aria-expanded="false" aria-labelledby="grind-choice-${product.id} name-${product.id}"><span class="grind-current" id="grind-choice-${product.id}"><small>Bean / grind</small> <strong data-grind-label>${escape(availableGrinds(product)[0]?.label || "Unavailable")}</strong><span data-grind-hint hidden>${escape(availableGrinds(product)[0]?.hint || "")}</span></span><svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button></div></div>
      <div class="product-price"><strong data-price>${money(unitPrice(product, sizeFor(product, bagSize)))}</strong><span data-price-unit>per ${escape(packs[sizeFor(product, bagSize)].label)}</span></div>
      <div class="add-row">${stepper(`qty-${product.id}`, 1, product.name, `error-${product.id}`)}<button class="sc-button" type="submit" aria-label="Add ${escape(product.name)} to basket" ${isAvailable(product) ? "" : "disabled"}><span data-add-label>${product.inStock ? 'Add' : 'Out of stock'}</span><span data-add-symbol aria-hidden="true">+</span><svg class="sc-icon" data-add-check viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg></button></div>
      <p class="sc-problem" id="error-${product.id}" hidden role="status">Choose a whole number of bags, from 1 to ${MAX_QUANTITY}.</p>
    </form>
  </article>`).join("");
  if (!drafts?.size) return;
  for (const form of document.querySelectorAll("#products .product-config")) {
    const draft = drafts.get(form.dataset.product);
    if (!draft) continue;
    const product = productFor(form.dataset.product);
    const pack = [...form.querySelectorAll('input[name="pack"]')].find(input => input.value === draft.pack);
    const grind = isGrindAvailable(product, draft.grind);
    if (pack) { pack.checked = true; setPackPrice(form); }
    if (grind) {
      form.elements.grind.value = draft.grind;
      form.querySelector("[data-grind-label]").textContent = grindLabel(product, draft.grind);
      form.querySelector("[data-grind-hint]").textContent = grindHint(product, draft.grind);
    }
    // If a choice is no longer sold, don't carry its quantity to a different variant.
    if (pack && grind && draft.quantity !== "1") {
      const input = form.querySelector(".stepper input");
      input.value = draft.quantity; validateQuantity(input);
    }
  }
}

function sortProducts() {
  const container = $("#products"), focused = document.activeElement;
  const cards = products.map((product, index) => {
    const card = container.querySelector(`article[data-product="${product.id}"]`);
    // A coffee sold only in the other size is compared at the same price per gram.
    const size = sizeFor(product, bagSize), price = unitPrice(product, size);
    return { card, index, yours: product.yours ? 1 : 0, price: Number.isFinite(price) ? price * packs[bagSize].grams / packs[size].grams : Infinity };
  });
  // A business's own white-label coffees always come first.
  if (currentSort !== "catalogue") cards.sort((a, b) => (b.yours - a.yours) || (a.price === b.price ? 0 : currentSort === "price-asc" ? (a.price < b.price ? -1 : 1) : (a.price > b.price ? -1 : 1)) || a.index - b.index);
  for (let i = 0; i < cards.length; i++) if (container.children[i] !== cards[i].card) container.insertBefore(cards[i].card, container.children[i] || null);
  if (focused && container.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
}
function dismissMenuAfterTab(event) {
  if (event.key !== "Tab") return;
  const menu = event.currentTarget;
  // Let the browser move to the next or previous control before closing.
  requestAnimationFrame(() => {
    if (menu.matches(":popover-open") && !menu.contains(document.activeElement)) menu.hidePopover();
  });
}
const sortMenu = $("#sort-menu"), sortButton = $("#sort-coffee");
sortMenu.addEventListener("keydown", dismissMenuAfterTab);
sortMenu.addEventListener("beforetoggle", event => {
  sortButton.setAttribute("aria-expanded", String(event.newState === "open"));
  if (event.newState !== "open") return;
  positionSortMenu();
});
function positionSortMenu() {
  const rect = sortButton.getBoundingClientRect(), width = Math.min(290, innerWidth - 32);
  sortMenu.style.width = width + "px";
  sortMenu.style.left = Math.max(16, Math.min(rect.right - width, innerWidth - width - 16)) + "px";
  sortMenu.style.maxHeight = Math.max(44, innerHeight - 32) + "px";
  const height = sortMenu.offsetHeight || Math.min(210, innerHeight - 32);
  const below = innerHeight - rect.bottom - 16, above = rect.top - 16;
  const opensBelow = below >= height + 8 || below >= above;
  const top = opensBelow ? rect.bottom + 8 : rect.top - height - 8;
  sortMenu.style.top = Math.max(16, Math.min(top, innerHeight - height - 16)) + "px";
  sortMenu.dataset.side = opensBelow ? "below" : "above";
}
sortMenu.addEventListener("toggle", event => {
  if (event.newState === "open") {
    positionSortMenu(); // The open popover now has its actual untransformed height.
    sortMenu.querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
  }
});
sortMenu.addEventListener("click", event => {
  const option = event.target.closest("[data-sort]");
  if (!option || !Object.hasOwn(sortLabels, option.dataset.sort)) return;
  currentSort = option.dataset.sort; $("#sort-label").textContent = sortLabels[currentSort];
  sortButton.setAttribute("aria-label", "Sort coffee: " + sortLabels[currentSort]);
  for (const button of sortMenu.querySelectorAll("[data-sort]")) button.setAttribute("aria-checked", String(button === option));
  if (ready) sortProducts();
  sortMenu.hidePopover(); sortButton.focus({ preventScroll: true });
});
sortMenu.addEventListener("keydown", event => {
  const options = [...sortMenu.querySelectorAll("[data-sort]")], index = options.indexOf(document.activeElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 : event.key === "ArrowDown" ? (index + 1) % options.length : event.key === "ArrowUp" ? (index + options.length - 1) % options.length : null;
  if (next !== null) { event.preventDefault(); options[next].focus(); }
});
function closeSortMenu() { if (sortMenu.matches(":popover-open")) sortMenu.hidePopover(); }
window.addEventListener("resize", () => { if (sortMenu.matches(":popover-open")) positionSortMenu(); });
window.addEventListener("scroll", event => { if (!sortMenu.contains(event.target) && sortMenu.matches(":popover-open")) positionSortMenu(); }, true);
function setPackPrice(form) {
  const pack = form.elements.pack.value, product = productFor(form.dataset.product);
  form.querySelector("[data-price]").textContent = money(unitPrice(product, pack));
  form.querySelector("[data-price-unit]").textContent = `per ${packs[pack].label}`;
  form.querySelector('[data-pack-label]').textContent = `${packs[pack].short} bag${packsFor(product).length === 1 ? 's only' : ''}`;
}
// Shows the chosen size on the switch, or neither when some coffees have been changed to the other size.
function showBagSize() {
  // Coffees sold in only one size don't count: they can't follow the switch.
  const chosen = new Set([...document.querySelectorAll('#products .product-config .pack-options:not(.one-size) input[name="pack"]:checked')].map(input => input.value));
  for (const button of document.querySelectorAll("[data-bag-size]")) {
    const on = button.dataset.bagSize === bagSize && !(chosen.size > 1 || (chosen.size === 1 && !chosen.has(bagSize)));
    button.classList.toggle("selected", on); button.setAttribute("aria-pressed", String(on));
  }
  $("#sort-basis").textContent = `Sort by ${packs[bagSize].label} price`;
}
document.querySelectorAll("[data-bag-size]").forEach(button => button.addEventListener("click", () => {
  if (!Object.hasOwn(packs, button.dataset.bagSize)) return;
  bagSize = button.dataset.bagSize;
  try { localStorage.setItem(BAG_SIZE_KEY, bagSize); } catch {}
  for (const form of document.querySelectorAll("#products .product-config")) {
    const input = form.querySelector(`input[name="pack"][value="${bagSize}"]`);
    if (input && !input.checked) { input.checked = true; setPackPrice(form); }
  }
  showBagSize();
  if (ready) sortProducts();
}));
function filterProducts() {
  if (!ready) return;
  const query = $("#coffee-search").value.trim().toLocaleLowerCase("en-GB");
  let count = 0;
  for (const product of products) {
    const matchesFilter = currentFilter === "all" || product.categories.includes(currentFilter);
    const matchesQuery = `${product.origin} ${product.name} ${product.process} ${product.notes}`.toLocaleLowerCase("en-GB").includes(query);
    const visible = product.active !== false && matchesFilter && matchesQuery;
    $(`article[data-product="${product.id}"]`).hidden = !visible;
    if (visible) count++;
  }
  const countNoun = document.createElement("span");
  countNoun.className = "count-noun";
  countNoun.textContent = count === 1 ? " coffee" : " coffees";
  $("#product-count").replaceChildren(String(count), countNoun);
  $("#no-results").hidden = count !== 0;
  $("#active-filter-bar").hidden = !query && currentFilter === "all";
  const category = currentFilter === "all" ? "All coffee" : document.querySelector(`[data-filter="${currentFilter}"]`).textContent.trim();
  $("#active-filter-summary").textContent = `${category}${query ? ` · “${$("#coffee-search").value.trim()}”` : ""} · ${count} ${count === 1 ? "result" : "results"}`;
  showBagSize();
  sortProducts();
}

function validateQuantity(input) {
  const valid = validQuantity(input.value);
  input.setAttribute("aria-invalid", String(!valid));
  const error = document.getElementById(input.getAttribute("aria-describedby"));
  if (error) error.hidden = valid;
  const stepper = input.closest(".stepper");
  stepper.querySelector('[data-step="-1"]').disabled = valid && Number(input.value) <= 1;
  stepper.querySelector('[data-step="1"]').disabled = valid && Number(input.value) >= MAX_QUANTITY;
  const form = input.closest(".product-config");
  if (form) form.querySelector('[type="submit"]').disabled = !valid || !isAvailable(productFor(form.dataset.product));
  return valid;
}

function renderBasket() {
  const active = document.activeElement;
  const focusedLine = active?.closest("#order-items [data-line]")?.dataset.line;
  $("#order-items").innerHTML = basket.length ? basket.map((line, index) => {
    const product = productFor(line.productId);
    return `<div class="order-item" data-line="${lineKey(line)}">
      ${product.imageUrls?.length ? `<img src="${escape(product.imageUrls[0])}" alt="" width="42" height="48">` : '<span class="basket-photo-placeholder" aria-hidden="true">—</span>'}
      <div><h3>${escape(product.name)}</h3><p class="line-variant">${escape(packs[line.pack].label)} · ${escape(grindLabel(productFor(line.productId), line.grind))}${pricesShown() ? `<br>${money(unitPrice(product, line.pack))} per bag` : ""}${!isAvailable(product) || !lineOrderable(line) ? "<br>Unavailable — remove to continue." : ""}</p>
      <div class="line-actions">${stepper(`line-qty-${index}`, line.quantity, `${product.name}, ${packs[line.pack].label}, ${grindLabel(productFor(line.productId), line.grind)}`, `line-error-${index}`)}${pricesShown() ? `<strong class="line-price">${money(unitPrice(product, line.pack) * line.quantity)}</strong>` : ""}</div>
      <p class="sc-problem" id="line-error-${index}" role="status" hidden>Choose a whole number from 1 to ${MAX_QUANTITY}.</p>
      <button class="remove-button sc-button" data-kind="plain" type="button" data-remove aria-label="Remove ${escape(`${product.name}, ${packs[line.pack].label}, ${grindLabel(productFor(line.productId), line.grind)}`)}">Remove</button></div>
    </div>`;
  }).join("") : `<div class="empty-basket sc-empty"><svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 3h3l3 12h11l3-9H6M9 19a1 1 0 1 0 0 .01M18 19a1 1 0 1 0 0 .01"/></svg><h3 class="sc-heading">Your basket is empty</h3><p>Choose a coffee, bag size and grind, then add it here.</p></div>`;
  renderBasketSummary();
  if (focusedLine) {
    const row = $("#order-items").querySelector(`[data-line="${CSS.escape(focusedLine)}"]`);
    const selector = active.hasAttribute("data-remove") ? "[data-remove]" : active.dataset.step ? `[data-step="${active.dataset.step}"]` : "input";
    const replacement = row?.querySelector(selector);
    (replacement?.disabled ? row.querySelector("input") : replacement || $("#your-order")).focus({ preventScroll: true });
  }
}

function renderBasketSummary() {
  const sum = totals(basket);
  $("#basket-count").textContent = sum.packs;
  $("#basket-count").hidden = !sum.packs;
  $("#order-count").textContent = bagCount(sum.packs);
  $("#order-count").hidden = !sum.packs;
  $(".basket-link").setAttribute("aria-label", `View your basket, ${bagCount(sum.packs)}`);
  $("#order-totals").hidden = !basket.length;
  $("#total-weight").textContent = weight(sum.grams);
  $("#subtotal").textContent = pricesShown() ? money(sum.pence) : "";
  const collecting = basketMethod === "collection";
  for (const input of document.querySelectorAll('input[name="basket-method"]')) input.checked = input.value === basketMethod;
  const method = accountDelivery();
  $('#basket-method input[value="dispatch"] + span').textContent = method;
  const delivery = collecting ? 0 : deliveryCharge(method, sum.pence);
  $("#basket-delivery-label").textContent = collecting ? COLLECT_LABEL : method;
  $("#basket-delivery").textContent = pricesShown() ? delivery ? money(delivery) : "Free" : "";
  $("#basket-estimate").textContent = pricesShown() ? money(sum.pence + delivery) : "";
  $("#delivery-note").textContent = !pricesShown() ? "" : collecting ? "No delivery charge when you collect from the Roastery, 10 Dove Street, Norwich."
    : freeDelivery() ? "Delivery is free for your account."
    : sum.pence >= FREE_SHIPPING_FROM_PENCE ? "Free delivery on orders of £250 or more of coffee."
    : `Delivery is ${money(SHIPPING_PENCE)} including VAT, free on £250 or more of coffee (add ${money(FREE_SHIPPING_FROM_PENCE - sum.pence)} more). Collecting from the Roastery is free.`;
  // The minimum order (6 kg of any coffees and bag sizes) unless Strangers has exempted this business.
  const minimum = minimumGrams(), short = Math.max(0, minimum - sum.grams);
  $("#minimum-note").hidden = !minimum || (basket.length && !short);
  const note = $("#minimum-note"), needsMore = !!(basket.length && short);
  note.className = needsMore ? "minimum-note short sc-notice" : "minimum-note sc-quiet";
  note.toggleAttribute("data-plain", needsMore); note.dataset.tone = needsMore ? "warn" : "plain";
  $("#minimum-note").textContent = !minimum ? "" : !basket.length ? `Minimum order ${weight(minimum)} of coffee: any mix of coffees and bag sizes.` : `Add ${weight(short)} more to reach the ${weight(minimum)} minimum order.`;
  const continuation = sitePlan();
  if (!continuation?.remaining.length || pendingAttempt) showBasketReviewProblem();
  updateReviewOrderButton(continuation, sum.grams);
  $("#leave-remaining-sites").hidden = !!pendingAttempt || !continuation?.remaining.length;
  $("#review-order").textContent = pendingAttempt ? "Check submitted order" : continuation?.remaining.length ? "Review remaining sites" : "Review order";
  lockPendingUi();
  $("#basket-storage-note").textContent = storageAvailable ? "Your basket stays on this browser." : "Basket is temporary: browser storage is unavailable.";
  $("#mobile-packs").textContent = pricesShown() ? `${bagCount(sum.packs)} · ${weight(sum.grams)}` : bagCount(sum.packs);
  $("#mobile-total").textContent = pricesShown() ? money(sum.pence) : weight(sum.grams);
  renderOrderProgress(sum);
  updateMobileBasket();
}

function basketReadyToReview(grams = totals(basket).grams) {
  return canOrder() && basket.length > 0 && grams >= minimumGrams() && !$("#order-items input[aria-invalid='true']")
    && basket.every(line => isAvailable(productFor(line.productId)) && lineOrderable(line));
}
function updateReviewOrderButton(continuation = sitePlan(), grams) {
  $("#review-order").disabled = !!basketReviewRequest || (!pendingAttempt && !continuation?.remaining.length && !basketReadyToReview(grams));
}
function invalidateBasketReview() {
  ++basketReviewRevision;
  if (!basketReviewRequest) return;
  basketReviewRequest.abort();
  basketReviewRequest = null;
  updateReviewOrderButton();
}

// The bar at the bottom of phones and tablets: how far the basket is from the minimum order, then from free delivery.
function orderProgress(sum) {
  const minimum = minimumGrams();
  if (pendingAttempt) return { text: "Your last order is waiting to be confirmed." };
  if (sum.grams < minimum) return { text: `Add ${weight(minimum - sum.grams)} to reach the ${weight(minimum)} minimum`, part: sum.grams / minimum };
  if (!pricesShown() || basketMethod === "collection" || freeDelivery()) return minimum ? { text: "Ready to order", done: true } : null;
  if (sum.pence < FREE_SHIPPING_FROM_PENCE) return { text: `Add ${money(FREE_SHIPPING_FROM_PENCE - sum.pence)} for free delivery`, part: sum.pence / FREE_SHIPPING_FROM_PENCE };
  return { text: "Free delivery", done: true };
}
function renderOrderProgress(sum) {
  const progress = basket.length ? orderProgress(sum) : null, box = $("#mobile-progress");
  box.hidden = !progress;
  if (!progress) return;
  box.classList.toggle("done", !!progress.done);
  $("#mobile-progress-track").hidden = progress.part === undefined;
  $("#mobile-progress-track").value = Math.round((progress.part || 0) * 100);
  $("#mobile-progress-text").textContent = progress.text;
}
function updateMobileBasket() { $("#mobile-basket").hidden = !basket.length || orderVisible; }
function changedBasket() {
  invalidateBasketReview();
  saveBasket();
  renderBasket();
}

$("#products").addEventListener("change", (event) => {
  const form = event.target.closest(".product-config");
  if (!form) return;
  if (event.target.name === "pack") {
    setPackPrice(form);
    showBagSize();
  }
  if (event.target.type === "number") validateQuantity(event.target);
});
$("#products").addEventListener("click", (event) => {
  const button = event.target.closest("[data-photo-step]");
  if (!button) return;
  const card = button.closest("article"), product = productFor(card.dataset.product);
  const length = product?.imageUrls.length || 0;
  if (!length) return;
  const current = Math.min(photoIndexes.get(product.id) || 0, length - 1);
  const next = (current + Number(button.dataset.photoStep) + length) % length;
  photoIndexes.set(product.id, next);
  card.querySelector("[data-product-photo]").src = product.imageUrls[next];
  card.querySelector("[data-photo-count]").textContent = `${next + 1} / ${length}`;
});

function openCoffeeChoice(button) {
  if (!button || !ready || pendingAttempt || saving) return;
  const form = button.closest('.product-config'), product = productFor(form.dataset.product), pack = button.hasAttribute('data-pack-open');
  if (!product) return;
  closeAccountMenu(); closeSortMenu();
  coffeeChoices.open(button, {
    title: `${pack ? 'Bag weight' : 'Bean / grind'} · ${product.name}`,
    selected: form.elements[pack ? 'pack' : 'grind'].value,
    options: pack ? packsFor(product).map(([id, value]) => ({ id, label: value.label, hint: pricesShown() ? `${money(unitPrice(product, id))} per bag` : '' })) : availableGrinds(product),
    onChoose(id) {
      if (pack) {
        const input = [...form.querySelectorAll('input[name="pack"]')].find(input => input.value === id);
        if (!input || !packsFor(product).some(([key]) => key === id)) return;
        input.checked = true; input.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        if (!isGrindAvailable(productFor(product.id), id)) return;
        form.elements.grind.value = id;
        form.querySelector('[data-grind-label]').textContent = grindLabel(product, id);
        form.querySelector('[data-grind-hint]').textContent = grindHint(product, id);
        form.elements.grind.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
  });
}
$('#products').addEventListener('click', event => openCoffeeChoice(event.target.closest('[data-pack-open],[data-grind-open]')));
$('#products').addEventListener('keydown', event => {
  const button = event.target.closest('[data-pack-open],[data-grind-open]');
  if (button && event.key === 'ArrowDown') { event.preventDefault(); openCoffeeChoice(button); }
});

function updateBasketQuantity(input) {
  const wasInvalid = input.getAttribute("aria-invalid") === "true";
  if (!validateQuantity(input)) {
    // An in-flight refresh would replace the input and erase this unfinished edit.
    invalidateBasketReview();
    $("#review-order").disabled = true;
    return;
  }
  const row = input.closest("[data-line]");
  const line = basket.find(item => lineKey(item) === row.dataset.line);
  if (!line) return;
  const quantity = Number(input.value);
  if (line.quantity === quantity && !wasInvalid) return;
  if (line.quantity !== quantity) {
    invalidateBasketReview();
    line.quantity = quantity;
    saveBasket();
    const price = row.querySelector(".line-price");
    if (price) price.textContent = money(unitPrice(productFor(line.productId), line.pack) * quantity);
  }
  // Keep the row attached. Committing a typed number on blur can occur between pressing and releasing a button.
  renderBasketSummary();
}

document.addEventListener("input", (event) => {
  const input = event.target;
  if (!input.matches(".stepper input") || input.matches("[data-standing-line]")) return;
  if (input.closest("#order-items")) updateBasketQuantity(input);
  else validateQuantity(input);
});

document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-step]");
  if (!button) return;
  const input = document.getElementById(button.dataset.for);
  const wasFocused = document.activeElement === button;
  // A standing order's bags go down to 0 (leave that coffee out); everywhere else starts at 1.
  const min = Number(input.min), max = Number(input.max);
  const base = validQuantity(input.value) ? Number(input.value) : min;
  input.value = Math.min(max, Math.max(min, base + Number(button.dataset.step)));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  if (wasFocused && button.disabled) input.focus({ preventScroll: true });
});

$("#products").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.target;
  const product = productFor(form.dataset.product);
  if (!isAvailable(product)) { toast("This coffee is unavailable."); return; }
  const quantity = form.querySelector('input[type="number"]');
  if (!validateQuantity(quantity)) { quantity.focus(); return; }
  const result = addToBasket(basket, { productId: product.id, pack: form.elements.pack.value, grind: form.elements.grind.value }, quantity.value);
  basket = result.basket;
  changedBasket();
  if (!result.added) { toast(`This size and grind already has the maximum of ${MAX_QUANTITY} bags.`); return; }
  const badge = $("#basket-count");
  badge.getAnimations?.().forEach(animation => animation.cancel());
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) badge.animate?.([
    { transform: "scale(1)" }, { transform: "scale(1.14)" }, { transform: "scale(1)" },
  ], { duration: 250, easing: "cubic-bezier(.22,1,.36,1)" });
  const addButton = form.querySelector('[type="submit"]');
  clearTimeout(addedTimers.get(product.id));
  addButton.dataset.added = ''; addButton.querySelector('[data-add-label]').textContent = 'Added';
  addedTimers.set(product.id, setTimeout(() => { addedTimers.delete(product.id); if (addButton.isConnected) { delete addButton.dataset.added; addButton.querySelector('[data-add-label]').textContent = 'Add'; } }, 1400));
  toast(`${bagCount(result.added)} of ${product.name} added${result.added < Number(quantity.value) ? `: the maximum is ${MAX_QUANTITY} for each size and grind` : " to your basket"}.`, { inBar: result.added === Number(quantity.value) });
});

$("#order-items").addEventListener("change", (event) => {
  if (event.target.type === "number") updateBasketQuantity(event.target);
});

$("#order-items").addEventListener("click", (event) => {
  const button = event.target.closest("[data-remove]");
  if (!button) return;
  const key = button.closest("[data-line]").dataset.line;
  const removed = basket.find((line) => lineKey(line) === key);
  basket = basket.filter((line) => lineKey(line) !== key);
  changedBasket();
  toast(`${productFor(removed.productId).name} removed from your basket.`);
  const next = $("#order-items [data-remove]") || (!$("#review-order").disabled && $("#review-order")) || $("#your-order");
  next.focus({ preventScroll: true });
});

document.querySelectorAll("[data-filter]").forEach((button) => button.addEventListener("click", () => {
  currentFilter = button.dataset.filter;
  document.querySelectorAll("[data-filter]").forEach((filter) => {
    const selected = filter === button;
    filter.classList.toggle("selected", selected);
    filter.setAttribute("aria-pressed", String(selected));
  });
  filterProducts();
}));
$("#coffee-search").addEventListener("input", filterProducts);
$("#reset-filters").addEventListener("click", () => {
  $("#coffee-search").value = "";
  $('[data-filter="all"]').click();
  catalogueSearch.open();
});

document.querySelectorAll("[data-basket]").forEach((button) => button.addEventListener("click", () => {
  openBasket();
  $("#your-order").focus({ preventScroll: true });
}));

$("#review-form").addEventListener("change", event => {
  if (event.target.name === "delivery" && !saving && !pendingAttempt) { setBasketMethod(event.target.value); renderReviewLocation(); renderReviewDelivery(); renderBasket(); }
});
$("#basket-method").addEventListener("change", event => {
  if (event.target.name !== "basket-method") return;
  setBasketMethod(event.target.value, true); renderBasket();
});
$("#review-collect-instead").addEventListener("click", () => {
  if (saving || pendingAttempt) return;
  const form = $("#review-form");
  form.elements.delivery.value = "collection";
  setBasketMethod("collection"); renderReviewLocation(); renderReviewDelivery(); renderBasket();
  $("#submit-preview-order").focus({ preventScroll: true });
});
$("#review-location").addEventListener("click", () => {
  if (!session.customer || saving || pendingAttempt) return;
  const selected = $("#review-form").elements.locationId.value;
  $("#location-choices").innerHTML = '<legend class="sc-said">Saved locations</legend>' + siteChoices().map(location => `<label class="sc-tick" data-card><input type="radio" name="location-choice" value="${escape(location.id)}" ${location.id === selected ? "checked" : ""}><span><strong>${escape(location.name)}</strong><small class="sc-hint">${escape([location.address, location.postcode].filter(Boolean).join(" · ") || "Delivery address not yet added")}</small></span></label>`).join("");
  $("#location-choice-dialog").showModal();
});
$("#more-site-choices").addEventListener("change", updatePlaceButton);
$("#location-choice-form").addEventListener("submit", event => {
  event.preventDefault();
  if (!session.customer || saving || pendingAttempt) return;
  const selected = event.target.elements["location-choice"]?.value;
  if (!siteChoices().some(location => location.id === selected)) return;
  $("#review-form").elements.locationId.value = selected;
  renderReviewLocation();
  $("#location-choice-dialog").close();
  $("#review-location").focus({ preventScroll: true });
});

$("#leave-remaining-sites").addEventListener("click", () => {
  if (saving || pendingAttempt || !sitePlan()?.remaining.length) return;
  if (!confirm("Leave the remaining sites unplaced? Orders already received by Strangers will not change.")) return;
  invalidateBasketReview();
  localStorage.removeItem(remainingKey());
  remainingReview = null;
  renderBasket();
});
$("#review-order").addEventListener("click", async event => {
  const reviewButton = event.currentTarget, basketDialog = $("#basket-dialog");
  const basketActive = () => ready && basketDialog.open && !document.querySelector("dialog[open]:not(#basket-dialog)")
    && !document.documentElement.hasAttribute("data-sc-session-locked");
  if (!basketActive() || saving || reviewButton.disabled) return;
  if (pendingAttempt) {
    saving = true;
    reviewButton.disabled = true; reviewButton.textContent = 'Checking order…'; reviewButton.setAttribute('aria-busy', 'true');
    try { await resumeAttempt(); }
    finally {
      saving = false;
      reviewButton.removeAttribute('aria-busy');
      if (ready && pendingAttempt) { reviewButton.disabled = false; reviewButton.textContent = 'Check submitted order'; }
    }
    return;
  }
  const requestedPlan = sitePlan();
  const continuing = !!requestedPlan?.remaining.length;
  if (!continuing && !basketReadyToReview()) return;
  const revision = ++basketReviewRevision, { id: identity, role } = session.me;
  const currentReview = () => revision === basketReviewRevision && basketActive() && !saving && !pendingAttempt
    && session?.me.id === identity && session.me.role === role;
  const focusStartedOnReview = document.activeElement === reviewButton;
  const reportBasketChange = message => {
    const notice = showBasketReviewProblem(message);
    // Disabling Review can release focus. Leave focus alone if the buyer moved to another control.
    const active = document.activeElement;
    if (focusStartedOnReview && (active === reviewButton || active === document.body || active === basketDialog)) notice?.focus();
  };
  showBasketReviewProblem();
  const controller = new AbortController();
  basketReviewRequest = controller;
  updateReviewOrderButton();
  try {
    // The basket visit owns both the catalogue response and any sign-in redirect.
    const fresh = await api("/api/wholesale/catalogue", undefined, undefined, { signal: controller.signal, redirectOnUnauthorized: false });
    if (!currentReview()) return;
    if (fresh.me.id !== identity || fresh.me.role !== role) { location.reload(); return; }
    remainingReview = null;
    const reviewedProducts = continuing ? [] : basket.map(line => productFor(line.productId));
    applyCatalogue(fresh, false);
    const removed = [...new Set(reviewedProducts.filter(product => !productFor(product.id)).map(product => product.name))];
    if (removed.length) {
      const names = new Intl.ListFormat("en-GB").format(removed);
      reportBasketChange(removed.length === 1
        ? `${names} is no longer available. We’ve removed it from your basket.`
        : `${names} are no longer available. We’ve removed them from your basket.`);
      return;
    }
    if (continuing) {
      // The prior receipt's delayed close can reset dialog state during this fetch.
      // Continue only from the same plan and remaining sites that this action requested.
      const current = sitePlan();
      if (current?.id !== requestedPlan.id || current.remaining.length !== requestedPlan.remaining.length ||
          requestedPlan.remaining.some(id => !current.remaining.includes(id))) {
        showBasketReviewProblem("The remaining sites changed during review. Check My orders and review again.");
        return;
      }
      remainingReview = current;
      if (!siteChoices().length) {
        localStorage.removeItem(remainingKey());
        remainingReview = null;
        renderBasket();
        toast("None of the remaining sites are saved on this account. Previously placed orders are unchanged.");
        return;
      }
      const source = remainingReview.source;
      const recovered = sanitiseBasket(source?.payload?.lines);
      // An unavailable coffee must not turn a continuation into a different order.
      // Keep the original plan and the current basket; the customer can retry or explicitly leave the remaining sites.
      const loss = remainingBasketLoss(source, recovered);
      if (loss) {
        const done = current.done.map(item => item?.site).filter(Boolean);
        remainingReview = null;
        renderBasket();
        reportBasketChange(loss + " This review didn’t send any orders. "
          + (done.length ? `Already ordered: ${done.join(", ")}. ` : "")
          + "Existing orders won’t change. Try again, or leave the remaining sites unplaced.");
        return;
      }
      remainingBasket = basket;
      basket = recovered;
    }
    if (!basketReadyToReview()) {
      if (remainingBasket) { basket = remainingBasket; remainingBasket = null; }
      renderBasket();
      toast(remainingReview ? "These bags are no longer available for the remaining sites. Check the catalogue before ordering again." : "Check the updated basket before ordering.");
      return;
    }
  } catch (error) {
    if (!currentReview()) return;
    if (error.status === 401) goSignIn();
    else toast(error.message);
    return;
  } finally {
    if (revision === basketReviewRevision) {
      basketReviewRequest = null;
      updateReviewOrderButton();
    }
  }
  reviewNeedsRefresh = false;
  lockReview(false);
  $("#review-items").innerHTML = basket.map((line) => {
    const product = productFor(line.productId);
    return `<div class="review-line"><div><h3>${escape(product.name)}</h3><p>${line.quantity} × ${escape(packs[line.pack].label)} · ${escape(grindLabel(productFor(line.productId), line.grind))}</p></div>${pricesShown() ? `<strong>${money(unitPrice(product, line.pack) * line.quantity)}</strong>` : ""}</div>`;
  }).join("");
  $("#review-total").textContent = money(totals(basket).pence);
  renderReviewDelivery();
  $("#review-form").reset();
  const reviewForm = $("#review-form");
  reviewForm.elements.delivery.value = remainingReview ? remainingReview.source.payload.delivery === "Roastery collection" ? "collection" : "dispatch" : basketMethod;
  if (remainingReview) {
    reviewForm.elements.reference.value = remainingReview.source.payload.reference || "";
    reviewForm.elements.customerNote.value = remainingReview.source.payload.customerNote || "";
  }
  showStandingRequest(remainingReview?.source.payload.standingRequest);
  renderReviewDelivery();
  reviewBusiness(session.customer?.business || "");
  $("#review-form").elements.locationId.value = remainingReview ? siteChoices()[0].id : reorderSite && locationsFor().some(location => location.id === reorderSite) ? reorderSite : session.customer?.defaultLocationId || "primary";
  $("#more-site-choices").replaceChildren();
  renderReviewLocation();
  if (remainingReview) {
    for (const input of document.querySelectorAll('#more-site-choices input')) input.checked = true;
    updatePlaceButton();
  }
  $("#review-account").hidden = !session.customer;
  $("#review-payment-terms").textContent = session.customer ? `Payment terms: ${session.customer.paymentTerms.label}${session.customer.paymentTerms.note ? " · " + session.customer.paymentTerms.note : ""}` : "";
  requestId = crypto.randomUUID();
  $("#remaining-site-note").textContent = remainingReview?.done.length ? "Already ordered: " + remainingReview.done.map(item => item.site).join(", ") + ". This review only covers the sites still to order." : "";
  $("#remaining-site-note").hidden = !$("#remaining-site-note").textContent;
  $("#preview-submit-error").hidden = true;
  updateReviewReady();
  showReviewStage(false);
  $("#review-dialog").showModal();
  $("#review-dialog").scrollTop = 0;
});

// The review and its confirmation share one window, each with its own title in the bar.
function showReviewStage(complete, title = "Order received") {
  $("#review-content").hidden = complete; $("#preview-complete").hidden = !complete;
  $("#review-title").hidden = complete; $("#complete-title").hidden = !complete;
  $("#complete-title").textContent = title;
  $("#review-dialog").setAttribute("aria-labelledby", complete ? "complete-title" : "review-title");
}
// Persist an uncertain submission before sending it. Every retry uses exactly the same ID and payload.
function pendingKey() { return STORAGE_KEY + ".pending-order"; }
function validAttempt(value) {
  return value?.identity === session?.me.id && /^[a-f0-9-]{36}$/i.test(value.payload?.requestId) && Array.isArray(value.payload.lines) && value.payload.lines.length && Array.isArray(value.summary);
}
function removeOwnAttempt(store, key, attempt) {
  const saved = JSON.parse(store.getItem(key) || "null");
  if (!saved || (saved.identity === attempt?.identity && saved.payload?.requestId === attempt?.payload.requestId)) store.removeItem(key);
}
function saveAttempt(attempt) {
  const previous = pendingAttempt;
  if (attempt) {
    try { localStorage.setItem(pendingKey(), JSON.stringify(attempt)); pendingAttempt = attempt; }
    catch { storageAvailable = false; pendingAttempt = null; return; }
    // A tab keeps its own recovery copy if another tab replaces/removes the shared pending key.
    try { sessionStorage.setItem(pendingKey(), JSON.stringify(attempt)); } catch {}
  } else {
    try { removeOwnAttempt(localStorage, pendingKey(), previous); } catch { storageAvailable = false; }
    try { removeOwnAttempt(sessionStorage, pendingKey(), previous); } catch {}
    pendingAttempt = null;
  }
}
function readAttempt() {
  for (const name of ["sessionStorage", "localStorage"]) try {
    const store = window[name];
    const saved = JSON.parse(store.getItem(pendingKey()) || "null");
    if (!validAttempt(saved)) continue;
    try { sessionStorage.setItem(pendingKey(), JSON.stringify(saved)); } catch {}
    return saved;
  } catch {}
  return null;
}
// Asking for a standing order at checkout (the owner's request, 7 Dec 2026): customers only, never staff previews.
// Strangers approves it in Admin and chooses the dispatch day; until then the order is a one-off.
const standingWanted = (form) => !$("#review-standing").hidden && form.elements.standingRequest.checked;
function showStandingRequest(request) {
  const form = $("#review-form");
  $("#review-standing").hidden = !session?.customer || !!session.preview;
  form.elements.standingRequest.checked = !!request;
  form.elements.standingEvery.value = String(request?.every ?? 2);
  $("#review-standing-every").hidden = !request;
}
$("#review-standing-check").addEventListener("change", (event) => { $("#review-standing-every").hidden = !event.target.checked; });
function lockReview(locked) {
  for (const field of $("#review-form").elements) {
    if (field.tagName === "BUTTON") continue;
    if (field.type === "radio" || field.type === "checkbox" || field.tagName === "SELECT") field.disabled = locked;
    else field.readOnly = locked || (field.name === "business" && !!session.customer);
  }
  $("#review-account").disabled = locked;
  $("#review-location").disabled = locked;
  $("#submit-preview-order").textContent = locked ? "Retry same order" : session?.preview ? "Save preview order" : "Place order";
}
function lockPendingUi() {
  $('#repeat-last-order').disabled = !!pendingAttempt;
  if (!pendingAttempt) return;
  coffeeChoices.close();
  for (const control of document.querySelectorAll('.product-config input,.product-config button,.product-config select,#order-items input,#order-items button')) control.disabled = true;
}
function showReceipt(result) {
  const expected = pendingAttempt && (session.preview ? "PREVIEW-" : "WS-") + pendingAttempt.payload.requestId.replaceAll("-", "").toUpperCase();
  if (pendingAttempt?.identity !== session.me.id || !result?.order || result.order.id !== expected || !Number.isSafeInteger(result.order.pence) || result.order.pence < 0 || !Array.isArray(result.order.lines) || result.preview !== session.preview || result.order.createdBy !== session.me.id) throw new Error("The order response was incomplete. Check the submitted order before trying again.");
  const attempt = pendingAttempt, key = basketKeyFor(attempt.identity);
  if (STORAGE_KEY !== key) throw new Error("Sign in to the account that placed this order to check its receipt.");
  let newerBasketKept = false;
  const plan = sitePlan();
  if (attempt.sitePlanId && plan?.id === attempt.sitePlanId && plan.remaining.includes(attempt.payload.locationId)) {
    const done = [...plan.done, { id: result.order.id, pence: orderTotal(result.order), site: attempt.locationLabel }];
    const remaining = plan.remaining.filter(id => id !== attempt.payload.locationId);
    if (remaining.length) storeSitePlan({ ...plan, done, remaining });
    else localStorage.removeItem(remainingKey());
  }
  try {
    const saved = localStorage.getItem(key);
    if (saved !== null && basketSnapshot(JSON.parse(saved)) !== basketSnapshot(attempt.payload.lines)) newerBasketKept = true;
    else localStorage.removeItem(key);
  } catch {
    storageAvailable = false;
    throw new Error("Your order was received, but this browser could not clear its saved basket. Check the submitted order again to recover the receipt.");
  }
  // Commit the confirmed state before rendering optional receipt details. Never write [] over a newer tab's basket.
  saveAttempt(null);
  basket = remainingBasket || []; remainingBasket = null; remainingReview = null; requestId = null; reviewNeedsRefresh = false; reorderSite = null;
  $("#complete-orders").hidden = true; $("#complete-problem").hidden = true; $("#complete-continue").hidden = true;
  renderBasket(); renderProducts(); filterProducts();
  setRepeatOrder(result.order);
  try { basketChannel?.postMessage({ type: "order-confirmed", identity: attempt.identity, orderId: result.order.id, requestId: attempt.payload.requestId }); } catch {}
  $("#complete-message").textContent = result.preview ? `${shortOrder(result.order.id)} was saved as a staff preview order.` : `Thank you. ${shortOrder(result.order.id)} has been received by Strangers. Follow its progress in My orders.`;
  if (newerBasketKept) $("#complete-message").textContent += " A newer basket from another tab has been kept for your next order.";
  $("#complete-dashboard-link").hidden = session.me.role !== "admin";
  if (session.me.role === "admin") $("#complete-dashboard-link").href = session.links.admin + "#wholesale";
  const total = orderTotal(result.order);
  $("#complete-total-line").hidden = !pricesShown() || total === null;
  $("#complete-total").textContent = total === null ? "" : money(total);
  $("#complete-total-note").textContent = total !== null && result.order.deliveryPence ? `including ${money(result.order.deliveryPence)} delivery` : "";
  $("#complete-note").hidden = !result.order.customerNote && result.order.standingRequest?.status !== "requested";
  $("#complete-note").textContent = [result.order.customerNote ? `Your comments: ${result.order.customerNote}` : "",
    result.order.standingRequest?.status === "requested" ? `You asked for this to repeat ${everyLabel(result.order.standingRequest.every)}. We'll email you once the standing order is set up, with the day it's dispatched.` : ""].filter(Boolean).join(" ");
  $("#complete-location").hidden = !result.order.locationSnapshot;
  $("#complete-location").textContent = result.order.locationSnapshot ? `${isWholesaleDelivery(result.order.delivery) ? "Delivery to" : "Ordered for"}: ${result.order.locationSnapshot.name}` : "";
  $("#complete-payment-terms").textContent = result.order.paymentTerms ? `Payment terms: ${result.order.paymentTerms.label}${result.order.paymentTerms.note ? " · " + result.order.paymentTerms.note : ""}` : "";
  showReviewStage(true, result.preview ? "Preview order saved" : "Order received");
  if (!$("#review-dialog").open) $("#review-dialog").showModal();
  $("#review-dialog").scrollTop = 0;
  $("#preview-complete [data-close]").focus({ preventScroll: true });
  $("#review-form").reset();
}
// Places the same order for each further site, one at a time and each with its own saved attempt, so an
// interrupted submission is recovered exactly like a single order (and the rest can be placed afterwards).
async function placeForSites(source, sites, done) {
  const left = [...sites];
  let problem = "";
  while (left.length) {
    const site = left.shift();
    const current = sitePlan();
    if (!source.sitePlanId || current?.id !== source.sitePlanId) {
      problem = "This saved set of remaining orders changed in another tab. Check My orders before placing anything else.";
      break;
    }
    if (!current.remaining.includes(site)) continue;
    const siteRequestId = current.requestIds?.[site];
    if (!siteRequestId) {
      problem = "The saved site reference is unavailable. No new order was placed for this site.";
      break;
    }
    const location = locationsFor().find(item => item.id === site);
    if (!location) { problem = "A site you ticked is no longer on your account, so it wasn't ordered."; continue; }
    saveAttempt({ identity: session.me.id, payload: { ...source.payload, requestId: siteRequestId, locationId: site }, summary: source.summary,
      deliverySummary: locationSummary(location), locationLabel: location.name, terms: source.terms, more: [...left], sitePlanId: source.sitePlanId });
    if (!pendingAttempt) { problem = `Allow browser storage to place the orders for ${[location.name, ...left.map(id => locationsFor().find(item => item.id === id)?.name)].filter(Boolean).join(", ")}.`; break; }
    try {
      const result = await api("/api/wholesale/orders", pendingAttempt.payload);
      showReceipt(result);
      done.push({ order: result.order, site: location.name });
    } catch (error) {
      if (error.status >= 400 && error.status < 500 && error.status !== 401) { saveAttempt(null); problem = `The order for ${location.name} wasn't placed: ${error.message}${left.length ? " The other sites weren't ordered either." : ""}`; }
      else {
        // The previous site's receipt cleared the basket. Show this site's saved attempt just as a reload would.
        if (pendingAttempt) {
          basket = sanitiseBasket(pendingAttempt.payload.lines);
          renderBasket();
        }
        problem = `We couldn't confirm the order for ${location.name}. Use “Check submitted order” in your basket to check it${left.length ? `; the orders for ${left.map(id => locationsFor().find(item => item.id === id)?.name).filter(Boolean).join(", ")} can be placed after that` : ""}.`;
      }
      break;
    }
  }
  showMultiReceipt(done, problem);
  if (!pendingAttempt) offerRemaining(source);
}
function showMultiReceipt(done, problem) {
  if (done.length > 1) {
    $("#complete-title").textContent = "Orders received";
    $("#complete-message").textContent = `Thank you. ${done.length} orders have been received by Strangers, one for each site. Follow their progress in My orders.`;
    $("#complete-orders").innerHTML = done.map(item => `<li class="sc-row"><strong>${escape(item.site || "Your account")}</strong><span>${escape(shortOrder(item.order.id))}${pricesShown() && orderTotal(item.order) !== null ? ` · ${money(orderTotal(item.order))}` : ""}</span></li>`).join("");
    $("#complete-orders").hidden = false;
    $("#complete-location").hidden = true;
    const totals = done.map(item => orderTotal(item.order));
    const complete = totals.every(total => total !== null);
    $("#complete-total-line").hidden = !pricesShown() || !complete;
    $("#complete-total").textContent = complete ? money(totals.reduce((sum, total) => sum + total, 0)) : "";
    $("#complete-total-note").textContent = "for all sites";
  }
  $("#complete-problem").textContent = problem;
  $("#complete-problem").hidden = !problem;
}
// After recovering an order that was one of several, offer to place the rest (each still checked by the server).
function offerRemaining(attempt) {
  const plan = sitePlan();
  const rest = (plan?.remaining || attempt?.more || []).filter(id => locationsFor().some(location => location.id === id));
  if (!rest.length) return;
  const button = $("#complete-continue");
  button.textContent = `Review the remaining orders for ${rest.map(id => locationsFor().find(location => location.id === id).name).join(", ")}`;
  button.hidden = false;
  button.onclick = () => {
    if (saving || pendingAttempt) return;
    const revision = basketReviewRevision;
    $("#review-dialog").close();
    requestAnimationFrame(() => {
      if (revision === basketReviewRevision) $("#review-order").click();
    });
  };
}
async function confirmedOrderingSession(withLocationDrafts = false) {
  const identity = session?.me.id;
  const current = await api(withLocationDrafts ? "/api/wholesale/session?locationDrafts=1" : "/api/wholesale/session");
  if (!identity || session?.me.id !== identity) return null;
  if (current.me.id !== identity) { location.reload(); return null; }
  return current;
}
async function confirmIdentity() { return !!await confirmedOrderingSession(); }
async function resumeAttempt() {
  const attempt = pendingAttempt;
  const revision = basketReviewRevision;
  const current = () => revision === basketReviewRevision && pendingAttempt === attempt && $("#basket-dialog").open;
  try { if (!await confirmIdentity()) return; } catch (error) { toast(error.message); return; }
  if (!current()) return;
  const id = (session.preview ? "PREVIEW-" : "WS-") + attempt.payload.requestId.replaceAll("-", "").toUpperCase();
  try {
    const result = await api("/api/wholesale/orders/" + id);
    if (!current()) return;
    showReceipt(result);
    if (!attempt.sitePlanId && attempt.more?.length && !sitePlan()?.remaining.length) {
      storeSitePlan({ id: attempt.payload.requestId, source: attempt, remaining: attempt.more, done: [{ id: result.order.id, pence: orderTotal(result.order), site: attempt.locationLabel }],
        requestIds: Object.fromEntries(attempt.more.map(id => [id, crypto.randomUUID()])) });
      renderBasket();
    }
    offerRemaining(attempt); return;
  } catch (error) { if (error.status === 401 || !current()) return; }
  const form = $("#review-form");
  $("#review-items").innerHTML = attempt.summary.map(line => `<div class="review-line"><div><h3>${escape(line.title)}</h3><p>${escape(line.description)}</p></div>${pricesShown() ? `<strong>${money(line.pence)}</strong>` : ""}</div>`).join("");
  $("#review-total").textContent = money(attempt.payload.lines.reduce((sum,line) => sum + line.price * line.quantity, 0));
  form.elements.delivery.value = attempt.payload.delivery === "Roastery collection" ? "collection" : "dispatch";
  renderReviewDelivery(attempt.summary.reduce((sum, line) => sum + line.pence, 0));
  form.elements.reference.value = attempt.payload.reference;
  form.elements.customerNote.value = attempt.payload.customerNote || "";
  showStandingRequest(attempt.payload.standingRequest);
  reviewBusiness(attempt.payload.business);
  form.elements.locationId.value = attempt.payload.locationId || "";
  $("#review-location-block").hidden = !session.customer;
  $("#review-location-name").textContent = attempt.locationLabel || "Saved account location";
  $("#review-more-sites").hidden = true;
  $("#delivery-summary").textContent = attempt.deliverySummary;
  $("#review-payment-terms").textContent = attempt.terms;
  $("#review-account").hidden = !session.customer;
  reviewNeedsRefresh = false;
  $("#submit-preview-order").disabled = false;
  lockReview(true);
  $("#preview-submit-error").textContent = "The previous submission is awaiting confirmation. Retry checks the same order and cannot create a second copy.";
  $("#preview-submit-error").hidden = false;
  showReviewStage(false);
  if (!$("#review-dialog").open) $("#review-dialog").showModal();
}
$("#review-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (saving || reviewNeedsRefresh || !ready || (!basket.length && !pendingAttempt) || (!pendingAttempt && (reviewAddressMissing() || reviewSecondaryAddressesMissing().length))) return;
  if (pendingAttempt) {
    const attempt = pendingAttempt;
    try { if (!await confirmIdentity()) return; } catch (error) { toast(error.message); return; }
    if (pendingAttempt !== attempt || !$("#review-dialog").open) return;
  }
  if (saving) return;
  saving = true;
  const button = $("#submit-preview-order"), form = $("#review-form");
  button.disabled = true;
  $("#preview-submit-error").hidden = true;
  const currentPlan = sitePlan(), site = form.elements.locationId.value;
  const selectedMore = moreSites();
  const starting = !pendingAttempt;
  // The review is frozen while open. A peer tab may have changed the basket
  // or already started this order. Never overwrite its recovery identifier.
  if (starting && !remainingReview) {
    const otherAttempt = readAttempt();
    const saved = storageAvailable && loadBasket();
    if (otherAttempt || (saved && storageAvailable && basketSnapshot(saved) !== basketSnapshot(basket))) {
      saving = false;
      reviewNeedsRefresh = true;
      if (otherAttempt) {
        pendingAttempt = otherAttempt;
        basket = sanitiseBasket(otherAttempt.payload.lines);
        renderBasket();
      }
      $("#preview-submit-error").textContent = otherAttempt
        ? "Another tab started an order. Close this review and choose Check submitted order before ordering again."
        : "Your basket changed in another tab. No order was sent. Close this review and check the updated basket.";
      $("#preview-submit-error").hidden = false;
      return;
    }
  }
  if (starting && (remainingReview
    ? currentPlan?.id !== remainingReview.id || [site, ...selectedMore].some(id => !currentPlan.remaining.includes(id) || !currentPlan.requestIds?.[id])
    : currentPlan?.remaining.length)) {
    saving = false;
    reviewNeedsRefresh = true;
    $("#preview-submit-error").textContent = "This saved set of remaining orders changed in another tab. Close this review and check My orders.";
    $("#preview-submit-error").hidden = false;
    return;
  }
  if (!pendingAttempt) saveAttempt({ identity: session.me.id, payload: {
    requestId: remainingReview ? currentPlan.requestIds[site] : requestId, orderingIdentity: session.me.id, lines: basket.map(line => ({ ...line, price: unitPrice(productFor(line.productId), line.pack) })),
    delivery: form.elements.delivery.value === "collection" ? "Roastery collection" : accountDelivery(),
    reference: form.elements.reference.value, business: form.elements.business.value,
    ...(form.elements.customerNote.value.trim() ? { customerNote: form.elements.customerNote.value.trim() } : {}),
    ...(standingWanted(form) ? { standingRequest: { every: form.elements.standingEvery.value === "month" ? "month" : Number(form.elements.standingEvery.value) } } : {}),
    ...(session.customer ? { customerVersion: session.customer.version, locationId: form.elements.locationId.value } : {}),
  }, summary: basket.map(line => ({ title: productFor(line.productId).name, description: `${line.quantity} × ${packs[line.pack].label} · ${grindLabel(productFor(line.productId), line.grind)}`, pence: unitPrice(productFor(line.productId),line.pack) * line.quantity })),
    deliverySummary: $("#delivery-summary").textContent, locationLabel: session.customer ? $("#review-location-name").textContent : "", terms: $("#review-payment-terms").textContent, sitePlanId: remainingReview?.id || (selectedMore.length ? requestId : null), more: session.customer && !session.preview ? selectedMore : [] });
  if (!pendingAttempt) { saving = false; button.disabled = false; $("#preview-submit-error").textContent = "Allow browser storage before placing an order so an interrupted submission can be recovered safely."; $("#preview-submit-error").hidden = false; return; }
  if (starting && !remainingReview && pendingAttempt.sitePlanId) {
    try { storeSitePlan({ id: pendingAttempt.sitePlanId, source: pendingAttempt, done: [], remaining: [pendingAttempt.payload.locationId, ...pendingAttempt.more], requestIds: Object.fromEntries([[pendingAttempt.payload.locationId, pendingAttempt.payload.requestId], ...pendingAttempt.more.map(id => [id, crypto.randomUUID()])]) }); }
    catch { saveAttempt(null); saving = false; updateReviewReady(); $("#preview-submit-error").textContent = "Browser storage could not save the remaining sites. No order was sent."; $("#preview-submit-error").hidden = false; return; }
  }
  lockReview(true); lockPendingUi();
  setBasketMethod(pendingAttempt.payload.delivery === "Roastery collection" ? "collection" : "dispatch", true);
  try {
    const attempt = pendingAttempt, result = await api("/api/wholesale/orders", attempt.payload);
    showReceipt(result);
    if (attempt.more?.length) await placeForSites(attempt, attempt.more, [{ order: result.order, site: attempt.locationLabel }]);
    else offerRemaining(attempt);
  }
  catch (error) {
    // A validated rejection means nothing was saved. Network/5xx/invalid-response failures remain uncertain.
    // Nothing in the basket changed when only the delivery address was missing: the review stays open to fix it there.
    const addressOnly = error.status === 400 && /delivery address and postcode/.test(error.message || "");
    if (error.status >= 400 && error.status < 500 && error.status !== 401) { saveAttempt(null); reviewNeedsRefresh = !addressOnly; lockReview(false); renderProducts(); filterProducts(); renderBasket(); }
    $("#preview-submit-error").textContent = pendingAttempt ? "We couldn’t confirm this order. Retry the same order, or reopen this page to check its status. Your submission has been kept." : error.message;
    $("#preview-submit-error").hidden = false;
  } finally { saving = false; button.disabled = reviewNeedsRefresh; if (!pendingAttempt) updateReviewReady(); }
});

const dialogBusy = (dialog) => (saving && dialog.id === "review-dialog") || (accountSaving && dialog.id === "account-dialog") ||
  (dialog.id === "standing-dialog" && standing?.busy);
// Closing Business details with unsaved changes asks first: nothing typed is lost by a stray tap.
function requestClose(dialog) {
  if (dialogBusy(dialog)) return;
  if (dialog.id === "account-dialog" && accountChanged()) { $("#account-unsaved-dialog").showModal(); return; }
  dialog.close();
  if (dialog.id === "review-dialog") closeOrderedBasket();
}
// Nothing is left in the basket once an order is placed, so go back to the coffee rather than an empty basket.
function closeOrderedBasket() {
  if ($("#preview-complete").hidden || basket.length || remainingBasket || pendingAttempt || sitePlan()?.remaining.length) return false;
  $("#basket-dialog").close();
  return true;
}
document.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", () => requestClose(button.closest("dialog"))));
document.querySelectorAll("dialog").forEach((dialog) => {
  dialog.addEventListener('beforetoggle', event => {
    accountViewRevision++;
    if (event.newState === 'open') {
      if (dialog.id !== "basket-dialog" && basketReviewRequest) invalidateBasketReview();
      closeAccountMenu(); closeSortMenu(); coffeeChoices.close();
    } else if (dialog.id === "basket-dialog") invalidateBasketReview();
  });
  dialog.addEventListener("cancel", event => {
    if (event.target !== dialog || (!dialogBusy(dialog) && !(dialog.id === "account-dialog" && accountChanged()))) return;
    event.preventDefault();
    requestClose(dialog);
  });
  dialog.addEventListener("click", (event) => { if (event.target === dialog) requestClose(dialog); });
  dialog.addEventListener("close", () => {
    if (dialog.id !== "review-dialog" || dialog.open) return;
    $("#review-form").reset();
    if (remainingBasket && !pendingAttempt) { basket = remainingBasket; remainingBasket = null; renderBasket(); }
    remainingReview = null;
    if (closeOrderedBasket()) return;
    const closingAction = basketReviewRevision;
    requestAnimationFrame(() => {
      if (closingAction !== basketReviewRevision || basketReviewRequest || !$("#basket-dialog").open || document.activeElement?.id === "remaining-sites-problem"
        || document.querySelector('dialog[open]:not(#basket-dialog)')) return;
      reconcileStoredBasket();
      ($("#review-order").disabled ? $("#your-order") : $("#review-order")).focus({ preventScroll: true });
    });
  });
});

$("#complete-my-orders").addEventListener("click", () => {
  $("#review-dialog").close(); $("#basket-dialog").close();
  $("#my-orders").click();
});

async function api(path, body, method, { signal, redirectOnUnauthorized = true, expectedUser } = {}) {
  const headers = body ? { "content-type": "application/json" } : {};
  if (expectedUser) {
    headers["x-expected-ordering-id"] = expectedUser.id;
    headers["x-expected-ordering-role"] = expectedUser.role;
  }
  let response;
  try { response = await fetch(path, { method: method || (body ? "POST" : "GET"), cache: "no-store", credentials: "same-origin", headers, body: body ? JSON.stringify(body) : undefined, signal }); }
  catch { throw new Error("Couldn’t reach the site. Check your connection and try again."); }
  if (response.status === 401 && !path.startsWith("/api/wholesale/auth/")) {
    if (redirectOnUnauthorized) goSignIn();
    throw Object.assign(new Error("Sign in to continue."), { status: 401 });
  }
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message || "Couldn’t save. Try again."), { status: response.status, code: data.code });
  return data;
}
const minimumGrams = () => Number.isSafeInteger(session?.minimumOrderGrams) ? session.minimumOrderGrams : 0;
function showPaymentTerms() {
  $("#account-payment-terms").textContent = session.customer?.paymentTerms.label || "";
  $("#account-payment-note").textContent = session.customer?.paymentTerms.note || "";
}
function renderAccountIdentity() {
  const business = session?.customer?.business || session?.me.name || '';
  const contact = (session?.customer ? session.customer.contact : session?.me.name)?.trim();
  const greeting = session ? (contact ? `Hi, ${contact}` : 'Hi') : '';
  $('#signed-in-name').textContent = business;
  if (business) $('#signed-in-name').title = business;
  else $('#signed-in-name').removeAttribute('title');
  $('#account-greeting').textContent = greeting || 'Account';
  $('#account-menu-greeting').textContent = greeting || 'Hi';
  $('#account-toggle').setAttribute('aria-label', greeting ? `${greeting}. Account menu` : 'Account menu');
}
function applyCatalogue(fresh, initial) {
  session = fresh;
  document.body.classList.toggle("hide-prices", !pricesShown());
  if (!pricesShown() && currentSort !== "catalogue") { currentSort = "catalogue"; sortMenu.querySelectorAll("[data-sort]").forEach(button => button.setAttribute("aria-checked", String(button.dataset.sort === "catalogue"))); }
  setCatalogue(session.products);
  if (initial) {
    STORAGE_KEY = "strangers.wholesale-preview.v2." + session.me.id;
    basket = loadBasket();
    pendingAttempt = readAttempt();
    if (pendingAttempt) basket = sanitiseBasket(pendingAttempt.payload.lines);
  } else { basket = sanitiseBasket(basket); saveBasket(); }
  renderAccountIdentity();
  $("#preview-home").href = session.links.preview;
  $("#admin-wholesale-link").hidden = session.me.role !== "admin";
  if (session.me.role === "admin") $("#admin-wholesale-link").href = session.links.admin + "#wholesale";
  $("#my-account").hidden = !session.customer;
  applyInvoiceSwitch();
  $("#staff-preview-notice").hidden = !session.preview;
  $("#submit-preview-order").textContent = session.preview ? "Save preview order" : "Place order";
  $("#account-hold").hidden = canOrder();
  showPaymentTerms();
  showAnnouncement();
  ready = true;
  renderProducts(!initial); filterProducts(); renderBasket();
  if (pendingAttempt) toast("An order is awaiting confirmation. Choose Check submitted order.");
}
async function start() {
  if (catalogueLoading) return;
  catalogueLoading = true; $("#products").setAttribute("aria-busy", "true");
  $("#retry-catalogue").hidden = true;
  $("#catalogue-status").hidden = false;
  $("#catalogue-status").replaceChildren(SC.skeleton({ kind: "products", rows: 2, label: "Loading your coffee…" }));
  try {
    if (!await SC.startSession({scope:"wholesale",clear:clearOrderingSession})) return;
    applyCatalogue(await api("/api/wholesale/catalogue"), true);
    $("#catalogue-status").hidden = true; SC.reveal($("#products"));
    loadRepeatOrder();
    // The order confirmation email's "See your orders" link (…/#orders) opens My orders once the page is ready.
    if (location.hash === "#orders") { window.history.replaceState(null, "", location.pathname + location.search); document.querySelector("[data-order-history]")?.click(); }
  } catch (error) {
    $("#catalogue-status").textContent = error.message;
    $("#retry-catalogue").hidden = false;
  } finally { catalogueLoading = false; $("#products").setAttribute("aria-busy", "false"); }
}
$("#preview-sign-out").addEventListener("click", async () => {
  accountViewRevision++;
  invalidateBasketReview();
  closeAccountMenu();
  if (session?.me.role !== "wholesale") return SC.signOut();
  // On staging someone can be signed in as staff here too, and would otherwise see this page reload as the staff preview.
  const leave = () => setTimeout(goSignIn);
  if (document.documentElement.dataset.cookiePrefix) window.addEventListener("sc:session-invalid", leave);
  try { await api("/api/wholesale/auth/logout", {}); goSignIn(); }
  catch (error) { window.removeEventListener("sc:session-invalid", leave); toast(error.message); }
});
$("#retry-catalogue").addEventListener("click", start);
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  // Shared session verification shields the restored page before proving its owner. Keep its
  // dialog open: reloading here races the guard's sign-in navigation after a session expires.
  document.querySelectorAll("dialog[open]:not(#sc-session-shield)").forEach(dialog => dialog.close());
  closeSortMenu(); closeAccountMenu();
});

// Start the form from the saved business: on opening, and again after a location has been saved.
function fillAccountForm() {
  showPaymentTerms();
  for (const key of ACCOUNT_FIELDS) $("#account-form").elements[key].value = session.customer[key] || "";
  $("#account-business").textContent = session.customer.business;
  accountLocations = locationsFor();
  accountDefaultLocation = session.customer.defaultLocationId || "primary";
  accountBase = accountDetails(session.customer, accountLocations, accountDefaultLocation);
  accountUnconfirmed = [];
  renderAccountConflicts([]);
  $("#account-error").hidden = true;
}
function accountDraft() {
  syncPrimaryLocation();
  const form = $("#account-form");
  return accountDetails(Object.fromEntries(ACCOUNT_FIELDS.map(key => [key, form.elements[key].value])), accountLocations, accountDefaultLocation);
}
const accountChanged = () => !!accountBase && !!session?.customer && JSON.stringify(accountDraft()) !== JSON.stringify(accountBase);
function showAccountNote(saved = "") {
  $("#account-save-note").textContent = saved || "Save your contact and address changes here.";
  $("#account-save-note").classList.toggle("saved", !!saved);
}
// Adding, changing, removing or choosing the default location saves at once (with anything else already changed here).
let locationSave = null;
function saveLocations(message, focus) {
  renderAccountLocations();
  showAccountNote();
  let started = false;
  locationSave = { message, focus, started: () => { started = true; } };
  $("#account-form").requestSubmit($("#save-account"));
  locationSave = null;
  if (started) return;
  $("#account-error").textContent = "Your locations aren’t saved yet. Correct the marked box, then choose Save details.";
  $("#account-error").hidden = false;
}
$("#account-unsaved-save").addEventListener("click", () => {
  $("#account-unsaved-dialog").close();
  $("#account-form").requestSubmit($("#save-account"));
});
$("#account-unsaved-discard").addEventListener("click", () => {
  $("#account-unsaved-dialog").close();
  if (!accountSaving) $("#account-dialog").close();
});
async function openAccount() {
  closeAccountMenu();
  const revision = ++accountViewRevision, identity = session?.me.id;
  // A delayed profile read only belongs to this opening, not later views or their drafts.
  const currentView = () => revision === accountViewRevision && session?.me.id === identity
    && !document.documentElement.hasAttribute("data-sc-session-locked");
  try {
    const current = await api("/api/wholesale/session");
    if (!currentView()) return;
    if (current.me.id !== identity) { location.reload(); return; }
    session.customer = current.customer;
    renderAccountIdentity();
    if (!session.customer) return;
    fillAccountForm();
    renderAccountLocations();
    showAccountNote();
    clearAccountPasswords();
    $("#account-dialog").showModal();
    $("#account-body").scrollTop = 0;
  } catch (error) { if (currentView()) toast(error.message); }
}
$("#add-location").addEventListener("click", () => openLocationEditor(null));
$("#account-form").addEventListener("input", event => {
  showAccountNote();
  if (!PRIMARY_LOCATION_FIELDS.includes(event.target.name)) return;
  syncPrimaryLocation();
  // Preserve location action buttons while a field loses focus during a click.
  const primary = accountLocations.find(location => location.id === "primary");
  const summary = document.querySelector('[data-account-location="primary"] > p');
  if (primary && summary) summary.textContent = [primary.address, primary.postcode].filter(Boolean).join(" · ") || "Add a delivery address";
});
$("#account-locations").addEventListener("click", event => {
  if (accountSaving) return;
  const button = event.target.closest("button"), key = button?.dataset.locationEdit || button?.dataset.locationRemove || button?.dataset.locationDefault;
  const location = key && accountLocations.find(row => locationKey(row) === key);
  if (!location) return;
  if (button.dataset.locationEdit) { openLocationEditor(key); return; }
  if (button.dataset.locationDefault && location.id) { accountDefaultLocation = location.id; saveLocations(`${location.name} is now your default location.`, `[data-location-edit="${location.id}"]`); return; }
  if (button.dataset.locationRemove && location.id !== "primary") {
    removingLocation = key;
    $("#location-remove-summary").textContent = `Remove ${location.name} from your saved locations?`;
    $("#location-remove-dialog").showModal();
  }
});
$("#location-form").addEventListener("submit", event => {
  event.preventDefault();
  if (accountSaving || !$("#account-dialog").open || !event.target.reportValidity()) return;
  const fields = Object.fromEntries(LOCATION_FIELDS.map(key => [key, event.target.elements[key].value.trim()]));
  const current = editingLocation && accountLocations.find(location => locationKey(location) === editingLocation);
  if (editingLocation && !current) return;
  if (current) {
    Object.assign(current, fields);
    if (current.id === "primary") for (const key of PRIMARY_LOCATION_FIELDS) $("#account-form").elements[key].value = current[key];
  } else {
    if (accountLocations.length >= 20) return;
    accountLocations.push({ ...fields, draftKey: "draft-" + crypto.randomUUID() });
  }
  $("#location-dialog").close();
  saveLocations(`${fields.name} saved.`, current?.id ? `[data-location-edit="${current.id}"]` : "#add-location");
});
$("#confirm-location-remove").addEventListener("click", () => {
  if (accountSaving || !$("#account-dialog").open) return;
  const location = accountLocations.find(row => locationKey(row) === removingLocation);
  if (!location || location.id === "primary") return;
  accountLocations = accountLocations.filter(row => locationKey(row) !== removingLocation);
  if (location.id === accountDefaultLocation) accountDefaultLocation = null;
  removingLocation = null;
  $("#location-remove-dialog").close();
  saveLocations(`${location.name} removed.`, "#add-location");
});
$("#my-account").addEventListener("click", openAccount);
$("#review-account").addEventListener("click", () => { if (saving || pendingAttempt) return; $("#review-dialog").close(); openAccount(); });
function renderAccountConflicts(conflicts) {
  accountConflicts = conflicts;
  $("#account-conflicts").hidden = !conflicts.length;
  $("#account-conflict-choices").innerHTML = conflicts.map((conflict, index) => `<fieldset>
    <legend class="sc-label">${escape(conflict.label)}</legend>
    <label class="sc-tick" data-card><input type="radio" name="account-conflict-${index}" value="saved" ${conflict.choice === "saved" ? "checked" : ""}><span><strong>Use saved value</strong><small class="sc-hint">${escape(conflict.saved)}</small></span></label>
    <label class="sc-tick" data-card><input type="radio" name="account-conflict-${index}" value="draft" ${conflict.choice === "draft" ? "checked" : ""}><span><strong>Use my edit</strong><small class="sc-hint">${escape(conflict.draft)}</small></span></label>
  </fieldset>`).join("");
}
function readAccountConflictChoices() {
  return new Map(accountConflicts.map(({ key, signature }, index) => [key, {
    signature, value: $(`#account-conflict-choices [name="account-conflict-${index}"]:checked`)?.value,
  }]));
}
$("#account-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target, dialog = $("#account-dialog"), save = $("#save-account");
  if (accountSaving || !dialog.open || !accountBase || !session?.customer || !form.reportValidity()) return;
  const { me: { id: identity }, customer: { id: customerId } } = session;
  const revision = accountViewRevision, base = accountBase;
  const sameView = () => dialog.open && revision === accountViewRevision && session?.me.id === identity && session.customer?.id === customerId;
  const currentView = () => sameView() && !document.documentElement.hasAttribute("data-sc-session-locked");
  if (!currentView()) return;
  const staying = locationSave;
  staying?.started();
  const draft = accountDraft();
  const choices = readAccountConflictChoices();
  let focus = dialog.contains(document.activeElement) ? document.activeElement : save;
  let locationsChanged = false;
  accountSaving = true;
  const controls = [...dialog.querySelectorAll("button,input,textarea,select")].filter(control => !control.disabled);
  controls.forEach(control => { control.disabled = true; });
  save.setAttribute("aria-busy", "true");
  $("#account-error").hidden = true;
  try {
    for (let retry = 0; retry < 2; retry++) {
      const current = await confirmedOrderingSession(accountUnconfirmed.some(attempt => attempt.additions.length));
      if (!current || !currentView()) return;
      if (current.customer?.id !== customerId) { location.reload(); return; }
      const latest = current.customer;
      const saved = accountDetails(latest, locationsFor(latest), latest.defaultLocationId || "primary");
      const { uncertain, remapped } = reconcileAccountAdditions(base, draft, { version: latest.version, details: saved, locationDrafts: current.locationDrafts }, accountUnconfirmed);
      if (remapped) {
        accountLocations = draft.locations.map(location => ({ ...location }));
        accountDefaultLocation = draft.defaultLocationId;
        locationsChanged = true;
      }
      const uncertainFields = new Set(accountUnconfirmed.filter(attempt => attempt.version < latest.version).flatMap(attempt => attempt.fields));
      const { changes, conflicts, submittedFields, additions, locationCount } = mergeAccountDetails(base, draft, saved, choices, uncertain, uncertainFields);
      if (conflicts.some(conflict => !conflict.choice)) {
        renderAccountConflicts(conflicts);
        focus = $("#account-conflicts-title");
        return;
      }
      if (locationCount > 20) throw new Error("Keep at most 20 locations. Remove a location from your draft to save the rest.");

      let customer = latest;
      // A disconnected request can still commit. A version-only save lets the worker order it with this retry.
      const unconfirmedAtVersion = accountUnconfirmed.some(attempt => attempt.version === latest.version);
      if (Object.keys(changes).length || unconfirmedAtVersion) {
        const payload = { ...changes, ifVersion: latest.version, orderingIdentity: identity };
        const submitted = additions.map(location => ({ ...location, receiptKey: crypto.randomUUID() }));
        if (submitted.length) {
          const keys = new Map(submitted.map(({ draftKey, receiptKey }) => [draftKey, receiptKey]));
          payload.locations = changes.locations.map(location => location.id ? location : { ...location, draftKey: keys.get(location.draftKey) });
        }
        try {
          const result = await api("/api/wholesale/account", payload, "PUT");
          customer = result.customer;
        } catch (error) {
          if (error.status === 409 && error.code === "conflict") {
            if (!currentView()) return;
            if (!retry) continue;
            throw new Error("Business details changed again. Your edits are still here. Try Save details again.");
          }
          if ((!error.status || error.status >= 500) && sameView()) {
            accountUnconfirmed.push({ version: latest.version, additions: submitted, fields: submittedFields });
          }
          throw error;
        }
      }
      if (!currentView()) return;
      accountUnconfirmed = [];
      session.customer = customer;
      showPaymentTerms();
      renderAccountIdentity();
      if (staying) {
        fillAccountForm();
        showAccountNote(staying.message);
        locationsChanged = true;
        focus = null;
        return;
      }
      dialog.close(); toast("Business details saved.");
      return;
    }
  } catch (error) {
    if (currentView()) { $("#account-error").textContent = error.message; $("#account-error").hidden = false; }
  } finally {
    accountSaving = false;
    controls.forEach(control => { if (control.isConnected) control.disabled = false; });
    save.removeAttribute("aria-busy");
    if (currentView()) {
      if (locationsChanged) renderAccountLocations();
      // The saved locations have been drawn again, so find the control afresh.
      if (!focus) focus = $(staying.focus) || $("#add-location");
      if (focus.isConnected) focus.focus({ preventScroll: focus.id !== "account-conflicts-title" });
    }
  }
});
const accountPasswordForm = $("#account-password-form");
function clearAccountPasswords() {
  accountPasswordForm.reset();
  accountPasswordForm.closest("details").open = false;
  $("#password-error").hidden = true;
}
$("#account-dialog").addEventListener("close", () => {
  if (!$("#account-dialog").open) clearAccountPasswords();
});
window.addEventListener("pagehide", clearAccountPasswords);
accountPasswordForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target, button = form.querySelector('[type="submit"]');
  if (button.disabled || accountSaving || !$("#account-dialog").open || !session?.customer) return;
  const revision = accountViewRevision, identity = session.me.id;
  const current = () => revision === accountViewRevision && session?.me.id === identity && $("#account-dialog").open;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  $("#password-error").hidden = true;
  try {
    if (form.elements.newPassword.value !== form.elements.confirmPassword.value) throw new Error("The new passwords do not match.");
    const result = await api("/api/wholesale/auth/change-password", { username: session.me.username, password: form.elements.password.value, newPassword: form.elements.newPassword.value });
    if (result?.ok !== true) throw new Error("We couldn’t confirm your password change.");
    if (current()) form.reset();
    if (session?.me.id === identity) toast("Password changed. Your other sessions have been signed out.");
  } catch (error) {
    if (current()) { $("#password-error").textContent = error.message; $("#password-error").hidden = false; }
  } finally { button.disabled = false; button.removeAttribute("aria-busy"); }
});

let reorderPlan = null;
let reorderHistoryOrderId = null;
let reordering = false;
// Set by Strangers in Admin: the day the order is due to go out, its standing order schedule, and whether its bags were
// changed after it was placed (the lines shown are the current ones).
function historySchedule(order) {
  const parts = [];
  if (typeof order.dispatchDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(order.dispatchDate)) parts.push(`Dispatch day: ${dueDay(order.dispatchDate)}`);
  const every = order.standing?.every;
  if ([1, 2, 4, "month"].includes(every)) parts.push(`Standing order, ${every === "month" ? "every month" : every === 1 ? "every week" : `every ${every} weeks`}`);
  const once = Array.isArray(order.repeatLines) && order.repeatLines.length ? " This delivery only: the next one goes back to your usual bags." : "";
  const amended = Number.isSafeInteger(order.amendedAt) ? `<p class="history-amended sc-notice" data-plain>${order.amendedByCustomer ? "You changed the bags" : "Updated by Strangers"} on ${pastDay(order.amendedAt)}. The bags below are the updated order.${once}</p>` : "";
  const request = order.standingRequest, valid = request && !order.standing && [1, 2, 4, "month"].includes(request.every);
  const asked = !valid ? "" : request.status === "declined" ? `You asked for this to repeat ${everyLabel(request.every)}. It hasn't been set up as a standing order. ${contactLink(order)} if you'd like a regular order.`
    : request.status === "requested" ? `You asked for this to repeat ${everyLabel(request.every)}. Strangers will confirm the standing order and its dispatch day.` : "";
  return (parts.length ? `<p class="history-schedule">${parts.join(" · ")}</p>` : "") + (asked ? `<p class="history-standing-request">${asked}</p>` : "") + amended;
}
const everyLabel = (every) => every === "month" ? "every month" : every === 1 ? "every week" : `every ${every} weeks`;
// Each status keeps the shared colour for its kind; its words always say which it is.
const STATE_TONES = { New: "info", Preparing: "warn", "Returned to sender": "bad", Cancelled: "bad" };
const stateTone = status => STATE_TONES[status] || "ok";
function historyStatus(order) {
  const states = ["New", "Preparing", "Ready", "Dispatched"];
  const collection = order.delivery === "Roastery collection";
  const progress = order.deliveryProgress;
  const hasProgress = order.status === "Dispatched" && session?.customer && !order.preview && isPostalDelivery(order.delivery) &&
    Number.isSafeInteger(progress?.total) && Number.isSafeInteger(progress.delivered) && progress.delivered > 0 && progress.delivered <= progress.total;
  const delivered = hasProgress && progress.delivered === progress.total;
  if (delivered) states.push("Delivered");
  const current = states.indexOf(delivered ? "Delivered" : order.status);
  // Staff use Dispatched to record a completed handover, including roastery pickup.
  const statusLabel = step => step === "New" ? "Received" : collection && step === "Ready" ? "Ready to collect" :
    collection && step === "Dispatched" ? "Collected" : step;
  const descriptions = {
    New: "We have your order.", Preparing: "Your coffee is being prepared.",
    Ready: collection ? "Collect your order from the Roastery, 10 Dove Street, Norwich." : order.delivery === LOCAL_BIKE_DELIVERY ? "Packed and ready for the bike courier." : "Ready for dispatch.",
    Dispatched: collection ? "Your order was collected from the Roastery." : hasProgress ? `${progress.delivered} of ${progress.total} boxes delivered` : order.delivery === LOCAL_BIKE_DELIVERY ? "Handed to the local bike courier." : "Marked dispatched by Strangers.",
    Cancelled: "This order was cancelled.",
  };
  const returned = order.status === "Dispatched" && order.deliveryIssue === "returned" && session?.customer && !order.preview && isPostalDelivery(order.delivery);
  const status = returned ? "Returned to sender" : delivered ? "Delivered" : Object.hasOwn(descriptions, order.status) ? order.status : "Status unavailable";
  const description = returned ? `Royal Mail has returned your parcel. ${contactLink(order)} for help with your order.` : delivered ? "Delivery confirmed by Royal Mail." : descriptions[status] || `${contactLink(order)} for an update.`;
  const badge = `<span class="order-state sc-status status-${status.toLowerCase().replaceAll(" ", "-")}" data-tone="${stateTone(status)}">${escape(statusLabel(status))}</span>`;
  if (status === "Cancelled" && order.skipped) return `<span class="order-state sc-status status-cancelled" data-tone="bad">Skipped</span><p class="history-cancelled sc-notice" data-tone="bad" data-plain>${order.skipped.customer ? "You skipped this delivery." : "Strangers skipped this delivery."} ${hasStandingFollowUp(order) ? "A follow-up order was created. Check its current status in My orders." : "Your next delivery isn’t confirmed yet."}</p>`;
  if (status === "Cancelled") return `${badge}<p class="history-cancelled sc-notice" data-tone="bad" data-plain>This order was cancelled.${order.invoice ? ` Cancelling an order doesn’t automatically cancel its invoice or issue a refund. ${contactLink(order)} if you need help with your balance.` : " No further preparation updates are expected."}</p>`;
  return `<div class="history-status">${badge}<p>${description}</p></div>${current >= 0 ? `<ol class="history-progress" aria-label="Order progress">${states.map((step, i) => {
    // The last stage has nothing after it: reaching it finishes the order.
    const done = i < current || (i === current && i === states.length - 1);
    return `<li ${done ? 'class="done"' : ""} ${i === current ? 'aria-current="step"' : ""}><span class="progress-marker" aria-hidden="true">${done ? "✓" : i + 1}</span><span>${escape(statusLabel(step))}<span class="sc-said">${done ? ", completed" : i === current ? ", current stage" : ", not reached"}</span></span></li>`;
  }).join("")}</ol>` : ""}`;
}
function historyTrackingUrl(order, link = order.trackingUrl) {
  if (!session?.customer || order.preview || order.status !== "Dispatched" || !isPostalDelivery(order.delivery)) return "";
  const value = typeof link === "string" ? link.trim() : "";
  if (!value || value.length > 2000 || !/^https?:\/\//i.test(value) || /[\u0000-\u001f\u007f]/.test(value)) return "";
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}
function historyParcelTracking(order) {
  const boxes = order.deliveryParcels;
  if (!session?.customer || order.preview || order.status !== "Dispatched" || !isPostalDelivery(order.delivery) ||
      !Array.isArray(boxes) || boxes.length < 2) return "";
  const delivered = boxes.filter(box => box.status === "delivered").length;
  const heading = !order.deliveryProgress && delivered > 0 && delivered < boxes.length ? `${delivered} of ${boxes.length} boxes delivered` : `Your ${boxes.length} boxes`;
  const statuses = { handed_over: "Handed to Royal Mail", awaiting_scan: "Awaiting first carrier scan", in_transit: "In transit", exception: "Check delivery with Royal Mail",
    returned: "Returned to sender", delivered: "Delivered", unknown: "Tracking update unavailable" };
  const rows = boxes.map(box => {
    const tracking = historyTrackingUrl(order, box.trackingUrl ?? "");
    const label = `Box ${box.number} of ${boxes.length}`;
    const status = Object.hasOwn(statuses, box.status) ? statuses[box.status] : statuses.unknown;
    return `<li><div><strong>${escape(label)}</strong><small>${status}</small>${tracking && box.trackingNumber ? `<span class="history-reference">${escape(box.trackingNumber)}</span>` : ""}</div>${tracking
      ? `<a class="sc-button" data-kind="quiet" href="${escape(tracking)}" target="_blank" rel="noopener noreferrer" aria-label="Track ${escape(label.toLowerCase())} (opens in a new tab)">Track box</a>` : ""}</li>`;
  }).join("");
  return `<section class="history-parcels" aria-label="Parcel tracking"><h4>${heading}</h4><ul>${rows}</ul></section>`;
}
// The delivery line in the review: worked out exactly as the server will charge it (shipping.js).
function renderReviewDelivery(coffeePence = totals(basket).pence) {
  const method = pendingAttempt && isWholesaleDelivery(pendingAttempt.payload.delivery) ? pendingAttempt.payload.delivery : accountDelivery();
  $('#review-form input[value="dispatch"] + span').textContent = method;
  const delivery = $("#review-form").elements.delivery.value === "collection" ? "Roastery collection" : method;
  const charge = deliveryCharge(delivery, coffeePence);
  $("#review-delivery-label").textContent = deliveryName(delivery);
  $("#review-delivery").textContent = charge ? money(charge) : "Free";
  $("#review-grand").textContent = money(coffeePence + charge);
  const count = pendingAttempt ? 1 : moreSites().length + 1;
  $("#review-grand-label").textContent = count > 1 ? "Total per site" : "Order total";
  $("#review-all-sites").hidden = count < 2 || !pricesShown();
  $("#review-all-sites-label").textContent = count > 1 ? `Total for ${count} sites` : "";
  $("#review-all-sites-total").textContent = count > 1 && pricesShown() ? money((coffeePence + charge) * count) : "";
  // The bar that stays in view beside Place order.
  $("#review-bar-label").textContent = !pricesShown() ? bagCount(totals(basket).packs * count) : count > 1 ? `Total for ${count} sites` : "Order total";
  $("#review-bar-total").textContent = pricesShown() ? money((coffeePence + charge) * count) : weight(totals(basket).grams * count);
  $("#review-delivery-note").textContent = !pricesShown() ? "" : !isWholesaleDelivery(delivery) ? "No delivery charge when you collect from the Roastery."
    : freeDelivery() ? "Delivery is free for your account."
    : charge ? `Delivery is ${money(SHIPPING_PENCE)} including VAT. Orders of ${money(FREE_SHIPPING_FROM_PENCE)} or more of coffee are delivered free: add ${money(FREE_SHIPPING_FROM_PENCE - coffeePence)} more.`
    : `Free delivery on orders of ${money(FREE_SHIPPING_FROM_PENCE)} or more of coffee.`;
}
const orderTotal = (order) => Number.isSafeInteger(order.totalPence) ? order.totalPence : null;
function historyCard(order, expanded) {
  const snapshot = order.locationSnapshot || order.customerSnapshot;
  const locationName = order.locationSnapshot?.name;
  const isDelivery = isWholesaleDelivery(order.delivery);
  const deliveryLabel = order.delivery === LOCAL_BIKE_DELIVERY ? LOCAL_BIKE_DELIVERY : isDelivery ? "Delivery" : COLLECT_LABEL;
  const parcels = historyParcelTracking(order);
  const trackingUrl = parcels ? "" : historyTrackingUrl(order);
  const deliveryReason = order.deliveryPence ? "Including VAT"
    : !isDelivery ? "No delivery charge"
    : order.freeDelivery ? "Free delivery for this account"
    : `Free on orders of ${money(FREE_SHIPPING_FROM_PENCE)} or more`;
  return `<article class="history-card sc-panel" data-kind="inset" data-history-order="${escape(order.id)}"><div class="history-card-head"><h3>${pastDay(order.createdAt)}</h3>${pricesShown() && orderTotal(order) !== null ? `<strong>${money(orderTotal(order))}</strong>` : ""}</div><p class="history-summary">${escape(shortOrder(order.id))} · ${bagCount(order.packs)} · ${escape(deliveryName(order.delivery))}${locationName ? " · " + escape(locationName) : ""}</p>${order.reference ? `<p class="history-summary">Reference: ${escape(order.reference)}</p>` : ""}${historySchedule(order)}${historyStatus(order)}${order.standingIssue ? `<p class="standing-hint">Your next standing delivery needs a check from Strangers. ${contactLink(order)} before expecting it.</p>` : ""}
    ${parcels}
    ${trackingUrl && order.trackingNumbers?.length === 1 ? `<p class="history-reference">Tracking number <strong>${escape(order.trackingNumbers[0])}</strong></p>` : ""}
    ${trackingUrl ? `<a class="sc-button history-tracking" data-kind="quiet" data-order-tracking="${escape(order.id)}" href="${escape(trackingUrl)}" target="_blank" rel="noopener noreferrer">Track delivery <svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 18 18 6M6 6h12v12"/></svg><span class="sc-said">(opens in a new tab)</span></a>` : ""}
    <details class="history-details sc-fold" ${expanded.has(order.id) ? "open" : ""}><summary>Order details · ${bagCount(order.packs)}</summary><p class="history-id">${escape(order.id)}</p><ul class="history-lines">${order.lines.map(line => `<li><span>${line.quantity} × ${escape(coffeeName(line))}</span><small>${escape(line.packLabel)} · ${escape(line.grindLabel)}</small>${pricesShown() ? `<strong>${money(line.price * line.quantity)}</strong>` : ""}</li>`).join("")}${Number.isSafeInteger(order.deliveryPence) && pricesShown() ? `<li><span>${deliveryLabel}</span><small>${deliveryReason}</small><strong>${order.deliveryPence ? money(order.deliveryPence) : "Free"}</strong></li>` : ""}</ul>${order.customerNote ? `<p class="history-address"><b>Your comments</b><br>${escape(order.customerNote)}</p>` : ""}${locationName ? `<p class="history-address"><b>Location at order</b><br>${escape(locationName)}</p>` : ""}${snapshot?.address && isDelivery ? `<p class="history-address"><b>Delivery address at order</b><br>${escape(snapshot.address)}<br>${escape(snapshot.postcode || "")}</p>` : ""}${order.deliveryNotes ? `<p class="history-address">${escape(order.deliveryNotes)}</p>` : ""}${order.paymentTerms ? `<p class="payment-terms sc-panel" data-kind="inset">Payment terms: ${escape(order.paymentTerms.label)}${order.paymentTerms.note ? `<br>${escape(order.paymentTerms.note)}` : ""}</p>` : ""}</details>
    ${standingChangeable(order) ? `<div class="standing-actions"><button class="sc-button" type="button" data-standing-change="${escape(order.id)}">Change bags</button><button class="sc-button" data-kind="quiet" type="button" data-standing-skip="${escape(order.id)}">Skip this delivery</button></div><p class="standing-hint">You can change or skip this delivery until it's dispatched.</p><p class="sc-problem standing-reload-error" role="status" hidden></p>` : ""}
    <button class="sc-button history-reorder" data-kind="quiet" type="button" data-reorder="${escape(order.id)}" ${pendingAttempt ? "disabled" : ""}>Order again</button></article>`;
}
function renderOrderHistory() {
  const list = $("#order-history");
  // Read disclosures and focus when the response arrives, not when the request starts.
  const expanded = new Set([...list.querySelectorAll("[data-history-order]:has(details[open])")].map(card => card.dataset.historyOrder));
  const active = document.activeElement;
  const card = list.contains(active) ? active.closest("[data-history-order]") : null;
  const selector = card && ["summary", "[data-reorder]", "[data-standing-change]", "[data-standing-skip]", "[data-order-tracking]", ".history-parcels a"].find(value => active.matches(value));
  const scroller = $("#orders-body");
  const oldTop = selector ? active.getBoundingClientRect().top : null;

  list.innerHTML = history.length ? history.map(order => historyCard(order, expanded)).join("") : '<div class="history-empty sc-panel sc-empty" data-kind="inset"><h3 class="sc-heading">No orders yet</h3><p>Your orders will appear here once you place one. You can then track progress or order again.</p></div>';
  if (!selector) return;
  const updated = list.querySelector(`[data-history-order="${CSS.escape(card.dataset.historyOrder)}"]`);
  const action = selector === ".history-parcels a"
    ? [...(updated?.querySelectorAll(selector) || [])].find(link => link.href === active.href && link.getAttribute("aria-label") === active.getAttribute("aria-label"))
    : updated?.querySelector(selector);
  const next = action && !action.disabled ? action : updated?.querySelector("summary");
  if (next) {
    next.focus({ preventScroll: true });
    scroller.scrollTop += next.getBoundingClientRect().top - oldTop;
  } else {
    scroller.focus({ preventScroll: true });
  }
}
// Keep the place a buyer chose while loading. If they stayed on the paging button,
// continue at the first appended record, even when another page is available.
function finishHistoryPage(more, cursor, list, previousCount) {
  if (document.activeElement === more) {
    const next = previousCount === null ? null : list.children[previousCount]?.querySelector("summary");
    if (next) next.focus();
    else if (!cursor) $("#orders-body").focus({ preventScroll: true });
  }
  more.hidden = !cursor;
}
let historyCursor = null;
let historyTotal = 0;
let historyPages = 0;
const ordersDialog = $("#orders-dialog");
let ordersVisit = null;
let historyViewRevision = 0;
let standingWriteRevision = 0;
function showHistoryCount() {
  $("#history-count").textContent = historyTotal ? `Showing ${history.length} of ${historyTotal} ${historyTotal === 1 ? "order" : "orders"}` : "";
}
function setHistoryLoading(visit, busy) {
  visit.loadingHistory = busy;
  $("#order-history").setAttribute("aria-busy", String(busy));
  refreshBusy("#refresh-orders", busy);
  // Keep the paging button available as a keyboard anchor while the request is pending.
  if (busy) $("#history-more").setAttribute("aria-disabled", "true");
  else $("#history-more").removeAttribute("aria-disabled");
}
function endOrdersVisit() {
  historyViewRevision++;
  const visit = ordersVisit;
  if (!visit) return;
  ordersVisit = null;
  visit.controller.abort();
  if (visit.loadingHistory) setHistoryLoading(visit, false);
  if (invoiceLoading) setInvoiceLoading(false);
  refreshBusy("#refresh-upcoming", false);
}
const currentOrdersVisit = visit => !!visit && ordersVisit === visit && ordersDialog.open;
// Only the visit that issued a read can act on an expired-session response.
const readOrdersVisit = (visit, path, expectedUser) => api(path, undefined, undefined, { signal: visit.controller.signal, redirectOnUnauthorized: false, expectedUser });
ordersDialog.addEventListener("beforetoggle", event => {
  if (event.newState === "closed") endOrdersVisit();
});
ordersDialog.addEventListener("close", () => {
  // This event can arrive after a new visit has started.
  if (!ordersDialog.open && ordersVisit) endOrdersVisit();
});
window.addEventListener("pagehide", endOrdersVisit);
async function loadOrders({ append = false, refresh = false } = {}) {
  const visit = ordersVisit;
  if (!currentOrdersVisit(visit) || visit.loadingHistory || !ready) return;
  historyViewRevision++;
  setHistoryLoading(visit, true);
  const identity = session.me.id, customerId = session.customer?.id ?? null;
  const writeRevision = standingWriteRevision;
  const ownsRead = () => currentOrdersVisit(visit) &&
    session?.me.id === identity && (session.customer?.id ?? null) === customerId;
  // Acknowledged standing changes supersede pending reads in the same visit.
  const current = () => ownsRead() && writeRevision === standingWriteRevision;
  const confirmOwner = async () => {
    const account = await readOrdersVisit(visit, "/api/wholesale/session");
    if (!current()) return false;
    if (account.me.id === identity && (account.customer?.id ?? null) === customerId) return true;
    location.reload();
    return false;
  };
  const keepLoaded = refresh && history.length > 0;
  if (!append && !keepLoaded) { history = []; historyCursor = null; historyTotal = 0; historyPages = 0; $("#order-history").replaceChildren(SC.skeleton({ label: "Loading your orders…" })); $("#history-more").hidden = true; }
  $("#history-count").textContent = append ? "Loading earlier orders…" : keepLoaded ? "Refreshing orders…" : "Loading orders…";
  const more = $("#history-more");
  try {
    if (!await confirmOwner() || !current()) return;
    const pageLimit = refresh ? Math.max(historyPages, 1) : 1;
    const updated = new Map((append ? history : []).map(order => [order.id, order]));
    const visited = new Set();
    let cursor = append ? historyCursor : null;
    let pages = 0, result;
    // Follow the refreshed cursors back to the loaded depth before replacing visible orders.
    do {
      visited.add(cursor);
      result = await readOrdersVisit(visit, "/api/wholesale/orders" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
      if (!current()) return;
      // A staff preview belongs to its creator and may be linked to a business.
      if (customerId !== null && result.orders.some(order => order.customerId !== undefined && order.customerId !== customerId)) {
        location.reload();
        return;
      }
      for (const order of result.orders) updated.set(order.id, order);
      cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : null;
      if (visited.has(cursor)) cursor = null;
      pages++;
    } while (cursor && pages < pageLimit);
    if (pages > 1 && (!await confirmOwner() || !current())) return;
    const loadedCount = history.length;
    history = [...updated.values()];
    historyCursor = cursor;
    historyPages = append ? historyPages + pages : pages;
    historyTotal = Number.isSafeInteger(result.count) ? result.count : history.length;
    renderOrderHistory();
    showHistoryCount();
    finishHistoryPage(more, historyCursor, $("#order-history"), append ? loadedCount : null);
  } catch (error) {
    if (!current()) return;
    if (error.status === 401) { goSignIn(); return; }
    if (!append && !keepLoaded) $("#order-history").textContent = error.message;
    $("#history-count").textContent = append ? "Couldn’t load earlier orders. Try again." : keepLoaded ? "Refresh unavailable. Showing the last loaded orders." : "";
  } finally {
    if (currentOrdersVisit(visit)) {
      if (ownsRead() && writeRevision !== standingWriteRevision) showHistoryCount();
      setHistoryLoading(visit, false);
    }
  }
}
// Admin can switch invoices off for customers: then My orders has no Invoices tab, balance note or invoice loading.
let invoiceAccessRevision = 0;
const invoicesShown = () => !!session?.customer && pricesShown() && session.invoices === true;
const upcomingShown = () => session?.me.role === "wholesale" && !!session.customer;
function renderDeliveryCalendar({ events, through, today, capped, laterOrders }) {
  const dates = new Map();
  for (const order of events) {
    if (!dates.has(order.date)) dates.set(order.date, []);
    dates.get(order.date).push(order);
  }
  const list = $("#upcoming-calendar");
  list.innerHTML = [...dates].map(([date, orders]) => `<section class="delivery-day">
    <h3>${date ? `<time datetime="${escape(date)}">${dueDay(date)}</time>` : "Awaiting a date"}</h3>
    <ul class="sc-rows">${orders.map(order => `<li class="sc-row${order.projected ? " delivery-projected" : ""}">
      <span><strong>${order.projected ? "Standing order" : escape(order.reference === order.id ? shortOrder(order.id) : order.reference)}</strong>
        <small>${escape([order.branch, order.method && deliveryName(order.method)].filter(Boolean).join(" · "))}</small></span>
      <span class="delivery-state">${order.projected ? "Projected" : !date ? "Received" : date < today ? "Awaiting dispatch or collection" : "Confirmed"}</span>
    </li>`).join("")}</ul></section>`).join("");
  if (!events.length) list.innerHTML = '<div class="history-empty sc-panel sc-empty" data-kind="inset"><h3 class="sc-heading">No upcoming deliveries</h3><p>Open orders and confirmed dates will appear here.</p></div>';
  $("#upcoming-status").textContent = `${capped ? "Showing the first 200 open orders. Projections are unavailable for this list." : "Up to " + dueDay(through) + "."}${laterOrders && !capped ? ` ${laterOrders} confirmed ${laterOrders === 1 ? "order is" : "orders are"} scheduled after this period.` : ""}`;
}
async function loadUpcoming(visit = ordersVisit) {
  if (!currentOrdersVisit(visit) || visit.loadingUpcoming || !upcomingShown()) return;
  const identity = session.me.id, customerId = session.customer.id, writeRevision = standingWriteRevision;
  const current = () => currentOrdersVisit(visit) && session?.me.id === identity && session.customer?.id === customerId;
  visit.loadingUpcoming = true;
  refreshBusy("#refresh-upcoming", true);
  $("#upcoming-status").textContent = "Checking upcoming deliveries…";
  try {
    const result = await readOrdersVisit(visit, "/api/wholesale/orders/upcoming", session.me);
    if (!current() || writeRevision !== standingWriteRevision) return;
    if (result.customerId !== customerId) { location.reload(); return; }
    renderDeliveryCalendar(result);
    visit.upcomingRevision = writeRevision;
  } catch (error) {
    if (!current()) return;
    if (error.status === 401) { goSignIn(); return; }
    if (error.status === 409) { location.reload(); return; }
    $("#upcoming-status").textContent = visit.upcomingRevision === undefined
      ? "Upcoming deliveries couldn’t be loaded. Use Refresh upcoming deliveries to try again."
      : "Refresh unavailable. Showing the last loaded schedule.";
  } finally {
    if (current()) {
      visit.loadingUpcoming = false;
      refreshBusy("#refresh-upcoming", false);
      if (writeRevision !== standingWriteRevision && !$("#upcoming-panel").hidden) void loadUpcoming(visit);
    }
  }
}
function applyInvoiceSwitch() {
  const shown = invoicesShown();
  const focusHidden = !shown && $("#orders-dialog").open &&
    document.activeElement.closest("#invoices-panel, #history-invoices, #history-invoice-note");
  $("#history-invoices").hidden = !shown;
  $("#history-upcoming").hidden = !upcomingShown();
  document.querySelector(".history-sections").hidden = !shown && !upcomingShown();
  if (!shown) {
    invoiceAccessRevision++;
    showInvoiceAdjustments(false);
    customerInvoices = []; invoiceCursor = null; invoiceTotal = 0; invoicePages = 0;
    for (const id of ["#customer-invoices-list", "#customer-invoice-summary", "#invoice-count", "#history-invoice-note"]) $(id).replaceChildren();
    $("#history-invoice-note").hidden = true;
    $("#invoice-more").hidden = true;
    setInvoiceLoading(false);
    if (!$("#invoices-panel").hidden) showHistorySection("orders");
    if (focusHidden) $("#orders-body").focus({ preventScroll: true });
  }
}
async function refreshInvoiceSwitch(retrying = false) {
  const visit = ordersVisit;
  if (!currentOrdersVisit(visit) || !session?.customer) return;
  const notice = $("#invoice-access-notice"), button = $("#retry-invoice-access"), message = $("#invoice-access-message");
  if (retrying && (notice.hidden || button.getAttribute("aria-disabled") === "true")) return;
  if (!retrying) notice.hidden = true;
  else message.textContent = "Checking invoice availability…";
  button.setAttribute("aria-disabled", "true");
  // A new opening needs its own visibility check before exposing financial history.
  const identity = session.me.id, customerId = session.customer.id;
  session.invoices = false; applyInvoiceSwitch();
  const revision = invoiceAccessRevision;
  const currentCheck = () => currentOrdersVisit(visit) && revision === invoiceAccessRevision &&
    session?.me.id === identity && session.customer?.id === customerId;
  let allowed = false;
  try {
    const current = await readOrdersVisit(visit, "/api/wholesale/session");
    if (!currentCheck()) return;
    if (current.me.id !== identity || current.customer?.id !== customerId) { location.reload(); return; }
    if (typeof current.invoices !== "boolean") throw new Error("Missing invoice visibility");
    allowed = current.invoices && current.showPrices !== false;
  } catch (error) {
    if (!currentCheck()) return;
    if (error.status === 401) { goSignIn(); return; }
    if (error.status !== 403) {
      notice.hidden = false;
      message.textContent = "Invoice availability couldn’t be checked.";
      button.removeAttribute("aria-disabled");
      return;
    }
  }
  session.invoices = allowed; applyInvoiceSwitch();
  if (document.activeElement === button) {
    (invoicesShown() ? $("#history-invoices") : $("#orders-body")).focus({ preventScroll: true });
  }
  notice.hidden = true;
  if (invoicesShown()) loadInvoices();
}
$("#retry-invoice-access").addEventListener("click", () => refreshInvoiceSwitch(true));
function showHistorySection(section) {
  historyViewRevision++;
  const invoices = section === "invoices" && invoicesShown();
  const upcoming = section === "upcoming" && upcomingShown();
  $("#orders-panel").hidden = invoices || upcoming; $("#invoices-panel").hidden = !invoices;
  $("#upcoming-panel").hidden = !upcoming;
  $("#history-orders").setAttribute("aria-pressed", String(!invoices && !upcoming));
  $("#history-invoices").setAttribute("aria-pressed", String(invoices));
  $("#history-upcoming").setAttribute("aria-pressed", String(upcoming));
  if (upcoming && ordersVisit?.upcomingRevision !== standingWriteRevision) void loadUpcoming();
  $("#orders-body").scrollTop = 0;
}
document.querySelectorAll("#my-orders,[data-order-history]").forEach(button => button.addEventListener("click", () => {
  if (!ready || ordersDialog.open) return;
  if (ordersVisit) endOrdersVisit();
  $("#upcoming-calendar").replaceChildren(); $("#upcoming-status").textContent = "";
  closeAccountMenu(); showHistorySection("orders"); $("#standing-result").hidden = true; ordersDialog.showModal();
  ordersVisit = { controller: new AbortController(), loadingHistory: false };
  loadOrders();
  if (session.customer) refreshInvoiceSwitch();
}));
$("#history-orders").addEventListener("click", () => showHistorySection("orders"));
$("#history-upcoming").addEventListener("click", () => showHistorySection("upcoming"));
$("#refresh-upcoming").addEventListener("click", () => loadUpcoming());
$("#history-invoices").addEventListener("click", () => showHistorySection("invoices"));
$("#history-invoice-note").addEventListener("click", () => { showHistorySection("invoices"); $("#history-invoices").focus({ preventScroll: true }); });
$("#refresh-orders").addEventListener("click", () => loadOrders({ refresh: true }));
$("#history-more").addEventListener("click", () => { if (historyCursor) loadOrders({ append: true }); });
function buildReorderPlan(order) {
  let next = sanitiseBasket(basket);
  const additions = [], skipped = [];
  for (const line of order.lines) {
    const product = productFor(line.productId);
    if (!lineOrderable(line)) { skipped.push({ title: coffeeName(line), quantity: line.quantity, reason: !Object.hasOwn(packs, line.pack) ? `${line.packLabel || "this size"}s are no longer sold` : !packsFor(productFor(line.productId)).some(([id]) => id === line.pack) ? `now sold in ${packs[packsFor(productFor(line.productId))[0][0]].label}s only` : "grind no longer offered" }); continue; }
    if (!isAvailable(product)) { skipped.push({ title: coffeeName(line), quantity: line.quantity, reason: product?.active === false || !product ? "no longer offered" : "out of stock" }); continue; }
    const result = addToBasket(next, line, line.quantity);
    next = result.basket;
    if (result.added) additions.push({ productId: line.productId, pack: line.pack, grind: line.grind, quantity: result.added, title: product.name, price: unitPrice(product, line.pack) });
    if (result.added < line.quantity) skipped.push({ title: coffeeName(line), quantity: line.quantity - result.added, reason: `basket limit of ${MAX_QUANTITY} bags for this size and grind` });
  }
  const added = totals(additions), combined = totals(next), existing = totals(basket);
  const signature = JSON.stringify({ identity: session.me.id, additions, skipped, next, combined });
  return { order, identity: session.me.id, additions, skipped, next, added, combined, existing, signature };
}
function renderReorderPlan(plan) {
  reorderPlan = plan;
  $("#reorder-summary").textContent = pricesShown() ? `${bagCount(plan.added.packs)} available to add · ${money(plan.added.pence)} at current prices.` : `${bagCount(plan.added.packs)} available to add.`;
  $("#reorder-items").innerHTML = plan.additions.map(line => `<div class="review-line"><div><h3>${escape(line.title)}</h3><p>${line.quantity} × ${escape(packs[line.pack].label)} · ${escape(grindLabel(productFor(line.productId), line.grind))}</p></div>${pricesShown() ? `<strong>${money(line.price * line.quantity)}</strong>` : ""}</div>`).join("");
  $("#reorder-skipped").hidden = !plan.skipped.length;
  $("#reorder-skipped-items").innerHTML = plan.skipped.map(line => `<li>${bagCount(line.quantity)} of ${escape(line.title)} — ${escape(line.reason)}.</li>`).join("");
  $("#reorder-existing").textContent = plan.existing.packs ? `Your current ${bagCount(plan.existing.packs)} will stay in the basket. Matching sizes and grinds merge. After adding: ${bagCount(plan.combined.packs)}${pricesShown() ? ` · ${money(plan.combined.pence)} coffee subtotal` : ""}.` : `You can review your basket before you order.${pricesShown() ? ` Coffee subtotal: ${money(plan.added.pence)}.` : ""} Nothing is ordered yet.`;
  $("#confirm-reorder").textContent = plan.added.packs ? `Add ${bagCount(plan.added.packs)} to basket` : "No available bags to add";
  $("#confirm-reorder").disabled = !plan.added.packs;
  $("#reorder-error").hidden = true;
}
async function reviewReorder(order, button) {
  if (!order || !button || !ready || reordering) return;
  if (pendingAttempt) { toast("Check your submitted order before ordering again."); return; }
  // A delayed catalogue response must not reopen a repeat review after the
  // customer closed My orders, chose a different section or refreshed the list.
  const historyView = button.hasAttribute("data-reorder") ? historyViewRevision : null;
  const stillReviewing = () => historyView === null ||
    (historyView === historyViewRevision && button.isConnected && $("#orders-dialog").open && !$("#orders-panel").hidden);
  reordering = true; button.disabled = true;
  try {
    const [fresh, original] = await Promise.all([
      api("/api/wholesale/catalogue"),
      Array.isArray(order.lines) ? order : api('/api/wholesale/orders/' + encodeURIComponent(order.id)).then(result => result.order),
    ]);
    if (!ready || pendingAttempt || !stillReviewing()) return;
    if (fresh.me.id !== session.me.id) { location.reload(); return; }
    if (!Array.isArray(original?.lines) || original.id !== order.id) throw new Error('Couldn’t load this order. Try again.');
    if (!Array.isArray(order.lines) && original.status === 'Cancelled') {
      setRepeatOrder(null); void loadRepeatOrder();
      toast('This order was cancelled. Choose another order from My orders.');
      return;
    }
    applyCatalogue(fresh, false);
    renderReorderPlan(buildReorderPlan(original));
    reorderHistoryOrderId = historyView === null ? null : original.id;
    $("#reorder-dialog").showModal();
  } catch (error) {
    if (!stillReviewing()) return;
    if (error.status === 404 && !Array.isArray(order.lines)) { setRepeatOrder(null); void loadRepeatOrder(); }
    toast(error.message);
  }
  finally { reordering = false; if (button.isConnected) button.disabled = !!pendingAttempt; }
}
$("#order-history").addEventListener('click', event => {
  const button = event.target.closest('[data-reorder]');
  if (button) reviewReorder(history.find(order => order.id === button.dataset.reorder), button);
  const change = event.target.closest('[data-standing-change]'), skip = event.target.closest('[data-standing-skip]');
  if (change) reviewStanding(change.dataset.standingChange, "change", change);
  if (skip) reviewStanding(skip.dataset.standingSkip, "skip", skip);
});

// A customer can amend or skip their own standing delivery before dispatch; changed bags still need to meet minimums.
const standingChangeable = (order) => !!session?.customer && !!order?.standing && ["New", "Preparing", "Ready"].includes(order.status) && !order.preview;
const hasStandingFollowUp = (order) => !!order?.nextRunId && !order.standingIssue;
const standingDay = (order) => /^\d{4}-\d{2}-\d{2}$/.test(order?.dispatchDate || "") ? dueDay(order.dispatchDate) : "";
let standing = null; // { order, lines, mode, busy }
const staleStandingVersions = new Map();
let standingReload = null;
async function fetchStandingOrder(id) {
  const { order } = await api(`/api/wholesale/orders/${encodeURIComponent(id)}`);
  if (order?.id !== id || !Array.isArray(order.lines)) throw new Error("Missing order details");
  return order;
}
async function reviewStanding(id, mode, button) {
  let order = history.find(order => order.id === id);
  if (standing?.busy || $("#standing-dialog").open || !standingChangeable(order)) return;
  if (standingReload?.button === button && standingReload.view === historyViewRevision) return;
  standingReload?.button.removeAttribute("aria-busy");
  standingReload = null;
  if (staleStandingVersions.get(id) === order.version) {
    const view = historyViewRevision;
    const identity = session.me.id;
    const errorText = button.closest("[data-history-order]").querySelector(".standing-reload-error");
    const reload = { button, view };
    const currentView = () => standingReload === reload && historyViewRevision === view && session?.me.id === identity &&
      $("#orders-dialog").open && !$("#orders-panel").hidden && !document.querySelector("dialog[open]:not(#orders-dialog)");
    standingReload = reload;
    errorText.hidden = true;
    button.setAttribute("aria-busy", "true");
    try {
      const latest = await fetchStandingOrder(id);
      if (!currentView()) return;
      order = latest;
      staleStandingVersions.delete(id);
      history = history.map(loaded => loaded.id === id ? order : loaded);
      renderOrderHistory();
      if (!standingChangeable(order)) {
        showStandingMessage("This delivery can no longer be changed.");
        return;
      }
    } catch (error) {
      if (currentView() && error.status !== 401) {
        errorText.textContent = "Couldn’t reload this delivery. Try opening it again.";
        errorText.hidden = false;
      }
      return;
    } finally {
      if (standingReload === reload) {
        standingReload = null;
        button.removeAttribute("aria-busy");
      }
    }
    $("#standing-result").hidden = true;
  }
  openStanding(order, mode);
}
function openStanding(order, mode) {
  standing = { order, mode, busy: false, lines: order.lines.map(l => ({ productId: l.productId, pack: l.pack, grind: l.grind, quantity: l.quantity, title: l.title, packLabel: l.packLabel, grindLabel: l.grindLabel, price: l.price, grams: l.grams })) };
  const day = standingDay(order);
  $("#standing-title").textContent = mode === "skip" ? "Skip this delivery?" : "Change this delivery";
  $("#standing-summary").textContent = mode === "skip"
    ? `Nothing will be sent${day ? ` on ${day}` : ""}. This skips only this delivery. Check My orders for confirmation of the next one.`
    : `${day ? `Dispatch day: ${day}. ` : ""}Change how many bags you need. Take a coffee down to 0 to leave it out.`;
  $("#standing-form").hidden = mode === "skip"; $("#standing-skip").hidden = mode !== "skip";
  $("#standing-error").hidden = true; $("#standing-skip-error").hidden = true;
  $("#standing-form").elements.scope.value = "once";
  if (mode === "change") { $("#standing-pack").replaceChildren(); fillStandingCoffees(); drawStanding(); }
  else $("#standing-skip-confirm").disabled = false;
  $("#standing-dialog").showModal();
}
function fillStandingCoffees() {
  const choices = products.filter(isAvailable);
  $("#standing-coffee").innerHTML = choices.map(p => `<option value="${escape(p.id)}">${escape(p.name)}${p.yours ? " (your coffee)" : ""}</option>`).join("");
  fillStandingOptions();
}
function fillStandingOptions() {
  const product = productFor($("#standing-coffee").value);
  const available = isAvailable(product);
  $("#standing-add-options").disabled = !!standing?.busy || !available;
  $("#standing-add-unavailable").hidden = available;
  const size = available && sizeFor(product, $("#standing-pack").value || bagSize);
  $("#standing-pack").innerHTML = !available ? "" : packsFor(product).map(([id, pack]) => `<option value="${id}" ${id === size ? "selected" : ""}>${escape(pack.short)}${pricesShown() ? ` · ${money(unitPrice(product, id))}` : ""}</option>`).join("");
  $("#standing-grind").innerHTML = !available ? "" : availableGrinds(product).map(g => `<option value="${escape(g.id)}">${escape(g.label)}</option>`).join("");
}
function standingSums() {
  let grams = 0, pence = 0, bags = 0;
  for (const l of standing.lines) { grams += (l.grams ?? packs[l.pack]?.grams ?? 0) * l.quantity; pence += (l.price || 0) * l.quantity; bags += l.quantity; }
  return { grams, pence, bags };
}
function standingQuantityLimit(line) {
  if (isAvailable(productFor(line.productId)) && lineOrderable(line)) return MAX_QUANTITY;
  return standing.order.lines.find((original) => lineKey(original) === lineKey(line))?.quantity ?? 0;
}
function drawStanding() {
  $("#standing-lines").innerHTML = standing.lines.map((l, i) => {
    const name = coffeeName(l), label = escape(`${name}, ${l.packLabel}, ${l.grindLabel}`), id = `standing-qty-${i}`;
    return `<div class="standing-line sc-panel" data-kind="inset"><span><b>${escape(name)}</b><small class="sc-hint">${escape(l.packLabel)} · ${escape(l.grindLabel)}${pricesShown() && l.price ? ` · ${money(l.price)} each` : ""}</small><small class="standing-left-out sc-hint" hidden>Left out</small></span><div class="stepper sc-stepper">
      <button type="button" data-step="-1" data-for="${id}" aria-label="Decrease bags of ${label}">${MINUS}</button>
      <span class="sc-stepper-box"><input id="${id}" type="number" inputmode="numeric" enterkeyhint="done" min="0" max="${standingQuantityLimit(l)}" step="1" value="${l.quantity}" data-standing-line="${i}" aria-label="Bags of ${label}"></span>
      <button type="button" data-step="1" data-for="${id}" aria-label="Increase bags of ${label}">${PLUS}</button></div></div>`;
  }).join("") || '<p class="standing-empty">No bags yet: add a coffee below.</p>';
  drawStandingTotals();
}
function drawStandingTotals() {
  for (const input of document.querySelectorAll("[data-standing-line]")) {
    const line = standing.lines[Number(input.dataset.standingLine)], row = input.closest(".standing-line");
    row.querySelector('[data-step="-1"]').disabled = standing.busy || line.quantity <= 0;
    row.querySelector('[data-step="1"]').disabled = standing.busy || line.quantity >= standingQuantityLimit(line);
    row.classList.toggle("left-out", !line.quantity); row.querySelector(".standing-left-out").hidden = !!line.quantity;
  }
  const { grams, pence, bags } = standingSums(), min = minimumGrams();
  const short = min && grams < min;
  $("#standing-total").innerHTML = `${bagCount(bags)} · ${escape(weight(grams))}${pricesShown() ? ` · ${money(pence)} of coffee` : ""}${short ? `<br><span class="standing-short">The minimum order is ${escape(weight(min))}.${$("#standing-add-options").disabled ? "" : ` Add ${escape(weight(min - grams))} more.`}</span>` : ""}`;
  $("#standing-save").disabled = standing.busy || standing.stale || !bags || !!short;
}
$("#standing-coffee").addEventListener("change", fillStandingOptions);
// Typing updates as you go; − and + (and leaving an emptied box) arrive as a change.
for (const type of ["input", "change"]) $("#standing-lines").addEventListener(type, (event) => {
  const input = event.target.closest("[data-standing-line]"); if (!input || !standing || standing.busy) return;
  const line = standing.lines[Number(input.dataset.standingLine)];
  line.quantity = Math.max(0, Math.min(standingQuantityLimit(line), Math.floor(Number(input.value) || 0)));
  if ((input.value || type === "change") && input.value !== String(line.quantity)) input.value = String(line.quantity);
  drawStandingTotals();
});
$("#standing-add").addEventListener("click", () => {
  const product = productFor($("#standing-coffee").value); if (!isAvailable(product) || !standing || standing.busy) return;
  const line = { productId: product.id, pack: $("#standing-pack").value, grind: $("#standing-grind").value };
  const same = standing.lines.find(l => lineKey(l) === lineKey(line));
  if (same) same.quantity = Math.min(MAX_QUANTITY, same.quantity + 1);
  else standing.lines.push({ ...line, quantity: 1, title: product.title, packLabel: packs[line.pack].label, grindLabel: grindLabel(product, line.grind), price: unitPrice(product, line.pack) });
  drawStanding();
  document.querySelector(`[data-standing-line="${standing.lines.findIndex(l => lineKey(l) === lineKey(line))}"]`)?.focus();
});
function lockStanding(draft, busy) {
  draft.busy = busy;
  const dialog = $("#standing-dialog");
  if (busy) dialog.setAttribute("aria-busy", "true"); else dialog.removeAttribute("aria-busy");
  dialog.querySelectorAll("[data-close], [data-standing-line], .standing-scope").forEach(control => { control.disabled = busy; });
  $("#standing-add-options").disabled = busy || !isAvailable(productFor($("#standing-coffee").value));
  $("#standing-skip-confirm").disabled = busy || draft.stale;
  $("#standing-save").textContent = busy ? "Saving…" : "Save changes";
  $("#standing-skip-confirm").textContent = busy ? "Skipping…" : "Skip this delivery";
  if (draft.mode === "change") drawStandingTotals();
}
async function writeStanding(draft, button, path, body, method, success) {
  const errorText = $(draft.mode === "change" ? "#standing-error" : "#standing-skip-error");
  errorText.hidden = true;
  lockStanding(draft, true);
  let result;
  try {
    result = await api(`/api/wholesale/orders/${encodeURIComponent(draft.order.id)}/${path}`, body, method);
    if (result?.order?.id !== draft.order.id || !Array.isArray(result.order.lines)) throw new Error("We couldn’t confirm this change. Check My orders before trying again.");
  } catch (error) {
    if (standing !== draft) return;
    if (["conflict", "order_closed", "not_standing"].includes(error.code)) {
      draft.stale = true;
      staleStandingVersions.set(draft.order.id, draft.order.version);
    }
    lockStanding(draft, false);
    const message = error.code === "conflict" ? "This delivery changed." : error.message;
    errorText.textContent = draft.stale ? `${message} Close this window and reopen the delivery in My orders to see the latest.` : message;
    errorText.hidden = false;
    (draft.stale ? $("#standing-dialog [data-close]") : button).focus({ preventScroll: true });
    return;
  }
  if (standing !== draft) return;
  lockStanding(draft, false);
  standing = null;
  $("#standing-dialog").close();
  await showStandingResult(draft, result.order, success(result));
}
$("#standing-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const draft = standing;
  if (!draft || draft.mode !== "change" || draft.busy || $("#standing-save").disabled) return;
  const scope = event.currentTarget.elements.scope.value;
  const lines = draft.lines.filter(l => l.quantity > 0).map(({ productId, pack, grind, quantity }) => ({ productId, pack, grind, quantity }));
  await writeStanding(draft, $("#standing-save"), "lines", { ifVersion: draft.order.version, lines, scope }, "PUT",
    () => scope === "once" ? "Saved: this delivery only." : "Saved: these are now your usual bags.");
});
$("#standing-skip-confirm").addEventListener("click", async () => {
  const draft = standing;
  if (!draft || draft.mode !== "skip" || draft.busy || draft.stale) return;
  await writeStanding(draft, $("#standing-skip-confirm"), "skip", { ifVersion: draft.order.version }, "POST",
    ({ order }) => hasStandingFollowUp(order) ? "Delivery skipped. Check the follow-up order’s current status in My orders."
      : "Delivery skipped. Your next delivery isn’t confirmed yet.");
});
$("#standing-dialog").addEventListener("close", () => {
  if ($("#standing-dialog").open || !standing || standing.busy) return;
  const draft = standing;
  standing = null;
  if (document.activeElement === document.body && $("#orders-dialog").open &&
    !document.querySelector("dialog[open]:not(#orders-dialog)")) focusStandingOrder(draft);
});
function showStandingMessage(message) {
  const result = $("#standing-result");
  result.hidden = false;
  result.textContent = message;
}
function focusStandingOrder(draft, saved = false) {
  const card = $("#order-history").querySelector(`[data-history-order="${CSS.escape(draft.order.id)}"]`);
  const action = draft.mode === "change" ? "[data-standing-change]" : "[data-standing-skip]";
  (card?.querySelector(saved && draft.mode === "skip" ? "summary" : action) || card?.querySelector("summary") || $("#orders-body")).focus();
}
async function showStandingResult(draft, saved, message) {
  standingWriteRevision++;
  showStandingMessage(message);
  history = history.map(order => order.id === saved.id && order.version <= saved.version ? saved : order);
  renderOrderHistory();
  const previousFocus = document.activeElement;
  const refresh = historyPages > 1 || ordersVisit?.loadingHistory ? null : loadOrders({ refresh: true });
  const view = historyViewRevision;
  if (refresh) await refresh;
  else if (draft.mode === "skip" && hasStandingFollowUp(saved)) void loadStandingFollowUp(saved.nextRunId);
  if (view !== historyViewRevision || !ordersDialog.open || $("#orders-panel").hidden ||
    document.activeElement !== previousFocus || document.querySelector("dialog[open]:not(#orders-dialog)")) return;
  focusStandingOrder(draft, true);
}
async function loadStandingFollowUp(id) {
  // Keep the loaded page and its cursor. The new follow-up belongs before the loaded orders.
  const view = historyViewRevision;
  const identity = session?.me.id;
  try {
    const order = await fetchStandingOrder(id);
    if (historyViewRevision !== view || session?.me.id !== identity || !$("#orders-dialog").open ||
      history.some(loaded => loaded.id === id)) return;
    history = [order, ...history];
    historyTotal++;
    renderOrderHistory();
    showHistoryCount();
  } catch { /* The confirmed skip is already shown. The buyer can refresh to check the follow-up. */ }
}
function setRepeatOrder(order) {
  repeatOrder = order || null;
  $('#repeat-shortcut').hidden = !repeatOrder;
  if (!repeatOrder) return;
  $('#repeat-summary').textContent = `${bagCount(order.packs)} · ${pastDay(order.createdAt)}`;
  $('#repeat-last-order').disabled = !!pendingAttempt;
}
async function loadRepeatOrder() {
  const identity = session?.me.id;
  try {
    const { order } = await api('/api/wholesale/orders/repeat');
    if (!ready || !identity || session?.me.id !== identity) return;
    if (!repeatOrder || (order && order.createdAt >= repeatOrder.createdAt)) setRepeatOrder(order);
  } catch { /* A shortcut failure never blocks the catalogue or checkout. */ }
}
$('#repeat-last-order').addEventListener('click', event => reviewReorder(repeatOrder, event.currentTarget));
$("#reorder-dialog").addEventListener("close", () => {
  if ($("#reorder-dialog").open) return;
  const orderId = reorderHistoryOrderId;
  reorderHistoryOrderId = null;
  reorderPlan = null;
  if (!orderId || !ready || !$("#orders-dialog").open || $("#orders-panel").hidden ||
    document.querySelector("dialog[open]:not(#orders-dialog)")) return;
  const card = $("#order-history").querySelector(`[data-history-order="${CSS.escape(orderId)}"]`);
  (card?.querySelector("[data-reorder]:enabled") || card?.querySelector("summary") || $("#orders-body")).focus();
});
$("#confirm-reorder").addEventListener("click", async () => {
  if (reordering || !reorderPlan?.added.packs || !ready) return;
  if (pendingAttempt) { $("#reorder-error").textContent = "Check your submitted order before ordering again."; $("#reorder-error").hidden = false; return; }
  const reviewed = reorderPlan;
  reordering = true; $("#confirm-reorder").disabled = true;
  try {
    const fresh = await api("/api/wholesale/catalogue");
    if (fresh.me.id !== reviewed.identity || fresh.me.id !== session.me.id) { location.reload(); return; }
    if (!$("#reorder-dialog").open || pendingAttempt) return;
    applyCatalogue(fresh, false);
    const current = buildReorderPlan(reviewed.order);
    if (current.signature !== reviewed.signature) { renderReorderPlan(current); $("#reorder-error").textContent = "Prices, availability or your basket changed. Review these updated items before adding."; $("#reorder-error").hidden = false; return; }
    basket = current.next; changedBasket();
    reorderSite = typeof reviewed.order.locationId === "string" ? reviewed.order.locationId : null;
    if (reorderHistoryOrderId && $("#orders-dialog").open) $("#orders-dialog").close();
    reorderHistoryOrderId = null;
    reorderPlan = null;
    $("#reorder-dialog").close();
    toast(`${bagCount(current.added.packs)} added at current prices. Review your basket before placing the order.`);
    openBasket();
    $("#your-order").focus({ preventScroll: true });
  } catch (error) { $("#reorder-error").textContent = error.message; $("#reorder-error").hidden = false; }
  finally { reordering = false; $("#confirm-reorder").disabled = !reorderPlan?.added.packs; }
});
// Reuse the same nodes at each breakpoint so drafts and selections survive resizing.
const mobileHeaderQuery = matchMedia('(max-width:700px)');
const catalogueActions = $('.catalogue-actions'), mobileCatalogueActions = $('.mobile-catalogue-actions');
const bagSizeControl = $('.bag-size'), coffeeSearch = $('#catalogue-search'), coffeeCategories = $('.coffee-categories');
function configureCatalogue() {
  const focused = document.activeElement;
  if (mobileHeaderQuery.matches) {
    mobileCatalogueActions.append(bagSizeControl, sortButton);
    coffeeCategories.before(coffeeSearch);
    $('.section-heading').before($('#repeat-shortcut'));
  } else {
    catalogueActions.append(coffeeSearch, bagSizeControl, sortButton);
    $('.section-heading').append($('#repeat-shortcut'));
  }
  catalogueSearch.sync();
  if (!document.documentElement.hasAttribute('data-sc-session-locked')) {
    if (focused === $('#coffee-search')) catalogueSearch.open();
    else if (focused === $('#search-close') && !focused.hidden) focused.focus({ preventScroll: true });
  }
  if (sortMenu.matches(':popover-open')) positionSortMenu();
}
mobileHeaderQuery.addEventListener('change', configureCatalogue); configureCatalogue();

const headerAccount = $('#wholesale-account'), accountToggle = $('#account-toggle');
headerAccount.addEventListener("keydown", dismissMenuAfterTab);
function closeAccountMenu() { if (headerAccount.matches(':popover-open')) headerAccount.hidePopover(); }
function positionAccountMenu() {
  const rect = accountToggle.getBoundingClientRect(), width = Math.min(312, innerWidth - 24);
  const top = Math.max(8, rect.bottom + 10);
  headerAccount.style.width = width + 'px';
  headerAccount.style.left = Math.max(12, Math.min(rect.right - width, innerWidth - width - 12)) + 'px';
  headerAccount.style.top = top + 'px';
  headerAccount.style.maxHeight = Math.max(44, innerHeight - top - 12) + 'px';
}
headerAccount.addEventListener('beforetoggle', event => {
  const opening = event.newState === 'open';
  if (opening && (!ready || document.documentElement.hasAttribute('data-sc-session-locked'))) { event.preventDefault(); return; }
  accountToggle.setAttribute('aria-expanded', String(opening));
  if (opening) { accountViewRevision++; coffeeChoices.close(); closeSortMenu(); positionAccountMenu(); }
});
headerAccount.addEventListener('toggle', event => {
  if (event.newState === 'open' && ready && !document.documentElement.hasAttribute('data-sc-session-locked') && headerAccount.matches(':popover-open')) headerAccount.querySelector('button:not([hidden])')?.focus({ preventScroll: true });
});
accountToggle.addEventListener('keydown', event => { if (event.key === 'ArrowDown') { event.preventDefault(); headerAccount.showPopover(); } });
headerAccount.addEventListener('keydown', event => {
  const items = [...headerAccount.querySelectorAll('button,a')].filter(node => !node.hidden), i = items.indexOf(document.activeElement);
  const n = event.key === 'ArrowDown' ? (i + 1) % items.length : event.key === 'ArrowUp' ? (i + items.length - 1) % items.length : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : null;
  if (n !== null) { event.preventDefault(); items[n]?.focus(); }
});
window.addEventListener('resize', () => { if (headerAccount.matches(':popover-open')) positionAccountMenu(); }, { passive: true });
window.addEventListener('scroll', () => { if (headerAccount.matches(':popover-open')) positionAccountMenu(); }, { passive: true });
window.addEventListener('blur', closeAccountMenu);
window.addEventListener('pagehide', () => {
  accountViewRevision++;
  invalidateBasketReview();
  closeAccountMenu();
});
for (const id of ['#account-dialog', '#orders-dialog']) $(id).addEventListener('close', () => {
  if (ready && !document.documentElement.hasAttribute('data-sc-session-locked') && !document.querySelector('dialog[open]')) accountToggle.focus({ preventScroll: true });
});
function openBasket() {
  if (!ready || document.documentElement.hasAttribute('data-sc-session-locked')) return;
  closeAccountMenu(); coffeeChoices.close(); closeSortMenu();
  if (!$('#basket-dialog').open) $('#basket-dialog').showModal();
  $('#your-order').focus({ preventScroll: true });
}
$('#basket-dialog').addEventListener('close', () => {
  if (ready && !document.documentElement.hasAttribute('data-sc-session-locked') && !document.querySelector('dialog[open]')) $('.site-header [data-basket]').focus({ preventScroll: true });
});

if ("IntersectionObserver" in window) {
  new IntersectionObserver(([entry]) => { orderVisible = entry.isIntersecting; updateMobileBasket(); }, { threshold: 0 }).observe($("#your-order"));
}
// The announcement Strangers sets in Admin (Christmas dispatch dates and the like). Closing it hides that message on
// this device until a new one is saved (its key changes).
const ANNOUNCEMENT_KEY = "sc.wholesale.announcement.closed";
function showAnnouncement() {
  const a = session?.announcement, bar = $("#announcement");
  let closed = null; try { closed = localStorage.getItem(ANNOUNCEMENT_KEY); } catch {}
  if (!a || closed === a.key) { bar.hidden = true; return; }
  $("#announcement-title").textContent = a.title || "";
  $("#announcement-title").hidden = !a.title;
  $("#announcement-message").textContent = a.message;
  bar.classList.toggle("important", a.tone === "important");
  bar.dataset.tone = a.tone === "important" ? "warn" : "info";
  bar.hidden = false;
}
$("#announcement-close").addEventListener("click", () => {
  const key = session?.announcement?.key;
  try { if (key) localStorage.setItem(ANNOUNCEMENT_KEY, key); } catch {}
  $("#announcement").hidden = true;
});
function clearOrderingSession() {
  accountViewRevision++;
  invalidateBasketReview();
  endOrdersVisit();
  $("#basket-count").getAnimations?.().forEach(animation => animation.cancel());
  coffeeChoices.clear(); catalogueSearch.close({ clear: true }); closeAccountMenu();
  repeatOrder = null; $('#repeat-shortcut').hidden = true; $('#repeat-summary').replaceChildren();
  for (const timer of addedTimers.values()) clearTimeout(timer); addedTimers.clear();
  ready = false; session = null; basket = []; history = []; staleStandingVersions.clear(); pendingAttempt = null; $("#announcement").hidden = true;
  accountLocations = []; accountBase = null; accountUnconfirmed = []; renderAccountConflicts([]); customerInvoices = []; STORAGE_KEY = null;
  showInvoiceAdjustments(false);
  setCatalogue([]); photoIndexes.clear();
  for (const id of ["#products","#order-items","#review-items","#order-history","#upcoming-calendar","#upcoming-status","#customer-invoices-list","#customer-invoice-summary","#history-invoice-note","#account-locations","#signed-in-name","#account-business","#account-payment-terms","#account-payment-note","#review-business","#review-location-name","#delivery-summary","#review-payment-terms","#review-total","#review-grand","#review-bar-total","#mobile-packs","#mobile-total","#mobile-progress-text","#complete-message","#complete-total","#complete-total-note","#complete-note","#complete-location","#complete-payment-terms","#reorder-items","#reorder-skipped-items","#reorder-summary","#reorder-existing","#location-choices","#location-remove-summary","#grind-product-name",".grind-choices"]) $(id)?.replaceChildren();
  renderAccountIdentity();
  document.querySelectorAll("form").forEach(form=>form.reset());
}
SC.recheckOnPageshow(goSignIn);
start();


// Issued invoices remain available in My orders even after their source order is removed.
let customerInvoices = [], invoiceCursor = null, invoiceTotal = 0, invoicePages = 0, invoiceLoading = false;
function customerInvoiceCard(invoice, expanded) {
  const { payment, cancellationReview } = invoice;
  const status = customerPaymentStatus(invoice);
  const voided = payment.status === "voided", settled = payment.status === "settled";
  const changed = !!invoice.accounting?.invoiceChanged;
  const showPaymentInstructions = status.outstanding && !changed;
  const base = "/api/wholesale/invoices/" + encodeURIComponent(invoice.id);
  const checked = payment.checkedAt ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(new Date(payment.checkedAt)) : "";
  return `<article class="customer-invoice-card sc-panel" data-kind="solid" data-customer-invoice="${escape(invoice.id)}" aria-labelledby="customer-invoice-${escape(invoice.id)}">
    <div class="invoice-card-head"><div><h3 id="customer-invoice-${escape(invoice.id)}">${escape(invoice.number)}</h3>
      <p class="invoice-card-date">${escape(invoiceDay(invoice.invoiceDate))}${invoice.deliveryLocation?.name ? " · " + escape(invoice.deliveryLocation.name) : ""}</p>
      ${invoice.originalInvoiceNumber ? `<p class="invoice-card-date">Replaces invoice ${escape(invoice.originalInvoiceNumber)}</p>` : ""}</div>
      <div class="invoice-card-total"><strong>${voided || settled ? money(0) + " due" : money(invoice.payment.totalPence ?? invoice.totals.grossPence)}</strong>${voided || settled ? "" : "<span>Invoice total</span>"}</div>
    </div>
    <div class="invoice-position">${status.html}</div>
    ${cancellationReview ? `<p class="invoice-review-note sc-notice" data-tone="warn" data-plain>${escape(cancellationReview.reason)} Please wait for confirmation before paying.</p>` : ""}
    ${checked ? `<p class="invoice-checked">Payment status checked ${escape(checked)}</p>` : ""}
    ${changed ? '<p class="history-summary">The original invoice shows the details at issue. Check the current copy for the latest status.</p>' : ""}
    <div class="invoice-links">
      ${invoicePdfLink("status", base + "/status/pdf", "Current invoice PDF", invoice.number, true)}
      ${invoicePdfLink("original", base + "/pdf", "Original invoice PDF", invoice.number)}
    </div>
    <details class="invoice-details sc-fold" ${expanded.has(String(invoice.id)) ? "open" : ""}><summary>Payment history, receipts and details</summary>
      <div class="invoice-detail-body">
        <section class="invoice-history" aria-label="Payment history">
          <h4>Payment history</h4>
        </section>
        <p class="invoice-postal"><b>Billed to</b><br>${escape([invoice.billTo.name, invoice.billTo.address, invoice.billTo.postcode].filter(Boolean).join("\n"))}</p>
        ${showPaymentInstructions && invoice.paymentTerms ? `<p class="invoice-detail-note" data-payment-instructions hidden>${escape(invoice.paymentTerms.label)}${invoice.paymentTerms.note ? " · " + escape(invoice.paymentTerms.note) : ""}</p>` : ""}
        <p class="invoice-detail-note">${invoice.orderIds?.length > 1 ? invoice.orderIds.length + " orders" : "Order " + escape(shortOrder(invoice.orderId))}${invoice.orderReference ? " · " + escape(invoice.orderReference) : ""}</p>
        <dl class="invoice-amounts sc-sums"><div><dt>Net subtotal</dt><dd>${money(invoice.totals.netPence)}</dd></div><div><dt>VAT</dt><dd>${money(invoice.totals.vatPence)}</dd></div><div><dt>${voided || changed ? "Original invoice total" : "Invoice total"}</dt><dd>${money(invoice.totals.grossPence)}</dd></div></dl>
        ${showPaymentInstructions && invoice.paymentInstructions ? `<p class="invoice-postal" data-payment-instructions hidden><b>How to pay</b><br>${escape(invoice.paymentInstructions)}</p>` : ""}
      </div>
    </details>
  </article>`;
}
function customerPaymentStatus(invoice, record) {
  const payment = invoice.payment;
  const stale = record && record.status !== "review" && (record.balancePence !== payment.outstandingPence ||
    (record.status === "voided") !== (payment.status === "voided") || !!record.cancellationReview !== !!invoice.cancellationReview);
  const review = !!invoice.cancellationReview || record?.incomingPayment || stale || record?.status === "review" ||
    invoice.accounting?.status === "review" || payment.status === "review" || payment.outstandingPence === null;
  const paidDate = record ? record.payments.at(-1)?.date : payment.paidDate;
  const paid = record ? record.status === "paid" && !!paidDate : payment.paid && (!!paidDate || payment.source !== "quickbooks");
  const partial = payment.status === "part-paid";
  const overdue = payment.status === "overdue" || payment.overdue;
  const voided = payment.status === "voided";
  const due = payment.dueDate ?? invoice.dueDate;
  let label, tone, detail;
  if (invoice.cancellationReview) {
    label = "Cancellation review"; tone = "review"; detail = "Balance on hold";
  } else if (record?.incomingPayment) {
    label = "Payment being checked"; tone = "review"; detail = "Please wait before paying again.";
  } else if (review) {
    label = "Balance unconfirmed"; tone = "review"; detail = stale ? "Refresh invoices for the latest balance." : null;
  } else if (voided) {
    label = "Voided"; tone = "voided"; detail = "No payment due";
  } else if (paid) {
    label = "Paid"; tone = "paid"; detail = paidDate ? invoiceDay(paidDate) : "£0.00 due";
  } else if (payment.outstandingPence === 0) {
    label = "Settled"; tone = "paid"; detail = "No payment due";
  } else {
    const applied = record?.adjustments.length && !record.payments.length ? "Part credited" : "Part paid";
    label = partial ? applied + (overdue ? " · Overdue" : "") : overdue ? "Overdue" : "Unpaid";
    tone = overdue ? "overdue" : "unpaid"; detail = due ? "Due " + invoiceDay(due) : "Payment due under the agreed terms";
  }
  const outstanding = !paid && !voided && !review && payment.outstandingPence > 0;
  const look = { paid: "ok", unpaid: "warn", overdue: "bad", review: "warn", voided: "plain" }[tone];
  const html = `<div class="invoice-status-line"><span data-tone="${look}" class="sc-status invoice-state ${tone}">${label}</span> <span${label === "Paid" && paidDate ? ' class="invoice-paid-date"' : ""}>${detail === null ? contactLink() + " to confirm the current balance." : escape(detail)}</span>${!voided && payment.hasVoidedPayment ? '<span data-tone="warn" class="sc-status invoice-state review">Payment voided</span>' : ""}</div>
    ${outstanding ? `<p class="invoice-balance${partial ? " partial" : ""}">${partial ? "Remaining balance" : "Outstanding"} <strong>${money(payment.outstandingPence)}</strong></p>` : ""}`;
  return { html, outstanding, stale };
}
function invoiceDay(value) {
  if (!value) return "";
  return new Date(value + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" });
}
function invoicePdfLink(kind, path, label, number, primary = false) {
  const attribute = kind === "original" ? "data-invoice-pdf" : `data-invoice-${kind}-pdf`;
  return `<a class="sc-button invoice-pdf" ${primary ? "" : 'data-kind="quiet"'} ${attribute} href="${escape(path)}" target="_blank" rel="noopener">
    ${label}<span class="sc-said"> for ${escape(number)} (opens in a new tab)</span><svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 18 18 6M6 6h12v12"/></svg>
  </a>`;
}
function paymentHistoryHtml(invoice, record) {
  const payments = record.payments.map(payment => ({ ...payment, label: "Payment" }));
  const credits = record.adjustments.map(credit => ({ ...credit, label: "Credit applied" }));
  const entries = [...payments, ...credits].sort((a, b) => b.date.localeCompare(a.date));
  const rows = entries.map(entry => `<div><dt>${entry.label} <small>${escape(invoiceDay(entry.date))}</small></dt><dd>${money(entry.amountPence)}</dd></div>`);
  if (record.appliedPence > 0) rows.push(`<div><dt>Total applied</dt><dd>${money(record.appliedPence)}</dd></div>`);
  const missingDates = record.appliedPence > entries.reduce((sum, entry) => sum + entry.amountPence, 0);
  const receipt = record.receiptAvailable === true && payments.length
    ? invoicePdfLink("receipt", "/api/wholesale/invoices/" + encodeURIComponent(invoice.id) + "/receipt/pdf", "Payment receipt PDF", invoice.number) : "";
  return `${rows.length ? `<dl class="invoice-amounts sc-sums">${rows.join("")}</dl>` : '<p class="invoice-detail-note">No verified payments or credits to show.</p>'}
    ${missingDates ? '<p class="invoice-detail-note">Some amounts have no confirmed payment or credit date.</p>' : ""}${receipt}`;
}
function adjustmentHtml(item) {
  if (!["credit", "refund"].includes(item.kind) || typeof item.id !== "string" || !/^[A-Za-z0-9_-]{1,48}$/.test(item.id) || !Number.isSafeInteger(item.grossPence) || item.grossPence >= 0) throw new Error("Invalid document");
  const label = item.kind === "credit" ? "Credit note" : "Refund";
  return `<li><a data-adjustment-pdf href="/api/wholesale/invoices/adjustments/${encodeURIComponent(item.id)}/pdf" target="_blank" rel="noopener">
    <span>${label} ${escape(item.number || "")}<small>${escape(invoiceDay(item.day))} · PDF <span class="sc-said">(opens in a new tab)</span></small></span>
    <strong>${money(item.grossPence)}</strong>
    <svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 18 18 6M6 6h12v12"/></svg>
  </a></li>`;
}
// Load evidence only for the open disclosure. A replaced card or a new visit must
// never receive an older read, including a late sign-in error.
function openInvoiceDocuments(details) {
  const visit = ordersVisit;
  if (!currentOrdersVisit(visit) || !invoicesShown() || !details.open || details.hidden || details.querySelector(".invoice-documents")) return;
  const account = details.id === "invoice-adjustments";
  const id = details.closest("[data-customer-invoice]")?.dataset.customerInvoice;
  const invoice = account ? null : customerInvoices.find(value => String(value.id) === id);
  if (!account && !invoice) return;
  for (const note of details.querySelectorAll("[data-payment-instructions]")) note.hidden = true;
  const panel = document.createElement("div");
  panel.className = "invoice-documents";
  panel.innerHTML = `${account ? '<ul class="invoice-adjustment-list"></ul>' : '<div class="invoice-payments"></div>'}
    <p role="status" class="invoice-detail-note"></p><button type="button" class="sc-button" data-kind="quiet" hidden></button>`;
  (account ? details : details.querySelector(".invoice-history")).append(panel);
  const list = panel.firstElementChild, message = panel.querySelector("p"), more = panel.querySelector("button");
  const identity = session.me.id, customer = session.customer.id, revision = invoiceAccessRevision;
  const current = () => currentOrdersVisit(visit) && invoicesShown() && invoiceAccessRevision === revision &&
    session.me.id === identity && session.customer.id === customer && panel.isConnected;
  let cursor = null;
  async function load() {
    if (!current() || panel.getAttribute("aria-busy") === "true") return;
    panel.setAttribute("aria-busy", "true");
    more.setAttribute("aria-disabled", "true");
    message.textContent = account ? "Loading credit notes and refunds…" : "Loading payment history…";
    try {
      const path = account ? "adjustments" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "") : encodeURIComponent(id) + "/documents";
      const result = await readOrdersVisit(visit, "/api/wholesale/invoices/" + path, session.me);
      if (!current()) return;
      message.textContent = "";
      if (account) {
        const previous = list.children.length;
        list.insertAdjacentHTML("beforeend", result.items.map(adjustmentHtml).join(""));
        if (!list.children.length) message.textContent = "No credit notes or refunds to show.";
        cursor = result.nextCursor && result.nextCursor !== cursor ? result.nextCursor : null;
        more.textContent = "Load earlier documents";
        if (document.activeElement === more) (list.children[previous]?.querySelector("a") || details.querySelector("summary")).focus();
        more.hidden = !cursor;
      } else {
        if (String(result.id) !== id || result.number !== invoice.number) throw new Error("Invoice changed");
        const status = customerPaymentStatus(invoice, result);
        details.closest("[data-customer-invoice]").querySelector(".invoice-position").innerHTML = status.html;
        if (result.status === "review" || status.stale) {
          message.textContent = status.stale ? "This invoice has changed. Refresh invoices to see the latest balance." : "Please wait for Strangers to confirm the balance before paying.";
        } else {
          list.innerHTML = paymentHistoryHtml(invoice, result);
          if (status.outstanding) for (const note of details.querySelectorAll("[data-payment-instructions]")) note.hidden = false;
        }
        if (document.activeElement === more) (list.querySelector("a") || details.querySelector("summary")).focus();
        more.hidden = true;
      }
    } catch (error) {
      if (!current()) return;
      if (error.status === 401 || error.status === 403 || error.code === "session_changed") {
        session.invoices = false;
        applyInvoiceSwitch();
        if (error.status === 401) goSignIn();
        if (error.code === "session_changed") location.reload();
        return;
      }
      if (account && cursor && error.status === 400) {
        cursor = null;
        list.replaceChildren();
      }
      message.textContent = account ? "Couldn’t load credit notes and refunds." : "Couldn’t load payment history.";
      more.textContent = "Try again";
      more.hidden = false;
    } finally {
      panel.setAttribute("aria-busy", "false");
      more.removeAttribute("aria-disabled");
    }
  }
  more.addEventListener("click", load);
  load();
}
function showInvoiceAdjustments(available, refresh = false) {
  const details = $("#invoice-adjustments");
  if (!available || refresh) {
    if (details.contains(document.activeElement)) (available ? details.querySelector("summary") : $("#history-invoices")).focus({ preventScroll: true });
    details.querySelector(".invoice-documents")?.remove();
  }
  details.hidden = !available;
  if (!available) details.open = false;
  else if (details.open) openInvoiceDocuments(details);
}
function renderCustomerInvoices({ summary, statementAvailable }, previousCount) {
  const list = $("#customer-invoices-list");
  const expanded = new Set([...list.querySelectorAll('[data-customer-invoice]:has(details[open])')].map(node => node.dataset.customerInvoice));
  const active = document.activeElement;
  const card = list.contains(active) ? active.closest("[data-customer-invoice]") : null;
  const control = card && (["[data-invoice-pdf]", "[data-invoice-status-pdf]"].find(selector => active.matches(selector)) || "summary");
  const scroller = $("#orders-body");
  const oldTop = control ? active.getBoundingClientRect().top : null;

  const statement = statementAvailable === true && pricesShown() ? `
    <section class="invoice-statement">
      <a class="sc-button" data-statement-pdf href="/api/wholesale/invoices/statement/pdf" download aria-describedby="statement-coverage">
        <svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 17v3h16v-3"/></svg>Download statement PDF
      </a>
      <p id="statement-coverage">Includes open invoices, those under review and those issued this month.</p>
    </section>` : "";
  $("#customer-invoice-summary").innerHTML = `
    <div><span>Outstanding</span><strong>${money(summary.outstandingPence)}</strong></div>
    <div><span>Overdue</span><strong>${money(summary.overduePence)}</strong></div>
    ${summary.reviewCount ? `<p class="invoice-review-note sc-notice" data-tone="warn" data-plain>${summary.reviewCount} ${summary.reviewCount === 1 ? "invoice has an unconfirmed balance" : "invoices have unconfirmed balances"}. Totals exclude balances under review.</p>` : ""}
    ${statement}`;
  showInvoiceAdjustments(!!statement, previousCount === null);
  if (active.matches("[data-statement-pdf]")) ($("[data-statement-pdf]") || $("#history-invoices")).focus({ preventScroll: true });
  $("#history-invoice-note").hidden = !summary.outstandingPence;
  $("#history-invoice-note").textContent = `${money(summary.outstandingPence)} outstanding${summary.overdueCount ? " · " + summary.overdueCount + " overdue" : ""} · View invoices`;
  list.innerHTML = customerInvoices.length ? customerInvoices.map(invoice => customerInvoiceCard(invoice, expanded)).join("") : '<div class="history-empty sc-panel sc-empty" data-kind="inset"><h3 class="sc-heading">No invoices yet</h3><p>Your issued invoices will appear here. ' + contactLink() + ' if you need an invoice for an order.</p></div>';
  for (const details of list.querySelectorAll("details[open]")) openInvoiceDocuments(details);
  $("#invoice-count").textContent = invoiceTotal ? `Showing ${customerInvoices.length} of ${invoiceTotal} ${invoiceTotal === 1 ? "invoice" : "invoices"}` : "";
  finishHistoryPage($("#invoice-more"), invoiceCursor, list, previousCount);
  if (control) {
    const updated = list.querySelector(`[data-customer-invoice="${CSS.escape(card.dataset.customerInvoice)}"]`);
    const replacement = updated?.querySelector(control) || updated?.querySelector("summary");
    (replacement || $("#history-invoices")).focus({ preventScroll: true });
    if (replacement) scroller.scrollTop += replacement.getBoundingClientRect().top - oldTop;
  }
}
function setInvoiceLoading(busy) {
  invoiceLoading = busy;
  $("#customer-invoices-list").setAttribute("aria-busy", String(busy));
  refreshBusy("#refresh-invoices", busy);
  if (busy) $("#invoice-more").setAttribute("aria-disabled", "true");
  else $("#invoice-more").removeAttribute("aria-disabled");
}
async function loadInvoices(append = false) {
  const visit = ordersVisit;
  if (!currentOrdersVisit(visit) || invoiceLoading || !invoicesShown()) return;
  const identity = session.me.id, customerId = session.customer.id, revision = invoiceAccessRevision;
  const current = () => currentOrdersVisit(visit) && session?.me.id === identity && session.customer?.id === customerId &&
    revision === invoiceAccessRevision && invoicesShown();
  const clearInvoices = () => { session.invoices = false; applyInvoiceSwitch(); };
  setInvoiceLoading(true);
  const hasInvoices = customerInvoices.length > 0;
  if (!append && !hasInvoices) $("#customer-invoices-list").replaceChildren(SC.skeleton({ label: "Loading your invoices…" }));
  $("#invoice-count").textContent = append ? "Loading earlier invoices…" : hasInvoices ? "Refreshing invoices…" : "Loading invoices…";
  try {
    const account = await readOrdersVisit(visit, "/api/wholesale/session");
    if (!current()) return;
    if (account.me.id !== identity || account.customer?.id !== customerId) {
      clearInvoices();
      location.reload();
      return;
    }
    if (account.invoices !== true || account.showPrices === false) { clearInvoices(); return; }
    const pageLimit = append ? 1 : Math.max(invoicePages, 1);
    const refreshed = new Map((append ? customerInvoices : []).map(invoice => [invoice.id, invoice]));
    const visited = new Set();
    let cursor = append ? invoiceCursor : null;
    let pages = 0, result;
    // Follow the fresh cursors to the previously loaded depth before replacing visible data.
    do {
      visited.add(cursor);
      result = await readOrdersVisit(visit, "/api/wholesale/invoices" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
      if (!current()) return;
      if (result.invoices.some(invoice => invoice.customerId && invoice.customerId !== customerId)) {
        clearInvoices();
        location.reload();
        return;
      }
      for (const invoice of result.invoices) refreshed.set(invoice.id, invoice);
      cursor = result.nextCursor || null;
      if (visited.has(cursor)) cursor = null;
      pages++;
    } while (cursor && pages < pageLimit);
    if (pages > 1) {
      const verified = await readOrdersVisit(visit, "/api/wholesale/session");
      if (!current()) return;
      if (verified.me.id !== identity || verified.customer?.id !== customerId) {
        clearInvoices();
        location.reload();
        return;
      }
      if (verified.invoices !== true || verified.showPrices === false) { clearInvoices(); return; }
    }
    const loadedCount = customerInvoices.length;
    customerInvoices = [...refreshed.values()];
    invoiceCursor = cursor; invoiceTotal = result.count;
    invoicePages = append ? invoicePages + pages : pages;
    renderCustomerInvoices(result, append ? loadedCount : null);
  } catch (error) {
    if (!current()) return;
    if (error.code === "invoices_unavailable" || error.status === 401 || error.status === 403) {
      clearInvoices();
      if (error.status === 401) goSignIn();
      return;
    }
    if (!append && !hasInvoices) $("#customer-invoices-list").innerHTML = '<div class="history-empty sc-panel sc-empty" data-kind="inset"><h3 class="sc-heading">Couldn’t load invoices</h3><p>Use Refresh invoices to try again.</p></div>';
    $("#invoice-count").textContent = append ? "Couldn’t load earlier invoices. Try again." : hasInvoices ? "Refresh unavailable. Showing the last loaded invoices." : error.message;
  } finally {
    if (current()) setInvoiceLoading(false);
  }
}
$("#invoices-panel").addEventListener("toggle", event => {
  const details = event.target;
  if (!details.matches("details.invoice-details")) return;
  if (details.open) openInvoiceDocuments(details);
  else {
    for (const note of details.querySelectorAll("[data-payment-instructions]")) note.hidden = true;
    details.querySelector(".invoice-documents")?.remove();
  }
}, true);
$("#refresh-invoices").addEventListener("click", () => loadInvoices());
$("#invoice-more").addEventListener("click", () => { if (invoiceCursor) loadInvoices(true); });

document.querySelector('[data-clear-coffee]').addEventListener('click', () => {
  $('#reset-filters').click();
  $('#coffee-search').focus({ preventScroll: true });
});
