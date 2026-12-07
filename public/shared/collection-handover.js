/* The same collection workflow is used in Admin and staff Wholesale. */
(() => {
  const { el } = window.SC;
  const batchLimit = 20;
  const writeBatch = 3;
  const dateTime = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London',
  });

  const count = (amount, singular, plural = singular + 's') => amount + ' ' + (amount === 1 ? singular : plural);
  const boxes = orders => orders.reduce((total, order) => total + order.parcels.length, 0);
  const boxCount = orders => count(boxes(orders), 'box', 'boxes');
  const total = orders => count(orders.length, 'order') + ' · ' + boxCount(orders);

  function mount(host, { role, load, submit, onChange, checkAccess, requestedOnly = false }) {
    const admin = role === 'admin';
    let pendingOnly = admin && requestedOnly;
    let preselect = pendingOnly;
    let orders = [];
    let cursor = '';
    let loading;
    let probe;
    let loaded = false;
    let saving;
    let destroyed = false;
    let reviewing = [];
    let receiptFocus = false;
    const selected = new Set();

    const ready = order => admin || !order.request;
    const chosen = () => orders.filter(order => selected.has(order.id));
    const bulkChoice = () => orders.filter(ready).slice(0, batchLimit);
    const allChosen = all => all.length > 0 && all.every(order => selected.has(order.id));
    const button = (label, fn, soft = true) => el('button', {
      type: 'button', class: soft ? 'btn soft' : 'btn', text: label, onclick: fn,
    });
    const note = (className, value) => el('p', { class: className, text: value });
    const toggleRequest = button('', () => {
      pendingOnly = !pendingOnly;
      selected.clear();
      refresh();
    });
    const refreshButton = button('Refresh', () => refresh());
    const selectButton = button('Select all ready', () => {
      const all = bulkChoice();
      const clear = allChosen(all);
      selected.clear();
      if (!clear) for (const order of all) selected.add(order.id);
      showSelection();
    });
    const moreButton = button('Load more orders', () => read(true));
    const status = el('p', { class: 'ch-message', role: 'status', hidden: true });
    const receipt = el('div', { class: 'ch-receipt', hidden: true });
    const list = el('ul', { class: 'ch-orders', 'aria-label': 'Orders ready for collection' });
    const summary = el('strong', { class: 'ch-total', 'aria-live': 'polite' });
    const selectionNote = note('ch-meta', 'Choose the orders the driver collected.');
    const reviewButton = button('Review collection', openReview, false);
    const toolbar = el('div', { class: 'ch-toolbar' }, el('div', {}, summary, selectionNote), reviewButton);
    const controls = el('div', { class: 'ch-list-controls' }, selectButton, note('ch-meta', 'Up to ' + batchLimit + ' orders at a time'));
    const panel = el('section', { class: 'ch-panel', 'aria-label': 'Daily collection' },
      el('header', { class: 'ch-heading' },
        el('div', {}, el('h2', {}, 'Daily collection'),
          note('ch-description', admin
            ? 'Confirm the orders handed to the driver at collection.'
            : 'Record the orders handed to the driver and send them to Admin.')),
        el('div', { class: 'ch-nav' }, admin ? toggleRequest : null, refreshButton)),
      receipt, status,
      el('div', { class: 'ch-workspace' }, el('div', { class: 'ch-queue' }, controls, list, moreButton), toolbar));

    const reviewTitle = el('h2', { tabindex: '-1', text: 'Review collection' });
    const reviewSummary = note('ch-meta', '');
    const reviewList = el('ul', { class: 'ch-review-orders', 'aria-label': 'Orders in this collection' });
    const verified = el('input', { type: 'checkbox', required: true, onchange: () => {
      accept.disabled = !verified.checked;
    } });
    const back = button('Back to selection', () => dialog.close());
    const accept = el('button', { type: 'submit', class: 'btn', text: admin ? 'Confirm collection' : 'Send to Admin' });
    const progress = el('p', { class: 'ch-meta', role: 'status', hidden: true });
    const reviewBody = el('div', { class: 'ch-review-body' }, reviewList,
      el('label', { class: 'ch-verification' }, verified,
        el('span', {}, 'I confirm that the driver collected every box in this selection.')));
    const form = el('form', { class: 'ch-form', onsubmit: save },
      reviewBody,
      el('footer', { class: 'ch-review-footer' },
        note('ch-meta', admin
          ? 'Eligible invoices will be queued after dispatch is recorded.'
          : 'Admin will review this handover before recording dispatch.'),
        progress,
        el('div', { class: 'ch-review-actions' }, back, accept)));
    const dialog = el('dialog', { class: 'ch-review', 'aria-label': 'Review collection' },
      el('header', { class: 'ch-review-heading' }, reviewTitle, reviewSummary), form);

    dialog.addEventListener('cancel', event => {
      if (saving) event.preventDefault();
    });
    dialog.addEventListener('keydown', event => {
      if (event.key !== 'Tab') return;
      const controls = [verified, back, accept].filter(control => !control.disabled);
      const first = controls[0];
      const last = controls.at(-1);
      const focused = document.activeElement;
      if (!controls.length || (event.shiftKey && (focused === first || !controls.includes(focused)))) {
        event.preventDefault();
        (last || reviewTitle).focus();
      } else if (!event.shiftKey && focused === last) {
        event.preventDefault();
        first.focus();
      }
    });
    dialog.addEventListener('close', () => {
      reviewing = [];
      if (destroyed || !host.isConnected) return;
      if (receiptFocus) {
        receiptFocus = false;
        receipt.querySelector('[tabindex]')?.focus();
      } else reviewButton.focus({ preventScroll: true });
    });

    function setStatus(message, error = false) {
      status.textContent = message;
      status.hidden = !message;
      status.classList.toggle('ch-error', error);
      status.setAttribute('role', error ? 'alert' : 'status');
    }

    function showSelection() {
      const choice = chosen();
      const hasReady = orders.some(ready);
      const busy = Boolean(loading || saving);
      const selectedLimit = selected.size >= batchLimit;
      for (const input of list.querySelectorAll('input')) {
        input.checked = selected.has(input.value);
        input.disabled = busy || input.dataset.ready === 'false' || (selectedLimit && !input.checked);
      }
      selectButton.disabled = busy || !hasReady;
      selectButton.textContent = allChosen(bulkChoice()) ? 'Clear selection' : 'Select all ready';
      reviewButton.disabled = busy || !selected.size;
      refreshButton.disabled = busy;
      toggleRequest.disabled = busy;
      toggleRequest.textContent = pendingOnly ? 'Show all ready orders' : 'Show staff requests';
      moreButton.hidden = !cursor;
      moreButton.disabled = busy;
      controls.hidden = !hasReady;
      toolbar.hidden = !hasReady;
      toolbar.classList.toggle('ch-has-selection', selected.size > 0);
      summary.textContent = count(choice.length, 'order') + ' selected · ' + boxCount(choice);
      selectionNote.textContent = selectedLimit ? 'Selection limit reached' : 'Choose the orders the driver collected.';
    }

    function requestCaption(order) {
      const stamp = Number(order.request?.at);
      const date = Number.isFinite(stamp) && stamp > 0 ? dateTime.format(stamp) + ' UK time' : '';
      return ['Requested by ' + (order.request?.by || 'staff'), date].filter(Boolean).join(' · ');
    }

    function orderIdentity(order, includeRequest = false) {
      return el('span', { class: 'ch-order-identity' },
        el('strong', {}, order.customer || 'Wholesale order'),
        el('span', { class: 'ch-order-id', title: order.id }, order.id),
        includeRequest && admin && order.request ? el('span', { class: 'ch-meta' }, requestCaption(order)) : null);
    }

    function renderOrders() {
      list.replaceChildren(...orders.map(order => {
        const input = el('input', { type: 'checkbox', value: order.id, 'data-ready': String(ready(order)),
          onchange: () => {
            if (input.checked) selected.add(order.id);
            else selected.delete(order.id);
            showSelection();
          } });
        return el('li', {}, el('label', { class: 'ch-order' },
          input, orderIdentity(order, true),
          el('span', { class: 'ch-order-meta' },
            el('span', { class: 'ch-box-count' }, boxCount([order])),
            order.request ? el('span', { class: 'ch-request-tag' }, 'With Admin') : null)));
      }));
      showSelection();
    }

    function query(currentCursor = '') {
      const params = new URLSearchParams();
      if (pendingOnly) params.set('requested', '1');
      if (currentCursor) params.set('cursor', currentCursor);
      return params;
    }

    async function fetchOrders(params, signal) {
      const data = await load(params, signal);
      if (!Array.isArray(data?.orders) || data.orders.some(order => typeof order?.id !== 'string' ||
        typeof order.token !== 'string' || !Array.isArray(order.parcels) || !order.parcels.length ||
        order.parcels.some(parcel => typeof parcel?.number !== 'string'))) throw new Error('Invalid collection response');
      return data;
    }

    function refresh({ quiet = false } = {}) {
      return quiet && loaded ? probeAccess() : read(false);
    }

    async function probeAccess() {
      if (destroyed || saving || loading || probe || (dialog.open && !checkAccess)) return;
      const controller = new AbortController();
      probe = controller;
      try {
        if (checkAccess) await checkAccess(controller.signal);
        else await fetchOrders(query(), controller.signal);
      } catch {
        if (controller.signal.aborted || destroyed) return;
        if (dialog.open) dialog.close();
        reviewList.replaceChildren();
        orders = [];
        cursor = '';
        loaded = false;
        selected.clear();
        receipt.replaceChildren();
        receipt.hidden = true;
        setStatus('Collection orders could not be loaded. Try Refresh.', true);
        renderOrders();
      } finally {
        if (probe === controller) probe = null;
      }
    }

    async function read(append) {
      if (destroyed || dialog.open || (append && (!cursor || loading))) return;
      loading?.abort();
      probe?.abort();
      const controller = new AbortController();
      loading = controller;
      const fromMore = append && document.activeElement === moreButton;
      const previousCount = orders.length;
      const currentCursor = append ? cursor : '';
      const params = query(currentCursor);
      if (!append && !orders.length) setStatus('Loading collection orders…');
      showSelection();
      try {
        const data = await fetchOrders(params, controller.signal);
        if (controller.signal.aborted || destroyed) return;
        loaded = true;
        const retained = new Map(orders.map(order => [order.id, order]));
        orders = Array.from(new Map([
          ...(append ? retained.entries() : []),
          ...data.orders.map(order => [order.id, order]),
        ]).values());
        cursor = typeof data.nextCursor === 'string' && data.nextCursor !== currentCursor ? data.nextCursor : '';
        for (const id of selected) {
          const order = orders.find(row => row.id === id && ready(row));
          const previous = retained.get(id);
          if (!order || previous?.version !== order.version || previous?.token !== order.token) selected.delete(id);
        }
        if (preselect) {
          preselect = false;
          for (const order of orders.filter(ready).slice(0, batchLimit)) selected.add(order.id);
        }
        setStatus(orders.length ? '' : cursor ? 'No eligible orders on this page. Load more to continue.' :
          pendingOnly ? 'No staff handovers are waiting for review.' : 'No orders are ready for collection.');
      } catch {
        if (controller.signal.aborted || destroyed) return;
        if (!append) {
          orders = [];
          cursor = '';
          loaded = false;
          selected.clear();
        }
        setStatus('Collection orders could not be loaded. Try Refresh.', true);
      } finally {
        if (loading === controller) {
          loading = null;
          if (!destroyed) {
            renderOrders();
            if (fromMore && (document.activeElement === document.body || document.activeElement === moreButton)) {
              const newRow = list.children[previousCount];
              // A staff request may be read-only, but it should still be reachable when the page advances.
              let next = newRow?.querySelector('input:enabled');
              if (!next && newRow) {
                next = newRow.querySelector('strong');
                next.tabIndex = -1;
              }
              (next || (moreButton.hidden ? refreshButton : moreButton)).focus();
            }
          }
        }
      }
    }

    function openReview() {
      if (loading || saving || dialog.open) return;
      reviewing = chosen();
      if (!reviewing.length) return;
      probe?.abort();
      reviewSummary.textContent = total(reviewing);
      reviewList.replaceChildren(...reviewing.map(order => el('li', {},
        el('div', { class: 'ch-review-order-title' }, orderIdentity(order, true), el('span', { class: 'ch-box-count' }, boxCount([order]))),
        el('ul', { class: 'ch-parcels', 'aria-label': 'Parcel references' },
          ...order.parcels.map(parcel => el('li', {}, parcel.number))))));
      verified.checked = false;
      progress.hidden = true;
      progress.textContent = '';
      accept.disabled = true;
      dialog.showModal();
      reviewBody.scrollTop = 0;
      reviewTitle.focus({ preventScroll: true });
    }

    function showReceipt(succeeded, unresolved) {
      receipt.hidden = false;
      receipt.classList.toggle('ch-receipt-warning', unresolved.length > 0);
      const headline = succeeded.length
        ? admin ? 'Collection recorded' : 'Handover sent to Admin'
        : 'Collection could not be confirmed';
      receipt.replaceChildren(el('h3', { tabindex: '-1' }, headline),
        succeeded.length ? note('ch-meta', total(succeeded)) : '',
        succeeded.length ? el('ul', { class: 'ch-result-orders' },
          ...succeeded.map(order => el('li', {}, orderIdentity(order)))) : '',
        unresolved.length ? el('div', { class: 'ch-result-issues', role: 'alert' },
          el('strong', {}, 'Review the latest queue before trying again.'),
          el('ul', { class: 'ch-result-orders' },
            ...unresolved.map(({order, message}) =>
              el('li', {}, orderIdentity(order), note('ch-meta', message))))) : '');
    }

    async function save(event) {
      event.preventDefault();
      if (!dialog.open || saving || !verified.checked || !reviewing.length) return;
      const reviewed = reviewing;
      probe?.abort();
      const controller = new AbortController();
      saving = controller;
      const label = accept.textContent;
      accept.textContent = admin ? 'Confirming…' : 'Sending…';
      verified.disabled = back.disabled = accept.disabled = true;
      form.setAttribute('aria-busy', 'true');
      const results = new Map();
      let nextOrder = 0;
      let attemptedThrough = 0;
      try {
        progress.hidden = false;
        for (; nextOrder < reviewed.length; nextOrder += writeBatch) {
          if (destroyed) return;
          const batch = reviewed.slice(nextOrder, nextOrder + writeBatch);
          attemptedThrough = nextOrder + batch.length;
          const range = batch.length > 1 ? (nextOrder + 1) + '–' + attemptedThrough : attemptedThrough;
          progress.textContent = 'Processing ' + (batch.length > 1 ? 'orders ' : 'order ') + range + ' of ' + reviewed.length + '…';
          const data = await submit({ confirmed: true, orders: batch.map(({ id, version, token }) => ({ id, version, token })) }, controller.signal);
          if (destroyed) return;
          if (!Array.isArray(data?.results) || data.results.length !== batch.length) throw new Error('Invalid collection result');
          const received = new Map(data.results.map(result => [result.id, result]));
          if (batch.some(order => typeof received.get(order.id)?.ok !== 'boolean')) throw new Error('Invalid collection result');
          for (const order of batch) results.set(order.id, received.get(order.id));
        }
      } catch {
        // A lost response can follow a successful write. Stop here and load the latest queue before retrying.
        if (destroyed) return;
      } finally {
        saving = null;
        form.removeAttribute('aria-busy');
        verified.disabled = back.disabled = false;
        accept.textContent = label;
      }
      const succeeded = reviewed.filter(order => results.get(order.id)?.ok === true);
      const unresolved = reviewed.map((order, index) => {
        const result = results.get(order.id);
        if (result?.ok) return null;
        return { order, message: result?.message || (result ? 'Confirmation unavailable' :
          index < attemptedThrough ? 'The confirmation response was unavailable.' : 'This order is still waiting to be sent.') };
      }).filter(Boolean);
      selected.clear();
      orders = orders.filter(order => !succeeded.includes(order));
      showReceipt(succeeded, unresolved);
      receiptFocus = true;
      dialog.close();
      void refresh();
      if (succeeded.length && onChange) Promise.resolve().then(onChange).catch(() => {});
    }

    host.append(panel, dialog);
    Promise.resolve().then(refresh);
    return { refresh, destroy() {
      destroyed = true;
      loading?.abort();
      probe?.abort();
      saving?.abort();
      if (dialog.open) dialog.close();
      dialog.remove();
      panel.remove();
    } };
  }

  window.SCCollectionHandover = Object.freeze({ mount });
})();
