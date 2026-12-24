import { anonymous } from './product-paths.js';

const key = 'strangers-coffee-retail.checkout-diagnostics.v1';
const endpoint = '/api/retail/checkout-diagnostics';
const expiry = 24 * 60 * 60 * 1000;
const attemptReference = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const stages = {
  details: 'Checkout opened', review: 'Review opened', submit: 'Confirmation pressed',
  complete: 'Test order confirmed', recover: 'Confirmation interrupted',
};
const timingLabels = {
  'under-100ms': 'under 100 ms', '100-249ms': '100–249 ms', '250-499ms': '250–499 ms',
  '500-999ms': '500–999 ms', '1-2s': '1–2 s', '3-9s': '3–9 s', '10s-or-more': '10 s or more',
};

export function checkoutTimingBucket(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return null;
  const index = [100, 250, 500, 1000, 3000, 10000, Infinity].findIndex(limit => milliseconds < limit);
  return Object.keys(timingLabels)[index];
}

function allowsSharing() {
  return navigator.globalPrivacyControl !== true && navigator.doNotTrack !== '1' &&
    navigator.doNotTrack !== 'yes' && window.doNotTrack !== '1' &&
    !document.documentElement.hasAttribute('data-consumer-canvas');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stageMap(value, valid) {
  return isObject(value) && Object.entries(value).every(([stage, entry]) => Object.hasOwn(stages, stage) && valid(entry));
}

function activeStages(value) {
  return Array.isArray(value) && value[0] === 'details' && value.length === new Set(value).size &&
    value.every(stage => typeof stage === 'string' && stage !== 'complete' && Object.hasOwn(stages, stage));
}

function validActive(active, share) {
  if (active === null) return true;
  if (!isObject(active) || Object.keys(active).length !== 2 || !activeStages(active.reached)) return false;
  const shared = active.shared;
  return shared === null || (share && isObject(shared) && Object.keys(shared).length === 2 &&
    typeof shared.id === 'string' && attemptReference.test(shared.id) && activeStages(shared.reached) &&
    shared.reached.every(stage => active.reached.includes(stage)));
}

function diagnosticsState() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key));
    const now = Date.now();
    if (isObject(saved) && Object.keys(saved).length === 6 && saved.enabled === true && typeof saved.share === 'boolean' &&
        Number.isSafeInteger(saved.at) && saved.at <= now && now - saved.at < expiry &&
        stageMap(saved.counts, value => Number.isSafeInteger(value) && value >= 0) &&
        stageMap(saved.timing, value => typeof value === 'string' && Object.hasOwn(timingLabels, value)) &&
        validActive(saved.active, saved.share)) return saved;
  } catch {}
  const disabled = { enabled: false };
  persist(disabled);
  return disabled;
}

function persist(state) {
  try {
    if (state.enabled) sessionStorage.setItem(key, JSON.stringify(state));
    else sessionStorage.removeItem(key);
  } catch {}
}

export function setupCheckoutDiagnostics(root, checkoutStage) {
  if (!root || document.documentElement.hasAttribute('data-consumer-canvas')) return { stage() {}, paint() {} };
  root.hidden = false;
  const consent = root.querySelector('[data-inspect-checkout]');
  const sharing = root.querySelector('[data-share-checkout]');
  const shareRow = root.querySelector('[data-checkout-sharing]');
  const results = root.querySelector('[data-checkout-measurements]');
  const report = root.querySelector('[data-checkout-diagnostics-report]');
  const status = root.querySelector('[role=status]');
  let state = diagnosticsState();
  let checked = false;
  const pending = new Map();

  function retain() {
    if (state.enabled && Date.now() - state.at >= expiry) {
      state = { enabled: false };
      pending.clear();
      persist(state);
      render();
    }
    return state.enabled;
  }

  function render() {
    consent.checked = state.enabled;
    sharing.checked = !!state.share && allowsSharing();
    sharing.disabled = !state.enabled;
    report.hidden = !state.enabled;
    if (!state.enabled) {
      results.replaceChildren();
      return;
    }
    for (const [name, label] of Object.entries(stages)) {
      let item = results.querySelector(`[data-checkout-measurement="${name}"]`);
      if (!item) {
        item = document.createElement('li');
        item.dataset.checkoutMeasurement = name;
        results.append(item);
      }
      const timing = timingLabels[state.timing[name]];
      item.textContent = `${label} · ${state.counts[name] ?? 0}${timing ? ` · ${timing}` : ''}`;
    }
  }

  function send(attempt, stage, timing) {
    if (!attempt || !state.share || !allowsSharing()) return;
    void fetch(endpoint, { method: 'POST', credentials: anonymous, referrerPolicy: 'no-referrer',
      keepalive: true, redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ attempt, stage, timing, optIn: true }),
    }).catch(() => {});
  }

  function record(name, elapsed) {
    if (!retain() || !Object.hasOwn(stages, name)) return;
    if (name === 'details' && !state.active) state.active = { reached: [], shared: null };
    const active = state.active;
    if (!active) return;
    const timing = checkoutTimingBucket(elapsed);
    if (!active.reached.includes(name)) {
      active.reached.push(name);
      state.counts[name] = (state.counts[name] ?? 0) + 1;
      if (timing) state.timing[name] = timing;
    }
    if (state.share && allowsSharing()) {
      if (name === 'details' && !active.shared) {
        const id = crypto.randomUUID?.();
        if (id) active.shared = { id, reached: [] };
      }
      if (active.shared && !active.shared.reached.includes(name)) {
        active.shared.reached.push(name);
        send(active.shared.id, name, timing);
      }
    }
    if (name === 'complete') state.active = null;
    persist(state);
    if (root.open) render();
  }

  function stage(name, elapsed) {
    // Very fast responses can reach this callback before the processing frame paints.
    for (const [queued, start] of pending) record(queued, performance.now() - start);
    pending.clear();
    record(name, elapsed);
  }

  function paint(name, started = performance.now()) {
    if (!retain() || pending.has(name)) return;
    if (state.active?.reached.includes(name) && (!state.share || state.active.shared?.reached.includes(name))) return;
    const session = state;
    pending.set(name, started);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (state === session && pending.get(name) === started) {
        pending.delete(name);
        record(name, performance.now() - started);
      }
    }));
  }

  consent.addEventListener('change', () => {
    pending.clear();
    state = consent.checked ? { enabled: true, share: false, at: Date.now(), counts: {}, timing: {}, active: null }
      : { enabled: false };
    persist(state);
    render();
    if (consent.checked && checkoutStage() === 'details') stage('details');
    status.textContent = consent.checked ? 'Checkout diagnostics are on for this tab.' : 'Checkout diagnostics cleared.';
  });
  sharing.addEventListener('change', () => {
    retain();
    if (!state.enabled) return;
    state.share = sharing.checked && allowsSharing();
    // Stages observed locally before consent are kept separate from the shared journey.
    if (state.active) state.active.shared = null;
    if (state.share && checkoutStage() === 'details') record('details');
    else if (state.share) pending.delete('details');
    persist(state);
    status.textContent = !state.share ? 'Anonymous sharing is off.' : checkoutStage() === 'details'
      ? 'Anonymous sharing is on for this tab.' : 'Anonymous sharing starts on the next checkout details screen.';
    render();
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    pending.clear();
    state = diagnosticsState();
    render();
  });
  root.addEventListener('toggle', async () => {
    if (!root.open) return;
    retain();
    render();
    if (checked || !allowsSharing()) return;
    checked = true;
    try {
      const response = await fetch(endpoint, { credentials: anonymous, cache: 'no-store', referrerPolicy: 'no-referrer',
        redirect: 'error', signal: AbortSignal.timeout(3000) });
      if (response.ok && (await response.json()).enabled === true) shareRow.hidden = false;
    } catch {}
  });
  render();
  return { stage, paint };
}
