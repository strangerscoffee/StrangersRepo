// Admin CRM. The authenticated shell supplies network requests and owns navigation.
(() => {
  'use strict';

  const { el, initials, skeleton, kids } = window.SC;
  const base = '/api/admin/crm';
  const dates = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/London' });
  const dateTimes = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  const pounds = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });
  const numbers = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat('en-GB', { style: 'percent', maximumFractionDigits: 1 });
  const formatMoney = pence => document.documentElement.hasAttribute('data-hide-figures') ? 'Hidden' : Number.isFinite(pence) ? pounds.format(pence / 100) : '—';
  const formatCount = value => Number.isFinite(value) ? numbers.format(value) : '—';
  const date = (value, dateTime = false) => Number.isFinite(value) && Number.isFinite(new Date(value).getTime())
    ? el('time', { datetime: new Date(value).toISOString() }, (dateTime ? dateTimes : dates).format(value)) : '—';
  const sourceName = (source, mode) => source === 'consumer' ? (mode === 'live' ? 'Consumer' : 'Consumer preview') : 'Wholesale';
  const sourceChoice = source => source === 'all' ? 'All customers' : sourceName(source);
  const supportsDelivery = (channel, occasion) => channel?.enabled && channel.configured
    && Array.isArray(channel.occasions) && channel.occasions.includes(occasion);
  const accountLabel = value => ({ active: 'Active', archived: 'Archived', suspended: 'Suspended', disabled: 'Disabled', pending: 'Pending', guest: 'Guest', verified: 'Verified', unverified: 'Unverified' })[value] || label(value);
  const orderLabel = value => ({ testing: 'Test order', test: 'Test order', ready: 'Ready', dispatched: 'Dispatched', delivered: 'Delivered', placed: 'Placed', created: 'Created' })[value] || label(value);
  const paymentLabel = value => ({ paid: 'Paid', unpaid: 'Unpaid', part_paid: 'Part paid', partial: 'Part paid', pending: 'Pending payment', refunded: 'Refunded', void: 'Void', test: 'Test order', unverified: 'Unverified' })[value] || label(value);
  const label = value => {
    if (typeof value !== 'string' || !value) return 'Unknown';
    return value[0].toUpperCase() + value.slice(1).replace(/[-_]+/g, ' ');
  };
  const rules = [
    ['customers', 'All customers'], ['never_ordered', 'Never ordered'], ['recent', 'Ordered in the last 30 days'],
    ['lapsed', 'No order in the last 60 days'], ['single_paid', 'One confirmed paid order'],
    ['outstanding', 'Has a recorded outstanding balance'],
  ];
  const sections = [
    ['today', 'Today', '#crm', 'overview'],
    ['customers', 'Directory', '#crm/customers', 'customers'],
    ['followups', 'Follow-ups', '#crm/followups', 'followups'],
    ['intelligence', 'Insights', '#crm/intelligence', 'account.buying'],
    ['activity', 'Customer activity', '#crm/activity', 'activity'],
    ['segments', 'Segments', '#crm/segments', 'segments'],
    ['drafts', 'Drafts', '#crm/drafts', 'drafts'],
    ['messages', 'Messages', '#crm/messages', 'messages'],
    ['health', 'Data health', '#crm/health', 'workspace'],
    ['settings', 'Customer settings', '#settings/crm'],
  ];
  const secondarySections = [
    ['Campaigns', ['segments', 'drafts', 'messages']],
    ['Tools', ['activity', 'health', 'settings']],
  ];
  const menuIcons = { segments: 'people', drafts: 'pen', messages: 'mail', activity: 'pulse', health: 'db', settings: 'tune' };
  const ruleName = rule => rules.find(([value]) => value === rule)?.[1] || label(rule);
  const stateInfo = {
    waiting: ['Awaiting first sync', 'warn'], syncing: ['Syncing', ''], current: ['Current', 'ok'], stale: ['Out of date', 'warn'], error: ['Needs attention', 'bad'],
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
  // Keep one directory excursion in memory. Search terms can contain contact details.
  let directoryReturn, followupReturn, intelligenceReturn;
  const normalLinkClick = event => !event.defaultPrevented && event.button === 0 &&
    !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
  const profileUrl = (id, params = {}) => {
    const query=new URLSearchParams(Object.entries(params).filter(([,value])=>value));
    return '#crm/customers/'+encodeURIComponent(id)+(query.size?'?'+query:'');
  };
  const profileBack = ({from, source, status, category, queuePage}) => {
    if (from==='intelligence') return {href:'#crm/intelligence',label:'Customer intelligence'};
    if (from==='today') return {href:'#crm',label:'Today'};
    const followups=from==='followups';
    const params=new URLSearchParams();
    if (!followups && source) params.set('source',source);
    if (status) params.set('status',status);
    if (followups && category) params.set('category',category);
    if (followups && queuePage) params.set('page',queuePage);
    return {href:'#crm/'+(followups?'followups':'customers')+(params.size?'?'+params:''),label:followups?'Follow-ups':'Directory'};
  };
  let fieldId = 0;
  const field = (title, element) => {
    const id = `crm-field-label-${++fieldId}`;
    element.setAttribute('aria-labelledby', id);
    return el('label', { class: 'crm-field' }, el('span', { id }, title), element);
  };
  const option = (value, text) => el('option', { value }, text);
  function select(name, options, value = options[0][0]) {
    const input = el('select', { name }, ...options.map(([key, text]) => option(key, text)));
    input.value = value;
    return input;
  }
  function sourceSelect(value, enabled) {
    const sources = [['consumer', 'Consumer'], ['wholesale', 'Wholesale']].filter(([id]) => enabled(`sources.${id}`));
    return select('source', [['all', 'All sources'], ...sources], value);
  }
  function setMessage(element, text = '', error = false) {
    element.setAttribute('role', error ? 'alert' : 'status');
    element.textContent = text;
  }
  const message = () => el('p', { class: 'crm-feedback', role: 'status' });

  function mount(host, { request, route = {}, replaceRoute, setSidebar, icon, openCustomerTool, settingsOnly = false }) {
    const controller = new AbortController();
    const current = () => !controller.signal.aborted;
    const directoryAction = route.section === 'customers' && ['new', 'tools'].includes(route.customerId) ? route.customerId : null;
    if (directoryAction) route = {...route, customerId:undefined};
    const fetchData = (path, { method = 'GET', body, signal = controller.signal } = {}) => request(`${base}${path}`, { method, body, signal });
    const requested = sections.find(([id]) => id === route.section) || sections[0];
    const features = new Map();
    const enabled = id => features.get(id)?.effective === true;
    const visible = ([, , , id]) => !id || enabled('workspace') && enabled(id);
    let section = 'settings';
    let savingFeature = false;
    let refreshingFeatures = false;
    const content = el('div', { class: 'crm-view' });
    const compactNav = el('nav', { class: 'crm-nav', 'aria-label': 'Customer sections', hidden: true });
    const wide = matchMedia('(min-width: 1024px)');
    const menu = el('dialog', { id: 'customerMenu', class: 'crm-menu-dialog', 'aria-labelledby': 'customerMenuTitle' });
    const menuButton = button('Customer menu', () => {
      menuButton.setAttribute('aria-expanded', 'true');
      menu.showModal();
    }, { class: 'btn soft crm-menu-toggle', 'aria-haspopup': 'dialog', 'aria-expanded':'false', 'aria-controls': menu.id, hidden: true });
    menu.addEventListener('close', () => menuButton.setAttribute('aria-expanded', 'false'));
    menuButton.prepend(icon('more'));
    menu.addEventListener('click', event => {
      if (event.target.closest('a[href]')) { menu.close(); return; }
      if (event.target !== menu) return;
      const r = menu.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) menu.close();
    });
    wide.addEventListener('change', () => { if (wide.matches && menu.open) menu.close(); }, { signal: controller.signal });
    const title = route.customerId ? 'Customer account'
      : ({customers:'Customers',today:'Customer worklist'})[requested[0]] || requested[1];
    const todayDate = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Europe/London' });
    const subtitle = {
      today:todayDate.format(new Date()),
      customers:'Accounts, contacts and order history.',
      followups:'Upcoming orders, payment reminders and customer care.',
      intelligence:'Wholesale performance across your customer base.',
    }[requested[0]];
    const tools = el('div',{class:'crm-heading-tools'},menuButton);
    host.replaceChildren(el('div', { class: 'admin-crm' },
      settingsOnly ? null : el('header', { class: 'crm-heading' }, el('div', {}, el('h1', {}, title),
        !route.customerId && subtitle ? el('p', {}, subtitle) : null), tools),
      settingsOnly ? null : compactNav, content, settingsOnly ? null : menu));

    function renderTabs() {
      if (settingsOnly) return;
      const allowed = sections.filter(visible);
      const daily = allowed.filter(([id]) => !Object.hasOwn(menuIcons, id));
      if (enabled('workspace') && enabled('account.billing')) daily.push(['payments','Payments','#payment-hub/payments']);
      const groups = secondarySections.map(([name, ids]) => [name, ids.map(id => allowed.find(([key]) => key === id)).filter(Boolean)])
        .filter(([, entries]) => entries.length);
      const navLink = ([id, name, href], className, withIcon = false) =>
        el('a', { href, class: className, 'aria-current': section === id ? 'page' : undefined },
          withIcon ? icon(menuIcons[id]) : null, name, withIcon ? arrow() : null);
      compactNav.replaceChildren(...daily.map(entry => navLink(entry, 'crm-direct')));
      compactNav.hidden = !daily.length;
      const selected = compactNav.querySelector('[aria-current]');
      if (selected) compactNav.scrollLeft = Math.max(0, selected.offsetLeft + selected.offsetWidth + 16 - compactNav.clientWidth);
      menuButton.hidden = !groups.length;
      tools.replaceChildren(menuButton);
      menu.replaceChildren(el('header', { class: 'crm-menu-head' }, el('h2', {id:'customerMenuTitle'}, 'Customer menu'),
        button(icon('x'), () => menu.close(), {'aria-label':'Close customer menu', autofocus:true})),
        ...groups.map(([name, entries]) => el('section', {class:'crm-menu-group'},
          el('h3', {}, name), el('div', {}, entries.map(entry => navLink(entry, 'crm-menu-link', true))))));
      setSidebar(el('nav', { class: 'crm-sidebar', 'aria-label': 'Customer sections' },
        daily.map(entry => navLink(entry, 'crm-side-link')),
        groups.map(([name, entries]) => el('details', {open: entries.some(([id]) => section === id)},
          el('summary', {}, name), entries.map(entry => navLink(entry, 'crm-side-link'))))));
    }

    function updateFeatures(data) {
      const items = data?.features;
      if (!Array.isArray(items) || !items.some(item => item?.id === 'workspace') || items.some(item =>
        !item || typeof item.id !== 'string' || typeof item.label !== 'string' || typeof item.group !== 'string'
        || typeof item.description !== 'string' || typeof item.enabled !== 'boolean' || typeof item.effective !== 'boolean'
        || !Array.isArray(item.requires) || item.requires.some(dependency => typeof dependency !== 'string'))
        || new Set(items.map(item => item.id)).size !== items.length) {
        throw new Error('The CRM returned incomplete settings. Try again.');
      }
      features.clear();
      for (const item of items) features.set(item.id, item);
    }

    async function readFeatures(entry = requested) {
      if (refreshingFeatures) return;
      refreshingFeatures = true;
      section = 'settings';
      features.clear();
      content.replaceChildren(skeleton({ rows: 3, label: 'Loading customer settings…' }));
      try {
        const data = await fetchData('/features');
        if (!current()) return;
        updateFeatures(data);
        if (directoryAction && !enabled('account.access')) {
          location.replace('#wholesale/customers/' + directoryAction);
          return;
        }
        const allowed = visible(entry);
        section = allowed ? entry[0] : 'settings';
        if (!allowed) replaceRoute?.('settings');
        renderTabs();
        showSection(allowed ? '' : `${entry[1]} is turned off. Change its setting to use it.`);
      } catch (error) {
        if (!current()) return;
        const note = message();
        setMessage(note, error.message || 'Couldn’t load customer settings.', true);
        content.replaceChildren(card(heading('Customer settings unavailable'), note, button('Try again', () => readFeatures(entry))));
      } finally { refreshingFeatures = false; }
    }

    function settings(notice = '', isError = false, focused = '') {
      const groups = new Map();
      for (const item of features.values()) {
        if (!groups.has(item.group)) groups.set(item.group, []);
        groups.get(item.group).push(item);
      }
      const feedback = message();
      setMessage(feedback, notice, isError);
      const switches = new Map();
      const cards = [...groups.entries()].map(([group, items]) =>
        el('section', { class: 'crm-card crm-feature-group' }, heading(group),
          el('ul', { class: 'crm-feature-list' }, ...items.map(item => {
            const pending = pendingRequirements(item);
            const switchId = `crm-switch-${item.id}`;
            const statusId = switchId + '-status';
            const descriptionId = switchId + '-description';
            const status = item.effective ? badge('Active', 'ok') : item.enabled ? badge('Waiting for required features', 'warn') : badge('Off');
            const control = el('button', { class: 'crm-switch', type: 'button', role: 'switch', id: switchId,
              'aria-label': item.label, 'aria-checked': String(item.enabled), 'aria-describedby': `${descriptionId} ${statusId}`,
              onclick: () => setFeature(item) }, el('span', { class: 'crm-switch-track', 'aria-hidden': 'true' }));
            switches.set(item.id, control);
            return el('li', { class: 'crm-feature-row' }, el('div', {},
              el('strong', {}, item.label),
              el('p', { class: 'crm-sub', id: descriptionId }, item.description),
              el('div', { class: 'crm-feature-status', id: statusId }, status,
                item.enabled && !item.effective && pending.length ? el('span', { class: 'crm-feature-dependency' }, `Turn on ${pending.join(' and ')} first.`) : null)), control);
          }))));
      const switchGroups = el('div', { class: 'crm-feature-groups' }, ...cards);
      const workspacePage = settingsOnly && sections.find(item => item[0] !== 'settings' && visible(item));
      content.replaceChildren(heading('Customer settings', 'Switch features on or off for all Admin users. An enabled feature becomes active when its requirements are on.',
        workspacePage ? link('Open customer CRM', workspacePage[2]) : null),
        feedback, switchGroups);
      if (focused) switches.get(focused)?.focus({ preventScroll: true });

      function pendingRequirements(item) {
        const pending = new Set();
        const visited = new Set();
        function check(id) {
          if (visited.has(id)) return;
          visited.add(id);
          const state = features.get(id);
          if (!state?.enabled) pending.add(state?.label || id);
          else if (!state.effective) state.requires.forEach(check);
        }
        item.requires.forEach(check);
        return [...pending];
      }

      async function setFeature(item) {
        if (savingFeature || switches.get(item.id)?.getAttribute('aria-disabled') === 'true') return;
        const desired = !item.enabled;
        savingFeature = true;
        switchGroups.setAttribute('aria-busy', 'true');
        for (const control of switches.values()) control.setAttribute('aria-disabled', 'true');
        switches.get(item.id)?.setAttribute('aria-busy', 'true');
        setMessage(feedback, `Saving ${item.label}…`);
        try {
          const body = { enabled: desired };
          if (Number.isSafeInteger(item.revision) && item.revision >= 0) body.revision = item.revision;
          const data = await fetchData(`/features/${encodeURIComponent(item.id)}`, { method: 'PUT', body });
          if (!current()) return;
          updateFeatures(data);
          renderTabs();
          settings(`${item.label} ${features.get(item.id)?.enabled ? 'turned on' : 'turned off'}.`, false, item.id);
        } catch (error) {
          if (!current()) return;
          try {
            const data = await fetchData('/features');
            if (!current()) return;
            updateFeatures(data);
            renderTabs();
            settings(error.message || 'Couldn’t confirm the change. The latest saved settings are shown.', true, item.id);
          } catch {
            if (!current()) return;
            setMessage(feedback, 'Couldn’t confirm the change. Reload settings before making another change.', true);
            switches.get(item.id)?.removeAttribute('aria-busy');
            switchGroups.removeAttribute('aria-busy');
            feedback.after(button('Reload settings', () => readFeatures(sections.at(-1))));
          }
        } finally { savingFeature = false; }
      }
    }

    function load(path, render, title = 'Customer data') {
      content.replaceChildren(skeleton({ rows: 3, label: `Loading ${title}…` }));
      return fetchData(path).then(value => {
        if (current()) render(value);
      }).catch(error => {
        if (!current() || refreshFeatureAfterError(error)) return;
        const note = message();
        setMessage(note, error.message || 'Couldn’t load the CRM. Try again.', true);
        content.replaceChildren(card(el('h2', {}, `${title} unavailable`), note, button('Try again', () => load(path, render, title))));
      });
    }

    function refreshFeatureAfterError(error) {
      if (error?.code !== 'crm_feature_off') return false;
      replaceRoute?.('settings');
      void readFeatures(sections.at(-1));
      return true;
    }

    const calendar = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'Europe/London' });
    function calendarDay(timestamp) {
      const parts = Object.fromEntries(calendar.formatToParts(timestamp).map(({ type, value }) => [type, value]));
      return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / 86_400_000;
    }

    function attentionTiming(item, today) {
      const timestamp = item.receivedAt ?? item.dueAt;
      if (!Number.isFinite(timestamp) || !Number.isFinite(new Date(timestamp).getTime())) return { priority: 2 };
      const offset = calendarDay(timestamp) - today;
      if (item.type === 'invoice' || item.type === 'standing_order') {
        if (offset < 0) return { priority: 0, cue: 'Overdue', tone: 'bad', timestamp };
        if (offset === 0) return { priority: 1, cue: 'Due today', tone: 'warn', timestamp };
        if (offset === 1) return { priority: 3, cue: 'Due tomorrow', tone: 'warn', timestamp };
        return { priority: 3, cue: offset <= 7 ? 'Due soon' : 'Scheduled', timestamp };
      }
      const context = { application: 'Applied', consumer_support: 'Received', support: 'Received',
        care_case: 'Opened', missed_order: 'Expected', refill: 'Estimated', second_order: 'Estimated' };
      return { priority: 2, cue: context[item.type], timestamp };
    }

    function today(data) {
      const followupsEnabled = enabled('followups');
      const customersEnabled = enabled('customers');
      const supportEnabled = enabled('account.support') && followupsEnabled;
      const applicationsEnabled = enabled('account.access');
      const items = followupsEnabled && Array.isArray(data.followUps) ? data.followUps : [];
      const applicationCount = applicationsEnabled ? data.pending?.count || 0 : 0;
      const approvals = applicationsEnabled ? (data.pending?.items || []).map(person => ({
        ...person, type: 'application', reason: 'New wholesale application', dueAt: person.appliedAt,
      })) : [];
      const availableSources = (data.sources || []).filter(source => enabled(`sources.${source.id}`));
      const needsSync = availableSources.some(source => ['waiting', 'stale', 'error'].includes(source.state));
      const cohort = enabled('insights') && enabled('sources.consumer') ? data.cohort : null;

      const attentionTitle = el('h2', { id: 'crmAttentionTitle', tabindex: -1 }, 'Needs attention');
      const queue = el('div', { class: 'crm-attention-results' });
      const supportStatus = el('div', { class: 'crm-today-feedback' });
      const applicationsUrl = enabled('sources.wholesale')
        ? '#crm/customers?source=wholesale&status=pending' : '#crm/customers?status=pending';
      const attentionActions = el('div', { class: 'crm-attention-actions' },
        applicationCount ? link(`${formatCount(applicationCount)} pending wholesale ${applicationCount === 1 ? 'application' : 'applications'}`, applicationsUrl, { class: 'btn crm-applications-action' }) : null,
        followupsEnabled ? link('Ready follow-ups', '#crm/followups?status=ready') : null,
        followupsEnabled && enabled('sources.wholesale')
          ? link('Upcoming orders', '#crm/followups?category=orders&status=upcoming') : null);
      const attention = followupsEnabled || applicationsEnabled
        ? el('section', { class: 'crm-card crm-attention', 'aria-labelledby': attentionTitle.id },
          el('header', {}, attentionTitle), attentionActions, queue, supportStatus)
        : null;

      function drawAttention(supportRows = [], supportChecked = !supportEnabled) {
        const active = document.activeElement;
        const focusedLink = queue.contains(active) && active.closest('a[href]')?.getAttribute('href');
        const today = calendarDay(Date.now());
        const shortlist = [...items, ...approvals, ...supportRows]
          .map(item => ({ item, ...attentionTiming(item, today) }))
          .sort((left, right) => left.priority - right.priority ||
            (left.timestamp ?? Infinity) - (right.timestamp ?? Infinity)).slice(0, 8);
        queue.replaceChildren(...kids(shortlist.length
          ? list('Customers needing attention', shortlist.map(({ item, cue, tone, timestamp }) =>
            row(accountCaseUrl(item, 'today'), avatar(item.name),
              rowBody(item.name, sub([item.reason, item.locationName].filter(Boolean).join(' · '))),
              timestamp !== undefined ? rowEnd(
                cue ? el('span', { class: 'crm-attention-cue', 'data-tone': tone }, cue) : null, date(timestamp)) : null)))
          : supportChecked && !applicationCount ? empty(followupsEnabled ? 'No follow-ups need attention.' : 'No wholesale applications are pending.') : null));
        queue.querySelector('.crm-list')?.classList.add('crm-attention-list');
        if (focusedLink) {
          const replacement = [...queue.querySelectorAll('a[href]')].find(link => link.getAttribute('href') === focusedLink);
          (replacement || attentionTitle).focus({ preventScroll: true });
        }
      }

      async function loadSupport() {
        const restoreFocus = supportStatus.contains(document.activeElement);
        const feedback = message();
        feedback.tabIndex = -1;
        setMessage(feedback, 'Checking support enquiries…');
        supportStatus.replaceChildren(feedback);
        if (restoreFocus) feedback.focus({ preventScroll: true });
        try {
          const result = await fetchData('/support/followups');
          if (!current()) return;
          if (!Array.isArray(result?.followUps)) throw new Error('Incomplete support response');
          drawAttention(result.followUps, !result.nextCursor);
          if (document.activeElement === feedback) attentionTitle.focus({ preventScroll: true });
          supportStatus.replaceChildren(...kids(result.nextCursor
            ? link('Browse support follow-ups', '#crm/followups?category=support&status=ready') : null));
        } catch {
          if (!current()) return;
          setMessage(feedback, 'Couldn’t check support enquiries.', true);
          supportStatus.append(button('Retry support enquiries', loadSupport));
        }
      }

      function profileCount(title, value, href, source = title) {
        const count = formatCount(value);
        return stat(title, customersEnabled && Number.isFinite(value)
          ? el('a', { class: 'crm-stat-link', href, 'aria-label': `Browse ${count} ${source} profiles` }, count)
          : count);
      }
      const overview = el('section', { class: 'crm-card crm-overview' }, heading('Customer overview', null, enabled('account.buying') ? link('Customer intelligence', '#crm/intelligence') : null),
        stats(profileCount('Profiles', data.totalProfiles, '#crm/customers', 'customer'),
          ...availableSources.map(source => profileCount(sourceName(source.id, source.mode), source.count, '#crm/customers?source=' + source.id)),
          stat('Live buyers in the last 30 days', formatCount(data.recentAccounts))));
      const repeat = cohort ? el('details', {class:'crm-card crm-repeat', open:wide.matches},
        el('summary', {}, 'Second paid order'),
        cohort.eligibleCount ? sub(`First-time consumer buyers who returned within ${formatCount(cohort.windowDays)} days.`)
          : sub(`No eligible buyers have reached the ${formatCount(cohort.windowDays)}-day window.`),
        stats(stat('Eligible buyers', formatCount(cohort.eligibleCount)), stat('Placed a second order', formatCount(cohort.secondOrderCount)),
          stat('Repeat-purchase rate', cohort.eligibleCount && Number.isFinite(cohort.rate) ? percent.format(cohort.rate) : '—')),
        sub(`${formatCount(cohort.pendingCount)} still in the observation window · ${formatCount(cohort.incompleteCount)} excluded for incomplete histories.`)) : null;
      if (repeat) wide.addEventListener('change', () => { repeat.open = wide.matches; }, {signal:controller.signal});
      const activityTitle = el('h2', { tabindex: -1 }, 'Recent customer activity');
      const recent = el('div', { class: 'crm-today-feedback' });
      const activityCard = enabled('activity') ? card(el('header', {}, activityTitle, link('View activity', '#crm/activity')), recent) : null;
      const summary = el('div', { class: 'crm-stack crm-today-summary' }, overview, activityCard);
      content.replaceChildren(...kids(
        needsSync ? el('p', { class: 'crm-notice', 'data-tone': 'warn' }, 'Some source data may be missing or out of date. ',
          el('a', { href: '#crm/health' }, 'Review data health')) : null,
        el('div', { class: 'crm-today-grid' }, attention, summary), repeat));
      if (attention) drawAttention();
      if (supportEnabled) void loadSupport();
      if (enabled('activity')) void loadActivity();

      async function loadActivity() {
        const restoreFocus = recent.contains(document.activeElement);
        const feedback = message();
        feedback.tabIndex = -1;
        setMessage(feedback, 'Loading recent customer activity…');
        recent.replaceChildren(feedback);
        if (restoreFocus) feedback.focus({ preventScroll: true });
        try {
          const { activity } = await fetchData('/activity');
          if (!current()) return;
          const recentItems = activity.filter(item => item.customerId).slice(0, 4);
          if (document.activeElement === feedback) activityTitle.focus({ preventScroll: true });
          recent.replaceChildren(activityRows(recentItems, true, 'today'));
        } catch {
          if (!current()) return;
          setMessage(feedback, 'Couldn’t load recent customer activity.', true);
          recent.append(button('Retry activity', loadActivity));
        }
      }
    }

    // Saved phone numbers belong to the storefront. Search them only on
    // request and never infer a profile link from a shared name or number.
    function savedPhones(opener) {
      const input=el('input',{type:'search',maxlength:120,autocomplete:'off',spellcheck:'false',autofocus:true});
      const feedback=message();
      const matches=list('Saved phone numbers');
      const retry=button('Try again',()=>{ input.focus(); search(); },{hidden:true});
      const dialog=el('dialog',{class:'crm-menu-dialog crm-phone-lookup','aria-labelledby':'crmPhoneTitle'},
        el('header',{class:'crm-menu-head'},el('h2',{id:'crmPhoneTitle'},'Saved contact lookup'),
          button(icon('x'),()=>dialog.close(),{'aria-label':'Close contact lookup'})),
        field('Search by name or phone',input),feedback,retry,matches);
      let timer, loading;
      const dispose=()=>{
        clearTimeout(timer);
        loading?.abort();
        controller.signal.removeEventListener('abort',dispose);
        dialog.remove();
      };
      dialog.addEventListener('close',()=>{
        dispose();
        if(current()) opener.focus({preventScroll:true});
      },{once:true});
      controller.signal.addEventListener('abort',dispose,{once:true});
      function search() {
        clearTimeout(timer);
        loading?.abort();
        matches.replaceChildren();
        retry.hidden=true;
        const q=input.value.trim();
        const digits=q.replace(/\D/g,'');
        const national=/^(?:\+|00)44/.test(q)?digits.replace(/^(?:00)?440?/,'0'):digits;
        if (/^[+\d().\s-]+$/.test(q)?national.length<4:(q.match(/\p{L}/gu)||[]).length<2) {
          setMessage(feedback,'Enter at least two letters of a name or four phone digits.');
          return;
        }
        setMessage(feedback,'Searching saved contacts…');
        const {signal}=loading=new AbortController();
        timer=setTimeout(async()=>{
          try {
            const {contacts,more}=await request('/api/admin/consumer/contacts?'+new URLSearchParams({q}),{method:'GET',signal});
            if(signal.aborted || !dialog.open)return;
            setMessage(feedback,more?'Showing the first 20 matches. Enter more details to narrow the search.':
              contacts.length?contacts.length+(contacts.length===1?' match':' matches'):'No saved phone numbers match your search.');
            matches.replaceChildren(...contacts.map(person=>el('li',{},row(null,rowBody(person.name||'Name not provided',sub(person.phone))))));
          } catch(error) {
            if(signal.aborted || !dialog.open)return;
            setMessage(feedback,error.message||'Saved contacts could not be searched. Try again.',true);
            retry.hidden=false;
          }
        },220);
      }
      input.addEventListener('input',search);
      document.body.append(dialog);
      dialog.showModal();
      search();
    }

    function customers() {
      // Bookmarked actions open once over the directory. Closing a sheet or
      // going back after a save must not launch the same action again.
      if (directoryAction) replaceRoute('customers', route);
      let returning = directoryReturn?.href === location.hash &&
        (directoryReturn.entry === history.state?.adminEntry || directoryReturn.explicit) ? directoryReturn : null;
      directoryReturn = undefined;
      const input = el('input', { type: 'search', name: 'q', maxlength: 120, autocomplete: 'off', spellcheck: 'false', placeholder: 'Name or email address' });
      if (returning) input.value = returning.search;
      const access=enabled('account.access'), billing=enabled('account.billing');
      let sourceValue=enabled('sources.'+route.source)?route.source:'all';
      const sourceButtons=[['all','All'],['wholesale','Wholesale'],['consumer','Consumer']]
        .filter(([id])=>id==='all'||enabled('sources.'+id)).map(([id,name])=>button(name,()=>{
          if (id === sourceValue) return;
          setSource(id);
          read();
        },{class:'crm-filter-option','aria-pressed':String(sourceValue===id),'data-value':id})).map(b=>[b.dataset.value,b]);
      const sourcePicker=el('div',{class:'crm-source-switch',role:'group','aria-label':'Source'},...sourceButtons.map(([,b])=>b));
      const status=window.AdminCrmAccountDirectory.statusFilter({el,value:route.status,access,billing,onChange:()=>read()});
      const statusControl=access||billing?field('Status',status):null;
      input.setAttribute('aria-label','Search customers');
      const clearSearch = el('button', {type:'button', class:'crm-directory-clear', 'aria-label':'Clear search', hidden:true, onclick:() => {
        input.value = '';
        input.focus();
        read();
      }}, icon('x'));
      const form = el('form', { class:'crm-directory-controls crm-search',role:'search','aria-label':'Find customers' },
        el('div',{class:'crm-directory-search'},icon('search'),input,clearSearch),
        el('div',{class:'crm-directory-filters'},sourcePicker,statusControl));
      const results = list('Customers');
      results.classList.add('crm-directory-list');
      const feedback = message();
      const next = button('Load more customers', event => read({append:true, trigger:event.currentTarget}), { hidden: true });
      const again = button('Try again', event => read({append:nextCursor !== null, trigger:event.currentTarget, restore:true}), { hidden: true });
      const reset = button('Reset filters', () => {
        input.value = '';
        setSource('all');
        status.value = 'all';
        input.focus();
        read();
      }, { class:'btn soft crm-directory-reset', hidden:true });
      function setSource(id) {
        sourceValue = id;
        for (const [value, control] of sourceButtons) control.setAttribute('aria-pressed', String(value === id));
      }
      const labels=el('div',{class:'crm-directory-columns','aria-hidden':'true'},
        ...['Account','Source','Latest activity','Status'].map(name=>el('span',{},name)));
      const supportNotice=message();
      const toolStatus=message();
      const addCustomer=el('a',{class:'btn','data-crm-add-customer':'',href:'#crm/customers/new','aria-haspopup':'dialog',
        onclick:event=>{
          if (!normalLinkClick(event)) return;
          event.preventDefault();
          void launch('new');
        }},icon('plus'),'Add customer');
      if (access) tools.append(addCustomer);
      const toolsButton=el('summary',{},'Directory tools',icon('chev'));
      const toolButton=(name,label,symbol)=>el('button',{type:'button','aria-haspopup':'dialog',onclick:()=>launch(name)},icon(symbol),label);
      const dropdown=el('div',{class:'crm-directory-dropdown'},
        access?toolButton('import','Import from QuickBooks','dl'):null,
        access?el('a',{href:'#payment-hub/invoices?tool=account-emails',onclick:event=>{
          if (normalLinkClick(event)) directoryReturn={href:location.hash,entry:history.state?.adminEntry,search:input.value,pages,tool:true};
        }},icon('mail'),'Import account emails'):null,
        access?toolButton('invite','Invite to order online','people'):null,
        enabled('sources.consumer')?el('button',{type:'button','aria-haspopup':'dialog','aria-label':'Find a saved consumer phone number',onclick:()=>savedPhones(toolsButton)},
          icon('search'),'Find consumer by phone'):null);
      const menu=el('details',{class:'crm-directory-tools','data-admin-dropdown':''},toolsButton,dropdown);
      const directory = card(form, el('div',{class:'crm-directory-heading'},feedback,reset,
        access || enabled('sources.consumer') ? menu : null), toolStatus,labels,results,supportNotice,actions(next,again));
      directory.classList.add('crm-directory');
      content.replaceChildren(directory);
      let nextCursor = null;
      let pages = 0;
      let returnRow;
      let loading;
      let enquiryChecks = new AbortController();
      let timer;
      const seen = new Set();
      async function launch(tool) {
        if (!access || toolStatus.hasAttribute('aria-busy')) return;
        const opener = tool === 'new' ? addCustomer : toolsButton;
        opener.focus({preventScroll:true});
        toolStatus.setAttribute('aria-busy','true');
        setMessage(toolStatus, 'Opening ' + ({new:'customer editor',import:'customer import',invite:'invitations'})[tool] + '…');
        try {
          await openCustomerTool(tool, {opener, signal:controller.signal, onSaved(saved) {
            if (!current()) return;
            if (tool !== 'new') { read(); return; }
            const customerId='wholesale:'+saved.id;
            directoryReturn = {href:location.hash,entry:history.state?.adminEntry,customerId,search:input.value,pages,created:true};
            location.hash=profileUrl(customerId,{source:sourceValue!=='all'?sourceValue:null,status:status.value!=='all'?status.value:null});
          }});
          setMessage(toolStatus);
        } catch (error) {
          if (current()) setMessage(toolStatus,error.message || 'Couldn’t open the customer tool. Try again.',true);
        } finally { toolStatus.removeAttribute('aria-busy'); }
      }
      controller.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        loading?.abort();
        enquiryChecks.abort();
      }, { once: true });

      function customerRow(item) {
        if (item.source==='quickbooks') return window.AdminCrmAccountDirectory.quickBooksRow(item,
          {el, avatar, rowBody, badge, date, icon, signal: controller.signal});
        const rowStatus=item.overdue?'Invoice overdue':window.AdminCrmAccountDirectory.statusLabel(item);
        const tone=item.overdue?'bad':item.accessStatus==='pending'?'warn':(item.accessStatus||item.status)==='active'?'ok':'';
        const destination=profileUrl(item.id,{source:sourceValue!=='all'?sourceValue:null,status:status.value!=='all'?status.value:null,
          tab:item.accessStatus==='pending'?'people':null});
        const open = event => {
          if (!normalLinkClick(event)) return;
          directoryReturn = {href:location.hash, entry:history.state?.adminEntry, customerId:item.id,
            search:input.value, pages, top:event.currentTarget.getBoundingClientRect().top};
        };
        const activity = item.lastOrderAt ? el('span',{},'Last order ',date(item.lastOrderAt)) :
          item.accessStatus === 'pending' ? 'Wholesale application' : item.synced === false ? 'Awaiting order sync' : 'No recorded orders';
        const at = item.email?.indexOf('@');
        const address = at>0 ? [item.email.slice(0,at),el('wbr'),item.email.slice(at)] : item.email;
        return el('a',{href:destination,class:'crm-directory-row',onclick:open},
          el('div',{class:'crm-directory-identity'},avatar(item.name),
            rowBody(item.name,item.email ? el('span',{class:'crm-directory-email'},address) : null,
              item.matchedName ? el('span',{class:'crm-directory-email'},'QuickBooks · ',item.matchedName) : null)),
          el('div',{class:'crm-directory-meta'},
            el('span',{class:'crm-directory-source'},sourceBadge(item.source,item.mode)),
            el('span',{class:'crm-directory-activity'},activity),
            el('span',{class:'crm-directory-status'},badge(item.accessStatus ? rowStatus : accountLabel(rowStatus),tone))),
          el('span',{class:'crm-directory-arrow','aria-hidden':'true'},icon('chev')));
      }

      async function lookupEnquiries(entries,signal) {
        if (!enabled('account.support') || !entries.size) return;
        const ids=[...entries.keys()];
        const data=await fetchData('/support/statuses?'+new URLSearchParams({ids:JSON.stringify(ids)}),{signal});
        if (signal.aborted || !current()) return;
        const checked=new Set(data.checkedIds);
        for (const status of data.statuses) {
          const record=entries.get(status.customerId);
          if (!record || !checked.has(status.customerId)) continue;
          const {entry,lastOrderAt}=record;
          entry.querySelector('.crm-directory-status').replaceChildren(badge('Open enquiry','retail'));
          if (!lastOrderAt || status.createdAt>=lastOrderAt) {
            entry.querySelector('.crm-directory-activity').replaceChildren('Support enquiry · ',date(status.createdAt));
          }
          const filters=new URLSearchParams(entry.hash.split('?')[1]);
          filters.set('tab','history');
          filters.set('item',status.reference);
          entry.href='#crm/customers/'+encodeURIComponent(status.customerId)+'?'+filters;
        }
      }
      function read({append = false, trigger, debounce = false, restore = false} = {}) {
        clearTimeout(timer);
        // The paging/retry button disappears during a read. Return focus only while it is still ours.
        const activated = trigger && document.activeElement === trigger;
        const restoreFocus = target => {
          if (activated && (document.activeElement === trigger || document.activeElement === document.body)) {
            target?.focus({ preventScroll: true });
          }
        };
        loading?.abort();
        const { signal } = loading = new AbortController();
        if (!append) {
          if (!restore) returning = null;
          pages = 0;
          returnRow = null;
          const source = sourceValue === 'all' ? undefined : sourceValue;
          const directoryStatus = (access || billing) && status.value !== 'all' ? status.value : undefined;
          const filters = new URLSearchParams(location.hash.split('?')[1]);
          if ((filters.get('source') || undefined) !== source || (filters.get('status') || undefined) !== directoryStatus) {
            replaceRoute('customers', {source, status:directoryStatus});
          }
          enquiryChecks.abort();
          enquiryChecks = new AbortController();
          nextCursor = null;
          seen.clear();
          supportNotice.textContent='';
          results.replaceChildren();
        }
        const query = new URLSearchParams();
        const accounting = billing && sourceValue !== 'consumer';
        input.placeholder = accounting ? 'Name, email, QuickBooks ID' : 'Name or email address';
        if (input.value.trim()) query.set('q', input.value.trim());
        if (accounting && query.has('q')) query.set('includeQuickBooks', '1');
        if (sourceValue !== 'all') query.set('source', sourceValue);
        if ((access||billing) && status.value!=='all') query.set('status',status.value);
        if (append && nextCursor) query.set('cursor', nextCursor);
        clearSearch.hidden = !query.has('q');
        reset.hidden = !query.has('source') && !query.has('status');
        next.hidden = again.hidden = true;
        if (!results.hasAttribute('aria-busy')) {
          results.setAttribute('aria-busy', 'true');
          setMessage(feedback, 'Finding customers…');
        }
        if (debounce) timer = setTimeout(() => loadPage(query, signal, restoreFocus), 220);
        else void loadPage(query, signal, restoreFocus);
      }

      async function loadPage(query, signal, restoreFocus) {
        try {
          const data = await fetchData(`/customers?${query}`, { signal });
          if (signal.aborted || !current()) return;
          let firstRow;
          const consumers=new Map();
          for (const customer of data.customers) {
            if (seen.has(customer.id)) continue;
            seen.add(customer.id);
            const entry = customerRow(customer);
            firstRow ||= entry;
            if (customer.id === returning?.customerId) returnRow = entry;
            if (customer.source==='consumer') consumers.set(customer.id,{entry,lastOrderAt:customer.lastOrderAt});
            results.append(el('li', {}, entry));
          }
          const enquirySignal = enquiryChecks.signal;
          void lookupEnquiries(consumers,enquirySignal).catch(()=>{
            if (!enquirySignal.aborted && current()) supportNotice.textContent='Open enquiries could not be checked.';
          });
          nextCursor = data.nextCursor || null;
          pages++;
          if (returning && nextCursor && pages < returning.pages) {
            query.set('cursor', nextCursor);
            await loadPage(query, signal, restoreFocus);
            return;
          }
          if (returning) {
            const active = document.activeElement;
            if (active === document.body || active === content.closest('main') || active === again) {
              if (returning.tool && access) toolsButton.focus({preventScroll:true});
              else if (returning.created && access) addCustomer.focus({preventScroll:true});
              else {
                (returnRow || input).focus({preventScroll:true});
                if (returnRow) window.scrollBy(0, returnRow.getBoundingClientRect().top - returning.top);
              }
            }
            returning = null;
          }
          next.hidden = !nextCursor;
          const filtered = query.has('q') || query.has('source') || query.has('status');
          const emptyMessage = !filtered ? 'No customer records are available yet.' : reset.hidden ?
            'No matching customers. Try a broader search or clear the search.' :
            'No matching customers. Try a broader search or reset the filters.';
          setMessage(feedback, seen.size ? `${numbers.format(seen.size)} ${seen.size === 1 ? 'customer' : 'customers'}${nextCursor ? ' shown' : ''}` : emptyMessage);
          restoreFocus(firstRow || (!next.hidden ? next : input));
        } catch (error) {
          if (signal.aborted || !current() || refreshFeatureAfterError(error)) return;
          setMessage(feedback, error.message || 'Couldn’t search customers. Try again.', true);
          again.hidden = false;
          restoreFocus(again);
        } finally {
          if (!signal.aborted && current()) results.removeAttribute('aria-busy');
        }
      }
      form.addEventListener('submit', event => { event.preventDefault(); read(); });
      input.addEventListener('input', () => read({debounce:true}));
      // Arrow navigation supplements the native links, leaving Tab and Enter intact.
      input.addEventListener('keydown', event => {
        if (event.key !== 'ArrowDown' || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
        const first = results.querySelector('.crm-directory-row');
        if (first) { event.preventDefault(); first.focus(); }
      });
      results.addEventListener('keydown', event => {
        if (!event.target.matches('.crm-directory-row') || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
        const item = event.target.parentElement;
        let destination;
        if (event.key === 'ArrowUp') destination = item.previousElementSibling?.firstElementChild || input;
        if (event.key === 'ArrowDown') destination = item.nextElementSibling?.firstElementChild || (!next.hidden && next);
        if (event.key === 'Escape') destination = input;
        if (destination) { event.preventDefault(); destination.focus(); }
      });
      read({restore:true});
      if (directoryAction==='new') void launch('new');
      if (directoryAction==='tools') { menu.open=true; toolsButton.focus(); }
    }

    function profile({ customer }) {
      const { insights } = customer;
      const back=profileBack(route);
      const excursion = route.from==='followups' ? followupReturn : directoryReturn;
      if (excursion?.customerId === customer.id && excursion.href === back.href) {
        content.addEventListener('click', event => {
          if (normalLinkClick(event) && event.target.closest('a')?.getAttribute('href') === back.href) {
            excursion.explicit = true;
          }
        }, {signal:controller.signal});
      }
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
      const accountScope = customer.source === 'wholesale' ? 'Across all account locations.' : '';
      const nextWindow = insights?.nextOrderWindow;
      const expectedDate = date(insights?.nextOrderAt);
      const patternStats = insights ? [
        Number.isFinite(insights.averageOrderValuePence) ? stat('Average net paid', formatMoney(insights.averageOrderValuePence)) : null,
        Number.isFinite(insights.averageOrderIntervalDays) ? stat('Average interval', `${formatCount(insights.averageOrderIntervalDays)} days`) : null,
        expectedDate !== '—' ? stat('Expected next order', expectedDate) : null,
      ].filter(Boolean) : [];
      const forecast = insights ? el('section', { class: 'crm-card crm-purchase-pattern' },
        heading('Purchase pattern', accountScope),
        patternStats.length ? stats(...patternStats) : null,
        nextWindow ? sub('Expected window ', date(nextWindow.start), ' to ', date(nextWindow.end)) : null,
        Number.isFinite(insights.projected90DayRevenuePence) ? sub('Estimated next 90 days ', formatMoney(insights.projected90DayRevenuePence)) : null,
        sub(insights.confidence && insights.confidence !== 'none' ? `${label(insights.confidence)} confidence. ` : '',
          insights.reason || 'More recorded orders may be needed to estimate a repeat purchase.')) : null;
      const customerActivity = enabled('followups') ? el('div', { class: 'crm-stack' }) : null;
      const onAccountLocationChange = customerActivity ? customerFollowups(customer, customerActivity) : undefined;
      const delivery = enabled('messages') && enabled(`sources.${customer.source}`) ? el('div', { class: 'crm-stack' }) : null;
      const orderActivity = enabled('activity') ? el('section', { class: 'crm-card crm-order-history' },
        heading('Order activity', [accountScope, timeline.length ? 'Up to 10 of the most recent orders.' : ''].filter(Boolean).join(' ')),
        timeline.length ? list('Customer orders', timeline) : empty('There are no recorded orders for this customer.')) : null;
      const original = kids(
        el('div', { class: 'crm-actions' }, link('‹ '+back.label,back.href)),
        overview,
        orderActivity && forecast ? el('div', { class: 'crm-columns' }, orderActivity, forecast) : orderActivity || forecast,
        customerActivity, delivery);
      const endpoint = '/customers/' + encodeURIComponent(customer.id) + '/account';
      const accountRequest = (path = '', options) => fetchData(endpoint + path, options);
      async function openAccount() {
        try {
          const [data] = await Promise.all([accountRequest(), window.SCAdminAssets.load('crm-account')]);
          if (!current()) return;
          content.closest('.admin-crm').classList.add('crm-account-page');
          window.AdminCrmAccount.mount(content, { customer, data, accountRequest, signal: controller.signal, openCustomerTool,
            onAccountView: view => replaceRoute('customers', {...route,task:undefined,item:undefined,...view}),
            item: route.item, route, back, onAccountLocationChange, history: kids(orderActivity, forecast, customerActivity, delivery) });
          if (route.task) replaceRoute?.('customers', {...route,task:undefined});
        } catch (error) {
          if (current()) content.replaceChildren(...original,card(heading('Account management unavailable'), sub(error.message),
            button('Reload profile', () => location.reload())));
        }
      }
      const accountTools = customer.source === 'wholesale' ? ['tasks','prices','standing','billing','people','onboarding','service','access','ledger','shipping','tab','rules','buying'] : ['tasks','preferences','support'];
      if (accountTools.some(id => enabled('account.' + id))) openAccount();
      else content.replaceChildren(...original);
      if (delivery) customerDelivery(customer, delivery);
    }

    function accountCaseUrl(item, from='followups', filters) {
      if (!enabled('customers')) return null;
      const tab=item.type==='application'?'people':item.type==='invoice'&&enabled('account.billing')?'billing':
        'history';
      return profileUrl(item.id,{tab,from,branch:item.locationId,item:item.item,...filters});
    }
    function followupRow(item, filters) {
      const source = sourceBadge(item.source, item.mode);
      const tone = { ready: 'ok', held: 'warn', upcoming: '' };
      const timing = attentionTiming(item, calendarDay(Date.now()));
      const timingLabel = el('span', { class: 'crm-attention-cue', 'data-tone': timing.tone }, timing.cue || 'Due');
      const entry = row(accountCaseUrl(item,'followups',filters), avatar(item.name),
        rowBody(item.name, sub(item.locationName ? `${item.locationName} · ` : '', item.reason), item.detail ? sub(item.detail) : null, item.blockedReason ? sub(item.blockedReason) : null,
          el('div', { class: 'crm-row-tags' }, source, item.status ? badge(label(item.status), tone[item.status]) : null)),
        timing.timestamp != null ? rowEnd(sub(timingLabel), date(timing.timestamp)) : item.lastOrderAt ? rowEnd(sub('Last order'), date(item.lastOrderAt)) : null);
      entry.classList.add('crm-followup-row');
      return entry;
    }

    function followupQueueCategory() {
      if (route.category === 'support' && !enabled('account.support')) return null;
      if (route.category === 'access' && !enabled('account.access')) return null;
      return route.category || null;
    }

    function followupPath({ category, status }, page = 0, casesOnly = false) {
      const params = new URLSearchParams({ page });
      if (category) params.set('category', category);
      if (status) params.set('status', status);
      if (casesOnly) params.set('casesOnly', '1');
      return '/followups?' + params;
    }

    function followups(data) {
      const status = select('status', [['all', 'All statuses'], ['ready', 'Ready'], ['held', 'Held'], ['upcoming', 'Upcoming']], route.status || 'all');
      const choices=[['all','All types'],['orders','Orders'],['billing','Billing'],['care','Care cases']];
      if (enabled('account.access')) choices.push(['access','Applications']);
      if (enabled('account.support')) choices.push(['support','Support']);
      const category=select('category',choices,followupQueueCategory() || 'all');
      const results=el('div',{class:'crm-stack',tabindex:'-1'});
      const applicationArea=el('div',{class:'crm-stack'});
      const supportArea=el('div',{class:'crm-stack'});
      const feedback=message();
      const applications=(data.applications||[]).map(person=>({...person,type:'application',status:'ready',reason:'New wholesale application',dueAt:person.appliedAt}));
      const allApplications=data.applicationCount>applications.length?
        link('All pending applications','#crm/customers?source=wholesale&status=pending'):null;
      const requestedPage=Number(route.queuePage || 1)-1;
      let returning=followupReturn?.href===location.hash &&
        (followupReturn.entry===history.state?.adminEntry || followupReturn.explicit) ? followupReturn : null;
      followupReturn=undefined;
      let filters, page=requestedPage, generation=0, showSupport=false, supportLoading=false;
      const previous=button('Previous page',()=>draw(page-1));
      const next=button('Next page',()=>draw(page+1));
      const pager=el('nav',{class:'crm-followup-pager','aria-label':'Follow-up pages'},previous,next);
      const clear = button('Clear filters', resetFilters, {hidden:true});
      const filterFields=el('div',{class:'crm-followup-filters'},field('Type',category),field('Status',status));
      const updateControls=(loading,hasMore=false)=>{
        pager.hidden=page===0&&!hasMore;
        previous.disabled=loading||page===0;
        next.disabled=loading||!hasMore;
      };
      const renderRow=item=>followupRow(item,filters);
      const rowKey=item=>JSON.stringify([item.id,item.type,item.locationId,item.dueAt,item.item]);
      const focusRow=(target,top)=>{
        target.focus({preventScroll:top!=null});
        if (top!=null) window.scrollBy(0,target.getBoundingClientRect().top-top);
      };
      const syncUrl=target=>{
        const queuePage=target>0 ? target+1 : null;
        filters.page=queuePage;
        replaceRoute?.('followups',{status:filters.status,category:filters.category,queuePage});
      };
      function resetFilters() {
        category.value=status.value='all';
        category.focus({preventScroll:true});
        void draw();
      }

      async function mountSupport() {
        if (supportLoading || supportArea.firstChild) return;
        supportLoading=true;
        try {
          await window.SCAdminAssets.load('crm-support');
          if(current()&&showSupport) supportArea.append(window.AdminCrmAccountSupport.queue({el,request:fetchData,renderRow,signal:controller.signal}));
        } catch(error) {
          if(current()&&showSupport) supportArea.append(card(heading('Support enquiries unavailable'),sub(error.message),
            button('Try again',()=>{supportArea.replaceChildren();void mountSupport();}),link('Open support inbox','#consumer/support')));
        } finally {supportLoading=false;}
      }

      function updateExtras(showApplications) {
        if (!showSupport) supportArea.replaceChildren();
        for (const rowLink of supportArea.querySelectorAll('a.crm-followup-row')) {
          const url=new URL(rowLink.href);
          const params=new URLSearchParams(url.hash.split('?')[1]);
          for (const [key,value] of Object.entries(filters)) {
            if (value) params.set(key,value);
            else params.delete(key);
          }
          rowLink.hash=url.hash.split('?')[0]+'?'+params;
        }
        if (showSupport) void mountSupport();
        applicationArea.replaceChildren(...kids(showApplications&&applications.length ?
          card(heading('Pending wholesale applications',null,allApplications),list('Pending wholesale applications',applications.map(renderRow))) : null));
        applicationArea.hidden=!applicationArea.firstChild;
      }

      async function draw(target=0, prefetched) {
        const ticket=++generation;
        const kind=category.value;
        const state=status.value;
        filters={status:state==='all'?null:state,category:kind==='all'?null:kind};
        clear.hidden=!filters.status&&!filters.category;
        const hasCases=kind!=='access'&&kind!=='support';
        if (!hasCases) target=0;
        syncUrl(target);

        const showReady=state==='all'||state==='ready';
        const showApplications=showReady&&(kind==='all'||kind==='access');
        showSupport=enabled('account.support')&&showReady&&(kind==='all'||kind==='support');
        updateExtras(showApplications);
        const restoreFocus=pager.contains(document.activeElement);
        updateControls(true,!next.disabled);
        results.setAttribute('aria-busy','true');
        if (!prefetched && hasCases) {
          results.replaceChildren();
          setMessage(feedback,'Loading follow-ups…');
        }
        try {
          const readPage=index=>fetchData(followupPath(filters,index,true));
          let queueData=prefetched || (hasCases ? await readPage(target) : {followUps:[],hasMore:false});
          const originalTarget=target;
          if (hasCases && !queueData.followUps.length && target>0 && current() && generation===ticket) {
            queueData=await readPage(--target);
            if (!queueData.followUps.length && target>0 && current() && generation===ticket) queueData=await readPage(target=0);
          }
          if (!current()||generation!==ticket) return;
          const {followUps:items,hasMore}=queueData;
          page=target;
          if (target!==originalTarget) {
            syncUrl(page);
            updateExtras(showApplications);
          }
          const displayed=items.map((item,index)=>{
            const entry=renderRow(item);
            if (entry.matches('a[href]')) entry.addEventListener('click',event=>{
              if (!normalLinkClick(event)) return;
              followupReturn={href:location.hash,entry:history.state?.adminEntry,customerId:item.id,
                key:rowKey(item),index,top:entry.getBoundingClientRect().top};
            });
            return entry;
          });
          const emptyView=empty('No follow-ups match this view.');
          results.replaceChildren(...kids(items.length ? list('Customer follow-ups',displayed) :
            !showSupport&&!(showApplications&&applications.length) ? emptyView : null));
          setMessage(feedback,items.length ? `Page ${formatCount(page+1)} · ${formatCount(items.length)} ${items.length===1?'follow-up':'follow-ups'}` : '');
          updateControls(false,hasMore);
          if (returning && (document.activeElement===document.body || document.activeElement===host.closest('main'))) {
            const match=items.findIndex(item=>rowKey(item)===returning.key);
            const index=match>=0 ? match : target<originalTarget ? displayed.length-1 : Math.min(returning.index,displayed.length-1);
            const targetRow=displayed[index];
            focusRow(targetRow?.matches('a[href]') ? targetRow : results, targetRow ? returning.top : null);
          } else if (restoreFocus && document.activeElement===document.body) {
            focusRow(displayed[0]?.matches('a[href]') ? displayed[0] : results);
          }
          returning=null;
        } catch(error) {
          if (!current()||generation!==ticket||refreshFeatureAfterError(error)) return;
          setMessage(feedback,error.message || 'Couldn’t load follow-ups.',true);
          pager.hidden=true;
          const retry=button('Try again',()=>draw(target));
          results.replaceChildren(retry);
          if (restoreFocus && document.activeElement===document.body) retry.focus();
        } finally {
          if (generation===ticket) results.removeAttribute('aria-busy');
        }
      }
      const changeFilters=()=>{returning=null;void draw();};
      status.addEventListener('change',changeFilters);
      category.addEventListener('change',changeFilters);
      const queue = card(heading('Customer follow-ups', null, clear), el('div',{class:'crm-form'},filterFields,feedback,results,pager));
      queue.classList.add('crm-followup-queue');
      content.replaceChildren(queue,applicationArea,supportArea);
      void draw(requestedPage,data);
    }

    function activityRows(items, showCustomer = false, from) {
      return items.length ? list('Customer activity', items.map(item => row(
        showCustomer && enabled('customers') && item.customerId ? profileUrl(item.customerId, {from}) : null,
        rowBody(item.title, item.detail ? sub(item.detail) : null), rowEnd(date(item.at, true))))) : empty('No activity recorded.');
    }

    function activity(data) {
      content.replaceChildren(card(heading('Recent changes'), activityRows(data.activity || [], true)));
    }

    function customerFollowups(customer, panel) {
      const path = `/customers/${encodeURIComponent(customer.id)}/followups`;
      let selected = customer.source === 'wholesale' ? route.branch || '' : '';
      const remember = branch => { selected = branch; return true; };
      let changeLocation = remember;
      panel.append(skeleton({ rows: 2, label: 'Loading customer follow-ups…' }));
      async function read(settings = {}) {
        try {
          const data = await fetchData(path);
          if (current()) draw(data, settings);
        } catch (error) {
          if (!current() || refreshFeatureAfterError(error)) return;
          changeLocation = settings.draft ? branch => branch === selected : remember;
          const note = message();
          setMessage(note, settings.notice ? 'Change saved. Reload these follow-ups to see the new status.' : error.message || 'Couldn’t load customer follow-ups.', true);
          panel.replaceChildren(card(heading('Customer follow-ups'), note, button('Try again', event => { event.currentTarget.disabled = true; void read(settings); })));
        }
      }

      function draw({ locations = [], followUps = [], activity: records = [], holds = [] }, { notice = '', reopen = false, restoreFocus = false, draft } = {}) {
        const available = new Map([['', 'Whole account'], ...locations.map(item => [item.id, item.name])]);
        const locationOptions = new Map(available);
        for (const item of [...followUps, ...holds, ...records]) {
          if (item.locationId && !locationOptions.has(item.locationId)) {
            const name = item.locationName || 'Former location';
            locationOptions.set(item.locationId, name + ' (' + item.locationId + ')');
          }
        }
        if (!locationOptions.has(selected)) locationOptions.set(selected, 'Location unavailable');
        const location = select('locationId', [...locationOptions], selected);
        const type = select('type', [['contact', 'Record a conversation'], ['snooze', 'Snooze follow-ups'],
          ...(customer.source === 'wholesale' ? [['close_season', 'Seasonal closure']] : []), ['hold_care', 'Open a customer care case']]);
        const until = el('input', { type: 'date', name: 'until' });
        const note = el('textarea', { name: 'note', maxlength: 600, rows: 3 });
        if (draft) {
          type.value = draft.type;
          until.value = draft.until;
          note.value = draft.note;
        }
        const dateField = field('Through date (inclusive)', until);
        const submit = el('button', { class: 'btn', type: 'submit' }, 'Save follow-up');
        const scope = el('div', { class: 'crm-stack' });
        const feedback = message();
        const discard = button('Discard draft', () => {
          form.reset();
          type.value = 'contact';
          updateFields();
          setMessage(feedback);
          type.focus();
        }, {hidden:true});
        const form = el('form', { class: 'crm-form' }, field('Action', type), dateField, field('Internal note', note), actions(submit, discard));
        const update = el('details', { class: 'crm-history', open: reopen }, el('summary', {}, 'Update follow-ups'), form);
        const unavailable = sub('This location is no longer available for new follow-up actions.');
        let saving = false;
        const hasDraft = () => Boolean(note.value.trim() || until.value);
        setMessage(feedback, notice);

        function drawScope() {
          const entries = followUps.filter(item => (item.locationId || '') === location.value);
          const activeHolds = holds.filter(item => (item.locationId || '') === location.value);
          const careHold = hold => hold.type === 'care' || hold.type === 'hold_care' || hold.type === 'customer_care';
          const results = entries.map(item => {
            const entry = row(null, rowBody(item.reason, item.detail ? sub(item.detail) : null, item.blockedReason ? sub(item.blockedReason) : null,
              item.status ? el('div', {class:'crm-row-tags'}, badge(label(item.status), item.status === 'held' ? 'warn' : 'ok')) : null),
              item.dueAt ? rowEnd(sub('Due'), date(item.dueAt)) : null);
            entry.classList.add('crm-followup-row');
            return entry;
          });
          const holdActions = activeHolds.map(hold => el('details', { class: 'crm-history' }, el('summary', {}, careHold(hold) ? 'Customer care case' : label(hold.type)),
            sub(hold.until ? `Through ${hold.until}` : 'Open'), hold.note ? sub(hold.note) : null,
            button(careHold(hold) ? 'Resolve case' : 'Clear hold', () => save({ type: careHold(hold) ? 'resolve_care' : 'clear_hold', holdId: hold.id }))));
          update.hidden = !available.has(location.value);
          unavailable.hidden = !update.hidden;
          scope.replaceChildren(results.length ? list('Follow-ups for the selected location', results) : empty('No follow-ups for this selection.'), ...holdActions);
        }

        function updateFields() {
          dateField.hidden = type.value === 'contact';
          until.disabled = dateField.hidden;
          until.required = ['snooze', 'close_season'].includes(type.value);
          note.required = ['contact', 'hold_care'].includes(type.value);
          discard.hidden = !hasDraft();
        }

        async function save(values) {
          if (saving) return;
          saving = true;
          const chosenLocation = location.value;
          const draft = values.holdId && hasDraft() ? {type:type.value, until:until.value, note:note.value} : undefined;
          const focus = document.activeElement;
          const restoreFocus = panel.contains(focus);
          const controls = [location, type, until, note, submit, discard, ...scope.querySelectorAll('button')];
          for (const control of controls) control.disabled = true;
          setMessage(feedback, 'Saving follow-up…');
          try {
            await fetchData(path, { method: 'POST', body: { ...values, ...(chosenLocation ? { locationId: chosenLocation } : {}) } });
            if (current()) await read({ notice: 'Follow-up updated.', reopen: update.open, restoreFocus, draft });
          } catch (error) {
            if (current() && !refreshFeatureAfterError(error)) setMessage(feedback, error.message || 'Couldn’t save the follow-up.', true);
          } finally {
            saving = false;
            for (const control of controls) control.disabled = false;
            updateFields();
            if (restoreFocus && focus.isConnected && document.activeElement === document.body) focus.focus({preventScroll: true});
          }
        }

        function switchLocation(value) {
          if (value === selected) return true;
          if (saving || hasDraft()) {
            location.value = selected;
            setMessage(feedback, saving ? 'Wait for the current save before changing location.' :
              'Save or discard the follow-up draft before changing location.', true);
            return false;
          }
          selected = value;
          if (!locationOptions.has(value)) {
            locationOptions.set(value, 'Location unavailable');
            location.append(option(value, 'Location unavailable'));
          }
          location.value = value;
          setMessage(feedback);
          drawScope();
          drawActivity();
          return true;
        }

        location.addEventListener('change', () => switchLocation(location.value));
        type.addEventListener('change', updateFields);
        form.addEventListener('input', updateFields);
        form.addEventListener('submit', event => {
          event.preventDefault();
          if (!available.has(location.value)) return;
          const values = { type: type.value };
          if (!until.disabled && until.value) values.until = until.value;
          if (note.value.trim()) values.note = note.value.trim();
          void save(values);
        });
        const activityForLocation = el('div', { class: 'crm-stack' });
        function drawActivity() {
          activityForLocation.replaceChildren(activityRows(records.filter(item => (item.locationId || '') === location.value)));
        }
        changeLocation = switchLocation;
        panel.replaceChildren(card(heading('Customer follow-ups', 'Record conversations and manage follow-up holds.'),
          el('div', { class: 'crm-form crm-message-controls' }, field('Account or location', location), scope,
            unavailable, update, feedback)),
        ...(enabled('activity') ? [card(heading('Account activity', 'Changes made for the selected account or location.'), activityForLocation)] : []));
        drawScope();
        drawActivity();
        updateFields();
        if (restoreFocus && document.activeElement === document.body) {
          (update.open && !update.hidden ? type : location).focus({preventScroll: true});
        }
      }

      void read();
      return branch => changeLocation(branch === 'all' ? '' : branch);
    }

    function segments({ segments: initial }) {
      const rows = list('Saved segments');
      const savedNote = message();
      const refreshNote = message();
      const name = el('input', { name: 'name', type: 'text', maxlength: 80, required: true, autocomplete: 'off' });
      const filter = sourceSelect('all', enabled);
      const rule = select('rule', rules);
      const save = el('button', { class: 'btn crm-segment-save', type: 'submit' }, 'Save segment');
      const updateRules = () => {
        for (const option of rule.options) {
          if (option.value === 'outstanding') option.disabled = filter.value === 'consumer' || !enabled('sources.wholesale');
          if (option.value === 'single_paid') option.disabled = filter.value === 'wholesale' || !enabled('sources.consumer');
        }
        if (rule.selectedOptions[0]?.disabled) rule.value = rules[0][0];
      };
      filter.addEventListener('change', updateRules);
      const formNote = message();
      const newSegment = el('form', { class: 'crm-form' },
        field('Name', name), field('Source', filter), field('Customers who match', rule), actions(save));
      const segmentRows = new Map();
      let updating = false;
      let pendingSave;
      function setUpdating(value) {
        updating = value;
        save.setAttribute('aria-disabled', String(value));
      }
      save.addEventListener('click', event => {
        if (updating) event.preventDefault();
      });
      const retry = button('Refresh saved segments', async () => {
        if (updating) return;
        setUpdating(true);
        try { await refreshSavedSegments(); }
        finally { setUpdating(false); }
      }, { hidden: true });
      content.replaceChildren(el('div', { class: 'crm-columns' },
        card(heading('Saved audiences', 'Audience counts reflect the latest customer data.'), rows, savedNote, refreshNote, retry),
        card(heading('New segment', 'Save a customer group to use again.'), newSegment, formNote)));

      function focusRow(item) {
        item.tabIndex = -1;
        item.focus({ preventScroll: true });
      }

      function draw(segments) {
        const active = document.activeElement;
        const focusedIndex = [...rows.children].findIndex(item => item.contains(active));
        const ids = new Set(segments.map(segment => segment.id));
        for (const [id, { item }] of segmentRows) {
          if (!ids.has(id)) {
            item.remove();
            segmentRows.delete(id);
          }
        }
        segments.forEach((segment, index) => {
          let entry = segmentRows.get(segment.id);
          if (!entry) {
            const count = el('strong', { class: 'num' });
            const item = el('li', {}, row(null,
              rowBody(segment.name, sub(sourceChoice(segment.source), ' · ', ruleName(segment.rule))),
              rowEnd(count, sub('matched'))),
            actions(enabled('drafts') ? link('Use for draft', `#crm/drafts/${encodeURIComponent(segment.id)}`,
              { class: 'btn soft sm', 'aria-label': `Use for draft · ${segment.name}` }) : null,
            !segment.system ? el('details', { class: 'crm-history crm-delete' }, el('summary', {}, 'Remove'),
              el('p', { class: 'crm-inline-note' }, `Remove ${segment.name} from saved segments?`),
              button('Remove segment', () => remove(segment.id, item), { class: 'btn soft danger sm' })) : null));
            entry = { item, count };
            segmentRows.set(segment.id, entry);
          }
          entry.count.textContent = formatCount(segment.count);
          if (rows.children[index] !== entry.item) rows.insertBefore(entry.item, rows.children[index] || null);
        });
        if (focusedIndex >= 0 && document.activeElement !== active) {
          const replacement = rows.children[focusedIndex] || rows.lastElementChild;
          if (active.isConnected) active.focus({ preventScroll: true });
          else if (replacement) focusRow(replacement);
          else name.focus({ preventScroll: true });
        }
      }

      async function refreshSavedSegments() {
        retry.setAttribute('aria-disabled', 'true');
        setMessage(refreshNote, 'Refreshing saved segments…');
        try {
          const data = await fetchData('/segments');
          if (!current()) return;
          draw(data.segments);
          setMessage(refreshNote);
          if (document.activeElement === retry) focusRow(rows);
          retry.hidden = true;
        } catch (error) {
          if (!current() || refreshFeatureAfterError(error)) return;
          setMessage(refreshNote, 'Couldn’t refresh the saved segments.', true);
          retry.hidden = false;
        } finally { retry.removeAttribute('aria-disabled'); }
      }

      async function remove(id, item) {
        if (updating) return;
        setUpdating(true);
        setMessage(savedNote, 'Removing segment…');
        try {
          await fetchData(`/segments/${encodeURIComponent(id)}`, { method: 'DELETE' });
          if (!current()) return;
          const focused = item.contains(document.activeElement);
          const replacement = item.nextElementSibling || item.previousElementSibling;
          segmentRows.delete(id);
          item.remove();
          setMessage(savedNote, 'Segment removed.');
          if (focused) {
            if (replacement) focusRow(replacement);
            else name.focus({ preventScroll: true });
          }
        } catch (error) {
          if (current() && !refreshFeatureAfterError(error)) setMessage(savedNote, error.message || 'Couldn’t remove the segment.', true);
        } finally { setUpdating(false); }
      }

      newSegment.addEventListener('submit', async event => {
        event.preventDefault();
        if (updating) return;
        const submittedName = name.value;
        const values = { name: submittedName.trim(), source: filter.value, rule: rule.value };
        if (!values.name) { setMessage(formNote, 'Enter a segment name.', true); return; }
        if (!pendingSave || pendingSave.name !== values.name ||
            pendingSave.source !== values.source || pendingSave.rule !== values.rule) {
          pendingSave = { ...values, requestId: crypto.randomUUID() };
        }
        setUpdating(true);
        setMessage(formNote, 'Saving segment…');
        try {
          const saved = await fetchData('/segments', { method: 'POST', body: pendingSave });
          if (!current()) return;
          if (saved?.id !== pendingSave.requestId) throw new Error('Unconfirmed segment ID');
          pendingSave = undefined;
          if (name.value === submittedName && filter.value === values.source && rule.value === values.rule) {
            newSegment.reset();
            updateRules();
            setMessage(formNote, 'Segment saved.');
          } else {
            setMessage(formNote, `Segment “${values.name}” saved. Your current changes are unsaved.`);
          }
          await refreshSavedSegments();
        } catch (error) {
          if (!current() || refreshFeatureAfterError(error)) return;
          if (error.code === 'segment_conflict') {
            pendingSave = undefined;
            setMessage(formNote, 'This segment save request is no longer available. Review the saved segments before saving again to create a new one.', true);
            await refreshSavedSegments();
          } else if (error.status >= 400 && error.status < 500 && error.status !== 408) {
            setMessage(formNote, error.message || 'Couldn’t save the segment.', true);
          } else {
            setMessage(formNote, 'Couldn’t confirm whether the segment was saved. Submit the same segment again to check.', true);
          }
        } finally { setUpdating(false); }
      });
      updateRules();
      draw(initial);
    }

    function campaignDrafts(data) {
      const audienceNote = message();
      const segmentPicker = select('segmentId', [['', 'Choose a segment']], '');
      segmentPicker.required = true;
      const subject = el('input', { name: 'subject', type: 'text', maxlength: 150, required: true, autocomplete: 'off' });
      const body = el('textarea', { name: 'body', maxlength: 6000, rows: 5, required: true });
      const draftButton = el('button', { class: 'btn', type: 'submit' }, 'Save draft');
      const draftNote = message();
      const activeChannels = [...features.keys()].some(id => id.startsWith('channel.') && enabled(id));
      const suggestion = enabled('drafts.assist') && enabled('occasion.general') && activeChannels ? draftSuggestion(subject, body) : null;
      const newDraft = el('form', { class: 'crm-form' }, field('Audience', segmentPicker), audienceNote,
        field('Subject', subject), field('Message', body), suggestion?.element, actions(draftButton));
      const history = el('div', { class: 'crm-stack' });
      const historyNote = message();
      let entries = [];
      let saving = false;
      let loading = false;
      const canReviewAudience = ['campaigns', 'drafts', 'segments', 'delivery', 'occasion.general', 'sources.consumer'].every(enabled)
        && activeChannels;
      content.replaceChildren(el('div', { class: 'crm-columns' },
        card(heading('Campaign draft', 'Prepare a message for an audience to review.'), newDraft, draftNote),
        card(heading('Saved campaign drafts'), history, historyNote)));

      function updateAudience() {
        const selected = entries.find(segment => segment.id === segmentPicker.value);
        const count = Number.isFinite(selected?.count) ? `${formatCount(selected.count)} profiles matched. ` : '';
        setMessage(audienceNote, selected ? `${count}Delivery eligibility is checked during audience review.` : 'Choose a saved segment to prepare a draft.');
        draftButton.disabled = saving || !selected;
        suggestion?.setAudience(selected);
      }

      function draw(result, previous = segmentPicker.value) {
        entries = result.segments || [];
        segmentPicker.replaceChildren(option('', 'Choose a segment'), ...entries.map(segment => option(segment.id, segment.name)));
        segmentPicker.value = entries.some(segment => segment.id === previous) ? previous : '';
        updateAudience();
        history.replaceChildren(result.drafts.length ? list('Campaign drafts', result.drafts.map(item =>
          el('details', { class: 'crm-history crm-draft' }, el('summary', {}, item.subject),
            sub(item.segmentName ? `${item.segmentName} · ` : '', date(item.createdAt, true), ' · ', `${formatCount(item.matchedCount)} matched when saved`),
            el('p', { class: 'crm-draft-body' }, item.body),
            canReviewAudience ? draftAudience(item.id) : null,
            el('details', { class: 'crm-history crm-delete' }, el('summary', {}, 'Remove draft'),
              button('Confirm removal', event => removeDraft(item.id, event.currentTarget), { class: 'btn soft danger sm' }))))) : empty('No campaign drafts yet.'));
      }

      async function refresh() {
        if (loading) return;
        loading = true;
        history.setAttribute('aria-busy', 'true');
        try {
          const result = await fetchData('/drafts');
          if (current()) draw(result);
        } catch (error) {
          if (!current() || refreshFeatureAfterError(error)) return;
          setMessage(historyNote, error.message || 'Couldn’t refresh campaign drafts.', true);
          history.replaceChildren(button('Try again', refresh));
        } finally {
          loading = false;
          history.removeAttribute('aria-busy');
        }
      }

      async function removeDraft(id, control) {
        if (control.disabled) return;
        control.disabled = true;
        setMessage(historyNote, 'Removing draft…');
        try {
          await fetchData(`/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' });
          if (!current()) return;
          setMessage(historyNote, 'Draft removed.');
          subject.focus({ preventScroll: true });
          void refresh();
        } catch (error) {
          if (current() && !refreshFeatureAfterError(error)) setMessage(historyNote, error.message || 'Couldn’t remove the draft.', true);
        } finally { control.disabled = false; }
      }

      segmentPicker.addEventListener('change', updateAudience);
      newDraft.addEventListener('submit', async event => {
        event.preventDefault();
        if (saving || draftButton.disabled) return;
        const values = { segmentId: segmentPicker.value, subject: subject.value.trim(), body: body.value.trim() };
        if (!values.segmentId || !values.subject || !values.body) { setMessage(draftNote, 'Choose an audience and enter a subject and message.', true); return; }
        saving = true;
        draftButton.disabled = true;
        setMessage(draftNote, 'Saving campaign draft…');
        try {
          await fetchData('/drafts', { method: 'POST', body: values });
          if (!current()) return;
          subject.value = body.value = '';
          setMessage(draftNote, 'Campaign draft saved for internal review.');
          void refresh();
        } catch (error) {
          if (current() && !refreshFeatureAfterError(error)) setMessage(draftNote, error.message || 'Couldn’t save the draft.', true);
        } finally {
          saving = false;
          updateAudience();
        }
      });
      draw(data, route.segmentId);
    }

    function draftSuggestion(subject, body) {
      const channel = select('channel', [['', 'Choose a channel']]);
      const suggest = button('Suggest copy', readSuggestion, { disabled: true });
      const note = message();
      const preview = el('div', { class: 'crm-stack' });
      const apply = button('Use suggested copy', () => {
        if (!copy) return;
        subject.value = copy.subject;
        body.value = copy.body;
        preview.replaceChildren();
        copy = null;
        setMessage(note, 'Suggested copy added to your draft.');
        subject.focus({ preventScroll: true });
      });
      const element = el('details', { class: 'crm-history', hidden: true }, el('summary', {}, 'Suggested copy'),
        el('div', { class: 'crm-form' }, field('Suggested copy channel', channel), actions(suggest), note, preview));
      let segmentId = '', channels, loadingChannels = false, copy, generation = 0;

      function updateVisibility() {
        element.hidden = !segmentId || !channels?.length;
      }

      async function readChannels() {
        if (channels || loadingChannels) return;
        loadingChannels = true;
        try {
          const catalogue = await fetchData('/messages');
          if (!current()) return;
          const general = catalogue.occasions.find(item => item.id === 'general');
          channels = general ? catalogue.channels.filter(item => general.channels.includes(item.id)) : [];
          channel.replaceChildren(option('', 'Choose a channel'), ...channels.map(item => option(item.id, item.label)));
          updateVisibility();
        } catch (error) {
          if (current()) refreshFeatureAfterError(error);
        } finally { loadingChannels = false; }
      }

      function clearSuggestion() {
        generation += 1;
        copy = null;
        preview.replaceChildren();
        setMessage(note);
        suggest.disabled = !segmentId || !channel.value;
      }

      async function readSuggestion() {
        if (!segmentId || !channel.value) return;
        clearSuggestion();
        const version = generation;
        suggest.disabled = true;
        setMessage(note, 'Preparing suggested copy…');
        const values = { segmentId, occasion: 'general', channel: channel.value };
        try {
          const data = await fetchData('/drafts/suggest', { method: 'POST', body: values });
          if (!current() || version !== generation) return;
          if (typeof data.subject !== 'string' || !data.subject.trim() || data.subject.length > 150
            || typeof data.body !== 'string' || !data.body.trim() || data.body.length > 6000) {
            throw new Error('Suggested copy is unavailable. Try again.');
          }
          copy = data;
          updateApplyLabel();
          preview.replaceChildren(sub('Subject · ', data.subject), el('pre', { class: 'crm-preview-text', tabindex: '0' }, data.body), actions(apply));
          setMessage(note, 'Suggested copy ready for review.');
        } catch (error) {
          if (current() && version === generation && !refreshFeatureAfterError(error)) {
            setMessage(note, error.message || 'Couldn’t prepare suggested copy.', true);
          }
        } finally {
          if (version === generation) suggest.disabled = false;
        }
      }

      function updateApplyLabel() {
        apply.textContent = subject.value.trim() || body.value.trim() ? 'Replace with suggested copy' : 'Use suggested copy';
      }

      channel.addEventListener('change', clearSuggestion);
      subject.addEventListener('input', updateApplyLabel);
      body.addEventListener('input', updateApplyLabel);
      return {
        element,
        setAudience(segment) {
          const next = segment && ['all', 'consumer'].includes(segment.source) ? segment.id : '';
          if (next === segmentId) return;
          segmentId = next;
          clearSuggestion();
          updateVisibility();
          if (segmentId) void readChannels();
        },
      };
    }

    function draftAudience(id) {
      const path = `/drafts/${encodeURIComponent(id)}`;
      const channel = select('channel', [['', 'Choose a channel']]);
      const run = button('Review audience', () => readReview(), { class: 'btn soft', disabled: true });
      const feedback = message();
      const preview = el('div', { class: 'crm-stack' });
      const controls = el('div', { class: 'crm-form', hidden: true }, field('Delivery channel', channel), actions(run));
      const wrapper = el('details', { class: 'crm-history' }, el('summary', {}, 'Review and approve audience'),
        sub('Review up to 10 customers at a time. Preview contacts and customers without verified permission are held.'),
        controls, feedback, preview);
      let loading = false;
      let initialized = false;
      let review;

      async function readChannels() {
        if (initialized || loading || !wrapper.open) return;
        loading = true;
        setMessage(feedback, 'Checking available channels…');
        try {
          const [catalogue, capability] = await Promise.all([fetchData('/messages'), fetchData('/delivery/capabilities')]);
          if (!current() || !wrapper.isConnected) return;
          const general = catalogue.occasions.find(item => item.id === 'general');
          const options = capability.enabled ? capability.channels.filter(item =>
            supportsDelivery(item, 'general') && general?.channels.includes(item.id)) : [];
          channel.replaceChildren(option('', 'Choose a channel'), ...options.map(item => option(item.id, item.label)));
          controls.hidden = !options.length;
          preview.replaceChildren();
          setMessage(feedback, options.length ? '' : 'No supported, configured delivery channels are available.');
          initialized = true;
        } catch (error) {
          if (!current() || !wrapper.isConnected || refreshFeatureAfterError(error)) return;
          setMessage(feedback, error.message || 'Couldn’t check the available channels.', true);
          preview.replaceChildren(button('Try again', readChannels));
        } finally { loading = false; }
      }

      async function readReview(after) {
        if (loading || !channel.value) return;
        loading = true;
        channel.disabled = run.disabled = true;
        setMessage(feedback, 'Checking the current audience…');
        const requested = { channel: channel.value, ...(after ? { after } : {}) };
        review = null;
        preview.replaceChildren();
        try {
          const data = await fetchData(path + '/review', { method: 'POST', body: requested });
          if (!current() || !wrapper.isConnected) return;
          if (!Array.isArray(data.recipients) || data.recipients.length > 10
            || (data.eligibleCount > 0 ? typeof data.reviewId !== 'string' : data.reviewId !== null)
            || data.channel !== requested.channel || data.occasion !== 'general'
            || data.matchedCount !== data.recipients.length
            || data.recipients.some(item => typeof item.eligible !== 'boolean' || typeof item.alreadyQueued !== 'boolean'
              || item.eligible && item.alreadyQueued)
            || data.eligibleCount !== data.recipients.filter(item => item.eligible).length
            || data.alreadyQueuedCount !== data.recipients.filter(item => item.alreadyQueued).length
            || data.heldCount !== data.matchedCount - data.eligibleCount - data.alreadyQueuedCount) {
            throw new Error('The audience could not be verified. Review it again.');
          }
          review = data;
          drawReview(after);
          const alreadyQueued = data.alreadyQueuedCount ? ` · ${formatCount(data.alreadyQueuedCount)} already queued` : '';
          setMessage(feedback, `${formatCount(data.matchedCount)} matched · ${formatCount(data.eligibleCount)} eligible${alreadyQueued} · ${formatCount(data.heldCount)} held`);
        } catch (error) {
          if (!current() || !wrapper.isConnected || refreshFeatureAfterError(error)) return;
          setMessage(feedback, error.message || 'Couldn’t review the audience.', true);
          if (after) preview.replaceChildren(button('Retry this page', () => readReview(after)));
        } finally {
          loading = false;
          channel.disabled = false;
          run.disabled = !channel.value;
        }
      }

      function drawReview(after) {
        const data = review;
        const members = data.recipients.map(item => row(null, rowBody(item.name, item.reason ? sub(item.reason) : null),
          rowEnd(badge(item.eligible ? 'Eligible' : item.alreadyQueued ? 'Already queued' : 'Held', item.eligible ? 'ok' : item.alreadyQueued ? undefined : 'warn'))));
        const next = data.nextCursor ? button('Review next page', () => readReview(data.nextCursor)) : null;
        const confirmation = el('input', { type: 'checkbox', required: true });
        const enqueue = el('button', { class: 'btn', type: 'submit', disabled: true },
          `Queue for ${data.eligibleCount} ${data.eligibleCount === 1 ? 'customer' : 'customers'}`);
        const approval = el('form', { class: 'crm-form' },
          el('label', { class: 'checkrow' }, confirmation, el('span', {}, 'I approve this draft for the eligible customers shown on this page.')),
          actions(enqueue));
        const reviewPage = () => button('Review this page again', () => readReview(after));
        const approvalSlot = el('div', { class: 'crm-stack' }, data.eligibleCount ? approval : null, actions(next));
        preview.replaceChildren(members.length ? list('Reviewed customers', members) : empty('No customers matched on this page.'),
          data.expiresAt ? sub('Review expires ', date(data.expiresAt, true)) : sub(''), approvalSlot);
        confirmation.addEventListener('change', () => { enqueue.disabled = !confirmation.checked; });
        approval.addEventListener('submit', async event => {
          event.preventDefault();
          if (loading || !confirmation.checked || review !== data || !data.eligibleCount) return;
          if (Number.isFinite(data.expiresAt) && data.expiresAt <= Date.now()) {
            review = null;
            approvalSlot.replaceChildren(actions(reviewPage(), next));
            setMessage(feedback, 'This review expired. Review this page again before queueing.', true);
            return;
          }
          loading = true;
          confirmation.disabled = enqueue.disabled = channel.disabled = run.disabled = true;
          if (next) next.disabled = true;
          setMessage(feedback, 'Rechecking permission and queueing approved messages…');
          try {
            const result = await fetchData(path + '/queue', { method: 'POST', body: { reviewId: data.reviewId, confirmed: true } });
            if (!current() || !wrapper.isConnected) return;
            const counts = [result?.queued, result?.alreadyQueued, result?.held];
            if (!counts.every(count => Number.isSafeInteger(count) && count >= 0)
              || counts.reduce((total, count) => total + count, 0) !== data.eligibleCount) {
              throw new Error('Incomplete queue acknowledgment');
            }
            review = null;
            preview.replaceChildren(actions(reviewPage(), next));
            setMessage(feedback, `${formatCount(result.queued)} queued · ${formatCount(result.alreadyQueued)} already queued · ${formatCount(result.held)} held`);
          } catch (error) {
            if (current() && wrapper.isConnected && !refreshFeatureAfterError(error)) {
              if (error.code === 'review_expired') {
                review = null;
                approvalSlot.replaceChildren(actions(reviewPage(), next));
                setMessage(feedback, error.message, true);
              } else {
                enqueue.textContent = 'Retry queueing approved messages';
                setMessage(feedback, 'The queue outcome could not be confirmed. Retry to check it without queueing duplicates.', true);
              }
            }
          } finally {
            loading = false;
            confirmation.disabled = channel.disabled = false;
            enqueue.disabled = !confirmation.checked;
            run.disabled = !channel.value;
            if (next) next.disabled = false;
          }
        });
      }

      wrapper.addEventListener('toggle', readChannels);
      channel.addEventListener('change', () => {
        review = null;
        run.disabled = !channel.value;
        preview.replaceChildren();
        setMessage(feedback);
      });
      return wrapper;
    }

    function messages({ occasions, channels }) {
      const channelLabels = new Map(channels.map(item => [item.id, item.label]));
      const choices = occasions.filter(item => item.channels.some(id => channelLabels.has(id)));
      if (!choices.length) {
        content.replaceChildren(card(heading('Message templates', 'Preview copy for customer occasions.'),
          empty('There are no enabled occasions with an enabled channel.'),
          link('Open Customer settings', '#settings/crm')));
        return;
      }

      const occasion = select('occasion', choices.map(item => [item.id, item.label]));
      const channel = el('select', { name: 'channel' });
      const occasionNote = sub();
      const subject = el('input', { name: 'subject', maxlength: 150, autocomplete: 'off' });
      const subjectField = field('Subject override (optional)', subject);
      const body = el('textarea', { name: 'body', maxlength: 6000, rows: 6 });
      const submit = el('button', { class: 'btn', type: 'submit' }, 'Update preview');
      const reset = button('Use default template', resetOverrides, { class: 'btn soft', disabled: true });
      const feedback = message();
      const output = el('div', { class: 'crm-stack' });
      const form = el('form', { class: 'crm-form crm-message-controls' },
        field('Occasion', occasion), occasionNote, field('Channel', channel),
        sub('Leave the override fields blank to use the template.'), subjectField,
        field('Message override (optional)', body), actions(submit, reset));
      content.replaceChildren(el('div', { class: 'crm-columns crm-message-workspace' },
        card(heading('Message templates', 'Review the copy a customer would see.'), form),
        card(heading('Message preview', 'Previewing does not send a message.'), feedback, output)));

      const pictures = [
        '/admin/crm-media/mark.png',
        '/admin/crm-media/brazil-fazenda-bom-jesus-natural-3.jpg',
        '/admin/crm-media/house-blend.jpg',
        '/admin/crm-media/roastery.jpg',
        '/admin/crm-media/brew-v60.jpg',
      ];
      const imageData = new Map();
      const overrides = new Map();
      const selectionKey = () => JSON.stringify([occasion.value, channel.value]);
      let pending;
      controller.signal.addEventListener('abort', () => pending?.abort(), { once: true });

      function clearPreview() {
        pending?.abort();
        pending = undefined;
        submit.disabled = false;
        output.replaceChildren();
      }

      async function previewImage(path, signal) {
        if (imageData.has(path)) return imageData.get(path);
        try {
          const response = await fetch(path, {
            signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
            credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
          });
          const type = path.endsWith('.png') ? 'image/png' : 'image/jpeg';
          if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== type ||
              Number(response.headers.get('content-length')) > 128 * 1024) return '';
          const bytes = await response.blob();
          if (!bytes.size || bytes.size > 128 * 1024 || signal.aborted) return '';
          const data = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.addEventListener('load', () => resolve(reader.result), { once: true });
            reader.addEventListener('error', reject, { once: true });
            reader.readAsDataURL(bytes);
          });
          imageData.set(path, data);
          return data;
        } catch { return ''; }
      }

      async function emailFrame(markup, signal) {
        // Parse in an inert template, retaining the email's presentation. Navigation and
        // resources other than the site's approved static pictures are disabled in the frame.
        const template = el('template');
        template.innerHTML = markup;
        for (const node of template.content.querySelectorAll('script, iframe, frame, object, embed, link, base, meta, form, svg, math')) node.remove();
        for (const node of template.content.querySelectorAll('[href], [srcset]')) {
          node.removeAttribute('href');
          node.removeAttribute('srcset');
        }
        await Promise.all([...template.content.querySelectorAll('img[src]')].map(async image => {
          let url;
          try { url = new URL(image.getAttribute('src'), location.origin); } catch { /* Invalid preview source. */ }
          const crmPicture = url?.origin === (document.documentElement.dataset.adminOrigin || 'https://admin.staffstrangerscoffee.com') && url.pathname.startsWith('/admin/crm-media/');
          const data = (crmPicture || url?.origin === location.origin) && pictures.includes(url.pathname)
            ? await previewImage(url.pathname, signal) : '';
          if (data) image.src = data;
          else image.removeAttribute('src');
        }));
        const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
        const frame = el('iframe', { class: 'crm-preview-frame', title: 'Email preview', sandbox: true, referrerpolicy: 'no-referrer' });
        frame.srcdoc = `<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width, initial-scale=1">${template.innerHTML}</html>`;
        return frame;
      }

      async function showPreview(result, signal) {
        const plain = el('pre', { class: 'crm-preview-text' }, typeof result.text === 'string' ? result.text.slice(0, 12000) : '');
        const formatted = channel.value === 'email' && typeof result.html === 'string' && result.html.length <= 128 * 1024
          ? await emailFrame(result.html, signal) : null;
        if (!current() || signal.aborted) return;
        output.replaceChildren(...kids(
          result.subject ? el('p', {}, el('strong', {}, 'Subject'), ' · ', String(result.subject).slice(0, 150)) : null,
          formatted, formatted ? el('details', { class: 'crm-history' }, el('summary', {}, 'Plain-text preview'), plain) : plain));
      }

      async function readPreview(values) {
        clearPreview();
        const { signal } = pending = new AbortController();
        submit.disabled = true;
        setMessage(feedback, 'Preparing preview…');
        const selection = { occasion: occasion.value, channel: channel.value };
        try {
          const result = values
            ? await fetchData('/messages/preview', { method: 'POST', body: { ...selection, ...values }, signal })
            : await fetchData('/messages/preview?' + new URLSearchParams(selection), { signal });
          if (!current() || signal.aborted) return;
          await showPreview(result, signal);
          if (!current() || signal.aborted) return;
          setMessage(feedback, 'Preview ready.');
        } catch (error) {
          if (current() && !signal.aborted && !refreshFeatureAfterError(error)) {
            setMessage(feedback, error.message || 'Couldn’t load the preview. Try again.', true);
          }
        } finally {
          if (!signal.aborted) {
            pending = undefined;
            submit.disabled = false;
          }
        }
      }

      function overrideValues() {
        const values = {};
        if (channel.value === 'email' && subject.value.trim()) values.subject = subject.value.trim();
        if (body.value.trim()) values.body = body.value.trim();
        return Object.keys(values).length ? values : undefined;
      }

      function selectChannel() {
        const draft = overrides.get(selectionKey());
        subject.value = draft?.subject || '';
        body.value = draft?.body || '';
        reset.disabled = !draft;
        subjectField.hidden = channel.value !== 'email';
        readPreview(overrideValues());
      }

      function resetOverrides() {
        overrides.delete(selectionKey());
        selectChannel();
        body.focus();
      }

      function selectOccasion() {
        const item = choices.find(choice => choice.id === occasion.value);
        const previous = channel.value;
        const allowed = item.channels.filter(id => channelLabels.has(id));
        channel.replaceChildren(...allowed.map(id => option(id, channelLabels.get(id))));
        if (allowed.includes(previous)) channel.value = previous;
        occasionNote.textContent = [item.description, item.marketing ? 'Marketing permission is required.' : ''].filter(Boolean).join(' ');
        selectChannel();
      }

      occasion.addEventListener('change', selectOccasion);
      channel.addEventListener('change', selectChannel);
      form.addEventListener('input', event => {
        if (event.target !== subject && event.target !== body) return;
        const draft = { subject: subject.value, body: body.value };
        if (draft.subject || draft.body) overrides.set(selectionKey(), draft);
        else overrides.delete(selectionKey());
        reset.disabled = !overrides.has(selectionKey());
        clearPreview();
        setMessage(feedback, 'Update the preview to see your edits.');
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (pending) return;
        readPreview(overrideValues());
      });
      selectOccasion();
    }

    function customerDelivery(customer, panel) {
      const path = `/delivery/contacts/${encodeURIComponent(customer.id)}`;
      const retryable = new Set(['blocked', 'failed', 'paused', 'retry']);
      const cancellable = new Set(['queued', ...retryable]);
      const feedback = message();
      const view = el('div', { class: 'crm-stack' });
      const editor = el('div', { class: 'crm-stack' });
      const refresh = button('Refresh delivery', () => { void read(); });
      const isCurrent = () => current() && enabled('messages') && enabled(`sources.${customer.source}`);
      const isActive = () => isCurrent() && panel.isConnected;
      const refreshFeaturesIfVisible = error => isActive() && refreshFeatureAfterError(error);
      let contact, destinations = [], outbox = [], channels = [], occasions = [], cursor;
      let available = false, loading = false, saving = false, stale = false, editTrigger;
      const editorOpen = () => editor.childElementCount > 0;
      const syncActions = () => {
        refresh.disabled = loading || saving || editorOpen();
        for (const control of view.querySelectorAll('button')) {
          if (!editor.contains(control)) control.disabled = refresh.disabled || stale;
        }
      };
      const eligible = () => available && contact?.mode === 'live' && contact.current === true && !contact.held
        && String(contact.status).toLowerCase() === 'active';
      const channelName = channel => channels.find(item => item.id === channel)?.label || label(channel);
      const occasionName = occasion => occasions.find(item => item.id === occasion)?.label || label(occasion);
      const destinationFor = channel => destinations.find(item => item.channel === channel && item.verifiedAt && item.destination);
      const canDeliver = (channelId, occasion) => {
        const channel = channels.find(item => item.id === channelId), destination = destinationFor(channelId);
        return destination && supportsDelivery(channel, occasion.id) && occasion.channels.includes(channelId)
          && (!occasion.marketing || (!destination.marketingOptOut && destination.scopes?.includes(occasion.id)));
      };
      const key = () => crypto.randomUUID();
      const channelField = (items, selected) => select('channel', [['', 'Choose a channel'], ...items.map(item => [item.id, item.label])], selected || '');
      const evidenceField = () => el('input', { required: true, minlength: 8, maxlength: 500, autocomplete: 'off' });
      const confirmField = text => {
        const input = el('input', { type: 'checkbox', required: true });
        return { input, label: el('label', { class: 'checkrow' }, input, el('span', {}, text)) };
      };
      const actionForm = (title, children, done, send) => {
        const note = message();
        const submit = el('button', { class: 'btn', type: 'submit' }, title);
        const cancel = button('Close', () => {
          editor.replaceChildren();
          syncActions();
          if (editTrigger?.isConnected) editTrigger.focus();
        });
        const form = el('form', { class: 'crm-form' }, ...children, actions(submit, cancel), note);
        form.addEventListener('input', () => { cancel.textContent = 'Discard and close'; });
        form.addEventListener('submit', async event => {
          event.preventDefault();
          if (!isActive() || saving || loading || !form.reportValidity()) return;
          saving = true;
          const controls = [...form.elements].filter(control => !control.disabled);
          // Collect the payload before disabling fields because queue approval checks the form values.
          let request;
          try { request = send(); }
          catch (error) { request = Promise.reject(error); }
          for (const control of controls) control.disabled = true;
          setMessage(note, 'Saving…');
          try {
            await request;
            if (!isCurrent()) return;
            editor.replaceChildren();
            await read(false, done);
          } catch (error) {
            if (isCurrent() && !refreshFeaturesIfVisible(error)) setMessage(note, error.message || 'Couldn’t save this change. Try again.', true);
          } finally {
            saving = false;
            for (const control of controls) control.disabled = false;
            syncActions();
            if (isActive() && !editorOpen() && document.activeElement === document.body) refresh.focus({ preventScroll: true });
          }
        });
        return { form, submit };
      };
      const showEditor = form => {
        if (saving || loading || stale || editorOpen()) return;
        editTrigger = document.activeElement;
        editor.replaceChildren(form);
        syncActions();
        form.querySelector('input, select, button')?.focus();
      };
      const post = (action, body) => fetchData(`${path}/${action}`, { method: 'POST', body });

      function verify(channelId) {
        const choices = channels.filter(channel => channel.enabled);
        const channel = channelField(choices, channelId);
        const destination = el('input', { required: true, maxlength: 320, autocomplete: 'off', spellcheck: 'false' });
        const evidence = evidenceField();
        const checked = confirmField('I checked that this destination belongs to this contact.');
        const setInput = () => {
          const sourceEmail = channel.value === 'email' ? customer.email : '';
          destination.value = sourceEmail || destinationFor(channel.value)?.destination || '';
          destination.type = channel.value === 'email' ? 'email' : channel.value === 'push' ? 'text' : 'tel';
        };
        channel.required = true;
        channel.addEventListener('change', setInput);
        setInput();
        const { form } = actionForm('Verify destination', [field('Channel', channel), field('Email address, telephone or Push destination', destination),
          field('Verification evidence', evidence), checked.label], 'Destination verified.', () => {
          if (!eligible() || !checked.input.checked) throw new Error('Review this contact before verifying a destination.');
          return post('verify', { channel: channel.value, destination: destination.value.trim(), evidence: evidence.value.trim(), confirmed: true });
        });
        showEditor(form);
      }

      function consent(channelId, granted) {
        const choices = granted ? channels.filter(item => item.enabled && destinationFor(item.id))
          : destinations.filter(item => item.scopes?.length).map(item => ({ id: item.channel, label: channelName(item.channel) }));
        const channel = channelField(choices, channelId);
        const occasion = select('occasion', [['', 'Choose marketing occasion']]);
        const evidence = evidenceField();
        const checked = confirmField(granted ? 'I verified that the customer gave permission for this occasion and channel.'
          : 'I verified that the customer withdrew permission for this occasion and channel.');
        channel.required = occasion.required = true;
        const setOccasions = () => {
          const destination = destinationFor(channel.value);
          const permitted = granted && destination && !destination.marketingOptOut
            ? occasions.filter(item => item.marketing && item.channels.includes(channel.value)).map(item => item.id) : [];
          const ids = granted ? permitted : destination?.scopes || [];
          occasion.replaceChildren(option('', 'Choose marketing occasion'), ...ids.map(id => option(id, occasionName(id))));
        };
        channel.addEventListener('change', setOccasions);
        setOccasions();
        const title = granted ? 'Record consent' : 'Withdraw consent';
        const { form } = actionForm(title, [field('Channel', channel), field('Occasion', occasion), field('Consent evidence', evidence), checked.label],
          granted ? 'Consent recorded.' : 'Consent withdrawn.', () => {
            if (!checked.input.checked || !destinationFor(channel.value) || granted && !eligible()) {
              throw new Error('Review the customer’s permission before saving.');
            }
            return post('consent', { channel: channel.value, occasion: occasion.value, granted, evidence: evidence.value.trim(), confirmed: true });
          });
        showEditor(form);
      }

      function queue() {
        const isQueueChannel = item => occasions.some(occasion => canDeliver(item.id, occasion));
        const channel = channelField(channels.filter(isQueueChannel));
        const occasion = select('occasion', [['', 'Choose message occasion']]);
        channel.required = occasion.required = true;
        const reason = evidenceField();
        const reasonField = field('Reason for this service message', reason);
        const preview = el('div', { class: 'crm-stack' });
        const destinationNote = sub();
        const note = message();
        const checked = confirmField('I reviewed the approved message and its destination.');
        let review, requestKey, previewRevision = 0;
        const reviewIt = button('Review message', async () => {
          if (!isActive() || saving || !eligible() || !channel.value || !occasion.value) return;
          const revision = ++previewRevision;
          const values = { channel: channel.value, occasion: occasion.value };
          review = undefined;
          checked.input.checked = false;
          checked.label.hidden = true;
          preview.replaceChildren();
          syncSubmit();
          reviewIt.disabled = true;
          setMessage(note, 'Preparing this customer’s message…');
          try {
            const data = await fetchData(`${path}/preview?${new URLSearchParams(values)}`);
            if (!isCurrent() || !editor.contains(form) || revision !== previewRevision) return;
            if (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 12000
              || typeof data.reviewToken !== 'string' || !data.reviewToken.trim() || data.reviewToken.length > 1200
              || typeof data.destination !== 'string' || !data.destination.trim() || data.destination.length > 320) {
              throw new Error('The complete message and verified destination are unavailable. Review them again.');
            }
            destinationNote.textContent = `Verified destination · ${data.destination}`;
            preview.replaceChildren(el('strong', {}, 'Customer message preview'),
              data.subject ? sub('Subject · ', String(data.subject).slice(0, 150)) : '',
              el('pre', { class: 'crm-preview-text', tabindex: '0' }, data.text));
            requestKey ||= key();
            review = { ...values, requestKey, reviewToken: data.reviewToken };
            checked.label.hidden = false;
            setMessage(note, 'Review this message and its verified destination before queueing.');
          } catch (error) {
            if (isCurrent() && editor.contains(form) && revision === previewRevision && !refreshFeaturesIfVisible(error)) {
              setMessage(note, error.message || 'Couldn’t prepare the message.', true);
            }
          } finally {
            if (revision === previewRevision) reviewIt.disabled = false;
          }
        });
        const { form, submit } = actionForm('Queue message', [field('Channel', channel), field('Message occasion', occasion),
          destinationNote, reasonField, actions(reviewIt), note, preview, checked.label], 'Message queued.', () => {
          const chosen = occasions.find(item => item.id === occasion.value);
          if (!eligible() || !checked.input.checked || !review || review.channel !== channel.value || review.occasion !== occasion.value
            || !chosen || !canDeliver(channel.value, chosen)) {
            throw new Error('Review this approved message and its verified destination before queueing.');
          }
          const data = { ...review, reviewed: true };
          if (!chosen.marketing) data.serviceReason = reason.value.trim();
          return post('queue', data);
        });
        const syncSubmit = () => { submit.disabled = !review || !checked.input.checked; };
        function updateReview() {
          previewRevision += 1;
          review = undefined;
          requestKey = undefined;
          checked.input.checked = false;
          checked.label.hidden = true;
          preview.replaceChildren();
          setMessage(note);
          const hasOption = Boolean(channel.value && occasion.value);
          reviewIt.disabled = !hasOption;
          reasonField.hidden = reason.disabled = !hasOption || occasions.find(item => item.id === occasion.value)?.marketing === true;
          destinationNote.textContent = destinationFor(channel.value) ? `Verified destination · ${destinationFor(channel.value).destination}` : '';
          syncSubmit();
        }
        function updateOccasions() {
          const matching = occasions.filter(item => canDeliver(channel.value, item));
          occasion.replaceChildren(option('', 'Choose message occasion'), ...matching.map(item => option(item.id, item.label)));
          updateReview();
        }
        channel.addEventListener('change', updateOccasions);
        occasion.addEventListener('change', updateReview);
        checked.input.addEventListener('change', syncSubmit);
        updateOccasions();
        showEditor(form);
      }

      function outboxAction(item, action) {
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(item.id)) return;
        const retrying = action === 'retry';
        const checked = confirmField(retrying ? 'I have reviewed the previously queued message and destination.' : 'I want to cancel this queued message.');
        const { form } = actionForm(retrying ? 'Confirm retry' : 'Confirm cancellation', [sub(item.subject || occasionName(item.occasion)), checked.label],
          retrying ? 'Message queued for retry.' : 'Message cancelled.', () => {
            if (!checked.input.checked || item.uncertain || retrying && !eligible()) {
              throw new Error('Review the message and confirm the change.');
            }
            return fetchData(`/delivery/outbox/${encodeURIComponent(item.id)}/${action}`, { method: 'POST', body: { confirmed: true } });
          });
        showEditor(form);
      }

      function render() {
        const inactive = !available ? 'Message delivery is turned off.' : contact?.mode !== 'live' ? 'Message delivery is available on live contacts.'
          : contact?.held ? 'This contact is on hold.' : !contact?.current ? 'Refresh the customer source before using message delivery.'
          : !eligible() ? 'Message delivery requires an active contact.' : '';
        const enabledChannels = channels.filter(item => item.enabled);
        const eligibleChannels = enabledChannels.filter(item => occasions.some(occasion => canDeliver(item.id, occasion)));
        const recipients = destinations.map(item => el('li', {}, el('div', { class: 'crm-row' },
          el('div', { class: 'crm-row-body' }, el('strong', {}, channelName(item.channel)), sub(item.destination),
            sub('Verified ', date(item.verifiedAt, true)), item.marketingOptOut ? sub('Marketing opted out') : null,
            item.scopes?.length ? sub('Consent · ', item.scopes.map(occasionName).join(', ')) : null)),
          actions(eligible() && enabledChannels.some(channel => channel.id === item.channel) ?
            button('Update destination', () => verify(item.channel), { class: 'btn soft sm', 'aria-label': `Update verified ${channelName(item.channel)} destination` }) : null,
            eligible() && !item.marketingOptOut && enabledChannels.some(channel => channel.id === item.channel)
              && occasions.some(occasion => occasion.marketing && occasion.channels.includes(item.channel))
              ? button('Record consent', () => consent(item.channel, true), { class: 'btn soft sm' }) : null,
            item.scopes?.length ? button('Withdraw consent', () => consent(item.channel, false), { class: 'btn soft sm' }) : null)));
        const sent = outbox.map(item => el('li', {}, el('div', { class: 'crm-row' }, el('div', { class: 'crm-row-body' },
          el('strong', { tabindex: '-1', 'data-outbox-id': item.id }, item.subject || occasionName(item.occasion)), sub(channelName(item.channel), ' · ', label(item.purpose), ' · ', date(item.createdAt, true)),
          item.sentAt ? sub('Sent ', date(item.sentAt, true)) : null, item.lastError ? sub(item.lastError) : null),
          badge(label(item.state), item.state === 'sent' ? 'ok' : ['failed', 'blocked', 'unknown'].includes(item.state) ? 'warn' : null)),
          actions(eligible() && occasions.some(occasion => occasion.id === item.occasion && canDeliver(item.channel, occasion))
            && retryable.has(item.state) && !item.uncertain && item.canRetry !== false
            ? button('Retry', () => outboxAction(item, 'retry'), { class: 'btn soft sm' }) : null,
          cancellable.has(item.state) && !item.uncertain && item.canCancel !== false
            ? button('Cancel', () => outboxAction(item, 'cancel'), { class: 'btn soft danger sm' }) : null)));
        view.replaceChildren(...kids(inactive ? el('p', { class: 'crm-notice', 'data-tone': 'warn' }, inactive) : null,
          el('div', { class: 'crm-stack' }, el('h3', {}, 'Verified destinations'),
            recipients.length ? el('ul', { class: 'crm-list', 'aria-label': 'Verified destinations' }, ...recipients) : empty('No verified destinations.'),
            eligible() ? actions(enabledChannels.length ? button('Verify a destination', () => verify()) : null,
              eligibleChannels.length ? button('Review and queue', queue, { class: 'btn' }) : null) : null,
            eligible() && !eligibleChannels.length ? sub('Queueing requires an enabled, configured channel and a verified destination.') : null),
          editor,
          el('div', { class: 'crm-stack' }, el('h3', { tabindex: '-1', 'data-outbox-heading': true }, 'Outbox'),
            sent.length ? el('ul', { class: 'crm-list', 'aria-label': 'Customer outbox' }, ...sent) : empty('There are no messages in this outbox.'),
            cursor ? actions(button('Load earlier messages', event => { void read(true, '', event.currentTarget); }, { 'data-outbox-page': true })) : null)));
      }

      async function read(append = false, success = '', pageControl) {
        if (!isCurrent() || (!panel.isConnected && !success) || loading || editorOpen() || append && (!cursor || stale)) return;
        let appendFocus;
        loading = true;
        syncActions();
        view.setAttribute('aria-busy', 'true');
        setMessage(feedback, append ? 'Loading earlier messages…' : 'Refreshing message delivery…');
        try {
          const query = append ? `?${new URLSearchParams({ cursor })}` : '';
          const [snapshot, capabilities, catalogue] = await Promise.all([fetchData(path + query),
            append ? null : fetchData('/delivery/capabilities'), append ? null : fetchData('/messages')]);
          if (!isCurrent()) return;
          if (!snapshot?.contact || !Array.isArray(snapshot.destinations) || !Array.isArray(snapshot.outbox)) {
            throw new Error('The delivery information is unavailable.');
          }
          if (!append) {
            if (typeof capabilities?.enabled !== 'boolean' || !Array.isArray(capabilities.channels) || !Array.isArray(catalogue?.occasions)) {
              throw new Error('Message delivery settings are unavailable.');
            }
            channels = capabilities.channels;
            occasions = catalogue.occasions;
            available = capabilities.enabled;
            stale = false;
          }
          contact = snapshot.contact;
          destinations = snapshot.destinations;
          const existingIds = new Set(outbox.map(item => item.id));
          const newlyLoaded = append ? snapshot.outbox.find(item => !existingIds.has(item.id)) : null;
          outbox = append ? [...new Map([...outbox, ...snapshot.outbox].map(item => [item.id, item])).values()] : snapshot.outbox;
          cursor = snapshot.nextCursor;
          render();
          if (panel.isConnected && pageControl && (document.activeElement === pageControl || document.activeElement === document.body)) {
            appendFocus = newlyLoaded
              ? view.querySelector(`[data-outbox-id="${CSS.escape(newlyLoaded.id)}"]`)
              : (view.querySelector('[data-outbox-page]') || view.querySelector('[data-outbox-heading]'));
          }
          setMessage(feedback, append ? (newlyLoaded ? 'Earlier messages loaded.' : 'No additional messages on this page.') : success);
        } catch (error) {
          if (isCurrent() && !refreshFeaturesIfVisible(error)) {
            if (!append) stale = true;
            if (pageControl && document.activeElement === document.body) appendFocus = pageControl;
            const detail = success ? `${success} Refresh delivery to check the current state.`
              : contact && !append ? 'Couldn’t refresh delivery. The last loaded information is shown. Refresh delivery to try again.'
              : error.message || 'Couldn’t load delivery information.';
            setMessage(feedback, detail, true);
          }
        } finally {
          loading = false;
          syncActions();
          view.removeAttribute('aria-busy');
          if (isActive()) appendFocus?.focus();
        }
      }

      panel.append(heading('Message delivery', 'Verify how to contact this customer, review messages and check the outbox.', refresh), feedback, view);
      queueMicrotask(() => {
        if (!current()) return;
        if (panel.isConnected) {
          void read();
          return;
        }
        // Account history attaches this panel only when staff open the History tab.
        const observer = new IntersectionObserver(entries => {
          if (!entries.some(entry => entry.isIntersecting)) return;
          observer.disconnect();
          void read();
        });
        observer.observe(panel);
        controller.signal.addEventListener('abort', () => observer.disconnect(), { once: true });
      });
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
          if (current() && !refreshFeatureAfterError(error)) setMessage(feedback, error.message || 'Couldn’t sync sources. Try again.', true);
        } finally { sync.disabled = false; }
      }, { class: 'btn' });

      function showSources(sources) {
        const rows = sources.filter(source => enabled(`sources.${source.id}`)).map(source => card(
          heading(source.label, null, badge(...(stateInfo[source.state] || ['Unknown', 'warn']))),
          stats(stat('Profiles', formatCount(source.count)), stat('Last sync', date(source.lastSyncAt, true)),
            stat('Environment', source.mode === 'preview' ? 'Preview' : 'Live')),
          source.detail ? sub(source.detail) : null));
        statuses.replaceChildren(...(rows.length ? rows : [card(empty('No customer sources are active.'))]));
      }
      content.replaceChildren(
        el('header', { class: 'crm-panel-head' }, el('h2', {}, 'Customer sources'),
          enabled('sources.consumer') || enabled('sources.wholesale') ? sync : null),
        feedback, statuses,
        card(heading('Customer identity', null), sub('Profiles are identified by their source account. A matching email address by itself does not join consumer and wholesale records.')));
      showSources(data.sources);
    }

    async function intelligence() {
      content.replaceChildren(skeleton({rows:4,label:'Loading customer intelligence…'}));
      try {
        await window.SCAdminAssets.load('crm-intelligence');
        if (!current()) return;
        window.AdminCrmIntelligence({content,tools,fetchData,current,enabled,refreshFeatureAfterError,icon,
          profileUrl,link,button,formatMoney,formatCount,sub,card,date,badge,arrow,normalLinkClick,
          previous:intelligenceReturn, remember: state => { intelligenceReturn=state; }});
        intelligenceReturn = undefined;
      } catch {
        if (current()) content.replaceChildren(card(sub('Couldn’t open customer intelligence.'),button('Try again', intelligence)));
      }
    }

    function showSection(notice) {
      if (section === 'settings') return settings(notice);
      if (section === 'intelligence') return intelligence();
      if (section === 'today') return load('/overview', today, 'Today');
      if (section === 'customers') return route.customerId ? load(`/customers/${encodeURIComponent(route.customerId)}`, profile) : customers();
      if (section === 'segments') return load('/segments', segments);
      if (section === 'drafts') return load('/drafts', campaignDrafts);
      if (section === 'messages') return load('/messages', messages);
      if (section === 'activity') return load('/activity', activity);
      if (section === 'followups') return load(followupPath({category:followupQueueCategory(),status:route.status},Number(route.queuePage||1)-1), followups);
      if (section === 'health') return load('/health', health);
    }
    void readFeatures();
    return () => {
      controller.abort();
      if (menu.open) menu.close();
    };
  }

  window.AdminCrm = Object.freeze({ mount, clearDirectoryReturn: () => { directoryReturn = followupReturn = intelligenceReturn = undefined; } });
})();
