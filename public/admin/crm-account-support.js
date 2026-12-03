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
    wrapper.append(block('Support enquiries',el('div',{},body,feedback),shared(el)));
    const request=(p,opts={})=>accountRequest('/support'+p,{...opts,signal});
    function draw() {
      const content=messages.map(m=>{
        const toggle=action(m.resolved?'Reopen':'Mark resolved',()=>change(m));
        toggle.disabled=busy || !!failure;
        const stamp=dayLabel(Date.parse(m.createdAt));
        const reply=el('a',{class:'ac-button',href:'mailto:'+encodeURIComponent(m.email)+'?subject='+encodeURIComponent('Re: '+m.subject)},'Reply by email');
        return el('article',{class:'ac-case','data-enquiry':m.reference,tabindex:'-1'},
          el('div',{class:'ac-row'},el('div',{class:'ac-row-text'},el('strong',{},m.subject),
            el('small',{},[m.reference,stamp].join(' · ')),note(m.message),el('small',{},m.email)),
            badge(m.resolved?'Resolved':'Open',m.resolved?'neutral':'amber')),
          relatedOrder(ui,m.orderReference,m.relatedOrder),el('div',{class:'ac-row-actions'},reply,toggle));
      });
      if(!content.length && !busy && !failure) content.push(note('No linked enquiries.'));
      if(failure) content.push(action('Try again',()=>load(false)));
      if(cursor && !failure) { const more=action('Load earlier enquiries',()=>load(true)); more.disabled=busy;content.push(more); }
      body.replaceChildren(...content);
    }
    async function load(more) {
      if(busy || signal?.aborted)return;
      busy=true;failure=null;feedback.textContent='Loading enquiries…';draw();
      try {
        const data=await request(more?'?cursor='+encodeURIComponent(cursor):'');
        if(signal?.aborted)return;
        const combined=more?[...messages,...data.messages]:data.messages;
        if(!more && wanted && !combined.some(m=>m.reference===wanted)){
          // The linked enquiry may be older than the first history page.
          try{const exact=await request('/'+wanted);combined.unshift(...exact.messages);}
          catch{if(!signal?.aborted)feedback.textContent='The selected enquiry is unavailable.';}
        }
        if(signal?.aborted)return;
        messages=[...new Map(combined.map(m=>[m.reference,m])).values()];cursor=data.nextCursor;
        if(feedback.textContent==='Loading enquiries…')feedback.textContent='';
      } catch(e) { if(!signal?.aborted){failure=e;feedback.textContent=e.message || 'Support enquiries could not be loaded.';} }
      finally { busy=false;if(!signal?.aborted){draw();if(!more && wanted)body.querySelector('[data-enquiry="'+wanted+'"]')?.focus({preventScroll:false});} }
    }
    async function change(m) {
      if(busy || signal?.aborted)return;
      busy=true;feedback.textContent='Saving enquiry status…';draw();
      try {
        const saved=await request('/'+m.reference,{method:'PATCH',body:{resolved:!m.resolved,revision:m.revision}});
        if(signal?.aborted)return;
        m.resolved=saved.resolved;m.revision=saved.revision;
        feedback.textContent=m.resolved?'Enquiry marked resolved.':'Enquiry reopened.';
      } catch(e) {if(!signal?.aborted){failure=e;feedback.textContent=e.message || 'The enquiry could not be updated.';}}
      finally {busy=false;if(!signal?.aborted){draw();body.querySelector('[data-enquiry="'+m.reference+'"]')?.focus({preventScroll:true});}}
    }
    void load(false);
    return wrapper;
  }
  function queue({el,request,renderRow,signal}) {
    const box=el('section',{class:'crm-card'}),list=el('ul',{class:'crm-list','aria-label':'Open consumer enquiries'});
    const status=el('p',{class:'ac-note',role:'status'}),button=el('button',{type:'button',class:'ac-button'});
    const seen=new Set();
    let cursor=null, failed=false, busy=false;
    box.append(el('header',{class:'ac-panel-head'},el('h2',{},'Open support enquiries'),shared(el)),status,list,button);
    button.hidden=true;
    async function load(){
      if(busy || signal?.aborted)return;
      busy=true;button.disabled=true;status.textContent='Loading open enquiries…';
      try{
        const data=await request('/support/followups'+(cursor?'?cursor='+encodeURIComponent(cursor):''),{signal});
        if(signal?.aborted)return;
        for(const m of data.followUps)if(!seen.has(m.item)){seen.add(m.item);list.append(renderRow(m));}
        cursor=data.nextCursor;failed=false;status.textContent=seen.size?'':cursor?'No linked enquiries on this page.':'No open linked enquiries.';
      }catch(e){if(!signal?.aborted){failed=true;status.textContent=e.message || 'The support inbox is unavailable.';}}
      finally{busy=false;if(!signal?.aborted){button.disabled=false;button.hidden=!failed && !cursor;button.textContent=failed?'Try again':'Load more enquiries';}}
    }
    button.onclick=load;void load();return box;
  }
  window.AdminCrmAccountSupport={history,queue};
})();
