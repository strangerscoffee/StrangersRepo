// Admin CRM. The authenticated shell supplies network requests and owns navigation.
(() => {
  'use strict';

  const { el, initials, skeleton, kids } = window.SC;
  const base = '/api/admin/crm';
  const dates = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/London' });
  const dateTimes = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  const pounds = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });
  const numbers = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 1 });
  const formatMoney = pence => Number.isFinite(pence) ? pounds.format(pence / 100) : '—';
  const formatCount = value => Number.isFinite(value) ? numbers.format(value) : '—';
  const date = (value, dateTime = false) => Number.isFinite(value) && Number.isFinite(new Date(value).getTime())
    ? el('time', { datetime: new Date(value).toISOString() }, (dateTime ? dateTimes : dates).format(value)) : '—';
  const sourceName = (source, mode) => source === 'consumer' ? (mode === 'live' ? 'Consumer' : 'Consumer preview') : 'Wholesale';
  const sourceChoice = source => source === 'all' ? 'All customers' : sourceName(source);
  const accountLabel = value => ({ active: 'Active', archived: 'Archived', suspended: 'Suspended', disabled: 'Disabled', pending: 'Pending', guest: 'Guest', verified: 'Verified', unverified: 'Unverified' })[value] || label(value);
  const orderLabel = value => ({ testing: 'Test order', test: 'Test order', ready: 'Ready', dispatched: 'Dispatched', delivered: 'Delivered', placed: 'Placed', created: 'Created' })[value] || label(value);
  const paymentLabel = value => ({ paid: 'Paid', unpaid: 'Unpaid', part_paid: 'Part paid', partial: 'Part paid', pending: 'Pending payment', refunded: 'Refunded', void: 'Void', test: 'Test order', unverified: 'Unverified' })[value] || label(value);
  const label = value => {
    if (typeof value !== 'string' || !value) return 'Unknown';
    return value[0].toUpperCase() + value.slice(1).replace(/[-_]+/g, ' ');
  };
  const rules = [
    ['customers', 'All customers'], ['never_ordered', 'Never ordered'], ['recent', 'Ordered in the last 30 days'],
    ['lapsed', 'No order in the last 60 days'], ['outstanding', 'Has a recorded outstanding balance'],
  ];
  const ruleName = rule => rules.find(([value]) => value === rule)?.[1] || label(rule);
  const stateInfo = {
    waiting: ['Awaiting first sync', 'warn'], syncing: ['Syncing', ''], current: ['Current', 'ok'], error: ['Needs attention', 'bad'],
  };
  const sourceBadge = (source, mode) => badge(sourceName(source, mode), source === 'consumer' ? 'retail' : 'wholesale');
  const badge = (text, tone) => el('span', { class: 'crm-badge', 'data-tone': tone }, text);
  const avatar = name => el('span', { class: 'crm-avatar', 'aria-hidden': 'true' }, initials(name));
  const sub = (...text) => el('p', { class: 'crm-sub' }, ...text);
  const empty = text => el('p', { class: 'crm-empty' }, text);
  const arrow = () => el('span', { class: 'crm-arrow', 'aria-hidden': 'true' }, '›');
  const heading = (title, description, action) => el('header', {}, el('div', {}, el('h2', {}, title), description ? sub(description) : null), action);
  const card = (...body) => el('section', { class: 'crm-card' }, ...body);
  const button = (text, onclick, attributes = {}) => el('button', { class: 'btn soft', type: 'button', onclick, ...attributes }, text);
  const link = (text, href, attributes = {}) => el('a', { class: 'btn soft', href, ...attributes }, text);
  const stat = (text, value) => el('div', { class: 'crm-number' }, el('dt', {}, text), el('dd', { class: 'num' }, value));
  const stats = (...items) => el('dl', { class: 'crm-number-grid' }, ...items);
  const list = (name, entries = []) => el('ul', { class: 'crm-list', 'aria-label': name }, ...entries.map(row => el('li', {}, row)));
  const row = (href, ...children) => href ? el('a', { class: 'crm-row', href }, ...children, arrow()) : el('div', { class: 'crm-row' }, ...children);
  const rowBody = (title, ...children) => el('div', { class: 'crm-row-body' }, el('strong', {}, title), ...children);
  const rowEnd = (...children) => el('div', { class: 'crm-row-end' }, ...children);
  const actions = (...controls) => el('div', { class: 'crm-actions' }, ...controls);
  const profileUrl = id => `#crm/customers/${encodeURIComponent(id)}`;
  const field = (title, element) => el('label', { class: 'crm-field' }, title, element);
  const option = (value, text) => el('option', { value }, text);
  function select(name, options, value = options[0][0]) {
    const input = el('select', { name }, ...options.map(([key, text]) => option(key, text)));
    input.value = value;
    return input;
  }
  function sourceSelect(value) {
    return select('source', [['all', 'All sources'], ['consumer', 'Consumer'], ['wholesale', 'Wholesale']], value);
  }
  function setMessage(element, text = '', error = false) {
    element.setAttribute('role', error ? 'alert' : 'status');
    element.textContent = text;
  }
  const message = () => el('p', { class: 'crm-feedback', role: 'status' });

  function mount(host, { request, route = {} }) {
    const controller = new AbortController();
    const current = () => !controller.signal.aborted;
    const fetchData = (path, { method = 'GET', body, signal = controller.signal } = {}) => request(`${base}${path}`, { method, body, signal });
    const sections = [
      ['today', 'Today', '#crm'], ['customers', 'Customers', '#crm/customers'],
      ['segments', 'Segments', '#crm/segments'], ['health', 'Data health', '#crm/health'],
    ];
    const section = sections.some(([id]) => id === route.section) ? route.section : 'today';
    const content = el('div', { class: 'crm-view' });
    const tabs = el('nav', { class: 'crm-nav', 'aria-label': 'Strangers CRM' }, ...sections.map(([id, name, href]) =>
      el('a', { href, 'aria-current': section === id ? 'page' : undefined }, name)));
    host.replaceChildren(el('div', { class: 'admin-crm' },
      el('header', { class: 'crm-heading' }, el('h1', {}, 'Strangers CRM'), el('p', {}, 'Know your customers and see who needs a follow-up.')),
      tabs, content));

    function load(path, render) {
      content.replaceChildren(skeleton({ rows: 3, label: 'Loading customer data…' }));
      return fetchData(path).then(value => {
        if (current()) render(value);
      }).catch(error => {
        if (!current()) return;
        const note = message();
        setMessage(note, error.message || 'Couldn’t load the CRM. Try again.', true);
        content.replaceChildren(card(el('h2', {}, 'Customer data unavailable'), note, button('Try again', () => load(path, render))));
      });
    }

    function today(data) {
      const items = data.followUps;
      const needsSync = data.sources.some(source => source.state === 'waiting' || source.state === 'error');
      const followUpRows = items.map(item => row(profileUrl(item.id), avatar(item.name),
        rowBody(item.name, sub(item.reason), el('div', { class: 'crm-row-tags' }, sourceBadge(item.source, data.sources.find(source => source.id === item.source)?.mode))),
        item.lastOrderAt ? rowEnd(sub('Last order'), date(item.lastOrderAt)) : null));
      const sources = data.sources.map(source => row('#crm/health', rowBody(source.label, sub(`${formatCount(source.count)} profiles`)),
        badge(...(stateInfo[source.state] || ['Unknown', 'warn']))));
      content.replaceChildren(...kids(
        el('section', { class: 'crm-card crm-hero' }, el('div', {}, el('h2', {}, 'Customer overview'),
          sub('Find consumer and wholesale customers in one place, with each source identified.'), link('Browse customers', '#crm/customers', { class: 'btn' })),
          stats(stat('Customer profiles', formatCount(data.totalProfiles)), stat('Live buyers · 30 days', formatCount(data.recentAccounts ?? data.recentOrders)), stat('Follow-ups shown', formatCount(items.length)))),
        needsSync ? el('p', { class: 'crm-notice', 'data-tone': 'warn' }, 'Some source data may be missing or out of date. ', el('a', { href: '#crm/health' }, 'Review data health')) : null,
        el('div', { class: 'crm-columns' },
          card(heading('Follow-ups', 'Recent customer activity to review.'),
            items.length ? list('Customers to follow up', followUpRows) : empty('There are no follow-ups to review.')),
          el('div', { class: 'crm-stack' }, card(heading('Sources', null), list('Customer sources', sources)),
            card(heading('Plan a campaign', 'Build an audience and save a draft for review.', link('Open segments', '#crm/segments')))))));
    }

    function customers() {
      const input = el('input', { type: 'search', name: 'q', maxlength: 120, autocomplete: 'off', spellcheck: 'false', placeholder: 'Name or email address' });
      const source = sourceSelect('all');
      const search = el('button', { class: 'btn', type: 'submit' }, 'Search');
      const form = el('form', { class: 'crm-search', role: 'search', 'aria-label': 'Find customers' }, field('Search customers', input), field('Source', source), search);
      const results = list('Customers');
      const feedback = message();
      const next = button('Load more customers', () => read(true), { hidden: true });
      const again = button('Try again', () => read(nextCursor !== null), { hidden: true });
      content.replaceChildren(card(heading('Customers', 'Find customer profiles, their orders and payment records.'), form, feedback, results, actions(next, again)));
      let nextCursor = null;
      let loading;
      let timer;
      const seen = new Set();
      controller.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        loading?.abort();
      }, { once: true });

      function customerRow(item) {
        return row(profileUrl(item.id), avatar(item.name), rowBody(item.name, item.email ? sub(item.email) : null,
          el('div', { class: 'crm-row-tags' }, sourceBadge(item.source, item.mode))),
          rowEnd(el('strong', { class: 'num' }, formatCount(item.orderCount)), sub(item.orderCount === 1 ? 'order' : 'orders')));
      }

      async function read(append = false) {
        loading?.abort();
        const { signal } = loading = new AbortController();
        if (!append) {
          nextCursor = null;
          seen.clear();
          results.replaceChildren();
        }
        const query = new URLSearchParams();
        if (input.value.trim()) query.set('q', input.value.trim());
        if (source.value !== 'all') query.set('source', source.value);
        if (append && nextCursor) query.set('cursor', nextCursor);
        next.hidden = again.hidden = true;
        results.setAttribute('aria-busy', 'true');
        setMessage(feedback, 'Finding customers…');
        try {
          const data = await fetchData(`/customers?${query}`, { signal });
          if (signal.aborted || !current()) return;
          let firstRow;
          for (const customer of data.customers) {
            if (seen.has(customer.id)) continue;
            seen.add(customer.id);
            const entry = customerRow(customer);
            firstRow ||= entry;
            results.append(el('li', {}, entry));
          }
          nextCursor = data.nextCursor || null;
          next.hidden = !nextCursor;
          setMessage(feedback, seen.size ? `${numbers.format(seen.size)} ${seen.size === 1 ? 'customer' : 'customers'} shown` : 'No customers match. Try another name or source.');
          if (append) firstRow?.focus({ preventScroll: true });
        } catch (error) {
          if (signal.aborted || !current()) return;
          setMessage(feedback, error.message || 'Couldn’t search customers. Try again.', true);
          again.hidden = false;
        } finally {
          if (!signal.aborted && current()) results.removeAttribute('aria-busy');
        }
      }
      form.addEventListener('submit', event => { event.preventDefault(); clearTimeout(timer); read(); });
      input.addEventListener('input', () => {
        clearTimeout(timer);
        loading?.abort();
        next.hidden = again.hidden = true;
        timer = setTimeout(read, 220);
      });
      source.addEventListener('change', () => { clearTimeout(timer); read(); });
      read();
    }

    function profile({ customer }) {
      const { insights } = customer;
      const permission = customer.permissions?.marketing;
      const timeline = customer.orders.map(order => row(null,
        rowBody(order.reference || 'Order', sub(date(order.at)), el('div', { class: 'crm-row-tags' },
          badge(orderLabel(order.status)), order.test ? badge('Test order', 'warn') : badge(paymentLabel(order.payment), order.payment === 'paid' ? 'ok' : null))),
        rowEnd(el('strong', { class: 'num' }, formatMoney(order.totalPence)),
          Number.isFinite(order.netPaidPence) && order.netPaidPence > 0 && order.netPaidPence !== order.totalPence ? sub(`${formatMoney(order.netPaidPence)} paid`) : null)));
      const overview = card(
        el('header', {}, el('div', { class: 'crm-identity' }, avatar(customer.name), el('div', {}, el('h2', {}, customer.name), customer.email ? sub(customer.email) : null)),
          actions(sourceBadge(customer.source, customer.mode), badge(accountLabel(customer.status)))),
        stats(stat('Orders', formatCount(customer.orderCount)), stat(customer.source === 'wholesale' ? 'Applied to invoices' : 'Recorded net paid', formatMoney(customer.netPaidPence)), stat('Recorded outstanding', formatMoney(customer.outstandingPence))),
        customer.mode === 'preview' ? sub('Consumer preview orders are separate from live wholesale activity.') : null);
      const nextWindow = insights?.nextOrderWindow;
      const forecast = insights ? card(heading('Purchase pattern', 'Based on the order history available for this customer.'),
        stats(stat('Average net paid', formatMoney(insights.averageOrderValuePence)),
          stat('Average interval', Number.isFinite(insights.averageOrderIntervalDays) ? `${formatCount(insights.averageOrderIntervalDays)} days` : '—'),
          stat('Expected next order', date(insights.nextOrderAt))),
        nextWindow ? sub('Expected window ', date(nextWindow.start), ' to ', date(nextWindow.end)) : null,
        Number.isFinite(insights.projected90DayRevenuePence) ? sub('Estimated next 90 days ', formatMoney(insights.projected90DayRevenuePence)) : null,
        el('details', { class: 'crm-history' }, el('summary', {}, 'How this is calculated'),
          sub(insights.confidence && insights.confidence !== 'none' ? `${label(insights.confidence)} confidence. ` : '', insights.reason || 'More recorded orders may be needed to estimate a repeat purchase.'))) : null;
      content.replaceChildren(
        el('div', { class: 'crm-actions' }, link('‹ All customers', '#crm/customers')),
        overview,
        el('div', { class: 'crm-columns' }, card(heading('Order activity', 'Up to 10 of the most recent orders.'),
          timeline.length ? list('Customer orders', timeline) : empty('There are no recorded orders for this customer.')),
          el('div', { class: 'crm-stack' }, forecast,
            card(heading('Marketing permission', null), badge(label(permission || 'unverified'), 'warn'),
              sub('This workspace prepares campaign drafts. Customer activity alone does not verify marketing permission.')))));
    }

    function segments({ segments: initial }) {
      const rows = list('Saved segments');
      const savedNote = message();
      const segmentPicker = select('segmentId', [['', 'Choose a segment']]);
      const audienceNote = message();
      const audience = card(heading('Segments', 'Audience counts reflect the latest customer data.'), rows, savedNote);
      const name = el('input', { name: 'name', type: 'text', maxlength: 80, required: true, autocomplete: 'off' });
      const filter = sourceSelect('all');
      const rule = select('rule', rules);
      const save = el('button', { class: 'btn', type: 'submit' }, 'Save segment');
      const updateRules = () => {
        const outstanding = rule.options[rule.options.length - 1];
        outstanding.disabled = filter.value === 'consumer';
        if (outstanding.disabled && rule.value === outstanding.value) rule.value = rules[0][0];
      };
      filter.addEventListener('change', updateRules);
      const formNote = message();
      const newSegment = el('form', { class: 'crm-form' },
        field('Name', name), field('Source', filter), field('Customers who match', rule), actions(save));
      const subject = el('input', { name: 'subject', type: 'text', maxlength: 150, required: true, autocomplete: 'off' });
      const body = el('textarea', { name: 'body', maxlength: 6000, rows: 5, required: true });
      const draftButton = el('button', { class: 'btn', type: 'submit' }, 'Save draft');
      const draftNote = message();
      const newDraft = el('form', { class: 'crm-form' }, field('Audience', segmentPicker), audienceNote,
        field('Subject', subject), field('Message', body), actions(draftButton));
      const drafts = card(heading('Saved campaign drafts', 'Internal review only.'));
      const draftHistory = el('div', { class: 'crm-stack' });
      const historyNote = message();
      drafts.append(draftHistory, historyNote);
      let entries = initial;
      let updating = false;
      content.replaceChildren(
        el('div', { class: 'crm-columns' }, audience, card(heading('New segment', 'Save a customer group to use again.'), newSegment, formNote)),
        el('div', { class: 'crm-columns' }, card(heading('Campaign draft', 'Prepare a message for an audience. Drafts have no delivery channels.'), newDraft, draftNote), drafts));

      function updateAudienceNote() {
        const selected = entries.find(segment => segment.id === segmentPicker.value);
        setMessage(audienceNote, selected ? `${formatCount(selected.count)} profiles matched. Marketing permission remains unverified.` : 'Choose a saved segment to prepare a draft.');
      }

      function draw(preferred = segmentPicker.value) {
        segmentPicker.replaceChildren(option('', 'Choose a segment'), ...entries.map(segment => option(segment.id, segment.name)));
        segmentPicker.value = entries.some(segment => segment.id === preferred) ? preferred : '';
        segmentPicker.required = true;
        rows.replaceChildren(...entries.map(segment => el('li', {}, row(null,
          rowBody(segment.name, sub(sourceChoice(segment.source), ' · ', ruleName(segment.rule))),
          rowEnd(el('strong', { class: 'num' }, formatCount(segment.count)), sub('matched'))),
        actions(button('Use for draft', () => {
          segmentPicker.value = segment.id;
          updateAudienceNote();
          subject.focus();
        }, { class: 'btn soft sm', 'aria-label': `Use ${segment.name} for draft` }), !segment.system ?
          el('details', { class: 'crm-history crm-delete' }, el('summary', {}, 'Remove'),
            el('p', { class: 'crm-inline-note' }, `Remove ${segment.name} from saved segments?`),
            button('Remove segment', () => remove(segment.id), { class: 'btn soft danger sm' })) : null))));
        updateAudienceNote();
      }

      async function update() {
        const data = await fetchData('/segments');
        if (current()) entries = data.segments;
      }

      async function remove(id) {
        if (updating) return;
        updating = true;
        setMessage(savedNote, 'Removing segment…');
        try {
          await fetchData(`/segments/${encodeURIComponent(id)}`, { method: 'DELETE' });
          if (!current()) return;
          entries = entries.filter(segment => segment.id !== id);
          draw();
          setMessage(savedNote, 'Segment removed.');
          name.focus({ preventScroll: true });
        } catch (error) {
          if (current()) setMessage(savedNote, error.message || 'Couldn’t remove the segment.', true);
        } finally { updating = false; }
      }

      newSegment.addEventListener('submit', async event => {
        event.preventDefault();
        if (updating) return;
        const values = { name: name.value.trim(), source: filter.value, rule: rule.value };
        if (!values.name) { setMessage(formNote, 'Enter a segment name.', true); return; }
        updating = true;
        save.disabled = true;
        setMessage(formNote, 'Saving segment…');
        try {
          await fetchData('/segments', { method: 'POST', body: values });
          if (!current()) return;
          newSegment.reset();
          updateRules();
          try {
            await update();
            if (current()) {
              draw();
              setMessage(formNote, 'Segment saved.');
            }
          } catch {
            if (current()) setMessage(formNote, 'Segment saved. Reopen Segments to refresh the list.', true);
          }
        } catch (error) {
          if (current()) setMessage(formNote, error.message || 'Couldn’t save the segment.', true);
        } finally {
          updating = false;
          save.disabled = false;
        }
      });
      segmentPicker.addEventListener('change', updateAudienceNote);

      async function readDrafts() {
        draftHistory.replaceChildren(empty('Loading campaign drafts…'));
        try {
          const result = await fetchData('/drafts');
          if (!current()) return;
          draftHistory.replaceChildren(result.drafts.length ? list('Campaign drafts', result.drafts.map(item =>
            el('details', { class: 'crm-history crm-draft' }, el('summary', {}, item.subject),
              sub(item.segmentName ? `${item.segmentName} · ` : '', date(item.createdAt, true), ' · ', `${formatCount(item.matchedCount)} matched when saved`),
              el('p', { class: 'crm-draft-body' }, item.body),
              el('details', { class: 'crm-history crm-delete' }, el('summary', {}, 'Remove draft'),
                button('Confirm removal', event => removeDraft(item.id, event.currentTarget), { class: 'btn soft danger sm' }))))) : empty('No campaign drafts yet.'));
        } catch (error) {
          if (!current()) return;
          const issue = message();
          setMessage(issue, error.message || 'Couldn’t load campaign drafts. Try again.', true);
          draftHistory.replaceChildren(issue, actions(button('Try again', readDrafts)));
        }
      }

      async function removeDraft(id, control) {
        control.disabled = true;
        setMessage(historyNote, 'Removing draft…');
        try {
          await fetchData(`/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' });
          if (!current()) return;
          setMessage(historyNote, 'Draft removed.');
          subject.focus({ preventScroll: true });
          readDrafts();
        } catch (error) {
          if (current()) setMessage(historyNote, error.message || 'Couldn’t remove the draft.', true);
        } finally { control.disabled = false; }
      }

      newDraft.addEventListener('submit', async event => {
        event.preventDefault();
        if (draftButton.disabled) return;
        const values = { segmentId: segmentPicker.value, subject: subject.value.trim(), body: body.value.trim() };
        if (!values.segmentId || !values.subject || !values.body) { setMessage(draftNote, 'Choose an audience and enter a subject and message.', true); return; }
        draftButton.disabled = true;
        setMessage(draftNote, 'Saving campaign draft…');
        try {
          await fetchData('/drafts', { method: 'POST', body: values });
          if (!current()) return;
          subject.value = body.value = '';
          setMessage(draftNote, 'Campaign draft saved for internal review.');
          readDrafts();
        } catch (error) {
          if (current()) setMessage(draftNote, error.message || 'Couldn’t save the draft.', true);
        } finally { draftButton.disabled = false; }
      });
      draw();
      readDrafts();
    }

    function health(data) {
      const statuses = el('div', { class: 'crm-columns' });
      const feedback = message();
      const sync = button('Refresh sources', async () => {
        sync.disabled = true;
        setMessage(feedback, 'Syncing customer sources…');
        try {
          const result = await fetchData('/sync', { method: 'POST', body: {} });
          if (!current()) return;
          showSources(result.sources);
          const hasError = result.sources.some(source => source.state === 'error');
          const syncing = result.sources.some(source => source.state === 'syncing');
          setMessage(feedback, hasError ? 'At least one source needs attention. Review the status below.' : syncing ? 'Sources updated. More data will be available as sync continues.' : 'Source statuses updated.', hasError);
        } catch (error) {
          if (current()) setMessage(feedback, error.message || 'Couldn’t sync sources. Try again.', true);
        } finally { sync.disabled = false; }
      }, { class: 'btn' });

      function showSources(sources) {
        statuses.replaceChildren(...sources.map(source => card(
          heading(source.label, null, badge(...(stateInfo[source.state] || ['Unknown', 'warn']))),
          stats(stat('Profiles', formatCount(source.count)), stat('Last sync', date(source.lastSyncAt, true)),
            stat('Environment', source.mode === 'preview' ? 'Preview' : 'Live')),
          source.detail ? sub(source.detail) : null)));
      }
      content.replaceChildren(
        el('header', { class: 'crm-panel-head' }, el('div', {}, el('h2', {}, 'Data health'), sub('Monitor the customer sources and when they last refreshed.')), sync),
        feedback, statuses,
        card(heading('Customer identity', null), sub('Profiles are identified by their source account. A matching email address by itself does not join consumer and wholesale records.')));
      showSources(data.sources);
    }

    if (section === 'today') load('/overview', today);
    if (section === 'customers') {
      if (route.customerId) load(`/customers/${encodeURIComponent(route.customerId)}`, profile);
      else customers();
    }
    if (section === 'segments') load('/segments', segments);
    if (section === 'health') load('/overview', health);
    return () => controller.abort();
  }

  window.AdminCrm = Object.freeze({ mount });
})();
