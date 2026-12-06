// The account and shared inbox operate on the same retail support records.
(() => {
  'use strict';
  const shared = el => el('a', { href:'#consumer/support', class:'ac-button' }, 'Shared support inbox');
  const selectedReference = value => typeof value==='string' && /^HELP-[A-F0-9]{8}$/.test(value) ? value : '';
  function relatedOrder({el,note,dayLabel,customer},reference,order) {
    if(!reference)return null;
    const fact=(label,...values)=>el('div',{},el('dt',{},label),...values.map(value=>el('dd',{},value)));
    const fulfilment=order?.method==='collection' ? [order.location,'Collection'].filter(Boolean).join(' · ') :
      order?.method==='delivery' ? 'Delivery' : null;
    const details=el('dl',{class:'ac-related-facts'},fact('Order',reference));
    if(fulfilment)details.append(fact('Fulfilment',fulfilment));
    if(order?.collectionDate)details.append(fact('Collection date',dayLabel(order.collectionDate)));
    if(order?.items.length)details.append(fact('Coffee',...order.items.map(item=>
      [item.name,item.size,item.quantity>1?'× '+item.quantity:null].filter(Boolean).join(' · '))));
    return el('section',{class:'ac-related-order'},el('header',{class:'ac-panel-head'},el('h3',{},'Related order'),
      customer.mode==='preview' ? el('a',{class:'ac-button',href:'#consumer/orders?order='+encodeURIComponent(reference),'aria-label':'Open order '+reference},'Open order') : null),
      details,!fulfilment && !order?.items.length ? note('No fulfilment or coffee details are available for this order.') : null,
      order?.moreItems ? note('Open the order for the remaining items.') : null);
  }
  function history(ui) {
    const { el, block, note, badge, action, dayLabel, accountRequest, signal }=ui;
    const wrapper=el('div', {class:'ac-history'}), body=el('div',{class:'ac-rows'});
    const feedback=el('p',{class:'ac-note',role:'status'}), wanted=selectedReference(ui.item || ui.route?.item);
    let messages=[], cursor=null, busy=false, failure=null;
    const pager=action('Load earlier enquiries',()=>void load(failure?.more ?? true,true));
    const pagerRow=el('div',{class:'ac-history-pager'},pager);
    const section=block('Support enquiries',el('div',{},body,pagerRow,feedback),shared(el));
    wrapper.append(section);
    const request=(p,opts={})=>accountRequest('/support'+p,{...opts,signal});
    function article(m) {
      const state=badge(m.resolved?'Resolved':'Open',m.resolved?'neutral':'amber');
      const toggle=action(m.resolved?'Reopen':'Mark resolved',()=>change(m,state,toggle));
      toggle.classList.add('ac-enquiry-toggle');
      const stamp=dayLabel(Date.parse(m.createdAt));
      const reply=el('a',{class:'ac-button',href:'mailto:'+encodeURIComponent(m.email)+'?subject='+encodeURIComponent('Re: '+m.subject)},'Reply by email');
      return el('article',{class:'ac-case','data-enquiry':m.reference,tabindex:'-1'},
        el('div',{class:'ac-row'},el('div',{class:'ac-row-text'},el('strong',{},m.subject),
          el('small',{},[m.reference,stamp].join(' · ')),note(m.message),el('small',{},m.email)),
          state),
        relatedOrder(ui,m.orderReference,m.relatedOrder),el('div',{class:'ac-row-actions'},reply,toggle));
    }
    function syncControls() {
      pagerRow.hidden=!(failure||cursor);
      pager.textContent=failure?'Try again':'Load earlier enquiries';
      pager.setAttribute('aria-disabled',String(busy));
      // Keep the focused action in place while saving or awaiting a refresh.
      // The handler also checks this guard, since aria-disabled is not native disabling.
      const unavailable=String(busy || (!!failure && !failure.more));
      for(const toggle of body.querySelectorAll('.ac-enquiry-toggle'))toggle.setAttribute('aria-disabled',unavailable);
    }
    function draw() {
      const content=messages.map(m=>article(m));
      if(!content.length && !busy && !failure) content.push(note('No linked enquiries.'));
      body.replaceChildren(...content);
      syncControls();
    }
    async function load(more,fromPager=false) {
      if(busy || signal?.aborted)return;
      busy=true;
      feedback.textContent='Loading enquiries…';
      syncControls();
      let loaded=false, firstNew;
      try {
        const data=await request(more?'?cursor='+encodeURIComponent(cursor):'');
        if(signal?.aborted)return;
        const combined=Array.from(data.messages);
        if(!more && wanted && !combined.some(m=>m.reference===wanted)){
          // The linked enquiry may be older than the first history page.
          try{const exact=await request('/'+wanted);combined.unshift(...exact.messages);}
          catch{if(!signal?.aborted)feedback.textContent='The selected enquiry is unavailable.';}
        }
        if(signal?.aborted)return;
        const unique=[...new Map(combined.map(m=>[m.reference,m])).values()];
        if(more) {
          const previous=new Set(messages.map(m=>m.reference));
          const fresh=unique.filter(m=>!previous.has(m.reference));
          messages.push(...fresh);
          const rows=fresh.map(m=>article(m));
          firstNew=rows[0];
          body.append(...rows);
        } else messages=unique;
        cursor=data.nextCursor;
        failure=null;
        loaded=true;
        if(feedback.textContent==='Loading enquiries…')feedback.textContent='';
      } catch(e) {
        if(!signal?.aborted){failure={more};feedback.textContent=e.message || 'Support enquiries could not be loaded.';}
      } finally {
        busy=false;
        if(!signal?.aborted) {
          const focusMoved=fromPager && document.activeElement!==pager;
          if(!more && loaded) draw();
          else syncControls();
          if(fromPager && !focusMoved && loaded) {
            const target=firstNew || (!more ? body.firstElementChild : null) ||
              (pagerRow.hidden ? body.lastElementChild || section.querySelector('h2') : null);
            if(target) {
              target.tabIndex=-1;
              target.focus();
            }
          } else if(!fromPager && !more && loaded && wanted) {
            body.querySelector('[data-enquiry="'+wanted+'"]')?.focus({preventScroll:false});
          }
        }
      }
    }
    async function change(m,state,toggle) {
      if(busy || signal?.aborted || (failure && !failure.more))return;
      busy=true;feedback.textContent='Saving enquiry status…';syncControls();
      try {
        const saved=await request('/'+m.reference,{method:'PATCH',body:{resolved:!m.resolved,revision:m.revision}});
        if(signal?.aborted)return;
        m.resolved=saved.resolved;m.revision=saved.revision;
        state.textContent=m.resolved?'Resolved':'Open';
        state.dataset.tone=m.resolved?'neutral':'amber';
        toggle.textContent=m.resolved?'Reopen':'Mark resolved';
        feedback.textContent=m.resolved?'Enquiry marked resolved.':'Enquiry reopened.';
      } catch(e) {if(!signal?.aborted){failure={more:false};feedback.textContent=e.message || 'The enquiry could not be updated.';}}
      finally {busy=false;if(!signal?.aborted)syncControls();}
    }
    void load(false);
    return wrapper;
  }
  function queue({el,request,renderRow,signal}) {
    const box=el('section',{class:'crm-card'}),list=el('ul',{class:'crm-list','aria-label':'Open consumer enquiries'});
    const status=el('p',{class:'ac-note',role:'status'}),button=el('button',{type:'button',class:'ac-button crm-support-pager'});
    const seen=new Set();
    let cursor=null, failed=false, busy=false;
    box.append(el('header',{class:'ac-panel-head'},el('h2',{},'Open support enquiries'),shared(el)),status,list,button);
    button.hidden=true;
    async function load(fromPager=false){
      if(busy || signal?.aborted)return;
      busy=true;button.setAttribute('aria-disabled','true');status.textContent='Loading open enquiries…';
      let firstNew;
      try{
        const data=await request('/support/followups'+(cursor?'?cursor='+encodeURIComponent(cursor):''),{signal});
        if(signal?.aborted || !box.isConnected)return;
        for(const m of data.followUps)if(!seen.has(m.item)){
          seen.add(m.item);
          const row=renderRow(m);
          firstNew??=row;
          list.append(row);
        }
        cursor=data.nextCursor;failed=false;status.textContent=seen.size?'':cursor?'No linked enquiries on this page.':'No open linked enquiries.';
      }catch(e){if(!signal?.aborted && box.isConnected){failed=true;status.textContent=e.message || 'The support inbox is unavailable.';}}
      finally{
        busy=false;
        if(!signal?.aborted && box.isConnected){
          const retainedFocus=fromPager && document.activeElement===button;
          button.setAttribute('aria-disabled','false');
          button.hidden=!failed && !cursor;
          button.textContent=failed?'Try again':'Load more enquiries';
          if(retainedFocus && !failed){
            const target=firstNew || (button.hidden ? list.lastElementChild || box.querySelector('header a') : null);
            if(target){
              if(!target.matches('a[href]'))target.tabIndex=-1;
              target.focus();
            }
          }
        }
      }
    }
    button.onclick=()=>void load(true);void load();return box;
  }
  window.AdminCrmAccountSupport={history,queue};
})();
