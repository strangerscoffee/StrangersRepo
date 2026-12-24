import { anonymous, shopBase } from './product-paths.js';

const attemptKey = 'strangers-coffee-retail.order-attempt.v2';
const maxAttemptAge = 24 * 60 * 60 * 1000;

export const orderReferencePattern = /^SC-[A-F0-9]{8}$/;
export const orderTokenPattern = /^[A-Za-z0-9_-]{32,128}$/;

function readAttempt() {
  try {
    const value = JSON.parse(sessionStorage.getItem(attemptKey) ?? 'null');
    if (value?.expired && ['guest', 'account'].includes(value.identity)) return value;
    if (value && Number.isFinite(value.createdAt) && /^[a-f0-9-]{36}$/.test(value.key) && value.payload?.contact
        && Array.isArray(value.payload?.lines) && value.payload.lines.length) return expireAttempt(value);
    sessionStorage.removeItem(attemptKey);
  } catch {
    // The current page can retry without session storage.
  }
  return null;
}

function saveAttempt(value) {
  try { sessionStorage.setItem(attemptKey, JSON.stringify(value)); } catch {}
}

function expireAttempt(value) {
  if (!value || value.expired || Date.now() - value.createdAt < maxAttemptAge) return value;
  // Remember that the outcome is unknown without retaining the shopper details or checkout key.
  const guard = { identity: value.identity === 'guest' ? 'guest' : 'account', expired: true, blocked: true };
  saveAttempt(guard);
  return guard;
}

let attempt = readAttempt();

export function pendingOrderAttempt() {
  attempt = expireAttempt(attempt);
  return attempt;
}

export function prepareOrderAttempt(payload, identity, total) {
  if (attempt) return attempt;
  attempt = {
    createdAt: Date.now(),
    key: crypto.randomUUID(),
    identity,
    payload,
    total,
  };
  saveAttempt(attempt);
  return attempt;
}

export function blockOrderAttempt() {
  if (!attempt) return;
  attempt.blocked = true;
  saveAttempt(attempt);
}

export function clearOrderAttempt() {
  attempt = null;
  try { sessionStorage.removeItem(attemptKey); } catch {}
}

async function orderRequest(path, body, expectedSession) {
  const response = await fetch('/api/retail/orders' + path, {
    method: 'POST',
    credentials: expectedSession === 'guest' ? anonymous : 'same-origin',
    cache: 'no-store',
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json',
      ...(expectedSession ? { 'X-Retail-Profile-Session': expectedSession } : {}),
    },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw Object.assign(new Error(typeof result?.message === 'string' ? result.message : 'We couldn’t open this order. Try again.'), {
      status: response.status,
      code: result?.error,
    });
  }
  if (!result?.order || !orderReferencePattern.test(result.order.reference) || !Array.isArray(result.order.lines)
      || !Number.isSafeInteger(result.order.pricing?.total)) {
    throw new Error('We couldn’t confirm this order yet. Try again.');
  }
  return result;
}

export function placeRetailOrder(currentAttempt, expectedSession) {
  return orderRequest('', { ...currentAttempt.payload, idempotencyKey: currentAttempt.key }, expectedSession);
}

export async function loadRetailOrder(reference, token, expectedSession) {
  const result = await orderRequest('/' + encodeURIComponent(reference), token ? { token } : {}, token ? 'guest' : expectedSession);
  if (result.order.reference !== reference) throw new Error('We couldn’t load this order right now. Try again.');
  return result;
}

export function trackingPath(reference, token) {
  const hash = token && orderTokenPattern.test(token) ? '#' + token : '';
  return shopBase + '/checkout/?' + new URLSearchParams({ order: reference }) + hash;
}

export function guestReceiptPath(reference, token) {
  if (!orderReferencePattern.test(reference) || !orderTokenPattern.test(token)) return '';
  return shopBase + '/checkout/?' + new URLSearchParams({ order: reference, receipt: '1' }) + '#' + token;
}

export async function downloadGuestReceipt(reference, token) {
  const response = await fetch('/api/retail/orders/' + encodeURIComponent(reference) + '/pdf', {
    method: 'POST',
    credentials: anonymous,
    cache: 'no-store',
    redirect: 'error',
    headers: { Accept: 'application/pdf', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok || response.headers.get('content-type') !== 'application/pdf') {
    throw new Error(response.status === 404 ? 'This order link is no longer available.' : 'Your PDF couldn’t be downloaded. Try again.');
  }
  return response.blob();
}
