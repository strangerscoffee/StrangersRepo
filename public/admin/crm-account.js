// Admin account workspace. All reads and changes use the signed-in CRM request client.
(() => {
  'use strict';
  const { el, initials } = window.SC;
  const money = p => document.documentElement.hasAttribute('data-hide-figures') ? 'Hidden' : Number.isFinite(p) ? (p / 100).toLocaleString('en-GB', {style:'currency',currency:'GBP'}) : 'Unconfirmed';
  const dayLabel = d => d ? new Date(typeof d === 'number' ? d : d + 'T12:00:00Z').toLocaleDateString('en-GB', {day:'numeric',month:'short',year:'numeric',timeZone:'Europe/London'}) : 'No date';
  const day = (ms = Date.now()) => new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit'}).format(ms);
  const overviewKinds = ['task','equipment','onboarding','training'];
  const dueOrder = (a,b) => (a.due||'9999').localeCompare(b.due||'9999') || a.title.localeCompare(b.title);
  const pack = p => ({kilo:'1 kg',half:'500 g',quarter:'250 g'}[p] || p);
  const note = s => el('p',{class:'ac-note'},s);
  const badge = (s,tone='neutral') => el('span',{class:'ac-chip','data-tone':tone},s);
  const action = (s,fn,primary=false) => el('button',{type:'button',class:primary?'ac-button ac-primary':'ac-button',onclick:fn},s);
  const field = (s,control) => {
    control.setAttribute('aria-label',s);
    return el('label',{class:'ac-field'},el('span',{},s),control);
  };
  const input = (value='',type='text',attrs={}) => el('input',{type,value,...attrs});
  const area = (value='') => el('textarea',{rows:3,maxlength:1400,value});
  function select(options,value) {
    const e = el('select',{},...options.map(item => {
      const [id,label] = Array.isArray(item) ? item : [item,item];
      return el('option',{value:id},label);
    }));
    if (value != null) e.value=value;
    return e;
  }
  const block = (title,body,button) => el('section',{class:'ac-panel'},
    el('header',{class:'ac-panel-head'},el('h2',{},title),button),body);
  const row = (title,detail,end,description) => el('div',{class:'ac-row'},
    el('div',{class:'ac-row-text'},el('strong',{},title),detail ? el('small',{},detail) : null,description ? note(description) : null),end);
  const rows = (...items) => el('div',{class:'ac-rows'},...items);
  const metric = (title,value) => el('div',{},el('dt',{},title),el('dd',{},value));
  const contactAddress = email => /^[^@\s\u0000-\u001f\u007f]+@[^@\s\u0000-\u001f\u007f]+\.[^@\s\u0000-\u001f\u007f]+$/.test(email||'')
    ? el('a',{class:'ac-contact-email',href:'mailto:'+encodeURIComponent(email)},email.slice(0,email.indexOf('@')),el('wbr'),email.slice(email.indexOf('@')))
    : email || 'No email recorded';
  const names = {task:'Task',contact:'Contact',onboarding:'Onboarding',equipment:'Equipment',training:'Training',preferences:'Coffee preferences'};
  const stageNames = ['Enquiry','Sample sent','Tasting','Pricing agreed','First order'];
  const roles = ['Purchasing','Delivery','Billing','Manager'];
  function mount(host,{customer,data,accountRequest,signal,item,history=[],back,route={},financeOnly=false,onBranch,onAccountLocationChange,onAccountView,openCustomerTool}) {
    const tabNames={overview:'Overview',coffee:'Coffee & orders',billing:'Billing & delivery',people:data.features.includes('access')?'People & access':'People',
      onboarding:'Onboarding',service:'Service & training',preferences:'Coffee preferences',history:'History'};
    let state=data, tab=tabNames[route.tab] || 'Overview', branch='all', orderId=route.order, viewController, completedOpen=false;
    if (data.wholesale?.locations.some(l=>l.id===route.branch)) branch=route.branch;
    signal.addEventListener('abort',()=>viewController?.abort(),{once:true});
    const wholesale=!!state.wholesale;
    const editable=wholesale&&/^wholesale:[a-f0-9-]{36}$/.test(customer.id);
    const has = key => state.features.includes(key);
    const sections = () => [
      'Overview', (has('standing')||has('prices')||has('tab')||has('rules')||has('buying')) && 'Coffee & orders', has('billing') && 'Billing & delivery',
      has('people') && tabNames.people, has('onboarding') && 'Onboarding', has('service') && 'Service & training',
      has('preferences') && 'Coffee preferences', (history.length||has('shipping')||has('support')) && 'History',
    ].filter(Boolean);
    const company=()=>state.wholesale;
    const locs=()=>company()?.locations || [];
    const locationName=id=>id==='all'?'Whole account':locs().find(l=>l.id===id)?.name || 'Former location';
    const saved=()=>state.records.filter(r=>branch==='all'||(r.kind==='contact'?
      r.extra.locations.includes('all')||r.extra.locations.includes(branch):r.branch==='all'||r.branch===branch));
    const visibleLocations=()=>locs().filter(l=>branch==='all'||l.id===branch);
    const schedule=()=>company().standing.filter(o=>branch==='all'||o.branch===branch);
    const shell=el('article',{class:'ac-workspace ac-consolidated','data-source':customer.source});
    const billingHref = (params = {}) => '#payment-hub/invoices?' + new URLSearchParams({tool:'account', customer:customer.id.replace(/^wholesale:/, ''), branch, ...params});
    const stage=el('div',{class:'ac-stage'});
    const status=el('p',{class:'ac-status',role:'status'});
    host.replaceChildren(shell);
    const choices=()=>[['all','Whole account'],...locs().map(l=>[l.id,l.name])];
    const showStatus=s=>{status.textContent=s;};
    const edit=action('Edit customer',async()=>{
      if(edit.hasAttribute('aria-busy'))return;
      const opening=viewController.signal;
      edit.setAttribute('aria-busy','true');
      showStatus('Opening customer editor…');
      try {
        await openCustomerTool('edit',{opener:edit,signal:opening,id:customer.id.replace(/^wholesale:/,''),onSaved:async saved=>{
          if(signal.aborted)return;
          customer.name=saved.business;
          customer.email=saved.email;
          try { await refresh(); }
          catch { showStatus('Customer saved. Reload this page to see the latest details.'); }
        }});
        if(!signal.aborted)showStatus('');
      } catch(error) {
        if(!signal.aborted)showStatus(opening.aborted?'':error.message||'The customer editor could not open. Try again.');
      } finally { edit.removeAttribute('aria-busy'); }
    });
    edit.setAttribute('aria-haspopup','dialog');
    function focusSection() {
      const current=[...shell.querySelectorAll('.ac-nav [aria-current], .ac-mobile-nav select, [data-hub-billing-title]')].find(node=>node.getClientRects().length);
      current?.focus({preventScroll:true});
    }
    async function refresh() {
      const fresh=await accountRequest();
      if(signal.aborted)return;
      const active=document.activeElement;
      const hadFocus=shell.contains(active);
      const taskId=active?.dataset.overviewRecord;
      state=fresh;
      if(branch!=='all' && !locs().some(location=>location.id===branch)){
        branch='all';
        onAccountLocationChange?.(branch);
      }
      draw();
      if(!hadFocus||document.activeElement!==document.body)return;
      if(active===edit){edit.focus({preventScroll:true});return;}
      const replacement=taskId&&[...shell.querySelectorAll('[data-overview-record]')].find(node=>node.dataset.overviewRecord===taskId);
      if(replacement){
        const completed=replacement.closest('.ac-completed-tasks');
        if(completed&&!completed.open)completed.querySelector('summary').focus();
        else replacement.focus({preventScroll:true});
      }else focusSection();
    }
    function openSection(next, options={}) {
      tab=tabNames[next]||next;
      orderId=typeof options==='string'?options:options.orderId||options.order;
      draw();
      focusSection();
    }
    // Fetch the account tool only when its section is opened. Each view owns its
    // requests so changing location cannot paint a previous branch's result.
    function extension(group, name, method) {
      const holder=el('div',{class:'ac-section-panels','data-account-tool':group,'aria-busy':'true'});
      const viewSignal=viewController.signal;
      const context={customer,state,branch,has,signal:viewSignal,item,orderId,financeOnly,statement:route.statement,billingHref,
        accountRequest:(path='',options={})=>accountRequest(path,{signal:viewSignal,...options}),
        refresh,showStatus,el,block,row,rows,note,badge,action,field,input,select,money,dayLabel,locationName,editor,openSection,
        openCustomerTool:editable&&has('access')?openCustomerTool:null};
      async function load() {
        holder.setAttribute('aria-busy','true');
        try {
          if (!window[name]) await window.SCAdminAssets.load(group);
          if (viewSignal.aborted) return;
          holder.replaceChildren(window[name][method](context));
        } catch(error) {
          if (!viewSignal.aborted) holder.replaceChildren(block('Account details unavailable',note(error.message||'Could not load this section.'),action('Try again',load)));
        } finally {
          if (!viewSignal.aborted) holder.removeAttribute('aria-busy');
        }
      }
      void load();
      return holder;
    }
    let lastView;
    function draw() {
      const previousCompleted=shell.querySelector('.ac-completed-tasks');
      if(previousCompleted)completedOpen=previousCompleted.open;
      viewController?.abort();
      viewController=new AbortController();
      const tabs=sections();
      if(!tabs.includes(tab))tab='Overview';
      shell.dataset.overview=String(tab==='Overview');
      const identity = wholesale?'Wholesale account':customer.mode==='preview'?'Consumer preview':'Consumer account';
      const chooser=wholesale?select(choices(),branch):null;
      if (financeOnly) {
        if (chooser) chooser.onchange=()=>onBranch(chooser.value);
        shell.replaceChildren(el('div',{class:'ac-top'},el('a',{href:back.href},'‹  '+back.label),chooser?field('Location',chooser):null),
          el('h3',{tabindex:-1,'data-hub-billing-title':''},el('span',{class:'num'},customer.name)),status,stage);
        stage.replaceChildren(has('billing') || has('ledger') ? billing() : note('Billing tools are unavailable for this account.'));
        return;
      }
      // The hash is the return path from invoices and payment tools. Replace
      // this entry so Back still returns to the worklist, not to every tab.
      const view={tab:Object.keys(tabNames).find(key=>tabNames[key]===tab),branch:wholesale?branch:undefined,order:tab==='History'?orderId:undefined};
      if(lastView && (lastView.tab!==view.tab || lastView.branch!==view.branch || lastView.order!==view.order)) onAccountView?.(view);
      lastView=view;
      if (chooser) chooser.onchange=()=>{
        if(onAccountLocationChange?.(chooser.value)===false){
          chooser.value=branch;
          if(tab!=='History')showStatus('Open History to finish or discard the follow-up draft before changing location.');
          return;
        }
        branch=chooser.value;
        orderId=undefined;
        showStatus('');
        draw();
        shell.querySelector('.ac-top select')?.focus({preventScroll:true});
      };
      const locationSummary=wholesale && locs().length ? ' · '+locs().length+(locs().length===1?'\u00a0location':'\u00a0locations') : '';
      const hero=el('header',{class:'ac-hero'},el('div',{class:'ac-hero-main'},
        el('span',{class:'ac-monogram','aria-hidden':'true'},initials(customer.name)),
        el('div',{},el('div',{class:'ac-eyebrow'},identity+locationSummary),el('h1',{},customer.name),
          customer.email ? el('p',{},contactAddress(customer.email)) : null)),
        el('dl',{class:'ac-metrics','aria-label':'Whole account totals'},metric('Recorded orders',String(customer.orderCount)),
          metric(wholesale?'Applied to invoices':'Recorded net paid',money(customer.netPaidPence)),has('tasks')?metric('Open tasks',String(state.records.filter(r=>r.kind==='task'&&!r.complete).length)):null));
      if (branch!=='all' && tab==='Overview') hero.append(note('Totals include all locations.'));
      const nav=el('nav',{class:'ac-nav','aria-label':'Account sections'},...tabs.map(t=>el('button',{type:'button','aria-current':t===tab?'page':null,onclick:()=>{tab=t;draw();shell.querySelector('.ac-nav [aria-current]').focus({preventScroll:true});}},t)));
      const switcher=select(tabs,tab);
      switcher.onchange=()=>{tab=switcher.value;draw();shell.querySelector('.ac-mobile-nav select').focus({preventScroll:true});};
      const mobileNav=el('div',{class:'ac-mobile-nav'},field('Account section',switcher));
      shell.replaceChildren(el('div',{class:'ac-top'},el('a',{href:back.href},'‹  '+back.label),
        editable&&has('access')?edit:null,chooser?field('Location',chooser):null),hero,nav,mobileNav,status,stage);
      const views={'Overview':overview,'Coffee & orders':coffeeOrders,'Billing & delivery':billing,[tabNames.people]:people,'Onboarding':onboarding,'Service & training':service,'Coffee preferences':preferences,'History':()=>el('div',{class:'ac-history'},
        has('shipping')?extension('crm-shipping','AdminCrmAccountShipping','history'):null,
        has('support')?extension('crm-support','AdminCrmAccountSupport','history'):null,...history)};
      stage.replaceChildren(views[tab]());
    }
    function listOr(items,empty){return items.length?rows(...items):note(empty);}
    function nextActionRow(record,today,showNotes=false) {
      const name=record.complete?'View':'Review';
      const button=action(name,()=>recordForm(record.kind,record));
      button.setAttribute('aria-label',name+' '+record.title);
      button.dataset.overviewRecord=record.id;
      const urgency=record.due&&record.due<today?'Overdue':record.due===today?'Due today':'';
      return el('li',{class:'ac-next-action'},
        el('div',{class:'ac-next-action-body'},
          el('div',{class:'ac-next-action-meta'},el('span',{},names[record.kind]),
            !record.complete&&urgency?badge(urgency,'amber'):null,
            !record.complete&&record.due?el('time',{datetime:record.due},dayLabel(record.due)):null),
          el('strong',{},record.title),
          el('small',{},[record.owner,wholesale?locationName(record.branch):''].filter(Boolean).join(' · ')),
          showNotes&&record.detail?note(record.detail):null),
        button);
    }
    function overview() {
      const today=day();
      const nextWeek=day(Date.parse(today+'T12:00:00Z')+7*86400000);
      const records=saved().filter(r=>overviewKinds.includes(r.kind)).sort(dueOrder);
      const due=records.filter(r=>!r.complete&&r.due&&r.due<=nextWeek);
      const later=records.filter(r=>r.kind==='task'&&!r.complete&&(!r.due||r.due>nextWeek));
      const completed=records.filter(r=>r.kind==='task'&&r.complete);
      const actionList=(items,label,showNotes=false)=>el('ul',{class:'ac-next-actions','aria-label':label},...items.map(r=>nextActionRow(r,today,showNotes)));
      const attention=block('Needs attention',el('div',{class:'ac-task-groups'},
        due.length?actionList(due,'Due in the next seven days or overdue'):note('Nothing due in the next seven days.'),
        later.length?el('div',{class:'ac-task-group'},el('h3',{},'Later tasks'),actionList(later,'Later tasks',true)):null,
        completed.length?el('details',{class:'ac-task-group ac-completed-tasks',open:completedOpen},
          el('summary',{},'Completed tasks ('+completed.length+')'),actionList(completed,'Completed tasks',true)):null),
      has('tasks')?action('Add task',()=>recordForm('task'),true):null);
      const other=has('standing')?block('Next dispatch',schedule().length?standingRow(schedule()[0]):note('No upcoming standing order for this location.')):
        has('preferences')?block('Last fulfilled purchase',lastPurchase()):null;
      // Reuse the authorised account snapshot. Only the details view loads
      // the location-specific ledger or opens an editor.
      const billingSummary=wholesale && has('billing') ? block('Billing',rows(
        row('Accounts email',company().billingEmail ? contactAddress(company().billingEmail) : 'No billing email recorded',
          branch==='all' ? el('a',{href:billingHref({tool:'policy'}),class:'ac-button','aria-label':'Edit accounts email'},'Edit') : null),
        row('Company terms',company().terms.label),
        has('ledger') ? el('a',{class:'ac-button ac-overview-ledger',href:billingHref()},'Open in Payment Hub') : null),
        action('View billing',()=>openSection('billing'))) : null;
      const contacts=has('people') ? saved().filter(r=>r.kind==='contact') : [];
      const contactSummary=has('people') ? block('Contacts',listOr(contacts.slice(0,3).map(r=>
        row(r.title,contactAddress(r.extra.email),badge(r.extra.role,'teal'))),
        'No contacts recorded for this location.'),contacts.length
          ? action('Manage contacts',()=>openSection('people'))
          : action('Add contact',()=>recordForm('contact'))) : null;
      const overviewCards=[due.length||has('tasks')?attention:null,other,billingSummary,contactSummary].filter(Boolean);
      if (!overviewCards.length) overviewCards.push(block('Account sections',rows(...sections().filter(t=>t!=='Overview').map(t=>row(t,'',action('Open',()=>openSection(t)))))));
      return el('div',{class:'ac-grid ac-overview-grid'},...overviewCards);
    }
    function standingRow(o) {
      const cadence=o.every==='month'?'Monthly':Number(o.every)===1?'Weekly':'Every '+o.every+' weeks';
      return el('div',{class:'ac-schedule'},el('div',{},badge(cadence,'teal'),el('h3',{},dayLabel(o.date)),note(locationName(o.branch))),
        note(o.lines.map(l=>l.quantity+' × '+pack(l.pack)+' '+l.title).join(' · ')),action('Change this dispatch',()=>standingForm(o)));
    }
    function coffeeOrders(){
      const c=company();
      const extended=has('tab')||has('rules')||has('buying');
      return el('div',{class:'ac-grid'},
        extended?extension('crm-coffee','AdminCrmAccountCoffee','render'):null,
        has('standing')?block('Standing orders',listOr(schedule().map(standingRow),'No upcoming standing orders.')):null,
        has('prices')?block('Price agreements',listOr([...c.prices].sort((a,b)=>b.from.localeCompare(a.from)).map(p=>row(c.coffees.find(k=>k.id===p.productId)?.name||p.productId,
          pack(p.pack)+' · From '+dayLabel(p.from),badge(money(p.pence),p.from>day()?'amber':'teal'))),'Catalogue prices apply to every bag.'),c.coffees.length?action('Add price',priceForm,true):null):null,
        has('prices')&&!extended?block('Coffee range',listOr(c.coffees.map(p=>row(p.name,p.packs.map(s=>pack(s)+'  '+money(p.prices[s])).join('  ·  '),p.privateLabel?badge('Private label','teal'):null)),'No available coffees.')):null);
    }
    function billing() {
      const c=company();
      const invoices=c.invoices.filter(i=>branch==='all'||(i.branches||'').split(',').includes(branch));
      return el('div',{class:'ac-grid'},
        has('ledger')?extension('crm-ledger','AdminCrmAccountBilling','render'):null,
        !financeOnly&&has('shipping')?extension('crm-shipping','AdminCrmAccountShipping','delivery'):null,
        has('billing')?block('Payment terms',rows(row(c.terms.label,'Company-wide',badge(c.hidePrices||c.noInvoice?'Never invoice':c.billing?.schedule.cadence==='monthly'?'Monthly invoicing':'Invoice on dispatch','neutral')),row('Billing email',c.billingEmail||'No billing email recorded',el('div',{class:'ac-row-actions'},el('a',{class:'ac-button','data-billing-email-edit':'',href:billingHref({tool:'policy',branch:'all'}),'aria-label':'Edit billing email'},'Edit'))),c.billing?row('Billing address',[c.billing.address,c.billing.postcode].filter(Boolean).join(', '),el('div',{class:'ac-row-actions'},el('a',{class:'ac-button','data-billing-address-edit':'',href:billingHref({tool:'policy',branch:'all'}),'aria-label':'Edit billing address'},'Edit'))):null,c.terms.note?note(c.terms.note):null),
          financeOnly ? branch==='all' ? el('a',{class:'ac-button',href:billingHref({tool:'policy'})},'Edit billing policy') : null
            : !has('ledger') ? el('a',{class:'ac-button',href:billingHref()},'Open billing in Payment Hub') : null):null,
        !financeOnly?block('Delivery locations',listOr(visibleLocations().map(l=>row(l.name,[l.address,l.postcode].filter(Boolean).join(', '),
          action('Edit',()=>addressForm(l)),[l.id===c.defaultLocation?'Default location':'',l.deliveryNotes].filter(Boolean).join(' · '))),'No locations.')):null,
        financeOnly&&!has('ledger')?block('Invoices',listOr(invoices.map(i=>row(i.invoice_number||String(i.seq),[i.due_date?'Due '+dayLabel(i.due_date):'',i.outstanding==null?'Balance unconfirmed':'Balance '+money(i.outstanding)].filter(Boolean).join(' · '),
          el('a',{class:'ac-button',href:'/api/admin/wholesale/invoices/'+i.seq+'/pdf',target:'_blank',rel:'noopener'},'Open PDF'))),'No recorded invoices for this view.'),branch==='all'&&Number.isFinite(customer.outstandingPence)?badge('Recorded balance '+money(customer.outstandingPence)):null):null,
        financeOnly ? quickbooksInvoices() : null);
    }
    // Invoices raised by hand in QuickBooks and paired with this business's orders (the owner's request, 7 Dec 2026):
    // their QuickBooks balance, and Check QuickBooks to read it now or confirm the invoice's QuickBooks customer.
    const QB_ISSUE={unverified:'Not yet confirmed as this business\'s invoice. Check QuickBooks to confirm it.',unread:'Balance not read from QuickBooks yet.',
      changed:'QuickBooks now shows this invoice under a different customer.',ambiguous:'Paired with more than one business. Check it in Payment Hub.',
      unclear:'QuickBooks didn\'t give a clear balance.',placeholder:'Marked as not needing an invoice.'};
    function qbBadge(i){
      if(i.status==='unconfirmed')return badge('Unconfirmed','amber');
      if(i.overdue)return badge('Overdue','amber');
      return badge({paid:'Paid',settled:'Settled',voided:'Voided',unpaid:'Unpaid','part-paid':'Part paid'}[i.status]||'Unconfirmed',['paid','settled'].includes(i.status)?'teal':'neutral');
    }
    function quickbooksInvoices(){
      const list=(company().quickbooksInvoices||[]).filter(i=>(branch==='all'||i.branch===branch) && (!financeOnly || !route.paired || route.paired===i.orderId));
      if(!list.length)return null;
      return block('Invoiced in QuickBooks',el('div',{class:'ac-form-stack'},
        note('Invoices raised in QuickBooks and paired with this business\'s orders.'),
        el('div',{class:'ac-qb-paired'},rows(...list.map(i=>row(i.number?'Invoice '+i.number:'QuickBooks invoice',
          [dayLabel(i.date),money(i.totalPence),Number.isFinite(i.outstandingPence)&&i.outstandingPence>0?money(i.outstandingPence)+' due':'',i.dueDate&&i.outstandingPence>0?'Due '+dayLabel(i.dueDate):''].filter(Boolean).join(' · '),
          el('div',{class:'ac-row-actions'},qbBadge(i),i.canCheck ? action('Check QuickBooks',()=>checkQuickBooks(i)) : null),
          [QB_ISSUE[i.issue]||'',i.checkedAt?'Last checked '+dayLabel(i.checkedAt):''].filter(Boolean).join(' ')))))));
    }
    function checkQuickBooks(i){
      const result=el('div',{class:'ac-review',role:'status'},note('Checking QuickBooks…'));
      let found=null;
      const dialog=editor('Check QuickBooks',[note((i.number?'Invoice '+i.number:'QuickBooks invoice')+' · '+dayLabel(i.date)+' · '+money(i.totalPence)),result],async()=>{
        if(!found)return false;
        if(!found.canConfirm)return {warning:'QuickBooks checked.'};
        const saved=await accountRequest('/quickbooks/confirm',{method:'POST',body:{order:i.orderId,quickbooksCustomer:found.quickbooksCustomer.id}});
        return {warning:saved.linked?'Confirmed and linked to the QuickBooks customer.':'Confirmed.'};
      },{submit:'Close'});
      const button=dialog.querySelector('button[type=submit]');
      button.disabled=true;
      accountRequest('/quickbooks/check',{method:'POST',body:{order:i.orderId}}).then(data=>{
        if(!dialog.isConnected)return;
        found=data;
        const inv=data.invoice,qb=data.quickbooksCustomer;
        const parts=[qb?row('QuickBooks customer',qb.name?qb.name+' (no. '+qb.id+')':'No. '+qb.id):null,
          inv?row('Balance',inv.status==='unconfirmed'?'Unconfirmed':Number.isFinite(inv.outstandingPence)?money(inv.outstandingPence)+' outstanding':'',qbBadge(inv)):null];
        if(data.canConfirm){
          parts.push(el('strong',{},'Is this QuickBooks customer '+(customer.name||'this business')+'?'),
            note(data.linkNew?'Confirming uses this invoice\'s balance from now on, and links '+(customer.name||'this business')+' to that QuickBooks customer so future automatic invoices go to it. Nothing is changed in QuickBooks.'
              :'Confirming uses this invoice\'s balance from now on. Nothing is changed in QuickBooks.'));
          button.textContent='Yes, it\'s '+(customer.name||'this business');
        }else if(data.problem)parts.push(note(data.problem));
        else parts.push(note('Already confirmed. The balance above is the latest from QuickBooks.'));
        result.replaceChildren(...parts.filter(Boolean));
        button.disabled=false;
      }).catch(error=>{
        if(!dialog.isConnected)return;
        found={canConfirm:false};
        result.replaceChildren(el('p',{class:'ac-error',role:'alert'},error.message||'Could not reach QuickBooks.'));
        button.disabled=false;
      });
    }
    function people() {
      const contacts=saved().filter(r=>r.kind==='contact');
      return el('div',{class:'ac-grid'},
        has('access')?extension('crm','AdminCrmAccountDirectory','access'):null,
        block('People',listOr(contacts.map(r=>{
          const address=contactAddress(r.extra.email);
          return el('div',{class:'ac-row'},
            el('div',{class:'ac-row-text'},el('strong',{},r.title),el('small',{},r.extra.locations.map(locationName).join(' · ')),
              el('small',{},address),r.detail?el('p',{class:'ac-note ac-contact-notes'},r.detail):null),
            el('div',{class:'ac-row-actions'},badge(r.extra.role,'teal'),action('Edit',()=>recordForm('contact',r))));
        }),'No contacts recorded.'),action('Add contact',()=>recordForm('contact'),true)));
    }
    function onboarding(){
      const items=saved().filter(r=>r.kind==='onboarding');
      return block('Wholesale onboarding',listOr(items.map(r=>el('div',{class:'ac-case'},
        row(r.title,[locationName(r.branch),r.owner,r.due&&dayLabel(r.due)].filter(Boolean).join(' · '),action('Update',()=>recordForm('onboarding',r))),
        el('ol',{class:'ac-steps'},...stageNames.map((s,i)=>el('li',{'data-state':i===stageNames.indexOf(r.extra.stage)?'current':i<stageNames.indexOf(r.extra.stage)?'done':'next'},s))),
        r.extra.sample?row('Sample coffee',r.extra.sample):null,r.extra.feedback?row('Tasting feedback',r.extra.feedback):null,r.detail?note(r.detail):null)),'No onboarding in progress.'),action('Add onboarding',()=>recordForm('onboarding'),true));
    }
    function service(){
      return el('div',{class:'ac-grid'},...['equipment','training'].map(kind=>block(kind==='equipment'?'Equipment register':'Team training',
        listOr(saved().filter(r=>r.kind===kind).map(r=>row(r.title,[locationName(r.branch),kind==='equipment'?r.extra.serial:r.extra.trainee].filter(Boolean).join(' · '),
          action('Edit',()=>recordForm(kind,r)),[r.complete?'Completed':r.due?'Due '+dayLabel(r.due):'',r.owner,r.extra.lastService?'Last serviced '+dayLabel(r.extra.lastService):'',r.detail].filter(Boolean).join(' · '))),'No '+(kind==='equipment'?'equipment':'training')+' recorded.'),action('Add '+kind,()=>recordForm(kind),true))));
    }
    function lastPurchase(){
      const last=state.lastFulfilled;
      return last?row(last.reference,dayLabel(last.at),null,last.coffee?[last.coffee.name,last.coffee.grams+' g',last.coffee.grind].join(' · '):''):note('No confirmed delivery in this account’s recent order history.');
    }
    function preferences(){
      const r=saved().find(r=>r.kind==='preferences');
      return el('div',{class:'ac-grid'},block('Coffee preferences',r?rows(row('Favourite coffee',r.extra.coffee||'Unspecified'),row('Grind',r.extra.grind),row('Bag size',r.extra.bag)):note('No coffee preferences recorded.'),action('Edit preferences',()=>recordForm('preferences',r),true)),
        block('Last fulfilled purchase',lastPurchase()),block('Marketing permission',note(customer.permissions?.marketing==='scoped'?'Permission is recorded for specific channels and occasions.':'No verified marketing permission is recorded.')));
    }
    // Native dialogs contain form focus and return it to the initiating action.
    function editor(title,fields,save,{submit='Save changes',hint}={}) {
      const error=el('p',{class:'ac-error',role:'alert'});
      const button=el('button',{type:'submit',class:'ac-button ac-primary'},submit);
      const form=el('form',{},el('header',{},el('h2',{},title)),hint?note(hint):null,...fields,error,
        el('footer',{},action('Cancel',()=>dialog.close()),button));
      const dialog=el('dialog',{class:'ac-dialog','aria-label':title},form);
      shell.append(dialog);
      const dispose=()=>dialog.remove();
      signal.addEventListener('abort',dispose,{once:true});
      dialog.addEventListener('close',()=>{signal.removeEventListener('abort',dispose);dispose();},{once:true});
      dialog.addEventListener('cancel',event=>{if(button.disabled)event.preventDefault();});
      form.onsubmit=async e=>{
        e.preventDefault();if(button.disabled)return;
        const focused=document.activeElement;
        const controls=[...form.querySelectorAll('button:enabled,input:enabled,select:enabled,textarea:enabled')];
        form.setAttribute('aria-busy','true');error.textContent='';
        controls.forEach(control=>{control.disabled=true;});
        try{
          const result=await save(button);
          if(result===false)return;
          dialog.close();
          try {await refresh();showStatus(result?.warning||'Changes saved.');}
          catch {showStatus('Changes saved. Reload the profile to view them.');}
        }catch(err){if(!signal.aborted)error.textContent=err.message||'Could not save your changes.';}
        finally{
          form.removeAttribute('aria-busy');
          controls.forEach(control=>{control.disabled=false;});
          if(dialog.open&&controls.includes(focused)&&!form.contains(document.activeElement))focused.focus({preventScroll:true});
        }
      };
      dialog.showModal();
      return dialog;
    }
    function recordForm(kind,r) {
      const extra=r?.extra||{}, fields=[],inputs={};
      function add(key,title,control){inputs[key]=control;fields.push(field(title,control));}
      if(kind==='preferences'){
        add('coffee','Favourite coffee',input(extra.coffee));
        add('grind','Grind',select(['Unspecified','Whole bean','Espresso','Filter','Cafetière'],extra.grind));
        add('bag','Bag size',select(['Unspecified','250 g','500 g','1 kg'],extra.bag));
      }else{
        add('title',{contact:'Full name',task:'Task',onboarding:'Opportunity',equipment:'Equipment name',training:'Training session'}[kind],input(r?.title,'text',{required:true,maxlength:120}));
        if(wholesale&&kind!=='contact') {
          const only=['equipment','training'].includes(kind);
          add('branch','Location',select(only?choices().slice(1):choices(),r?.branch||(only&&branch==='all'?locs()[0]?.id:branch)));
        }
        if(kind==='contact'){
          add('role','Responsibility',select(roles,extra.role));add('email','Contact email',input(extra.email,'email'));
          const selected=extra.locations||[branch];
          const options=choices();
          const hasFormerLocation=selected.some(id=>!options.some(([available])=>available===id));
          const checks=options.map(([id,label])=>{
            const checked=selected.includes('all')?id==='all':selected.includes(id);
            const checkbox=input(id,'checkbox',{checked});
            return {checkbox,label:el('label',{},checkbox,label)};
          });
          const [whole,...locations]=checks.map(({checkbox})=>checkbox);
          inputs.locations=()=>checks.filter(({checkbox})=>checkbox.checked).map(({checkbox})=>checkbox.value);
          const validate=()=>whole.setCustomValidity(inputs.locations().length?'':'Choose the whole account or at least one location.');
          for(const {checkbox} of checks)checkbox.onchange=()=>{
            if(checkbox.checked){
              if(checkbox===whole)locations.forEach(location=>{location.checked=false;});
              else whole.checked=false;
            }
            validate();
          };
          validate();
          fields.push(el('fieldset',{class:'ac-checks'},el('legend',{},'Locations'),
            note('Choose Whole account for every location, or select individual locations.'),...checks.map(({label})=>label),
            hasFormerLocation?note('This contact has assignments to former locations. Confirm their removal to save changes.'):null,
            hasFormerLocation?el('label',{},input('on','checkbox',{required:true}),'Remove former location assignments'):null));
        }else{
          if(kind==='onboarding'){add('stage','Stage',select(stageNames,extra.stage));add('sample','Sample coffee',input(extra.sample));add('feedback','Tasting feedback',area(extra.feedback));}
          if(kind==='equipment'){add('serial','Asset or serial number',input(extra.serial));add('lastService','Last serviced',input(extra.lastService,'date'));}
          if(kind==='training')add('trainee','Trainee or team',input(extra.trainee,'text',{required:true}));
          add('owner','Owner',input(r?.owner));
          add('due',kind==='equipment'?'Next service':'Due date',input(r?.due,'date'));
          add('complete','Mark complete',input('on','checkbox',{checked:!!r?.complete}));
        }
        add('detail','Notes',area(r?.detail));
      }
      const id=r?.id||(kind==='preferences'?'preferences':crypto.randomUUID());
      editor((r?'Edit ':'Add ')+names[kind].toLowerCase(),fields,()=>{
        const changes=Object.fromEntries(Object.entries(inputs).map(([k,c])=>[k,typeof c==='function'?c():c.type==='checkbox'?c.checked:c.value]));
        return accountRequest('/records/'+id,{method:'PUT',body:{kind,branch:'all',complete:false,revision:r?.revision||0,...changes}});
      });
    }
    function priceForm(){
      const c=company(), product=select(c.coffees.map(p=>[p.id,p.name])),size=select([]),amount=input('','number',{min:'0.01',max:'10000',step:'0.01',required:true}),from=input(day(),'date',{min:day(),required:true});
      function bags(){const p=c.coffees.find(k=>k.id===product.value);size.replaceChildren(...p.packs.map(s=>el('option',{value:s},pack(s))));amount.value=(p.prices[size.value]/100).toFixed(2);}
      bags();product.onchange=bags;size.onchange=()=>{amount.value=(c.coffees.find(p=>p.id===product.value).prices[size.value]/100).toFixed(2);};
      editor('Add price agreement',[field('Coffee',product),field('Bag size',size),field('Price per bag (£)',amount),field('Effective from',from)],()=>accountRequest('/price',{method:'PUT',body:{revision:c.version,productId:product.value,pack:size.value,pence:Math.round(Number(amount.value)*100),from:from.value}}),{hint:'This company price applies to orders placed from the effective date. Booked prices are preserved.'});
    }
    function addressForm(l){
      const c=company(),address=area(l.address),postcode=input(l.postcode,'text',{required:true}),notes=area(l.deliveryNotes),primary=input('on','checkbox',{checked:l.id===c.defaultLocation,disabled:l.id===c.defaultLocation});
      editor('Edit delivery location',[field('Address',address),field('Postcode',postcode),field('Delivery instructions',notes),field('Default delivery location',primary)],()=>accountRequest('/address',{method:'PUT',body:{revision:c.version,branch:l.id,address:address.value,postcode:postcode.value,notes:notes.value,makeDefault:primary.checked}}),{hint:l.name+' · Existing order and label addresses retain their booked details.'});
    }
    function standingForm(o){
      const actionType=select([['skip','Skip this dispatch'],['once','Change bags once'],['pause','Pause for a closure']]);
      const resume=input('','date',{required:true});
      const quantities=o.lines.map(l=>input(l.quantity,'number',{min:1,max:company().maxBags,required:true,step:1}));
      const options=el('div',{class:'ac-form-stack'}),review=el('div',{class:'ac-review',role:'status'});
      let approved=null;
      function choicesForAction(){
        approved=null;review.replaceChildren();
        options.replaceChildren(...(actionType.value==='pause'?[field('Reopens on',resume)]:actionType.value==='once'?o.lines.map((l,i)=>field(l.title+' · '+pack(l.pack),quantities[i])):[]));
      }
      choicesForAction();
      const dialog=editor('Change this dispatch',[field('Change',actionType),options,review],async button=>{
        if(approved)return accountRequest('/standing',{method:'POST',body:{...approved,confirm:true}});
        const body={action:actionType.value,order:o.id,branch:o.branch,revision:o.version,...(actionType.value==='pause'?{resume:resume.value}:{}),...(actionType.value==='once'?{quantities:quantities.map(i=>Number(i.value))}:{})};
        const result=await accountRequest('/standing',{method:'POST',body});
        approved={...body,next:result.next};
        review.replaceChildren(el('strong',{},'Next dispatch · '+dayLabel(result.next)),note(body.action==='once'?'The usual quantities resume on the following run.':'The usual delivery schedule resumes from this date.'),...(result.bikePickupPaused?[note('Confirming withdraws the bike pickup. Keep the boxes packed and mark the order Ready again on or after '+dayLabel(result.next)+'.')]:[]));
        button.textContent='Confirm change';return false;
      },{submit:'Preview change',hint:locationName(o.branch)+' · Scheduled '+dayLabel(o.date)});
      actionType.onchange=choicesForAction;
      dialog.addEventListener('input',()=>{approved=null;review.replaceChildren();dialog.querySelector('[type=submit]').textContent='Preview change';});
    }
    draw();
    const target=item&&state.records.find(r=>r.id===item);
    if(target)recordForm(target.kind,target);
    else if(wholesale && !financeOnly && has('tasks') && route.from==='intelligence' && route.task==='new'){
      recordForm('task');
    }
  }
  window.AdminCrmAccount=Object.freeze({mount});
})();
