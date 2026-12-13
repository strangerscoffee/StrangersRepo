import { authChangeKey } from './account-store.js';

const privateReceipt = document.querySelector('[data-private-receipt]');
const refreshStatus = document.querySelector('#receipt-refresh');
const schemeKey = 'strangers-storefront-scheme';

function useStorefrontScheme() {
  let scheme;
  try { scheme = localStorage.getItem(schemeKey); } catch {}
  if (scheme === 'light' || scheme === 'dark') document.documentElement.dataset.scheme = scheme;
  else delete document.documentElement.dataset.scheme;
}

useStorefrontScheme();

function concealReceipt() {
  privateReceipt.replaceChildren();
  document.title = 'Order receipt | Strangers Coffee Company';
}

function reloadReceipt() {
  concealReceipt();
  refreshStatus.hidden = false;
  location.reload();
}

// Remove the previous order before this document can enter the back-forward cache.
addEventListener('pagehide', concealReceipt);
addEventListener('pageshow', event => {
  if (event.persisted) reloadReceipt();
});
addEventListener('storage', event => {
  if (event.key === authChangeKey) reloadReceipt();
  if (event.key === schemeKey || event.key === null) useStorefrontScheme();
});
