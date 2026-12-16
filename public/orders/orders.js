// The staff wholesale orders page, for accounts an admin has given wholesale orders access: orders and packing
// details, status / internal note / tracking changes (version-checked, online only, never queued), printing orders
// and bags to process, and customers' contact and delivery details (read-only). No prices. Nothing is stored
// locally except an identity-bound, frozen pending order used to recover uncertain submissions.
// The tab's remembered view, order status and date scope contain only navigation identifiers.
// Private views are cleared or hidden when the session can't be verified.
(()=>{
 'use strict';
 const {el,svgi}=SC,{grindFor,decafLine,iconPaths,coffeeStyle,parcelEstimate,tooHeavyForOneParcel}=SCWholesalePreparation;
 const $=id=>document.getElementById(id);
 // The HTML contains the release-pinned feature URLs. Keep styles at their declared cascade position.
 const featureAssets=new Map();
 async function ensureAssets(group){
  const template=document.querySelector(`template[data-orders-assets="${group}"]`);
  if(!template)throw new Error('Missing staff Orders feature.');
  await Promise.all(Array.from(template.content.children,definition=>{
   if(featureAssets.has(definition))return featureAssets.get(definition);
   const script=definition.tagName==='SCRIPT';
   const resource=document.createElement(script?'script':'link');
   resource.dataset.scManaged='1';
   if(script){resource.async=false;resource.src=definition.src;}
   else{resource.rel='stylesheet';resource.href=definition.href;}
   const task=new Promise((resolve,reject)=>{
    const failed=()=>{clearTimeout(timer);resource.remove();reject(new Error('Could not load '+(script?definition.src:definition.href)));};
    const timer=setTimeout(failed,10000);
    resource.onload=()=>{clearTimeout(timer);if(script&&!window[definition.dataset.export])failed();else resolve();};
    resource.onerror=failed;
    template.before(resource);
   }).catch(error=>{featureAssets.delete(definition);throw error;});
   featureAssets.set(definition,task);return task;
  }));
 }
 const wideDesk=matchMedia('(min-width: 1240px)');
 const packProblems=new Map(),shippingSummaries=new Map(),labelRequests=new Map();
 let activeOrder=null,heldOrder=null,mobilePacking=false,deskTotals=null,totalsMode='remaining',dispatchReview=null,shippingReview=null,totalsSequence=0;
 let orderingIdentity=null,packingTrigger=null;
 const pendingPrefix=()=>orderingIdentity?'sc.staffOrders.pending.'+orderingIdentity+'.':null;
 const pendingKey=p=>pendingPrefix()+p.payload.requestId;
 function savedAttempts(){
  const prefix=pendingPrefix(),found=[];if(!prefix)return found;
  for(let i=0;i<localStorage.length;i++){
   const key=localStorage.key(i);if(!key?.startsWith(prefix))continue;
   const p=JSON.parse(localStorage.getItem(key));
   if(p?.identity!==orderingIdentity||typeof p.business!=='string'||!p.payload||!/^[a-f0-9-]{36}$/i.test(p.payload.requestId)||!Array.isArray(p.payload.lines)||!p.payload.lines.length||key!==prefix+p.payload.requestId)throw new Error('Saved order recovery data needs checking. Ask an admin to check recent orders before placing another.');
   found.push(p);
  }
  return found.sort((a,b)=>(a.at||0)-(b.at||0));
 }
 function retainAttempt(p){localStorage.setItem(pendingKey(p),JSON.stringify(p));}
 function removeAttempt(p){
  if(p.identity!==orderingIdentity)return;
  const key=pendingKey(p),saved=JSON.parse(localStorage.getItem(key)||'null');
  if(saved?.identity===p.identity&&saved.payload?.requestId===p.payload.requestId)localStorage.removeItem(key);
 }
 const paths={chev:'<path d="m9 6 6 6-6 6"/>',warn:'<path d="m12 3 10 18H2zM12 9v5M12 17h.01"/>',info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',coffee:'<path d="M5 8h12v7a6 6 0 0 1-12 0V8ZM17 9h2a3 3 0 0 1 0 6h-2"/>',doc:'<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h6"/>',ok:'<path d="m5 12 5 5 9-10"/>',user:'<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',...iconPaths};
 const svg=key=>svgi(paths[key]||paths.coffee);
 const filters=[['open','Open orders'],['prepare','To pack'],['New','New'],['Preparing','Preparing'],['Ready','Ready'],['Dispatched','Dispatched'],['Cancelled','Cancelled'],['history','History'],['attention','Attention'],['all','All orders']];
 const STATUSES=['New','Preparing','Ready','Dispatched','Cancelled'];
 const BIKE_DELIVERY='Local bike delivery';
 const VIEWS=new Set(['orders','dispatch','tabs','customers']);
 const NEXT={New:['Preparing','Mark preparing'],Preparing:['Ready','Mark ready'],Ready:['Dispatched','Mark dispatched']};
 let rows=[],cursor=null,total=0,status='open',selected=null,sequence=0,timer=null,searchTimer=null,customerTimer=null,started=false;
 let view='orders',baseView='orders',pendingViewRoute=false,staffAccount=null,workspaceAccess=false,customers=[],customersMore=false,customerRequest=0,picking=false,busy=new Set(),editing=false;
 let ordersKey='',renderedOrdersKey='',detailAction=0,dispatchGeneration=0,queueReads=0,queueStage='all';
 // Exact first pages live only within one verified activation of this tab.
 // The server validates the full URL, identity, grant and data revision before
 // reuse. These snapshots never authorise a write or unhide a locked screen.
 const queuePages=new Map();
 let shownPage=null,queueGeneration=0,queueController=null;
 function forgetPages(){
  queuePages.clear();shownPage=null;queueGeneration++;
 }
 const pageToken=(value,size)=>size>0&&size<=100&&value?.length===68+22*size&&/^v1\.[a-f0-9]{64}\.[a-zA-Z0-9_-]+$/.test(value);
 async function expandPage(reply,cached,revision,token){
  const {orderDelta:delta,...metadata}=reply;
  if(!cached?.token||delta?.v!==1||delta.from!==cached.revision||!revision||!Array.isArray(delta.rows)||
   !pageToken(token,delta.rows.length)||'orders' in metadata||'unchanged' in metadata)return null;
  const orders=delta.rows.map(row=>Number.isInteger(row)?cached.data.orders[row]:row);
  if(!orders.every(row=>typeof row?.id==='string'&&Number.isSafeInteger(row.version)))return null;
  // Verify the assembled page before replacing even one row. Any corrupted
  // or incompatible base is retried once as an ordinary, unconditional GET.
  const bytes=new TextEncoder().encode(JSON.stringify([revision,orders,reply.count,reply.nextCursor,reply.detail]));
  const hash=await crypto.subtle.digest('SHA-256',bytes);
  const check=Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
  return check===delta.check?{...metadata,orders}:null;
 }
 let dispatchQueue=null,queueAction=0;
 let dispatchMode='single',collectionHandover=null,settleCollection=null,collectionReads=0;
 let packing,ticks;
 const findOrder=id=>rows.find(row=>row.id===id)||(heldOrder?.id===id?heldOrder:null);
 let tabs={open:[],cleared:[],threshold:6000},tabSelected=null,tabConfirm=false;
 const picked=new Set();
 let draft=null; // the order being taken for a customer (in memory only)
 let batch=null; // {status, confirm, running, done} while marking selected orders
 const kilos=new Intl.NumberFormat('en-GB',{maximumFractionDigits:2});
 const weight=grams=>kilos.format(grams/1000)+' kg';
 const date=at=>new Date(at).toLocaleString('en-GB',{timeZone:'Europe/London',day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
 const dispatchDay=day=>new Date(day+'T12:00:00Z').toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'});
 const pill=value=>el('span',{class:'pill '+String(value).toLowerCase().replaceAll(' ','-')},value);
 function orderPill(row){
  const label=row.status==='Dispatched'&&SCWholesalePreparation.royalMailDeliveredLabel(row.deliveryProgress);
  return label?el('span',{class:'pill '+(label==='Delivered'?'delivered':'partial-delivery')},label):pill(row.status);
 }
 const dialogs=['shippingDialog','dispatchDialog','orderDialog','customerDialog','totalsDialog','tabDialog','newOrderDialog'].map($);
 function openDialog(dialog){
  detailAction++;
  dialog.returnValue='';
  dialog.showModal();
  dialog.querySelector('.dialog-body').scrollTop=0;
  const heading=dialog.querySelector('.dialog-head h2');
  heading.tabIndex=-1;
  heading.focus({preventScroll:true});
 }
 // Polling can replace the saved opener while a detail window is open.
 function openListDialog(dialog,section,selector,fallback,secondarySelector){
  openDialog(dialog);
  dialog.addEventListener('close',()=>{
   const focused=document.activeElement;
   if(view!==section || (focused!==document.body&&!dialog.contains(focused)) || !started || !workspaceAccess ||
      document.documentElement.matches('[data-orders-locked],[data-sc-session-locked]') || dialogs.some(d=>d.open))return;
   const opener=[selector,secondarySelector].filter(Boolean).map(selector=>document.querySelector(selector))
    .find(button=>button?.getClientRects().length);
   (opener||$(fallback)).focus({preventScroll:true});
  },{once:true});
 }
 function closeDialogs(){packing?.dismissConfirmation();for(const dialog of dialogs)if(dialog.open)dialog.close();}
 function currentOrderWorkspace(owner,action){
  return started&&workspaceAccess&&orderingIdentity===owner&&detailAction===action&&!document.documentElement.matches('[data-orders-locked], [data-sc-session-locked]');
 }
 // At a modal boundary some browsers tab into their chrome and fire the session-protecting blur handler.
 for(const dialog of dialogs)dialog.addEventListener('keydown',event=>{
  if(event.key!=='Tab'||event.defaultPrevented)return;
  const controls=[...dialog.querySelectorAll('button, input, select, textarea, a[href], details > summary:first-of-type')].filter(node=>node.tabIndex>=0&&!node.matches(':disabled')&&node.getClientRects().length);
  if(!controls.length)return;
  const index=controls.indexOf(document.activeElement);
  if(event.shiftKey?index>0:index<controls.length-1)return;
  event.preventDefault();
  controls[event.shiftKey?controls.length-1:0].focus();
 });
 function lock(clear=false){
  forgetPages();queueController?.abort();clearTimeout(queueHintTimer);queueHintTimer=null;
  detailAction++;unmountDispatch(!clear);shippingPanel?.stopWatching();
  accountOpening++;window.SCOrdersAccount?.clear();
  document.documentElement.setAttribute('data-orders-locked','');closeDialogs();
  if(clear){packingTrigger=null;setOrderTools(false);displayDispatchMode('single');sequence++;rows=[];customers=[];customerRequest++;tabs={open:[],cleared:[],threshold:6000};tabSelected=null;$('tabList').replaceChildren();$('clearedList').replaceChildren();$('tabDetail').replaceChildren();selected=null;cursor=null;picked.clear();picking=false;editing=false;batch=null;
   activeOrder=heldOrder=null;mobilePacking=false;deskTotals=null;totalsSequence++;packProblems.clear();shippingSummaries.clear();labelRequests.clear();dispatchReview=null;shippingReview=null;
   for(const id of ['orderList','orderDetail','orderEdit','orderDialogAction','mobilePacking','packingDesk','deskBagTotals','deskDispatchBody','shippingBody','shippingPrimary','customerList','customerDetail','customerActions','customerCount','tabCount','totalsBody','newOrderForm','newOrderFoot'])$(id).replaceChildren();draft=null;
   for(const trigger of accountTriggers){trigger.textContent='';trigger.removeAttribute('aria-label');trigger.hidden=true;}
   $('ordersContent').hidden=true;renderedOrdersKey='';}
 }
 const accountTriggers=[$('signedInInitials'),$('signedIn')];
 let accountOpening=0;
 async function openAccountMenu(trigger){
  const request=++accountOpening;
  try{
   await ensureAssets('account');
   if(request===accountOpening&&started&&staffAccount&&!trigger.hidden&&!document.documentElement.matches('[data-orders-locked], [data-sc-session-locked]')){
    SCOrdersAccount.open(trigger,staffAccount);
   }
  }catch{if(request===accountOpening)toast('Couldn’t load the account menu. Please try again.');}
 }
 for(const trigger of accountTriggers){
  trigger.addEventListener('click',()=>openAccountMenu(trigger));
  trigger.addEventListener('keydown',event=>{
   if(event.key==='ArrowDown'){event.preventDefault();openAccountMenu(trigger);}
  });
 }
 function renderIdentity(){
  const name=staffAccount.user.name;
  $('signedIn').textContent=name;
  $('signedInInitials').textContent=SC.initials(name);
  for(const trigger of accountTriggers){
   trigger.setAttribute('aria-label',name+' — account menu');
   trigger.hidden=false;
  }
 }
 function message(text,{retry=false,denied=false}={}){
  if(denied&&workspaceAccess){workspaceAccess=false;SCStaffNavigation.render('orders',staffAccount.links,false);}
  $('accessStatus').hidden=false;$('accessStatus').replaceChildren(el('p',{},text),retry?el('button',{type:'button',class:'btn',onclick:()=>load({reverify:true})},'Try again'):null,denied?el('a',{href:'/'},'Back to Kitchen Diary'):null);
 }
 const toast=SC.makeToast(3500);
 function warning(account,banner=false){
  const container=el('div',{class:banner?'account-banners':'account-warnings'});
  if(account?.overdue)container.append(el('div',{class:banner?'account-banner':'account-warning'},svg('warn'),el('span',{},banner?'This business has overdue invoices. You can still pack and send it; let an admin know so they can chase payment.':'Account overdue')));
  if(account?.review)container.append(el('div',{class:(banner?'account-banner':'account-warning')+' review'},svg('info'),el('span',{},banner?'An invoice balance is unconfirmed. Ask an admin to confirm the account.':'Balance unconfirmed')));
  return container;
 }

 // Orders: the list, with a quick next step on each, or ticking orders to print.
 function setOrderTools(open){
  const tools=$('orderTools');
  const opening=open&&tools.hidden;
  $('orderToolsToggle').setAttribute('aria-expanded',String(open));
  tools.hidden=!open;
  if(opening)SC.reveal(tools,{offset:4});
 }
 function updateOrderTools(){
  const scope=[];
  if(status!=='open')scope.push(status==='prepare'?'To pack':filters.find(([key])=>key===status)?.[1]||status);
  if($('orderMethod').value!=='all')scope.push($('orderMethod').selectedOptions[0].textContent);
  if($('orderDispatchScope').value!=='all')scope.push($('orderDispatchScope').selectedOptions[0].textContent);
  if($('orderSort').value!=='ordered')scope.push($('orderSort').selectedOptions[0].textContent);
  const count=$('appliedOrderTools'),summary=$('activeQueueScope');
  count.hidden=summary.hidden=!scope.length;
  count.textContent=String(scope.length);
  summary.textContent=scope.join(' · ');
  $('orderToolsToggle').setAttribute('aria-label',scope.length?`Order tools, ${scope.length} active ${scope.length===1?'setting':'settings'}`:'Order tools');
 }
 function printBar(){
  return picking
   ?el('div',{class:'print-bar picking',role:'region','aria-label':'Choose orders'},el('span',{class:'picked-count','aria-live':'polite'},picked.size?`${picked.size} selected`:'Tap orders to select them'),
     el('button',{type:'button',class:'btn soft sm','data-order-tool':'all',disabled:!!batch?.running,onclick:()=>{if(batch?.running)return;for(const row of rows)picked.add(row.id);draw()}},'Select all shown'),
     el('button',{type:'button',class:'btn soft sm','data-order-tool':'picked-totals',disabled:!picked.size,onclick:()=>openTotals([...picked])},'Bag totals'),
     el('button',{type:'button',class:'btn sm','data-order-tool':'print-selected',disabled:!picked.size,onclick:()=>printScope({ids:[...picked],label:`${picked.size} selected ${picked.size===1?'order':'orders'}`})},svg('doc'),'Print selected'),
     el('button',{type:'button',class:'btn soft sm','data-order-tool':'done',onclick:()=>{if(batch?.running)return;picking=false;picked.clear();batch=null;draw();$('orderToolsToggle').focus()}},'Done'))
   :el('div',{class:'print-bar'},el('button',{type:'button',class:'btn soft sm','data-order-tool':'print-new',onclick:()=>printScope({status:'New',label:'New orders'})},svg('doc'),'Print new orders'),
     el('button',{type:'button',class:'btn soft sm','data-order-tool':'select',onclick:()=>{picking=true;picked.clear();batch=null;setOrderTools(false);draw();($('orderList').querySelector('[data-order-id]')||$('pickTools').querySelector('[data-order-tool=done]')).focus()}},'Select orders'),
     el('button',{type:'button',class:'btn soft sm','data-order-tool':'totals',onclick:()=>openTotals([])},'Bags to process'));
 }
 // Dispatch day and standing order, set in Admin ("Dispatch Fri 20 Nov · Standing order, every 2 weeks").
 const dispatchText=(row)=>[row.dispatchDate?'Dispatch '+dispatchDay(row.dispatchDate):'',row.standingEvery?`Standing order, every ${row.standingEvery==='month'?'month':row.standingEvery===1?'week':row.standingEvery+' weeks'}`:''].filter(Boolean).join(' · ');
 function queueActionLabel(row){
  if(row.status!=='Ready')return 'Pack order';
  if(row.delivery===BIKE_DELIVERY)return 'Hand over';
  if(row.delivery==='Roastery collection')return 'Collect order';
  return canViewShipping(row)?SCWholesalePreparation.dispatchStep(row)?.actionLabel||'View delivery':'Dispatch order';
 }
 // A checked page delta carries unchanged summaries by reference. Keep only the
 // mounted row's render inputs, never a second cache of results or permissions.
 const mountedRows=new WeakMap();
 function orderRow(row,prior){
  const chosen=picked.has(row.id),next=NEXT[row.status],working=busy.has(row.id);
  const byOrdered=$('orderSort').value.startsWith('ordered'),wide=wideDesk.matches;
  const previous=mountedRows.get(prior);
  // A parcel's stage can change independently of its order version.
  if(previous?.row===row&&previous.picking===picking&&previous.chosen===chosen&&previous.working===working&&
     previous.wide===wide&&previous.byOrdered===byOrdered&&!(row.status==='Ready'&&canViewShipping(row))){
   const current=String(row.id===activeOrder);
   if(!picking&&wide&&prior.firstElementChild.getAttribute('aria-current')!==current)prior.firstElementChild.setAttribute('aria-current',current);
   return prior;
  }
  const known=shippingSummaries.get(row.id);
  const delivery=known?.owner===orderingIdentity&&known.version===row.version&&known.expires>Date.now()?known.result:null;
  const stage=SCWholesalePreparation.dispatchStep(row)?.stageLabel||(delivery&&shippingSummaryText(row,delivery)[0]);
  const bags=`${row.packs} ${row.packs===1?'bag':'bags'} · ${weight(row.grams)}`;
  const ordered='Ordered '+new Date(row.createdAt).toLocaleDateString('en-GB',{timeZone:'Europe/London',day:'numeric',month:'short'});
  const deskMeta=[byOrdered?ordered:'',row.locationName===row.business?'':row.locationName,row.delivery==='Roastery collection'?'Collection':row.delivery,row.dispatchDate?dispatchDay(row.dispatchDate):'Unscheduled',row.hasCustomerNote||row.customerNote||row.note?'Note':''].filter(Boolean).join(' · ');
  const main=el('button',{type:'button',class:'order-row'+(picking?' is-picking':''),id:'order-info-'+row.id,'data-order-id':row.id,...(picking?{'aria-pressed':String(chosen)}:wideDesk.matches?{'aria-current':row.id===activeOrder?'true':'false'}:{}),onclick:()=>picking?togglePick(row.id):wideDesk.matches?chooseDeskOrder(row.id):openOrder(row.id)},
   picking?el('span',{class:'pick '+(chosen?'on':'off'),'aria-hidden':'true'},chosen?svg('ok'):null):null,
   el('span',{class:'queue-label'},el('span',{class:'queue-title'},el('b',{},row.business),el('span',{class:'queue-inline-state'},orderPill(row))),el('span',{class:'row-desktop-meta'},deskMeta),el('span',{class:'row-meta'},`${row.locationName===row.business?'':row.locationName+' · '}${row.delivery} · ${bags}`),dispatchText(row)?el('span',{class:'row-meta row-dispatch'},dispatchText(row)):null,!dispatchText(row)||byOrdered?el('span',{class:'row-meta'},date(row.createdAt)):null,row.onTab?el('span',{class:'row-meta row-tab'},'On tab'):null,row.note?el('span',{class:'row-meta row-note'},'Note: '+row.note):null,warning(row.account)),
   el('span',{class:'row-end'},orderPill(row),canViewShipping(row)&&row.status==='Ready'?el('small',{class:'row-delivery-stage','data-delivery-order':row.id,hidden:!stage},stage||''):null,el('span',{class:'row-desktop-meta'},bags),picking?null:svg('chev')));
  const entry=el('div',{class:'order-entry'+(picking?' is-picking':''),'aria-busy':String(working)},main,!picking&&next?el('button',{type:'button',class:'btn soft quick','data-quick':row.id,'aria-describedby':'order-info-'+row.id,disabled:working,onclick:()=>quick(row.id)},working?'Saving…':queueActionLabel(row)):null);
  mountedRows.set(entry,{row,picking,chosen,working,wide,byOrdered});
  return entry;
 }
 function drawOrderList(){
  const list=$('orderList'),prior=new Map();
  for(const entry of list.children)prior.set(entry.firstElementChild?.dataset.orderId,entry);
  const entries=rows.map(row=>orderRow(row,prior.get(row.id)));
  const retained=new Set(entries);
  for(const entry of Array.from(list.children))if(!retained.has(entry))entry.remove();
  let next=list.firstElementChild;
  for(const entry of entries){
   if(entry===next)next=next.nextElementSibling;
   else list.insertBefore(entry,next);
  }
 }
 // Batch actions: mark every selected order preparing, ready or dispatched, one at a time against the version on
 // screen (the same save as a single order, so dispatch emails and standing orders work as usual). Orders only move
 // forward; ones already there or further on are left alone. Dispatching asks once more (customers are emailed).
 const FLOW=['New','Preparing','Ready','Dispatched'];
 const BATCH=[['Preparing','Mark preparing'],['Ready','Mark ready'],['Dispatched','Mark dispatched']];
 function movable(row,to){
  if(row.delivery===BIKE_DELIVERY&&['Ready','Dispatched'].includes(to))return false;
  if(to==='Dispatched'&&canViewShipping(row))return false;
  return FLOW.includes(row.status)&&FLOW.indexOf(row.status)<FLOW.indexOf(to);
 }
 function batchBar(){
  const bar=$('batchBar');bar.hidden=!picking;if(!picking){bar.replaceChildren();return;}
  const chosen=rows.filter(r=>picked.has(r.id));
  if(batch?.confirm&&!batch.running){
   const n=chosen.filter(r=>movable(r,batch.status)).length;
   bar.replaceChildren(el('span',{class:'batch-label'},`Mark ${n} ${n===1?'order':'orders'} dispatched? Customers are emailed that their order has been shipped or collected.`),
    el('button',{type:'button',class:'btn sm',id:'batchConfirm',onclick:()=>runBatch('Dispatched')},`Dispatch ${n}`),
    el('button',{type:'button',class:'btn soft sm',onclick:()=>{batch=null;batchBar()}},'Cancel'));
   bar.querySelector('#batchConfirm').focus({preventScroll:true});return;
  }
  bar.replaceChildren(el('span',{class:'batch-label'},batch?.running?`Saving ${batch.done} of ${batch.total}…`:'Selected orders:'),
   ...BATCH.map(([to,label])=>{const n=chosen.filter(r=>movable(r,to)).length;return el('button',{type:'button',class:'btn soft sm','data-batch':to,disabled:!n||!!batch?.running,onclick:()=>{if(to==='Dispatched'){batch={status:to,confirm:true};batchBar();}else runBatch(to);}},n?`${label} (${n})`:label);}));
  const bikeOrder=chosen.find(row=>row.delivery===BIKE_DELIVERY&&['New','Preparing','Ready'].includes(row.status));
  if(bikeOrder&&!batch?.running)bar.append(
   el('span',{class:'batch-label'},'Review each bike order to record its parcel or confirm handover.'),
   el('button',{type:'button',class:'btn soft sm',onclick:()=>{
    picking=false;picked.clear();batch=null;draw();
    if(wideDesk.matches)chooseDeskOrder(bikeOrder.id);else quick(bikeOrder.id);
   }},'Review bike order'));
 }
 async function runBatch(to){
  const targets=rows.filter(r=>picked.has(r.id)&&movable(r,to)).map(r=>({...r}));if(!targets.length||batch?.running)return;
  const operation={status:to,running:true,done:0,total:targets.length},owner=orderingIdentity;
  batch=operation;const active=()=>batch===operation&&started&&orderingIdentity===owner;batchBar();
  let saved=0,failed=0,conflict=false,lost=false;
  for(const row of targets){
   if(!active())return;busy.add(row.id);
   try{await patch(row,{status:to});if(!active())return;saved++;picked.delete(row.id);}
   catch(e){if(e.quiet||!active())lost=true;else{failed++;if(e.code==='conflict')conflict=true;}}
   finally{busy.delete(row.id);operation.done++;}
   if(lost||!active())return;
   if(started)draw();
  }
  if(!active())return;batch=null;
  if(failed)await load();else draw();
  const word=to.toLowerCase();
  toast(failed?`${saved} confirmed ${word}. ${failed} need checking${conflict?' (changed elsewhere)':''}; review the refreshed orders before trying again.`:`${saved} ${saved===1?'order':'orders'} marked ${word}.`);
 }
 function togglePick(id){if(batch?.running)return;picked.has(id)?picked.delete(id):picked.add(id);draw();document.querySelector(`[data-order-id="${CSS.escape(id)}"]`)?.focus({preventScroll:true});}
 function draw(){
  const choices=filters;
  syncWorkStages();
  if(!findOrder(activeOrder))activeOrder=rows[0]?.id||null;
  const active=document.activeElement;
  const filter=active?.dataset.orderFilter;
  const orderId=active?.dataset.orderId,quickId=active?.dataset.quick,tool=active?.dataset.orderTool;
  $('orderStatus').value=status;
  const statusFilters=$('statusFilters');
  statusFilters.replaceChildren(...choices.map(([id,label])=>el('button',{type:'button','data-order-filter':id,'aria-pressed':String(status===id),onclick:()=>{
   status=id;$('orderStatus').value=id;
   for(const button of statusFilters.children)button.setAttribute('aria-pressed',String(button.dataset.orderFilter===id));
   saveNavigation();load();
  }},label)));
  $('printBar').replaceChildren();$('pickTools').replaceChildren();$('pickTools').hidden=!picking;
  $(picking?'pickTools':'printBar').append(printBar());batchBar();updateOrderTools();
  $('orderCount').textContent=rows.length<total?`${rows.length} of ${total} orders`:`${total} ${total===1?'order':'orders'}`;
  drawOrderList();
  if(!rows.length)$('orderList').append(el('div',{class:'empty'},$('search').value.trim()?'No matching orders. Try another search or status.':'No orders in this view.'));
  $('loadMore').hidden=!cursor;
  drawDesk();
  if(quickId)$('orderList').querySelector(`[data-quick="${CSS.escape(quickId)}"]:enabled`)?.focus({preventScroll:true});
  if(tool)$('ordersView').querySelector(`[data-order-tool="${CSS.escape(tool)}"]:enabled`)?.focus({preventScroll:true});
  if(filter)$('statusFilters').querySelector(`[data-order-filter="${CSS.escape(filter)}"]`)?.focus({preventScroll:true});
  if(orderId)$('orderList').querySelector(`[data-order-id="${CSS.escape(orderId)}"]`)?.focus({preventScroll:true});
 }
 // Only the selected order carries the packing list, addresses and editable delivery details.
 async function withOrder(id,action){
  const request=++detailAction,owner=orderingIdentity,section=view,source=dialogs.filter(dialog=>dialog.open);
  const current=()=>started&&owner===orderingIdentity&&section===view&&request===detailAction&&!document.documentElement.hasAttribute('data-orders-locked')&&source.every(dialog=>dialog.open);
  let row=findOrder(id);
  try{
   if(!Array.isArray(row?.lines)){
    const {order}=await staffJson('GET','orders/'+encodeURIComponent(id));
    if(!current())return;
    if(order?.id!==id||!Array.isArray(order.lines))throw new Error('Order details could not be verified.');
    const index=rows.findIndex(item=>item.id===id);
    if(index>=0&&rows[index].version>order.version)throw new Error('This order changed. Open it again for its current details.');
    row={...order,dispatchStep:rows[index]?.version===order.version?rows[index].dispatchStep:undefined};
    if(index>=0)rows[index]=row;else heldOrder=row;
   }
   if(current())return action(row);
  }catch(error){if(current()&&!error.quiet)toast(error.message||'Order details could not be loaded. Open the order to try again.');}
 }
 function chooseDeskOrder(id,{animate=true}={}){
  if(heldOrder?.id!==id)heldOrder=null;
  activeOrder=id;
  for(const button of $('orderList').querySelectorAll('[data-order-id]'))button.setAttribute('aria-current',String(button.dataset.orderId===id));
  if(!Array.isArray(findOrder(id)?.lines))drawDesk();
  return withOrder(id,()=>{
   drawDesk();
   if(animate)SC.reveal($('packingDesk').querySelector('.desk-panel-body'));
  });
 }
 // Ticks show at once and save in the background (packQueue in public/shared/wholesale-packing.js).
 async function preparePacking(){
  if(packing)return;
  await ensureAssets('packing');
  if(packing)return;
  packing=SCWholesalePacking;
  ticks=packing.packQueue({
   get:id=>findOrder(id),
   send:async(order,lines)=>{
    const owner=orderingIdentity;
    const {order:saved}=await staffJson('PATCH','orders/'+encodeURIComponent(order.id)+'/packing',{ifVersion:order.version,packedLines:lines});
    if(owner!==orderingIdentity||!started)throw Object.assign(new Error('The signed-in account changed.'),{quiet:true});
    return saved;
   },
   saved:order=>{
    const index=rows.findIndex(item=>item.id===order.id);
    if(index>=0&&rows[index].version<=order.version)rows[index]=order;
    if(heldOrder?.id===order.id&&heldOrder.version<=order.version)heldOrder=order;
   },
   failed:(id,error)=>packProblems.set(id,(error.message||'Could not save the ticks.')+' Reload the order to see what was saved.'),
   redraw:id=>{if(!started)return;renderPackingProgress(id);if(!ticks.saving(id))loadDeskTotals();}
  });
 }
 function warmPacking(){if(!packing)void preparePacking().catch(()=>{});}
 function pendingPacking(redraw){
  const loading=SC.skeleton({label:'Loading packing list…'});
  preparePacking().then(()=>{
   if(loading.isConnected&&!document.documentElement.hasAttribute('data-orders-locked'))redraw();
  },()=>{
   if(loading.isConnected)loading.replaceWith(el('button',{type:'button',class:'btn soft',onclick:redraw},'Retry packing list'));
  });
  return loading;
 }
 async function packAdvance(id){
  if(!(await ticks.settle(id)))return;
  const row=findOrder(id);if(!row)return;
  if(row.status==='Ready'){reviewDispatch(row);return;}
  const to=NEXT[row.status]?.[0];
  if(!to)return;
  if(to==='Ready'&&row.delivery===BIKE_DELIVERY){reviewBikeParcel(row);return;}
  if(await saveDeskProgress(row,{status:to})&&to==='Ready'&&canViewShipping(row)&&(mobilePacking&&selected===id||wideDesk.matches&&activeOrder===id))openShipping(id);
 }
 async function packBack(id,to){
  const owner=orderingIdentity,action=detailAction;
  if(!(await ticks.settle(id)))return;
  const row=findOrder(id);
  if(!row||packing.BACK[row.status]!==to||!currentOrderWorkspace(owner,action)||!(await packing.confirmBack(row,to)))return;
  const latest=findOrder(id);
  if(!currentOrderWorkspace(owner,action)||!latest||latest.version!==row.version||latest.status!==row.status)return;
  saveDeskProgress(latest,{status:to},null,true);
 }
 function packingControls(row,orderActions){
  return packing.checklist(ticks.view(row),{
   orderActions,
   nextLabel:row.delivery===BIKE_DELIVERY?({Preparing:'Review parcel',Ready:'Hand to courier'}[row.status]):null,
   busy:busy.has(row.id),saving:ticks.saving(row.id),problem:packProblems.get(row.id)||'',
   showAdvance:!(canViewShipping(row)&&row.status==='Ready'),
   change:(line,packed)=>{const latest=findOrder(row.id);if(latest)ticks.tick(latest,line,packed);},
   all:lines=>{const latest=findOrder(row.id);if(latest)ticks.set(latest,lines);},
   advance:()=>packAdvance(row.id),
   back:(canViewShipping(row)||row.delivery===BIKE_DELIVERY)&&row.status==='Dispatched'?null:to=>packBack(row.id,to),
   refresh:async()=>{ticks.forget(row.id);await load();if(findOrder(row.id)){packProblems.delete(row.id);renderPackingProgress(row.id);}}
  });
 }
 function packingOrderBody(row,mobile=false){
  const packedDetails=canViewShipping(row)&&['Ready','Dispatched'].includes(row.status);
  const orderActions=mobile?null:el('div',{class:'desk-order-actions'},
   el('button',{type:'button',class:'btn sm soft','data-desk-order-detail':row.id,onclick:()=>openOrder(row.id,{fromDesk:true})},'Open order'),
   el('button',{type:'button',class:'btn sm soft',onclick:()=>printOne(row.id)},svg('doc'),'Print order'));
  const controls=packingControls(row,packedDetails?null:orderActions);
  return el('div',{class:mobile?'mobile-pack-body':'desk-panel-body','data-packing-order':row.id},
   el('div',{class:'business-title'},el('h3',mobile?{}:{id:'deskBusiness',tabindex:'-1'},row.business),orderPill(row)),
   el('p',{class:'desk-meta'},[row.reference,row.locationName===row.business?'':row.locationName,`${row.packs} ${row.packs===1?'bag':'bags'}`,weight(row.grams)].filter(Boolean).join(' · ')),
   canViewShipping(row)?deliveryJourney(row,true):packing.stageTrack(row.status),
   row.delivery===BIKE_DELIVERY?bikeJourney(row):null,warning(row.account,true),
   (row.delivery==='Delivery'||row.delivery===BIKE_DELIVERY)&&(row.address||row.postcode)?el('details',{class:'packing-destination'},
    el('summary',{},'Delivery address',dispatchText(row)?el('small',{},dispatchText(row)):null),
    el('p',{},[row.address,row.postcode].filter(Boolean).join('\n'))):
    el('div',{class:'desk-destination'},el('b',{},row.delivery),dispatchText(row)?el('span',{},dispatchText(row)):null),
   courierSwitch(row),
   ...[['Customer comments',row.customerNote],['Delivery notes',row.deliveryNotes],['Internal note',row.note]].filter(([,note])=>note).map(([label,note])=>el('p',{class:'wp-work-note'},el('b',{},label),note)),
   packedDetails?el('details',{class:'delivery-packed'},el('summary',{},'Packed coffees'),controls):controls,
   packedDetails?orderActions:null);
 }
 function replacePackingPanel(host,row,...children){
  const sameOrder=row&&host.querySelector('[data-packing-order]')?.dataset.packingOrder===row.id;
  const focused=sameOrder&&host.contains(document.activeElement)?document.activeElement:null;
  const line=focused?.dataset.packLine;
  const allFocused=focused?.hasAttribute('data-pack-all');
  const nextFocused=focused?.hasAttribute('data-pack-next');
  const reloadFocused=focused?.matches('.wp-pack-problem button');
  const address=sameOrder?host.querySelector('.packing-destination'):null;
  const addressFocused=address?.querySelector('summary')===focused;
  host.replaceChildren(...children);
  if(address?.open){
   const updated=host.querySelector('.packing-destination');
   if(updated)updated.open=true;
  }
  const reload=host.querySelector('.wp-pack-problem button');
  const next=host.querySelector('[data-pack-next]:enabled');
  if(line!==undefined){
   const checkbox=host.querySelector(`[data-pack-line="${line}"]:enabled`);
   if(checkbox)checkbox.focus({preventScroll:true});
   else reload?.focus();
  }
  if(allFocused)(host.querySelector('[data-pack-all]:enabled')||next||reload)?.focus();
  if(nextFocused){
   if(next)next.focus({preventScroll:true});
   else reload?.focus();
  }
  if(reloadFocused)(reload||host.querySelector('[data-pack-line]:enabled:not(:checked)')||next)?.focus();
  if(addressFocused)host.querySelector('.packing-destination summary')?.focus({preventScroll:true});
 }
 function drawDesk(){
  if(!wideDesk.matches||view!=='orders')return;
  const host=$('packingDesk'),row=findOrder(activeOrder);
  const advance=rows.filter(item=>item.id!==activeOrder&&['New','Preparing'].includes(item.status));
  const next=advance.find(item=>rows.indexOf(item)>rows.indexOf(row))||advance[0];
  const focused=document.activeElement;
  const headingFocused=host.contains(focused)&&focused.id==='deskBusiness';
  const detailFocused=host.contains(focused)&&focused.dataset.deskOrderDetail===row?.id;
  const shippingFocused=host.contains(focused)&&focused.hasAttribute('data-royal-mail');
  const manualFocused=host.contains(focused)&&focused.hasAttribute('data-manual-handover');
  const doneFocused=host.contains(focused)&&focused.hasAttribute('data-done-delivery');
  const header=el('header',{class:'panel-head'},el('h2',{},'Active order'),next?el('button',{type:'button',class:'btn soft sm',onclick:async()=>{await chooseDeskOrder(next.id);$('deskBusiness')?.focus({preventScroll:true});}},'Next to pack'):null);
  const body=Array.isArray(row?.lines)&&packing?packingOrderBody(row):row?el('div',{class:'desk-panel-body'},
   el('div',{class:'business-title'},el('h3',{id:'deskBusiness',tabindex:'-1'},row.business),orderPill(row)),
   Array.isArray(row.lines)?pendingPacking(drawDesk):el('button',{type:'button',class:'btn soft sm',onclick:()=>chooseDeskOrder(row.id)},'Load order details')):
   el('p',{class:'empty'},'Choose an order to start packing.');
  replacePackingPanel(host,row,header,body);
  if(headingFocused)$('deskBusiness')?.focus({preventScroll:true});
  if(detailFocused)host.querySelector('[data-desk-order-detail]')?.focus({preventScroll:true});
  if(shippingFocused||doneFocused)host.querySelector('[data-royal-mail]')?.focus({preventScroll:true});
  if(manualFocused)queueMicrotask(()=>host.querySelector('[data-manual-handover]:not([hidden])')?.focus({preventScroll:true}));
  if(doneFocused)queueMicrotask(()=>host.querySelector('[data-done-delivery]:not([hidden])')?.focus({preventScroll:true}));
 }
 function drawDeskTotals(){
  if(!wideDesk.matches)return;
  const host=$('deskBagTotals'),current=deskTotals?.[totalsMode]||[];
  const focusedMode=host.contains(document.activeElement)?document.activeElement.dataset.totalsMode:null;
  const toggle=el('div',{class:'filters desk-totals-switch',role:'group','aria-label':'Bag totals status','data-sc-slider':'desk-bag-totals'},...Object.entries({remaining:'To pack',packed:'Packed'}).map(([mode,label])=>el('button',{type:'button','data-totals-mode':mode,'aria-pressed':String(mode===totalsMode),onclick:()=>{
   if(totalsMode===mode)return;
   totalsMode=mode;drawDeskTotals();
  }},label)));
  const scope=$('orderDispatchScope').selectedOptions[0].textContent;
  const count=current.reduce((sum,line)=>sum+line.quantity,0);
  host.replaceChildren(el('header',{class:'panel-head'},el('h2',{},'Bag totals')),
   el('div',{class:'desk-panel-body'},toggle,el('p',{class:'desk-meta'},'Open orders · '+scope),
    deskTotals===null?SC.skeleton({label:'Loading bag totals…',rows:2}):
    deskTotals.error?el('div',{class:'desk-totals-empty'},el('p',{},'Bag totals could not be loaded.'),el('button',{type:'button',class:'btn sm soft',onclick:loadDeskTotals},'Retry')):
    el('div',{class:'desk-bag-summary'},el('div',{class:'desk-total-line'},el('p',{class:'desk-total'},el('strong',{},String(count)),count===1?' bag':' bags'),count?el('b',{class:'desk-meta'},weight(current.reduce((sum,line)=>sum+line.grams*line.quantity,0))):null),
     current.length?el('ul',{class:'desk-bag-list'},...current.map(line=>el('li',{},el('span',{},el('b',{},line.title),el('small',{},line.packLabel+' · '+grindFor(line).label)),el('strong',{},'× '+line.quantity)))):el('p',{class:'desk-meta'},totalsMode==='packed'?'No bags packed in open orders.':'No bags left to pack.'))));
  if(focusedMode)toggle.querySelector(`[data-totals-mode="${CSS.escape(focusedMode)}"]`)?.focus({preventScroll:true});
 }
 async function loadDeskTotals(){
  if(!wideDesk.matches||view!=='orders')return;
  const request=++totalsSequence,owner=orderingIdentity,scope=$('orderDispatchScope').value;
  try{
   const result=await staffJson('GET','packing-totals?'+new URLSearchParams({dispatch:scope}));
   if(request!==totalsSequence||owner!==orderingIdentity)return;
   if(!Array.isArray(result.remaining)||!Array.isArray(result.packed))throw new Error('Bag totals could not be verified.');
   deskTotals=result;
  }catch(error){
   if(request!==totalsSequence||owner!==orderingIdentity||error.quiet)return;
   deskTotals={error:true};
  }
  drawDeskTotals();
 }
 function renderPackingProgress(id){
  if(id===activeOrder)drawDesk();
  if(id===selected&&mobilePacking){
   const row=findOrder(id);
   if(row)replacePackingPanel($('mobilePacking'),row,packing?packingOrderBody(row,true):pendingPacking(()=>renderPackingProgress(id)));
  }
 }
 function setOrderBackLabel(){
  const prepared=$('orderDetail').querySelector('[data-done-delivery]:not([hidden])');
  $('doneOrder').textContent=mobilePacking?'Back to details':prepared?(view==='dispatch'?'Back to dispatch queue':'Back to orders'):'Done';
 }
 function setMobilePacking(active){
  const changed=mobilePacking!==active;
  mobilePacking=active;
  $('mobilePacking').hidden=!active;
  $('orderDetail').hidden=$('orderEdit').hidden=active;
  $('orderDialogAction').hidden=active;
  $('orderTitle').textContent=active&&canViewShipping(findOrder(selected))?'Prepare delivery':active?'Pack order':'Order details';
  setOrderBackLabel();
  if(active)renderPackingProgress(selected);
  else $('mobilePacking').replaceChildren();
  if(changed&&$('orderDialog').open)SC.reveal($(active?'mobilePacking':'orderDetail'),{offset:4});
 }
 async function saveDeskProgress(row,change,report,back=false){
  if(busy.has(row.id)||packProblems.has(row.id)||row.version!==findOrder(row.id)?.version)return false;
  const owner=orderingIdentity;
  const focusHost=mobilePacking&&selected===row.id?$('mobilePacking'):$('packingDesk');
  busy.add(row.id);renderPackingProgress(row.id);
  try{
   if(change.status){
    const order=await patch(row,change.status==='Ready'?{...change,requirePacked:true}:change);
    if(change.status!=='Dispatched'&&(activeOrder===row.id||selected===row.id))heldOrder={...order,account:row.account};
   }
   else{
    const {order}=await staffJson('PATCH','orders/'+encodeURIComponent(row.id)+'/packing',{ifVersion:row.version,...change});
    if(owner!==orderingIdentity||!started)return false;
    if(order?.id!==row.id||order.status!=='Preparing'||!Number.isSafeInteger(order.version)||order.version<row.version||!Array.isArray(order.packedLines)||order.packedLines.includes(change.line)!==change.packed)throw new Error('The packing update could not be confirmed.');
    const index=rows.findIndex(item=>item.id===row.id);
    if(index>=0&&rows[index].version<=order.version)rows[index]=order;
    if(heldOrder?.id===row.id&&heldOrder.version<=order.version)heldOrder=order;
   }
   if(owner!==orderingIdentity||!started)return false;
   if(change.status){
    toast(back?`${row.business}: moved back to ${change.status==='New'?'Received':change.status}`:`${row.business}: ${change.status}`);
    if(change.status==='Dispatched'){heldOrder=null;await load();}
    else if(back)await load();
    else if(selected===row.id&&mobilePacking)renderDetail(findOrder(row.id));
   }
   loadDeskTotals();return true;
  }catch(error){
   if(owner!==orderingIdentity||!started||error.quiet)return false;
   if(report&&(error.code==='royal_mail_handover_review'||isFinancialShippingError(error.code))){report(error.message,error);return false;}
   packProblems.set(row.id,error.message||'Could not confirm the update. Reload the order.');
   if(report)report(packProblems.get(row.id),error);
   return false;
  }finally{
   busy.delete(row.id);
   if(owner===orderingIdentity&&started){
    if(change.status)draw();
    renderPackingProgress(row.id);
    const selector=change.status?'[data-pack-next]:enabled':`[data-pack-line="${change.line}"]:enabled`;
    const target=focusHost.querySelector(selector)||focusHost.querySelector('.wp-pack-problem button');
    if(document.activeElement===document.body)target?.focus({preventScroll:true});
   }
  }
 }
 // The shipping response is authoritative for postage, tracked parcels and scan-driven dispatch.
 const shippingPath=row=>'orders/'+encodeURIComponent(row.id)+'/shipping';
 const isFinancialShippingError=code=>/^royal_mail_(?:account_on_hold|account_overdue|payment_required|payment_review)$/.test(code||'');
 function verifyShippingResult(result){
  if(!result||typeof result.enabled!=='boolean'||!Number.isSafeInteger(result.orderVersion)||
   (result.shipment!==null&&(!result.shipment||typeof result.shipment!=='object'||Array.isArray(result.shipment)))){
   throw new Error('Royal Mail details could not be verified.');
  }
  return result;
 }
 function canViewShipping(row){
  return /^(?:delivery|courier)$/i.test(row?.delivery||'')&&row.status!=='Cancelled'&&/^WS-[A-F0-9]{32}$/.test(row.id);
 }
 const {isRoyalMailTrackingHost}=SCWholesalePreparation;
 function deliveryAction(row,result){
  if(row.status==='New')return 'Open packing list';
  if(row.status==='Preparing')return 'Continue packing';
  if(result?.scanDispatch?.parcels?.some(parcel=>parcel.issue))return 'Review delivery';
  if(row.status==='Dispatched')return 'View tracking';
  if(!result)return 'Continue delivery';
  if(shippingOnHold(result)||shippingNeedsReview(result.shipment)||result.scanDispatch?.state==='review')return 'Review delivery';
  if(result.multiBox)return 'View parcels';
  if(result.canDownloadLabel)return result.shipment?.labelDownloadedAt?'View tracking':'Open label';
  return shippingCanCreate(result)?'Prepare Royal Mail label':'Review delivery';
 }
 function continueDelivery(row){
  if(['New','Preparing'].includes(row.status)){
   if(wideDesk.matches&&view==='orders'&&!$('orderDialog').open)return chooseDeskOrder(row.id).then(()=>{
    if(activeOrder===row.id)$('deskBusiness')?.focus({preventScroll:true});
   });
   if(!$('orderDialog').open)return openOrder(row.id,{prepare:true});
   showMobilePacking();
  }else openShipping(row.id);
 }
 function deliveryJourney(row,packingView=false){
  const preparing=['New','Preparing'].includes(row.status);
  const steps=el('div',{'data-delivery-steps':''});
  if(packing)drawDeliverySteps(steps,row);
  else{
   // Details already authorized by the server stay usable while the packing feature downloads.
   const owner=orderingIdentity;
   preparePacking().then(()=>{
    if(steps.isConnected&&$('orderDialog').open&&orderingIdentity===owner&&!document.documentElement.hasAttribute('data-orders-locked')){
     drawDeliverySteps(steps,row,shippingSummaries.get(row.id)?.result);
    }
   },()=>{});
  }
  const title=el('h3',{class:'journey-label'},'Delivery journey');
  if(!preparing)return shippingSummary(row,title,steps);
  const current=row.status==='New'?'Order received':'Packing in progress';
  return el('section',{class:packingView?'delivery-journey packing-progress':'delivery-journey','aria-label':'Delivery journey'},
   title,steps,packingView?null:el('div',{class:'royal-mail-summary-copy'},el('b',{},current),el('span',{},row.status==='New'?'Check the order and customer comments before packing.':'Tick each coffee as you pack it.')),
   packingView?null:el('button',{type:'button',class:'btn sm',onclick:()=>continueDelivery(row)},deliveryAction(row)));
 }
 function drawDeliverySteps(steps,row,result){
  const shipment=result?.orderVersion===row.version?result:null;
  steps.replaceChildren(packing.deliveryTrack(row,shipment?.scanDispatch,!!shipment?.shipment?.labelDownloadedAt||shipment?.multiBox&&shipment.readyForHandover));
 }
 const unsentReferenceCheck=shipment=>shipment?.state==='failed'&&shipment.referenceLookupFailure==='before_postage';
 function shippingNeedsReview(shipment){
  return !!(shipment?.orderChanged&&!unsentReferenceCheck(shipment)||shipment?.reviewRequired||['booking','review'].includes(shipment?.state));
 }
 function recoveryMessage(shipment){
  if(shipment?.recovery?.status==='needs_admin')return 'Automatic checks have stopped. Ask Admin to check this order in Click & Drop.';
  return SCWholesalePreparation.royalMailRecoverySchedule(shipment?.recovery,at=>date(at)+' (UK time)');
 }
 function bookingNotice(result){
  if(result?.bookingConfigured===false)return ['Royal Mail setup needed','Ask an admin to complete setup before booking.'];
  if(result?.bookingEnabled===false)return ['Royal Mail bookings paused','An admin can turn on new bookings.'];
  return null;
 }
 function bookedLabelProblem(shipment){
  return shipment?.state==='created'&&shipment.orderId&&shipment.problem;
 }
 function shippingSummaryText(row,result){
  const shipment=result?.shipment,notice=(!shipment||unsentReferenceCheck(shipment))&&bookingNotice(result);
  const scan=SCWholesalePreparation.royalMailScanStage(result?.scanDispatch);
  if(scan&&result.scanDispatch.parcels?.some(parcel=>parcel.issue))return [scan.title,scan.detail,'warning'];
  if(row.status==='Dispatched')return scan&&result.scanDispatch.state==='dispatched'?[scan.title,scan.detail,'ready']:
   ['Dispatch complete','Dispatch is recorded on the order.','ready'];
  if(result?.multiBox){
   if(scan)return [scan.title,scan.detail,'notice'];
   return ['Prepare parcel labels',`${result.boxesReadyForHandover} of ${result.boxCount} labels downloaded.`,'notice'];
  }
  if(shipment?.retiredTest)return ['Test postage request archived','','reference'];
  if(notice)return [...notice,'notice'];
  if(!result?.enabled)return ['Royal Mail unavailable','Use a courier tracking link at dispatch.','notice'];
  if(shipment?.recovery&&!shipment.orderChanged&&!shipment.reviewRequired)return [shipment.requestedAt?'Postage request unconfirmed':'Postage request pending',recoveryMessage(shipment),'warning'];
  if(shippingNeedsReview(shipment))return ['Royal Mail needs review','Check the saved booking before continuing.','warning'];
  if(shippingOnHold(result)||unsentReferenceCheck(shipment)&&financialHold(result))return ['Royal Mail label on hold',financialHold(result),'warning'];
  if(bookedLabelProblem(shipment))return ['Label needs attention','Review the existing booking in Click & Drop.','warning'];
  if(shipment?.referenceLookupFailure==='unconfirmed'&&!shippingBlocker(result))return ['Check the earlier postage request','Check the saved request before continuing.','warning'];
  if(shippingCanCreate(result))return tooHeavyForOneParcel(row)?['Multiple boxes needed','Weigh each sealed box and request its label.','notice']:
   [shipment&&!unsentReferenceCheck(shipment)?'Royal Mail label request failed':'Ready for a Royal Mail label','Review the packed parcel and request a label.','notice'];
  const blocker=shippingBlocker(result);
  if(blocker)return ['Label booking unavailable',blocker,'warning'];
  if(shipment?.state==='failed')return ['Booking needs attention','Ask an admin to check the booking.','warning'];
  if(!shipment)return ['No Royal Mail booking','','notice'];
  if(shipment.state==='created')return ['Royal Mail label pending','Finish the label in Click & Drop.','warning'];
  if(scan&&(shipment.labelDownloadedAt||result.scanDispatch.deliveryProgress||['partial','confirming','dispatched','review'].includes(result.scanDispatch.state)))return [scan.title,scan.detail,'notice'];
  return ['Royal Mail label ready',shipment.labelDownloadedAt?'Open the existing PDF to reprint.':'Print the PDF and attach it to the parcel.','ready'];
 }
 function canLeavePreparedParcel(row,result){
  return row.status==='Ready'&&result?.orderVersion===row.version&&findOrder(row.id)?.version===row.version&&
   SCWholesalePreparation.canFinishParcelPreparation(result);
 }
 async function finishParcelPreparation(){
  const owner=orderingIdentity,action=detailAction;
  if(!currentOrderWorkspace(owner,action))return;
  if(editing&&$('orderDialog').open){
   try{await preparePacking();}catch{if(currentOrderWorkspace(owner,action))toast('Could not load confirmation. Try again.');return;}
   if(!currentOrderWorkspace(owner,action)||!$('orderDialog').open)return;
   const confirmed=await packing.confirmAction({title:'Discard unsaved order changes?',detail:'The order stays as last saved. You’ll return to the dispatch queue.',accept:'Discard changes'});
   if(!confirmed||!currentOrderWorkspace(owner,action)||!$('orderDialog').open)return;
  }
  for(const dialog of [$('shippingDialog'),$('orderDialog')])if(dialog.open)dialog.close('to-prepare');
  chooseDispatchMode('single',{fetchData:false});
  showView('dispatch',{url:true,fetchData:false});
  if(dispatchQueue)dispatchQueue.selectStage('work');
  else await showQueue('work');
  if(view!=='dispatch'||dispatchMode!=='single'||!started)return;
  const heading=$('staffDispatchSingle').querySelector('h2');
  if(heading){heading.tabIndex=-1;heading.focus();}
 }
 function writeShippingSummary(card,row,result){
  const [title,detail,tone]=result?.orderVersion===row.version?shippingSummaryText(row,result):
   ['Order details changed','Reload the order before dispatch.','warning'];
  card.dataset.tone=tone;
  const copy=card.querySelector('[data-shipping-summary-copy]');
  copy.replaceChildren(el('b',{},title));
  if(detail)copy.append(el('span',{},detail));
  const action=card.querySelector('[data-royal-mail]');
  action.textContent=deliveryAction(row,result);
  const prepared=canLeavePreparedParcel(row,result);
  const done=card.querySelector('[data-done-delivery]');
  done.hidden=!prepared;
  done.onclick=prepared?finishParcelPreparation:null;
  const manual=card.querySelector('[data-manual-handover]');
  manual.hidden=!(row.status==='Ready'&&result?.orderVersion===row.version&&findOrder(row.id)?.version===row.version&&
   SCWholesalePreparation.canReviewManualHandover(result));
  action.classList.toggle('soft',prepared);
  if(selected===row.id&&$('orderDetail').contains(card))setOrderBackLabel();
  if(packing)drawDeliverySteps(card.querySelector('[data-delivery-steps]'),row,result);
  const listStage=$('orderList').querySelector(`[data-delivery-order="${CSS.escape(row.id)}"]`);
  if(listStage){listStage.textContent=title;listStage.hidden=false;}
 }
 function rememberShipping(row,result){
  if(result.orderVersion!==row.version)return;
  if(shippingSummaries.size>=32&&!shippingSummaries.has(row.id))shippingSummaries.delete(shippingSummaries.keys().next().value);
  shippingSummaries.set(row.id,{version:row.version,owner:orderingIdentity,expires:Date.now()+20000,result,promise:Promise.resolve(result)});
  for(const card of document.querySelectorAll('[data-shipping-summary]')){
   if(card.dataset.shippingSummary===row.id&&Number(card.dataset.orderVersion)===row.version)writeShippingSummary(card,row,result);
  }
 }
 function getShippingSummary(row){
  const owner=orderingIdentity,current=shippingSummaries.get(row.id);
  if(current?.owner===owner&&current.version===row.version&&current.expires>Date.now())return current;
  if(shippingSummaries.size>=32&&!shippingSummaries.has(row.id))shippingSummaries.delete(shippingSummaries.keys().next().value);
  const entry={owner,version:row.version,expires:Date.now()+20000,
   promise:staffJson('GET',shippingPath(row),undefined,{signal:AbortSignal.timeout(6000)}).then(verifyShippingResult)};
  shippingSummaries.set(row.id,entry);
  return entry;
 }
 function parcelReferences(numbers){
  if(!Array.isArray(numbers)||!numbers.length)return null;
  return el('div',{class:'order-parcel-references'},el('strong',{},numbers.length===1?'Tracking number':'Tracking numbers'),
   el('ul',{'aria-label':'Parcel tracking numbers'},...numbers.map(number=>el('li',{},el('code',{},number)))));
 }
 function shippingSummary(row,title,steps){
  if(!canViewShipping(row))return null;
  const checkStatus=['Ready','Dispatched'].includes(row.status);
  const copy=el('div',{class:'royal-mail-summary-copy','data-shipping-summary-copy':'','aria-live':'polite'},
   el('b',{},checkStatus?'Checking Royal Mail…':'Royal Mail shipping'));
  const card=el('section',{class:'delivery-journey','aria-label':'Delivery journey','data-shipping-summary':row.id,'data-order-version':row.version},
   title,steps,copy,row.status==='Dispatched'?parcelReferences(row.trackingNumbers):null,el('div',{class:'delivery-journey-actions'},
    el('button',{type:'button',class:'btn sm','data-done-delivery':'',hidden:true},'Done'),
    el('button',{type:'button',class:'btn sm','data-royal-mail':'',onclick:()=>openShipping(row.id)},deliveryAction(row)),
    el('button',{type:'button',class:'btn sm soft','data-manual-handover':'',hidden:true,onclick:()=>reviewHandover(row)},staffAccount?.user.role==='admin'?'Manual dispatch':'Report handover')));
  if(checkStatus){
   const entry=getShippingSummary(row);
   const current=()=>card.isConnected&&orderingIdentity===entry.owner&&shippingSummaries.get(row.id)===entry;
   void entry.promise.then(result=>{if(current()){entry.result=result;writeShippingSummary(card,row,result);}}).catch(error=>{
    if(current()&&!error.quiet)copy.replaceChildren(el('b',{},'Royal Mail status unavailable'),el('span',{},'Open Royal Mail to try again.'));
   });
  }
  return card;
 }
 let shippingPanel;
 function applyShippingOrder(updated){
  forgetPages();
  const index=rows.findIndex(item=>item.id===updated.id);
  if(index>=0)rows[index]=updated;
  heldOrder=updated;
  if(selected===updated.id)renderDetail(updated);
  draw();void load();
 }
 function shippingIsOpen(review){
  return shippingReview===review&&review.dialog.open&&review.body.isConnected&&started&&workspaceAccess&&
   orderingIdentity===review.owner&&!document.documentElement.hasAttribute('data-orders-locked');
 }
 function openShipping(id,changes={}){
  const row=findOrder(id);
  if(!started||!workspaceAccess||document.documentElement.hasAttribute('data-orders-locked')||!canViewShipping(row))return;
  const estimate=parcelEstimate(row),dialog=$('shippingDialog');
  const review=shippingReview={row,owner:orderingIdentity,result:null,busy:null,error:'',feedback:'',weight:estimate?String(estimate):'',estimated:!!estimate,confirming:false,
   changes,body:$('shippingBody'),dialog};
  const fromView=view,fromSelected=selected,fromDesk=activeOrder,fromQueue=queueAction;
  const otherDialogs=dialogs.filter(item=>item!==dialog);
  const sourceDialogs=otherDialogs.filter(item=>item.open);
  function sourceStillOpen(){
   return shippingIsOpen(review)&&view===fromView&&selected===fromSelected&&activeOrder===fromDesk&&queueAction===fromQueue&&
    otherDialogs.every(item=>item.open===sourceDialogs.includes(item));
  }
  function canStart(){
   if(!shippingIsOpen(review))return false;
   if(!sourceStillOpen()||findOrder(id)?.version!==row.version){dialog.close();return false;}
   return true;
  }
  async function loadPanel(){
   if(!canStart())return;
   review.body.replaceChildren(SC.skeleton({label:'Loading Royal Mail…',rows:3}));
   try{
    await Promise.all([ensureAssets('shipping'),preparePacking()]);
    if(!canStart())return;
    shippingPanel??=window.SCStaffShipping({
     $,staffJson,shippingPath,verifyShippingResult,canViewShipping,shippingIsOpen,currentReview:()=>shippingReview,
     unsentReferenceCheck,bookingNotice,shippingOnHold,financialHold,shippingCanCreate,shippingBlocker,recoveryMessage,
     bookedLabelProblem,isFinancialShippingError,rememberShipping,labelRequests,canLeavePreparedParcel,finishParcelPreparation,
     reviewDispatch,findOrder,applyShippingOrder,date,weight,lock,message
    });
   }catch{
    if(canStart())review.body.replaceChildren(el('div',{class:'notice',role:'alert'},
     el('p',{},'Royal Mail could not load. Check your connection and try again.'),
     el('button',{type:'button',class:'btn soft',onclick:loadPanel},'Try again')));
    return;
   }
   shippingPanel.open(review);
  }
  $('otherCourier').hidden=true;$('localDelivery').hidden=true;
  $('shippingPrimary').replaceChildren();
  const done=$('doneShipping');
  done.classList.add('soft');done.onclick=()=>dialog.close();
  openDialog(dialog);
  if(shippingPanel)shippingPanel.open(review);
  else void loadPanel();
 }
 const financialHold=result=>result?.eligibility?.eligible===false?result.eligibility.message||'Ask an admin to check the account.':'';
 const shippingBlocker=result=>!result?.shipment||result.shipment.state==='failed'?financialHold(result)||result?.recipientWarning||'':'';
 const shippingOnHold=result=>!!result?.shipment&&result.shipment.state!=='failed'&&!!financialHold(result);
 const shippingCanCreate=result=>result?.canCreate===true&&result.eligibility?.eligible===true&&
  (!result.shipment||result.shipment.state==='failed'&&!result.shipment.orderId&&!result.shipment.reviewRequired&&result.shipment.referenceLookupFailure!=='unconfirmed')&&!!result.bookingService&&
  Number.isSafeInteger(result.bookingVersion)&&!!result.recipient;
 function courierTrackingUrl(value){
  const link=value.trim();
  if(!link)return '';
  if(!/^https?:\/\//i.test(link)||/[\u0000-\u001f\u007f]/.test(link)||/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(link))return null;
  try{
   const url=new URL(link),authority=link.slice(link.indexOf('//')+2).split(/[/?#]/,1)[0];
   return url.hostname&&!url.username&&!url.password&&!authority.includes('@')?url:null;
  }catch{return null;}
 }
 function isRoyalMailUrl(url){
  return isRoyalMailTrackingHost(url?.hostname);
 }
 function liveHandover(review){
  return dispatchReview===review&&$('dispatchDialog').open&&started&&workspaceAccess&&orderingIdentity===review.owner&&
   !document.documentElement.matches('[data-orders-locked],[data-sc-session-locked]');
 }
 async function reviewHandover(row){
  if(busy.has(row.id)||row.status!=='Ready'||findOrder(row.id)?.version!==row.version)return;
  const admin=staffAccount?.user.role==='admin',confirm=$('confirmDeskDispatch'),body=$('deskDispatchBody');
  const review=dispatchReview={row,owner:orderingIdentity,manual:true,saving:false,selection:null};
  $('deskDispatchTitle').textContent=admin?'Manual dispatch':'Report handover';
  $('cancelDeskDispatch').textContent='Cancel';
  confirm.textContent=admin?'Confirm dispatch':'Send to Admin';confirm.disabled=true;
  body.replaceChildren(SC.skeleton({label:'Checking parcel tracking numbers…',rows:1}));
  openDialog($('dispatchDialog'));
  try{
   const result=await staffJson('GET','orders/'+encodeURIComponent(row.id)+'/handover',undefined,{signal:AbortSignal.timeout(10000)});
   if(!liveHandover(review))return;
   const {order,action}=result;
   const numbers=Array.isArray(order?.parcels)?order.parcels.map(parcel=>SCWholesalePreparation.royalMailTrackingNumber(parcel?.number)):[];
   if(order?.id!==row.id||order.version!==row.version||findOrder(row.id)?.version!==row.version||typeof order.token!=='string'||!order.token||
      action!==(admin?'dispatch':'report')||!numbers.length||numbers.some(number=>!number))throw new Error('Parcel details changed. Close this review and refresh the order.');
   const pending=action==='report'&&order.request,confirmation=el('input',{type:'checkbox',id:'confirmParcelHandover'});
   review.action=action;
   if(!pending)review.selection={id:order.id,version:order.version,token:order.token};
   confirmation.onchange=()=>{confirm.disabled=!review.selection||!confirmation.checked||review.saving;};
   body.replaceChildren(el('div',{class:'desk-dispatch-details'},
    el('h3',{},row.business),parcelReferences(numbers),
    pending?el('p',{},'This handover has already been sent to Admin. The order stays Ready until an administrator confirms dispatch.'):
     el('label',{class:'manual-handover-check'},confirmation,el('span',{},numbers.length===1?'I confirm the parcel was handed to the driver.':'I confirm every listed parcel was handed to the driver.')),
    pending?null:el('p',{class:'hint'},admin?'Confirming marks the order Dispatched and saves the tracking numbers.':'An administrator will review the handover and confirm dispatch.'),
    el('p',{id:'deskDispatchError',class:'edit-error',role:'alert',hidden:true})));
   if(pending)$('cancelDeskDispatch').textContent='Close';
  }catch(error){
   if(liveHandover(review)&&!error.quiet)body.replaceChildren(el('p',{class:'edit-error',role:'alert'},error.message||'Could not verify the parcel tracking numbers. Close the review and try again.'));
  }
 }
 async function submitHandover(review){
  const confirm=$('confirmDeskDispatch'),error=$('deskDispatchError');
  if(!liveHandover(review)||review.saving||!review.selection||!$('confirmParcelHandover')?.checked||confirm.disabled)return;
  if(findOrder(review.row.id)?.version!==review.selection.version){
   error.textContent='The order changed. Close this review and check the tracking numbers again.';error.hidden=false;confirm.disabled=true;return;
  }
  review.saving=true;confirm.disabled=true;$('closeDeskDispatch').disabled=$('cancelDeskDispatch').disabled=true;confirm.textContent='Recording…';$('deskDispatchForm').setAttribute('aria-busy','true');
  try{
   const response=await staffJson('POST','orders/'+encodeURIComponent(review.row.id)+'/handover',{confirmed:true,orders:[review.selection]},{signal:AbortSignal.timeout(15000)});
   if(!liveHandover(review))return;
   const result=response.results?.[0];
   if(response.results?.length!==1||result?.id!==review.row.id||result.ok!==true)throw new Error(result?.message||'The handover could not be confirmed.');
   shippingSummaries.delete(review.row.id);
   $('dispatchDialog').close();
   toast(review.action==='dispatch'?review.row.business+': dispatched':review.row.business+': handover sent to Admin');
   await load();
  }catch(problem){
   if(liveHandover(review)&&!problem.quiet){
    error.textContent=(problem.message||'The result could not be verified.')+' Close this review and reload the order before trying again.';
    error.hidden=false;confirm.textContent=review.action==='dispatch'?'Confirm dispatch':'Send to Admin';
    review.selection=null;confirm.disabled=true;
   }
  }finally{
   if(liveHandover(review)){$('deskDispatchForm').removeAttribute('aria-busy');$('closeDeskDispatch').disabled=$('cancelDeskDispatch').disabled=false;review.saving=false;}
  }
 }
 function bikeParcelSummary(parcel){
  const kilos=new Intl.NumberFormat('en-GB',{maximumFractionDigits:3}).format(parcel.weightGrams/1000);
  return `${parcel.boxes} ${parcel.boxes===1?'box':'boxes'} · ${kilos} kg packed`;
 }
 function bikeJourney(row){
  const messages={Ready:'Ready for courier pickup',Dispatched:'Handed to the bike courier',Cancelled:'Order cancelled'};
  const courierNotices={
   accepted:'WhatsApp accepted the collection message. That does not confirm pickup.',
   waiting:'The WhatsApp message is waiting to send or be checked.',
   review:'Check the WhatsApp conversation with an admin before arranging pickup. Do not send a duplicate.',
   'not-sent':'No pickup message was sent. Check with an admin and arrange collection directly.',
   withdrawn:'A pickup message may already have reached the courier. Check WhatsApp and let them know this order is no longer ready.',
  };
  const notice=row.status==='Ready'||(row.status!=='Dispatched'&&row.bikeCourierNotice==='withdrawn')?courierNotices[row.bikeCourierNotice]:null;
  return el('section',{class:'bike-journey','aria-label':BIKE_DELIVERY},
   el('h3',{},BIKE_DELIVERY),
   el('p',{},row.bikeCourierPausedUntil&&row.status==='Preparing'?'Pickup paused for a closure. Review the boxes and mark Ready on or after '+dispatchDay(row.bikeCourierPausedUntil)+'.':messages[row.status]||'Pack the coffee, then weigh the sealed boxes.'),
   notice?el('p',{class:'hint'},notice):null,
   row.bikeParcel?el('strong',{},bikeParcelSummary(row.bikeParcel)):null,
   courierReplies(row));
 }
 // The courier's WhatsApp replies about this order (the owner's request, 9 Dec 2026), newest first.
 const replyTime=new Intl.DateTimeFormat('en-GB',{weekday:'short',hour:'2-digit',minute:'2-digit',timeZone:'Europe/London'});
 function courierReplies(row){
  const replies=Array.isArray(row.bikeCourierReplies)?row.bikeCourierReplies:[];
  if(!replies.length)return null;
  return el('div',{class:'courier-replies'},el('h4',{},'Courier replied'),
   el('ul',{},...replies.map(reply=>el('li',{},el('time',{datetime:new Date(reply.sentAt).toISOString()},replyTime.format(reply.sentAt)),
    el('q',{},reply.text),reply.matched==='only'?el('span',{class:'hint'},'Matched as the only order waiting for him'):null))));
 }
 function reviewBikeParcel(row,changes={}){
  const boxes=el('input',{id:'bikeBoxes',type:'number',min:1,max:100,step:1,inputmode:'numeric',required:true});
  const gross=el('input',{id:'bikeWeight',type:'number',min:Math.max(1,row.grams)/1000,max:1000,step:0.001,inputmode:'decimal',required:true});
  if(row.bikeParcel){
   boxes.value=String(row.bikeParcel.boxes);
   gross.value=String(row.bikeParcel.weightGrams/1000);
  }
  const confirm=$('confirmDeskDispatch');
  dispatchReview={row,changes,bikeReady:true,saving:false};
  $('deskDispatchTitle').textContent='Ready for bike pickup';
  $('cancelDeskDispatch').textContent='Cancel';
  confirm.textContent='Mark ready';confirm.disabled=false;
  $('deskDispatchBody').replaceChildren(el('div',{class:'desk-dispatch-details'},
   el('h3',{},row.business),el('p',{class:'hint'},'Enter the total weight including boxes and packing materials.'),
   el('div',{class:'bike-parcel-fields'},
    el('label',{class:'field'},el('span',{},'Number of boxes'),boxes),
    el('label',{class:'field'},el('span',{},'Packed weight (kg)'),gross)),
   el('p',{class:'hint'},`Coffee weight: ${weight(row.grams)}`),
   el('p',{id:'deskDispatchError',class:'edit-error',role:'alert',hidden:true})));
  openDialog($('dispatchDialog'));
 }
 function reviewDispatch(row,changes={},otherCourier=false){
  if(busy.has(row.id))return;
  if(canViewShipping(row)&&!otherCourier){openShipping(row.id,changes);return;}
  const bike=row.delivery===BIKE_DELIVERY,collection=row.delivery==='Roastery collection';
  // otherCourier 'local': "Local delivery (no tracking)" (the owner's request, 30 Nov 2026): no link to enter.
  const local=otherCourier==='local'&&!collection;
  const requireCourierLink=!collection&&!local&&canViewShipping(row);
  const supplied=courierTrackingUrl(changes.trackingUrl??row.trackingUrl??'');
  const value=supplied&&(!requireCourierLink||!isRoyalMailUrl(supplied))?supplied.href:'';
  const tracking=collection||local||bike?null:el('input',{id:'deskTracking',type:'url',inputmode:'url',maxlength:'500',placeholder:'https://…',required:requireCourierLink,value});
  const confirm=$('confirmDeskDispatch');
  const review=dispatchReview={row,changes,saving:false,updateCarrierControls:()=>{
   const link=tracking&&courierTrackingUrl(tracking.value);
   confirm.disabled=review.saving||(requireCourierLink&&(!link||isRoyalMailUrl(link)));
   return !confirm.disabled;
  }};
  $('deskDispatchTitle').textContent=bike?'Bike courier handover':collection?'Confirm collection':local?'Local delivery':requireCourierLink?'Delivery by another courier':'Confirm dispatch';
  $('cancelDeskDispatch').textContent='Cancel';
  confirm.textContent=bike?'Confirm handover':collection?'Mark collected':'Mark dispatched';
  tracking?.addEventListener('input',review.updateCarrierControls);
  $('deskDispatchBody').replaceChildren(el('div',{class:'desk-dispatch-details'},el('h3',{},row.business),
   el('p',{},[row.address,row.postcode].filter(Boolean).join(', ')||row.delivery),
   bike&&row.bikeParcel?el('strong',{},bikeParcelSummary(row.bikeParcel)):null,
   tracking?el('label',{class:'field'},el('span',{},requireCourierLink?'Other courier’s tracking link':'Tracking link (optional)'),tracking):null,
   el('p',{class:'hint'},bike?'Confirm once the bike courier has collected the boxes.':collection?'Confirm once the customer has collected the order.':local?'Confirm once the order has been delivered or has left with the driver. There’s no tracking link: the customer’s shipped email goes without one.':'Confirm once the courier has collected the parcel. The tracking link is included in the customer’s dispatch email when enabled.'),
   el('p',{id:'deskDispatchError',class:'edit-error',role:'alert',hidden:true})));
  review.updateCarrierControls();openDialog($('dispatchDialog'));
 }
 const kv=(label,value)=>el('div',{class:'kv'},el('span',{},label),el('span',{},value||'None supplied'));
 function renderDetail(row){
  $('orderDetail').replaceChildren(el('div',{class:'business-title'},el('h3',{},row.business),orderPill(row)),el('p',{class:'detail-id'},row.id),warning(row.account,true),el('div',{class:'details'},kv('Location',row.locationName),kv('Received',date(row.createdAt)),...(dispatchText(row)?[kv('Dispatch',dispatchText(row))]:[]),kv('Reference',row.reference),kv('Delivery preference',row.delivery),...(row.takenSource?[kv('Came in',row.takenSource)]:[]),...(row.dispatchedBy?[kv('Dispatched by',`${row.dispatchedBy}${row.dispatchedAt?' · '+date(row.dispatchedAt):''}`)]:[]),...(row.changed?[kv('Bags changed',`${row.changed.byCustomer?'By the customer':'By Strangers'}, ${date(row.changed.at)}${row.changed.thisDeliveryOnly?' (this delivery only)':''}`)]:[]),...(row.skipped?[kv('Skipped',`${row.skipped.byCustomer?'By the customer':'By Strangers'}, ${date(row.skipped.at)}`)]:[])),el('h3',{class:'packing-heading'},'Packing list'),el('div',{class:'w-packing-list'},...row.lines.map(line=>{const grind=grindFor(line);return el('div',{class:'item w-packing-line w-grind-tone w-coffee-tone',style:`--w-grind-h:${grind.hue};${coffeeStyle(line)}`},el('span',{class:'w-pack-quantity'},el('b',{},String(line.quantity)),el('span',{},line.quantity===1?'bag':'bags')),el('span',{class:'tx'},el('b',{class:'w-pack-coffee'},el('span',{class:'w-coffee-swatch','aria-hidden':'true'}),line.title,decafLine(line)?el('span',{class:'w-decaf-label'},'Decaf'):null),line.recipe?el('span',{class:'w-recipe'},`Made from ${line.recipe}`):null,el('span',{class:'w-pack-size'},line.packLabel),el('span',{class:'w-grind-details'},el('span',{class:'w-grind-badge'},svg(grind.icon),grind.label),grind.hint?el('span',{class:'w-grind-hint'},grind.hint):null)))})),el('p',{class:'packing-total'},`${row.packs} ${row.packs===1?'bag':'bags'} · ${weight(row.grams)} total`));
  if((row.delivery==='Delivery'||row.delivery===BIKE_DELIVERY)&&(row.address||row.postcode))$('orderDetail').append(el('h3',{class:'packing-heading'},'Delivery address'),el('p',{class:'address'},[row.address,row.postcode].filter(Boolean).join('\n')));
  const instructions=[['Customer comments',row.customerNote],['Delivery notes',row.deliveryNotes]].filter(([,text])=>text);
  if(instructions.length){
   const notes=el('div',{class:'order-instructions'},...instructions.map(([label,text])=>el('p',{class:'wp-work-note'},el('b',{},label),text)));
   $('orderDetail').querySelector('.details').before(notes);
  }
  if(row.trackingUrl){try{const url=new URL(row.trackingUrl);if(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password)$('orderDetail').append(el('a',{href:url.href,target:'_blank',rel:'noopener noreferrer',class:'tracking'},'Track delivery ↗'))}catch{}}
  if(canViewShipping(row))$('orderDetail').querySelector('.detail-id').after(deliveryJourney(row));
  if(row.delivery===BIKE_DELIVERY)$('orderDetail').querySelector('.detail-id').after(bikeJourney(row));
  const switcher=courierSwitch(row);if(switcher)$('orderDetail').querySelector('.detail-id').after(switcher);
  setOrderBackLabel();
  $('orderDialogAction').replaceChildren();
  if(NEXT[row.status]&&!canViewShipping(row))$('orderDialogAction').append(el('button',{type:'button',class:'btn',onclick:()=>row.status==='Ready'&&row.delivery===BIKE_DELIVERY?reviewDispatch(row):showMobilePacking()},row.status==='Ready'&&row.delivery===BIKE_DELIVERY?'Hand to courier':row.status==='Ready'?'Process dispatch':'Pack order'));
  if(!editing)renderEdit(row);
  if(mobilePacking)renderPackingProgress(row.id);
 }
 // Status, internal note and tracking link: saved together, against the version on screen.
 function renderEdit(row){
  const options=row.delivery===BIKE_DELIVERY?STATUSES.filter(value=>value===row.status||(value!=='Ready'||row.status==='Preparing')&&(value!=='Dispatched'||row.status==='Ready')):STATUSES;
  const statusSelect=el('select',{id:'editStatus'},...options.map(s=>el('option',{value:s,...(s===row.status?{selected:true}:{})},s)));
  const tracking=el('input',{id:'editTracking',type:'url',inputmode:'url',maxlength:'500',placeholder:'https://…',autocomplete:'off',value:row.trackingUrl||''});
  const note=el('textarea',{id:'editNote',rows:'3',maxlength:'1000','aria-describedby':'editHint'});note.value=row.note||'';
  // The courier's tracking link, for orders being sent: there from the start, so it can be pasted in while
  // preparing and goes out with the customer's "shipped" email when the order is marked dispatched.
  const sending=row.delivery!=='Roastery collection'&&row.delivery!==BIKE_DELIVERY;
  const trackingField=el('label',{class:'field',id:'trackingField',hidden:!(sending||row.trackingUrl)},el('span',{},'Tracking link (optional)'),tracking,
   row.status!=='Dispatched'?el('small',{class:'field-hint'},'Add it before marking dispatched and it goes in the customer\'s shipped email.'):null);
  for(const input of [statusSelect,tracking,note])input.addEventListener('input',()=>{editing=true;});
  $('orderEdit').replaceChildren(
   el('div',{class:'edit-grid'},el('label',{class:'field'},el('span',{},'Status'),statusSelect),trackingField),
   el('label',{class:'field'},el('span',{},'Internal note'),note,el('small',{id:'editHint'},'For Strangers staff only. Customers never see it.')),
   el('p',{class:'edit-error',id:'editError',role:'alert',hidden:true}),
   el('div',{class:'edit-actions'},
    el('button',{type:'button',class:'btn soft',onclick:()=>printOne(row.id)},svg('doc'),'Print'),
    row.customerId?el('button',{type:'button',class:'btn soft',id:'tabToggle',onclick:()=>toggleTab(row.id)},row.onTab?'Take off tab':'Put on tab'):null,
    row.customerId&&OPEN_STATUSES.includes(row.status)?el('button',{type:'button',class:'btn soft',id:'changeBags',onclick:()=>openAmend(row)},'Change bags'):null,
    row.standingEvery&&OPEN_STATUSES.includes(row.status)?el('button',{type:'button',class:'btn soft',id:'skipDelivery',onclick:()=>askSkip(row)},'Skip this delivery'):null,
    el('button',{type:'button',class:'btn',id:'saveOrder',onclick:()=>save(row)},'Save')));
 }
 // Changing the bags (until dispatched, no invoice: the server checks) and skipping a standing delivery. Bags only:
 // the server prices them. On a standing order, the change is for this delivery or every one from now on.
 const OPEN_STATUSES=['New','Preparing','Ready'];
 let amend=null;
 async function openAmend(row){
  editing=true;
  const current=amend={row,catalogue:null,lines:row.lines.map(l=>({productId:l.productId,pack:l.pack,grind:l.grind,quantity:l.quantity})),scope:'once',busy:false,error:''};
  drawAmend();$('amendHeading').focus();
  try{
   const data=await staffJson('GET','catalogue?customer='+encodeURIComponent(row.customerId));
   if(amend!==current)return;
   // Coffees already on the order stay choosable even if no longer listed (they keep their saved price).
   for(const l of row.lines)if(!data.products.some(p=>p.id===l.productId))data.products.unshift({id:l.productId,title:l.title,packs:[l.pack],grinds:[{id:l.grind,label:l.grindLabel}],inStock:true});
   current.catalogue=data;drawAmend(true);
  }catch(e){if(!e.quiet&&amend===current){current.error=e.message;drawAmend(true);}}
 }
 const amendBags=()=>amend.lines.reduce((n,l)=>n+(Number(l.quantity)||0),0);
 const amendGrams=()=>amend.lines.reduce((n,l)=>n+(PACK[l.pack]?.grams||0)*(Number(l.quantity)||0),0);
 function amendTotals(){const box=$('amendTotals');if(box)box.textContent=`${amendBags()} ${amendBags()===1?'bag':'bags'} · ${weight(amendGrams())}`;const b=$('saveAmend');if(b)b.disabled=amend.busy||!amendBags();}
 function drawAmend(keepFocus=false){
  if(!amend)return;const row=amend.row;
  const active=keepFocus?document.activeElement?.id:null;
  const parts=[el('h3',{class:'packing-heading',id:'amendHeading',tabindex:'-1'},'Change bags')];
  if(!amend.catalogue)parts.push(amend.error?null:SC.skeleton({label:'Loading coffees…',rows:2}));
  else{
   parts.push(el('div',{class:'no-lines'},...amend.lines.map((l,i)=>lineRow(l,i,amend,drawAmend,amendTotals))),
    el('button',{type:'button',class:'btn soft sm',onclick:()=>{amend.lines.push(blankLine(amend));drawAmend();$('amendCoffee-'+amend.lines.length)?.focus();}},'Add another coffee'),
    el('p',{class:'no-totals',id:'amendTotals','aria-live':'polite'}));
   if(row.standingEvery)parts.push(el('fieldset',{class:'field no-seg'},el('legend',{},'Change'),el('div',{class:'filters seg',role:'group'},...[['once','Just this delivery'],['ongoing','Every delivery from now on']].map(([v,t])=>el('button',{type:'button',id:'amendScope-'+v,'aria-pressed':String(amend.scope===v),onclick:()=>{amend.scope=v;drawAmend(true)}},t))),
    el('small',{class:'hint'},amend.scope==='once'?'The next delivery goes back to the usual bags.':'These become the usual bags for this standing order.')));
  }
  parts.push(el('p',{class:'edit-error',role:'alert',hidden:!amend.error},amend.error||''),
   el('div',{class:'edit-actions'},el('button',{type:'button',class:'btn soft',id:'cancelAmend',onclick:closeAmend},'Cancel'),
    amend.catalogue?el('button',{type:'button',class:'btn',id:'saveAmend',onclick:saveAmend},amend.busy?'Saving…':'Save bags'):null));
  $('orderEdit').replaceChildren(...parts.filter(Boolean));amendTotals();
  if(amend.busy)for(const control of $('orderEdit').querySelectorAll('input,select,button'))control.disabled=true;
  if(active)$(active)?.focus({preventScroll:true});
 }
 function closeAmend(){const row=amend&&findOrder(amend.row.id);amend=null;editing=false;if(row){renderEdit(row);$('changeBags')?.focus();}}
 async function saveAmend(){
  if(!amend||amend.busy)return;
  const row=amend.row,lines=amend.lines.filter(l=>l.productId&&l.quantity>0).map(({productId,pack,grind,quantity})=>({productId,pack,grind,quantity}));
  if(!lines.length){amend.error='Keep at least one bag. To stop this delivery, skip it or cancel the order.';drawAmend();return;}
  amend.busy=true;amend.error='';drawAmend();
  const button=$('saveAmend'),owner=orderingIdentity;
  try{
   const {order}=await staffJson('PUT','orders/'+encodeURIComponent(row.id)+'/lines',{ifVersion:row.version,lines,...(row.standingEvery?{scope:amend.scope}:{})});
   const updated=rememberOrderResult(row,order,owner);
   if(!updated||!currentOrderEditor(row.id,button))return;
   const once=row.standingEvery&&amend.scope==='once';
   amend=null;editing=false;draw();renderDetail(updated);
   toast(`${order.business}: bags changed${once?' for this delivery':''}`);
  }catch(e){
   if(e.quiet||!currentOrderEditor(row.id,button))return;amend.busy=false;
   if(e.code==='conflict'){offerOrderReload(row,button,$('orderEdit').querySelector('.edit-error'));return;}
   amend.error=e.message;drawAmend();
  }
 }
 function askSkip(row){
  editing=true;
  const day=row.dispatchDate?new Date(row.dispatchDate+'T12:00:00Z').toLocaleDateString('en-GB',{weekday:'long',day:'numeric',month:'long',timeZone:'UTC'}):'';
  $('orderEdit').replaceChildren(el('div',{class:'detail-note skip-note',id:'skipDetail'},el('b',{},'Skip this delivery?'),`Nothing goes out${day?' on '+day:''}. It's marked skipped and the next delivery is made with the usual bags.`),
   el('p',{class:'edit-error',id:'skipError',role:'alert',hidden:true}),
   el('div',{class:'edit-actions'},el('button',{type:'button',class:'btn soft',id:'keepDelivery','aria-describedby':'skipDetail',onclick:()=>{editing=false;renderEdit(row);$('skipDelivery').focus();}},'Keep it'),el('button',{type:'button',class:'btn',id:'confirmSkip',onclick:()=>skipDelivery(row)},'Skip this delivery')));
  $('keepDelivery').focus();
 }
 async function skipDelivery(row){
  const button=$('confirmSkip'),owner=orderingIdentity;if(button.disabled)return;button.disabled=$('keepDelivery').disabled=true;button.textContent='Skipping…';
  try{const {order}=await staffJson('POST','orders/'+encodeURIComponent(row.id)+'/skip',{ifVersion:row.version});if(!rememberOrderResult(row,order,owner)||!currentOrderEditor(row.id,button))return;editing=false;$('orderDialog').close();toast(`${order.business}: delivery skipped${order.bikeCourierNotice==='withdrawn'?'. Check WhatsApp: the courier may already have been told to collect.':''}`);await load();}
  catch(e){if(e.quiet||!currentOrderEditor(row.id,button))return;const box=$('skipError');if(box){box.textContent=e.code==='conflict'?'Someone else changed this order. Close it and open it again.':e.message;box.hidden=false;}button.disabled=$('keepDelivery').disabled=false;button.textContent='Skip this delivery';}
 }
 function showMobilePacking(){
  setMobilePacking(true);$('mobilePacking').parentElement.scrollTop=0;$('orderTitle').focus({preventScroll:true});
 }
 function openOrder(id,{prepare=false,fromQueuePacking=false,fromDesk=false}={}){
  warmPacking();
  return withOrder(id,row=>{
   selected=id;packingTrigger=fromQueuePacking?id:null;editing=false;setMobilePacking(false);renderDetail(row);
   const dialog=$('orderDialog');
   if(view==='orders'&&!fromQueuePacking){
    const key=CSS.escape(id),queueRow=`#orderList [data-order-id="${key}"]`;
    const opener=fromDesk?`#packingDesk [data-desk-order-detail="${key}"]`:queueRow;
    openListDialog(dialog,'orders',opener,'search',fromDesk?queueRow:undefined);
   }else openDialog(dialog);
   if(prepare&&['New','Preparing'].includes(row.status))showMobilePacking();
  });
 }
 async function patch(row,changes){
  const owner=orderingIdentity,expectedStatus=changes.status||row.status;
  const response=await fetch('/api/staff-orders/orders/'+encodeURIComponent(row.id),{method:'PATCH',cache:'no-store',headers:{'content-type':'application/json'},body:JSON.stringify({ifVersion:row.version,status:row.status,...changes})});
  let data;try{data=await response.json();}catch(e){if(!started||orderingIdentity!==owner)throw Object.assign(e,{quiet:true});throw new Error('The update could not be confirmed. Refresh orders before trying again.');}
  if(!started||orderingIdentity!==owner)throw Object.assign(new Error('The signed-in account changed.'),{quiet:true});
  if(response.status===403){lock(true);message('You no longer have access to wholesale orders.',{denied:true});throw Object.assign(new Error('No access.'),{quiet:true});}
  if(!response.ok)throw Object.assign(new Error(data.message||'The order could not be saved. Check your connection and try again.'),{code:data.code});
  if(data.order?.id!==row.id||data.order.status!==expectedStatus||!Number.isSafeInteger(data.order.version)||data.order.version<=row.version)throw new Error('The update could not be confirmed. Refresh orders before trying again.');
  rememberOrderResult(row,data.order,owner);
  return data.order;
 }
 // A completed change still belongs in its own cached order when staff have moved elsewhere.
 function rememberOrderResult(row,order,owner){
  forgetPages();
  if(!started||orderingIdentity!==owner||document.documentElement.matches('[data-orders-locked],[data-sc-session-locked]'))return null;
  if(order?.id!==row.id||!Number.isSafeInteger(order.version)||order.version<row.version)throw new Error('The order update could not be verified. Reopen the order to check.');
  const index=rows.findIndex(item=>item.id===row.id),known=findOrder(row.id);
  const updated=known?.version>order.version?known:{...row,...order,account:known?.account??row.account};
  if(index>=0)rows[index]=updated;
  if(heldOrder?.id===row.id&&heldOrder.version<=updated.version)heldOrder=updated;
  return updated;
 }
 // Only the editor that submitted a change may display its result. Staff can open another order while saving.
 function currentOrderEditor(id,control){
  return selected===id&&$('orderDialog').open&&control.isConnected&&started&&workspaceAccess&&
   !document.documentElement.matches('[data-orders-locked],[data-sc-session-locked]');
 }
 function offerOrderReload(row,submit,error){
  const focused=document.activeElement===submit||document.activeElement===document.body;
  const message=el('span',{},'Someone else changed this order. Your draft is still here.');
  const retry=el('button',{type:'button',class:'btn soft sm'},'Discard draft and reload');
  const owner=orderingIdentity;
  retry.onclick=async()=>{
   if(retry.getAttribute('aria-disabled')==='true')return;
   retry.setAttribute('aria-disabled','true');retry.textContent='Reloading…';
   try{
    const {order}=await staffJson('GET','orders/'+encodeURIComponent(row.id));
    if(!currentOrderEditor(row.id,retry))return;
    if(order?.id!==row.id||!Array.isArray(order.lines))throw new Error('Could not verify the order details.');
    const updated=rememberOrderResult(row,order,owner);
    if(!updated||!Array.isArray(updated.lines))throw new Error('The order changed again. Try reloading.');
    const restoreFocus=document.activeElement===retry;
    editing=false;amend=null;draw();renderDetail(updated);
    if(restoreFocus)$(submit.id==='saveAmend'?'changeBags':'saveOrder')?.focus({preventScroll:true});
   }catch(e){
    if(e.quiet||!currentOrderEditor(row.id,retry))return;
    message.textContent=(e.message||'Could not reload the order.')+' Your draft is still here.';
    retry.removeAttribute('aria-disabled');retry.textContent='Discard draft and reload';
   }
  };
  submit.disabled=true;submit.textContent=submit.id==='saveAmend'?'Save bags':'Save';
  error.classList.add('edit-conflict');error.replaceChildren(message,retry);error.hidden=false;
  if(focused)retry.focus({preventScroll:true});
 }
 async function save(row){
  const id=row.id,button=$('saveOrder');
  if(!button||button.getAttribute('aria-disabled')==='true'||!currentOrderEditor(id,button))return;
  if(row.delivery===BIKE_DELIVERY&&row.status==='Preparing'&&$('editStatus').value==='Ready'){
   if(!row.lines.every((_,i)=>row.packedLines?.includes(i))){
    const error=$('editError');error.textContent='Tick each coffee in the packing list before marking this order ready.';error.hidden=false;return;
   }
   reviewBikeParcel(row,{note:$('editNote').value});return;
  }
  if(row.status!=='Dispatched'&&$('editStatus').value==='Dispatched'){reviewDispatch(row,{note:$('editNote').value,trackingUrl:$('editTracking').value.trim()});return;}
  const error=$('editError'),controls=[...$('orderEdit').querySelectorAll('input:enabled,textarea:enabled,select:enabled,button:enabled')].filter(item=>item!==button);
  error.hidden=true;editing=true;button.setAttribute('aria-disabled','true');button.textContent='Saving…';
  for(const control of controls)control.disabled=true;
  try{
   const order=await patch(row,{status:$('editStatus').value,note:$('editNote').value,trackingUrl:$('editTracking').value.trim()});
   if(!currentOrderEditor(id,button))return;
   const restoreFocus=document.activeElement===button;
   editing=false;draw();renderDetail(findOrder(id)||order);toast(`${order.business}: ${order.status}`);
   if(restoreFocus)$('saveOrder').focus({preventScroll:true});
  }catch(e){
   if(e.quiet||!currentOrderEditor(id,button))return;
   if(e.code==='conflict')offerOrderReload(row,button,error);
   else{error.textContent=e.message;error.hidden=false;}
  }finally{
   if(currentOrderEditor(id,button)){
    for(const control of controls)control.disabled=false;
    button.removeAttribute('aria-disabled');button.textContent='Save';
   }
  }
 }
 async function quick(id){
  const row=rows.find(r=>r.id===id),next=row&&NEXT[row.status];if(!next||busy.has(id))return;
  if(row.status==='New'||row.status==='Preparing'){await openOrder(id,{prepare:true,fromQueuePacking:true});return;}
  await withOrder(id,canViewShipping(row)?continueDelivery:reviewDispatch);
 }

 // Printing and bags to process (shared with Admin: /shared/wholesale-packing.js).
 async function fetchPrint(scope){
  const query=scope.ids?'ids='+encodeURIComponent(scope.ids.join(',')):'status='+encodeURIComponent(scope.status);
  const response=await fetch('/api/staff-orders/print?'+query,{cache:'no-store'});
  if(response.status===403){lock(true);message('You no longer have access to wholesale orders.',{denied:true});throw Object.assign(new Error('No access.'),{quiet:true});}
  const data=await response.json().catch(()=>({}));
  if(!response.ok||!Array.isArray(data.orders))throw new Error(data.message||'Orders could not be loaded for printing.');
  return data;
 }
 async function printScope(scope,options){
  const owner=orderingIdentity,request=detailAction;
  try{
   const [{orders,printedAt}]=await Promise.all([fetchPrint(scope),preparePacking()]);
   if(owner!==orderingIdentity||request!==detailAction||document.documentElement.hasAttribute('data-orders-locked'))return;
   if(!orders.length){toast(scope.ids?'Those orders are no longer available.':`No ${scope.label.toLowerCase()} to print.`);return;}
   packing.printOrders(orders,scope.label,printedAt,options);
  }
  catch(e){if(!e.quiet)toast(e.message);}
 }
 function printOne(id){const row=findOrder(id);if(row)printScope({ids:[id],label:row.business});}
 async function openTotals(selectedIds){
  let current=selectedIds.length?'selected':'New',revision=0;
  const dialog=$('totalsDialog'),body=$('totalsBody'),printTotals=$('printTotals'),printSheets=$('printSheets');
  const scopes={New:{status:'New',label:'New orders'},open:{status:'New,Preparing',label:'New and preparing orders'},selected:{ids:selectedIds,label:`${selectedIds.length} selected ${selectedIds.length===1?'order':'orders'}`}};
  const choices=[['New','New'],['open','New & preparing'],...(selectedIds.length?[['selected','Selected']]:[])];
  const segment=el('div',{class:'filters seg',role:'group','aria-label':'Which orders','data-sc-slider':'staff-print-scope'});
  const options=new Map(choices.map(([key,label])=>[key,el('button',{type:'button','aria-pressed':String(current===key),onclick:()=>drawTotals(key)},label)]));
  segment.append(...options.values());
  async function drawTotals(key){
   current=key;
   const request=++revision,scope=scopes[key];
   const active=()=>dialog.open&&segment.isConnected&&request===revision;
   for(const [id,button] of options)button.setAttribute('aria-pressed',String(key===id));
   printTotals.disabled=printSheets.disabled=true;
   body.setAttribute('aria-busy','true');
   body.replaceChildren(SC.skeleton({label:'Loading bag totals…',rows:2}));
   try{
    const [{orders}]=await Promise.all([fetchPrint(scope),preparePacking()]);
    if(!active())return;
    body.replaceChildren(packing.summaryBody(orders,scope.label));
    SC.reveal(body);
    printTotals.disabled=printSheets.disabled=!orders.length;
   }catch(e){
    if(!e.quiet&&active())body.replaceChildren(el('p',{class:'edit-error',role:'alert'},e.message),
     el('button',{type:'button',class:'btn soft',onclick:()=>{options.get(key).focus();drawTotals(key);}},'Retry'));
   }finally{if(active())body.removeAttribute('aria-busy');}
  }
  $('totalsScope').replaceChildren(segment);
  printTotals.onclick=()=>printScope(scopes[current],{onlyTotals:true});
  printSheets.onclick=()=>printScope(scopes[current]);
  openDialog(dialog);await drawTotals(current);
 }

 // Customer tabs: a running tally of each customer's orders until 6 kg, then cleared (or sooner). No money here.
 async function tabRequest(method,path,body){
  const response=await fetch('/api/staff-orders/'+path,{method,cache:'no-store',headers:{'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  const data=await response.json().catch(()=>({}));
  if(response.status===403){lock(true);message('You no longer have access to wholesale orders.',{denied:true});throw Object.assign(new Error('No access.'),{quiet:true});}
  if(!response.ok)throw Object.assign(new Error(data.message||'That could not be saved. Check your connection and try again.'),{code:data.code});
  return data;
 }
 async function toggleTab(id){
  const row=findOrder(id),button=$('tabToggle'),owner=orderingIdentity;if(!row||!button)return;
  button.disabled=true;
  try{const {order}=await tabRequest('PUT','orders/'+encodeURIComponent(id)+'/tab',{ifVersion:row.version,onTab:!row.onTab});
   const updated=rememberOrderResult(row,order,owner);
   if(!updated||!currentOrderEditor(id,button))return;
   draw();renderDetail(updated);toast(order.onTab?`${order.business}: on the tab`:`${order.business}: off the tab`);if(view==='tabs')loadTabs();}
  catch(e){if(e.quiet||!currentOrderEditor(id,button))return;toast(e.code==='conflict'?'That order changed elsewhere. Reloaded: try again.':e.message);if(e.code==='conflict')await load();}
  finally{if(currentOrderEditor(id,button))button.disabled=false;}
 }
 // Royal Mail or the bike courier for this order (the owner's request, 10 Dec 2026), until it goes out. The server
 // refuses bike while a Royal Mail label stands, and cancels the courier's collection when switching away after he was told.
 const SWITCHABLE=['New','Preparing','Ready'];
 function courierSwitch(row){
  if(!row.customerId||!SWITCHABLE.includes(row.status)||(row.delivery!=='Delivery'&&row.delivery!==BIKE_DELIVERY))return null;
  const bike=row.delivery===BIKE_DELIVERY;
  return el('div',{class:'courier-switch'},el('span',{},'Sending by'),el('strong',{},bike?'Bike courier':'Royal Mail'),
   el('button',{type:'button',class:'btn sm soft','data-courier-switch':'',disabled:busy.has(row.id),onclick:e=>switchCourier(row.id,e.currentTarget)},
    bike?'Send by Royal Mail instead':'Send by bike courier instead'));
 }
 function askBikeParcel(row){
  return new Promise(resolve=>{
   const boxes=el('input',{type:'number',min:1,max:100,step:1,inputmode:'numeric',required:true,value:String(row.bikeParcel?.boxes||1)});
   const gross=el('input',{type:'number',min:Math.max(1,row.grams)/1000,max:1000,step:0.001,inputmode:'decimal',required:true,
    value:row.bikeParcel?String(row.bikeParcel.weightGrams/1000):''});
   const error=el('p',{class:'edit-error',role:'alert',hidden:true});
   const dialog=el('dialog',{class:'courier-parcel-dialog','aria-labelledby':'courierParcelTitle'},
    el('form',{method:'dialog',novalidate:true},el('h2',{id:'courierParcelTitle'},'Send by bike courier'),
     el('p',{class:'hint'},`${row.business} is already Ready, so the courier will be told straight away (within his hours). Enter the total weight including boxes and packing.`),
     el('div',{class:'bike-parcel-fields'},el('label',{class:'field'},el('span',{},'Number of boxes'),boxes),el('label',{class:'field'},el('span',{},'Packed weight (kg)'),gross)),
     el('p',{class:'hint'},`Coffee weight: ${weight(row.grams)}`),error,
     el('div',{class:'edit-actions'},el('button',{type:'button',class:'btn soft',onclick:()=>{dialog.close();}},'Cancel'),el('button',{type:'submit',class:'btn',value:'ok'},'Tell the courier'))));
   let answer=null;
   dialog.querySelector('form').addEventListener('submit',event=>{
    const count=Number(boxes.value),grams=Math.round(Number(gross.value)*1000);
    if(!Number.isInteger(count)||count<1||count>100||!Number.isFinite(grams)||grams<Math.max(1,row.grams)){
     event.preventDefault();error.hidden=false;error.textContent='Enter 1–100 boxes and a packed weight of at least '+weight(row.grams)+'.';return;}
    answer={boxes:count,weightGrams:grams};
   });
   dialog.addEventListener('close',()=>{dialog.remove();resolve(answer);});
   document.body.append(dialog);dialog.showModal();boxes.focus();
  });
 }
 async function switchCourier(id,button){
  const row=findOrder(id),owner=orderingIdentity;if(!row||busy.has(id))return;
  const toBike=row.delivery!==BIKE_DELIVERY,told=['accepted','review'].includes(row.bikeCourierNotice);
  let bikeParcel=null;
  if(toBike&&row.status==='Ready'){bikeParcel=await askBikeParcel(row);if(!bikeParcel)return;}
  else if(!(await packing.confirmAction(toBike?{title:`Send ${row.business} by bike courier?`,
    detail:'The courier will be messaged when the order is marked Ready. Its delivery charge stays the same.',accept:'Send by bike courier'}
   :{title:`Send ${row.business} by Royal Mail?`,detail:told?'The courier was already told this order is ready to collect, so he\'ll be sent a message cancelling the collection.':'The bike courier won\'t be told about this order.',accept:'Send by Royal Mail'})))return;
  const latest=findOrder(id);if(!latest||latest.version!==row.version)return toast('That order changed elsewhere. Check it and try again.');
  busy.add(id);if(button?.isConnected)button.disabled=true;
  try{const {order,cancellation}=await tabRequest('PUT','orders/'+encodeURIComponent(id)+'/courier',{ifVersion:row.version,courier:toBike?'bike':'royal-mail',...(bikeParcel?{bikeParcel}:{})});
   const updated=rememberOrderResult(row,order,owner);if(!updated)return;
   busy.delete(id);draw();if($('orderDialog')?.open&&$('orderDetail').querySelector('.detail-id')?.textContent===id)renderDetail(updated);
   toast(toBike?(bikeParcel?`${order.business}: going by bike courier. The courier is being told it's ready.`:`${order.business}: going by bike courier`)
    :(cancellation?`${order.business}: going by Royal Mail. The courier is being sent a cancellation.`:`${order.business}: going by Royal Mail`));}
  catch(e){if(e.quiet)return;toast(e.code==='conflict'?'That order changed elsewhere. Reloaded: try again.':e.message);if(e.code==='conflict')await load();}
  finally{busy.delete(id);if(button?.isConnected)button.disabled=false;}
 }
 // What's on a tab, itemised by coffee, bag size and grind (no prices), and a shorter version for the cards.
 const itemText=i=>`${i.size} · ${i.grind}${i.decaf?' · Decaf':''}`;
 const tabItemList=items=>el('ul',{class:'tab-items'},...items.map(i=>el('li',{},el('span',{class:'tab-item-n'},`${i.bags} ×`),el('span',{class:'tab-item-t'},el('b',{},i.title),el('span',{class:'row-meta'},itemText(i))),el('span',{class:'tab-item-kg'},weight(i.grams)))));
 const tabItemPeek=items=>{const shown=items.slice(0,3);return el('span',{class:'tab-peek'},...shown.map(i=>el('span',{},`${i.bags} × ${i.title} · ${i.size} · ${i.grind}${i.decaf?' · Decaf':''}`)),items.length>3?el('span',{class:'row-meta'},`and ${items.length-3} more`):null);};
 const orderLineText=o=>(o.lines||[]).map(l=>`${l.bags} × ${l.title} ${l.size} ${l.grind}${l.decaf?' decaf':''}`).join(', ');
 function tabProgress(t,threshold){
  const counted=Math.min(t.grams,threshold),pct=Math.round(counted/threshold*100);
  return el('div',{class:'tab-progress'+(t.ready?' ready':''),role:'progressbar','aria-label':'Tab weight',
   'aria-valuemin':'0','aria-valuemax':String(threshold/1000),'aria-valuenow':String(counted/1000),
   'aria-valuetext':`${weight(t.grams)} of ${weight(threshold)}`},el('span',{style:`width:${pct}%`}));
 }
 function drawTabs(){
  const focused=document.activeElement;
  const opener=focused.dataset.tab?'[data-tab="'+CSS.escape(focused.dataset.tab)+'"]':
   focused.dataset.cleared?'[data-cleared="'+CSS.escape(focused.dataset.cleared)+'"]':null;
  const open=tabs.open,ready=open.filter(t=>t.ready).length;
  $('tabCount').textContent=open.length?`${open.length} ${open.length===1?'tab':'tabs'}${ready?` · ${ready} ready to clear`:''}`:'';
  $('tabList').replaceChildren(...open.map(t=>el('button',{type:'button',class:'tab-card'+(t.ready?' ready':''),'data-tab':t.customerId,onclick:()=>openTab(t.customerId)},
   el('span',{class:'tab-head'},el('b',{},t.business),t.ready?el('span',{class:'pill ready'},svg('ok'),'Ready to clear'):t.autoTab?el('span',{class:'pill'},'Automatic'):null),
   el('span',{class:'tab-kg'},el('strong',{},weight(t.grams)),el('span',{},` of ${weight(tabs.threshold)}`)),
   tabProgress(t,tabs.threshold),
   t.items?.length?tabItemPeek(t.items):null,
   el('span',{class:'row-meta'},t.orders.length?`${t.orders.filter(o=>o.counts).length} ${t.orders.filter(o=>o.counts).length===1?'order':'orders'} · ${t.packs} ${t.packs===1?'bag':'bags'}${t.ready?'':` · ${weight(t.toGo)} to go`}`:'Nothing on the tab yet'))));
  if(!open.length)$('tabList').append(el('div',{class:'empty'},'No open tabs. Open an order and choose Put on tab.'));
  // Cleared tabs open to show what was on them.
  $('clearedList').replaceChildren(...tabs.cleared.map(c=>el('button',{type:'button',class:'order-row cleared-row','data-cleared':c.id,onclick:()=>openCleared(c.id)},el('span',{},el('b',{},c.business),el('span',{class:'row-meta'},`${c.kept?.length?'Part cleared':'Cleared'} ${date(c.clearedAt)} by ${c.clearedBy}${c.kept?.length?` · ${c.kept.length} kept on the tab`:''}`)),el('span',{class:'row-end'},el('span',{class:'cleared-kg'},weight(c.grams)),c.kept?.length?pill('Part'):null,c.early?pill('Early'):null,svg('chev')))));
  if(!tabs.cleared.length)$('clearedList').append(el('div',{class:'empty'},'No tabs cleared yet.'));
  if(opener)($('tabsView').querySelector(opener)||$('refreshTabs')).focus({preventScroll:true});
  if($('tabDialog').open&&tabSelected&&!tabConfirm){const t=open.find(x=>x.customerId===tabSelected);if(t)renderTab(t);else $('tabDialog').close();}
 }
 // Which orders on the open tab are ticked to clear (all of them unless someone unticks some); the rest stay on the tab.
 let tabPick=new Set();
 const ordered=o=>'Ordered '+new Date(o.createdAt).toLocaleDateString('en-GB',{timeZone:'Europe/London',weekday:'short',day:'numeric',month:'short',year:'numeric'});
 const sumOf=list=>{const c=list.filter(o=>o.counts);return{orders:list.length,grams:c.reduce((t,o)=>t+(o.grams||0),0),packs:c.reduce((t,o)=>t+(o.packs||0),0)};};
 function renderTab(t,focusTarget){
  const focused=document.activeElement,orderId=focused?.dataset.tabOrder;
  const actionId=$('tabFoot').contains(focused)?focused.id:null;
  $('tabTitle').textContent=t.business;
  tabPick=new Set([...tabPick].filter(id=>t.orders.some(o=>o.id===id)));
  const picked=t.orders.filter(o=>tabPick.has(o.id)),keep=t.orders.filter(o=>!tabPick.has(o.id)),pick=sumOf(picked),rest=sumOf(keep),all=!keep.length;
  const last=t.lastCleared;
  $('tabDetail').replaceChildren(
   el('div',{class:'tab-summary'+(t.ready?' ready':'')},el('div',{class:'tab-kg big'},el('strong',{},weight(t.grams)),el('span',{},` of ${weight(tabs.threshold)}`)),tabProgress(t,tabs.threshold),
    el('p',{},t.ready?'This tab has reached 6 kg and is ready to clear.':`${weight(t.toGo)} to go before it's ready to clear. You can clear it sooner if needed.`),
    last?el('p',{class:'row-meta tab-last'},`Last cleared ${date(last.clearedAt)} by ${last.clearedBy}: ${weight(last.grams)}${last.partial?' (part of the tab; the rest stayed on it)':''}`):null),
   ...(t.items?.length?[el('h3',{class:'packing-heading'},'On the tab'),tabItemList(t.items)]:[]),
   el('h3',{class:'packing-heading'},'Orders on the tab'),
   t.orders.length>1?el('p',{class:'hint'},'Untick any orders that should stay on the tab. Only the ticked ones are cleared.'):null,
   t.orders.length?tabOrderList(t.orders,true,t):el('p',{class:'hint'},'Nothing on this tab yet. New orders will be added automatically.'),
   el('p',{class:'edit-error',id:'tabError',role:'alert',hidden:true}));
  const label=all?(t.ready?'Clear tab':'Clear tab early'):`Clear ${picked.length} of ${t.orders.length}`;
  const question=all?(t.ready?`Clear ${weight(t.grams)}?`:`Clear early at ${weight(t.grams)}?`):`Clear ${weight(pick.grams)}? ${rest.orders} ${rest.orders===1?'order stays':'orders stay'} on the tab (${weight(rest.grams)}).`;
  $('tabFoot').replaceChildren(...(t.orders.length?(tabConfirm&&picked.length?[el('span',{},question),el('div',{class:'edit-actions'},el('button',{type:'button',class:'btn soft',id:'cancelClear',onclick:()=>{tabConfirm=false;renderTab(t,'clearTab')}},'Cancel'),el('button',{type:'button',class:'btn',id:'confirmClear',onclick:()=>clearTabNow(t)},all?'Clear tab':'Clear these'))]
   :[el('span',{},!picked.length?'Tick the orders to clear':all?(t.ready?'Ready to clear':'Not at 6 kg yet'):`${weight(pick.grams)} to clear · ${weight(rest.grams)} stays`),el('button',{type:'button',class:'btn'+(t.ready||!all?'':' soft'),id:'clearTab',disabled:!picked.length,onclick:()=>{tabConfirm=true;renderTab(t,'cancelClear');SC.reveal($('tabFoot'));}},label)]):[el('span',{}),el('button',{type:'button',class:'btn soft',id:'doneTab',onclick:()=>$('tabDialog').close()},'Done')]));
  const restored=orderId?$('tabDetail').querySelector(`[data-tab-order="${CSS.escape(orderId)}"]`):$(focusTarget||actionId);
  restored?.focus({preventScroll:true});
 }
 function tabOrderList(orders,open,t){
  return el('div',{class:'order-list glass'},...orders.map(o=>{
   const box=open&&t?el('input',{type:'checkbox',class:'tab-pick','data-tab-order':o.id,'aria-label':`Clear the order of ${date(o.createdAt)}`,...(tabPick.has(o.id)?{checked:true}:{}),onchange:e=>{e.target.checked?tabPick.add(o.id):tabPick.delete(o.id);tabConfirm=false;renderTab(t);}}):null;
   const body=el('span',{},el('b',{},ordered(o)+(o.reference?' · '+o.reference:'')),el('span',{class:'row-meta'},`${o.packs} ${o.packs===1?'bag':'bags'} · ${weight(o.grams)}${o.counts?'':' · cancelled, not counted'}`),o.lines?.length?el('span',{class:'row-meta tab-order-lines'},orderLineText(o)):null,open?el('span',{class:'row-meta'},o.addedBy==='Automatically'?'Added automatically':`Added by ${o.addedBy}`):null);
   return el(box?'label':'div',{class:'order-row tab-order'+(o.counts?'':' not-counted')+(box?' pickable':'')+(box&&!tabPick.has(o.id)?' kept':'')},box,body,el('span',{class:'row-end'},box&&!tabPick.has(o.id)?pill('Stays on tab'):null,pill(o.status)));
  }));
 }
 const NOW={'on-tab':'Still on the tab',cleared:'Cleared since','off-tab':'Taken off the tab'};
 // A cleared tab, read only: what was cleared, when each was ordered, and (after a part clear) what stayed on the tab.
 function openCleared(id){
  const c=tabs.cleared.find(x=>x.id===id);if(!c)return;tabSelected=null;tabConfirm=false;
  $('tabTitle').textContent=c.business;
  $('tabDetail').replaceChildren(
   el('div',{class:'tab-summary cleared'},el('div',{class:'tab-kg big'},el('strong',{},weight(c.grams)),el('span',{},` · ${c.packs} ${c.packs===1?'bag':'bags'}`)),el('p',{},`${c.kept?.length?'Part cleared':'Cleared'} ${date(c.clearedAt)} by ${c.clearedBy}${c.early?', before it reached '+weight(tabs.threshold):''}.`)),
   ...(c.items?.length?[el('h3',{class:'packing-heading'},'What was cleared'),tabItemList(c.items)]:[]),
   el('h3',{class:'packing-heading'},'Orders cleared'),
   c.orders?.length?tabOrderList(c.orders,false):el('p',{class:'hint'},'The orders on this tab are no longer available.'),
   ...(c.kept?.length?[el('h3',{class:'packing-heading'},'Kept on the tab'),el('div',{class:'order-list glass'},...c.kept.map(o=>el('div',{class:'order-row tab-order kept'},el('span',{},el('b',{},ordered(o)+(o.reference?' · '+o.reference:'')),el('span',{class:'row-meta'},`${o.packs} ${o.packs===1?'bag':'bags'} · ${weight(o.grams)}`),o.lines?.length?el('span',{class:'row-meta tab-order-lines'},orderLineText(o)):null),el('span',{class:'row-end'},pill(NOW[o.now]||o.now)))))]:[]));
  $('tabFoot').replaceChildren(el('span',{},c.kept?.length?'Part cleared':'Cleared'),el('button',{type:'button',class:'btn soft',onclick:()=>$('tabDialog').close()},'Done'));
  openListDialog($('tabDialog'),'tabs','#clearedList [data-cleared="'+CSS.escape(id)+'"]','refreshTabs');
 }
 function openTab(customerId){const t=tabs.open.find(x=>x.customerId===customerId);if(!t)return;tabSelected=customerId;tabConfirm=false;tabPick=new Set(t.orders.map(o=>o.id));renderTab(t);openListDialog($('tabDialog'),'tabs','#tabList [data-tab="'+CSS.escape(customerId)+'"]','refreshTabs');}
 async function clearTabNow(t){
  const button=$('confirmClear');if(!button||button.disabled)return;
  button.disabled=true;button.textContent='Clearing…';
  try{
   const {cleared}=await tabRequest('POST','tabs/'+encodeURIComponent(t.customerId)+'/clear',{
    orderIds:t.orders.filter(o=>tabPick.has(o.id)).map(o=>o.id),seen:t.orders.map(o=>o.id),seenVersions:Object.fromEntries(t.orders.map(o=>[o.id,o.version])),
   });
   if(button.isConnected)$('tabDialog').close();
   toast(cleared.keptIds?.length?`${cleared.business}: ${weight(cleared.grams)} cleared, ${cleared.keptIds.length} ${cleared.keptIds.length===1?'order stays':'orders stay'} on the tab`:`${cleared.business}: tab cleared at ${weight(cleared.grams)}`);await load();
  }
  catch(e){
   if(e.quiet||!button.isConnected||!$('tabDialog').open)return;
   tabConfirm=false;
   const conflicted=e.code==='conflict',refreshed=conflicted&&await loadTabs();
   if(tabSelected!==t.customerId||!$('tabDialog').open)return;
   if(!refreshed)renderTab(t,'clearTab');
   const box=$('tabError');
   box.textContent=conflicted?(refreshed?'This tab changed. Check the updated orders before clearing.':'This tab changed. Reload Tabs before trying again.'):e.message;
   box.hidden=false;
  }
 }
 async function loadTabs(){
  const current=sequence;
  if(!$('tabList').hasChildNodes())$('tabList').replaceChildren(SC.skeleton({label:'Loading customer tabs…'}));
  $('tabList').setAttribute('aria-busy','true');
  try{const data=await tabRequest('GET','tabs');if(current!==sequence)return false;tabs=data;drawTabs();return true;}
  catch(e){if(!e.quiet&&current===sequence)$('tabList').replaceChildren(el('div',{class:'empty'},'Tabs could not be loaded. Check your connection and try again.'));}
  finally{if(current===sequence)$('tabList').setAttribute('aria-busy','false');}
 }

 // Customers: contact and delivery details, read-only.
 function drawCustomers(){
  const list=$('customerList');
  const focused=list.contains(document.activeElement)?document.activeElement:null;
  $('customerCount').textContent=`${customers.length}${customersMore?'+':''} ${customers.length===1?'customer':'customers'}`;
  list.replaceChildren(...customers.map(c=>el('button',{type:'button',class:'order-row customer-row','data-customer-id':c.id,onclick:()=>openCustomer(c.id)},
   el('span',{class:'customer-icon','aria-hidden':'true'},svg('user')),
   el('span',{class:'customer-info'},el('b',{},c.business),el('span',{class:'row-meta'},[c.contact,c.phone].filter(Boolean).join(' · ')||'No contact saved'),el('span',{class:'row-meta'},`${c.locations.length} ${c.locations.length===1?'location':'locations'}${c.locations[0]?.postcode?' · '+c.locations[0].postcode:''}`),c.status==='On hold'?pill('On hold'):null),
   svg('chev'))));
  if(!customers.length){
   const search=$('customerSearch');
   list.append(el('div',{class:'empty directory-feedback'},
    el('span',{role:'status'},search.value.trim()?'No matching customers.':'No customers yet.'),
    search.value.trim()?el('button',{type:'button',class:'btn soft sm','data-clear-search':'',onclick:()=>{
     search.value='';search.focus();search.dispatchEvent(new Event('input'));
    }},'Clear search'):null));
  }
  if(focused){
   const selector=focused.dataset.customerId?`[data-customer-id="${CSS.escape(focused.dataset.customerId)}"]`:'[data-clear-search]';
   (list.querySelector(selector)||$('customerSearch')).focus({preventScroll:true});
  }
 }
 function openCustomer(id){
  const c=customers.find(c=>c.id===id);if(!c)return;
  const link=(href,text)=>el('a',{href},text);
  $('customerDetail').replaceChildren(el('div',{class:'business-title'},el('h3',{},c.business),c.status==='On hold'?pill('On hold'):pill('Active')),
   el('div',{class:'details'},kv('Contact',c.contact),el('div',{class:'kv'},el('span',{},'Email'),c.email?link('mailto:'+c.email,c.email):el('span',{},'None supplied')),c.accountsEmail?el('div',{class:'kv'},el('span',{},'Accounts email'),link('mailto:'+c.accountsEmail,c.accountsEmail)):null,el('div',{class:'kv'},el('span',{},'Phone'),c.phone?link('tel:'+c.phone.replace(/[^\d+]/g,''),c.phone):el('span',{},'None supplied'))),
   el('h3',{class:'packing-heading'},c.locations.length===1?'Delivery location':'Delivery locations'),
   ...c.locations.map(l=>el('div',{class:'detail-note location'},el('b',{},l.name+(l.id===c.defaultLocationId&&c.locations.length>1?' (default)':'')),[l.address,l.postcode].filter(Boolean).join('\n')||'No address saved',(l.contact||l.phone)&&(l.contact!==c.contact||l.phone!==c.phone)?el('span',{class:'row-meta'},[l.contact,l.phone].filter(Boolean).join(' · ')):null,l.deliveryNotes?el('span',{class:'row-meta'},'Delivery notes: '+l.deliveryNotes):null)));
  $('customerActions').replaceChildren(el('button',{type:'button',class:'btn',disabled:c.status==='On hold',onclick:()=>{$('customerDialog').close();newOrder(c)}},c.status==='On hold'?'On hold: no new orders':'New order'));
  openListDialog($('customerDialog'),'customers','#customerList [data-customer-id="'+CSS.escape(id)+'"]','customerSearch');
 }

 // Taking an order for a customer who emailed, phoned or came to the door. Bags and grinds only: the catalogue's
 // prices apply, as on the ordering site. One request ID per order, kept if the answer is lost, so a retry can't
 // place it twice.
 const kgText=grams=>weight(grams);
 const PACK={quarter:{label:'250 g',grams:250},kilo:{label:'1 kg',grams:1000}};
 async function staffJson(method,path,body,{signal}={}){
  const response=await fetch('/api/staff-orders/'+path,{method,signal,cache:'no-store',headers:{'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  const data=method==='HEAD'?{}:await response.json().catch(()=>({}));
  if(signal?.aborted)throw new DOMException('Request aborted.','AbortError');
  if(response.ok&&method!=='GET'&&method!=='HEAD')forgetPages();
  if(response.status===403&&data.code!=='account_on_hold'){lock(true);message('You no longer have access to wholesale orders.',{denied:true});throw Object.assign(new Error('No access.'),{quiet:true});}
  if(!response.ok)throw Object.assign(new Error(data.message||'That could not be done. Check your connection and try again.'),{code:data.code,status:response.status});
  return data;
 }
 function newOrder(customer){
  try{
   const p=savedAttempts()[0];
   if(p){draft={customer:{id:p.payload.customerId,business:p.business},pending:{...p,uncertain:true},sending:false,error:''};drawNewOrder();openDialog($('newOrderDialog'));return;}
  }catch(e){draft={blockedRecovery:true,error:e.message||'Browser storage is unavailable. Enable it before placing orders, so an interrupted order can be recovered.',sending:false};drawNewOrder();openDialog($('newOrderDialog'));return;}
  draft={customer:customer||null,catalogue:null,lines:[],source:'Email',onTab:false,delivery:'Roastery collection',locationId:null,reference:'',note:'',emailCustomer:true,requestId:crypto.randomUUID(),sending:false,error:'',search:'',searchRequest:0};
  drawNewOrder();openDialog($('newOrderDialog'));
  if(customer)chooseCustomer(customer);else $('newOrderForm').querySelector('input')?.focus();
 }
 function searchOrderCustomers(current,immediate=false){
  const results=$('noFound');
  const request=++current.searchRequest,q=current.search.trim();
  const isCurrent=()=>draft===current&&!current.customer&&current.searchRequest===request;
  clearTimeout(current.timer);
  results.setAttribute('aria-busy','true');
  results.replaceChildren(SC.skeleton({label:q?'Searching customers…':'Loading customers…',rows:2}));
  const load=async()=>{
   if(!isCurrent())return;
   try{
    const data=await staffJson('GET','customers'+(q?'?q='+encodeURIComponent(q):''));
    if(!isCurrent())return;
    const matches=data.customers.slice(0,30);
    if(!matches.length){results.replaceChildren(el('p',{class:'empty',role:'status'},q?'No matching customers.':'No customers yet.'));return;}
    results.replaceChildren(...matches.map(x=>el('button',{type:'button',class:'order-row',disabled:x.status==='On hold',onclick:()=>chooseCustomer(x)},
     el('span',{},el('b',{},x.business),el('span',{class:'row-meta'},[x.contact,x.locations?.[0]?.postcode].filter(Boolean).join(' · '))),
     el('span',{class:'row-end'},x.status==='On hold'?pill('On hold'):svg('chev')))));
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
  if(current.delivery!=='Roastery collection')current.delivery=c.localBikeDelivery?BIKE_DELIVERY:'Delivery';
  current.customer=c;current.catalogue=null;current.lines=[];current.error='';current.locationId=c.defaultLocationId||'primary';current.emailCustomer=!!c.email&&current.source==='Email';
  const request=current.requestId=crypto.randomUUID();drawNewOrder();
  try{
   const data=await staffJson('GET','catalogue?customer='+encodeURIComponent(c.id));
   if(draft!==current||current.requestId!==request||current.customer?.id!==c.id)return;
   current.catalogue=data;current.lines=[blankLine()];drawNewOrder();
   $('noCoffee-1')?.focus({preventScroll:true});
  }catch(e){if(!e.quiet&&draft===current&&current.requestId===request){current.error=e.message;drawNewOrder();}}
 }
 function blankLine(st=draft){const p=st.catalogue?.products.find(p=>p.inStock);return {productId:p?.id||'',pack:p?.packs.includes('kilo')?'kilo':p?.packs[0]||'kilo',grind:p?.grinds[0]?.id||'beans',quantity:1};}
 const productOf=(id,st=draft)=>st?.catalogue?.products.find(p=>p.id===id);
 const draftGrams=()=>draft.lines.reduce((sum,l)=>sum+(productOf(l.productId)?(PACK[l.pack]?.grams||0)*(Number(l.quantity)||0):0),0);
 const draftBags=()=>draft.lines.reduce((sum,l)=>sum+(productOf(l.productId)?Number(l.quantity)||0:0),0);
 function lineRow(line,i,st=draft,redraw=drawNewOrder,changed=drawTotals){
  const p=productOf(line.productId,st),taking=st===draft;
  const coffeePrefix=taking?'noCoffee-':'amendCoffee-';
  const coffee=el('select',{id:coffeePrefix+(i+1),'aria-label':`Coffee ${i+1}`,onchange:()=>{line.productId=coffee.value;const np=productOf(line.productId,st);if(np){if(!np.packs.includes(line.pack))line.pack=np.packs[0];if(!np.grinds.some(g=>g.id===line.grind))line.grind=np.grinds[0]?.id||'beans';}redraw(true);}},
   ...st.catalogue.products.map(x=>el('option',{value:x.id,disabled:!x.inStock,...(x.id===line.productId?{selected:true}:{})},x.title+(x.yours?' (their coffee)':'')+(x.decaf?' · decaf':'')+(x.inStock?'':' · out of stock'))));
  const size=el('select',{'aria-label':`Bag size for coffee ${i+1}`,onchange:()=>{line.pack=size.value;changed()}},...(p?.packs||['kilo']).map(k=>el('option',{value:k,...(k===line.pack?{selected:true}:{})},PACK[k].label)));
  const grind=el('select',{'aria-label':`Grind for coffee ${i+1}`,onchange:()=>{line.grind=grind.value}},...(p?.grinds||[]).map(g=>el('option',{value:g.id,...(g.id===line.grind?{selected:true}:{}),...(g.hint?{title:g.hint}:{})},g.label)));
  const qty=el('input',{type:'number',min:'1',max:'999',step:'1',inputmode:'numeric',value:String(line.quantity),'aria-label':`Bags of coffee ${i+1}`,oninput:()=>{line.quantity=Math.max(0,Math.min(999,Math.floor(Number(qty.value)||0)));changed()}});
  const coffeeField=el('label',{class:'field no-coffee'},el('span',{},'Coffee'),coffee);
  const bagField=el('label',{class:'field'},el('span',{},'Bag size'),size);
  const grindField=el('label',{class:'field no-grind'},el('span',{},'Grind'),grind);
  const qtyField=el('label',{class:'field no-qty'},el('span',{},'Bags'),qty);
  const remove=st.lines.length>1?el('button',{type:'button',class:'btn soft sm no-remove','aria-label':`Remove coffee ${i+1}`,onclick:()=>{
   st.lines.splice(i,1);redraw();
   $(coffeePrefix+Math.min(i+1,st.lines.length))?.focus({preventScroll:true});
  }},'Remove'):null;
  if(!taking)return el('div',{class:'no-line'},coffeeField,bagField,grindField,qtyField,remove);
  return el('div',{class:'no-line no-coffee-card'},
   el('div',{class:'no-line-heading'},el('b',{},`Coffee ${i+1}`),p?.yours?el('span',{class:'pill preparing'},'Customer’s coffee'):null,remove),
   coffeeField,el('div',{class:'no-line-options'},bagField,grindField,qtyField));
 }
 function drawTotals(){
  const box=$('noTotals');if(!box||!draft?.catalogue)return;
  const grams=draftGrams(),bags=draftBags();
  box.replaceChildren(el('b',{},`${bags} ${bags===1?'bag':'bags'} · ${kgText(grams)}`),el('span',{class:'hint'},draft.delivery));
  const place=$('placeOrder');if(place)place.disabled=draft.sending||!bags;
 }
 function drawNewOrder(keepFocus=false){
  if(!draft)return;
  if(draft.pending||draft.blockedRecovery){
   const p=draft.pending;
   $('newOrderForm').replaceChildren(el('h3',{},p?'Check submitted order':'Order recovery unavailable'),
    p?el('p',{},`${p.business} · ${p.payload.lines.reduce((n,l)=>n+l.quantity,0)} bags`):'',
    el('p',{class:'hint'},p?'The submitted bags and request stay fixed until we confirm the outcome. Check the same order again; closing this window or reloading keeps its recovery details for this account.':'Recovery details could not be verified. Check recent orders before trying to place another.'),
    draft.closePrompt?el('p',{class:'detail-note'},'If this order was already saved, it will be recovered. Otherwise the unplaced request will be closed so a delayed copy cannot arrive later. You can then review a new order.'):'',
    draft.error?el('p',{class:'edit-error',role:'alert'},draft.error):'');
   const actions=[el('button',{type:'button',class:'btn soft',onclick:()=>$('newOrderDialog').close()},'Keep for later')];
   if(p&&!draft.removedConfirmed)actions.push(el('button',{type:'button',class:'btn soft',disabled:draft.sending,onclick:()=>{draft.closePrompt=!draft.closePrompt;drawNewOrder();}},draft.closePrompt?'Keep checking':'Close if unplaced'));
   if(p)actions.push(el('button',{type:'button',class:'btn',id:'placeOrder',disabled:draft.sending,onclick:draft.removedConfirmed?()=>{try{removeAttempt(p);draft=null;$('newOrderDialog').close();toast('Removed order acknowledged. You can start a new order.');}catch{draft.error='Recovery details could not be cleared. Try again.';drawNewOrder();}}:draft.closePrompt?closeUnplacedAttempt:placeNewOrder},draft.removedConfirmed?'Acknowledge removal':draft.sending?'Checking…':draft.closePrompt?'Confirm close if unplaced':'Check submitted order'));
   $('newOrderFoot').replaceChildren(el('span',{}),el('div',{class:'edit-actions'},...actions));
   return;
  }
  const form=$('newOrderForm'),c=draft.customer,active=keepFocus?document.activeElement?.id:null,scroll=form.scrollTop;
  const parts=[];
  if(!c){
   const search=el('input',{id:'noSearch',type:'search',maxlength:'120',placeholder:'Business, contact or postcode',value:draft.search,autocomplete:'off','aria-label':'Find the customer',oninput:()=>{
    draft.search=search.value;searchOrderCustomers(draft);
   }});
   parts.push(el('section',{class:'no-customer-search','aria-labelledby':'noFindTitle'},el('h3',{id:'noFindTitle'},'Find the customer'),search,
    el('div',{id:'noFound',class:'order-list glass no-found'})));
  }else{
   const locs=c.locations||[],loc=locs.find(l=>l.id===draft.locationId)||locs[0];
   parts.push(el('div',{class:'no-customer'},el('div',{class:'no-customer-name'},el('span',{class:'no-customer-icon','aria-hidden':'true'},svg('user')),el('div',{},el('span',{class:'row-meta'},'Customer'),el('b',{},c.business))),
    el('button',{type:'button',class:'btn soft sm',onclick:()=>{
     draft.customer=null;draft.catalogue=null;draft.lines=[];draft.error='';drawNewOrder();$('noSearch')?.focus();
    }},'Change customer')));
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
    const address=draft.delivery!=='Roastery collection'?el('p',{class:loc?.address&&loc?.postcode?'no-address':'no-address account-banner review'},loc?.address&&loc?.postcode?[loc.address,loc.postcode].join(', '):'No delivery address saved. Choose collection or ask an admin to add the address.'):null;
    const ref=el('input',{id:'noRef',maxlength:'80',value:draft.reference,oninput:()=>{draft.reference=ref.value}});
    const note=el('textarea',{id:'noNote',rows:'3',maxlength:'1000',oninput:()=>{draft.note=note.value}});note.value=draft.note;
    const mail=el('input',{type:'checkbox',class:'switch',id:'noEmail',disabled:!c.email,checked:!!(draft.emailCustomer&&c.email),onchange:()=>{draft.emailCustomer=mail.checked}});
    const tab=el('input',{type:'checkbox',class:'switch',id:'noTab',disabled:!!draft.catalogue.autoTab,checked:!!(draft.onTab||draft.catalogue.autoTab),onchange:()=>{draft.onTab=tab.checked}});
    parts.push(el('div',{class:'no-workspace'},
     el('section',{class:'no-card','aria-labelledby':'noCoffeeTitle'},
      el('header',{class:'no-card-heading'},el('h3',{id:'noCoffeeTitle'},'Coffee'),el('p',{class:'hint'},'No minimum for staff-entered orders.')),
      el('div',{class:'no-lines'},...draft.lines.map((line,index)=>lineRow(line,index))),
      el('button',{type:'button',class:'btn soft no-add-coffee',onclick:()=>{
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
   el('div',{class:'edit-actions'},el('button',{type:'button',class:'btn soft',onclick:()=>$('newOrderDialog').close()},'Cancel'),
    c&&draft.catalogue?el('button',{type:'button',class:'btn',id:'placeOrder',onclick:placeNewOrder},draft.sending?'Placing…':'Place order'):null));
  drawTotals();
  if(keepFocus){form.scrollTop=scroll;if(active)$(active)?.focus({preventScroll:true});}
 }
 async function closeUnplacedAttempt(){
  const current=draft,p=current?.pending;if(!p||current.sending||p.identity!==orderingIdentity)return;
  current.sending=true;current.error='';drawNewOrder();
  try{
   const id='WS-'+p.payload.requestId.replaceAll('-','').toUpperCase();
   const result=await staffJson('POST','attempts/'+id+'/close',{customerId:p.payload.customerId});
   if(!started||p.identity!==orderingIdentity)return;
   if(result.order){current.sending=false;current.closePrompt=false;p.uncertain=true;if(draft?.pending?.payload.requestId===p.payload.requestId)await placeNewOrder();return;}
   if(result.closed!==true)throw new Error('The outcome could not be verified. Check the submitted order again.');
   removeAttempt(p);if(draft?.pending?.payload.requestId===p.payload.requestId){draft=null;$('newOrderDialog').close();toast('Unplaced request closed. You can review a new order.');}
  }catch(e){if(e.quiet||!started||p.identity!==orderingIdentity)return;current.sending=false;current.closePrompt=false;current.error=e.message;if(draft===current)drawNewOrder();}
 }
 async function placeNewOrder(){
  if(!draft?.customer||draft.sending)return;
  const current=draft;
  if(!current.pending){
   const lines=current.lines.filter(l=>productOf(l.productId)&&l.quantity>0).map(l=>({productId:l.productId,pack:l.pack,grind:l.grind,quantity:l.quantity}));
   if(!lines.length){current.error='Add at least one bag.';drawNewOrder();return;}
   try{
    if(savedAttempts().length){newOrder(current.customer);return;}
    current.pending={identity:orderingIdentity,business:current.customer.business,at:Date.now(),uncertain:false,payload:{requestId:current.requestId,customerId:current.customer.id,source:current.source,emailCustomer:current.emailCustomer,onTab:current.onTab,lines,delivery:current.delivery,locationId:current.locationId||'primary',reference:current.reference.trim(),customerNote:current.note.trim()}};
    retainAttempt(current.pending); // Persist before POST. Failure here must never create an order.
   }catch{current.pending=null;current.error='This browser could not save order recovery details. Enable browser storage, then try again.';drawNewOrder();return;}
  }
  const attempt=current.pending,wasUncertain=attempt.uncertain;
  const receiptPath='orders/WS-'+attempt.payload.requestId.replaceAll('-','').toUpperCase()+'/receipt';
  current.sending=true;current.error='';drawNewOrder();
  const finish=async order=>{
   if(!order||order.id!=='WS-'+attempt.payload.requestId.replaceAll('-','').toUpperCase()||order.customerId!==attempt.payload.customerId)throw new Error('The saved order receipt could not be verified. Check the same submitted order again.');
   if(!started||attempt.identity!==orderingIdentity)return;
   try{removeAttempt(attempt);}catch{current.error='Order confirmed, but recovery details could not be cleared. Check the same order again before starting another.';current.sending=false;if(draft===current)drawNewOrder();return;}
   if(draft?.pending?.payload.requestId!==attempt.payload.requestId)return;
   draft=null;$('newOrderDialog').close();toast(`Order placed for ${attempt.business}`);
   status='open';$('search').value='';if(view!=='orders')showView('orders',{url:true,fetchData:false});else saveNavigation();await load();if(rows.some(r=>r.id===order.id))openOrder(order.id);
  };
  try{
   if(wasUncertain){
    try{const {order}=await staffJson('GET',receiptPath);await finish(order);return;}
    catch(e){if(e.status!==404)throw e;}
   }
   const {order}=await staffJson('POST','orders',attempt.payload);await finish(order);
  }catch(e){
   if(e.quiet||!started||attempt.identity!==orderingIdentity)return;
   current.sending=false;
   if(e.status===410&&e.code==='order_deleted'){current.removedConfirmed=true;current.error=e.message;if(draft===current)drawNewOrder();return;}
   // Even a refused retry cannot exclude an older in-flight POST in another tab.
   // Only an owned receipt or atomic close-if-unplaced resolves the original ID.
   if(e.status&&e.status<500)try{const {order}=await staffJson('GET',receiptPath);await finish(order);return;}catch(check){if(check.quiet)return;if(check.status===410){current.removedConfirmed=true;current.error=check.message;if(draft===current)drawNewOrder();return;}}
   attempt.uncertain=true;try{retainAttempt(attempt);}catch{}
   current.error=e.status?e.message:'The result is not confirmed. Check the submitted order again to recover it, or retry the identical request.';
   if(draft===current)drawNewOrder();
  }
 }
 async function loadCustomers(){
  const current=sequence,request=++customerRequest,q=$('customerSearch').value.trim();
  const isCurrent=()=>current===sequence&&request===customerRequest;
  if(!$('customerList').hasChildNodes())$('customerList').replaceChildren(SC.skeleton({label:'Loading customers…'}));
  $('customerList').setAttribute('aria-busy','true');
  $('refreshCustomers').setAttribute('aria-busy','true');
  $('refreshCustomers').setAttribute('aria-disabled','true');
  try{
   const response=await fetch('/api/staff-orders/customers'+(q?'?q='+encodeURIComponent(q):''),{cache:'no-store'});
   if(!isCurrent())return;
   if(response.status===403){lock(true);message('You do not have access to wholesale orders. Ask an admin to enable it.',{denied:true});return;}
   const data=await response.json();if(!response.ok||!Array.isArray(data.customers))throw new Error();
   if(!isCurrent()||q!==$('customerSearch').value.trim())return;customers=data.customers;customersMore=!!data.more;drawCustomers();return true;
  }catch{
   if(isCurrent()&&q===$('customerSearch').value.trim()){
    customers=[];customersMore=false;$('customerCount').textContent='';
    const list=$('customerList'),hadFocus=list.contains(document.activeElement);
    const retry=el('button',{type:'button',class:'btn soft sm',onclick:()=>{$('customerSearch').focus();loadCustomers();}},'Retry search');
    list.replaceChildren(el('div',{class:'empty directory-feedback'},el('span',{role:'alert'},'Customers could not be loaded. Check your connection and try again.'),retry));
    if(hadFocus)retry.focus({preventScroll:true});
   }
  }
  finally{if(request===customerRequest){$('customerList').setAttribute('aria-busy','false');$('refreshCustomers').removeAttribute('aria-busy');$('refreshCustomers').removeAttribute('aria-disabled');}}
 }
 function saveNavigation(){
  SCStaffNavigation.save('orders',orderingIdentity,{view,status,dispatch:$('orderDispatchScope').value,method:$('orderMethod').value,sort:$('orderSort').value});
 }
 function unmountDispatch(remember=false){
  queueStage=remember?(dispatchQueue?.stage??queueStage):'all';
  queueAction++;dispatchGeneration++;
  dispatchQueue?.destroy();
  dispatchQueue=null;
  settleCollection?.(false);
  settleCollection=null;
  collectionHandover?.destroy();
  collectionHandover=null;
  $('staffDispatchSingle').replaceChildren();
  $('staffDispatchCollection').replaceChildren();
 }
 function displayDispatchMode(mode){
  dispatchMode=mode;
  $('staffDispatchSingle').hidden=mode!=='single';
  $('staffDispatchCollection').hidden=mode!=='collection';
  syncWorkStages();
 }
 function chooseDispatchMode(mode,{fetchData=true}={}){
  if(dispatchMode===mode)return;
  unmountDispatch(true);
  displayDispatchMode(mode);
  if(fetchData)void load();
 }
 function currentDispatch(mode){
  const generation=dispatchGeneration,owner=orderingIdentity;
  return ()=>started&&view==='dispatch'&&dispatchMode===mode&&generation===dispatchGeneration&&owner===orderingIdentity;
 }
 async function openQueueParcel(item, manual = false){
  const owner=orderingIdentity,request=++queueAction;
  const current=()=>request===queueAction&&owner===orderingIdentity&&started&&view==='dispatch'&&dispatchMode==='single'&&!document.documentElement.hasAttribute('data-orders-locked');
  if(!current())return;
  let row=findOrder(item.id);
  if(!Array.isArray(row?.lines)||row.version!==item.version||packProblems.has(item.id)){
   const lookup=await staffJson('GET','orders/'+encodeURIComponent(item.id));
   if(!current())return;
   row=lookup.order?.id===item.id?lookup.order:null;
   if(row){
    const index=rows.findIndex(candidate=>candidate.id===item.id);
    if(index===-1)heldOrder=row;
    else if(rows[index].version>row.version)row=rows[index];
    else rows[index]=row;
    packProblems.delete(item.id);
   }
  }
  if(!current())return;
  if(!canViewShipping(row)||!(item.action==='order'?['New','Preparing']:['Ready','Dispatched']).includes(row.status)||row.skipped||row.version!==item.version){
   toast('This parcel changed. Review the updated dispatch queue.');
   void dispatchQueue.refresh();
   return;
  }
  if(manual)await reviewHandover(row);
  else if(item.action==='order')await continueDelivery(row);
  else openShipping(row.id);
 }
 function revealWorkspace(){
  if(!workspaceAccess){workspaceAccess=true;SCStaffNavigation.render('orders',staffAccount.links,true);}
  if($('signedInInitials').hidden)renderIdentity();
  $('accessStatus').hidden=true;$('ordersContent').hidden=false;document.documentElement.removeAttribute('data-orders-locked');
 }
 async function showQueue(initialStage=queueStage){
  const active=currentDispatch('single'),host=$('staffDispatchSingle');
  if(!active())return false;
  if(dispatchQueue){const before=queueReads;await dispatchQueue.refresh();return active()&&queueReads>before;}
  try{await ensureAssets('dispatch');}
  catch{
   if(!active())return false;
   const retry=()=>showQueue(initialStage);
   if($('ordersContent').hidden||document.documentElement.hasAttribute('data-orders-locked'))message('Dispatch could not be loaded. Try again.',{retry:true});
   else host.replaceChildren(el('p',{},'Dispatch could not be loaded.'),el('button',{type:'button',class:'btn soft',onclick:retry},'Retry dispatch'));
   return false;
  }
  if(!active()||dispatchQueue)return false;
  let finish;
  const first=new Promise(resolve=>{finish=resolve;});
  dispatchQueue=SCDispatchQueue.mount(host,{
   initialStage,
   load:async params=>{
    try{
     const result=await staffJson('GET','dispatch-queue?'+params);
     if(!Array.isArray(result?.orders)||!result.counts)throw new Error('Dispatch could not be verified.');
     if(active()){queueReads++;revealWorkspace();finish(true);}
     else finish(false);
     return result;
    }catch(error){
     finish(false);
     if(active()&&!error.quiet&&document.documentElement.hasAttribute('data-orders-locked'))message('Dispatch could not be verified. Reconnect, then try again.',{retry:true});
     throw error;
    }
   },
   onAction:item=>openQueueParcel(item),
   onManualDispatch:staffAccount?.user.role==='admin'?item=>openQueueParcel(item,true):null,
  });
  return first;
 }
 async function showCollection(){
  const active=currentDispatch('collection'),host=$('staffDispatchCollection');
  if(!active())return false;
  if(collectionHandover){
   // Keep the workspace permission check running without disturbing a selection or paged list.
   const before=collectionReads;
   await collectionHandover.refresh({quiet:true});
   return active()&&collectionReads>before;
  }
  host.replaceChildren(SC.skeleton({label:'Loading daily collection…',rows:2}));
  try{await ensureAssets('handover');}
  catch{
   if(!active())return false;
   if(document.documentElement.hasAttribute('data-orders-locked'))message('Daily collection could not be loaded. Try again.',{retry:true});
   else host.replaceChildren(el('p',{},'Daily collection could not be loaded.'),el('button',{type:'button',class:'btn soft',onclick:()=>showCollection()},'Retry daily collection'));
   return false;
  }
  if(!active()||collectionHandover)return false;
  const first=new Promise(resolve=>{settleCollection=resolve;});
  const finish=ready=>{
   if(!active())return;
   settleCollection?.(ready);
   settleCollection=null;
  };
  host.replaceChildren();
  collectionHandover=SCCollectionHandover.mount(host,{
   role:'staff',
   checkAccess:async signal=>{
    if(!active())return;
    await staffJson('HEAD','handover',null,{signal});
    if(active())collectionReads++;
   },
   load:async (params,signal)=>{
    try{
     if(!active())return;
     const query=params.toString();
     const result=await staffJson('GET',query?'handover?'+query:'handover',null,{signal});
     if(!Array.isArray(result?.orders))throw new Error('Daily collection could not be verified.');
     if(active()){collectionReads++;revealWorkspace();finish(true);}
     return result;
    }catch(error){
     if(signal?.aborted)throw error;
     finish(false);
     if(active()&&!error.quiet&&document.documentElement.hasAttribute('data-orders-locked'))message('Daily collection could not be verified. Reconnect, then try again.',{retry:true});
     throw error;
    }
   },
   submit:(body,signal)=>{
    if(!active()||document.documentElement.hasAttribute('data-orders-locked'))throw new Error('Reopen daily collection before sending orders.');
    return staffJson('POST','handover',body,{signal});
   },
  });
  return first;
 }
 function refreshQueueAfterDetail(){
  if(view==='dispatch'&&dispatchQueue&&started&&!dialogs.some(dialog=>dialog.open)&&!document.documentElement.hasAttribute('data-orders-locked'))void dispatchQueue.refresh();
 }
 function showView(next,{url=false,fetchData=true,animate=true}={}){
  const changed=view!==next;
  if(changed){detailAction++;sequence++;if(view==='dispatch')unmountDispatch();closeDialogs();}
  view=next;syncWorkStages();$('ordersView').hidden=view!=='orders';$('customersView').hidden=view!=='customers';$('tabsView').hidden=view!=='tabs';$('dispatchView').hidden=view!=='dispatch';
  for(const button of $('viewTabs').querySelectorAll('button'))button.setAttribute('aria-pressed',String(button.dataset.view===view||button.dataset.view==='orders'&&view==='dispatch'));
  $('sectionNewOrder').hidden=view==='orders'||view==='dispatch';$('newOrder').hidden=view!=='orders';
  $('workspaceTitle').textContent={orders:'Orders & dispatch',dispatch:'Orders & dispatch',tabs:'Customer tabs',customers:'Customers'}[view];
  if(url&&changed){history.pushState(null,'','#'+view);saveNavigation();}
  if(changed&&animate)SC.reveal($(view+'View'));
  if(!fetchData)return;
  if(changed||!workspaceAccess)void load();
 }
 function routeView(){
  const hash=location.hash.slice(1);
  if(hash==='orders/handover'||hash==='orders/postal'||hash==='dispatch'){
   chooseDispatchMode(hash==='orders/handover'?'collection':'single',{fetchData:false});
   return 'dispatch';
  }
  const stage=SCWholesalePreparation.workStages.find(([key])=>'orders/'+stagePath(key)===hash);
  if(stage){status=stage[0]==='ready'?'Ready':stage[0];return 'orders';}
  if(hash==='orders'&&history.state?.workStage==='open')status='open';
  return VIEWS.has(hash)?hash:hash?'orders':baseView;
 }
 function restoreNavigation(){
  const saved=SCStaffNavigation.read('orders',orderingIdentity);
  if(VIEWS.has(saved?.view))baseView=saved.view;
  if(SCWholesalePreparation.deliveryMethods.some(([key])=>key===saved?.method))$('orderMethod').value=saved.method;
  if(filters.some(([value])=>value===saved?.status))status=saved.status;
  if(Array.from($('orderDispatchScope').options).some(option=>option.value===saved?.dispatch))$('orderDispatchScope').value=saved.dispatch;
  if(Array.from($('orderSort').options).some(option=>option.value===saved?.sort))$('orderSort').value=saved.sort;
  showView(routeView(),{fetchData:false,animate:false});
  if(VIEWS.has(location.hash.slice(1)))saveNavigation();
 }

 // A link to one order (the new-order email's button: /orders#WS-…) opens it, searching all orders if needed.
 async function openFromLink(){
  if(location.hash==='#new'){history.replaceState(null,'',location.pathname+location.search);newOrder(null);return;}
  const link=location.hash,owner=orderingIdentity;
  let id;
  try{id=decodeURIComponent(link.slice(1));}catch{return;}
  if(!/^WS-[A-F0-9]{32}$/.test(id))return;
  if(!started||owner!==orderingIdentity||link!==location.hash||document.documentElement.hasAttribute('data-orders-locked'))return;
  history.replaceState(null,'',location.pathname+location.search);
  await openOrder(id);
 }
 function followViewRoute(){
  if(!started)return;
  pendingViewRoute=document.documentElement.hasAttribute('data-orders-locked');
  if(pendingViewRoute)return;
  const previousView=view,previousMode=dispatchMode,previousStatus=status;
  showView(routeView());
  if(previousView===view&&(previousMode!==dispatchMode||previousStatus!==status))void load();
  saveNavigation();
  openFromLink();
 }
 async function load({more=false,reverify=false,resumed=false,reopenOrder=null,background=false,direct=false}={}){
  if(!started)return;
  const orderDialog=$('orderDialog');
  const current=++sequence,wasOpen=orderDialog.open||!!reopenOrder,wasSelected=reopenOrder||selected;
  queueController?.abort();
  if(reverify)lock();
  if(document.documentElement.hasAttribute('data-orders-locked')){
   $('accessStatus').hidden=false;
   $('accessStatus').replaceChildren(SC.skeleton({label:'Checking access…'}));
  }
  if(view!=='orders'){
   if(!await SC.ensureSession({force:reverify})||current!==sequence)return false;
   const loaded=view==='dispatch'?await (dispatchMode==='collection'?showCollection():showQueue()):view==='tabs'?await loadTabs():await loadCustomers();
   if(current!==sequence)return false;
   if(loaded){revealWorkspace();if(pendingViewRoute)followViewRoute();}
   else if(view!=='dispatch'&&document.documentElement.hasAttribute('data-orders-locked')){lock(true);message('Access could not be verified. Reconnect, then try again.',{retry:true});}
   return loaded;
  }
  // Newest orders first unless Usual order is chosen (the owner's request, 1 Dec 2026). A saved "" was the old default
  // and no longer matches an option, so everyone starts on newest first.
  const chosen=$('orderSort').value,dispatch=$('orderDispatchScope').value,sort=chosen&&chosen!=='usual'?chosen:(wideDesk.matches?'dispatch':'updated');
  const method=$('orderMethod').value;
  const key=[status,$('search').value.trim(),dispatch,sort,method].join('|'),changed=key!==ordersKey;ordersKey=key;
  if(changed){heldOrder=null;detailAction++;}
  if(!more&&changed)$('orderList').replaceChildren(SC.skeleton({label:'Loading orders…',rows:2}));
  $('orderList').setAttribute('aria-busy','true');
  $('refresh').disabled=true;$('refresh').setAttribute('aria-busy','true');$('loadMore').disabled=true;
  const controller=queueController=new AbortController(),generation=queueGeneration;
  const timeout=setTimeout(()=>controller.abort(),30000);
  try{
   if(!(await SC.ensureSession({force:reverify}))||current!==sequence)return false;
   if(wideDesk.matches)warmPacking();
   const query=new URLSearchParams({view:'queue',status,dispatch,sort,fulfilment:'1'});
   if(method!=='all')query.set('method',method);
   // Recheck the same page and selected detail together, including on mobile.
   if(!more)query.set('detail',wasOpen&&wasSelected?wasSelected:wideDesk.matches&&activeOrder?activeOrder:'first');
   if($('search').value.trim())query.set('q',$('search').value.trim());if(more&&!changed&&cursor)query.set('cursor',cursor);
   const url='/api/staff-orders/orders?'+query,cached=!more&&!direct&&queuePages.get(url);
   const headers={};
   if(!more&&!direct){
    headers['x-sc-order-revision']=cached?.revision||'initial';
    if(crypto.subtle&&(!cached||cached.token))headers['x-sc-order-page']=cached?.token||'initial';
   }
   const response=await fetch(url,{cache:'no-store',signal:controller.signal,headers});
   if(current!==sequence)return;
   if(response.status===403){lock(true);message('You do not have access to wholesale orders. Ask an admin to enable it.',{denied:true});return;}
   if(!response.ok)throw new Error('Orders could not be loaded.');
   const reply=await response.json();if(current!==sequence)return;
   const revision=response.headers.get('x-sc-order-revision');
   const token=reply?.unchanged===true?cached?.token:response.headers.get('x-sc-order-page');
   let data=reply;
   if(reply?.unchanged===true)data=cached?.revision===revision?cached.data:null;
   if(reply?.orderDelta!==undefined)data=await expandPage(reply,cached,revision,token).catch(()=>null);
   // A local save or the start of editing wins over a delayed background read.
   if(current!==sequence||background&&!canRefresh())return;
   if(generation!==queueGeneration)return background?false:load({more,resumed,reopenOrder});
   if(!Array.isArray(data?.orders)||cached&&cached!==queuePages.get(url)){
    if(!more&&!direct)return load({resumed,reopenOrder,background,direct:true});
    throw new Error('The order revision could not be verified.');
   }
   if(reply.unchanged===true&&shownPage===cached&&cached.wide===wideDesk.matches&&!changed&&!heldOrder){
    cached.checked=performance.now();
    if(deskTotals?.error)void loadDeskTotals();
    return true; // Keep focus, scroll, loaded detail and the derived bag totals.
   }
   const page=data.orders.map(row=>{
    const detail=data.detail?.id===row.id?data.detail:findOrder(row.id);
    return detail?.version===row.version&&Array.isArray(detail.lines)?{...detail,...row,deliveryProgress:row.deliveryProgress,dispatchStep:row.dispatchStep}:row;
   });
   if(heldOrder&&!data.orders.some(row=>row.id===heldOrder.id)&&!more){
    const id=heldOrder.id;
    const result=await staffJson('GET','orders/'+encodeURIComponent(id)).catch(error=>{if(error.status===404)return {};throw error;});
    if(current!==sequence||background&&!canRefresh())return;
    if(generation!==queueGeneration)return background?false:load({more,resumed,reopenOrder});
    if(heldOrder?.id===id)heldOrder=result.order?.id===id&&(OPEN_STATUSES.includes(result.order.status)||wasOpen&&wasSelected===id)?result.order:null;
   }
   shownPage=null;
   if(!more){
    queuePages.delete(url);
    if(revision){
     const timed=status==='attention'||data.orders.some(row=>row.status==='Ready'||row.status==='Dispatched');
     shownPage={revision,data,token:pageToken(token,data.orders.length)?token:null,checked:performance.now(),wide:wideDesk.matches,timed};
     queuePages.set(url,shownPage);
     if(queuePages.size>4)queuePages.delete(queuePages.keys().next().value);
    }
   }
   rows=more&&!changed?[...new Map([...rows,...page].map(row=>[row.id,row])).values()]:page;cursor=data.nextCursor;total=data.count;
   revealWorkspace();draw();
   if(!more&&key!==renderedOrdersKey)SC.reveal($('orderList'));
   renderedOrdersKey=key;
   if(wideDesk.matches&&activeOrder&&!Array.isArray(findOrder(activeOrder)?.lines)&&!wasOpen)void chooseDeskOrder(activeOrder,{animate:false});
   loadDeskTotals();
   if(wasOpen&&wasSelected&&(reverify||resumed||orderDialog.open&&selected===wasSelected)){
    const row=findOrder(wasSelected);
    if(row){await withOrder(row.id,detail=>{
     if(background&&!canRefresh())return;
     selected=detail.id;renderDetail(detail);if(!orderDialog.open)openDialog(orderDialog);
    });}
    else{orderDialog.close();selected=null;}
   }
   if(pendingViewRoute)followViewRoute();
   return true;
  }catch(error){if(current===sequence){lock(true);message('Orders could not be verified. Reconnect, then try again.',{retry:true});}}
  finally{clearTimeout(timeout);if(queueController===controller)queueController=null;if(current===sequence){$('orderList').setAttribute('aria-busy','false');$('refresh').disabled=false;$('refresh').setAttribute('aria-busy','false');$('loadMore').disabled=false;}}
 }
 $('refresh').onclick=()=>load({reverify:true});$('loadMore').onclick=()=>load({more:true});
 $('orderToolsToggle').onclick=()=>setOrderTools($('orderTools').hidden);
 $('orderTools').addEventListener('keydown',event=>{
  if(event.key!=='Escape'||event.defaultPrevented||event.target.matches('select'))return;
  event.preventDefault();setOrderTools(false);$('orderToolsToggle').focus();
 });
 $('orderMethod').replaceChildren(...SCWholesalePreparation.deliveryMethods.map(([value,label])=>el('option',{value},label)));
 $('orderMethod').onchange=()=>{saveNavigation();load();};
 $('orderStatus').replaceChildren(...filters.map(([value,label])=>el('option',{value},label)));
 $('orderStatus').onchange=event=>{status=event.target.value;saveNavigation();load();};
 $('orderDispatchScope').onchange=()=>{saveNavigation();totalsSequence++;deskTotals=null;drawDeskTotals();load();};
 $('orderSort').onchange=()=>{saveNavigation();load();};
 wideDesk.addEventListener('change',()=>{if(started)load();});
 $('search').oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>load(),250)};
 $('customerSearch').oninput=()=>{
  clearTimeout(customerTimer);
  customerRequest++;
  customers=[];customersMore=false;$('customerCount').textContent='';
  const list=$('customerList');
  list.setAttribute('aria-busy','true');
  if(!list.querySelector('.sc-skeleton'))list.replaceChildren(SC.skeleton({label:'Searching customers…'}));
  customerTimer=setTimeout(()=>{if(started&&view==='customers'&&!document.documentElement.hasAttribute('data-orders-locked'))loadCustomers();},250);
 };
 $('refreshCustomers').onclick=()=>{if(!$('refreshCustomers').hasAttribute('aria-disabled'))loadCustomers();};
 for(const event of ['pointerdown','focusin'])$('orderList').addEventListener(event,({target})=>{
  if(!picking&&target.closest('[data-order-id]'))warmPacking();
 });
 const stagePath=key=>({open:'all',prepare:'packing',ready:'dispatch'}[key]||key);
 function syncWorkStages(){
  $('fulfilmentBar').hidden=view!=='orders'&&view!=='dispatch';
  const active=status==='Ready'?'ready':status;
  for(const button of $('workStages').children)button.setAttribute('aria-pressed',String(view==='orders'&&button.dataset.workStage===active));
  for(const button of $('fulfilmentBar').querySelectorAll('[data-dispatch-mode]'))button.setAttribute('aria-pressed',String(view==='dispatch'&&button.dataset.dispatchMode===dispatchMode));
 }
 function workRoute(hash){
  if(location.hash===hash)return;
  if(!location.hash||location.hash==='#orders'){
   const current=status==='Ready'?'ready':status;
   if(SCWholesalePreparation.workStages.some(([key])=>key===current))history.replaceState({workStage:current},'','#orders/'+stagePath(current));
  }
  history.pushState(null,'',hash);
 }
 function chooseWorkStage(key){
  workRoute('#orders/'+stagePath(key));
  status=key==='ready'?'Ready':key;
  showView('orders',{fetchData:false});
  saveNavigation();void load();
 }
 $('workStages').replaceChildren(...SCWholesalePreparation.workStages.map(([key,label])=>el('button',{type:'button','data-work-stage':key,onclick:()=>chooseWorkStage(key)},label)));
 $('workBagTotals').onclick=()=>openTotals([]);
 for(const button of $('viewTabs').querySelectorAll('button'))button.onclick=()=>showView(button.dataset.view,{url:true});
 for(const button of $('fulfilmentBar').querySelectorAll('[data-dispatch-mode]')){
  const mode=button.dataset.dispatchMode;
  for(const event of ['pointerdown','focus'])button.addEventListener(event,()=>{void ensureAssets(mode==='single'?'dispatch':'handover').catch(()=>{});});
  button.onclick=()=>{
   workRoute(mode==='single'?'#orders/postal':'#orders/handover');
   chooseDispatchMode(mode,{fetchData:false});
   showView('dispatch',{fetchData:false});saveNavigation();void load();
  };
 }
 addEventListener('hashchange',followViewRoute);
 $('closeOrder').onclick=()=>$('orderDialog').close();
 $('doneOrder').onclick=()=>{
  if(!mobilePacking){$('orderDialog').close();return;}
  setMobilePacking(false);$('orderDialogAction').querySelector('button')?.focus();
 };
 $('orderDialog').addEventListener('close',()=>{if($('orderDialog').open)return;
  if(packingTrigger&&started&&workspaceAccess&&view==='orders'&&!dialogs.some(dialog=>dialog.open)&&!document.documentElement.matches('[data-orders-locked],[data-sc-session-locked]')){
   const row=$('orderList').querySelector(`[data-quick="${CSS.escape(packingTrigger)}"]:enabled`)||$('orderList').querySelector(`[data-order-id="${CSS.escape(packingTrigger)}"]`);
   (row||$('search')).focus({preventScroll:true});
  }
  packingTrigger=null;selected=null;editing=false;amend=null;setMobilePacking(false);$('orderEdit').replaceChildren();if($('orderDialog').returnValue!=='to-prepare')refreshQueueAfterDetail();});
 $('closeShipping').onclick=()=>$('shippingDialog').close();
 $('shippingDialog').addEventListener('close',()=>{
  if($('shippingDialog').open)return;
  shippingPanel?.stopWatching();
  shippingReview=null;$('shippingBody').replaceChildren();$('shippingPrimary').replaceChildren();
  if($('shippingDialog').returnValue!=='to-prepare')refreshQueueAfterDetail();
 });
 $('closeDeskDispatch').onclick=$('cancelDeskDispatch').onclick=()=>$('dispatchDialog').close();
 $('dispatchDialog').addEventListener('cancel',event=>{if(dispatchReview?.manual&&dispatchReview.saving)event.preventDefault();});
 $('dispatchDialog').addEventListener('close',()=>{if(!$('dispatchDialog').open){
  $('closeDeskDispatch').disabled=$('cancelDeskDispatch').disabled=false;
  dispatchReview=null;$('deskDispatchForm').removeAttribute('aria-busy');$('deskDispatchBody').replaceChildren();refreshQueueAfterDetail();
 }});
 $('deskDispatchForm').onsubmit=async event=>{
  event.preventDefault();const review=dispatchReview;if(!review)return;
  if(review.manual){await submitHandover(review);return;}
  const button=$('confirmDeskDispatch'),error=$('deskDispatchError');
  const report=message=>{if(dispatchReview===review){error.textContent=message;error.hidden=false;}};
  const {row,changes}=review;
  if(review.saving||review.updateCarrierControls?.()===false)return;
  const trackingUrl=$('deskTracking')?.value.trim()||'';
  if(courierTrackingUrl(trackingUrl)===null){report('Use a full http or https tracking link without a username or password.');return;}
  if(findOrder(row.id)?.version!==row.version||packProblems.has(row.id)){
   report('Close this review and reload the order before confirming.');return;
  }
  const change=review.bikeReady
   ? {...changes,status:'Ready',bikeParcel:{boxes:$('bikeBoxes').valueAsNumber,weightGrams:Math.round($('bikeWeight').valueAsNumber*1000)}}
   : {...changes,status:'Dispatched',trackingUrl};
  const label=button.textContent;
  error.hidden=true;review.saving=true;button.disabled=true;button.textContent='Recording…';
  $('deskDispatchForm').setAttribute('aria-busy','true');
  const saved=await saveDeskProgress(row,change,report);
  if(dispatchReview!==review)return;
  $('deskDispatchForm').removeAttribute('aria-busy');
  if(saved){$('dispatchDialog').close();if(review.bikeReady){editing=false;const latest=findOrder(row.id);if(latest&&selected===row.id)renderDetail(latest);return;}if($('shippingDialog').open)$('shippingDialog').close();if($('orderDialog').open)$('orderDialog').close();}
  else{review.saving=false;button.disabled=false;button.textContent=label;review.updateCarrierControls?.();}
 };
 $('closeCustomer').onclick=$('doneCustomer').onclick=()=>$('customerDialog').close();
 $('refreshTabs').onclick=()=>load({reverify:true});$('closeTab').onclick=()=>$('tabDialog').close();$('tabDialog').addEventListener('close',()=>{tabSelected=null;tabConfirm=false;});
 $('closeTotals').onclick=()=>$('totalsDialog').close();
 for(const button of document.querySelectorAll('[data-new-order]'))button.onclick=()=>newOrder(null);
 $('closeNewOrder').onclick=()=>$('newOrderDialog').close();
 $('newOrderDialog').addEventListener('close',()=>{if(!$('newOrderDialog').open&&draft&&!draft.sending){clearTimeout(draft.timer);draft=null;}});
 $('newOrderForm').addEventListener('submit',e=>e.preventDefault());
 // Printing moves focus to the print dialog: that isn't leaving the page, so it doesn't lock it.
 let printing=false;addEventListener('beforeprint',()=>{printing=true});addEventListener('afterprint',()=>{setTimeout(()=>{printing=false},500)});
 let workspaceAway=false,resumeTimer=null,resumeRead=null,resumeOrder=null;
 let queueHintTimer=null,orderLine=null,tradeCounter=null,connectedOnce=false,grantProof=-Infinity;
 addEventListener('sc:session-locked',()=>{grantProof=-Infinity;queuePages.clear();shownPage=null;});
 addEventListener('sc:order-access',event=>{
  grantProof=event.detail===true?performance.now():-Infinity;
  if(event.detail===false&&started&&workspaceAccess){
   lock(true);
   message('You do not have access to wholesale orders. Ask an admin to enable it.',{denied:true});
  }
 });
 function dueForCheck(){
  const now=performance.now();
  return !orderLine?.open()||now-grantProof>20000||!shownPage||shownPage.timed||heldOrder||
   $('orderDialog').open||now-shownPage.checked>=40000;
 }
 function canRefresh(){
  return started&&!workspaceAway&&!resumeTimer&&!resumeRead&&!document.hidden&&!editing&&!busy.size&&!batch?.running&&
   // A background redraw between focus and the first input loses the keystroke.
   !$('orderEdit').querySelector('textarea:focus,input:focus,select:focus')&&
   // The packing helper removes its dialog when the close event resolves the decision.
   !$('dispatchDialog').open&&!$('shippingDialog').open&&!document.querySelector('dialog.wp-confirm')&&
   !document.documentElement.matches('[data-orders-locked],[data-sc-session-locked]');
 }
 // A socket frame only asks for an authorised check. Coalesce simultaneous
 // edits, including changes that raced an in-flight read. A connected static
 // page with independent grant proofs needs only a 45 s safety check. Timed
 // postage, disconnected tabs and older services retain the 15 s guard.
 function scheduleQueueCheck(){
  if(queueHintTimer!==null||!started||document.hidden||view!=='orders')return;
  queueHintTimer=setTimeout(()=>{
   queueHintTimer=null;
   if(view!=='orders'||!started||document.hidden)return;
   if(queueController){scheduleQueueCheck();return;}
   if(canRefresh())void load({background:true});
  },180+Math.random()*350);
 }
 function queueHint(message){
  if(message.open===true){
   if(connectedOnce)scheduleQueueCheck();
   connectedOnce=true;
  }else if(typeof message.accounts==='number'&&tradeCounter!==message.accounts){
   tradeCounter=message.accounts;
   scheduleQueueCheck();
  }
 }
 function concealWorkspace(){
  clearTimeout(resumeTimer);resumeTimer=null;
  clearTimeout(searchTimer);clearTimeout(customerTimer);
  sequence++;lock();
 }
 function pauseWorkspace(){workspaceAway=true;resumeOrder=null;concealWorkspace();}
 function resumeWorkspace(){
  if(!started||document.hidden)return;
  if($('orderDialog').open)resumeOrder=selected;
  workspaceAway=false;concealWorkspace();
  // Each event hides immediately. The resulting read shares the core session check for this activation burst.
  resumeTimer=setTimeout(async()=>{
   resumeTimer=null;
   const reopenOrder=resumeOrder;resumeOrder=null;
   const reading=load({resumed:true,reopenOrder});resumeRead=reading;
   try{await reading;}finally{if(resumeRead===reading)resumeRead=null;}
  },0);
 }
 addEventListener('blur',()=>{if(!printing)pauseWorkspace();});addEventListener('pagehide',pauseWorkspace);
 addEventListener('focus',()=>{if(!printing)resumeWorkspace();});
 document.addEventListener('visibilitychange',()=>{if(document.hidden)pauseWorkspace();else resumeWorkspace();});
 addEventListener('pageshow',event=>{if(event.persisted)resumeWorkspace();});
 addEventListener('online',()=>{if(!workspaceAway)resumeWorkspace();});
 SC.recheckOnPageshow();
 (async()=>{
  if(location.hash==='#dispatch'||location.hash==='#orders/postal')void ensureAssets('dispatch').catch(()=>{});
  if(location.hash==='#orders/handover')void ensureAssets('handover').catch(()=>{});
  const me=await SC.startSession({clear:()=>{
   sequence++;started=false;orderingIdentity=null;staffAccount=null;workspaceAccess=false;clearInterval(timer);clearTimeout(resumeTimer);
   orderLine?.dispose();SCStaffNavigation.clear();lock(true);
  }});
  if(!me)return;
  orderingIdentity=me.user.id;staffAccount=me;
  workspaceAccess=me.capabilities?.staffOrders===true;
  SCStaffNavigation.render('orders',staffAccount.links,workspaceAccess);
  restoreNavigation();started=true;lock();orderLine=SC.live(queueHint);const granted=await load();
  if(!started)return;
  if(granted){try{if(savedAttempts().length)newOrder(null);else await openFromLink();}catch{newOrder(null);}}
  timer=setInterval(()=>{
   if(!canRefresh())return;
   if(view==='orders'){if(dueForCheck())scheduleQueueCheck();}
   else void load();
  },15000);
 })();
})();
