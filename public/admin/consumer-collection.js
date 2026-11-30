window.AdminConsumerCollection = ({ api, html, raw, put, endpoint }) => {
  const DAYS = { weekday: 'Monday to Friday', saturday: 'Saturday', sunday: 'Sunday' };
  const ymd = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
  const readable = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeZone: 'UTC' });
  const today = () => {
    const parts = Object.fromEntries(ymd.formatToParts(new Date()).map(({ type, value }) => [type, value]));
    return [parts.year, parts.month, parts.day].join('-');
  };
  const dateAt = value => new Date(value + 'T12:00:00Z');
  const dateLabel = value => Number.isFinite(dateAt(value).getTime()) ? readable.format(dateAt(value)) : 'Choose a date';
  const periodFor = date => {
    const day = dateAt(date).getUTCDay();
    return day === 0 ? 'sunday' : day === 6 ? 'saturday' : 'weekday';
  };

  let cafes, picked, pending = false, writing = false, generation = 0, failure = '', status = '';
  let tab = 'regular', period = 'weekday', holiday = today(), emptyCustomDate = '';
  const drafts = new Map();

  const root = () => document.getElementById('consumerCollection');
  const active = () => cafes?.find(cafe => cafe.id === picked) ?? cafes?.[0];
  const draftFor = cafe => drafts.get(cafe.id) ?? cafe;
  function editCafe(cafe) {
    if (!drafts.has(cafe.id)) drafts.set(cafe.id, structuredClone(cafe));
    return drafts.get(cafe.id);
  }

  function previewDate() {
    if (tab === 'holiday') return holiday;
    const date = dateAt(today());
    while (periodFor(date.toISOString().slice(0, 10)) !== period) date.setUTCDate(date.getUTCDate() + 1);
    return date.toISOString().slice(0, 10);
  }

  function preview(cafe) {
    const day = previewDate();
    const hours = Object.hasOwn(cafe.exceptions, day) ? cafe.exceptions[day] : cafe.regular[periodFor(day)];
    return html`<aside class="group glass consumer-card consumer-collection-preview" aria-labelledby="consumerCollectionPreview">
      <header class="consumer-panel-title"><h2 id="consumerCollectionPreview">Customer preview</h2><p>Shows the hours saved for this date.</p></header>
      <div>
        <strong>${cafe.name}</strong><small>${cafe.address}</small>
        <dl class="consumer-detail-summary">
          <div><dt>Collection date</dt><dd>${dateLabel(day)}</dd></div>
          <div><dt>${cafe.available && hours ? 'Opening hours' : 'Availability'}</dt>
          <dd>${!cafe.available ? 'Collection unavailable' : hours ? hours.opens + '–' + hours.closes : 'Closed for collection'}</dd></div>
        </dl>
      </div>
    </aside>`;
  }

  function timeFields(hours, off = false) {
    return html`<div class="consumer-collection-grid">
      <label class="field"><span class="fl">Opens</span><input name="opens" type="time" value="${hours?.opens ?? ''}" ${off ? raw('disabled') : raw('required')}></label>
      <label class="field"><span class="fl">Closes</span><input name="closes" type="time" value="${hours?.closes ?? ''}" ${off ? raw('disabled') : raw('required')}></label>
    </div>`;
  }

  function regularSchedule(draft) {
    const hours = draft.regular[period];
    return html`<fieldset class="consumer-collection-fields" aria-label="Regular opening hours">
      <label class="field"><span class="fl">Days</span><select id="consumerCollectionPeriod" name="period">
        ${Object.entries(DAYS).map(([value, label]) => html`<option value="${value}" ${period === value ? raw('selected') : ''}>${label}</option>`)}
      </select></label>
      ${timeFields(hours, !hours)}
      <label class="consumer-collection-check"><input type="checkbox" name="closed" ${hours ? '' : raw('checked')}><span>Closed on these days</span></label>
    </fieldset>`;
  }

  function holidaySchedule(draft) {
    const hours = draft.exceptions[holiday];
    const mode = emptyCustomDate === holiday || hours ? 'custom' : hours === null ? 'closed' : 'regular';
    const exceptions = Object.entries(draft.exceptions).filter(([day]) => day >= today()).sort(([a], [b]) => a.localeCompare(b));
    return html`<fieldset class="consumer-collection-fields" aria-label="Holiday hours">
      <label class="field"><span class="fl">Date</span><input id="consumerCollectionDate" name="holiday" type="date" required value="${holiday}"></label>
      <label class="field"><span class="fl">Schedule</span><select id="consumerCollectionMode" name="mode">
        ${[['regular', 'Use regular hours'], ['closed', 'Closed for the day'], ['custom', 'Set different hours']].map(([value, label]) =>
          html`<option value="${value}" ${mode === value ? raw('selected') : ''}>${label}</option>`)}
      </select></label>
      ${mode === 'custom' ? timeFields(hours) : ''}
    </fieldset>
    ${exceptions.length ? html`<details class="consumer-collection-exceptions"><summary>Upcoming exceptions (${exceptions.length})</summary><ul>
      ${exceptions.map(([day, slot]) => html`<li><button class="btn soft" type="button" data-collection-date="${day}">${dateLabel(day)}</button>
        <span>${slot ? slot.opens + '–' + slot.closes : 'Closed'}</span></li>`)}
    </ul></details>` : ''}`;
  }

  function content() {
    const cafe = active();
    if (!cafe) return html`<section class="group glass consumer-card">
      <header class="consumer-panel-title"><h2>Collection settings</h2></header>
      <p role="status">${failure || 'Checking collection settings…'}</p>
      ${failure ? html`<button class="btn soft" type="button" data-collection-reload>Try again</button>` : ''}
    </section>`;
    const draft = draftFor(cafe);
    return html`<div class="consumer-collection-layout">
      <form class="group glass consumer-card consumer-collection-form" id="consumerCollectionForm" aria-busy="${writing}">
        <header class="consumer-panel-title"><h2>Collection settings</h2></header>
        <fieldset class="consumer-collection-fields" aria-label="Collection configuration" ${writing ? raw('disabled') : ''}>
          <label class="field"><span class="fl">Café</span><select id="consumerCollectionCafe" name="cafe">
            ${cafes.map(place => html`<option value="${place.id}" ${cafe.id === place.id ? raw('selected') : ''}>${place.name}</option>`)}
          </select></label>
          <label class="consumer-collection-check consumer-collection-availability">
            <input type="checkbox" name="available" ${draft.available ? raw('checked') : ''}>
            <span><strong>Offer collection at this café</strong><small>Customers can select this café during checkout.</small></span>
          </label>
          <div class="consumer-collection-nav" role="group" aria-label="Collection schedule type">
            <button type="button" data-collection-tab="regular" aria-pressed="${tab === 'regular'}">Opening hours</button>
            <button type="button" data-collection-tab="holiday" aria-pressed="${tab === 'holiday'}">Holiday dates</button>
          </div>
          ${tab === 'holiday' ? holidaySchedule(draft) : regularSchedule(draft)}
          <div class="consumer-collection-actions">
            <button class="btn" type="submit" id="consumerCollectionSave">${writing ? 'Saving…' : 'Save settings'}</button>
            ${drafts.has(cafe.id) && !writing ? html`<button class="btn soft" type="button" data-collection-reload>Reload saved settings</button>` : ''}
          </div>
        </fieldset>
        <p class="hint consumer-collection-status" id="consumerCollectionStatus" role="status">${status}</p>
        ${failure ? html`<p class="consumer-collection-error" role="alert">${failure}</p>` : ''}
      </form>
      ${preview(cafe)}
    </div>`;
  }

  function render(focus) {
    const element = root();
    if (!element) return;
    put(element, content());
    if (focus) element.querySelector(focus)?.focus({ preventScroll: true });
  }

  async function load(force = false) {
    if (pending || !force && cafes) return;
    const started = ++generation;
    pending = true;
    try {
      const result = await api('GET', endpoint);
      if (started !== generation) return;
      if (!result.cafes?.length) throw new Error('No collection locations are configured.');
      cafes = result.cafes;
      failure = status = '';
      drafts.clear();
      emptyCustomDate = '';
    } catch (error) {
      if (started === generation) failure = error.message;
    } finally {
      if (started === generation) {
        pending = false;
        render();
      }
    }
  }

  function readDraft(form) {
    const draft = editCafe(active());
    const fields = form.elements;
    draft.available = fields.available.checked;
    const slot = () => ({ opens: fields.opens?.value ?? '', closes: fields.closes?.value ?? '' });
    if (tab === 'regular') draft.regular[period] = fields.closed.checked ? null : slot();
    if (tab === 'holiday' && holiday) {
      if (fields.mode.value === 'regular') delete draft.exceptions[holiday];
      else draft.exceptions[holiday] = fields.mode.value === 'closed' ? null : slot();
    }
    emptyCustomDate = '';
    return draft;
  }

  async function save(form) {
    if (writing || !form.reportValidity()) return;
    const cafe = active();
    const draft = readDraft(form);
    const started = generation;
    writing = true;
    status = failure = '';
    render();
    try {
      const { cafe: result } = await api('PUT', endpoint + '/' + encodeURIComponent(cafe.id), {
        ifVersion: cafe.version, available: draft.available, regular: draft.regular, exceptions: draft.exceptions,
      });
      if (started !== generation) return;
      if (result?.id !== cafe.id || !Number.isSafeInteger(result.version) || result.version <= cafe.version) {
        throw new Error('The save could not be confirmed. Reload saved settings before trying again.');
      }
      cafes = cafes.map(item => item.id === cafe.id ? result : item);
      drafts.delete(cafe.id);
      status = 'Collection settings saved.';
    } catch (error) {
      if (started === generation) failure = error.message;
    } finally {
      if (started === generation) {
        writing = false;
        render('#consumerCollectionSave');
      }
    }
  }

  document.addEventListener('change', event => {
    const form = event.target.closest('#consumerCollectionForm');
    if (!form || !active()) return;
    const { name, value } = event.target;
    failure = '';
    if (name === 'cafe') picked = value;
    else if (name === 'period') period = value;
    else if (name === 'holiday') holiday = value;
    else {
      readDraft(form);
      if (name === 'mode' && value === 'custom') emptyCustomDate = holiday;
    }
    status = drafts.has(active().id) ? 'Unsaved changes' : '';
    if (name === 'opens' || name === 'closes') {
      form.querySelector('#consumerCollectionStatus').textContent = status;
      form.querySelector('[role="alert"]')?.remove();
    } else {
      render(name === 'cafe' || name === 'period' || name === 'holiday' || name === 'mode' ? '#' + event.target.id : '[name="' + name + '"]');
    }
  });

  document.addEventListener('click', event => {
    const button = event.target.closest('#consumerCollection button');
    if (!button) return;
    if (button.hasAttribute('data-collection-reload')) void load(true);
    if (button.dataset.collectionTab) {
      tab = button.dataset.collectionTab;
      render('[data-collection-tab="' + tab + '"]');
    }
    if (button.dataset.collectionDate) {
      holiday = button.dataset.collectionDate;
      render('#consumerCollectionDate');
    }
  });

  document.addEventListener('submit', event => {
    if (event.target.id !== 'consumerCollectionForm') return;
    event.preventDefault();
    void save(event.target);
  });

  return {
    load,
    view: () => html`<div id="consumerCollection">${content()}</div>`,
    clear() {
      ++generation;
      pending = writing = false;
      cafes = picked = undefined;
      failure = status = emptyCustomDate = '';
      tab = 'regular';
      period = 'weekday';
      holiday = today();
      drafts.clear();
    },
  };
};
