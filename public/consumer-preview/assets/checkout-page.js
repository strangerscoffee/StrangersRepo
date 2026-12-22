import { setupCheckoutDiagnostics } from './checkout-diagnostics.js';
import { authChangeKey, getServerAccount } from './account.js';
import { blockOrderAttempt, clearOrderAttempt, downloadGuestReceipt, guestReceiptPath, loadRetailOrder, orderReferencePattern, orderTokenPattern, pendingOrderAttempt, placeRetailOrder, prepareOrderAttempt, trackingPath } from './beta-orders.js';
import { detailsStage, emptyCheckoutMarkup, fulfilmentMethod, fulfilmentTiming, priceAction, processingMarkup, recoveryStage, reviewStage, summary } from './checkout.js';
import { escapeHtml as html } from './html.js';
import { guestReceiptMarkup, receiptMarkup } from './order-confirmation.js';
import { money } from './store.js';
import { createCollectionAvailability, paintCollectionPicker } from './collection.js';

const signInDraftKey = 'strangers-coffee-retail.checkout-return.v1';
const draftKey = 'strangers-coffee-retail.checkout-details.v1';
const addressFields = ['address', 'town', 'postcode'];
const contactFields = ['name', 'email', 'phone', ...addressFields];
const maxDraftAge = 30 * 60 * 1000;
const sampleContact = { name: 'Jamie Reed', email: 'jamie@example.com', phone: '', address: '12 Example Lane', town: 'Norwich', postcode: 'NR2 1AA' };

function readDraft(key) {
  try {
    const draft = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    const age = Date.now() - draft?.at;
    const current = draft?.contact && age >= 0 && age < maxDraftAge;
    if (key === signInDraftKey || !current) sessionStorage.removeItem(key);
    if (current) return draft;
  } catch {}
  return null;
}

function saveCheckoutDraft(key, draft) {
  try { sessionStorage.setItem(key, JSON.stringify({ ...draft, at: Date.now() })); } catch {}
}

function clearCheckoutDraft() {
  try { sessionStorage.removeItem(draftKey); } catch {}
}

function lineSelections(lines) {
  return lines.map(({ id, size, grind, qty, unitPrice }) => ({ id, size, grind, qty, expectedUnitPrice: unitPrice }));
}

function sameSelection(first, second) {
  return first.length === second.length && first.every(line =>
    second.some(other => line.id === other.id && line.size === other.size && line.grind === other.grind && line.qty === other.qty && line.expectedUnitPrice === other.unitPrice));
}

function focusHeading(root, { pageTop = false } = {}) {
  const heading = root.querySelector('[data-checkout-focus], .retail-checkout-message h2, #retail-receipt-title');
  if (!heading) return;
  heading.focus({ preventScroll: true });
  if (pageTop) window.scrollTo({ top: 0, behavior: 'instant' });
  else if (heading.getBoundingClientRect().top < 0) heading.scrollIntoView({ block: 'nearest' });
}

export function setupRetailCheckout(root, { cafes, store, cartChanged, availability, refreshCatalogue, onMethodChange = () => {} }) {
  root.addEventListener('error', event => {
    const image = event.target;
    if (image.matches('img') && image.getAttribute('src') !== '/consumer-preview/assets/mark.svg') image.src = '/consumer-preview/assets/mark.svg';
  }, true);
  const header = document.getElementById('retail-checkout-heading');
  const cafeById = new Map(cafes.map(cafe => [cafe.id, cafe]));
  const defaultCafe = cafeById.has('dove-street') ? 'dove-street' : cafes[0]?.id;
  const returnDraft = readDraft(signInDraftKey);
  const sameTabDraft = readDraft(draftKey);
  const previous = pendingOrderAttempt();
  const contact = Object.fromEntries(contactFields.map(name => [name, '']));
  const dirty = new Set();
  const requestedMethod = fulfilmentMethod(new URLSearchParams(location.search).get('fulfilment'));
  let method = requestedMethod || 'delivery';
  if (requestedMethod) dirty.add('method');
  let cafe = defaultCafe;
  let collectionDate = '';
  let collectionSlot = null;
  const collectionAvailability = createCollectionAvailability(updateDetails);
  let auth = document.body.hasAttribute('data-retail-signed-in') || previous && previous.identity !== 'guest' ? 'loading' : 'guest';
  let accountIdentity;
  let savedProfile;
  let restoredDraft = false;
  let detailsFailure = '';
  let receiptIdentity;
  let sessionSequence = 0;
  let phase = '';
  let reviewed = null;
  let rejectedOrder;
  let posting = false;
  let trackingSequence = 0;
  let receipt = null;
  let trackingToken = '';
  let receiptReference;
  let summaryOpen = false;
  const diagnostics = setupCheckoutDiagnostics(document.querySelector('#checkout-diagnostics'), () =>
    availability.known && (phase === 'details' && formNow() || phase === 'review') ? phase : '');

  function formNow() {
    return root.querySelector('#retail-checkout-form');
  }

  function collectForm(form) {
    if (!form) return;
    for (const name of contactFields) contact[name] = form.elements[name].value.trim();
    method = form.elements.method.value;
    cafe = form.elements.cafe.value || cafe;
    collectionDate = form.elements.collectionDate.value;
  }

  function restoreDraft(draft) {
    if (!draft) return;
    restoredDraft = true;
    for (const name of contactFields) contact[name] = String(draft.contact[name] ?? '');
    const changed = Array.isArray(draft.dirty) ? draft.dirty : contactFields.filter(name => contact[name]);
    for (const name of changed) dirty.add(name);
    if (!requestedMethod || draft.requestedMethod == null || draft.requestedMethod === requestedMethod) {
      method = fulfilmentMethod(draft.method) || method;
    }
    cafe = cafeById.has(draft.cafe) ? draft.cafe : defaultCafe;
    collectionDate = draft.collectionDate ?? '';
    detailsFailure = draft.failure ?? '';
  }

  function keepDraft(key, owner) {
    collectForm(formNow());
    saveCheckoutDraft(key, { owner, contact, method, requestedMethod, cafe, collectionDate, dirty: [...dirty], failure: detailsFailure });
  }

  function paintSummary(lines, pricing, kind, unready = false) {
    const slot = root.querySelector('[data-checkout-summary]');
    if (!slot) return;
    const focus = slot.contains(document.activeElement) ? document.activeElement : null;
    slot.innerHTML = summary(lines, pricing, method, priceAction(kind, pricing, unready), {
      showEstimate: kind === 'review' && method === 'collection',
      showProgress: kind === 'details',
    });
    const toggle = slot.querySelector('[data-toggle-summary]');
    if (summaryOpen) {
      toggle.setAttribute('aria-expanded', 'true');
      toggle.closest('.retail-checkout-summary').classList.add('is-summary-open');
    }
    if (focus?.matches('[data-toggle-summary]')) toggle.focus({ preventScroll: true });
    if (focus?.matches('.retail-checkout-action button')) {
      const action = slot.querySelector('.retail-checkout-action button');
      const fallback = toggle.getClientRects().length ? toggle : slot.querySelector('#retail-summary-heading');
      (action.disabled ? fallback : action).focus({ preventScroll: true });
    }
  }

  function rememberContact(snapshot) {
    for (const name of contactFields) {
      if (!dirty.has(name) && !contact[name] && snapshot[name]) contact[name] = snapshot[name];
    }
    const form = formNow();
    if (!form) return;
    for (const name of contactFields) {
      const input = form.elements[name];
      if (!dirty.has(name) && !input.value && contact[name]) input.value = contact[name];
    }
  }

  function updateProfileHint() {
    const hint = root.querySelector('[data-saved-details]');
    if (!hint) return;
    const states = {
      loading: 'Checking your saved details…',
      ready: 'Your saved details are filled in. You can change them for this order.',
      guest: 'You can enter details and continue as a guest.',
    };
    hint.textContent = states[auth];
    if (auth === 'guest') {
      const signIn = document.createElement('a');
      signIn.href = '/account/?return_to=%2Fcheckout%2F';
      signIn.dataset.checkoutSignin = '';
      signIn.className = 'shop-link sc-link';
      signIn.textContent = 'Sign in';
      hint.append(' ', signIn);
    }
  }

  function savedAddress() {
    if (auth !== 'ready' || !savedProfile || !addressFields.every(name => savedProfile[name]?.trim())) return '';
    return addressFields.map(name => savedProfile[name].trim()).join(', ');
  }

  function updateSavedAddress(form) {
    const address = savedAddress();
    const typed = form.elements.address.value.trim().toLowerCase();
    const applied = address && addressFields.every(name => form.elements[name].value.trim() === savedProfile[name].trim());
    const suggest = Boolean(address && !applied && address.toLowerCase().includes(typed));
    const suggestion = form.querySelector('[data-checkout-address]');
    const addressText = suggestion.querySelector('span');
    if (addressText.textContent !== address) addressText.textContent = address;
    if (suggestion.hidden !== !suggest) {
      suggestion.hidden = !suggest;
      form.querySelector('[data-checkout-address-status]').textContent = suggest ? 'Saved address suggestion available.' : '';
    }
  }

  function updateSavedOptions(form, unready) {
    updateSavedAddress(form);
    const express = root.querySelector('.retail-checkout-express');
    express.hidden = auth !== 'ready' || !savedProfile?.name || (method === 'delivery' && !savedAddress());
    express.querySelector('button').disabled = unready;
  }

  function updateFulfilment(form) {
    const collect = method === 'collection';
    const address = root.querySelector('#retail-checkout-delivery');
    const collection = root.querySelector('#retail-checkout-collection');
    address.hidden = address.disabled = collect;
    collection.hidden = collection.disabled = !collect;
    collectionSlot = null;
    if (!collect) return;
    const schedule = collectionAvailability.load(collectionDate);
    if (!collectionDate && schedule.date) form.elements.collectionDate.value = collectionDate = schedule.date;
    collectionSlot = paintCollectionPicker(form, cafeById.get(cafe), schedule);
  }

  function updateDetails() {
    if (phase !== 'details') return;
    const form = formNow();
    const lines = store.cart();
    if (!lines.length) {
      if (form) {
        collectForm(form);
        renderDetails(root.contains(document.activeElement));
      }
      return;
    }
    if (!form) {
      renderDetails(root.contains(document.activeElement));
      return;
    }
    collectForm(form);
    updateFulfilment(form);
    const timing = form.querySelector('.retail-checkout-timing');
    if (timing.querySelector('.fulfilment-estimate').dataset.method !== method) timing.innerHTML = fulfilmentTiming(method);
    const deliveryCharge = store.totals('delivery').shipping;
    form.querySelector('[data-fulfilment-rate="delivery"]').textContent = deliveryCharge ? money(deliveryCharge) : 'Free';
    onMethodChange(method);
    const unavailable = lines.some(line => line.product.available === false);
    const notice = root.querySelector('[data-cart-message]');
    notice.hidden = !unavailable;
    const unready = !availability.known || unavailable || method === 'collection' && !collectionSlot;
    paintSummary(lines, store.totals(method), 'details', unready);
    updateSavedOptions(form, unready);
    if (availability.known) diagnostics.paint('details', 0);
  }

  // The page title changes with the stage. Each editable wording keeps its own fixed name (docs/shop-editor.md).
  function setTitle(text, place) {
    header.textContent = text;
    if (place) header.dataset.edit = 'checkout.' + place;
    else delete header.dataset.edit;
  }

  function renderDetails(focus = false, failure = detailsFailure) {
    detailsFailure = failure;
    phase = 'details';
    setTitle('Checkout', 'checkout-heading');
    const lines = store.cart();
    if (!lines.length) {
      root.innerHTML = emptyCheckoutMarkup;
      if (failure || store.notice) root.querySelector('.retail-checkout-message p').textContent = failure || store.notice;
      if (focus) focusHeading(root);
      return;
    }
    root.innerHTML = detailsStage({
      cafes, method, cafe, collectionDate, contact, signedIn: auth !== 'guest', deliveryCharge: store.totals('delivery').shipping,
    }, failure || store.notice);
    updateProfileHint();
    updateDetails();
    if (focus) focusHeading(root);
  }

  function orderCorrectionDraft({ payload, identity }, message) {
    // The live draft can also include delivery fields hidden during collection.
    const hasLocalDraft = reviewed?.payload === payload;
    return {
      owner: identity === 'guest' ? 'guest' : identity.email,
      contact: hasLocalDraft ? { ...contact } : payload.contact,
      method: payload.method,
      requestedMethod,
      cafe: hasLocalDraft ? cafe : payload.cafe,
      collectionDate: hasLocalDraft ? collectionDate : payload.collectionDate,
      dirty: [...contactFields, 'method', 'cafe'],
      failure: message,
    };
  }

  function renderOrderCorrection(draft) {
    restoreDraft(draft);
    reviewed = null;
    if (method === 'collection') collectionAvailability.reset();
    renderDetails(true);
  }

  function clearContact() {
    for (const name of contactFields) contact[name] = '';
    dirty.clear();
    restoredDraft = false;
    savedProfile = null;
    detailsFailure = '';
    reviewed = null;
    method = 'delivery';
    cafe = defaultCafe;
    collectionDate = '';
  }

  function refreshCart(requested, cartEdited = false) {
    // A shopper editing quantities from Review should see the updated total
    // when the cart closes, before being asked to place the order.
    if (cartEdited && phase === 'review' && reviewed && !sameSelection(reviewed.payload.lines, store.cart())) {
      reviewed = null;
      renderDetails(false, 'Your cart changed. Review your order again.');
      return;
    }
    const selected = fulfilmentMethod(requested);
    if (selected && method !== selected && (phase === 'details' || phase === 'review')) {
      method = selected;
      dirty.add('method');
      reviewed = null;
      const form = formNow();
      if (!form) {
        renderDetails();
        return;
      }
      form.elements.method.value = selected;
    }
    updateDetails();
  }

  function renderSessionGate(message) {
    phase = 'session';
    setTitle('Checkout', 'checkout-heading');
    root.hidden = false;
    root.innerHTML = `<div class="retail-checkout-message sc-panel"><h2 class="sc-title" tabindex="-1">Check your checkout session</h2><p class="sc-quiet">${html(message)}</p>
      <div class="retail-checkout-receipt-actions sc-buttons"><button class="sc-button" data-kind="quiet" type="button" data-checkout-recheck>Check again</button>
      <a class="sc-button" href="/account/?mode=login&amp;return_to=%2Fcheckout%2F">Sign in</a>
      <button class="sc-button" data-kind="quiet" type="button" data-checkout-guest>Continue as a guest</button></div></div>`;
  }

  function renderReview() {
    phase = 'review';
    const { payload, lines, pricing, collection } = reviewed;
    const selectCafe = payload.method === 'collection' ? cafeById.get(payload.cafe) : null;
    root.innerHTML = reviewStage({ contact: payload.contact, method: payload.method, cafe: selectCafe, collection });
    paintSummary(lines, pricing, 'review');
    focusHeading(root, { pageTop: true });
  }

  function renderRecovery(message) {
    phase = 'recovery';
    setTitle('Checkout', 'checkout-heading');
    const attempt = pendingOrderAttempt();
    if (attempt?.identity === 'account') {
      renderLegacyRecovery();
      focusHeading(root);
      return;
    }
    const guest = attempt?.identity === 'guest';
    const signIn = !guest && (auth !== 'ready' || attempt?.identity?.email !== accountIdentity?.email);
    const blocked = Boolean(attempt?.blocked) && !signIn;
    const payload = signIn ? null : attempt?.payload;
    const blockedMessage = attempt?.expired
      ? 'This saved attempt has expired. Check for the original order before starting another.'
      : 'This saved attempt can’t be retried. Check whether the order was already placed before starting another.';
    root.innerHTML = recoveryStage({
      message: signIn ? 'Sign in to the Strangers account that started this order to confirm the same attempt.'
        : blocked ? blockedMessage : message ?? 'Your test order was interrupted. Confirm the same attempt to check its outcome.',
      signIn,
      blocked,
      expired: attempt?.expired,
      count: payload?.lines.reduce((sum, line) => sum + (Number.isSafeInteger(line?.qty) && line.qty > 0 ? line.qty : 0), 0),
      method: fulfilmentMethod(payload?.method),
      total: signIn ? undefined : attempt?.total,
      guest,
    });
    focusHeading(root);
  }

  function renderReceipt(confirmed, focus = false) {
    phase = 'receipt';
    const orderPath = trackingPath(receipt.reference, trackingToken);
    const guestReceiptLink = guestReceiptPath(receipt.reference, trackingToken);
    if (requestedReceipt && guestReceiptLink) {
      setTitle('Your receipt');
      root.innerHTML = guestReceiptMarkup(receipt, orderPath);
    } else {
      if (confirmed) setTitle('Order confirmation', 'confirmation-heading');
      else setTitle('Track your order');
      root.innerHTML = receiptMarkup(receipt, {
        confirmed,
        trackingLink: trackingToken ? new URL(orderPath, window.location.origin).href : '',
        guestReceiptLink,
        guest: !receiptIdentity,
      });
    }
    if (focus) focusHeading(root, { pageTop: confirmed });
  }

  function trackingRefreshStatus() {
    return root.querySelector('[data-tracking-refresh]');
  }

  function startTrackingRefresh(control) {
    const bounds = root.getBoundingClientRect();
    const action = control.getBoundingClientRect();
    const focused = document.activeElement === control;
    const pending = document.createElement('div');
    pending.className = 'retail-tracking-refresh';
    pending.style.minBlockSize = `${bounds.height}px`;
    pending.style.paddingBlockStart = `${Math.max(0, Math.min(action.top - bounds.top, bounds.height - action.height))}px`;
    pending.innerHTML = '<p class="sc-quiet" role="status" tabindex="-1" data-tracking-refresh>Refreshing order status…</p>';
    // Keep the reader's place while the previous order details are removed.
    root.replaceChildren(pending);
    if (focused) trackingRefreshStatus().focus({ preventScroll: true });
  }

  function renderTrackingFailure(message) {
    const pending = trackingRefreshStatus();
    const focus = !pending || document.activeElement === pending;
    receipt = null;
    phase = 'tracking';
    root.hidden = false;
    setTitle('Track your order');
    const reference = receiptReference || requestedOrder;
    const guest = trackingToken || requestedToken;
    const help = guest && reference ? '/contact/?' + new URLSearchParams({ order: reference }) : '';
    root.innerHTML = `<div class="retail-checkout-message sc-panel"><h2 class="sc-title" tabindex="-1">Order unavailable</h2><p class="sc-quiet">${html(message)}</p>
      <div class="retail-checkout-receipt-actions sc-buttons"><button type="button" class="sc-button" data-retry-retail-tracking>Try again</button>
      ${help ? `<a class="sc-button" data-kind="quiet" href="${html(help)}">Get order help</a>` : '<a class="sc-button" data-kind="quiet" href="/account/#orders">My account</a>'}</div></div>`;
    if (focus) focusHeading(root);
  }

  async function loadReceipt(reference, token, identity) {
    const request = ++trackingSequence, session = sessionSequence;
    const current = () => request === trackingSequence && session === sessionSequence;
    const pending = trackingRefreshStatus();
    phase = 'tracking';
    root.hidden = false;
    if (!pending) {
      setTitle('Track your order');
      root.innerHTML = '<p class="retail-checkout-message sc-panel" role="status">Opening your order…</p>';
    }
    try {
      const result = await loadRetailOrder(reference, token, identity?.session);
      if (!current()) return;
      const focus = document.activeElement === pending;
      receipt = result.order;
      receiptReference = reference;
      receiptIdentity = identity?.email;
      trackingToken = token;
      renderReceipt(false, !pending);
      const feedback = root.querySelector('[data-track-feedback]');
      if (pending && feedback) feedback.textContent = 'Order status refreshed.';
      if (focus) {
        const action = root.querySelector('[data-checkout-refresh]');
        if (action) action.focus({ preventScroll: true });
        else focusHeading(root);
      }
    } catch (error) {
      if (!current()) return;
      renderTrackingFailure([401, 403, 404, 409].includes(error.status)
        ? token ? 'This private order link is invalid or has expired.' : 'We couldn’t open this order. Check your order link or open it from My account.'
        : 'We couldn’t load this order right now. Try again.');
    }
  }

  function renderLegacyRecovery() {
    phase = 'recovery';
    root.hidden = false;
    root.innerHTML = `<div class="retail-checkout-message sc-panel"><h2 class="sc-title" tabindex="-1">Check for your test order</h2>
      <p class="sc-quiet">Open your order history under the account that started this checkout. If the order is absent, you can start a new checkout.</p>
      <div class="retail-checkout-receipt-actions sc-buttons"><a class="sc-button" href="/account/#orders">My account</a>
      <button class="sc-button" data-kind="quiet" type="button" data-checkout-reset-attempt>Start a new checkout</button></div></div>`;
  }

  async function submit(currentAttempt, firstSubmission = false, gesture = performance.now()) {
    if (!currentAttempt || currentAttempt.blocked || posting) return;
    const guest = currentAttempt.identity === 'guest';
    const expectedSession = guest ? 'guest' : accountIdentity?.session;
    if (!guest && (auth !== 'ready' || currentAttempt.identity?.email !== accountIdentity?.email)) {
      renderRecovery();
      return;
    }
    posting = true;
    phase = 'processing';
    root.innerHTML = processingMarkup();
    focusHeading(root);
    diagnostics.paint('submit', gesture);
    const requestStarted = performance.now();
    const animation = matchMedia('(prefers-reduced-motion: reduce)').matches
      ? Promise.resolve() : new Promise(resolve => setTimeout(resolve, 860));
    try {
      const result = await placeRetailOrder(currentAttempt, expectedSession);
      diagnostics.stage('complete', performance.now() - requestStarted);
      await animation;
      receipt = result.order;
      receiptReference = result.order.reference;
      receiptIdentity = guest ? null : currentAttempt.identity.email;
      trackingToken = orderTokenPattern.test(result.claimToken ?? '') ? result.claimToken : '';
      if (!receiptIdentity || auth === 'ready' && receiptIdentity === accountIdentity?.email) {
        history.replaceState(history.state, '', trackingPath(receipt.reference, trackingToken));
      }
      store.consume(currentAttempt.payload.lines);
      clearOrderAttempt();
      clearCheckoutDraft();
      cartChanged();
      if (receiptIdentity && auth === 'ready' && receiptIdentity !== accountIdentity?.email) {
        receipt = null;
        receiptReference = null;
        clearContact();
        renderDetails(true, 'Your account changed. Open My account to view orders for the current account.');
      } else if (receiptIdentity && auth === 'unavailable') {
        receipt = null;
        receiptReference = null;
        clearContact();
        renderSessionGate('Sign in to view orders from your account.');
      } else {
        renderReceipt(true, true);
      }
    } catch (error) {
      diagnostics.stage('recover', performance.now() - requestStarted);
      if (!guest && (error.status === 401 || ['checkout_session_changed', 'checkout_session_unverified'].includes(error.code))) {
        // The gateway rejects this first submission before forwarding it. An earlier uncertain retry must keep its key.
        if (firstSubmission && error.code === 'checkout_session_unverified') clearOrderAttempt();
        void verifySession();
        return;
      }
      if (['idempotency_conflict', 'idempotency_expired'].includes(error.code)) {
        blockOrderAttempt();
        renderRecovery();
        return;
      }
      if ([400, 409, 422].includes(error.status)) {
        const draft = orderCorrectionDraft(currentAttempt, error.message);
        saveCheckoutDraft(draftKey, draft);
        clearOrderAttempt();
        await refreshCatalogue();
        store.refresh();
        cartChanged();
        if (guest) {
          renderOrderCorrection(draft);
        } else if (auth !== 'guest' && ['processing', 'recovery', 'session'].includes(phase)) {
          // Keep the rejected details private until the account is verified again.
          rejectedOrder = draft;
          if (!document.hidden) void verifySession();
        }
        return;
      }
      renderRecovery(error.status === 429 ? 'Checkout is busy. Wait a moment and confirm the same attempt.'
        : 'We couldn’t confirm your order. Try again to check the same test order without placing a duplicate.');
    } finally {
      posting = false;
    }
  }

  root.addEventListener('change', event => {
    if (phase !== 'details' || !event.target.form) return;
    dirty.add(event.target.name);
    if (['method', 'cafe', 'collectionDate'].includes(event.target.name)) updateDetails();
  });
  root.addEventListener('input', event => {
    const { form, name } = event.target;
    if (phase !== 'details' || !form) return;
    dirty.add(name);
    if (addressFields.includes(name)) updateSavedAddress(form);
  });

  root.addEventListener('submit', event => {
    const form = formNow();
    if (event.target !== form || phase !== 'details') return;
    event.preventDefault();
    if (auth !== 'ready' && auth !== 'guest') return;
    collectForm(form);
    if (method === 'collection') {
      updateFulfilment(form);
      if (!collectionSlot || !collectionDate) return;
    }
    for (const name of contactFields) form.elements[name].value = contact[name];
    if (!form.reportValidity()) return;
    if (method === 'delivery') {
      const postcode = contact.postcode.toUpperCase().replace(/ /g, '');
      contact.postcode = postcode.slice(0, -3) + ' ' + postcode.slice(-3);
    }
    store.refresh();
    const lines = store.cart();
    if (!availability.known || !lines.length || lines.some(line => line.product.available === false)) {
      cartChanged();
      return;
    }
    reviewed = {
      lines,
      identity: auth === 'guest' ? 'guest' : accountIdentity,
      pricing: store.totals(method),
      collection: collectionSlot ? { ...collectionSlot, date: collectionDate } : null,
      payload: {
        method,
        cafe: method === 'collection' ? cafe : null,
        ...(method === 'collection' && { collectionDate, collectionVersion: collectionSlot.version }),
        deliveryService: method === 'delivery' ? 'royal-mail-tracked-48' : null,
        contact: { ...contact, ...(method === 'collection' ? { address: '', town: '', postcode: '' } : {}) },
        lines: lineSelections(lines),
      },
    };
    detailsFailure = '';
    renderReview();
    diagnostics.paint('review', event.timeStamp);
  });

  root.addEventListener('click', async event => {
    const control = event.target.closest('button,a');
    if (!control || !root.contains(control)) return;
    if (control.hasAttribute('data-toggle-summary')) {
      summaryOpen = control.closest('.retail-checkout-summary').classList.toggle('is-summary-open');
      control.setAttribute('aria-expanded', String(summaryOpen));
    }
    if (control.hasAttribute('data-checkout-signin')) keepDraft(signInDraftKey, 'guest');
    if (control.hasAttribute('data-checkout-address') && savedAddress()) {
      const form = formNow();
      for (const name of addressFields) {
        form.elements[name].value = savedProfile[name].trim();
        dirty.add(name);
      }
      form.elements.address.focus();
      updateSavedAddress(form);
      form.querySelector('[data-checkout-address-status]').textContent = 'Saved address filled in.';
    }
    if (control.hasAttribute('data-checkout-express')) formNow().requestSubmit();
    if (control.hasAttribute('data-retry-collection')) {
      formNow().elements.collectionDate.focus({ preventScroll: true });
      collectionAvailability.reset();
      updateDetails();
    }
    if (control.hasAttribute('data-checkout-sample')) {
      const form = formNow();
      for (const [name, value] of Object.entries(sampleContact)) {
        form.elements[name].value = value;
        dirty.add(name);
      }
      collectForm(form);
      form.elements.name.focus();
    }
    if (control.hasAttribute('data-checkout-edit')) {
      renderDetails();
      focusHeading(root, { pageTop: true });
    }
    if (control.hasAttribute('data-checkout-recheck')) void verifySession();
    if (control.hasAttribute('data-checkout-reset-attempt')) {
      const attempt = pendingOrderAttempt();
      if (attempt?.identity === 'account' || attempt?.expired) {
        clearOrderAttempt();
        clearCheckoutDraft();
        clearContact();
        if (attempt.identity === 'guest') renderDetails(true);
        else void verifySession();
      }
    }
    if (control.hasAttribute('data-checkout-guest')) {
      ++sessionSequence;
      auth = 'guest';
      accountIdentity = null;
      rejectedOrder = null;
      clearContact();
      renderDetails(true);
    }
    if (control.hasAttribute('data-place-retail-order') && phase === 'review' && !posting) {
      if (!reviewed || reviewed.identity !== (auth === 'guest' ? 'guest' : accountIdentity) || auth === 'loading') return;
      store.refresh();
      const lines = store.cart();
      if (!availability.known || lines.some(line => line.product.available === false) || !sameSelection(reviewed.payload.lines, lines)) {
        cartChanged();
        renderDetails(true, 'Your cart changed. Review your order again.');
        return;
      }
      const currentPricing = store.totals(reviewed.payload.method);
      if (currentPricing.shipping !== reviewed.pricing.shipping || currentPricing.total !== reviewed.pricing.total) {
        cartChanged();
        renderDetails(true, 'Delivery costs changed. Review your order again.');
        return;
      }
      const existingAttempt = pendingOrderAttempt();
      void submit(prepareOrderAttempt(reviewed.payload, reviewed.identity, reviewed.pricing.total), !existingAttempt, event.timeStamp);
    }
    if (control.hasAttribute('data-retry-retail-order')) {
      const attempt = pendingOrderAttempt();
      if (attempt?.expired) renderRecovery();
      else void submit(attempt, false, event.timeStamp);
    }
    if (control.hasAttribute('data-checkout-refresh') || control.hasAttribute('data-retry-retail-tracking')) {
      const reference = receiptReference || requestedOrder;
      const token = trackingToken || requestedToken;
      if (!reference) return;
      startTrackingRefresh(control);
      if (token) await loadReceipt(reference, token);
      else await verifySession();
    }
    if (control.hasAttribute('data-copy-tracking')) {
      const fallback = root.querySelector('[data-tracking-fallback]');
      const input = fallback.querySelector('input');
      const feedback = root.querySelector('[data-tracking-copied]');
      try {
        await navigator.clipboard.writeText(input.value);
        feedback.textContent = 'Private order link copied.';
      } catch {
        fallback.hidden = false;
        input.focus();
        input.select();
      }
    }
    if (control.hasAttribute('data-download-guest-receipt') && receiptReference && trackingToken) {
      const feedback = root.querySelector('[data-guest-pdf-feedback]');
      const reference = receiptReference;
      control.disabled = true;
      feedback.hidden = false;
      feedback.textContent = 'Preparing your PDF…';
      try {
        const pdf = await downloadGuestReceipt(reference, trackingToken);
        if (!control.isConnected || root.hidden) return;
        const url = URL.createObjectURL(pdf);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'strangers-receipt-' + reference + '.pdf';
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        feedback.hidden = true;
      } catch (error) {
        feedback.textContent = error.name === 'Error' ? error.message : 'Your PDF couldn’t be downloaded. Try again.';
      } finally {
        control.disabled = false;
      }
    }
  });

  const url = new URL(window.location.href);
  const requestedOrder = url.searchParams.get('order');
  const token = url.hash.slice(1);
  const requestedToken = orderTokenPattern.test(token) ? token : '';
  const requestedReceipt = url.searchParams.get('receipt') === '1';

  function suspendSession() {
    if (auth === 'guest') return;
    ++sessionSequence;
    if (!trackingRefreshStatus()) root.hidden = true;
    auth = 'loading';
  }

  async function verifySession() {
    if (auth === 'guest') return;
    suspendSession();
    const sequence = sessionSequence;
    let account;
    try { account = await getServerAccount(); } catch {}
    if (sequence !== sessionSequence) return;
    const email = account?.identity?.email, session = account?.profileSession;
    const active = pendingOrderAttempt();
    const signedReceipt = !trackingToken && (requestedOrder || (['receipt', 'tracking'].includes(phase) && receiptReference));
    root.hidden = false;
    if (active?.identity === 'account' && !signedReceipt) {
      renderLegacyRecovery();
      return;
    }
    if (!email || !/^[a-f0-9]{64}$/.test(session ?? '')) {
      auth = 'unavailable';
      accountIdentity = null;
      receipt = null;
      clearContact();
      if (signedReceipt) {
        renderTrackingFailure('Sign in to the account for this order or use its tracking link.');
      } else if (active && active.identity !== 'guest') {
        renderRecovery();
      } else {
        renderSessionGate('Sign in to use your saved details, or continue as a guest with new details.');
      }
      return;
    }

    auth = 'ready';
    const unchanged = accountIdentity?.session === session;
    const changed = !!accountIdentity && !unchanged;
    if (!unchanged) accountIdentity = { session, email };
    if (signedReceipt) {
      if (receiptIdentity && receiptIdentity !== email) {
        renderTrackingFailure('Open this order from the Strangers account that placed it.');
        return;
      }
      await loadReceipt(signedReceipt, '', accountIdentity);
      if (sequence === sessionSequence && receipt && !requestedOrder) {
        history.replaceState(history.state, '', trackingPath(receipt.reference));
      }
      return;
    }
    const correction = rejectedOrder;
    rejectedOrder = null;
    if (correction?.owner === email) {
      savedProfile = { ...account.profile, email };
      renderOrderCorrection(correction);
      return;
    }
    const changedAccount = changed || Boolean(correction);
    if (changedAccount) clearContact();
    if (active && !posting) {
      renderRecovery();
      return;
    }
    if (posting && phase === 'processing') return;
    if ((phase === 'receipt' || phase === 'review') && !changedAccount) return;
    if (!restoredDraft && (!phase || phase === 'session')) {
      restoreDraft(returnDraft ?? (sameTabDraft?.owner === email ? sameTabDraft : null));
    }
    savedProfile = { ...account.profile, email };
    if (phase !== 'details' || changedAccount) {
      renderDetails(false, changedAccount ? 'Your account changed. Review your new checkout details.' : detailsFailure);
    }
    const form = formNow();
    if (form && (!restoredDraft || changedAccount)) {
      if (!dirty.has('method')) form.elements.method.value = method = savedProfile.method === 'collection' ? 'collection' : 'delivery';
      if (!dirty.has('cafe')) form.elements.cafe.value = cafe = cafeById.has(savedProfile.cafe) ? savedProfile.cafe : defaultCafe;
    }
    rememberContact(savedProfile);
    updateDetails();
    updateProfileHint();
  }

  function resumeSession() {
    if (auth !== 'guest') void verifySession();
  }

  if (requestedOrder && !orderReferencePattern.test(requestedOrder)) {
    setTitle('Track your order');
    root.innerHTML = '<div class="retail-checkout-message sc-panel"><h2 class="sc-title" tabindex="-1">Invalid tracking link</h2><p class="sc-quiet">Check the link or open your order from My account.</p><a class="sc-button" href="/account/#orders">My account</a></div>';
    return refreshCart;
  }

  if (requestedOrder && requestedToken) {
    auth = 'guest';
    void loadReceipt(requestedOrder, requestedToken);
  } else if (requestedOrder) {
    auth = 'loading';
    void verifySession();
  } else if (previous?.identity === 'account') {
    renderLegacyRecovery();
  } else if (previous?.identity === 'guest') {
    auth = 'guest';
    renderRecovery();
  } else if (auth === 'guest') {
    restoreDraft(returnDraft ?? (sameTabDraft?.owner === 'guest' ? sameTabDraft : null));
    renderDetails();
  } else {
    root.innerHTML = '<p class="sc-panel" role="status">Checking your checkout session…</p>';
    void verifySession();
  }
  window.addEventListener('pagehide', () => {
    const owner = auth === 'guest' ? 'guest' : accountIdentity?.email;
    if (owner && ['details', 'review'].includes(phase)) keepDraft(draftKey, owner);
    if (auth === 'guest' && trackingToken && receiptReference) {
      root.hidden = true;
      root.replaceChildren();
      receipt = null;
      ++trackingSequence;
    } else suspendSession();
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    if (auth === 'guest' && trackingToken && receiptReference) void loadReceipt(receiptReference, trackingToken);
    else resumeSession();
  });
  window.addEventListener('blur', suspendSession);
  window.addEventListener('focus', resumeSession);
  window.addEventListener('popstate', resumeSession);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspendSession();
    else resumeSession();
  });
  window.addEventListener('storage', event => {
    if (event.key !== authChangeKey || auth === 'guest') return;
    if (document.hidden) suspendSession();
    else resumeSession();
  });
  return refreshCart;
}
