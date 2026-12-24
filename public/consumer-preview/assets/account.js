import { authChangeKey, orderImagePath, receiptPath, receiptRoute } from './account-store.js';
import { lineOptions } from './checkout.js';
import { escapeHtml as html } from './html.js';
import { availability, products } from './products.js';
import { shopBase } from './product-paths.js';
import { money } from './store.js';

const dateFormat = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Europe/London' });
const profileGroups = [
  { label: 'Full name', fields: ['name'] },
  { label: 'Phone number', fields: ['phone'] },
  { label: 'Delivery address', fields: ['address', 'town', 'postcode'] },
  { label: 'Delivery and collection preference', fields: ['method', 'cafe'] },
];
const profileFields = profileGroups.flatMap(group => group.fields);
const profileSaveLock = 'strangers-retail.profile-save';
export { authChangeKey };
const fallbackImage = '/consumer-preview/assets/mark.svg';
const orderReference = /^SC-[A-F0-9]{8}$/;

const statusLabels = {
  placed: 'Confirmed', preparing: 'Preparing', ready: 'Ready', dispatched: 'On its way', completed: 'Completed', cancelled: 'Cancelled',
};
const deliveryServices = {
  'royal-mail-tracked-24': 'Royal Mail Tracked 24',
  'royal-mail-tracked-48': 'Royal Mail Tracked 48',
};
const currentProduct = id => products.find(product => product.id === id);

function dateMarkup(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `<time datetime="${date.toISOString()}">${dateFormat.format(date)}</time>` : '';
}

function orderStatus(order) {
  return Object.hasOwn(statusLabels, order.status) ? order.status : 'placed';
}

export function isTestOrder(order) {
  return order.paymentMode === 'test' || order.paymentStatus === 'test' || order.preview === true;
}

export function deliveryServiceLabel(service) {
  if (typeof service !== 'string') return '';
  const label = service.trim();
  if (Object.hasOwn(deliveryServices, label)) return deliveryServices[label];
  return /^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(label) ? '' : label;
}

export function trackingLink(order, status) {
  const { carrier, number } = order.tracking ?? {};
  if (!['dispatched', 'completed'].includes(status) || order.method !== 'delivery' || carrier !== 'royal-mail' || typeof number !== 'string' || !/^[A-Z0-9]{8,30}$/i.test(number)) return '';
  return `https://www.royalmail.com/track-your-item#/tracking-results/${number.toUpperCase()}`;
}

function fulfilmentLabel(status, collection) {
  if (status === 'ready') return collection ? 'Ready to collect' : 'Packed';
  if (status === 'completed') return collection ? 'Collected' : 'Delivered';
  return statusLabels[status];
}

function orderActivity(order, status, open) {
  const collection = order.method === 'collection';
  const times = new Map([['placed', order.createdAt]]);
  if (!collection && order.tracking?.shippedAt) times.set('dispatched', order.tracking.shippedAt);
  if (Array.isArray(order.timeline)) {
    for (const event of order.timeline) {
      if (event?.at && Object.hasOwn(statusLabels, event.status)) times.set(event.status, event.at);
    }
  }
  const events = [...times].map(([id, date]) => ({ id, date, timestamp: Date.parse(date) }))
    .filter(event => Number.isFinite(event.timestamp))
    .sort((a, b) => b.timestamp - a.timestamp);
  if (!events.length) return '';
  return `<details class="account-order-activity"${open ? ' open' : ''}>
    <summary>Order activity <span class="account-order-chevron" aria-hidden="true"></span></summary>
    <ol class="account-timeline">
      ${events.map(({ id, date }) => `<li${id === status ? ' aria-current="step"' : ''}>
        <strong>${id === 'dispatched' ? 'Dispatched' : fulfilmentLabel(id, collection)}</strong>${dateMarkup(date)}
      </li>`).join('')}
    </ol>
  </details>`;
}

function hasVariant(product, line) {
  return product && product.available !== false && Object.hasOwn(product.prices, line.size) && product.grinds.includes(line.grind)
    && Number.isSafeInteger(product.prices[line.size]) && product.prices[line.size] >= 0
    && Number.isInteger(line.qty) && line.qty > 0 && line.qty <= 99;
}

function reorderOptions(order) {
  const { lines } = order;
  if (orderStatus(order) === 'cancelled') return { available: 0, unavailable: [] };
  if (!availability.known) return { available: lines.length, unavailable: [] };
  const unavailable = lines.filter(line => !hasVariant(currentProduct(line.id), line));
  return {
    available: lines.length - unavailable.length,
    unavailable: unavailable.map(line => {
      const profile = currentProduct(line.id)?.profile ?? line.product.profile;
      const similar = profile && products.find(product => product.id !== line.id && product.profile === profile && hasVariant(product, line));
      return { line, similar };
    }),
  };
}

function reorderAlternatives(unavailable) {
  return unavailable.length ? `<div class="account-reorder-options">
    <h4>Some items are unavailable</h4>
    <ul>${unavailable.map(({ line, similar }) => `<li><span>${html(line.product.name)} · ${html(lineOptions(line))}</span>
      ${similar ? `<button type="button" class="text-button" data-product="${html(similar.id)}">Try ${html(similar.name)}</button>` : '<a class="text-button" href="/coffee/">Browse coffees</a>'}</li>`).join('')}</ul>
  </div>` : '';
}

function reorderButton(reference, available, unavailable) {
  if (!available) return '';
  const label = unavailable.length ? 'Reorder available items' : 'Order again';
  return `<button type="button" class="button outline" data-account-reorder="${html(reference)}" aria-label="${label} from ${html(reference)}">${label}</button>`;
}

function updateOrderAvailability(history, orders) {
  const current = new Map(orders.map(order => [order.reference, order]));
  const template = document.createElement('template');
  // Refresh only the stock-dependent content so open records and links keep their focus.
  for (const entry of history.querySelectorAll('[data-order-reference]')) {
    const order = current.get(entry.dataset.orderReference);
    const actions = entry.querySelector('.account-order-actions');
    const quick = entry.parentElement.querySelector('[data-account-quick]');
    if (!order || !actions || !quick) continue;
    const { available, unavailable } = reorderOptions(order);
    template.innerHTML = reorderAlternatives(unavailable) + reorderButton(order.reference, available, unavailable);
    const nextOptions = template.content.querySelector('.account-reorder-options');
    const previousOptions = entry.querySelector('.account-reorder-options');
    const nextButton = template.content.querySelector('[data-account-reorder]');
    const previousButton = quick.querySelector('[data-account-reorder]');
    const focused = document.activeElement;
    let needsFocus = false;

    if (!previousOptions?.isEqualNode(nextOptions)) {
      needsFocus = previousOptions?.contains(focused) ?? false;
      previousOptions?.remove();
      if (nextOptions) actions.before(nextOptions);
    }
    if (previousButton && nextButton) {
      previousButton.textContent = nextButton.textContent;
      previousButton.setAttribute('aria-label', nextButton.getAttribute('aria-label'));
    } else if (nextButton) {
      quick.prepend(nextButton);
    } else if (previousButton) {
      needsFocus ||= previousButton === focused;
      previousButton.remove();
    }
    quick.hidden = !nextButton;
    if (needsFocus) entry.querySelector('.account-order-summary')?.focus();
  }
}

function orderMarkup(order, { latest, open, activityOpen }) {
  const { reference, createdAt, method, cafe, pricing, lines } = order;
  const collection = method === 'collection';
  const label = collection ? 'Collection' : 'UK delivery';
  const status = orderStatus(order);
  const statusLabel = fulfilmentLabel(status, collection);
  const heading = status === 'cancelled' || status === 'placed' ? `Order ${statusLabel.toLowerCase()}` : statusLabel;
  const contactAddress = method === 'delivery' && order.contact?.address
    ? [order.contact.address, order.contact.town, order.contact.postcode].filter(Boolean) : [];
  const destination = collection ? [cafe?.name, cafe?.address].filter(Boolean) : contactAddress;
  const { available, unavailable } = reorderOptions(order);
  const testOrder = isTestOrder(order);
  const tracking = trackingLink(order, status);
  const orderHelp = orderReference.test(reference) ? `/contact/?order=${encodeURIComponent(reference)}` : '';
  const service = status === 'cancelled' ? '' : collection ? cafe?.name : deliveryServiceLabel(order.deliveryService);
  const orderCopy = `<span class="account-order-copy"><strong>${html(reference)}</strong>
    <small>${dateMarkup(createdAt)} · ${label}${testOrder ? ' · Test order' : ''}</small></span>`;
  const trackLabel = status === 'completed' ? 'View tracking' : 'Track parcel';
  const track = tracking ? `<a class="button${status === 'completed' ? ' outline' : ''} account-track" href="${tracking}" target="_blank" rel="noopener noreferrer" aria-label="${trackLabel} with Royal Mail (opens in a new tab)">${trackLabel} <span aria-hidden="true"></span></a>` : '';
  const help = orderHelp ? `<a class="button outline" href="${orderHelp}">Get order help</a>` : '';
  const primary = status === 'cancelled' ? help : status === 'dispatched' ? track : '';
  const testNote = testOrder ? '<p>No payment was taken for this test order.</p>' : '';
  const latestSummary = `<div class="account-featured-status" data-status="${status}">
      <div><h4>${heading}</h4>${service ? `<p>${html(service)}</p>` : ''}${testNote}</div>
      ${primary}
    </div>
    <div class="account-featured-meta">${orderCopy}<span class="account-order-total"><small>Order total</small><strong>${money(pricing.total)}</strong></span></div>`;
  const reorderQuick = `<div class="account-reorder-quick" data-account-quick ${available ? '' : 'hidden'}>
    ${reorderButton(reference, available, unavailable)}
    ${latest ? '<p>Review your cart at today’s prices.</p>' : ''}
  </div>`;
  return `<li class="account-order${latest ? ' account-order-latest' : ''}">
    ${latest ? latestSummary + reorderQuick : ''}
    <details class="account-order-record" data-order-reference="${html(reference)}"${open ? ' open' : ''}>
      <summary class="account-order-summary">
        ${latest ? '<span>Order details</span>' : `${orderCopy}<span class="account-order-price">
          <span class="account-order-status" data-status="${status}">${statusLabel}</span>
          <strong>${money(pricing.total)}</strong>
        </span>`}
        <span class="account-order-chevron" aria-hidden="true"></span>
      </summary>
      <div class="account-order-body">
        ${!latest && (primary || testNote || service) ? `<div class="account-order-context"><div>${service ? `<p>${html(service)}</p>` : ''}${testNote}</div>${primary}</div>` : ''}
        <div class="account-order-details">
          <section class="account-order-items">
            <h4>Items</h4>
            <ul class="account-order-lines">${lines.map(line => `<li>
              <img src="${html(orderImagePath(line.product.image) || fallbackImage)}" data-product-image="${html(line.id)}" alt="" width="48" height="48" loading="lazy">
              <div><strong>${html(line.product.name)}</strong><small>${html(lineOptions(line))} · Qty ${html(line.qty)}</small></div>
              <span>${money(line.unitPrice * line.qty)}</span>
            </li>`).join('')}</ul>
          </section>
          ${destination.length ? `<section class="account-order-destination">
            <h4>${collection ? 'Collection point' : 'Delivery address for this order'}</h4>
            <p>${destination.map(html).join('<br>')}</p>
          </section>` : ''}
        </div>
        ${orderActivity(order, status, activityOpen)}
        ${reorderAlternatives(unavailable)}
        <div class="account-order-actions">
          ${orderHelp ? `<a class="text-button" href="${receiptPath(reference)}" aria-label="View receipt ${html(reference)}">View receipt</a>` : ''}
          ${status === 'completed' ? track : ''}
          ${orderHelp && status !== 'cancelled' ? `<a class="text-button" href="${orderHelp}" aria-label="Get order help for ${html(reference)}">Get order help</a>` : ''}
        </div>
      </div>
    </details>
    ${latest ? '' : reorderQuick}
  </li>`;
}

export function ordersMarkup(orders, previous = new Map()) {
  if (!orders.length) return '<div class="account-empty"><h3>No orders yet</h3><p>Your coffee orders will appear here after checkout.</p><a href="/coffee/" class="button">Shop coffee</a></div>';
  const [latest, ...history] = orders;
  return `<div class="account-orders-grid">
    <section aria-labelledby="account-latest-heading">
      <h3 id="account-latest-heading">Latest order</h3>
      <ul class="account-order-list">${orderMarkup(latest, { latest: true, ...previous.get(latest.reference) })}</ul>
    </section>
    ${history.length ? `<section aria-labelledby="account-history-heading">
      <h3 id="account-history-heading">Order history</h3>
      <ul class="account-order-list">${history.map(order => orderMarkup(order, { latest: false, ...previous.get(order.reference) })).join('')}</ul>
    </section>` : ''}
  </div>`;
}

async function accountRequest(options = {}) {
  let response;
  try {
    response = await fetch('/api/account', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(10000),
      ...options,
      headers: { Accept: 'application/json', ...(options.headers ?? {}) },
    });
  } catch {
    throw new Error('We couldn’t reach your account. Try again.');
  }
  if (response.status === 401) return null;
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) {
    throw Object.assign(new Error(typeof body?.message === 'string' ? body.message : 'Your account is temporarily unavailable. Try again.'), { code: body?.error });
  }
  return body;
}

export function getServerAccount() {
  return accountRequest();
}

function isAccountProfile(profile) {
  return profile && typeof profile === 'object' && !Array.isArray(profile)
    && profileFields.every(name => profile[name] == null || typeof profile[name] === 'string');
}

function checkAccountProfile(account) {
  if (typeof account.identity?.email !== 'string' || !account.identity.email
      || !/^[a-f0-9]{64}$/.test(account.profileSession) || !isAccountProfile(account.profile)) {
    throw new Error('Your account is temporarily unavailable. Try again.');
  }
}

function profileValue(name, value) {
  const trimmed = value.trim();
  if (name !== 'postcode' || !trimmed) return trimmed;
  const postcode = trimmed.toUpperCase().replace(/ /g, '');
  return `${postcode.slice(0, -3)} ${postcode.slice(-3)}`;
}

function profileGroupChanged(group, before, after) {
  return group.fields.some(name => before[name] !== after[name]);
}

const passwordMin = 12;
export const authModes = {
  login: {
    heading: 'Sign in',
    copy: 'View your orders, receipts and saved details.',
    fields: ['email', 'password'],
    submit: 'Sign in',
    links: ['forgot', 'register'],
  },
  register: {
    heading: 'Create your account',
    copy: 'Enter your email and we’ll send a link to set up your Strangers account.',
    fields: ['email'],
    submit: 'Send setup link',
    links: ['login'],
  },
  forgot: {
    heading: 'Reset your password',
    copy: 'Enter the email you use for your Strangers account.',
    fields: ['email'],
    submit: 'Send reset link',
    links: ['login'],
  },
  setup: {
    heading: 'Set up your account',
    copy: 'Add your name and choose a password for your Strangers account.',
    fields: ['name', 'password'],
    submit: 'Set up account',
    links: ['register', 'login'],
  },
  reset: {
    heading: 'Choose a new password',
    copy: 'Enter the new password you’d like to use for your Strangers account.',
    fields: ['password'],
    submit: 'Save password',
    links: ['forgot', 'login'],
  },
};
export const modeLabels = { login: 'Back to sign in', register: 'Create an account', forgot: 'Forgot password?' };

export function authField(name, mode) {
  if (name === 'email') {
    return '<div class="field"><label for="account-auth-email">Email address</label><input id="account-auth-email" name="email" type="email" inputmode="email" autocomplete="username" autocapitalize="none" maxlength="254" required></div>';
  }
  if (name === 'name') {
    return '<div class="field"><label for="account-auth-name">Full name</label><input id="account-auth-name" name="name" autocomplete="name" maxlength="120" required></div>';
  }
  const newPassword = mode === 'setup' || mode === 'reset';
  return `<div class="field">
    <label for="account-auth-password">${newPassword ? 'New password' : 'Password'}</label>
    <div class="account-password-field">
      <input id="account-auth-password" name="password" type="password" spellcheck="false" autocorrect="off" autocapitalize="none" autocomplete="${newPassword ? 'new-password' : 'current-password'}" maxlength="128"${newPassword ? ` minlength="${passwordMin}" aria-describedby="account-password-hint"` : ''} required>
      <button type="button" data-account-show-password aria-controls="account-auth-password" aria-label="Show password" aria-pressed="false">Show</button>
    </div>
    ${newPassword ? `<p class="account-password-hint" id="account-password-hint">Use at least ${passwordMin} characters.</p>` : ''}
  </div>`;
}

async function authRequest(action, values, profileSession) {
  let response;
  try {
    response = await fetch('/consumer-auth/' + action, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json',
        ...(action === 'logout' ? { 'X-Retail-Profile-Session': profileSession || 'unverified' } : {}) },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify(values),
    });
  } catch {
    throw new Error('We couldn’t reach your account. Try again.');
  }

  const body = await response.json().catch(() => null);
  const accepted = action === 'register' || action === 'forgot'
    ? body?.accepted === true
    : body?.signedIn === (action !== 'logout');
  if (!response.ok || !accepted) {
    throw Object.assign(new Error(body?.message || 'We couldn’t complete that request. Try again.'), { code: body?.error });
  }
}

function announceAuthChange() {
  try { localStorage.setItem(authChangeKey, crypto.randomUUID()); } catch {}
}

export function setupAccount(root, reorder) {
  const access = root.querySelector('#account-access');
  const accessTitle = root.querySelector('#account-access-title');
  const accessCopy = root.querySelector('#account-access-copy');
  const accessStatus = root.querySelector('#account-access-status');
  const retry = root.querySelector('#account-retry');
  const authPanel = root.querySelector('#account-auth');
  const authForm = root.querySelector('#account-auth-form');
  const authFields = root.querySelector('#account-auth-fields');
  const authSubmit = root.querySelector('#account-auth-submit');
  const authStatus = root.querySelector('#account-auth-status');
  const authLinks = root.querySelector('#account-auth-links');
  const dashboard = root.querySelector('#account-dashboard');
  const dashboardStatus = root.querySelector('#account-dashboard-status');
  const session = root.querySelector('#account-session');
  const heroTitle = root.querySelector('#account-title');
  const heroLabel = root.querySelector('#account-hero-label');
  const avatar = root.querySelector('#account-avatar');
  const signOut = root.querySelector('#account-sign-out');
  const orderHistory = root.querySelector('#account-order-history');
  const form = root.querySelector('#account-profile');
  const profileFieldsets = form.querySelectorAll('fieldset');
  const saveButton = form.querySelector('button[type=submit]');
  const saveStatus = root.querySelector('#account-save-status');
  const conflictNotice = form.querySelector('.account-profile-conflicts');
  const conflictStatus = conflictNotice.querySelector('[role=status]');
  const conflictList = conflictNotice.querySelector('ul');
  const cafeField = root.querySelector('#account-cafe-field');
  const details = root.querySelector('#account-details');
  const detailsTitle = root.querySelector('#account-details-title');
  const ordersTitle = root.querySelector('#account-orders-title');
  const overview = root.querySelector('#account-overview');
  const tabs = [...root.querySelectorAll('[data-account-tab]')];
  const url = new URL(window.location.href);
  const requestedMode = url.searchParams.get('mode');
  const requestedReturn = url.searchParams.get('return_to');
  const receiptReturn = receiptRoute.exec(requestedReturn ?? '');
  const allowedReturn = ['/coffee/', '/checkout/'].includes(requestedReturn) || (receiptReturn && !receiptReturn[2]);
  const returnPath = allowedReturn ? requestedReturn : '/account/';
  let token;
  if (requestedMode === 'setup' || requestedMode === 'reset') {
    token = window.takeStrangersAccountLink?.() ?? new URLSearchParams(url.hash.slice(1)).get('token');
    if (url.hash) window.history.replaceState(window.history.state, '', url.pathname + url.search);
  }

  let currentOrders = [];
  let currentSession = null;
  let profileBaseline = null;
  const profileConflicts = new Set();
  const conflictRows = new Map();
  let suspendedFocus = null;
  let accountVisible = false;
  let loadSequence = 0;
  let pendingSave = null;
  let authPending = false;
  let authMode = null;

  // The sign-in panel shows a different heading, text and button for each mode. Each wording keeps its own
  // fixed editor name (docs/shop-editor.md).
  function nameAccess(place) {
    for (const [node, part] of [[accessTitle, 'heading'], [accessCopy, 'copy'], [authSubmit, 'submit']]) {
      if (place && (place !== 'account' || part === 'heading')) node.dataset.edit = `account.${place}-${part}`;
      else delete node.dataset.edit;
    }
  }

  function setAuthLinks(modes) {
    authLinks.replaceChildren(...modes.map(mode => {
      const link = document.createElement('a');
      const query = new URLSearchParams({ mode });
      if (returnPath !== '/account/') query.set('return_to', returnPath);
      link.href = '/account/?' + query;
      link.textContent = modeLabels[mode];
      return link;
    }));
  }

  function showAccessStatus(message, showRetry = false) {
    accessTitle.textContent = 'My account';
    nameAccess('account');
    accessCopy.textContent = '';
    accessStatus.classList.remove('sr-only');
    accessStatus.textContent = message;
    access.hidden = false;
    authPanel.hidden = true;
    retry.hidden = !showRetry;
    retry.removeAttribute('aria-disabled');
  }

  function concealAccount(message = 'Checking your account…') {
    if (accountVisible) {
      suspendedFocus = details.hidden ? null : captureProfileFocus();
      showAccessStatus(message);
    }
    accountVisible = false;
    dashboard.hidden = true;
    session.hidden = true;
    updateGreeting('');
  }

  function syncProfileControls() {
    const saving = Boolean(pendingSave);
    profileFieldsets.forEach(fieldset => { fieldset.disabled = !accountVisible || saving; });
    saveButton.disabled = !accountVisible;
    saveButton.setAttribute('aria-disabled', String(saving));
    for (const { button } of conflictRows.values()) button.disabled = !accountVisible || saving;
  }

  function showAccess() {
    concealAccount();
    currentSession = null;
    profileBaseline = null;
    pendingSave = null;
    profileConflicts.clear();
    suspendedFocus = null;
    authMode = null;
    currentOrders = [];
    orderHistory.replaceChildren();
    form.reset();
    form.elements.phone.setCustomValidity('');
    syncCafeField();
    syncProfileConflicts();
    saveStatus.textContent = '';
    dashboardStatus.textContent = '';
    syncProfileControls();
    showAccessStatus('Loading your account…');
    authFields.replaceChildren();
    delete authForm.dataset.loginPhase;
  }

  function showAuth(mode, message = '') {
    showAccess();
    authMode = mode;
    const config = authModes[mode];
    const linked = mode === 'setup' || mode === 'reset';
    const missingToken = linked && !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(token ?? '');

    authPanel.hidden = false;
    nameAccess(missingToken ? '' : mode);
    accessTitle.textContent = missingToken ? 'Request a new link' : config.heading;
    accessCopy.textContent = missingToken ? 'This email link is incomplete or has already been opened.' : config.copy;
    accessStatus.textContent = message;
    authStatus.textContent = '';
    authStatus.classList.remove('account-save-error');
    authForm.hidden = missingToken;
    authForm.dataset.authMode = mode;
    authForm.action = '/consumer-auth/' + mode;
    authFields.innerHTML = missingToken ? '' : config.fields.map(name => authField(name, mode)).join('');
    authFields.disabled = false;
    authSubmit.disabled = false;
    authSubmit.removeAttribute('aria-disabled');
    authSubmit.textContent = config.submit;
    setAuthLinks(missingToken ? [mode === 'setup' ? 'register' : 'forgot', 'login'] : config.links);
  }

  function showMailNotice(mode) {
    const active = document.activeElement;
    const focusNotice = active === document.body || authForm.contains(active);
    authFields.replaceChildren();
    authForm.hidden = true;
    nameAccess('');
    accessTitle.textContent = 'Check your email';
    accessCopy.textContent = mode === 'register'
      ? 'If this address can be used to create an account, we’ll send a setup link.'
      : 'If there’s an account for this address, we’ll send a reset link.';
    // Both email forms already have Back to sign in. Keep the same link through confirmation.
    if (focusNotice) {
      accessStatus.textContent = '';
      accessTitle.focus({ preventScroll: true });
    } else {
      accessStatus.classList.add('sr-only');
      accessStatus.textContent = `${accessTitle.textContent}. ${accessCopy.textContent}`;
    }
  }

  authForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (authPending || authForm.hidden || !authMode) return;
    const mode = authMode;
    const values = Object.fromEntries(authModes[mode].fields.map(name => {
      const value = authForm.elements[name].value;
      return [name, name === 'password' ? value : value.trim()];
    }));
    if (mode === 'setup' || mode === 'reset') values.token = token;

    authPending = true;
    const keepSubmitFocus = mode === 'register' || mode === 'forgot' || mode === 'reset';
    const animateLogin = mode === 'login' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (mode === 'login') loadSequence += 1;
    if (animateLogin) authForm.dataset.loginPhase = 'brew';
    authFields.disabled = true;
    if (keepSubmitFocus) authSubmit.setAttribute('aria-disabled', 'true');
    else authSubmit.disabled = true;
    authStatus.classList.remove('account-save-error');
    authStatus.textContent = mode === 'login' ? 'Signing in…'
      : mode === 'register' || mode === 'forgot' ? 'Sending your link…' : 'Please wait…';
    let navigating = false;
    try {
      await authRequest(mode, values);
      authForm.reset();
      if (mode === 'register' || mode === 'forgot') {
        showMailNotice(mode);
        return;
      }
      token = null;
      if (animateLogin) authForm.dataset.loginPhase = 'success';
      if (mode === 'login') authStatus.textContent = 'Signed in';
      announceAuthChange();
      window.location.replace(shopBase + returnPath);
      navigating = true;
    } catch (error) {
      authStatus.textContent = error.message;
      authStatus.classList.add('account-save-error');
    } finally {
      if (!navigating) {
        authPending = false;
        delete authForm.dataset.loginPhase;
        authFields.disabled = false;
        authSubmit.disabled = false;
        authSubmit.removeAttribute('aria-disabled');
        if (!authForm.hidden && document.activeElement === document.body) {
          (authForm.elements.password ?? authForm.elements.email)?.focus({ preventScroll: true });
        }
      }
    }
  });

  function showPassword(visible, clear = false) {
    const password = authForm.elements.password;
    const toggle = authForm.querySelector('[data-account-show-password]');
    if (!password || !toggle) return;
    password.type = visible ? 'text' : 'password';
    if (clear) password.value = '';
    toggle.textContent = visible ? 'Hide' : 'Show';
    toggle.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
    toggle.setAttribute('aria-pressed', String(visible));
  }
  authForm.addEventListener('click', event => {
    if (event.target.closest('[data-account-show-password]')) showPassword(authForm.elements.password.type === 'password');
  });

  function syncCafeField() {
    cafeField.hidden = form.elements.method.value !== 'collection';
    form.elements.cafe.disabled = cafeField.hidden;
  }

  function captureProfileFocus() {
    const control = document.activeElement;
    if (!form.contains(control)) return null;
    return {
      control,
      selection: typeof control.selectionStart === 'number'
        ? [control.selectionStart, control.selectionEnd, control.selectionDirection]
        : null,
    };
  }

  function restoreProfileFocus(focus) {
    if (!focus || !accountVisible || details.hidden) return;
    const { control, selection } = focus;
    if (document.activeElement !== document.body && document.activeElement !== control) return;
    if (control.disabled || !control.getClientRects().length) {
      const group = profileGroups.find(group => conflictRows.get(group)?.button === control);
      const fallback = control === form.elements.cafe ? form.elements.method : form.elements[group?.fields[0]];
      (fallback ?? saveButton).focus({ preventScroll: true });
      return;
    }
    control.focus({ preventScroll: true });
    if (selection) control.setSelectionRange(...selection);
  }

  function profileControls() {
    return Object.fromEntries(profileFields.map(name => [name, profileValue(name, form.elements[name].value)]));
  }

  function profileSnapshot(profile) {
    const values = {};
    const controls = {};
    for (const name of profileFields) {
      const { options } = form.elements[name];
      const value = profileValue(name, profile[name] ?? options?.[0]?.value ?? '');
      // The service chooses the default café when omitted. The select's first option may differ.
      values[name] = name === 'cafe' && profile[name] == null ? undefined : value;
      controls[name] = options && !Array.from(options).some(option => option.value === value)
        ? options[0].value
        : value;
    }
    return { values, controls };
  }

  function setProfileGroup(group, controls) {
    for (const name of group.fields) {
      const control = form.elements[name];
      if (control.value !== controls[name]) control.value = controls[name];
    }
    if (group.fields.includes('phone')) form.elements.phone.setCustomValidity('');
    if (group.fields.includes('method')) syncCafeField();
  }

  function profileGroupText(group, valueFor) {
    const labels = group.fields.map(name => {
      const value = valueFor(name)?.trim();
      const options = form.elements[name].options;
      const label = options && Array.from(options).find(option => option.value === value)?.textContent || value;
      return name === 'cafe' && label ? `Preferred café ${label}` : label;
    });
    return labels.filter(Boolean).join(', ') || 'Blank';
  }

  function conflictRow(group) {
    const row = document.createElement('li');
    const summary = document.createElement('div');
    const title = document.createElement('h3');
    const comparison = document.createElement('dl');
    const [draft, saved] = ['Your changes', 'Saved value'].map(text => {
      const cell = document.createElement('div');
      const label = document.createElement('dt');
      const value = document.createElement('dd');
      label.textContent = text;
      cell.append(label, value);
      comparison.append(cell);
      return value;
    });
    title.textContent = group.label;
    summary.className = 'account-conflict-values';
    summary.append(title, comparison);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button outline';
    button.textContent = `Use saved ${group.label.toLowerCase()}`;
    button.addEventListener('click', () => {
      if (!accountVisible || pendingSave || !profileConflicts.has(group)) return;
      setProfileGroup(group, profileBaseline.controls);
      profileConflicts.delete(group);
      saveStatus.textContent = '';
      form.elements[group.fields[0]].focus();
      syncProfileConflicts();
    });
    row.append(summary, button);
    conflictList.append(row);
    const entry = { row, draft, saved, button };
    conflictRows.set(group, entry);
    return entry;
  }

  function syncProfileConflicts() {
    for (const group of profileGroups) {
      const conflicting = profileConflicts.has(group);
      const entry = conflictRows.get(group) ?? (conflicting ? conflictRow(group) : null);
      if (!entry) continue;
      entry.row.hidden = !conflicting;
      entry.button.disabled = !accountVisible || Boolean(pendingSave);
      const draft = conflicting ? profileGroupText(group, name => form.elements[name].value) : '';
      const saved = conflicting ? profileGroupText(group, name => profileBaseline.values[name]) : '';
      if (entry.draft.textContent !== draft) entry.draft.textContent = draft;
      if (entry.saved.textContent !== saved) entry.saved.textContent = saved;
    }
    const hasConflicts = profileConflicts.size > 0;
    const message = hasConflicts
      ? 'Some details changed in another tab or device. Compare your changes with the saved values before saving.'
      : '';
    const action = hasConflicts ? 'Save my changes' : 'Save details';
    conflictNotice.hidden = !hasConflicts;
    if (conflictStatus.textContent !== message) conflictStatus.textContent = message;
    if (saveButton.textContent !== action) saveButton.textContent = action;
  }

  function fillProfile(profile, email) {
    profileBaseline = profileSnapshot(profile);
    for (const group of profileGroups) setProfileGroup(group, profileBaseline.controls);
    form.elements.email.value = email;
    profileConflicts.clear();
    syncProfileConflicts();
  }

  function rebaseProfile(profile, draft = profileControls()) {
    const next = profileSnapshot(profile);
    for (const group of profileGroups) {
      const changedHere = profileGroupChanged(group, profileBaseline.controls, draft);
      if (!changedHere || !profileGroupChanged(group, next.controls, draft)) {
        setProfileGroup(group, next.controls);
        profileConflicts.delete(group);
      } else if (profileGroupChanged(group, profileBaseline.values, next.values)) {
        profileConflicts.add(group);
      }
    }
    profileBaseline = next;
    syncProfileConflicts();
  }

  function sameProfileSession(account) {
    return currentSession === account.profileSession && form.elements.email.value === account.identity.email;
  }

  function updateGreeting(name) {
    const firstName = typeof name === 'string' ? name.trim().split(/\s+/)[0] : '';
    heroTitle.textContent = firstName ? `Welcome back, ${firstName}.` : 'My account';
    heroLabel.hidden = avatar.hidden = !firstName;
    avatar.textContent = firstName ? Array.from(firstName)[0].toUpperCase() : '';
  }

  function showDashboard(name) {
    accountVisible = true;
    authMode = null;
    updateGreeting(name);
    dashboardStatus.textContent = '';
    const previous = new Map([...orderHistory.querySelectorAll('[data-order-reference]')]
      .map(record => [record.dataset.orderReference, { open: record.open, activityOpen: record.querySelector('.account-order-activity')?.open }]));
    orderHistory.innerHTML = ordersMarkup(currentOrders, previous);
    syncProfileControls();
    access.hidden = true;
    dashboard.hidden = false;
    session.hidden = false;
  }

  async function refreshOrders() {
    const sequence = ++loadSequence;
    const profileAtStart = profileBaseline;
    concealAccount();
    try {
      const account = await getServerAccount();
      if (sequence !== loadSequence) return;
      const retryFocused = document.activeElement === retry;
      if (!account) {
        if (authMode !== 'login' || authPanel.hidden) showAuth('login');
        if (retryFocused) accessTitle.focus({ preventScroll: true });
        return;
      }
      checkAccountProfile(account);
      if (!Array.isArray(account.orders)) {
        throw new Error('Your account is temporarily unavailable. Try again.');
      }
      if (!sameProfileSession(account)) {
        showAccess();
        currentSession = account.profileSession;
        fillProfile(account.profile, account.identity.email);
      } else if (!pendingSave && profileBaseline === profileAtStart) {
        // The save check or write may have applied a newer profile while this read was pending.
        rebaseProfile(account.profile);
      }
      currentOrders = account.orders;
      showDashboard(profileBaseline.values.name || account.identity.name);
      if (retryFocused) (details.hidden ? ordersTitle : detailsTitle).focus({ preventScroll: true });
      else restoreProfileFocus(suspendedFocus);
      suspendedFocus = null;
      if (currentOrders.length && !availability.known) void availability.refresh();
    } catch (error) {
      if (sequence !== loadSequence) return;
      showAccessStatus(error.message, true);
    }
  }

  function switchTab(tab) {
    const showingDetails = tab === 'details';
    details.hidden = !showingDetails;
    overview.hidden = showingDetails;
    for (const button of tabs) {
      button.setAttribute('aria-pressed', String(button.dataset.accountTab === tab));
    }
  }

  function syncTab() {
    switchTab(window.location.hash === '#details' ? 'details' : 'orders');
  }

  function openTab(tab) {
    if (window.location.hash !== `#${tab}`) window.history.pushState(null, '', `#${tab}`);
    switchTab(tab);
  }

  for (const button of tabs) {
    button.addEventListener('click', () => openTab(button.dataset.accountTab));
  }
  window.addEventListener('popstate', () => {
    syncTab();
    resumeAccount();
  });
  window.addEventListener('hashchange', () => {
    // A second email link can open in the same tab without running account-head.js again.
    if ((requestedMode === 'setup' || requestedMode === 'reset') && new URLSearchParams(location.hash.slice(1)).has('token')) {
      showPassword(false, true);
      location.reload();
      return;
    }
    syncTab();
  });
  syncTab();

  retry.addEventListener('click', () => {
    if (retry.getAttribute('aria-disabled') === 'true') return;
    signOut.disabled = false;
    showAccessStatus('Checking your account…', true);
    retry.setAttribute('aria-disabled', 'true');
    void refreshOrders();
  });

  signOut.addEventListener('click', async () => {
    if (signOut.disabled || !accountVisible || !currentSession) return;
    const profileSession = currentSession;
    signOut.disabled = true;
    loadSequence += 1;
    showAccess();
    showAccessStatus('Signing out…');
    try {
      await authRequest('logout', {}, profileSession);
      announceAuthChange();
      showAuth('login');
      window.location.replace(shopBase + '/account/');
    } catch (error) {
      // Keep automatic refresh paused until the person explicitly asks
      // to check the account. Never repeat a logout against a new session.
      showAccessStatus(error.code === 'account_changed' ? error.message
        : 'We couldn’t confirm sign-out. Check your account and try again.', true);
      retry.focus({ preventScroll: true });
    }
  });

  form.elements.method.addEventListener('change', syncCafeField);
  form.addEventListener('input', event => {
    saveStatus.textContent = '';
    if (event.target === form.elements.phone) form.elements.phone.setCustomValidity('');
    if (!profileConflicts.size) return;
    const group = profileGroups.find(group => group.fields.includes(event.target.name));
    if (!profileConflicts.has(group)) return;
    if (!profileGroupChanged(group, profileBaseline.controls, profileControls())) profileConflicts.delete(group);
    syncProfileConflicts();
  });

  function expiredProfileSession() {
    loadSequence += 1;
    showAuth('login', 'Sign in again to update your account details.');
    accessTitle.focus({ preventScroll: true });
  }

  function changedProfileSession() {
    showAccess();
    void refreshOrders();
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (pendingSave || !accountVisible || !currentSession) return;
    const draft = profileControls();
    if (draft.phone && (!/^\+?[0-9 ().-]+$/.test(draft.phone) || !/^\d{7,15}$/.test(draft.phone.replace(/\D/g, '')))) {
      form.elements.phone.setCustomValidity('Enter a phone number with 7 to 15 digits.');
      form.elements.phone.reportValidity();
      return;
    }
    const profileSession = currentSession;
    const email = form.elements.email.value;
    const submission = {
      baseline: profileBaseline,
      reviewed: new Set(profileConflicts),
      focus: captureProfileFocus(),
    };
    pendingSave = submission;
    saveStatus.textContent = 'Saving details…';
    saveStatus.classList.remove('account-save-error');
    syncProfileControls();

    const save = async () => {
      if (pendingSave !== submission) return;
      const latest = await getServerAccount();
      if (pendingSave !== submission) return;
      if (!latest) {
        expiredProfileSession();
        return;
      }
      checkAccountProfile(latest);
      if (!sameProfileSession(latest)) {
        changedProfileSession();
        return;
      }
      rebaseProfile(latest.profile, draft);
      if (accountVisible) updateGreeting(profileBaseline.values.name || latest.identity.name);
      for (const group of profileConflicts) {
        if (!submission.reviewed.has(group) || profileGroupChanged(group, submission.baseline.values, profileBaseline.values)) {
          saveStatus.textContent = submission.reviewed.has(group) ? 'Review the latest saved values before saving.' : '';
          return;
        }
      }

      const rebased = profileControls();
      const changedGroups = profileGroups.filter(group => profileGroupChanged(group, profileBaseline.controls, rebased));
      if (!changedGroups.length) {
        saveStatus.textContent = 'Account details saved.';
        return;
      }
      const values = { ...profileBaseline.values };
      for (const group of changedGroups) {
        for (const name of group.fields) values[name] = rebased[name];
      }
      const result = await accountRequest({
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Retail-Profile-Session': profileSession },
        body: JSON.stringify(values),
      });
      if (pendingSave !== submission) return;
      if (!result) {
        expiredProfileSession();
        return;
      }
      if (!isAccountProfile(result.profile)) throw new Error('Your details couldn’t be saved. Try again.');
      fillProfile(result.profile, email);
      if (accountVisible) updateGreeting(result.profile.name || '');
      saveStatus.textContent = 'Account details saved.';
    };

    try {
      // The account service replaces the whole profile. Serialize the fresh read and write across tabs.
      if (navigator.locks) await navigator.locks.request(profileSaveLock, { signal: AbortSignal.timeout(10000) }, save);
      else await save();
    } catch (error) {
      if (pendingSave !== submission) return;
      if (error.code === 'account_changed') changedProfileSession();
      else {
        saveStatus.textContent = error.name === 'TimeoutError' ? 'Another tab is still saving your details. Try again.' : error.message;
        saveStatus.classList.add('account-save-error');
      }
    } finally {
      if (pendingSave === submission) {
        pendingSave = null;
        syncProfileControls();
        restoreProfileFocus(submission.focus);
      }
    }
  });

  orderHistory.addEventListener('error', event => {
    const image = event.target;
    if (!image.matches('img[data-product-image]') || image.getAttribute('src') === fallbackImage) return;
    const current = orderImagePath(currentProduct(image.dataset.productImage)?.image);
    image.src = current && image.getAttribute('src') !== current ? current : fallbackImage;
  }, true);

  document.addEventListener('retail-catalogue-updated', () => {
    if (accountVisible) updateOrderAvailability(orderHistory, currentOrders);
  });

  orderHistory.addEventListener('click', event => {
    const button = event.target.closest('[data-account-reorder]');
    if (!button || !accountVisible) return;
    const order = currentOrders.find(record => record.reference === button.dataset.accountReorder);
    if (!order || orderStatus(order) === 'cancelled') return;
    const sessionAtStart = currentSession;
    const loadAtStart = loadSequence;
    reorder(order, button, () => accountVisible && currentSession === sessionAtStart && loadSequence === loadAtStart);
  });

  if (Object.hasOwn(authModes, requestedMode)) {
    showAuth(requestedMode);
    accessTitle.focus({ preventScroll: true });
  } else {
    void refreshOrders();
  }
  function suspendAccount(event) {
    loadSequence += 1;
    showPassword(false, event?.type === 'pagehide');
    concealAccount();
  }

  function resumeAccount() {
    if (!authPending && !signOut.disabled && (!authMode || authMode === 'login')) void refreshOrders();
  }

  window.addEventListener('pagehide', suspendAccount);
  window.addEventListener('blur', suspendAccount);
  window.addEventListener('focus', resumeAccount);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspendAccount();
    else resumeAccount();
  });
  window.addEventListener('storage', event => {
    if (event.key !== authChangeKey) return;
    suspendAccount();
    if (!authPending && !signOut.disabled && (!authMode || authMode === 'login')) {
      showAccess();
      if (!document.hidden) resumeAccount();
    }
  });
  return resumeAccount;
}
