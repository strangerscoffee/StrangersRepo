import { escapeHtml as html } from './html.js';

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const localDate = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeZone: 'UTC' });
const closed = {
  unavailable: 'Collection unavailable', closed: 'Closed on this day',
  'holiday-closed': 'Closed for the holiday', 'closed-today': 'Closed for today',
};

export function collectionDateLabel(value) {
  const date = new Date(value + 'T12:00:00Z');
  return datePattern.test(value) && Number.isFinite(date.getTime()) ? localDate.format(date) : '';
}

export function collectionHoursLabel(slot) {
  return slot?.status === 'open' ? slot.opens + '–' + slot.closes : closed[slot?.status] ?? '';
}

export function collectionPickerMarkup(cafes, cafe, date) {
  return `<div class="field retail-collection-date sc-field">
    <label class="sc-label" for="retail-checkout-collection-date">Collection date</label>
    <input class="sc-input" type="date" name="collectionDate" id="retail-checkout-collection-date" value="${html(date ?? '')}" required>
  </div>
  <fieldset id="retail-checkout-cafe" class="retail-collection-locations">
    <legend class="sc-label" data-edit="checkout.cafe-label">Choose a café</legend>
    ${cafes.map(place => `<label class="retail-collection-location sc-tick" data-card data-collection-cafe="${html(place.id)}">
    <input type="radio" name="cafe" value="${html(place.id)}"${place.id === cafe ? ' checked' : ''} required>
    <span><strong>${html(place.name)}</strong><small class="sc-hint">${html(place.address)}</small></span>
    <small class="retail-collection-hours sc-hint" data-collection-hours></small>
  </label>`).join('')}
  </fieldset>
  <p class="retail-checkout-hint sc-quiet" data-collection-address aria-live="polite"></p>
  <button class="sc-button retail-collection-retry" data-kind="quiet" data-size="small" type="button" data-retry-collection hidden>Try again</button>
  <div class="retail-collection-summary sc-panel" data-kind="inset" data-collection-preview hidden>
    <img src="/consumer-preview/assets/mark.svg" alt="" width="480" height="200" decoding="async">
    <div><strong></strong><small class="sc-hint" data-collection-preview-hours></small>
      <a class="shop-link sc-link" href="/location/" target="_blank" rel="noopener noreferrer">Directions <span aria-hidden="true">↗</span></a>
    </div>
  </div>`;
}

export function createCollectionAvailability(update) {
  let active;
  let pending;

  function reset() {
    pending?.abort();
    pending = undefined;
    active = undefined;
  }

  function load(date = '') {
    if (active?.requested === date || active?.date === date) return active;
    reset();
    const request = new AbortController();
    pending = request;
    const deadline = setTimeout(() => request.abort(), 8000);
    active = { requested: date, loading: true };
    const path = '/api/retail/collection' + (date ? '?' + new URLSearchParams({ date }) : '');
    void (async () => {
      try {
        const response = await fetch(path, { signal: request.signal });
        const model = await response.json();
        if (pending !== request) return;
        if (!response.ok) {
          active = { requested: date, error: model.error === 'invalid_collection_date' ? 'Choose today or a future collection date.' : 'Couldn’t check collection hours.' };
        } else {
          const valid = datePattern.test(model.date) && datePattern.test(model.today) && Array.isArray(model.cafes);
          if (!valid) throw new Error('Invalid collection availability');
          const slots = new Map();
          for (const slot of model.cafes) {
            if (typeof slot?.id !== 'string' || !Number.isSafeInteger(slot.version) || slot.version < 0 ||
                (slot.status === 'open' ? !timePattern.test(slot.opens) || !timePattern.test(slot.closes) : !Object.hasOwn(closed, slot.status))) {
              throw new Error('Invalid collection availability');
            }
            slots.set(slot.id, slot);
          }
          active = { requested: date, date: model.date, today: model.today, slots };
        }
      } catch {
        if (pending !== request) return;
        active = { requested: date, error: 'Couldn’t check collection hours.' };
      } finally {
        clearTimeout(deadline);
        if (pending === request) pending = undefined;
      }
      update();
    })();
    return active;
  }

  return { load, reset };
}

export function paintCollectionPicker(form, cafe, state) {
  const dateInput = form.elements.collectionDate;
  if (state.today) dateInput.min = state.today;
  const list = form.querySelector('#retail-checkout-cafe');
  const notice = form.querySelector('[data-collection-address]');
  const retry = form.querySelector('[data-retry-collection]');
  for (const row of list.querySelectorAll('[data-collection-cafe]')) {
    const id = row.dataset.collectionCafe;
    const slot = state.slots?.get(id);
    const radio = row.querySelector('input');
    radio.disabled = slot?.status !== 'open';
    radio.checked = id === cafe?.id && !radio.disabled;
    row.querySelector('[data-collection-hours]').textContent = collectionHoursLabel(slot);
  }
  const slot = state.slots?.get(cafe?.id);
  const selected = slot?.status === 'open';
  const status = selected ? '' : state.loading ? 'Checking café opening hours…' : state.error
    || ([...(state.slots?.values() ?? [])].some(option => option.status === 'open')
      ? 'Choose an available café.' : 'No cafés offer collection on this date. Try another day.');
  if (notice.textContent !== status) notice.textContent = status;
  retry.hidden = state.error !== 'Couldn’t check collection hours.';
  const preview = form.querySelector('[data-collection-preview]');
  preview.hidden = !selected;
  if (selected) {
    const image = preview.querySelector('img');
    if (image.getAttribute('src') !== cafe.image) image.src = cafe.image;
    preview.querySelector('strong').textContent = cafe.name;
    preview.querySelector('[data-collection-preview-hours]').textContent = collectionDateLabel(state.date) + ' · ' + collectionHoursLabel(slot);
    const directions = preview.querySelector('a');
    directions.href = cafe.map;
    directions.setAttribute('aria-label', 'Directions to ' + cafe.name);
  }
  return selected ? slot : null;
}
