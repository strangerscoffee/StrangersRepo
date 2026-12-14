export const restockKey = 'strangers-coffee-retail.restock-plan.v1';
const dateFormat = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' });
const day = 86400000;

export function bagGrams(size) {
  const weight = /^(\d{1,5})(g|kg)$/.exec(size);
  const grams = weight ? Number(weight[1]) * (weight[2] === 'kg' ? 1000 : 1) : 0;
  return grams <= 10000 ? grams : 0;
}

export function localDay(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function dateValue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return NaN;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value ? NaN : date.valueOf();
}

export function addDays(value, days) {
  return new Date(dateValue(value) + days * day).toISOString().slice(0, 10);
}

export function displayDay(value) {
  return dateFormat.format(dateValue(value));
}

function integer(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

export function validPlan(plan) {
  return typeof plan?.id === 'string' && plan.id.length > 0 && plan.id.length <= 100 &&
    bagGrams(plan.size) > 0 && typeof plan.grind === 'string' && plan.grind.length <= 100 &&
    integer(plan.qty, 1, 99) && ['estimate', 'interval'].includes(plan.mode) &&
    integer(plan.cups, 1, 20) && integer(plan.dose, 5, 50) && integer(plan.interval, 7, 84) &&
    integer(plan.lead, 0, 14) && Number.isFinite(dateValue(plan.started)) &&
    (plan.next === '' || Number.isFinite(dateValue(plan.next))) && typeof plan.paused === 'boolean';
}

export function planDates(plan) {
  const supplyDays = Math.ceil(bagGrams(plan.size) * plan.qty / (plan.cups * plan.dose));
  const runOut = plan.mode === 'estimate' ? addDays(plan.started, supplyDays) : '';
  const days = plan.mode === 'estimate' ? Math.max(0, supplyDays - plan.lead) : plan.interval;
  return { runOut, reminder: plan.next || addDays(plan.started, days), repeatEvery: Math.max(1, days) };
}

export function readRestockPlan() {
  try {
    const plan = JSON.parse(localStorage.getItem(restockKey));
    return validPlan(plan) ? plan : null;
  } catch { return null; }
}

export function saveRestockPlan(plan) {
  try {
    if (plan) localStorage.setItem(restockKey, JSON.stringify(plan));
    else localStorage.removeItem(restockKey);
    return true;
  } catch { return false; }
}

export function restockPath({ id, size, grind, qty }) {
  return `/coffee/?${new URLSearchParams({ restock: id, size, grind, qty })}#coffee-restock`;
}

export function reminderCalendar(plan, now = new Date(), recurring = false) {
  const { reminder } = planDates(plan);
  const starts = reminder < localDay(now) ? localDay(now) : reminder;
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Strangers Coffee//Restock reminder//EN', 'BEGIN:VEVENT',
    `UID:${crypto.randomUUID()}@strangerscoffee.com`,
    `DTSTAMP:${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`,
    `DTSTART:${starts.replaceAll('-', '')}T090000`,
    `DTEND:${starts.replaceAll('-', '')}T091500`,
    ...(recurring && plan.mode === 'interval' ? [`RRULE:FREQ=DAILY;INTERVAL=${plan.interval}`] : []),
    'SUMMARY:Check your coffee supply', 'DESCRIPTION:Open the Strangers shop to review your restock plan.',
    'BEGIN:VALARM', 'TRIGGER:-PT0M', 'ACTION:DISPLAY', 'DESCRIPTION:Check your coffee supply', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}
