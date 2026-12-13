import { authChangeKey, getServerAccount } from './account.js';
import { clearOrderAttempt, downloadGuestReceipt, guestReceiptPath, loadRetailOrder, orderReferencePattern, orderTokenPattern, pendingOrderAttempt, placeRetailOrder, prepareOrderAttempt, trackingPath } from './beta-orders.js';
import { detailsStage, emptyCheckoutMarkup, fulfilmentEstimate, fulfilmentMethod, priceAction, processingMarkup, progress, reviewStage, summary } from './checkout.js';
import { escapeHtml as html } from './html.js';
import { guestReceiptMarkup, receiptMarkup } from './order-confirmation.js';
import { money } from './store.js';
import { createCollectionAvailability, paintCollectionPicker } from './collection.js';

const draftKey = 'strangers-coffee-retail.checkout-return.v1';
const contactFields = ['name', 'email', 'phone', 'address', 'town', 'postcode'];
const maxDraftAge = 30 * 60 * 1000;
const sampleContact = { name: 'Jamie Reed', email: 'jamie@example.com', phone: '', address: '12 Example Lane', town: 'Norwich', postcode: 'NR2 1AA' };

function readReturnDraft() {
  try {
    const draft = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null');
    sessionStorage.removeItem(draftKey);
    if (draft?.contact && Date.now() - draft.at < maxDraftAge) return draft;
  } catch {}
  return null;
}

function saveReturnDraft(draft) {
  try { sessionStorage.setItem(draftKey, JSON.stringify({ ...draft, at: Date.now() })); } catch {}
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
  const returnDraft = readReturnDraft();
  const previous = pendingOrderAttempt();
  const resumed = returnDraft;
  const contact = Object.fromEntries(contactFields.map(name => [name, String(resumed?.contact?.[name] ?? '')]));
  const dirty = new Set(contactFields.filter(name => contact[name]));
  const requestedMethod = fulfilmentMethod(new URLSearchParams(location.search).get('fulfilment'));
  let method = fulfilmentMethod(resumed?.method) || requestedMethod || 'delivery';
  if (requestedMethod && !resumed) dirty.add('method');
  let cafe = cafeById.has(resumed?.cafe) ? resumed.cafe : defaultCafe;
  let collectionDate = resumed?.collectionDate ?? '';
  let collectionSlot = null;
  const collectionAvailability = createCollectionAvailability(updateDetails);
  let auth = document.body.hasAttribute('data-retail-signed-in') || previous && previous.identity !== 'guest' ? 'loading' : 'guest';
  let accountIdentity;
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

  function paintSummary(lines, pricing, kind, unready = false) {
    const slot = root.querySelector('[data-checkout-summary]');
    if (!slot) return;
    const focus = slot.contains(document.activeElement) ? document.activeElement : null;
    slot.innerHTML = summary(lines, pricing, method, priceAction(kind, pricing, unready), {
      showEstimate: kind !== 'details',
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
      signIn.textContent = 'Sign in';
      hint.append(' ', signIn);
    }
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
    const estimate = form.querySelector('.fulfilment-estimate');
    if (estimate.dataset.method !== method) {
      estimate.dataset.method = method;
      estimate.textContent = fulfilmentEstimate(method);
    }
    const deliveryCharge = store.totals('delivery').shipping;
    form.querySelector('[data-fulfilment-rate="delivery"]').textContent = deliveryCharge ? money(deliveryCharge) : 'Free';
    onMethodChange(method);
    const unavailable = lines.some(line => line.product.available === false);
    const notice = root.querySelector('[data-cart-message]');
    notice.hidden = !unavailable;
    paintSummary(lines, store.totals(method), 'details', !availability.known || unavailable || method === 'collection' && !collectionSlot);
  }

  function renderDetails(focus = false, failure = '') {
    phase = 'details';
    header.textContent = 'Checkout';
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

  function renderOrderCorrection(payload, message) {
    // The live draft can also include delivery fields hidden during collection.
    const hasLocalDraft = reviewed?.payload === payload;
    for (const name of contactFields) {
      if (!hasLocalDraft) contact[name] = String(payload.contact[name] ?? '');
      dirty.add(name);
    }
    if (!hasLocalDraft) {
      method = fulfilmentMethod(payload.method) || 'delivery';
      cafe = cafeById.has(payload.cafe) ? payload.cafe : defaultCafe;
      collectionDate = method === 'collection' ? payload.collectionDate ?? '' : '';
    }
    dirty.add('method');
    reviewed = null;
    if (method === 'collection') {
      dirty.add('cafe');
      collectionAvailability.reset();
    }
    renderDetails(true, message);
  }

  function clearContact() {
    for (const name of contactFields) contact[name] = '';
    dirty.clear();
    reviewed = null;
    method = 'delivery';
    cafe = defaultCafe;
    collectionDate = '';
  }

  function refreshCart(requested) {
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
    header.textContent = 'Checkout';
    root.hidden = false;
    root.innerHTML = `<div class="retail-checkout-message"><h2 tabindex="-1">Check your checkout session</h2><p>${html(message)}</p>
      <div class="retail-checkout-receipt-actions"><button class="button outline" type="button" data-checkout-recheck>Check again</button>
      <a class="button" href="/account/?mode=login&amp;return_to=%2Fcheckout%2F">Sign in</a>
      <button class="button outline" type="button" data-checkout-guest>Continue as a guest</button></div></div>`;
  }

  function renderReview() {
    phase = 'review';
    const { payload, lines, pricing, collection } = reviewed;
    const selectCafe = payload.method === 'collection' ? cafeById.get(payload.cafe) : null;
    root.innerHTML = reviewStage({ contact: payload.contact, method: payload.method, cafe: selectCafe, collection });
    paintSummary(lines, pricing, 'review');
    focusHeading(root, { pageTop: true });
  }

  function renderRecovery(message = 'Try again to confirm the same test order. You won’t create a duplicate from this attempt.', signIn = false) {
    phase = 'recovery';
    header.textContent = 'Checkout';
    root.innerHTML = `${progress(1)}<section class="retail-checkout-message" aria-labelledby="retail-recover-heading">
      <h2 id="retail-recover-heading" tabindex="-1">Confirm your test order</h2>
      <p>${html(message)}</p>
      ${signIn ? '<a class="button" href="/account/?mode=login&amp;return_to=%2Fcheckout%2F">Sign in to continue</a> <button type="button" class="button outline" data-checkout-recheck>Check again</button>' : '<button type="button" class="button" data-retry-retail-order>Confirm order</button>'}
    </section>`;
    focusHeading(root);
  }

  function renderReceipt(confirmed, focus = false) {
    phase = 'receipt';
    const orderPath = trackingPath(receipt.reference, trackingToken);
    const guestReceiptLink = guestReceiptPath(receipt.reference, trackingToken);
    if (requestedReceipt && guestReceiptLink) {
      header.textContent = 'Your receipt';
      root.innerHTML = guestReceiptMarkup(receipt, orderPath);
    } else {
      header.textContent = confirmed ? 'Order confirmation' : 'Track your order';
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
    pending.innerHTML = '<p role="status" tabindex="-1" data-tracking-refresh>Refreshing order status…</p>';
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
    header.textContent = 'Track your order';
    const reference = receiptReference || requestedOrder;
    const guest = trackingToken || requestedToken;
    const help = guest && reference ? '/contact/?' + new URLSearchParams({ order: reference }) : '';
    root.innerHTML = `<div class="retail-checkout-message"><h2 tabindex="-1">Order unavailable</h2><p>${html(message)}</p>
      <div class="retail-checkout-receipt-actions"><button type="button" class="button" data-retry-retail-tracking>Try again</button>
      ${help ? `<a class="button outline" href="${html(help)}">Get order help</a>` : '<a class="button outline" href="/account/#orders">My account</a>'}</div></div>`;
    if (focus) focusHeading(root);
  }

  async function loadReceipt(reference, token, identity) {
    const request = ++trackingSequence, session = sessionSequence;
    const current = () => request === trackingSequence && session === sessionSequence;
    const pending = trackingRefreshStatus();
    phase = 'tracking';
    root.hidden = false;
    if (!pending) {
      header.textContent = 'Track your order';
      root.innerHTML = '<p class="retail-checkout-message" role="status">Opening your order…</p>';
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
    root.innerHTML = `<div class="retail-checkout-message"><h2 tabindex="-1">Check for your test order</h2>
      <p>Open your order history under the account that started this checkout. If the order is absent, you can start a new checkout.</p>
      <div class="retail-checkout-receipt-actions"><a class="button" href="/account/#orders">My account</a>
      <button class="button outline" type="button" data-checkout-reset-attempt>Start a new checkout</button></div></div>`;
  }

  async function submit(currentAttempt, firstSubmission = false) {
    if (!currentAttempt || posting) return;
    const guest = currentAttempt.identity === 'guest';
    const expectedSession = guest ? 'guest' : accountIdentity?.session;
    if (!guest && (auth !== 'ready' || currentAttempt.identity?.email !== accountIdentity?.email)) {
      renderRecovery('Sign in to the Strangers account that started this order to confirm the same attempt.', true);
      return;
    }
    posting = true;
    phase = 'processing';
    root.innerHTML = processingMarkup();
    focusHeading(root);
    const animation = matchMedia('(prefers-reduced-motion: reduce)').matches
      ? Promise.resolve() : new Promise(resolve => setTimeout(resolve, 860));
    try {
      const result = await placeRetailOrder(currentAttempt, expectedSession);
      receipt = result.order;
      receiptReference = result.order.reference;
      receiptIdentity = guest ? null : currentAttempt.identity.email;
      trackingToken = orderTokenPattern.test(result.claimToken ?? '') ? result.claimToken : '';
      store.consume(currentAttempt.payload.lines);
      clearOrderAttempt();
      cartChanged();
      await animation;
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
        if (!receiptIdentity || auth === 'ready') history.replaceState(history.state, '', trackingPath(receipt.reference, trackingToken));
        renderReceipt(true, true);
      }
    } catch (error) {
      if (!guest && (error.status === 401 || ['checkout_session_changed', 'checkout_session_unverified'].includes(error.code))) {
        // The gateway rejects this first submission before forwarding it. An earlier uncertain retry must keep its key.
        if (firstSubmission && error.code === 'checkout_session_unverified') clearOrderAttempt();
        void verifySession();
        return;
      }
      if ([400, 409, 422].includes(error.status) && error.code !== 'idempotency_conflict') {
        clearOrderAttempt();
        await refreshCatalogue();
        store.refresh();
        cartChanged();
        if (guest) {
          renderOrderCorrection(currentAttempt.payload, error.message);
        } else if (auth !== 'guest' && ['processing', 'recovery', 'session'].includes(phase)) {
          // Keep the rejected details private until the account is verified again.
          rejectedOrder = { email: currentAttempt.identity.email, payload: currentAttempt.payload, message: error.message };
          if (!document.hidden) void verifySession();
        }
        return;
      }
      renderRecovery(error.status === 429 ? 'Checkout is busy. Wait a moment and try the same order again.'
        : 'We couldn’t confirm your order. Try again to check the same test order.');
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
    if (phase === 'details' && event.target.form) dirty.add(event.target.name);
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
    renderReview();
  });

  root.addEventListener('click', async event => {
    const control = event.target.closest('button,a');
    if (!control || !root.contains(control)) return;
    if (control.hasAttribute('data-toggle-summary')) {
      summaryOpen = control.closest('.retail-checkout-summary').classList.toggle('is-summary-open');
      control.setAttribute('aria-expanded', String(summaryOpen));
    }
    if (control.hasAttribute('data-checkout-signin')) {
      collectForm(formNow());
      saveReturnDraft({ contact, method, cafe, collectionDate });
    }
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
    if (control.hasAttribute('data-checkout-reset-attempt') && pendingOrderAttempt()?.identity === 'account') {
      clearOrderAttempt();
      clearContact();
      void verifySession();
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
      void submit(prepareOrderAttempt(reviewed.payload, reviewed.identity), !existingAttempt);
    }
    if (control.hasAttribute('data-retry-retail-order')) void submit(pendingOrderAttempt());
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
        renderRecovery('Sign in to the Strangers account that started this order to confirm the same attempt.', true);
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
    if (correction?.email === email) {
      renderOrderCorrection(correction.payload, correction.message);
      return;
    }
    const changedAccount = changed || Boolean(correction);
    if (changedAccount) clearContact();
    if (active && !posting) {
      const sameAccount = active.identity === 'guest' || active.identity?.email === email;
      renderRecovery(sameAccount ? undefined : 'Sign in to the Strangers account that started this order to confirm the same attempt.', !sameAccount);
      return;
    }
    if (posting && phase === 'processing') return;
    if ((phase === 'receipt' || phase === 'review') && !changedAccount) return;
    if (phase !== 'details' || changedAccount) renderDetails(false, changedAccount ? 'Your account changed. Review your new checkout details.' : '');
    const profile = { ...account.profile, email };
    const form = formNow();
    if (form && (!resumed || changedAccount)) {
      if (!dirty.has('method')) form.elements.method.value = method = profile.method === 'collection' ? 'collection' : 'delivery';
      if (!dirty.has('cafe')) form.elements.cafe.value = cafe = cafeById.has(profile.cafe) ? profile.cafe : defaultCafe;
    }
    rememberContact(profile);
    updateDetails();
    updateProfileHint();
  }

  function resumeSession() {
    if (auth !== 'guest') void verifySession();
  }

  if (requestedOrder && !orderReferencePattern.test(requestedOrder)) {
    header.textContent = 'Track your order';
    root.innerHTML = '<div class="retail-checkout-message"><h2 tabindex="-1">Invalid tracking link</h2><p>Check the link or open your order from My account.</p><a class="button" href="/account/#orders">My account</a></div>';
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
    renderDetails();
  } else {
    root.innerHTML = '<p role="status">Checking your checkout session…</p>';
    void verifySession();
  }
  window.addEventListener('pagehide', () => {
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
