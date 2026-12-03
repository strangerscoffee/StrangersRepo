// Wholesale coffee and order tools for the selected CRM account.
(() => {
  'use strict';
  const weight = grams => `${(grams / 1000).toLocaleString('en-GB', {maximumFractionDigits: 2})} kg`;
  const bags = count => `${count} ${count === 1 ? 'bag' : 'bags'}`;
  const orders = count => `${count} ${count === 1 ? 'order' : 'orders'}`;
  const pack = size => size === 'kilo' ? '1 kg' : size === 'half' ? '500 g' : '250 g';
  const weekDate = new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',timeZone:'Europe/London'});
  const chartWeight = new Intl.NumberFormat('en-GB',{maximumFractionDigits:2});
  const compactWeight = new Intl.NumberFormat('en-GB',{notation:'compact',maximumFractionDigits:1});

  function render(ui) {
    const {state, branch, has, signal, accountRequest, el, block, row, rows, note, badge, action,
      field, input, select, money, dayLabel, locationName, editor} = ui;
    const fragment = document.createDocumentFragment();
    const panels = new Map();
    const addPanel = (key, title) => {
      const body = el('div',{}), tools = el('div',{class:'ac-row-actions'});
      const root = block(title, body, tools);
      root.dataset.coffeePanel = key;
      panels.set(key,{root,body,tools});
      fragment.append(root);
      return body;
    };
    if (has('tab')) addPanel('tab','Open wholesale tab');
    if (has('rules')) addPanel('rules','Ordering rules');
    if (has('buying')) addPanel('buying','Buying patterns');
    if (has('prices') || has('rules')) addPanel('range','Coffee range');
    const active = panel => !signal.aborted && panel?.root.isConnected;
    const spinner = label => window.SC.skeleton({label});
    const request = (path, method, body) => accountRequest('/coffee' + path,{method,body,signal});
    const orderLocation = order => order.branch ? locationName(order.branch) : 'Location unconfirmed';
    function issue(panel, error, retry) {
      panel.body.replaceChildren(el('p',{class:'ac-error',role:'alert'},error.message || 'Could not load this information.'), action('Try again',retry));
    }

    function editRules(rules) {
      const minimum = input('on','checkbox',{checked:rules.noMinimumOrder});
      const hidePrices = input('on','checkbox',{checked:rules.hidePrices});
      editor('Edit ordering rules',[
        field('Exempt from the standard minimum order',minimum),
        field('Hide prices on the business’s ordering site',hidePrices),
      ],() => request('/rules','PUT',{revision:rules.revision,noMinimumOrder:minimum.checked,hidePrices:hidePrices.checked}),{
        hint:'These settings apply to every location. Admin still sees prices. Automatic invoicing skips businesses with hidden prices.',
      });
    }

    function showRules(rules) {
      const panel = panels.get('rules');
      if (!rules || !active(panel)) return;
      panel.tools.replaceChildren(action('Edit ordering rules',() => editRules(rules)));
      panel.body.replaceChildren(rows(
        row('Minimum order',rules.noMinimumOrder || !rules.minimumGrams ? 'No minimum' : weight(rules.minimumGrams) + ' · Standard minimum'),
        row('Customer prices',rules.hidePrices ? 'Hidden when ordering' : 'Shown when ordering'),
      ));
    }

    function managePrivateLabels(labels) {
      const available = [...labels].sort((a,b) => Number(b.assigned) - Number(a.assigned) || a.title.localeCompare(b.title));
      const chosen = select(available.map(p => [p.id,p.title + (p.active ? '' : ' (inactive)')]));
      const assign = input('on','checkbox');
      const setAssignment = () => {assign.checked = available.find(p => p.id === chosen.value).assigned;};
      chosen.onchange = setAssignment;
      setAssignment();
      editor('Manage private-label coffees',[field('Coffee',chosen),field('Assign to this business',assign)],() => {
        const selected = available.find(p => p.id === chosen.value);
        return request('/private-label','PUT',{productId:selected.id,revision:selected.revision,assigned:assign.checked});
      },{hint:'This assignment applies across the business. Other customer assignments stay as they are.'});
    }

    let rangeExpanded = false;
    function showRange(rules) {
      const panel = panels.get('range');
      if (!panel || signal.aborted) return;
      panel.root.classList.add('ac-coffee-range');
      const labels = rules?.privateLabels ?? [];
      const range = has('prices') ? state.wholesale.coffees : [];
      const listed = new Set(range.map(p => p.id));
      const priceRow = p => row(p.name,p.packs.map(s => `${pack(s)} ${money(p.prices[s])}`).join(' · '),
        p.privateLabel ? badge('Private label','teal') : null);
      const privateRows = range.filter(p => p.privateLabel).map(priceRow);
      for (const coffee of labels) if (coffee.assigned && !listed.has(coffee.id)) {
        privateRows.push(row(coffee.title,coffee.active ? '' : 'Inactive',badge('Private label','teal')));
      }
      panel.tools.replaceChildren(...(labels.length ? [action('Manage private labels',() => managePrivateLabels(labels))] : []));
      const standardRows = range.filter(p => !p.privateLabel).map(priceRow);
      const preview = rows(...privateRows,...(rangeExpanded ? standardRows : standardRows.slice(0,5)));
      preview.id = 'crm-customer-coffee-range';
      panel.body.replaceChildren(privateRows.length || standardRows.length ? preview :
        note(has('prices') ? 'No coffees are available to this business.' : 'No private-label coffees are assigned.'));
      if (standardRows.length > 5) {
        const additional = standardRows.slice(5);
        const more = `Show ${additional.length} more coffees`;
        const toggle = action(rangeExpanded ? 'Show fewer coffees' : more,() => {
          rangeExpanded = !rangeExpanded;
          if (rangeExpanded) preview.append(...additional);
          else additional.forEach(item => item.remove());
          toggle.setAttribute('aria-expanded',String(rangeExpanded));
          toggle.textContent = rangeExpanded ? 'Show fewer coffees' : more;
        });
        toggle.setAttribute('aria-expanded',String(rangeExpanded));
        toggle.setAttribute('aria-controls',preview.id);
        panel.body.append(el('div',{class:'ac-row-actions'},toggle));
      }
    }

    function editAutomaticTab(tab) {
      const automatic = input('on','checkbox',{checked:tab.automatic});
      editor('Automatic tabs',[field('Put new orders on the tab automatically',automatic)],
        () => request('/tab','PUT',{revision:tab.revision,autoTab:automatic.checked}),{hint:'Existing orders stay as they are.'});
    }

    function clearOrders(tab) {
      const preview = el('div',{class:'ac-review ac-tab-preview',role:'status'});
      const checks = tab.orders.map(order => {
        const box = input(order.id,'checkbox',{'aria-label':'Select ' + order.reference + ' (' + order.id + ')'});
        const detail = [orderLocation(order),dayLabel(order.at),order.status,order.counts ? weight(order.grams) : null].filter(Boolean).join(' · ');
        return { order, box, label: el('label',{class:'ac-tab-pick'},box,el('span',{},el('strong',{},order.reference),el('small',{},detail))) };
      });
      const list = el('fieldset',{class:'ac-tab-picks'},el('legend',{},'Orders to clear'),...checks.map(item => item.label));
      const setAll = action('Select all',() => {
        if (dialog.querySelector('[type=submit]').disabled) return;
        for (const {box} of checks) box.checked = true;
        resetReview();
      });
      let approved = null;
      const dialog = editor('Review tab clearance',[setAll,list,preview],async button => {
        if (approved) return request('/tab-clear','POST',approved);
        const selected = checks.filter(item => item.box.checked).map(item => item.order);
        if (!selected.length) throw new Error('Select at least one order to clear.');
        const totals = selected.filter(o => o.counts).reduce((value,o) => ({grams:value.grams+o.grams,pence:value.pence+o.pence}),{grams:0,pence:0});
        approved = {orderIds:selected.map(o => o.id),seen:tab.orders.map(o => o.id),seenVersions:Object.fromEntries(tab.orders.map(o => [o.id,o.version]))};
        const remaining = tab.orders.length - selected.length;
        preview.replaceChildren(el('strong',{},`Clear ${orders(selected.length)} · ${weight(totals.grams)} · ${money(totals.pence)}`),
          note(remaining ? `${orders(remaining)} will stay on this business’s tab.` : 'No orders will stay on this business’s tab.'));
        button.textContent = 'Confirm clearing';
        return false;
      },{submit:'Review selection',hint:'Review the whole business tab, including orders that will stay on it.'});
      function resetReview() {
        approved = null;
        preview.replaceChildren();
        dialog.querySelector('[type=submit]').textContent = 'Review selection';
      }
      list.addEventListener('change',resetReview);
    }

    function showTab(tab) {
      const panel = panels.get('tab');
      if (!tab || !active(panel)) return;
      panel.tools.replaceChildren(...[action('Automatic tabs',() => editAutomaticTab(tab)),
        tab.orders.length ? action('Clear orders',() => clearOrders(tab),true) : null].filter(Boolean));
      const status = tab.oversize ? 'This tab has too many orders to review here.' : tab.orders.length ? `${weight(tab.grams)} · ${bags(tab.bags)} · ${money(tab.pence)}` : 'No orders on the tab.';
      const lastClear = tab.lastClear;
      const breakdown = tab.items?.length ? el('details',{class:'ac-tab-breakdown'},
        el('summary',{},'Coffee on this tab'),
        rows(...tab.items.map(item => row(item.title,[bags(item.bags),item.size,item.grind,item.decaf?'Decaf':null].filter(Boolean).join(' · '),
          item.grams ? badge(weight(item.grams)) : null)))) : null;
      panel.body.replaceChildren(...[row(status,'Whole account · ' + (tab.automatic ? 'Automatic tabs on' : 'Automatic tabs off'),
        tab.orders.length ? badge(tab.grams >= tab.threshold ? 'Ready to clear' : `${weight(tab.threshold - tab.grams)} to usual target`,tab.grams >= tab.threshold ? 'teal' : 'neutral') : null),
        tab.orders.length ? el('progress',{class:'ac-tab-progress',max:tab.threshold,value:Math.min(tab.grams,tab.threshold),
          'aria-label':'Progress towards ' + weight(tab.threshold), 'aria-valuetext':weight(tab.grams) + ' of ' + weight(tab.threshold)}) : null,
        tab.orders.length ? rows(...tab.orders.slice(0,3).map(order => row(order.reference,
          [orderLocation(order),dayLabel(order.at),order.status].filter(Boolean).join(' · '),order.counts ? badge(weight(order.grams)) : null))) : null,
        tab.orders.length > 3 ? note(`${orders(tab.orders.length)} on this tab. Open Clear orders to review the full list.`) : null,
        breakdown, lastClear ? row('Last cleared', [dayLabel(lastClear.at),lastClear.by].filter(Boolean).join(' · '),
          badge(orders(lastClear.orders) + ' · ' + weight(lastClear.grams))) : null].filter(Boolean));
    }

    const periods = [['30','Last 30 days'],['56','Last 8 weeks'],['90','Last 90 days'],['365','Last 365 days']];
    const period = select(periods,'56');
    const buyingPanel = panels.get('buying');
    if (buyingPanel) buyingPanel.tools.append(field('Buying period',period));
    let buyingRead = 0;
    const buyingQuery = () => '?' + new URLSearchParams({branch,days:period.value});
    function weeklyTrend(weeks) {
      const peak = Math.max(1,...weeks.map(week => week.grams));
      const bars = weeks.map(week => {
        const kg = week.grams / 1000;
        const value = (kg >= 100 ? compactWeight : chartWeight).format(kg);
        const range = `${dayLabel(week.from)} to ${dayLabel(week.to)} · ${kg.toLocaleString('en-GB',{maximumFractionDigits:3})} kg`;
        const mark = el('span',{class:'ac-buying-trend-mark', 'data-empty':String(week.grams === 0)});
        mark.style.setProperty('--ac-week-share',String(week.grams / peak));
        const start = weekDate.format(new Date(week.from+'T12:00:00Z'));
        return el('li',{title:range},
          el('span',{class:'ac-buying-trend-description'},range),
          el('span',{class:'ac-buying-trend-height','aria-hidden':'true'},el('span',{},value),mark),
          el('time',{class:'ac-buying-trend-date',dateTime:week.from,'aria-hidden':'true'},start));
      });
      return el('figure',{class:'ac-buying-trend'},
        el('figcaption',{},el('strong',{},'Weekly volume'),el('span',{},'kg')),
        el('ol',{class:'ac-buying-trend-bars',role:'list','aria-label':'Weekly fulfilled coffee volume'},...bars));
    }
    function showBuying(buying) {
      if (!buying || !active(buyingPanel)) return;
      const next = buying.nextWindow ? `${dayLabel(buying.nextWindow.from)} to ${dayLabel(buying.nextWindow.to)}` : 'More recent orders are needed for an estimate.';
      const metric = (label,value) => el('div',{},el('dt',{},label),el('dd',{},value));
      const detail = note(`${locationName(branch)} · ${dayLabel(buying.from)} to ${dayLabel(buying.to)} · Fulfilled orders by order date`);
      const coffeeMix = el('ul',{class:'ac-coffee-mix','aria-label':'Coffee mix by weight'},...buying.mix.slice(0,6).map(coffee => el('li',{},
        row(coffee.title,`${bags(coffee.bags)} · ${weight(coffee.grams)}`,badge(`${coffee.share}%`)),
        el('meter',{value:coffee.share,min:0,max:100,'aria-label':coffee.title + ' share by weight'}))));
      const recent = buying.lastOrderDaysAgo === 0 ? 'Today' : `${buying.lastOrderDaysAgo} ${buying.lastOrderDaysAgo === 1 ? 'day' : 'days'} ago`;
      const summary = buying.orders ? el('dl',{class:'ac-buying-metrics'},
        metric('Coffee ordered',weight(buying.grams)),metric('Fulfilled orders',String(buying.orders)),
        metric('Average order',weight(buying.grams / buying.orders)),metric('Bags ordered',String(buying.bags))) : null;
      buyingPanel.body.replaceChildren(...[detail,summary,buying.weekly ? weeklyTrend(buying.weekly) : null,buying.orders ? el('div',{},
        row('Last fulfilled order',`${dayLabel(buying.lastOrder)} · ${recent}`),
        row('Typical reorder gap',buying.typicalDays === null ? 'At least two order dates are needed.' : `${buying.typicalDays} ${buying.typicalDays === 1 ? 'day' : 'days'} across ${buying.intervals} ${buying.intervals === 1 ? 'interval' : 'intervals'}`),
        row('Estimated next order',next),el('h3',{},buying.mix.length > 6 ? 'Top coffees by weight' : 'Coffee mix by weight'),coffeeMix,
      ) : note('No fulfilled orders for this period and location.')].filter(Boolean));
    }
    async function loadBuying() {
      const current = ++buyingRead;
      buyingPanel.body.replaceChildren(spinner('Loading buying patterns…'));
      try {
        const {buying} = await request('/buying' + buyingQuery(),'GET');
        if (current === buyingRead) showBuying(buying);
      } catch (error) {if (current === buyingRead && active(buyingPanel)) issue(buyingPanel,error,loadBuying);}
    }
    period.onchange = loadBuying;

    async function load() {
      if (signal.aborted) return;
      const current = ++buyingRead;
      for (const [key,panel] of panels) if (key !== 'range' || !has('prices')) panel.body.replaceChildren(spinner('Loading ' + panel.root.querySelector('h2').textContent.toLowerCase() + '…'));
      try {
        const data = await request(buyingQuery(),'GET');
        if (signal.aborted) return;
        showTab(data.tab);
        showRules(data.rules);
        showRange(data.rules);
        if (current === buyingRead) showBuying(data.buying);
      } catch (error) {
        for (const [key,panel] of panels) if (active(panel) && (key !== 'buying' || current === buyingRead)) issue(panel,error,load);
      }
    }
    if (panels.has('range') && has('prices')) showRange(null);
    if (has('tab') || has('rules') || has('buying')) queueMicrotask(load);
    return fragment;
  }
  window.AdminCrmAccountCoffee = Object.freeze({render});
})();
