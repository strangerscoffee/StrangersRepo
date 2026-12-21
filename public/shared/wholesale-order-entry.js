// The Staff dialog and the Admin sheet own their own navigation, session and API.
// They share the order form and receipt recovery, including old Staff attempts.
(()=>{
 'use strict';
 const pendingPrefix=owner=>'sc.staffOrders.pending.'+owner+'.';
 // Saved orders can still contain 500 g bags. New choices always come from the live catalogue.
 const PACK={quarter:{label:'250 g',grams:250},half:{label:'500 g',grams:500},kilo:{label:'1 kg',grams:1000}};
 const MAX_BAGS=999, MAX_LINES=150;
 const BIKE_DELIVERY='Local bike delivery';
 const {el,svgi}=SC;
 function savedAttempts(owner){
  const prefix=pendingPrefix(owner),found=[];
  for(let i=0;i<localStorage.length;i++){
   const key=localStorage.key(i);if(!key?.startsWith(prefix))continue;
   const p=JSON.parse(localStorage.getItem(key)), payload=p?.payload;
   if(p?.identity!==owner||typeof p.business!=='string'||typeof payload?.customerId!=='string'||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(payload.requestId)||key!==prefix+payload.requestId||
      !Array.isArray(payload.lines)||!payload.lines.length||payload.lines.some(line=>!Number.isInteger(line?.quantity))){
    throw new Error('Saved order recovery data needs checking. Check recent orders before placing another.');
   }
   found.push(p);
  }
  return found.sort((a,b)=>(a.at||0)-(b.at||0));
 }
 function orderEntry({root,identity,request,weight,toast,close,placed,pendingChanged}){
  const $=id=>root.querySelector('#'+CSS.escape(id));
  let draft=null;
  const active=(current=draft)=>!!current&&current===draft&&current.owner===identity()&&root.isConnected;
  function reset(){
   clearTimeout(draft?.timer);
   draft=null;
  }
  $('newOrderForm').addEventListener('submit',event=>event.preventDefault());
  const pendingKey=p=>pendingPrefix(p.identity)+p.payload.requestId;
  function retainAttempt(p){localStorage.setItem(pendingKey(p),JSON.stringify(p));pendingChanged?.();}
  function removeAttempt(p){
   if(p.identity!==identity())return;
   const key=pendingKey(p),saved=JSON.parse(localStorage.getItem(key)||'null');
   if(saved?.identity===p.identity&&saved.payload?.requestId===p.payload.requestId){localStorage.removeItem(key);pendingChanged?.();}
  }
  // Taking an order for a customer who emailed, phoned or came to the door. Bags and grinds only: the catalogue's
  // prices apply, as on the ordering site. One request ID per order, kept if the answer is lost, so a retry can't
  // place it twice.
  // prefill: an email order's draft (the Email orders tab), {emailOrderId, lines, delivery, locationId, reference,
  // note}: applied once the customer's catalogue has loaded, and sent as emailOrderId so the email is marked placed.
  function newOrder(customer,prefill=null){
   reset();
   const owner=identity();
   if(!owner||!root.isConnected)return;
   try{
    const p=savedAttempts(owner)[0];
    if(p){draft={owner,customer:{id:p.payload.customerId,business:p.business},pending:{...p,uncertain:true},sending:false,error:''};drawNewOrder();return;}
   }catch(e){
    const error=e instanceof SyntaxError?'Saved order recovery data is unreadable.':e instanceof DOMException?'Enable browser storage before placing orders, so an interrupted order can be recovered.':e.message;
    draft={owner,blockedRecovery:true,error,sending:false};drawNewOrder();return;
   }
   draft={owner,customer:customer||null,catalogue:null,lines:[],source:'Email',onTab:false,delivery:'Roastery collection',locationId:null,reference:'',note:'',emailCustomer:true,requestId:crypto.randomUUID(),sending:false,error:'',search:'',searchRequest:0,prefill};
   drawNewOrder();
   if(customer)chooseCustomer(customer);else $('newOrderForm').querySelector('input')?.focus();
  }
  function searchOrderCustomers(current,immediate=false){
   const results=$('noFound');
   const searchId=++current.searchRequest,q=current.search.trim();
   const isCurrent=()=>active(current)&&!current.customer&&current.searchRequest===searchId;
   clearTimeout(current.timer);
   results.setAttribute('aria-busy','true');
   results.replaceChildren(SC.skeleton({label:q?'Searching customers…':'Loading customers…',rows:2}));
   const load=async()=>{
    if(!isCurrent())return;
    try{
     const data=await request('GET','customers'+(q?'?q='+encodeURIComponent(q):''));
     if(!isCurrent())return;
     const matches=data.customers.slice(0,30);
     if(!matches.length){results.replaceChildren(el('p',{class:'empty',role:'status'},q?'No matching customers.':'No customers yet.'));return;}
     results.replaceChildren(...matches.map(x=>el('button',{type:'button',class:'order-row',disabled:x.status==='On hold',onclick:()=>chooseCustomer(x)},
      el('span',{},el('b',{},x.business),el('span',{class:'row-meta'},[x.contact,x.locations?.[0]?.postcode].filter(Boolean).join(' · '))),
      el('span',{class:'row-end'},x.status==='On hold'?el('span',{class:'pill on-hold'},'On hold'):svgi('<path d="m9 6 6 6-6 6"/>')))));
     if(data.more||data.customers.length>matches.length)results.prepend(el('p',{class:'hint no-search-limit',role:'status'},
      `Showing the first ${matches.length} customers. Narrow your search for more matches.`));
    }catch(e){
     if(!e.quiet&&isCurrent())results.replaceChildren(el('p',{class:'edit-error',role:'alert'},e.message),
      el('button',{type:'button',class:'btn soft no-retry',onclick:()=>{searchOrderCustomers(current,true);$('noSearch').focus();}},'Retry search'));
    }finally{
     if(isCurrent())results.setAttribute('aria-busy','false');
    }
   };
   if(immediate)void load();else current.timer=setTimeout(load,250);
  }
  async function chooseCustomer(c){
   const current=draft;
   current.customer=c;current.catalogue=null;current.lines=[];current.error='';
   const catalogueId=current.requestId=crypto.randomUUID();drawNewOrder();
   try{
    const data=await request('GET','catalogue?customer='+encodeURIComponent(c.id));
    if(!active(current)||current.requestId!==catalogueId||current.customer?.id!==c.id)return;
    // A customer selected from an earlier search may have moved, changed contact or been put on hold.
    const customer=data.customer;
    if(customer?.id!==c.id||!Number.isSafeInteger(customer.version)||!Array.isArray(customer.locations)||!Array.isArray(data.products)){
     throw new Error('Could not verify this customer’s current details. Retry the catalogue.');
    }
    current.customer=customer;
    if(customer.status==='On hold')throw new Error(`${customer.business} is on hold. Choose another customer or retry when the hold is lifted.`);
    current.locationId=customer.locations.find(l=>l.id===customer.defaultLocationId)?.id||customer.locations[0]?.id||'primary';
    current.emailCustomer=!!customer.email&&current.source==='Email';
    current.catalogue=data;current.lines=[blankLine()];
    const pre=current.prefill;
    if(pre){
     const lines=(pre.lines||[]).filter(l=>data.products.some(p=>p.id===l.productId&&p.inStock)).map(l=>{
      const p=data.products.find(x=>x.id===l.productId);
      return {productId:p.id,pack:p.packs.includes(l.pack)?l.pack:p.packs[0],grind:p.grinds.some(g=>g.id===l.grind)?l.grind:p.grinds[0]?.id||'beans',quantity:l.quantity};
     });
     if(lines.length)current.lines=lines;
     const delivery=pre.delivery==='Roastery collection'?pre.delivery:pre.delivery===BIKE_DELIVERY&&customer.localBikeDelivery?BIKE_DELIVERY:pre.delivery?(customer.localBikeDelivery?BIKE_DELIVERY:'Delivery'):'';
     if(delivery)current.delivery=delivery;
     if(customer.locations.some(l=>l.id===pre.locationId))current.locationId=pre.locationId;
     current.reference=pre.reference||'';current.note=pre.note||'';current.source='Email';current.emailCustomer=!!customer.email;
    }
    drawNewOrder();
    $('noCoffee-1')?.focus({preventScroll:true});
   }catch(e){if(!e.quiet&&active(current)&&current.requestId===catalogueId){current.error=e.message;drawNewOrder();}}
  }
  function blankLine(st=draft){const p=st.catalogue?.products.find(p=>p.inStock);return {productId:p?.id||'',pack:p?.packs.includes('kilo')?'kilo':p?.packs[0]||'kilo',grind:p?.grinds[0]?.id||'beans',quantity:1};}
  const productOf=(id,st=draft)=>st?.catalogue?.products.find(p=>p.id===id);
  // Use the same bounds and variant grouping as wholesale order creation.
  // Never silently drop a row or substitute a different number of bags.
  function bagError(lines){
   if(!lines.length)return 'Add at least one bag.';
   const counts=new Map();
   for(const {productId,pack,grind,quantity} of lines){
    if(!productId)return 'Choose a coffee that is in stock.';
    if(!Number.isInteger(quantity)||quantity<1||quantity>MAX_BAGS)return `Enter 1 to ${MAX_BAGS} whole bags per line.`;
    const key=[productId,pack,grind].join('/');
    const count=(counts.get(key)||0)+quantity;
    if(count>MAX_BAGS)return `Limit each coffee, bag size and grind to ${MAX_BAGS} bags.`;
    counts.set(key,count);
   }
   return '';
  }
  const hasAddress=loc=>!!(loc?.address?.trim()&&loc.postcode?.trim());
  function entryError(){
   const bags=bagError(draft.lines);
   if(bags)return bags;
   const loc=draft.customer.locations?.find(l=>l.id===draft.locationId);
   return draft.delivery!=='Roastery collection'&&!hasAddress(loc)?'Delivery needs an address and postcode.':'';
  }
  const draftGrams=()=>draft.lines.reduce((sum,l)=>sum+(productOf(l.productId)?(PACK[l.pack]?.grams||0)*(Number(l.quantity)||0):0),0);
  const draftBags=()=>draft.lines.reduce((sum,l)=>sum+(productOf(l.productId)?Number(l.quantity)||0:0),0);
  function lineRow(line,i,st=draft,redraw=drawNewOrder,changed=drawTotals){
   const p=productOf(line.productId,st),taking=st===draft;
   const coffeePrefix=taking?'noCoffee-':'amendCoffee-';
   const coffee=el('select',{id:coffeePrefix+(i+1),'aria-label':`Coffee ${i+1}`,onchange:()=>{line.productId=coffee.value;const np=productOf(line.productId,st);if(np){if(!np.packs.includes(line.pack))line.pack=np.packs[0];if(!np.grinds.some(g=>g.id===line.grind))line.grind=np.grinds[0]?.id||'beans';}redraw(true);}},
    ...st.catalogue.products.map(x=>el('option',{value:x.id,disabled:!x.inStock,...(x.id===line.productId?{selected:true}:{})},x.title+(x.yours?' (their coffee)':'')+(x.decaf?' · decaf':'')+(x.retired?' · no longer listed':x.inStock?'':' · out of stock'))));
   const size=el('select',{'aria-label':`Bag size for coffee ${i+1}`,onchange:()=>{line.pack=size.value;changed()}},...(p?.packs||['kilo']).map(k=>el('option',{value:k,...(k===line.pack?{selected:true}:{})},PACK[k].label)));
   const grind=el('select',{'aria-label':`Grind for coffee ${i+1}`,onchange:()=>{line.grind=grind.value;changed()}},...(p?.grinds||[]).map(g=>el('option',{value:g.id,...(g.id===line.grind?{selected:true}:{}),...(g.hint?{title:g.hint}:{})},g.label)));
   // Keep a saved option visible only on its own line. Otherwise the browser shows
   // the first listed option, even though the unchanged order still has the old value.
   if(!taking&&p){
    if(!p.packs.includes(line.pack)){
     size.prepend(el('option',{value:line.pack,disabled:true},PACK[line.pack]?.label||line.pack));
     size.value=line.pack;
    }
    if(!p.grinds.some(g=>g.id===line.grind)){
     grind.prepend(el('option',{value:line.grind,disabled:true},line.grindLabel||line.grind));
     grind.value=line.grind;
    }
   }
   const qty=el('input',{type:'number',required:true,min:'1',max:String(MAX_BAGS),step:'1',inputmode:'numeric',value:String(line.quantity),'aria-label':`Bags of coffee ${i+1}`,oninput:()=>{line.quantity=qty.value===''?'':qty.valueAsNumber;changed()}});
   const coffeeField=el('label',{class:'field no-coffee'},el('span',{},'Coffee'),coffee);
   const bagField=el('label',{class:'field'},el('span',{},'Bag size'),size);
   const grindField=el('label',{class:'field no-grind'},el('span',{},'Grind'),grind);
   const qtyField=el('label',{class:'field no-qty'},el('span',{},'Bags'),qty);
   const remove=st.lines.length>1?el('button',{type:'button',class:'btn soft sm no-remove','aria-label':`Remove coffee ${i+1}`,onclick:()=>{
    st.lines.splice(i,1);redraw();
    document.getElementById(coffeePrefix+Math.min(i+1,st.lines.length))?.focus({preventScroll:true});
   }},'Remove'):null;
   if(!taking)return el('div',{class:'no-line'},coffeeField,bagField,grindField,qtyField,remove);
   return el('div',{class:'no-line no-coffee-card'},
    el('div',{class:'no-line-heading'},el('b',{},`Coffee ${i+1}`),p?.yours?el('span',{class:'pill preparing'},'Customer’s coffee'):null,remove),
    coffeeField,el('div',{class:'no-line-options'},bagField,grindField,qtyField));
  }
  function drawTotals(){
   const box=$('noTotals');if(!box||!draft?.catalogue)return;
   const error=entryError(),bags=draftBags();
   if(error)box.replaceChildren(el('span',{class:'no-short'},error));
   else box.replaceChildren(el('b',{},`${bags} ${bags===1?'bag':'bags'} · ${weight(draftGrams())}`),el('span',{class:'hint'},draft.delivery));
   const place=$('placeOrder');if(place)place.disabled=draft.sending||!!error;
  }
  function drawNewOrder(keepFocus=false){
   if(!active())return;
   if(draft.pending||draft.blockedRecovery){
    const p=draft.pending;
    $('newOrderForm').replaceChildren(el('h3',{},p?'Check submitted order':'Order recovery unavailable'),
     p?el('p',{},`${p.business} · ${p.payload.lines.reduce((n,l)=>n+l.quantity,0)} bags`):'',
     el('p',{class:'hint'},p?'Check this order again before placing another. You can close this window and return to the same request on this device.':'Recovery details could not be verified. Check recent orders before trying to place another.'),
     draft.closePrompt?el('p',{class:'detail-note'},'If this order was already saved, it will be recovered. Otherwise the unplaced request will be closed so a delayed copy cannot arrive later. You can then review a new order.'):'',
     draft.error?el('p',{class:'edit-error',role:'alert'},draft.error):'');
    const actions=[el('button',{type:'button',class:'btn soft',onclick:()=>close()},'Keep for later')];
    if(p&&!draft.removedConfirmed)actions.push(el('button',{type:'button',class:'btn soft',disabled:draft.sending,onclick:()=>{draft.closePrompt=!draft.closePrompt;drawNewOrder();}},draft.closePrompt?'Keep checking':'Close if unplaced'));
    if(p)actions.push(el('button',{type:'button',class:'btn',id:'placeOrder',disabled:draft.sending,onclick:draft.removedConfirmed?()=>{try{removeAttempt(p);draft=null;close();toast('Removed order acknowledged. You can start a new order.');}catch{draft.error='Recovery details could not be cleared. Try again.';drawNewOrder();}}:draft.closePrompt?closeUnplacedAttempt:placeNewOrder},draft.removedConfirmed?'Acknowledge removal':draft.sending?'Checking…':draft.closePrompt?'Confirm close if unplaced':'Check submitted order'));
    $('newOrderFoot').replaceChildren(el('span',{}),el('div',{class:'edit-actions'},...actions));
    return;
   }
   const form=$('newOrderForm'),c=draft.customer,focused=keepFocus?document.activeElement?.id:null,scroll=form.scrollTop;
   const parts=[];
   if(!c){
    const search=el('input',{id:'noSearch',type:'search',maxlength:'120',placeholder:'Business, contact or postcode',value:draft.search,autocomplete:'off','aria-label':'Find the customer',oninput:()=>{
     draft.search=search.value;searchOrderCustomers(draft);
    }});
    parts.push(el('section',{class:'no-customer-search','aria-labelledby':'noFindTitle'},el('h3',{id:'noFindTitle'},'Find the customer'),search,
     el('div',{id:'noFound',class:'order-list glass no-found'})));
   }else{
    const locs=c.locations||[],loc=locs.find(l=>l.id===draft.locationId)||locs[0];
    parts.push(el('div',{class:'no-customer'},el('div',{class:'no-customer-name'},el('span',{class:'no-customer-icon','aria-hidden':'true'},svgi('<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>')),el('div',{},el('span',{class:'row-meta'},'Customer'),el('b',{},c.business))),
     el('button',{type:'button',class:'btn soft sm',onclick:()=>newOrder(null,draft.prefill)},'Change customer')));
    if(draft.prefill)parts.push(el('p',{class:'account-banner review no-from-email'},'From an email order: check the bags and details against the email before placing it.'));
    if(!draft.catalogue){
     if(!draft.error)parts.push(SC.skeleton({label:'Loading coffees…',rows:2}));
     else parts.push(el('button',{type:'button',class:'btn soft',onclick:()=>chooseCustomer(c)},'Retry catalogue'));
    }else{
     const selectField=(label,id,options,value,set)=>el('label',{class:'field'},el('span',{},label),
      el('select',{id,onchange:event=>{set(event.target.value);drawNewOrder(true)}},...options.map(([key,text])=>el('option',{value:key,selected:key===value},text))));
     const source=selectField('Order source','noSource',['Email','In person','Phone','Other'].map(v=>[v,v]),draft.source,v=>{draft.source=v;draft.emailCustomer=!!c.email&&v==='Email'});
     const delivery=c.localBikeDelivery?BIKE_DELIVERY:'Delivery';
     const method=selectField('Fulfilment','noDelivery',[['Roastery collection','Roastery collection'],[delivery,delivery]],draft.delivery,v=>{draft.delivery=v});
     const location=locs.length>1||draft.delivery!=='Roastery collection'?selectField('Location','noLocation',locs.map(l=>[l.id,[l.name,l.postcode].filter(Boolean).join(' · ')]),loc?.id,v=>{draft.locationId=v}):null;
     const address=draft.delivery!=='Roastery collection'?el('p',{class:hasAddress(loc)?'no-address':'no-address account-banner review'},hasAddress(loc)?[loc.address,loc.postcode].join(', '):'No delivery address saved. Choose collection until an address has been saved in Customers.'):null;
     const ref=el('input',{id:'noRef',maxlength:'80',value:draft.reference,oninput:()=>{draft.reference=ref.value}});
     const note=el('textarea',{id:'noNote',rows:'3',maxlength:'1000',oninput:()=>{draft.note=note.value}});note.value=draft.note;
     const mail=el('input',{type:'checkbox',class:'switch',id:'noEmail',disabled:!c.email,checked:!!(draft.emailCustomer&&c.email),onchange:()=>{draft.emailCustomer=mail.checked}});
     const tab=el('input',{type:'checkbox',class:'switch',id:'noTab',disabled:!!draft.catalogue.autoTab,checked:!!(draft.onTab||draft.catalogue.autoTab),onchange:()=>{draft.onTab=tab.checked}});
     parts.push(el('div',{class:'no-workspace'},
      el('section',{class:'no-card','aria-labelledby':'noCoffeeTitle'},
       el('header',{class:'no-card-heading'},el('h3',{id:'noCoffeeTitle'},'Coffee'),el('p',{class:'hint'},'No minimum for staff-entered orders.')),
       el('div',{class:'no-lines'},...draft.lines.map((line,index)=>lineRow(line,index))),
       el('button',{type:'button',class:'btn soft no-add-coffee',disabled:draft.lines.length>=MAX_LINES,onclick:()=>{
        draft.lines.push(blankLine());drawNewOrder();$('noCoffee-'+draft.lines.length)?.focus();
       }},'Add another coffee')),
      el('section',{class:'no-card no-details','aria-labelledby':'noDetailsTitle'},el('h3',{id:'noDetailsTitle'},'Order details'),
       el('div',{class:'no-details-grid'},source,method,location,address),
       el('label',{class:'field'},el('span',{},'Customer reference (optional)'),ref),
       el('label',{class:'field'},el('span',{},'Customer comments (optional)'),note,el('small',{},'Visible to the customer.')),
       el('div',{class:'no-preferences'},el('label',{class:'check'},el('span',{},el('b',{},'Email confirmation'),el('small',{},c.email||'No email saved')),mail),
        el('label',{class:'check'},el('span',{},draft.catalogue.autoTab?'Always goes on the customer’s tab':'Put on the customer’s tab'),tab)))));
    }
   }
   if(draft.error)parts.push(el('p',{class:'edit-error',role:'alert'},draft.error));
   form.replaceChildren(...parts);
   if(!c)searchOrderCustomers(draft,true);
   $('newOrderFoot').replaceChildren(c&&draft.catalogue?el('div',{class:'no-totals',id:'noTotals','aria-live':'polite'}):el('span',{}),
    el('div',{class:'edit-actions'},el('button',{type:'button',class:'btn soft',onclick:()=>close()},'Cancel'),
     c&&draft.catalogue?el('button',{type:'button',class:'btn',id:'placeOrder',onclick:placeNewOrder},draft.sending?'Placing…':'Place order'):null));
   drawTotals();
   if(keepFocus){form.scrollTop=scroll;if(focused)$(focused)?.focus({preventScroll:true});}
  }
  async function closeUnplacedAttempt(){
   const current=draft,p=current?.pending;if(!active(current)||!p||current.sending||p.identity!==current.owner)return;
   current.sending=true;current.error='';drawNewOrder();
   try{
    const id='WS-'+p.payload.requestId.replaceAll('-','').toUpperCase();
    const result=await request('POST','attempts/'+id+'/close',{customerId:p.payload.customerId});
    if(!active(current))return;
    if(result.order){current.sending=false;current.closePrompt=false;p.uncertain=true;if(draft?.pending?.payload.requestId===p.payload.requestId)await placeNewOrder();return;}
    if(result.closed!==true)throw new Error('The outcome could not be verified. Check the submitted order again.');
    removeAttempt(p);if(draft?.pending?.payload.requestId===p.payload.requestId){draft=null;close();toast('Unplaced request closed. You can review a new order.');}
   }catch(e){if(e.quiet||!active(current))return;current.sending=false;current.closePrompt=false;current.error=e.message;if(active(current))drawNewOrder();}
  }
  async function placeNewOrder(){
   if(!active()||!draft.customer||draft.sending)return;
   const current=draft;
   if(!current.pending){
    if(entryError()){drawTotals();return;}
    const lines=current.lines.map(({productId,pack,grind,quantity})=>({productId,pack,grind,quantity}));
    try{
     if(savedAttempts(current.owner).length){newOrder(current.customer);return;}
     current.pending={identity:current.owner,business:current.customer.business,at:Date.now(),uncertain:false,payload:{
      requestId:current.requestId,customerId:current.customer.id,customerVersion:current.customer.version,
      source:current.source,emailCustomer:current.emailCustomer,onTab:current.onTab,lines,delivery:current.delivery,
      locationId:current.locationId||'primary',reference:current.reference.trim(),customerNote:current.note.trim(),
      ...(current.prefill?.emailOrderId?{emailOrderId:current.prefill.emailOrderId}:{})
     }};
     retainAttempt(current.pending); // Persist before POST. Failure here must never create an order.
    }catch{current.pending=null;current.error='This browser could not save order recovery details. Enable browser storage, then try again.';drawNewOrder();return;}
   }
   const attempt=current.pending,wasUncertain=attempt.uncertain;
   const receiptPath='orders/WS-'+attempt.payload.requestId.replaceAll('-','').toUpperCase()+'/receipt';
   current.sending=true;current.error='';drawNewOrder();
   const finish=async order=>{
    if(!order||order.id!=='WS-'+attempt.payload.requestId.replaceAll('-','').toUpperCase()||order.customerId!==attempt.payload.customerId)throw new Error('The saved order receipt could not be verified. Check the same submitted order again.');
    if(!active(current))return;
    try{removeAttempt(attempt);}catch{current.error='Order confirmed, but recovery details could not be cleared. Check the same order again before starting another.';current.sending=false;if(active(current))drawNewOrder();return;}
    if(draft?.pending?.payload.requestId!==attempt.payload.requestId)return;
    draft=null;close();toast(`Order placed for ${attempt.business}`);
    await placed(order);
   };
   try{
    if(wasUncertain){
     try{const {order}=await request('GET',receiptPath);await finish(order);return;}
     catch(e){if(e.status!==404)throw e;}
    }
    if(!active(current))return;
    const {order}=await request('POST','orders',attempt.payload);await finish(order);
   }catch(e){
    if(e.quiet||!active(current))return;
    current.sending=false;
    if(e.status===410&&e.code==='order_deleted'){current.removedConfirmed=true;current.error=e.message;if(active(current))drawNewOrder();return;}
    // Even a refused retry cannot exclude an older in-flight POST in another tab.
    // Only an owned receipt or atomic close-if-unplaced resolves the original ID.
    if(e.status&&e.status<500)try{const {order}=await request('GET',receiptPath);await finish(order);return;}catch(check){if(check.quiet||!active(current))return;if(check.status===410){current.removedConfirmed=true;current.error=check.message;if(active(current))drawNewOrder();return;}}
    attempt.uncertain=true;try{retainAttempt(attempt);}catch{}
    current.error=e.status?e.message:'The result is not confirmed. Check the submitted order again to recover it, or retry the identical request.';
    if(active(current))drawNewOrder();
   }
  }
  return {open:newOrder,reset,PACK,blankLine,lineRow,bagError};
 }
 orderEntry.hasPending=owner=>{
  if(!owner)return false;
  try{return savedAttempts(owner).length>0;}catch{return true;}
 };
 window.SCWholesaleOrderEntry=orderEntry;
})();
