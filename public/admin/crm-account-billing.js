// Billing views use the same account and branch scope in Customers and Payment Hub.
(() => {
  'use strict';
  const filters = [['all', 'All invoices'], ['outstanding', 'Outstanding'], ['overdue', 'Overdue'], ['review', 'Needs review']];
  const kindLabel = { promise: 'Promise to pay', dispute: 'Invoice dispute', reported: 'Payment reported' };
  const scheduleName = value => value === 'monthly' ? 'Monthly' : 'On dispatch';
  const reminderStatus = { accepted: 'Accepted for delivery', failed: 'Unsent', unknown: 'Delivery unconfirmed', sending: 'Sending' };
  const historyKinds = { Invoice: 'Invoice', SalesReceipt: 'Sales receipt', CreditMemo: 'Credit note', RefundReceipt: 'Refund receipt' };

  function render(ui) {
    const { branch, customer, signal, accountRequest, editor, el, action, field, select, block, rows, row, note, badge, money, dayLabel, locationName, financeOnly, statement, billingHref } = ui;
    const stage = el('div', { class: 'ac-grid' });
    const status = el('p', { class: 'ac-status', role: 'status' }, 'Loading billing…');
    const host = el('div', { class: 'ac-ledger ac-form-stack' }, status, stage);
    const history = el('div', { class: 'ac-quickbooks-history' });
    let data, filter = 'all', loadedFilter = 'all', sequence = 0;
    let historyData, historyLoading = false;
    const active = () => !signal.aborted && host.isConnected;
    const route = (suffix = '', query = {}) => '/ledger' + suffix + '?' + new URLSearchParams({ branch, ...query });
    const request = (suffix = '', options, query) => accountRequest(route(suffix, query), options);
    const apiURL = (suffix, query) => '/api/admin/crm/customers/' + encodeURIComponent(customer.id) + '/account' + route(suffix, query);
    const metric = (name, value) => el('div', {}, el('dt', {}, name), el('dd', {}, value));
    const currency = value => Number.isFinite(value) ? money(value) : 'Unconfirmed';
    const labelledDate = (prefix, date) => date ? prefix + ' ' + dayLabel(date) : '';
    const countLabel = (count, one, many = one + 's') => count + ' ' + (count === 1 ? one : many);
    const pdfLink = (label, path, query) => el('a', { class: 'ac-button', href: apiURL(path, query), target: '_blank', rel: 'noopener noreferrer' }, label);
    const hubLink = (label, href) => el('a', {class:'ac-button', href}, label);
    const customerId = customer.id.replace(/^wholesale:/, '');
    const invoiceHref = id => '#payment-hub/invoices?' + new URLSearchParams({ customer:customerId, branch, invoice:id });
    const group = (...items) => el('div', { class: 'ac-row-actions ac-ledger-actions' }, ...items);

    async function load(add = false, filterControl = null) {
      const cursor = add ? data?.next : null;
      if (add && (!cursor || filter !== loadedFilter)) return;
      const ticket = ++sequence;
      const selection = filter;
      const redraw = () => {
        const keepFilterFocus = filterControl && stage.ownerDocument.activeElement === filterControl;
        draw();
        if (keepFilterFocus) stage.querySelector('[data-ledger-filter]')?.focus({ preventScroll: true });
      };
      status.textContent = cursor ? 'Loading earlier invoices…' : 'Updating billing…';
      try {
        const next = await request('', undefined, financeOnly ? {status:selection, ...(cursor ? {before:cursor} : {})} : {summary:'1'});
        if (!active() || ticket !== sequence) return;
        data = { ...next, invoices: cursor ? [...data.invoices, ...next.invoices] : next.invoices };
        loadedFilter = selection;
        status.textContent = '';
        redraw();
      } catch (error) {
        if (!active() || ticket !== sequence) return;
        status.textContent = error.message || 'Billing could not load.';
        if (!data) stage.replaceChildren(block('Billing ledger', note('Reload the current account balance and invoice records.'), action('Retry', () => load(), true)));
        else if (filter !== loadedFilter) {
          filter = loadedFilter;
          redraw();
        }
      }
    }

    function draw() {
      const balance = data.balance || {};
      const totals = el('dl', { class: 'ac-metrics' },
        metric('Outstanding', currency(balance.balancePence)),
        metric('Overdue', currency(balance.overduePence)),
        metric('Balance unconfirmed', Number(balance.unconfirmed) || 0));
      const policy = data.policy === 'never-invoice' ? 'This business is set to never invoice.'
        : data.policy === 'prices-hidden' ? 'Prices are hidden on the wholesale portal.' : '';
      const scopeNote = balance.sharedCount
        ? note(countLabel(balance.sharedCount, 'invoice') + ' also covers other locations or has incomplete location records. Review in Whole account.')
        : null;
      const summary = block('Billing ledger', el('div', { class: 'ac-form-stack' },
        note(data.scope.label), totals, scopeNote, policy ? note(policy) : null,
        data.followUps?.length ? rows(...data.followUps.map(item =>
          row(kindLabel[item.kind] + ' · ' + item.number, item.owner + ' · Review ' + dayLabel(item.reviewOn),
            financeOnly ? action('Review follow-up', () => openReminders(item)) : hubLink('View invoice', invoiceHref(item.id))))) : null,
        data.moreFollowUps ? note('Showing the next three follow-ups. See all in the Payment Hub invoice filter.') : null,
        balance.unconfirmed ? note('Outstanding and overdue totals use confirmed balances. Review invoices with an unconfirmed balance separately.') : null,
        data.billing ? rows(row('Billing schedule', scheduleName(data.billing.schedule.cadence),
          financeOnly && branch === 'all' ? action('Change schedule', editSchedule) : null),
        row(data.billing.recipientKind || 'Billing email', data.billing.recipient || 'No billing email saved')) : null,
        financeOnly && branch === 'all' && data.policy === 'invoice' ? group(el('button', { type:'button', class:'ac-button', 'data-act':'wh-invoice-adjustments',
          'data-id':customerId, 'data-business':customer.name }, 'Credit notes & refunds')) : null,
        !financeOnly ? group(hubLink('Open billing in Payment Hub', billingHref()),
          hubLink('View invoice register', '#payment-hub/invoices?' + new URLSearchParams({customer:customer.id.replace(/^wholesale:/,''), branch}))) : null), data.billing ? financeOnly
        ? action('Preview statement', openStatement, true) : hubLink('Preview statement', billingHref({statement:'1'})) : null);
      if (!financeOnly) {
        stage.replaceChildren(summary);
        return;
      }
      const switcher = select(data.policy === 'invoice' ? [...filters, ['follow-ups', 'Payment follow-ups']] : filters, filter);
      switcher.setAttribute('data-ledger-filter', '');
      switcher.onchange = () => { filter = switcher.value; load(false, switcher); };
      const invoices = block('Issued invoices', el('div', { class: 'ac-form-stack' },
        field('Invoice status', switcher),
        data.invoices.length ? rows(...data.invoices.map(invoiceRow)) : note('No invoices match this view.'),
        data.next ? action('Load earlier invoices', event => {
          const button = event.currentTarget;
          button.disabled = true;
          load(true).finally(() => { button.disabled = false; });
        }) : null),
      action('Refresh', () => load()));
      const unbilled = data.unbilled || { orders: [], count: 0 };
      const orders = block('Unbilled dispatches', el('div', { class: 'ac-form-stack' },
        note(unbilled.count ? countLabel(unbilled.count, 'dispatched order') + ' awaiting invoicing.' : 'No unbilled dispatches in this view.'),
        unbilled.orders.length ? rows(...unbilled.orders.map(item => row(item.reference || item.id,
          [labelledDate('Dispatched', item.dispatchedAt), branch === 'all' ? locationName(item.branch) : ''].filter(Boolean).join(' · '),
          group(item.tab ? badge('On a tab') : null,
            item.href ? el('a', { class: 'ac-button', href: item.href, target: '_blank', rel: 'noopener noreferrer' }, 'View order') : null,
            financeOnly ? hubLink('Review invoice', '#payment-hub/invoices?' + new URLSearchParams({customer:customer.id.replace(/^wholesale:/, ''), branch, order:item.id})) : null)))) : null,
        unbilled.count > unbilled.orders.length ? note('Showing the latest ' + unbilled.orders.length + ' dispatches.') : null));
      stage.replaceChildren(summary, orders, invoices);
    }

    function invoiceRow(item) {
      const payment = item.voided ? badge('Voided') : item.overdue ? badge('Overdue', 'amber')
        : item.balancePence === null ? badge('Unconfirmed', 'amber')
        : item.balancePence > 0 ? badge('Outstanding') : badge('Settled', 'teal');
      const details = [labelledDate('Issued', item.invoiceDate), labelledDate('Due', item.dueDate), item.source,
        item.balancePence === null ? 'Balance unconfirmed' : currency(item.balancePence) + ' due'].filter(Boolean).join(' · ');
      return row(item.number, details,
        group(payment, item.cancellationReview ? badge('Review cancellation', 'amber') : null,
          data.policy === 'prices-hidden' ? pdfLink('Original PDF', '/invoices/' + item.id + '/pdf')
            : el('button', { type:'button', class:'ac-button', 'data-act':'wh-invoice-documents', 'data-id':item.id, 'data-number':item.number,
              'data-customer':customerId, 'data-branch':branch, 'data-business':customer.name, 'data-policy':data.policy }, 'PDFs & history'),
          hubLink('View invoice', invoiceHref(item.id)),
          financeOnly && item.canReviewReminder && !item.cancellationReview ? action('Payment reminders', () => openReminders(item))
            : financeOnly && data.policy === 'invoice' && (item.balancePence !== 0 || filter === 'follow-ups')
              ? action('Payment follow-up', () => openReminders(item)) : null),
        item.checkedAt ? 'QuickBooks checked ' + dayLabel(item.checkedAt) : '');
    }

    function drawHistory() {
      const { from, to, capturedAt, reviewedAt, summary, documents, items, next } = historyData;
      const total = summary.salesCount + summary.creditCount;
      const summaryRows = total ? el('dl', { class: 'ac-metrics ac-qb-history-metrics' },
        metric('Sales before VAT', currency(summary.salesNet)),
        metric('Credits before VAT', currency(summary.creditsNet)),
        metric('Recorded invoice balances', currency(summary.recordedBalance))) : null;
      const coverage = summary.invoiceCount === 1 ? (summary.knownBalanceCount ? 'The invoice has a recorded balance.' : 'The invoice balance is unconfirmed.')
        : summary.invoiceCount > 1 ? summary.knownBalanceCount + ' of ' + summary.invoiceCount + ' invoices have a recorded balance.' : '';
      const detail = documents.length ? el('details', { class: 'ac-qb-history-documents', open: !!history.querySelector('details[open]') },
        el('summary', {}, 'Imported documents · ' + (next ? documents.length + ' of ' + total : total)),
        rows(...documents.map(item => {
          const label = historyKinds[item.kind];
          return row(item.number ? label + ' ' + item.number : label,
            [dayLabel(item.day), Number.isFinite(item.gross) ? currency(item.gross) + ' incl. VAT' : 'Amount unconfirmed'].join(' · '),
            item.kind === 'Invoice' && Number.isFinite(item.balance) ? badge(currency(item.balance) + ' recorded balance') : null);
        })), next ? action('Load earlier documents', () => loadHistory(true)) : null) : null;
      const mapped = items.length ? el('div', { class: 'ac-form-stack' },
        el('strong', {}, 'Mapped coffee items'),
        note('Counts sales documents with a mapped coffee item. Check the order history for fulfilment.'),
        rows(...items.map(item => row(item.name, countLabel(item.documents, 'sales document'))))) : null;
      history.replaceChildren(block('QuickBooks history', el('div', { class: 'ac-form-stack' },
        note(dayLabel(from) + ' to ' + dayLabel(to) + ' · Whole account'), summaryRows,
        total ? note('Balances as at ' + dayLabel(capturedAt) + '. ' + (coverage ? coverage + ' ' : '') + 'Snapshot reviewed ' +
          dayLabel(reviewedAt) + '. The Billing ledger shows current balances.')
          : note('No matched transactions for this business in the reviewed period.'),
        detail, mapped)));
      if (!history.isConnected) host.append(history);
    }

    async function loadHistory(add = false) {
      if (branch !== 'all' || historyLoading || signal.aborted) return;
      const before = add ? historyData?.next : null;
      if (add && !before) return;
      historyLoading = true;
      const button = add ? history.querySelector('details button') : null;
      if (button) button.disabled = true;
      try {
        const { history: snapshot } = await request('/history', undefined, before ? { before } : {});
        if (!active()) return;
        if (!snapshot) {
          historyData = null;
          history.remove();
          return;
        }
        historyData = before ? { ...snapshot, documents: [...historyData.documents, ...snapshot.documents] } : snapshot;
        drawHistory();
        if (add) (history.querySelector('details button') || history.querySelector('summary'))?.focus({ preventScroll: true });
      } catch {
        if (!active()) return;
        historyData = null;
        history.replaceChildren(block('QuickBooks history', note('The reviewed snapshot could not load.'), action('Retry history', () => loadHistory())));
        if (!history.isConnected) host.append(history);
      } finally {
        historyLoading = false;
        if (button) button.disabled = false;
      }
    }

    function editSchedule() {
      if (!active() || branch !== 'all' || !data?.billing) return;
      const current = data.billing.schedule;
      const cadence = select([['dispatch', 'Invoice on dispatch'], ['monthly', 'Monthly invoicing']], current.cadence);
      editor('Billing schedule', [field('Invoice timing', cadence)],
        () => request('/schedule', { method: 'PUT', body: { cadence: cadence.value, ifVersion: current.version } }),
        { hint: 'Applies to all delivery locations for ' + customer.name + '.' });
    }

    function openDialog(title, populate) {
      if (!active()) return;
      const body = el('div', { class: 'ac-form-stack' });
      const footer = el('footer', {});
      const form = el('form', { method: 'dialog' }, el('header', {}, el('h2', {}, title)), body, footer);
      const dialog = el('dialog', { class: 'ac-dialog', 'aria-label': title }, form);
      let busy = false;
      const notice = el('p', { class: 'ac-status', role: 'status' });
      const done = action('Done', () => dialog.close());
      const current = () => active() && dialog.open && dialog.isConnected;
      const dispose = () => dialog.remove();
      const remove = () => { signal.removeEventListener('abort', dispose); dispose(); };
      dialog.addEventListener('close', remove, { once: true });
      dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
      signal.addEventListener('abort', dispose, { once: true });
      host.append(dialog);
      dialog.showModal();
      function paint(elements, buttons = []) {
        if (!current()) return;
        body.replaceChildren(...elements, notice);
        footer.replaceChildren(...buttons, done);
      }
      async function wait(message, operation) {
        if (!current() || busy) return;
        busy = true;
        notice.textContent = message;
        const controls = [...dialog.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)')];
        controls.forEach(control => { control.disabled = true; });
        try {
          const result = await operation();
          return current() ? result : undefined;
        } catch (error) {
          if (current()) notice.textContent = error.message || 'The request could not be completed.';
          return undefined;
        } finally {
          busy = false;
          controls.forEach(control => { control.disabled = false; });
        }
      }
      populate({ paint, wait, notice, current });
    }

    function openStatement() {
      openDialog('Account statement', async ({ paint, wait, notice }) => {
        paint([note('Preparing the current statement…')]);
        const statement = await wait('', () => request('/statement'));
        if (!statement) return;
        notice.textContent = '';
        const reviewing = statement.unconfirmed && !statement.balancePence;
        const summary = rows(row(statement.business, [statement.address, statement.postcode].filter(Boolean).join(', ')),
          row('Statement date', dayLabel(statement.asAt)), row('Confirmed outstanding', reviewing ? 'Under review' : currency(statement.balancePence)),
          statement.unconfirmed ? row('Balance unconfirmed', countLabel(statement.unconfirmed, 'invoice')) : null);
        const lines = statement.lines.length ? rows(...statement.lines.map(entry => row(entry.number,
          [labelledDate('Issued', entry.invoiceDate), labelledDate('Due', entry.dueDate), entry.source,
            !entry.voided && Number.isFinite(entry.totalPence) ? 'Total ' + currency(entry.totalPence) : '',
            !entry.voided && !entry.cancellationReview && entry.appliedPence > 0 ? 'Applied ' + currency(entry.appliedPence) : ''].filter(Boolean).join(' · '),
          badge(entry.voided ? 'Voided' : entry.cancellationReview ? 'Review cancellation' : entry.balancePence === null ? 'Unconfirmed' : currency(entry.balancePence),
            entry.balancePence === null || entry.cancellationReview ? 'amber' : 'neutral'))))
          : note('No invoice activity for this statement.');
        const document = el('div', { class: 'ac-statement-document ac-form-stack' }, summary,
          statement.lines.some(line => line.cancellationReview) ? note('Invoices under cancellation review are excluded from the statement balance.') : null,
          branch !== 'all' ? note('This statement includes invoices allocated to this location. Use Whole account for shared invoices.') : null, lines);
        const incoming = statement.incomingReceipt;
        const receiptHref = incoming ? '#payment-hub/payments?' + new URLSearchParams({ payment: incoming.paymentId, realmId: incoming.realmId, env: 'production' }) : '';
        paint([document, ...(incoming ? [row('Payment awaiting allocation', 'Review the incoming payment before sharing this statement.')] : [])],
          [...(incoming ? [hubLink('Review payment', receiptHref)] : []),
            ...(statement.downloadToken ? [pdfLink('Download statement PDF', '/statement/pdf', { review: statement.downloadToken })] : [])]);
      });
    }

    function openReminders(invoice) {
      if (document.documentElement.hasAttribute('data-hide-figures')) { status.textContent = 'Show figures to review payment reminders.'; return; }
      const base = '/invoices/' + invoice.id + '/reminders';
      openDialog('Payment reminders', ({ paint, wait, notice, current }) => {
        let state;
        const relevant = () => state.history.some(item => item.status === 'unknown' || item.status === 'sending');
        const history = () => state.history.length ? rows(...state.history.map(item => row(reminderStatus[item.status] || 'Review status',
          [item.to, currency(item.amountPence), dayLabel(item.at)].filter(Boolean).join(' · '),
          item.status === 'unknown' ? action('Confirm outcome', () => confirmOutcome(item)) : null)))
          : note('No payment reminders recorded.');
        function show() {
          const held = state.hold.reason, task = state.followUp, cancellation = state.cancellationReview;
          const incoming = state.incomingReceipt;
          const receiptHref = incoming ? '#payment-hub/payments?' + new URLSearchParams({ payment: incoming.paymentId, realmId: incoming.realmId, env: 'production' }) : '';
          paint([row(invoice.number, customer.name),
            cancellation ? row('Cancelled order needs review', cancellation.reason, hubLink('View invoice', invoiceHref(invoice.id))) : null,
            task ? row(kindLabel[task.kind], [task.amountPence ? currency(task.amountPence) : '', task.owner, 'Review ' + dayLabel(task.reviewOn),
              'Reminders held'].filter(Boolean).join(' · '), group(action('Edit follow-up', editTask), action('Resolve follow-up', resolveTask)), task.note)
              : held ? row('Reminders on hold', held, cancellation ? null : action('Resume reminders', () => editHold(false))) : null,
            !task && !state.history.some(item => item.status === 'sending') ? action('Add payment follow-up', editTask) : null,
            incoming ? row('Review the incoming payment', 'Confirm the receipt allocation before sending a reminder.', hubLink('Review receipt', receiptHref)) : null,
            !held && !cancellation && relevant() ? note('Check the previous attempt before preparing another reminder.') : null,
            history()].filter(Boolean), [
            !held && !cancellation && !relevant() && !incoming ? action('Check QuickBooks', review, true) : null,
            !held && !cancellation && !state.history.some(item => item.status === 'sending') ? action('Hold reminders', () => editHold(true)) : null,
            action('Refresh status', () => refresh()),
          ].filter(Boolean));
        }
        async function refresh(message = '') {
          const saved = await wait('Loading reminder history…', () => request(base));
          if (!saved) return;
          state = saved;
          show();
          notice.textContent = message;
        }
        async function review() {
          const preview = await wait('Checking the live balance…', () => request(base + '/preview', { method: 'POST', body: {} }));
          if (!preview) return;
          notice.textContent = '';
          paint([rows(row(invoice.number, 'QuickBooks checked ' + dayLabel(preview.checkedAt)), row(preview.recipientLabel, preview.to),
            row('Outstanding', currency(preview.amountPence)), row('Payment due', dayLabel(preview.dueDate)),
            row('Email subject', preview.subject)),
            el('div', { class: 'ac-form-stack ac-review' }, ...String(preview.text).split(/\n\s*\n/).map(paragraph => note(paragraph)))],
          [action('Back', show), action('Send reminder', async () => {
            const result = await wait('Sending reviewed reminder…', () => request(base + '/send', { method: 'POST', body: { token: preview.token } }));
            if (!result || !current()) return;
            const outcome = reminderStatus[result.reminder.status] || 'Check reminder status';
            // Remove the send action even if the follow-up history read then fails.
            paint([row('Reminder status', outcome)], [action('Refresh status', () => refresh(outcome))]);
            await refresh(outcome);
          }, true)]);
        }
        async function editTask() {
          const options = await wait('Checking the balance and team…', () => request(base + '/follow-up'));
          if (!options) return;
          notice.textContent = '';
          const task = state.followUp;
          if (options.balancePence === 0) {
            notice.textContent = 'No balance is due. Check this invoice before resolving any open follow-up.';
            return;
          }
          const kinds = Object.entries(kindLabel).filter(([key]) => options.balancePence != null || key !== 'promise');
          const kind = select([['', 'Choose a follow-up'], ...kinds], task?.kind || kinds[0][0]);
          const owner = select([['', 'Choose an admin'], ...options.owners.map(user => [user.id, user.name])], task?.ownerId || options.currentUserId);
          const review = el('input', { type: 'date', min: options.today, value: task?.reviewOn || options.today });
          const amount = el('input', { type: 'number', inputmode: 'decimal', min: '0.01', step: '0.01',
            max: (options.balancePence / 100).toFixed(2), value: ((task?.amountPence ?? options.balancePence) / 100).toFixed(2) });
          const amountRow = el('div', {}, field('Promised amount (£)', amount));
          const detail = el('textarea', { rows: 3, maxlength: 500, value: task?.note || '' });
          const reviewField = field('Review date', review);
          const update = () => {
            const promise = kind.value === 'promise';
            amountRow.hidden = amount.disabled = !promise;
            review.min = task?.kind === kind.value && task.reviewOn === review.value && task.reviewOn < options.today ? task.reviewOn : options.today;
            const label = promise ? 'Promised payment date' : 'Review date';
            reviewField.firstElementChild.textContent = label;
            review.setAttribute('aria-label', label);
          };
          kind.onchange = review.oninput = update;
          update();
          paint([row(invoice.number, 'Reminders stay on hold until you resolve the follow-up. No balance changes or emails.'),
            field('Follow-up', kind), amountRow,
            ...(options.balancePence == null ? [note('Confirm the balance before recording a payment promise.')] : []),
            field('Assigned admin', owner), reviewField, field('Internal note', detail)],
          [action('Back', show), action('Save follow-up', async () => {
            if (!kind.value || !owner.value || !review.value || !review.reportValidity() || !detail.value.trim()) {
              notice.textContent = 'Choose the follow-up, owner and review date and add a note.'; return;
            }
            if (kind.value === 'promise' && (!amount.value || !amount.reportValidity())) {
              notice.textContent = 'Enter a promised amount within the outstanding balance.'; return;
            }
            await saveTask({ kind: kind.value, ownerId: owner.value, reviewOn: review.value, note: detail.value.trim(),
              amountPence: kind.value === 'promise' ? Math.round(amount.valueAsNumber * 100) : null });
          }, true)]);
        }
        function resolveTask() {
          notice.textContent = '';
          paint([row(invoice.number, state.cancellationReview ? 'Reminders will stay on hold for the cancelled order.'
            : state.followUp.previousHold ? 'The original reminder hold will stay in place.' : 'You’ll be able to review reminders again.'),
            note('Resolving this follow-up won’t email the customer or change the balance.')],
          [action('Back', show), action('Resolve follow-up', () => saveTask({ resolve: true }), true)]);
        }
        async function saveTask(changes) {
          const saved = await wait('Saving follow-up…', () => request(base + '/follow-up', {
            method: 'PUT', body: { ...changes, ifVersion: state.hold.version },
          }));
          if (!saved) return;
          state = saved;
          show();
          notice.textContent = changes.resolve ? 'Follow-up resolved.' : 'Follow-up saved. Reminders are on hold.';
          void load();
        }
        function editHold(held) {
          notice.textContent = '';
          const reason = held ? el('textarea', { rows: 3, maxlength: 300 }) : null;
          paint([row(invoice.number, held ? 'Pause new reminders for this invoice.' : 'Allow reviewed reminders again.'),
            reason ? field('Reason', reason) : null].filter(Boolean),
          [action('Back', show), action(held ? 'Confirm hold' : 'Resume reminders', async () => {
            const detail = reason?.value.trim() || '';
            if (held && !detail) { notice.textContent = 'Enter a reason for the hold.'; reason.focus(); return; }
            const saved = await wait('Saving reminder preference…', () => request(base + '/hold', {
              method: 'PUT', body: { held, reason: detail, ifVersion: state.hold.version },
            }));
            if (!saved) return;
            state = saved;
            show();
            notice.textContent = held ? 'Reminders are on hold.' : 'Reminders resumed.';
          }, true)]);
        }
        function confirmOutcome(item) {
          notice.textContent = '';
          const choice = select([['', 'Choose an outcome'], ['accepted', 'Provider accepted'], ['failed', 'Provider did not send']]);
          const checked = el('input', { type: 'checkbox' });
          paint([row(invoice.number, 'Attempted ' + dayLabel(item.at) + ' · ' + item.to),
            field('Email provider outcome', choice), field('I checked this attempt in the email provider', checked)],
          [action('Back', show), action('Save confirmed outcome', async () => {
            if (!choice.value || !checked.checked) { notice.textContent = 'Choose an outcome and confirm the provider check.'; return; }
            const saved = await wait('Saving the reviewed outcome…', () => request(base + '/confirm', { method: 'POST',
              body: { id: item.id, accepted: choice.value === 'accepted', reviewed: true } }));
            if (!saved) return;
            state = saved;
            show();
            notice.textContent = 'Reminder outcome recorded.';
          }, true)]);
        }
        paint([note('Loading reminder history…')]);
        void refresh();
      });
    }

    queueMicrotask(() => {
      if (!active()) return;
      void load().then(() => { if (financeOnly && statement && data?.billing && active()) openStatement(); });
      if (financeOnly && branch === 'all') void loadHistory();
    });
    return host;
  }

  window.AdminCrmAccountBilling = Object.freeze({ render });
})();
