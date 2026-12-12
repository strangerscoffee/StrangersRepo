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

  let cafes, picked, pending = false, writing = false, generation = 0, loadFailure = '';
  let tab = 'regular', period = 'weekday', holiday = today();
  const drafts = new Map();
  const reloads = new Set();
  const feedback = new Map();

  const root = () => document.getElementById('consumerCollection');
  const active = () => cafes?.find(cafe => cafe.id === picked) ?? cafes?.[0];
  const draftFor = cafe => drafts.get(cafe.id) ?? cafe;
  const statusFor = cafe => reloads.has(cafe.id) ? 'Reloading saved settings…' :
    feedback.get(cafe.id)?.status || (drafts.has(cafe.id) ? 'Unsaved changes' : '');
  const failureFor = cafe => feedback.get(cafe.id)?.failure || '';

  function previewDate() {
    if (tab === 'holiday') return holiday;
    const date = dateAt(today());
    while (periodFor(date.toISOString().slice(0, 10)) !== period) date.setUTCDate(date.getUTCDate() + 1);
    return date.toISOString().slice(0, 10);
  }

  function preview(cafe) {
    const day = previewDate();
    const hours = Object.hasOwn(cafe.exceptions, day) ? cafe.exceptions[day] : cafe.regular[periodFor(day)];
    return html`<header class="consumer-panel-title"><h2 id="consumerCollectionPreview">Customer preview</h2><p>Shows the hours saved for this date.</p></header>
      <div>
        <strong>${cafe.name}</strong><small>${cafe.address}</small>
        <dl class="consumer-detail-summary">
          <div><dt>Collection date</dt><dd>${dateLabel(day)}</dd></div>
          <div><dt>${cafe.available && hours ? 'Opening hours' : 'Availability'}</dt>
          <dd>${!cafe.available ? 'Collection unavailable' : hours ? hours.opens + '–' + hours.closes : 'Closed for collection'}</dd></div>
        </dl>
      </div>`;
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
    const mode = hours ? 'custom' : hours === null ? 'closed' : 'regular';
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
      <p role="status">${loadFailure || 'Checking collection settings…'}</p>
      ${loadFailure ? html`<button class="btn soft" type="button" data-collection-reload>Try again</button>` : ''}
    </section>`;
    const draft = draftFor(cafe);
    const reloading = reloads.has(cafe.id);
    const failure = failureFor(cafe);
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
            <button class="btn" type="submit" id="consumerCollectionSave" ${reloading ? raw('disabled') : ''}>${writing ? 'Saving…' : 'Save settings'}</button>
            <button class="btn soft" type="button" data-collection-reload aria-disabled="${reloading}" ${!drafts.has(cafe.id) || writing ? raw('hidden') : ''}>Reload saved settings</button>
          </div>
        </fieldset>
        <p class="hint consumer-collection-status" id="consumerCollectionStatus" role="status">${statusFor(cafe)}</p>
        <p class="consumer-collection-error" role="alert" ${failure ? '' : raw('hidden')}>${failure}</p>
      </form>
      <aside class="group glass consumer-card consumer-collection-preview" aria-labelledby="consumerCollectionPreview">${preview(cafe)}</aside>
    </div>`;
  }

  function render(focus, preventScroll = true) {
    const element = root();
    if (!element) return;
    const focused = document.activeElement;
    if (!focus && element.contains(focused)) {
      if (focused.id) focus = '#' + focused.id;
      else if (focused.name) focus = '[name="' + focused.name + '"]';
      else if (focused.hasAttribute('data-collection-reload')) {
        focus = focused.form ? '[data-collection-reload]:not([hidden])' : '#consumerCollectionCafe, [data-collection-reload]';
      }
      else if (focused.dataset.collectionTab) focus = '[data-collection-tab="' + focused.dataset.collectionTab + '"]';
      else if (focused.closest('.consumer-collection-exceptions')) focus = '.consumer-collection-exceptions summary';
    }
    put(element, content());
    if (focus) {
      const target = element.querySelector(focus);
      if (target?.matches('.consumer-collection-exceptions summary')) target.parentElement.open = true;
      const available = target && !target.matches(':disabled, [hidden]') ? target : null;
      (available ?? element.querySelector('#consumerCollectionSave:enabled') ??
        element.querySelector('#consumerCollectionCafe:enabled'))?.focus({ preventScroll });
    }
  }

  function renderFeedback(cafe) {
    const form = root()?.querySelector('#consumerCollectionForm');
    if (!form) return;
    const reloading = reloads.has(cafe.id);
    const reload = form.querySelector('[data-collection-reload]');
    reload.hidden = !drafts.has(cafe.id) || writing;
    reload.setAttribute('aria-disabled', reloading);
    form.querySelector('#consumerCollectionSave').disabled = reloading;
    const status = form.querySelector('#consumerCollectionStatus');
    const message = statusFor(cafe);
    if (status.textContent !== message) status.textContent = message;
    const alert = form.querySelector('[role="alert"]');
    const failure = failureFor(cafe);
    alert.hidden = !failure;
    alert.textContent = failure;
  }

  async function load() {
    if (pending || cafes) return;
    const started = generation;
    pending = true;
    try {
      const result = await api('GET', endpoint);
      if (started !== generation) return;
      if (!Array.isArray(result.cafes) || !result.cafes.length) throw new Error('No collection locations are configured.');
      cafes = result.cafes;
      loadFailure = '';
    } catch (error) {
      if (started === generation) loadFailure = error.message;
    } finally {
      if (started === generation) {
        pending = false;
        render();
      }
    }
  }

  async function reload(cafe) {
    const draft = drafts.get(cafe.id);
    if (!draft || writing || reloads.has(cafe.id)) return;
    const started = generation;
    reloads.add(cafe.id);
    feedback.delete(cafe.id);
    renderFeedback(cafe);
    let discarded = false;
    try {
      const result = await api('GET', endpoint);
      if (started !== generation) return;
      const latest = Array.isArray(result.cafes) && result.cafes.find(item => item?.id === cafe.id);
      if (!latest || !Number.isSafeInteger(latest.version) || latest.version < cafe.version) {
        throw new Error('Saved settings for this café could not be loaded. Try again.');
      }
      cafes = cafes.map(item => item.id === cafe.id ? latest : item);
      // Only discard the draft the user had when they requested the reload.
      if (drafts.get(cafe.id) === draft) {
        drafts.delete(cafe.id);
        discarded = true;
        feedback.set(cafe.id, { status: 'Saved settings reloaded.' });
      }
    } catch (error) {
      if (started === generation) feedback.set(cafe.id, { failure: error.message });
    } finally {
      if (started === generation) {
        reloads.delete(cafe.id);
        const current = active();
        if (current?.id === cafe.id) {
          if (discarded) render();
          else {
            renderFeedback(current);
            const card = root()?.querySelector('.consumer-collection-preview');
            if (card) put(card, preview(current));
          }
        }
      }
    }
  }

  function readDraft(form) {
    const cafe = active();
    const draft = structuredClone(draftFor(cafe));
    const fields = form.elements;
    draft.available = fields.available.checked;
    const slot = () => ({ opens: fields.opens?.value ?? '', closes: fields.closes?.value ?? '' });
    if (tab === 'regular') draft.regular[period] = fields.closed.checked ? null : slot();
    if (tab === 'holiday' && holiday) {
      if (fields.mode.value === 'regular') delete draft.exceptions[holiday];
      else draft.exceptions[holiday] = fields.mode.value === 'closed' ? null : slot();
    }
    drafts.set(cafe.id, draft);
    return draft;
  }

  function validateSchedule(cafe, draft) {
    const schedules = [
      ...Object.entries(draft.regular).map(([key, hours]) => ({ tab: 'regular', key, hours, label: DAYS[key] })),
      ...Object.entries(draft.exceptions).map(([key, hours]) => ({ tab: 'holiday', key, hours, label: dateLabel(key) })),
    ];
    for (const schedule of schedules) {
      const hours = schedule.hours;
      if (!hours || (hours.opens && hours.closes && hours.opens < hours.closes)) continue;
      tab = schedule.tab;
      if (tab === 'regular') period = schedule.key;
      else holiday = schedule.key;
      const failure = !hours.opens || !hours.closes
        ? `Enter opening and closing times for ${schedule.label}.`
        : `Enter a closing time after the opening time for ${schedule.label}.`;
      feedback.set(cafe.id, { failure });
      render(hours.opens ? '[name="closes"]' : '[name="opens"]', false);
      return false;
    }
    return true;
  }

  async function save(form) {
    const cafe = active();
    if (!cafe || writing || reloads.has(cafe.id) || !form.reportValidity()) return;
    const draft = readDraft(form);
    if (!validateSchedule(cafe, draft)) return;
    const started = generation;
    const collection = root();
    const restoreFocus = form.contains(document.activeElement);
    writing = true;
    feedback.delete(cafe.id);
    render();
    try {
      // A newer preview may have arrived after this full schedule was edited.
      const { cafe: result } = await api('PUT', endpoint + '/' + encodeURIComponent(cafe.id), {
        ifVersion: draft.version, available: draft.available, regular: draft.regular, exceptions: draft.exceptions,
      });
      if (started !== generation) return;
      if (result?.id !== cafe.id || !Number.isSafeInteger(result.version) || result.version <= cafe.version) {
        throw new Error('The save could not be confirmed. Reload saved settings before trying again.');
      }
      cafes = cafes.map(item => item.id === cafe.id ? result : item);
      drafts.delete(cafe.id);
      feedback.set(cafe.id, { status: 'Collection settings saved.' });
    } catch (error) {
      if (started === generation) feedback.set(cafe.id, { failure: error.message });
    } finally {
      if (started === generation) {
        writing = false;
        const focus = restoreFocus && collection === root() && document.activeElement === document.body;
        render(focus ? '#consumerCollectionSave' : undefined);
      }
    }
  }

  function editTime(event) {
    const { name, value } = event.target;
    if (name !== 'opens' && name !== 'closes') return;
    const form = event.target.closest('#consumerCollectionForm');
    const cafe = active();
    if (!form || !cafe || writing) return;
    if (event.type === 'change') {
      const draft = draftFor(cafe);
      const hours = tab === 'regular' ? draft.regular[period] : draft.exceptions[holiday];
      if ((hours?.[name] ?? '') === value) return;
    }
    feedback.delete(cafe.id);
    readDraft(form);
    renderFeedback(cafe);
  }

  document.addEventListener('input', editTime);
  document.addEventListener('change', event => {
    const form = event.target.closest('#consumerCollectionForm');
    const cafe = active();
    if (!form || !cafe || writing) return;
    const { name, value, id } = event.target;
    if (name === 'opens' || name === 'closes') {
      editTime(event);
      return;
    }
    if (name === 'cafe') picked = value;
    else if (name === 'period') period = value;
    else if (name === 'holiday') holiday = value;
    else {
      feedback.delete(cafe.id);
      readDraft(form);
    }
    render(id ? '#' + id : '[name="' + name + '"]');
  });

  document.addEventListener('click', event => {
    const button = event.target.closest('#consumerCollection button');
    if (!button) return;
    if (button.hasAttribute('data-collection-reload')) {
      const cafe = active();
      if (cafe) void reload(cafe);
      else void load();
      return;
    }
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
      loadFailure = '';
      tab = 'regular';
      period = 'weekday';
      holiday = today();
      drafts.clear();
      feedback.clear();
      reloads.clear();
    },
  };
};
