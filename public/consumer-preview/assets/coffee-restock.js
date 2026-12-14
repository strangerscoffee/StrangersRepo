import { grindLabel, sizeNames } from './checkout.js';
import { escapeHtml as html } from './html.js';
import { money } from './store.js';
import { addDays, bagGrams, displayDay, localDay, planDates, readRestockPlan, reminderCalendar,
  restockKey, saveRestockPlan, validPlan } from './restock-plan.js';

const defaultPlan = () => ({ id: '', size: '', grind: '', qty: 1, mode: 'estimate', cups: 2, dose: 15,
  interval: 28, lead: 3, started: localDay(), next: '', paused: false });
const option = (value, label, selected) => `<option value="${html(value)}" ${selected === value ? 'selected' : ''}>${html(label)}</option>`;
const currentOptions = product => Object.entries(product?.prices ?? {}).filter(([size, price]) =>
  bagGrams(size) && Number.isSafeInteger(price) && price >= 0);
const eligible = product => !product.category && product.available !== false && currentOptions(product).length && product.grinds?.length;
const variant = (product, plan) => eligible(product) && currentOptions(product).some(([size]) => size === plan.size)
  && product.grinds.includes(plan.grind);

export function setupCoffeeRestock(root, { products, availability, refresh, addToCart }) {
  const form = root.querySelector('form');
  const settings = root.querySelector('details');
  const status = root.querySelector('[data-restock-status]');
  const summary = root.querySelector('[data-restock-summary]');
  const actionBar = root.querySelector('[data-restock-actions]');
  const preview = root.querySelector('[data-restock-preview]');
  const replacement = root.querySelector('[data-restock-replacement]');
  const save = root.querySelector('[type=submit]');
  const { id, size, grind, qty, mode, cups, dose, interval, lead, started, next } = form.elements;
  let plan = readRestockPlan();
  let reviewing = false;
  let checking = false;
  let initial = true;
  let changed = false;
  const getProduct = key => products.find(product => product.id === key);

  function draft() {
    return { id: id.value, size: size.value, grind: grind.value, qty: qty.valueAsNumber, mode: mode.value,
      cups: cups.valueAsNumber, dose: dose.valueAsNumber, interval: interval.valueAsNumber, lead: lead.valueAsNumber,
      started: started.value, next: next.value, paused: plan?.paused ?? false };
  }

  function fillOptions(selection, unavailable) {
    const available = availability.known ? products.filter(eligible) : [];
    const matched = available.find(product => product.id === selection.id);
    const selected = matched ?? available[0];
    id.innerHTML = available.length ? available.map(product => option(product.id, product.name, selected.id)).join('')
      : option('', availability.known ? 'No coffees available' : 'Checking availability', '');
    size.innerHTML = currentOptions(selected).map(([key]) => option(key, sizeNames[key] ?? key, selection.size)).join('');
    grind.innerHTML = (selected?.grinds ?? []).map(key => option(key, grindLabel(key), selection.grind)).join('');
    const changedVariant = selection.id && (!matched || selection.size && size.value !== selection.size ||
      selection.grind && grind.value !== selection.grind);
    replacement.hidden = !(unavailable && changedVariant && available.length);
    save.disabled = !available.length;
  }

  function fillForm(selection) {
    fillOptions(selection, true);
    for (const field of [qty, mode, cups, dose, interval, lead, started, next]) field.value = selection[field.name];
    renderPreview();
  }

  function renderPreview() {
    const value = draft();
    const estimate = value.mode === 'estimate';
    root.querySelector('[data-estimate-fields]').hidden = !estimate;
    root.querySelector('[data-interval-fields]').hidden = estimate;
    interval.disabled = estimate;
    for (const field of [cups, dose, lead]) field.disabled = !estimate;
    const date = validPlan(value) ? planDates(value) : null;
    preview.textContent = !date ? '' : [date.runOut && `Estimated run-out ${displayDay(date.runOut)}.`,
      `Next reminder ${displayDay(date.reminder)}.`].filter(Boolean).join(' ');
  }

  function renderPlan() {
    const item = plan && getProduct(plan.id);
    const current = plan && availability.known && item && variant(item, plan);
    actionBar.hidden = !plan;
    const add = actionBar.querySelector('[data-restock-action="add"]');
    const calendar = actionBar.querySelector('[data-restock-action="calendar"]');
    const repeat = actionBar.querySelector('[data-restock-action="repeat"]');
    const pause = actionBar.querySelector('[data-restock-action="pause"]');
    const skip = actionBar.querySelector('[data-restock-action="skip"]');
    if (!plan) {
      summary.textContent = 'Choose a bag and estimate when you’ll need more, or set your own repeat interval.';
      return;
    }
    const { runOut, reminder } = planDates(plan);
    const due = !plan.paused && reminder <= localDay();
    const stock = current ? `${money(item.prices[plan.size] * plan.qty)} before delivery.` : availability.known
      ? 'This bag or grind is currently unavailable. Edit your plan to choose an available option.'
      : 'Current stock and price are being checked.';
    summary.innerHTML = `<p class="restock-due">${plan.paused ? 'Reminders paused' : due ? 'Time to check your coffee supply'
      : `Next reminder ${displayDay(reminder)}`}</p>
      <p>${html(item?.name ?? 'Saved coffee')} · ${plan.qty} × ${html(sizeNames[plan.size] ?? plan.size)} · ${html(grindLabel(plan.grind))}</p>
      ${runOut ? `<p>Estimated run-out ${displayDay(runOut)}.</p>` : `<p>Every ${plan.interval} days.</p>`}<p>${stock}</p>`;
    add.disabled = !current;
    add.textContent = current ? `Add to cart · ${money(item.prices[plan.size] * plan.qty)}` : 'Add to cart';
    calendar.hidden = plan.paused;
    repeat.hidden = plan.paused || plan.mode !== 'interval';
    skip.hidden = plan.paused;
    pause.textContent = plan.paused ? 'Resume reminders' : 'Pause reminders';
  }

  function updatePlan(updated, message, focus) {
    if (!saveRestockPlan(updated)) {
      status.textContent = 'This browser couldn’t save your restock plan.';
      return false;
    }
    plan = updated;
    renderPlan();
    status.textContent = message;
    focus?.focus({ preventScroll: true });
    return true;
  }

  form.addEventListener('input', event => {
    changed = true;
    if (event.target === id) fillOptions({ id: id.value }, false);
    if ([mode, started, interval, lead, qty, size, cups, dose].includes(event.target)) next.value = '';
    renderPreview();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const value = draft();
    const item = getProduct(value.id);
    if (!availability.known || !item || !variant(item, value) || !validPlan(value)) {
      status.textContent = 'Review the coffee options and reminder dates before saving.';
      return;
    }
    if (updatePlan(value, 'Restock plan saved on this device.', settings.querySelector('summary'))) {
      changed = false;
      settings.open = false;
      settings.querySelector('summary').textContent = 'Edit restock plan';
    }
  });

  actionBar.addEventListener('click', async event => {
    const control = event.target.closest('[data-restock-action]');
    if (!control || !plan) return;
    const which = control.dataset.restockAction;
    if (which === 'calendar' || which === 'repeat') {
      const file = new Blob([reminderCalendar(plan, new Date(), which === 'repeat')], { type: 'text/calendar;charset=utf-8' });
      const url = URL.createObjectURL(file);
      const download = document.createElement('a');
      download.href = url;
      download.download = 'strangers-coffee-reminder.ics';
      download.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status.textContent = 'Open the downloaded reminder in your calendar to use it.';
      return;
    }
    if (which === 'add') {
      if (checking) return;
      const item = getProduct(plan.id);
      if (!item || !variant(item, plan) || !availability.known) return;
      const currentPlan = plan;
      const shown = item.prices[plan.size];
      checking = true;
      control.setAttribute('aria-disabled', 'true');
      status.textContent = 'Checking current price and availability…';
      const ready = await refresh();
      checking = false;
      control.removeAttribute('aria-disabled');
      renderPlan();
      if (plan !== currentPlan) return;
      const updated = getProduct(plan.id);
      if (!ready || !updated || !variant(updated, plan)) {
        status.textContent = 'We couldn’t confirm availability. Check stock before adding this coffee.';
        if (document.activeElement === document.body) settings.querySelector('summary').focus();
        return;
      }
      if (updated.prices[plan.size] !== shown) {
        status.textContent = 'The price changed. Review the updated total before adding it.';
        return;
      }
      status.textContent = addToCart(plan, updated, control) ? '' : 'This quantity would put your cart over the limit of 99 of one option.';
      return;
    }
    const heading = settings.querySelector('summary');
    const today = localDay();
    const date = planDates(plan);
    const base = date.reminder > today ? date.reminder : today;
    const actions = {
      pause: [{ ...plan, paused: !plan.paused }, plan.paused ? 'Reminders resumed.' : 'Reminders paused. Update any separate calendar reminders in your calendar.'],
      skip: [{ ...plan, next: addDays(base, date.repeatEvery) }, 'Next reminder moved. Update separate calendar reminders in your calendar.'],
      restocked: [{ ...plan, started: today, next: '' }, 'Restock recorded and reminder updated.'],
      remove: [null, 'Restock plan removed from this device.'],
    };
    if (!Object.hasOwn(actions, which)) return;
    const [updated, message] = actions[which];
    if (updatePlan(updated, message, which === 'remove' ? heading : undefined)) {
      heading.textContent = plan ? 'Edit restock plan' : 'Set up restock reminders';
      if (!changed || !plan) fillForm(plan ?? defaultPlan());
    }
  });

  function render() {
    if (initial && availability.known) {
      initial = false;
      const params = new URLSearchParams(location.search);
      const requested = params.get('restock');
      const wantedQty = params.get('qty');
      const selection = requested ? { ...defaultPlan(), id: requested, size: params.get('size') ?? '',
        grind: params.get('grind') ?? '', qty: /^[1-9]\d?$/.test(wantedQty ?? '') ? Number(wantedQty) : 1 } : null;
      fillForm(selection ?? plan ?? defaultPlan());
      if (requested) {
        for (const name of ['restock', 'size', 'grind', 'qty']) params.delete(name);
        const query = params.size ? `?${params}` : '';
        history.replaceState(history.state, '', location.pathname + query + location.hash);
        settings.open = true;
        changed = true;
      }
    } else if (availability.known) {
      fillOptions(draft(), true);
      renderPreview();
    } else {
      save.disabled = true;
    }
    renderPlan();
  }

  window.addEventListener('storage', event => {
    if (event.key !== restockKey && event.key !== null) return;
    plan = readRestockPlan();
    if (!changed) fillForm(plan ?? defaultPlan());
    renderPlan();
    settings.querySelector('summary').textContent = plan ? 'Edit restock plan' : 'Set up restock reminders';
    status.textContent = 'Restock plan changed in another tab.';
  });
  root.hidden = false;
  settings.querySelector('summary').textContent = plan ? 'Edit restock plan' : 'Set up restock reminders';
  fillForm(plan ?? defaultPlan());
  render();
  return render;
}
