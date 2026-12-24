import { orderImagePath } from './account-store.js';
import { anonymous } from './product-paths.js';

export function storefrontProducts(rows) {
  return rows.map(product => ({
    ...product,
    category: product.category === 'coffee' ? undefined : product.category,
    image: orderImagePath(product.image) || '/consumer-preview/assets/mark.svg',
  }));
}

// The live catalogue replaces the entire range in one pass. A removed item must
// disappear even if the browser has its original product bundled or saved.
export function createAvailability(products) {
  let pending;
  let pendingDisplay = false;
  let known = false;
  let snapshot;
  let expiryTimer;
  let revision = 0;

  function expireDisplay() {
    if (!snapshot) return;
    snapshot = undefined;
    known = false;
    products.length = 0;
    revision++;
    globalThis.document?.dispatchEvent(new Event('retail-catalogue-display-expired'));
    globalThis.document?.dispatchEvent(new Event('retail-catalogue-updated'));
  }

  function setProducts(rows, display) {
    clearTimeout(expiryTimer);
    snapshot = display;
    const next = storefrontProducts(rows);
    products.splice(0, products.length, ...next);
    revision++;
    known = true;
    if (snapshot) expiryTimer = setTimeout(expireDisplay, snapshot.expiresAt - Math.max(Date.now(), snapshot.checkedAt));
    globalThis.document?.dispatchEvent(new Event('retail-catalogue-updated'));
  }

  function refresh(force = false, allowDisplay = false) {
    if (snapshot?.expiresAt <= Date.now()) expireDisplay();
    if (pending) return pendingDisplay && !allowDisplay ? pending.then(() => refresh(force)) : pending;
    if (known && !force && (!snapshot || allowDisplay)) return Promise.resolve(true);
    if (!snapshot) known = false;
    pendingDisplay = allowDisplay;
    pending = Promise.resolve().then(async () => {
      try {
        const seed = globalThis.document?.getElementById('retail-catalogue');
        // A fresh check supersedes the document's snapshot even if the request fails.
        seed?.remove();
        let data = seed && !force ? JSON.parse(seed.textContent) : undefined;
        if (!data || (data.display && !allowDisplay)) {
          const response = await fetch('/api/retail/products' + (allowDisplay ? '?display=1' : ''), {
            headers: { accept: 'application/json' }, cache: 'no-store', credentials: allowDisplay ? 'same-origin' : anonymous,
            redirect: 'error', signal: AbortSignal.timeout(8000),
          });
          if (!response.ok) {
            if (allowDisplay) expireDisplay();
            return false;
          }
          data = await response.json();
        }
        if (!Array.isArray(data?.products)) return false;
        const display = data.display;
        if (display && (!allowDisplay || !Number.isFinite(display.expiresAt) || !(display.expiresAt > Date.now()) ||
            !Number.isFinite(display.publishedAt) || !Number.isFinite(display.checkedAt) ||
            display.checkedAt < display.publishedAt || display.checkedAt >= display.expiresAt ||
            display.expiresAt - display.publishedAt > 15 * 60 * 1000)) {
          expireDisplay();
          return false;
        }
        setProducts(display ? data.products.map(product => ({...product, available:false})) : data.products, display);
        return true;
      } catch {
        if (allowDisplay) expireDisplay();
        return false;
      } finally {
        pending = null;
      }
    });
    return pending;
  }

  return {
    refresh, setProducts,
    get known() { return known; },
    get verified() { return known && !snapshot; },
    get display() { return snapshot; },
    get revision() { return revision; },
  };
}
