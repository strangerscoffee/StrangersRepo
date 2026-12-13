const form = document.querySelector('#contact-form');
const fields = form.querySelector('fieldset');
const inputs = fields.querySelectorAll('input, textarea');
const send = fields.querySelector('button[type=submit]');
const status = document.querySelector('#contact-status');
const message = form.elements.message;
const count = document.createElement('span');
count.id = 'contact-message-count';
count.className = 'contact-message-count';
message.after(count);
message.setAttribute('aria-describedby', count.id);
const formatCount = new Intl.NumberFormat('en-GB');
function updateCount() {
  count.textContent = `${formatCount.format(message.value.length)} / ${formatCount.format(message.maxLength)} characters`;
}
message.addEventListener('input', updateCount);
window.addEventListener('pageshow', updateCount);
updateCount();

for (const input of inputs) input.addEventListener('input', () => input.setCustomValidity(''));

const order = new URL(location.href).searchParams.get('order');
const orderReference = /^SC-[A-F0-9]{8}$/.test(order ?? '') ? order : null;
// Keep the linked order visible when a successful send resets the form.
if (orderReference) form.elements.subject.defaultValue = `Help with order ${orderReference}`;
let attempt;

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (send.getAttribute('aria-disabled') === 'true' || !form.reportValidity()) return;
  for (const input of inputs) {
    if (!input.value.trim()) {
      input.setCustomValidity('Please enter a value.');
      input.reportValidity();
      return;
    }
  }
  const details = Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, value.trim()]));
  if (orderReference) details.orderReference = orderReference;
  const snapshot = JSON.stringify(details);
  if (attempt?.snapshot !== snapshot) attempt = { snapshot, key: crypto.randomUUID() };
  inputs.forEach(input => { input.readOnly = true; });
  send.setAttribute('aria-disabled', 'true');
  fields.setAttribute('aria-busy', 'true');
  status.hidden = false;
  status.dataset.state = 'sending';
  status.textContent = 'Sending your message…';
  try {
    const response = await fetch('/api/retail/support', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', accept: 'application/json',
        'x-retail-profile-session': document.body.dataset.retailSupportSession || 'guest' },
      body: JSON.stringify({ ...details, idempotencyKey: attempt.key }),
      signal: AbortSignal.timeout(12_000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'We could not send your message. Try again shortly.');
    if (!/^HELP-[A-F0-9]{8}$/.test(result.reference ?? '')) throw new Error();
    form.reset();
    updateCount();
    attempt = null;
    status.dataset.state = 'sent';
    status.textContent = `Your message was sent to the retail team. Keep reference ${result.reference}.`;
  } catch (error) {
    status.dataset.state = 'error';
    status.textContent = error.name === 'Error' && error.message ? error.message :
      'We couldn’t confirm that your message was sent. Try again to check.';
  } finally {
    fields.removeAttribute('aria-busy');
    inputs.forEach(input => { input.readOnly = false; });
    send.removeAttribute('aria-disabled');
  }
});
fields.disabled = false;
