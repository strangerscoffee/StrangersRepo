// The staff orders page's Email orders tab (src/emailOrders/): drafts Workers AI made from customers' emails to
// sales@, beside the original email. Staff approve a draft by placing it through "New order for a customer"
// (prefilled from the draft); while the trial is on they keep entering email orders by hand and each draft shows
// whether it matches what they entered. Admins also get the settings: on/off, trial, receiving address, the daily AI
// limit, approved senders and recently ignored senders.
(()=>{
 'use strict';
 const {el}=SC;
 const PACK={quarter:'250 g',kilo:'1 kg'};
 const when=at=>new Intl.DateTimeFormat('en-GB',{weekday:'short',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',timeZone:'Europe/London'}).format(at);
 const STATE={reading:['Reading…','preparing'],waiting:['Waiting for approval','ready'],attention:['Needs attention','new'],approved:['Placed','delivered'],dismissed:['Closed','cancelled'],gmail:['Gmail confirmation','preparing']};
 const pill=state=>el('span',{class:'pill '+(STATE[state]?.[1]||'')},STATE[state]?.[0]||state);
 const fromPrevious=()=>el('span',{class:'eo-prev'},'From previous orders');
 function mount(root,{request,toast,openNewOrder,openOrder,dialog,isCurrent}){
  let show='open',data=null,loading=0,detail=null;
  const list=el('div',{class:'eo-list','aria-live':'polite'});
  const banner=el('div',{class:'eo-banner'});
  const showOpen=el('button',{type:'button','aria-pressed':'true',onclick:()=>{show='open';load();}},'Waiting');
  const showDone=el('button',{type:'button','aria-pressed':'false',onclick:()=>{show='done';load();}},'Placed and closed');
  const settingsButton=el('button',{type:'button',class:'btn soft',hidden:true,onclick:()=>openSettings()},'Settings');
  const refresh=el('button',{type:'button',class:'refresh','aria-label':'Refresh email orders',onclick:()=>load()},SC.svgi('<path d="M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-1l2 3M18 17a7 7 0 0 1-12 1l-2-3"/>'));
  root.replaceChildren(el('section',{class:'work-panel glass eo-panel','aria-labelledby':'eoTitle'},
   el('header',{class:'panel-head'},el('div',{},el('h2',{id:'eoTitle'},'Email orders'),el('p',{class:'panel-count',id:'eoCount'})),el('div',{class:'queue-head-actions'},settingsButton,refresh)),
   banner,el('nav',{class:'filters eo-filters','aria-label':'Email orders to show'},showOpen,showDone),list));

  async function load(){
   const request_=++loading;
   showOpen.setAttribute('aria-pressed',String(show==='open'));showDone.setAttribute('aria-pressed',String(show==='done'));
   if(!list.hasChildNodes())list.replaceChildren(SC.skeleton({label:'Loading email orders…',rows:2}));
   try{
    const result=await request('GET','email-orders'+(show==='done'?'?show=done':''));
    if(request_!==loading||!isCurrent())return false;
    data=result;draw();return true;
   }catch(e){
    if(e.quiet||request_!==loading)return false;
    list.replaceChildren(el('p',{class:'edit-error',role:'alert'},e.message),el('button',{type:'button',class:'btn soft',onclick:()=>load()},'Try again'));
    return false;
   }
  }
  function draw(){
   settingsButton.hidden=!data.admin;
   const notes=[];
   if(!data.enabled)notes.push(el('p',{class:'account-banner review eo-off'},'Email orders are switched off: nothing new arrives here.'+(data.admin?' Turn them on in Settings.':'')));
   if(data.trial)notes.push(el('p',{class:'account-banner eo-trial'},el('b',{},'Trial. '),'Keep entering email orders by hand as usual. Each draft here shows whether it matches what was entered, so we can check it before switching to approving drafts.'));
   banner.replaceChildren(...notes);
   const emails=data.emails;
   root.querySelector('#eoCount').textContent=show==='open'?`${emails.filter(e=>e.state!=='gmail').length} waiting`:`Last ${emails.length}`;
   if(!emails.length){list.replaceChildren(el('p',{class:'empty'},show==='open'?'No email orders waiting.':'None yet.'));return;}
   list.replaceChildren(...emails.map(row));
  }
  function enteredChip(e){
   if(!e.trial||!('entered' in e)||e.state==='gmail')return null;
   if(!e.entered)return el('span',{class:'eo-chip'},'Not entered by hand yet');
   return el('span',{class:'eo-chip '+(e.entered.same?'ok':'warn')},(e.entered.same?'✓ Matches ':'≠ Differs from ')+e.entered.orderId.slice(0,11)+'…');
  }
  function row(e){
   if(e.state==='gmail')return el('div',{class:'eo-row eo-gmail'},el('div',{},el('b',{},'Gmail forwarding confirmation'),el('span',{class:'row-meta'},when(e.receivedAt))),
    el('p',{class:'hint'},'Gmail sent this when the receiving address was added. Use the confirmation code or link below in Gmail’s forwarding settings.'),el('pre',{class:'eo-body'},e.body));
   const business=e.customerId?(e.candidates.find(c=>c.id===e.customerId)?.business||e.fromName||e.from):e.candidates.length>1?e.candidates.map(c=>c.business).join(' or '):e.fromName||e.from;
   return el('button',{type:'button',class:'order-row eo-row','data-email-id':e.id,onclick:()=>openEmail(e.id)},
    el('span',{class:'eo-main'},el('b',{},business),el('span',{class:'row-meta'},[when(e.receivedAt),e.subject||'(no subject)'].join(' · ')),
     e.summary?el('span',{class:'eo-summary'},e.summary):null,
     e.problems[0]?el('span',{class:'eo-problem'},e.problems[0]+(e.problems.length>1?` (+${e.problems.length-1} more)`:'')):null,
     e.state==='approved'?el('span',{class:'row-meta'},`Placed as ${e.orderId} by ${e.approvedBy}`):e.state==='dismissed'?el('span',{class:'row-meta'},e.dismissedBy==='Automatic'?`Closed automatically: ${e.dismissedReason}`:`Closed by ${e.dismissedBy}: ${e.dismissedReason}`):null,
     enteredChip(e)),
    el('span',{class:'row-end'},pill(e.state),e.bags?el('span',{class:'row-meta'},`${e.bags} bag${e.bags===1?'':'s'}`):null));
  }

  async function openEmail(id){
   detail={id};
   dialog.title.textContent='Email order';
   dialog.body.replaceChildren(SC.skeleton({label:'Loading the email…',rows:3}));
   dialog.foot.replaceChildren(el('button',{type:'button',class:'btn soft',onclick:()=>dialog.close()},'Close'));
   dialog.open();
   try{
    const result=await request('GET','email-orders/'+id);
    if(detail?.id!==id)return;
    detail={id,...result};drawDetail();
   }catch(e){if(!e.quiet&&detail?.id===id)dialog.body.replaceChildren(el('p',{class:'edit-error',role:'alert'},e.message));}
  }
  function drawDetail(){
   const {email:e,products}=detail,d=e.draft;
   const title=id=>products[id]?.title||id;
   const grindLabel=(id,g)=>products[id]?.grinds.find(x=>x.id===g)?.label||g;
   const original=el('section',{class:'eo-original','aria-labelledby':'eoOriginalTitle'},el('h3',{id:'eoOriginalTitle'},'The email'),
    el('dl',{class:'eo-meta'},el('dt',{},'From'),el('dd',{},`${e.fromName?e.fromName+' ':''}<${e.from}>`,e.verified?null:el('span',{class:'eo-chip warn'},'Sender not verified')),
     el('dt',{},'Received'),el('dd',{},when(e.receivedAt)),el('dt',{},'Subject'),el('dd',{},e.subject||'(no subject)'),
     e.attachments?el('dt',{},'Attachments'):null,e.attachments?el('dd',{},`${e.attachments} (not read: check them in the sales inbox)`):null),
    el('pre',{class:'eo-body'},e.body||'(no text)'));
   const parts=[];
   if(e.problems.length)parts.push(el('div',{class:'account-banner review eo-problems',role:'note'},el('b',{},'Needs attention'),el('ul',{},...e.problems.map(p=>el('li',{},p)))));
   if(e.candidates.length>1&&['waiting','attention'].includes(e.state)){
    const pick=el('select',{'aria-label':'Business'},...e.candidates.map(c=>el('option',{value:c.id,selected:c.id===e.customerId},c.business)));
    parts.push(el('div',{class:'eo-choose'},el('label',{class:'field'},el('span',{},'Which business is this for?'),pick),
     el('button',{type:'button',class:'btn soft',onclick:()=>act('read-again',{customerId:pick.value},'Read again for '+pick.selectedOptions[0].textContent)},'Read again for this business')));
   }
   if(d){
    parts.push(el('h3',{},'Draft order'),d.summary?el('p',{class:'hint'},d.summary):null);
    parts.push(el('ul',{class:'eo-lines'},...d.lines.map(l=>el('li',{},
     el('b',{},`${l.quantity} × ${title(l.productId)}`),' ',el('span',{},`${PACK[l.pack]}${l.packFrom==='guess'?' (not said)':''} · ${grindLabel(l.productId,l.grind)}${l.grindFrom==='guess'?' (not said)':''}`),
     l.coffee==='check'?el('span',{class:'eo-chip warn'},'Check'):null,(l.packFrom==='previous'||l.grindFrom==='previous'||l.coffee==='previous')?fromPrevious():null,
     l.said?el('span',{class:'row-meta eo-said'},'Email: “'+l.said+'”'):el('span',{class:'row-meta eo-said'},'Added by staff'))),
     ...d.unmatched.map(u=>el('li',{class:'eo-unmatched'},el('b',{},`${u.quantity} × not matched`),el('span',{class:'row-meta eo-said'},'Email: “'+u.said+'”')))));
    const facts=[['Fulfilment',d.delivery,d.deliveryFrom],['Location',d.locationName||(d.locationId==='primary'?'Main location':d.locationId),d.locationFrom]];
    parts.push(el('dl',{class:'eo-meta'},...facts.flatMap(([k,v,from])=>[el('dt',{},k),el('dd',{},v,from==='previous'?fromPrevious():from==='guess'?el('span',{class:'row-meta'},' (not said)'):null)]),
     d.reference?[el('dt',{},'Reference'),el('dd',{},d.reference)]:[],d.customerNote?[el('dt',{},'Notes'),el('dd',{},d.customerNote)]:[]));
    if(d.edited)parts.push(el('p',{class:'row-meta eo-edited'},`Changed by ${d.edited.by}, ${when(d.edited.at)}.`));
    if(d.fromPrevious.length)parts.push(el('p',{class:'hint'},el('span',{class:'eo-prev'},'From previous orders'),' '+d.fromPrevious.join('; ')+'. The email didn’t say, so these follow what they ordered before.'));
   }else if(e.state==='reading')parts.push(el('p',{class:'hint'},'Still reading this email. Refresh in a minute.'));
   if(e.duplicates.length)parts.push(el('p',{class:'account-banner review'},'Possible duplicate of '+e.duplicates.map(x=>x.orderId||'an email from '+when(x.createdAt)).join(', ')+'.'));
   if(e.trial&&'entered' in e){
    parts.push(el('h3',{},'Trial check'));
    if(!e.entered)parts.push(el('p',{class:'hint'},'No order has been entered by hand for this business yet.'));
    else parts.push(el('p',{class:e.entered.same?'eo-chip ok':'eo-chip warn'},e.entered.same?`Matches ${e.entered.orderId}, entered ${when(e.entered.createdAt)}.`:`Differs from ${e.entered.orderId}, entered ${when(e.entered.createdAt)}:`),
     e.entered.differences.length?el('ul',{class:'eo-diff'},...e.entered.differences.map(x=>el('li',{},x))):null);
   }
   if(e.state==='approved')parts.push(el('p',{class:'account-banner'},`Placed as ${e.orderId} by ${e.approvedBy}, ${when(e.approvedAt)}.`));
   if(e.state==='dismissed')parts.push(el('p',{class:'account-banner'},e.dismissedBy==='Automatic'?`Closed automatically, ${when(e.dismissedAt)}: ${e.dismissedReason}. Reopen it if it is an order.`:`Closed by ${e.dismissedBy}, ${when(e.dismissedAt)}: ${e.dismissedReason}`));
   dialog.body.replaceChildren(el('div',{class:'eo-detail'},original,el('section',{class:'eo-draft','aria-label':'Draft order'},...parts)));
   const actions=[];
   const open_=['waiting','attention'].includes(e.state);
   if(open_){
    actions.push(el('button',{type:'button',class:'btn soft',onclick:()=>dismissForm()},'Close without placing'));
    actions.push(el('button',{type:'button',class:'btn soft',onclick:()=>act('read-again',{},'Read again')},'Read again'));
    if(detail.edit)actions.push(el('button',{type:'button',class:'btn soft','data-eo-edit':'',onclick:()=>editDraft()},'Edit draft'));
    if(!data?.trial)actions.push(el('button',{type:'button',class:'btn',onclick:()=>review()},'Review and place order'));
   }
   if(e.state==='dismissed')actions.push(el('button',{type:'button',class:'btn soft',onclick:()=>act('reopen',{},'Reopened')},'Reopen'));
   if(e.state==='approved'&&e.orderId)actions.push(el('button',{type:'button',class:'btn soft',onclick:()=>{dialog.close();openOrder(e.orderId);}},'Open the order'));
   dialog.foot.replaceChildren(el('button',{type:'button',class:'btn soft',onclick:()=>dialog.close()},'Close'),el('div',{class:'edit-actions'},...actions));
  }
  // Staff correct the draft here (coffee, size, grind, bags, fulfilment, location, reference, notes). The server
  // checks it against what the business can order; the trial check and Review and place order use the result.
  function editDraft(){
   const {email:e,edit}=detail,d=e.draft;
   const coffee=id=>edit.coffees.find(c=>c.id===id);
   const lines=d.lines.map(l=>({productId:l.productId,pack:l.pack,grind:l.grind,quantity:l.quantity,said:l.said}));
   const list=el('div',{class:'eo-edit-lines'});
   const fulfilment=el('select',{'aria-label':'Fulfilment'},...edit.fulfilment.map(f=>el('option',{value:f,selected:f===d.delivery},f)));
   const location=el('select',{'aria-label':'Location'},...edit.locations.map(l=>el('option',{value:l.id,selected:l.id===d.locationId},l.name)));
   const reference=el('input',{maxlength:'80',value:d.reference||'','aria-label':'Reference'});
   const note=el('textarea',{maxlength:'1000',rows:'2','aria-label':'Notes'},d.customerNote||'');
   const err=el('p',{class:'edit-error',role:'alert',hidden:true});
   const fix=l=>{const c=coffee(l.productId);if(!c)return;if(!c.packs.includes(l.pack))l.pack=c.packs.includes('kilo')?'kilo':c.packs[0];if(!c.grinds.some(g=>g.id===l.grind))l.grind=c.grinds[0]?.id||'beans';};
   const drawLines=()=>{
    list.replaceChildren(...lines.map((l,i)=>{
     if(!coffee(l.productId))l.productId=edit.coffees[0].id;
     fix(l);const c=coffee(l.productId),n=i+1;
     return el('div',{class:'eo-edit-line','data-line':String(i)},
      el('label',{class:'field eo-edit-coffee'},el('span',{},'Coffee '+n),el('select',{'data-field':'coffee',onchange:ev=>{l.productId=ev.target.value;fix(l);drawLines();}},
       ...edit.coffees.map(x=>el('option',{value:x.id,selected:x.id===l.productId},x.title+(x.whiteLabel?' (white label)':'')+(x.inStock?'':' (out of stock)'))))),
      el('label',{class:'field'},el('span',{},'Bag size'),el('select',{'data-field':'pack',onchange:ev=>{l.pack=ev.target.value;}},...c.packs.map(p=>el('option',{value:p,selected:p===l.pack},PACK[p])))),
      el('label',{class:'field'},el('span',{},'Grind'),el('select',{'data-field':'grind',onchange:ev=>{l.grind=ev.target.value;}},...c.grinds.map(g=>el('option',{value:g.id,selected:g.id===l.grind},g.label)))),
      el('label',{class:'field eo-edit-qty'},el('span',{},'Bags'),el('input',{type:'number',min:'1',max:'999',step:'1',inputmode:'numeric',value:String(l.quantity),'data-field':'quantity',oninput:ev=>{l.quantity=Number(ev.target.value);}})),
      el('button',{type:'button',class:'btn soft sm eo-edit-remove','aria-label':'Remove coffee '+n,onclick:()=>{lines.splice(i,1);drawLines();}},'Remove'),
      l.said?el('span',{class:'row-meta eo-said'},'Email: “'+l.said+'”'):null);
    }));
   };
   drawLines();
   const add=el('button',{type:'button',class:'btn soft','data-eo-add':'',onclick:()=>{lines.push({productId:edit.coffees[0].id,pack:'kilo',grind:'',quantity:1,said:''});drawLines();list.lastElementChild?.querySelector('select')?.focus();}},'Add a coffee');
   const unmatched=d.unmatched.length?el('div',{class:'account-banner review'},el('b',{},'Not matched in the email'),el('ul',{},...d.unmatched.map(u=>el('li',{},`${u.quantity} × “${u.said}”`))),el('small',{},'Add these with Add a coffee if they’re part of the order.')):null;
   dialog.body.querySelector('.eo-draft').replaceChildren(...[el('h3',{},'Edit draft'),unmatched,list,add,
    el('div',{class:'eo-edit-more'},el('label',{class:'field'},el('span',{},'Fulfilment'),fulfilment),edit.locations.length>1?el('label',{class:'field'},el('span',{},'Location'),location):null,
     el('label',{class:'field'},el('span',{},'Reference'),reference),el('label',{class:'field eo-edit-note'},el('span',{},'Notes'),note)),err].filter(Boolean));
   const save=el('button',{type:'button',class:'btn','data-eo-save':'',onclick:async()=>{
    err.hidden=true;
    for(const b of dialog.foot.querySelectorAll('button'))b.disabled=true;
    try{
     await request('POST',`email-orders/${e.id}/draft`,{ifVersion:e.version,lines:lines.map(({productId,pack,grind,quantity})=>({productId,pack,grind,quantity})),
      delivery:fulfilment.value,locationId:edit.locations.length>1?location.value:(edit.locations[0]?.id||d.locationId),reference:reference.value,customerNote:note.value});
     detail={id:e.id,...await request('GET','email-orders/'+e.id)};drawDetail();toast('Draft saved');load();
    }catch(error){
     if(error.quiet)return;
     for(const b of dialog.foot.querySelectorAll('button'))b.disabled=false;
     err.textContent=error.message;err.hidden=false;
     if(error.status===409){const again=await request('GET','email-orders/'+e.id).catch(()=>null);if(again){detail={id:e.id,...again};drawDetail();toast(error.message);}load();}
    }
   }},'Save draft');
   dialog.foot.replaceChildren(el('button',{type:'button',class:'btn soft',onclick:()=>drawDetail()},'Cancel'),el('div',{class:'edit-actions'},save));
   list.querySelector('select')?.focus();
  }
  function review(){
   const {email:e}=detail,d=e.draft;
   const customer=e.customerId?{id:e.customerId,business:e.candidates.find(c=>c.id===e.customerId)?.business||''}:null;
   dialog.close();
   openNewOrder(customer,{emailOrderId:e.id,lines:d?.lines||[],delivery:d?.delivery||'',locationId:d?.locationId||'',reference:d?.reference||'',note:d?.customerNote||''});
  }
  function dismissForm(){
   const reasons=['Entered by hand','Not an order','Duplicate','Other'];
   const pick=el('select',{'aria-label':'Why'},...reasons.map(r=>el('option',{value:r},r)));
   const other=el('input',{maxlength:'280','aria-label':'Reason',placeholder:'Say why (optional for the first three)'});
   dialog.foot.replaceChildren(el('div',{class:'eo-dismiss'},el('label',{class:'field'},el('span',{},'Close without placing an order'),pick),other),
    el('div',{class:'edit-actions'},el('button',{type:'button',class:'btn soft',onclick:()=>drawDetail()},'Back'),
     el('button',{type:'button',class:'btn',onclick:()=>{const reason=[pick.value,other.value.trim()].filter(Boolean).join(': ');if(pick.value==='Other'&&!other.value.trim()){other.focus();return;}act('dismiss',{reason},'Closed');}},'Close it')));
   pick.focus();
  }
  async function act(action,body,done){
   const {email:e}=detail;
   for(const b of dialog.foot.querySelectorAll('button'))b.disabled=true;
   try{
    const result=await request('POST',`email-orders/${e.id}/${action}`,{ifVersion:e.version,...body});
    detail={...detail,email:result.email};
    if(action==='read-again'){const again=await request('GET','email-orders/'+e.id);detail={id:e.id,...again};}
    drawDetail();toast(done);load();
   }catch(error){
    if(error.quiet)return;
    toast(error.message);
    if(error.status===409){const again=await request('GET','email-orders/'+e.id).catch(()=>null);if(again){detail={id:e.id,...again};drawDetail();}load();}
    else drawDetail();
   }
  }

  // ---- Settings (admins) ----------------------------------------------------------------------------------------
  async function openSettings(){
   dialog.title.textContent='Email order settings';
   dialog.body.replaceChildren(SC.skeleton({label:'Loading settings…',rows:3}));
   dialog.foot.replaceChildren(el('button',{type:'button',class:'btn soft',onclick:()=>dialog.close()},'Close'));
   dialog.open();
   try{drawSettings(await request('GET','email-orders/settings'));}
   catch(e){if(!e.quiet)dialog.body.replaceChildren(el('p',{class:'edit-error',role:'alert'},e.message));}
  }
  function drawSettings(s){
   const c=s.settings;
   const on=el('input',{type:'checkbox',class:'switch',checked:c.enabled}),trial=el('input',{type:'checkbox',class:'switch',checked:c.trial});
   const address=el('input',{type:'email',maxlength:'250',value:c.address,placeholder:'orders@in.staffstrangerscoffee.com',autocomplete:'off'});
   const limit=el('input',{type:'number',min:'0',max:'9500',step:'100',value:String(c.dailyNeurons),inputmode:'numeric'});
   const err=el('p',{class:'edit-error',role:'alert',hidden:true});
   const save=el('button',{type:'button',class:'btn',onclick:async()=>{
    save.disabled=true;err.hidden=true;
    try{drawSettings(await request('PUT','email-orders/settings',{ifVersion:c.version,enabled:on.checked,trial:trial.checked,address:address.value.trim(),dailyNeurons:Number(limit.value)}));toast('Email order settings saved');load();}
    catch(e){if(e.quiet)return;save.disabled=false;err.textContent=e.message;err.hidden=false;if(e.status===409)openSettings();}
   }},'Save settings');
   const used=s.usage;
   const sender=el('input',{type:'email',maxlength:'250',placeholder:'name@business.co.uk','aria-label':'Address to approve'});
   const search=el('input',{type:'text',maxlength:'120',placeholder:'Find the business','aria-label':'Business this address orders for'});
   const found=el('div',{class:'eo-found'});let chosen=null,searchTimer=0;
   search.oninput=()=>{clearTimeout(searchTimer);chosen=null;searchTimer=setTimeout(async()=>{
    const q=search.value.trim();if(!q){found.replaceChildren();return;}
    try{const r=await request('GET','customers?q='+encodeURIComponent(q));found.replaceChildren(...r.customers.slice(0,8).map(x=>el('button',{type:'button',class:'btn soft sm',onclick:()=>{chosen=x;search.value=x.business;found.replaceChildren();}},x.business)));}catch{}
   },250);};
   const addErr=el('p',{class:'edit-error',role:'alert',hidden:true});
   const add=el('button',{type:'button',class:'btn soft',onclick:async()=>{
    addErr.hidden=true;
    if(!chosen){addErr.textContent='Choose the business from the list.';addErr.hidden=false;return;}
    try{const r=await request('POST','email-orders/senders',{email:sender.value.trim(),customerId:chosen.id});drawSettings({...s,...r});toast('Address approved');}
    catch(e){if(!e.quiet){addErr.textContent=e.message;addErr.hidden=false;}}
   }},'Approve address');
   const remove=async email=>{try{const r=await request('DELETE','email-orders/senders/'+encodeURIComponent(email));drawSettings({...s,...r});toast('Address removed');}catch(e){if(!e.quiet)toast(e.message);}};
   dialog.body.replaceChildren(el('div',{class:'eo-settings'},
    el('section',{},el('h3',{},'Switches'),
     el('label',{class:'check'},el('span',{},el('b',{},'Email orders on'),el('small',{},'Read emails from customers and make drafts.')),on),
     el('label',{class:'check'},el('span',{},el('b',{},'Trial'),el('small',{},'Staff keep entering email orders by hand; drafts can’t be placed and show whether they match.')),trial),
     el('label',{class:'field'},el('span',{},'Receiving address (Cloudflare Email Routing)'),address,el('small',{},'Only mail sent to this address is read. Leave empty to accept any address routed to the website.')),
     el('label',{class:'field'},el('span',{},'Daily AI limit (neurons)'),limit,el('small',{},`Workers AI’s free allowance is 10,000 a day. Used today: ${used.neurons} in ${used.calls} email${used.calls===1?'':'s'} (about 100 each). At the limit, emails wait for someone to enter them by hand.`)),
     err),
    el('section',{},el('h3',{},'Approved senders'),el('p',{class:'hint'},'Each business’s order email and accounts email are already accepted. Add other addresses a business orders from.'),
     s.senders.length?el('ul',{class:'eo-senders'},...s.senders.map(x=>el('li',{},el('span',{},el('b',{},x.email),' → '+x.business),el('button',{type:'button',class:'btn soft sm',onclick:()=>remove(x.email)},'Remove')))):el('p',{class:'hint'},'None added.'),
     el('div',{class:'eo-add'},sender,search,found,add,addErr)),
    el('section',{},el('h3',{},'Recently ignored'),el('p',{class:'hint'},'Not from a customer’s address, so nothing was read. Sender and subject only, kept 14 days.'),
     s.ignored.length?el('ul',{class:'eo-ignored'},...s.ignored.map(x=>el('li',{},el('span',{},el('b',{},x.from),' · '+(x.subject||'(no subject)')+' · '+when(x.receivedAt)+' · '+x.reason),
      x.from.includes('@')?el('button',{type:'button',class:'btn soft sm',onclick:()=>{sender.value=x.from;search.focus();}},'Approve…'):null))):el('p',{class:'hint'},'Nothing ignored in the last 14 days.'))));
   dialog.foot.replaceChildren(el('button',{type:'button',class:'btn soft',onclick:()=>dialog.close()},'Close'),save);
  }
  return {load,openEmail};
 }
 window.SCEmailOrders={mount};
})();
