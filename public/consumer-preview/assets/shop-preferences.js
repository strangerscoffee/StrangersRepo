const key = 'strangers-coffee-retail.coffee-preferences.v1';
const limit = 24;

function read() {
  try {
    const saved = JSON.parse(globalThis.localStorage.getItem(key));
    if (saved?.enabled === true) return saved;
  } catch {
    // Browsing and adding to the cart still work with storage unavailable.
  }
  return { enabled: false };
}

function write(preferences) {
  try {
    if (preferences.enabled) globalThis.localStorage.setItem(key, JSON.stringify(preferences));
    else globalThis.localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function readFinderAnswers() {
  return read().finder;
}

export function rememberFinderAnswers({ brew, taste, caffeine }) {
  const saved = read();
  if (saved.enabled && write({ ...saved, finder: { brew, taste, caffeine } })) {
    document.dispatchEvent(new Event('retail-coffee-preferences-updated'));
  }
}

function selections(saved) {
  if (!Array.isArray(saved.selections)) return [];
  return saved.selections.filter(line => typeof line?.id === 'string' &&
    typeof line.size === 'string' && typeof line.grind === 'string').slice(0, limit);
}

export function readCoffeeSelections() {
  return selections(read());
}

export function readCoffeeSelection(product) {
  if (!product || product.category) return null;
  return selections(read()).find(line => line.id === product.id) ?? null;
}

export function rememberCoffeeSelection(product, size, grind) {
  if (!product || product.category || !Object.hasOwn(product.prices, size) || !product.grinds.includes(grind)) return;
  const saved = read();
  if (!saved.enabled) return;
  const latest = [{ id: product.id, size, grind }, ...selections(saved).filter(line => line.id !== product.id)];
  if (write({ ...saved, selections: latest.slice(0, limit) })) {
    document.dispatchEvent(new Event('retail-coffee-preferences-updated'));
  }
}

export function coffeePreferenceControls() {
  return `<div class="coffee-preference sc-panel" data-kind="inset" data-coffee-preference>
    <label class="sc-tick"><input type="checkbox" ${read().enabled ? 'checked' : ''}><span>Remember my coffee choices on this device</span></label>
    <p class="sc-hint" data-coffee-preference-help>Finder answers and bag options you add are saved here when enabled. Untick to clear them.</p>
    <p class="sc-hint" data-coffee-preference-status role="status"></p>
  </div>`;
}

export function setupCoffeePreferenceControls(root) {
  const controls = root.querySelector('[data-coffee-preference]');
  if (!controls) return;
  const checkbox = controls.querySelector('input');
  checkbox.addEventListener('change', () => {
    const enabled = checkbox.checked;
    const succeeded = write(enabled ? { ...read(), enabled } : { enabled });
    if (!succeeded) checkbox.checked = !enabled;
    if (succeeded && !enabled) document.dispatchEvent(new Event('retail-coffee-preferences-cleared'));
    for (const other of document.querySelectorAll('[data-coffee-preference] input')) other.checked = checkbox.checked;
    controls.querySelector('[data-coffee-preference-status]').textContent = !succeeded
      ? 'Coffee preferences couldn’t be changed on this device.'
      : enabled ? 'Coffee preferences are on for this device.' : 'Saved coffee choices cleared.';
  });
}
