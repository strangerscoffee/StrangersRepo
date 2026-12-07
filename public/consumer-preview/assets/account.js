import { authChangeKey, orderImagePath, receiptPath, receiptRoute } from './account-store.js';
import { lineOptions } from './checkout.js';
import { escapeHtml as html } from './html.js';
import { availability, products } from './products.js';
import { money } from './store.js';

const dateFormat = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Europe/London' });
const profileFields = ['name', 'phone', 'address', 'town', 'postcode', 'method', 'cafe'];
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
  return product && product.available !== false && Object.hasOwn(product.prices, line.size) && product.grinds.includes(line.grind);
}

function reorderOptions(lines) {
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
  // Only stock-dependent controls can change; keep the receipt/help links,
  // order disclosures and their keyboard focus on the original elements.
  for (const record of history.querySelectorAll('[data-order-reference]')) {
    const order = current.get(record.dataset.orderReference);
    const actions = record.querySelector('.account-order-actions');
    if (!order || !actions) continue;
    const { available, unavailable } = reorderOptions(order.lines);
    template.innerHTML = reorderAlternatives(unavailable) + reorderButton(order.reference, available, unavailable);
    const nextOptions = template.content.querySelector('.account-reorder-options');
    const previousOptions = record.querySelector('.account-reorder-options');
    const nextButton = template.content.querySelector('[data-account-reorder]');
    const previousButton = actions.querySelector('[data-account-reorder]');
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
      actions.prepend(nextButton);
    } else if (previousButton) {
      needsFocus ||= previousButton === focused;
      previousButton.remove();
    }
    if (needsFocus) record.querySelector('.account-order-summary')?.focus();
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
  const { available, unavailable } = reorderOptions(lines);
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
  return `<li class="account-order${latest ? ' account-order-latest' : ''}">
    ${latest ? latestSummary : ''}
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
          ${reorderButton(reference, available, unavailable)}
          ${orderHelp ? `<a class="text-button" href="${receiptPath(reference)}" aria-label="View receipt ${html(reference)}">View receipt</a>` : ''}
          ${status === 'completed' ? track : ''}
          ${orderHelp && status !== 'cancelled' ? `<a class="text-button" href="${orderHelp}" aria-label="Get order help for ${html(reference)}">Get order help</a>` : ''}
        </div>
        <p class="account-notice" role="status"></p>
      </div>
    </details>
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
      <input id="account-auth-password" name="password" type="password" autocomplete="${newPassword ? 'new-password' : 'current-password'}" maxlength="128"${newPassword ? ` minlength="${passwordMin}" aria-describedby="account-password-hint"` : ''} required>
      <button type="button" data-account-show-password aria-label="Show password" aria-pressed="false">Show</button>
    </div>
    ${newPassword ? `<p class="account-password-hint" id="account-password-hint">Use at least ${passwordMin} characters.</p>` : ''}
  </div>`;
}

async function authRequest(action, values) {
  let response;
  try {
    response = await fetch('/consumer-auth/' + action, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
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
    throw new Error(body?.message || 'We couldn’t complete that request. Try again.');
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
  let savedProfile = null;
  let accountVisible = false;
  let loadSequence = 0;
  let saving = false;
  let authPending = false;
  let authMode = null;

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
    accessCopy.textContent = '';
    accessStatus.classList.remove('sr-only');
    accessStatus.textContent = message;
    access.hidden = false;
    authPanel.hidden = true;
    retry.hidden = !showRetry;
    retry.removeAttribute('aria-disabled');
  }

  function concealAccount(message = 'Checking your account…') {
    if (accountVisible) showAccessStatus(message);
    accountVisible = false;
    dashboard.hidden = true;
    session.hidden = true;
    updateGreeting('');
  }

  function syncProfileControls() {
    profileFieldsets.forEach(fieldset => { fieldset.disabled = !accountVisible || saving; });
    saveButton.disabled = !accountVisible;
    saveButton.setAttribute('aria-disabled', String(saving));
  }

  function showAccess() {
    concealAccount();
    currentSession = null;
    savedProfile = null;
    authMode = null;
    currentOrders = [];
    orderHistory.replaceChildren();
    form.reset();
    saveStatus.textContent = '';
    dashboardStatus.textContent = '';
    syncProfileControls();
    showAccessStatus('Loading your account…');
    delete authForm.dataset.loginPhase;
  }

  function showAuth(mode, message = '') {
    showAccess();
    authMode = mode;
    const config = authModes[mode];
    const linked = mode === 'setup' || mode === 'reset';
    const missingToken = linked && !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(token ?? '');

    authPanel.hidden = false;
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
      window.location.replace(returnPath);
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

  authForm.addEventListener('click', event => {
    const toggle = event.target.closest('[data-account-show-password]');
    if (!toggle) return;
    const password = authForm.elements.password;
    const visible = password.type === 'password';
    password.type = visible ? 'text' : 'password';
    toggle.textContent = visible ? 'Hide' : 'Show';
    toggle.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
    toggle.setAttribute('aria-pressed', String(visible));
  });

  function syncCafeField() {
    cafeField.hidden = form.elements.method.value !== 'collection';
    form.elements.cafe.disabled = cafeField.hidden;
  }

  function fillProfile(profile, email) {
    for (const name of profileFields) form.elements[name].value = profile[name] ?? '';
    form.elements.email.value = email;
    if (!form.elements.method.value) form.elements.method.value = 'delivery';
    if (!form.elements.cafe.value) form.elements.cafe.selectedIndex = 0;
    syncCafeField();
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
    const savedProfileAtStart = savedProfile;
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
      if (!account.identity?.email || !/^[a-f0-9]{64}$/.test(account.profileSession) || !account.profile || !Array.isArray(account.orders)) {
        throw new Error('Your account is temporarily unavailable. Try again.');
      }
      const email = account.identity.email;
      if (currentSession !== account.profileSession) {
        showAccess();
        fillProfile(account.profile, email);
      }
      currentSession = account.profileSession;
      currentOrders = account.orders;
      const greeting = savedProfile && savedProfile !== savedProfileAtStart
        ? savedProfile.name
        : account.profile.name || account.identity.name;
      showDashboard(greeting);
      if (retryFocused) (details.hidden ? ordersTitle : detailsTitle).focus({ preventScroll: true });
      if (currentOrders.length && !availability.known) void availability.refresh().then(ok => {
        if (ok && sequence === loadSequence && accountVisible) updateOrderAvailability(orderHistory, currentOrders);
      });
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
  window.addEventListener('hashchange', syncTab);
  syncTab();

  retry.addEventListener('click', () => {
    if (retry.getAttribute('aria-disabled') === 'true') return;
    showAccessStatus('Checking your account…', true);
    retry.setAttribute('aria-disabled', 'true');
    void refreshOrders();
  });

  signOut.addEventListener('click', async () => {
    if (signOut.disabled) return;
    signOut.disabled = true;
    loadSequence += 1;
    concealAccount('Signing out…');
    try {
      await authRequest('logout', {});
      announceAuthChange();
      showAuth('login');
      window.location.replace('/account/');
    } catch (error) {
      signOut.disabled = false;
      await refreshOrders();
      (accountVisible ? dashboardStatus : accessStatus).textContent = error.message;
    }
  });

  form.elements.method.addEventListener('change', syncCafeField);
  form.addEventListener('input', event => {
    saveStatus.textContent = '';
    if (event.target === form.elements.phone) form.elements.phone.setCustomValidity('');
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || !accountVisible || !currentSession) return;
    const profileSession = currentSession;
    const email = form.elements.email.value;
    const values = Object.fromEntries(profileFields.map(name => [name, form.elements[name].value.trim()]));
    if (values.phone && (!/^\+?[0-9 ().-]+$/.test(values.phone) || !/^\d{7,15}$/.test(values.phone.replace(/\D/g, '')))) {
      form.elements.phone.setCustomValidity('Enter a phone number with 7 to 15 digits.');
      form.elements.phone.reportValidity();
      return;
    }
    const postcode = values.postcode.toUpperCase().replace(/ /g, '');
    values.postcode = postcode ? `${postcode.slice(0, -3)} ${postcode.slice(-3)}` : '';
    saving = true;
    saveStatus.textContent = 'Saving details…';
    saveStatus.classList.remove('account-save-error');
    syncProfileControls();

    try {
      const result = await accountRequest({
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Retail-Profile-Session': profileSession },
        body: JSON.stringify(values),
      });
      if (currentSession !== profileSession) return;
      if (!result) {
        showAuth('login', 'Sign in again to update your account details.');
        accessTitle.focus({ preventScroll: true });
        return;
      }
      if (!result.profile) throw new Error('Your details couldn’t be saved. Try again.');
      savedProfile = result.profile;
      fillProfile(savedProfile, email);
      if (accountVisible) updateGreeting(result.profile.name || '');
      saveStatus.textContent = 'Account details saved.';
    } catch (error) {
      if (currentSession === profileSession && error.code === 'account_changed') {
        showAccess();
        void refreshOrders();
      } else if (currentSession === profileSession) {
        saveStatus.textContent = error.message;
        saveStatus.classList.add('account-save-error');
      }
    } finally {
      saving = false;
      syncProfileControls();
    }
  });

  orderHistory.addEventListener('error', event => {
    const image = event.target;
    if (!image.matches('img[data-product-image]') || image.getAttribute('src') === fallbackImage) return;
    const current = orderImagePath(currentProduct(image.dataset.productImage)?.image);
    image.src = current && image.getAttribute('src') !== current ? current : fallbackImage;
  }, true);

  orderHistory.addEventListener('click', event => {
    const button = event.target.closest('[data-account-reorder]');
    if (!button || !accountVisible) return;
    const order = currentOrders.find(record => record.reference === button.dataset.accountReorder);
    if (!order) return;
    const lines = order.lines.filter(line => hasVariant(currentProduct(line.id), line));
    const added = reorder({ ...order, lines }, button);
    button.closest('.account-order-body').querySelector('.account-notice').textContent =
      added === 0 ? 'These coffees or quantities are unavailable to add to your cart.' : '';
  });

  if (Object.hasOwn(authModes, requestedMode)) {
    showAuth(requestedMode);
    accessTitle.focus({ preventScroll: true });
  } else {
    void refreshOrders();
  }
  function suspendAccount() {
    loadSequence += 1;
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
