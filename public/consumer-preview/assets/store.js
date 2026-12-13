export const SHIPPING = 350;
export const FREE_SHIPPING = 4500;

export const CART_KEY = 'strangers-coffee-proposal.cart.v1';
const MAX_QUANTITY = 99;
const LIGHT_SHIPPING = 300;
const BAG_GRAMS = { '250g': 250, '300g': 300, '500g': 500, '1kg': 1000 };
const currency = new Intl.NumberFormat('en-GB', {
  style: 'currency',
  currency: 'GBP',
});

export function money(amountInPence) {
  return currency.format(amountInPence / 100);
}

const RECOVERY_KEY = CART_KEY + '.pending';

function validSelection(selection) {
  return selection && typeof selection.id === 'string' && typeof selection.size === 'string' &&
    typeof selection.grind === 'string' && validQuantity(selection.qty);
}

function selectionKey({ id, size, grind }) {
  return JSON.stringify([id, size, grind]);
}

function readRecovery(storage) {
  try {
    const pending = JSON.parse(storage?.getItem(RECOVERY_KEY) ?? 'null');
    if (Array.isArray(pending?.base) && Array.isArray(pending.changes)) return pending;
  } catch {
    // Access can be denied or the tab's recovery data can be invalid.
  }
  return { base: [], changes: [] };
}

export function createStore(products, storage = browserStorage('localStorage'), recovery = browserStorage('sessionStorage')) {
  const selections = new Map();
  const pending = readRecovery(recovery);
  let canRead = false;
  let removalNotice = '';
  let savedAcrossVisits = true;

  function variant(id, size, grind) {
    const product = products.find(item => item.id === id);
    if (!product || !Object.hasOwn(product.prices, size) || !product.grinds.includes(grind)) return null;
    const unitPrice = product.prices[size];
    if (!Number.isSafeInteger(unitPrice) || unitPrice < 0) return null;
    return { id, size, grind, unitPrice, product, key: selectionKey({ id, size, grind }) };
  }

  function cart() {
    return [...selections.values()].flatMap(({ id, size, grind, qty }) => {
      const line = variant(id, size, grind);
      return line ? [{ ...line, qty }] : [];
    });
  }

  function apply(change) {
    if (change?.type === 'clear') {
      selections.clear();
      return true;
    }
    if (change?.type === 'add') {
      const selection = change.selection;
      if (!validSelection(selection)) return false;
      const key = selectionKey(selection);
      const qty = (selections.get(key)?.qty ?? 0) + selection.qty;
      if (!validQuantity(qty)) return false;
      selections.set(key, { ...selection, qty });
      return true;
    }
    if (change?.type === 'remove') return selections.delete(change.key);
    if (change?.type !== 'adjust' && change?.type !== 'consume') return false;
    const selection = selections.get(change.key);
    if (!selection || !Number.isInteger(change.delta)) return false;
    const qty = selection.qty + change.delta;
    if (change.type === 'consume' && qty <= 0) return selections.delete(change.key);
    if (!validQuantity(qty)) return false;
    selection.qty = qty;
    return true;
  }

  function persist() {
    if (!pending.changes.length) return;
    if (!storage && !recovery) {
      pending.base = [...selections.values()];
      pending.changes.length = 0;
      return;
    }
    if (canRead) {
      const snapshot = [...selections.values()];
      try {
        storage.setItem(CART_KEY, JSON.stringify(snapshot));
        pending.base = snapshot;
        pending.changes.length = 0;
        savedAcrossVisits = true;
      } catch {
        savedAcrossVisits = false;
      }
    } else {
      savedAcrossVisits = false;
    }
    try {
      if (pending.changes.length) recovery?.setItem(RECOVERY_KEY, JSON.stringify(pending));
      else recovery?.removeItem(RECOVERY_KEY);
    } catch {
      // The browser may also deny tab-scoped storage. Keep current edits in memory.
    }
  }

  function refresh(prune = false) {
    canRead = false;
    try {
      if (storage) {
        const value = storage.getItem(CART_KEY);
        canRead = true;
        try {
          const snapshot = JSON.parse(value ?? '[]');
          pending.base = Array.isArray(snapshot) ? snapshot : [];
        } catch {
          // The browser is writable even when its previous basket cannot be decoded.
        }
      }
    } catch {
      // Replay edits over the last readable snapshot until the browser allows access again.
    }
    selections.clear();
    for (const selection of pending.base) {
      if (!validSelection(selection)) continue;
      const key = selectionKey(selection);
      const qty = Math.min((selections.get(key)?.qty ?? 0) + selection.qty, MAX_QUANTITY);
      const { id, size, grind } = selection;
      selections.set(key, { id, size, grind, qty });
    }
    // Quantity edits and removals only affect surviving lines. An earlier snapshot never
    // restores a line that was removed or purchased in a different tab.
    for (const change of pending.changes) apply(change);
    if (prune) {
      for (const [key, selection] of selections) {
        if (variant(selection.id, selection.size, selection.grind)) continue;
        apply({ type: 'remove', key });
        pending.changes.push({ type: 'remove', key });
        removalNotice = 'An item or option in your cart is no longer sold and has been removed.';
      }
    }
    persist();
  }

  function record(change) {
    if (!apply(change)) return false;
    pending.changes.push(change);
    return true;
  }

  function addMany(items) {
    refresh();
    let added = 0;
    let skipped = false;
    for (const item of items) {
      if (!validSelection(item)) {
        skipped = true;
        continue;
      }
      const { id, size, grind, qty } = item;
      const line = variant(id, size, grind);
      if (!line || line.product.available === false || !record({ type: 'add', selection: { id, size, grind, qty } })) {
        skipped = true;
      } else {
        added += qty;
      }
    }
    persist();
    return { added, skipped };
  }

  function add(id, size, grind, qty = 1) {
    return addMany([{ id, size, grind, qty }]).added > 0;
  }

  function remove(key) {
    refresh();
    const removed = record({ type: 'remove', key });
    persist();
    return removed;
  }

  function adjustQty(key, delta) {
    refresh();
    const adjusted = record({ type: 'adjust', key, delta });
    persist();
    return adjusted;
  }

  function clear() {
    refresh();
    record({ type: 'clear' });
    persist();
  }

  function consume(purchased) {
    refresh();
    for (const selection of purchased) {
      if (validSelection(selection)) record({ type: 'consume', key: selectionKey(selection), delta: -selection.qty });
    }
    persist();
  }

  function selectionCount() {
    let count = 0;
    for (const { qty } of selections.values()) count += qty;
    return count;
  }

  function totals(method = 'delivery') {
    let subtotal = 0;
    let count = 0;
    let grams = 0;
    for (const { qty, unitPrice, size, product } of cart()) {
      subtotal += qty * unitPrice;
      count += qty;
      const customWeight = product.shippingWeightGrams;
      const defaultWeight = BAG_GRAMS[size] ?? (product.category === 'accessory' ? 150 : 500);
      const weight = Number.isSafeInteger(customWeight) && customWeight > 0 ? customWeight : defaultWeight;
      grams += qty * weight;
    }

    let shipping = 0;
    if (count && method !== 'collection' && subtotal <= FREE_SHIPPING) {
      shipping = grams < 500 ? LIGHT_SHIPPING : SHIPPING;
    }
    return { subtotal, shipping, total: subtotal + shipping, count };
  }

  refresh();
  return {
    cart, selectionCount, add, addMany, adjustQty, remove, clear, totals, refresh, consume,
    get notice() { return removalNotice; },
    get savedAcrossVisits() { return savedAcrossVisits; },
  };
}

function browserStorage(name) {
  if (!globalThis.window) return null;
  return {
    getItem: key => window[name].getItem(key),
    setItem: (key, value) => window[name].setItem(key, value),
    removeItem: key => window[name].removeItem(key),
  };
}

function validQuantity(qty) {
  return Number.isInteger(qty) && qty >= 1 && qty <= MAX_QUANTITY;
}
