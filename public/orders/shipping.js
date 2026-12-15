'use strict';
// Staff Royal Mail details, parcel checks and label actions. Loaded when opening a shipment.
window.SCStaffShipping = function ({
 $, staffJson, shippingPath, verifyShippingResult, canViewShipping, shippingIsOpen, currentReview,
 unsentReferenceCheck, bookingNotice, shippingOnHold, financialHold, shippingCanCreate, shippingBlocker,
 recoveryMessage, bookedLabelProblem, isFinancialShippingError, rememberShipping, labelRequests,
 canLeavePreparedParcel, finishParcelPreparation, reviewDispatch, findOrder, applyShippingOrder,
 date, weight, lock, message
}) {
 const {el}=SC, packing=SCWholesalePacking;
 const {tooHeavyForOneParcel,royalMailTrackingNumber,royalMailTrackingUrl:royalMailLink,
  royalMailTrackingComplete,canWatchRoyalMailTracking,sameRoyalMailTracking,royalMailTrackingUpdate,royalMailTrackingFastWindow,watchRoyalMailTracking}=SCWholesalePreparation;
 const royalMailMaxWeight=30000;
 let recoveryTimer, stopTracking;
 function labelDestination(shipment){
  const destination=shipment?.destination;
  return destination?.address&&destination?.postcode?[destination.address,destination.postcode].join('\n'):'';
 }
 function shippingGuidance(review){
  const {result,row,busy}=review,shipment=result?.shipment;
  if(busy==='load')return 'Loading this order’s Royal Mail details…';
  if(busy==='preflight')return 'Checking billing, delivery and packed weight…';
  if(busy==='create')return 'Sending this label request to Royal Mail…';
  if(!result)return '';
  const notice=(!shipment||unsentReferenceCheck(shipment))&&bookingNotice(result);
  if(notice)return notice[1];
  if(!result.enabled)return 'Royal Mail is unavailable. If another courier is delivering this parcel, record its tracking link.';
  if(shippingOnHold(result))return financialHold(result);
  if(shipment?.referenceLookupFailure==='unconfirmed')return financialHold(result);
  if(!shipment||shipment.state==='failed'){
   if(result.multiBox)return '';
   if(shippingCanCreate(result))return tooHeavyForOneParcel(row)?'Use multiple boxes for this order. Each sealed box can weigh up to 30 kg.':'';
   return shippingBlocker(result)||(row.status==='Ready'?'Ask an admin to review this order before requesting a label.':
    row.status==='Dispatched'?'Dispatch is already recorded.':'Pack this order and mark it Ready before requesting a label.');
  }
  if(shipment.state==='booking'||shipment.state==='review')return recoveryMessage(shipment)||'Check this request before arranging postage again. Ask an admin to review it in Click & Drop if the outcome is still unclear.';
  if(bookedLabelProblem(shipment))return 'Resolve the reported problem on the existing booking in Click & Drop, generate the label and then choose Check shipment here.';
  if(shipment.state==='created')return 'An admin can finish the label in Click & Drop. Check the shipment here afterwards.';
  if(!shipment.trackingNumber)return 'Check the shipment for a tracking number.';
  const stage=SCWholesalePreparation.royalMailScanStage(result.scanDispatch);
  if(stage&&(shipment.labelDownloadedAt||result.scanDispatch.deliveryProgress))return stage.detail;
  return row.status==='Ready'?'Print and attach the label. A physical Royal Mail scan confirms dispatch when tracking is available.':'';
 }
 function shippingBody(review){
  return {ifVersion:review.row.version,bookingVersion:review.result.bookingVersion,bookingService:review.result.bookingService,weightGrams:Number(review.weight)};
 }
 async function checkSingleLabel(review){
  if(review.busy || !shippingIsOpen(review))return;
  const payload=shippingBody(review);
  review.busy='preflight';review.error='';review.preflight=null;review.reviewedBooking=null;renderShipping(review);
  try{
   const reply=SCWholesaleBoxes.checkReview(await staffJson('POST',shippingPath(review.row)+'/preflight',payload,{signal:AbortSignal.timeout(15000)}));
   if(!shippingIsOpen(review))return;
   review.preflight=reply;review.confirming=reply.ready;
   if(reply.ready)review.reviewedBooking={...payload,billingRevision:reply.billingRevision};
  }catch(error){if(shippingIsOpen(review)&&!error.quiet)review.error=error.message||'The booking details could not be checked.';}
  finally{if(shippingIsOpen(review)){
   review.busy=null;renderShipping(review);$('royalMailBookingTitle')?.focus({preventScroll:true});
  }}
 }
 function openShippingBoxes(review){
  if(review.busy||!shippingIsOpen(review))return;
  stopWatching();
  const host=el('section',{class:'box-desk','aria-label':'Box plan'});
  $('otherCourier').hidden=true;$('localDelivery').hidden=true;$('shippingPrimary').replaceChildren();review.body.replaceChildren(host);review.boxesHost=host;review.confirming=false;review.preflight=null;
  const path=shippingPath(review.row);
  SCWholesaleBoxes.mount(host,{row:review.row,shipping:review.result,admin:false,recipient:review.result.recipient,
   request:(method,subpath,body)=>staffJson(method,path+subpath,body,{signal:AbortSignal.timeout(subpath.endsWith('/book')?65000:35000)}),
   pdfUrl:subpath=>'/api/staff-orders/'+path+subpath,denied:()=>{lock(true);message('You no longer have access to wholesale orders.',{denied:true});},current:()=>shippingIsOpen(review),
   changed:plan=>{
    if(!plan.boxes.length && !review.result.multiBox)return;
    const ready = plan.boxes.filter(box=>box.canDownloadLabel && box.shipment?.labelDownloadedAt).length;
    review.result={...review.result,orderVersion:plan.orderVersion,scanDispatch:plan.scanDispatch,planChanged:plan.planChanged,
     multiBox:!!plan.boxes.length,boxCount:plan.boxes.length,boxesReadyForHandover:ready,
     readyForHandover:!!plan.boxes.length && ready===plan.boxes.length && !plan.planChanged,canCreate:false};
    rememberShipping(review.row,review.result);
    syncShippingDone(review);
   },
   exit:()=>{review.boxesHost=null;return readShipping(review);}
  });
 }
 function shippingBookingForm(review){
  const {recipient,bookingService}=review.result;
  const minimum=Math.max(1,review.row.grams);
  const action=(key,label,onclick)=>el('button',{type:'button',class:'btn soft','data-royal-mail-action':key,onclick},label);
  const submit=(key,label)=>el('button',{type:'submit',form:'shippingBookingForm',class:'btn','data-royal-mail-action':key,disabled:!!review.busy},label);
  const company=review.row.business?.slice(0,100);
  const destination=[recipient.name,company!==recipient.name?company:'',recipient.line1,recipient.line2,recipient.city,recipient.county,recipient.postcode];
  const address=el('p',{class:'royal-mail-address'},destination.filter(Boolean).join('\n'));
  const input=el('input',{id:'royalMailWeight',type:'number',disabled:!!review.busy,min:minimum,max:royalMailMaxWeight,step:1,inputmode:'numeric',value:review.weight,required:true,'aria-describedby':'royalMailWeightHint'});
  const summary=el('dl',{class:'royal-mail-parcel'},el('div',{},el('dt',{},'Delivery address'),el('dd',{},address)),
   el('div',{},el('dt',{},'Royal Mail service'),el('dd',{},bookingService)),
   review.confirming?el('div',{},el('dt',{},'Packed parcel weight'),el('dd',{},`${Number(review.weight).toLocaleString('en-GB')} g`)):null);
  return el('form',{id:'shippingBookingForm',class:'royal-mail-booking','aria-labelledby':'royalMailBookingTitle',onsubmit:event=>{
   event.preventDefault();event.stopPropagation();
   if(review.busy||!shippingIsOpen(review))return;
   if(review.confirming){void createShippingLabel(review);return;}
   if(!Number.isSafeInteger(input.valueAsNumber)||!event.currentTarget.reportValidity())return;
   review.weight=input.value;void checkSingleLabel(review);
  }},el('h3',{id:'royalMailBookingTitle',tabindex:'-1'},review.confirming?'Confirm label request':'Prepare a label'),summary,
  review.confirming?el('p',{class:'booking-confirmation'},'Requesting this label books postage. Print the PDF and attach it to the parcel.'):
   el('label',{class:'field',for:'royalMailWeight'},el('span',{},'Packed parcel weight (grams)'),input,
    el('small',{id:'royalMailWeightHint'},`${review.estimated?'Filled in with an estimate. ':''}Weigh the sealed parcel, including packaging. Coffee: ${weight(review.row.grams)}. Maximum per box: 30 kg.`)),
  review.preflight?SCWholesaleBoxes.issues(review.preflight,false):null,
  review.confirming?SCWholesaleBoxes.preflightSummary(review.preflight,false):null,
  el('div',{class:'royal-mail-actions'},review.confirming?action('edit','Edit weight',()=>{
   review.confirming=false;review.preflight=null;review.error='';renderShipping(review);$('royalMailWeight').focus({preventScroll:true});
  }):null,review.confirming?submit('create','Request Royal Mail label'):submit('review','Review label request')));
 }
 function shippingReference(review,value,orderReference=false){
  const label=orderReference?'Order reference':'Tracking number';
  const id=orderReference?'royalMailOrderReference':'royalMailReference';
  const field=orderReference?el('code',{id},value):el('input',{type:'text',id,readonly:true,spellcheck:'false',value});
  const feedback=el('small',{role:'status',class:'royal-mail-copy-status'});
  const copy=el('button',{type:'button',class:'btn sm soft','aria-label':'Copy '+label.toLowerCase(),'data-royal-mail-action':orderReference?'copy-order':'copy-tracking',onclick:async()=>{
   try{
    await navigator.clipboard.writeText(value);
    if(shippingIsOpen(review)&&feedback.isConnected)feedback.textContent=label+' copied.';
   }catch{
    if(!shippingIsOpen(review)||!field.isConnected)return;
    if(orderReference){
     const range=document.createRange();range.selectNodeContents(field);
     const selection=document.getSelection();selection?.removeAllRanges();selection?.addRange(range);
    }else{field.focus({preventScroll:true});field.select();}
    feedback.textContent=label+' selected for copying.';
   }
  }},'Copy');
  return el('div',{class:'royal-mail-reference'},
   orderReference?el('span',{class:'royal-mail-label'},label):el('label',{for:id},label),
   el('div',{class:'royal-mail-reference-row'},field,copy),feedback);
 }
 function syncShippingDone(review){
  const done=$('doneShipping');
  const prepared=canLeavePreparedParcel(review.row,review.result);
  done.classList.toggle('soft',!prepared);
  done.onclick=prepared?finishParcelPreparation:()=>review.dialog.close();
 }
 function pinShippingAction(review){
  const primary=$('shippingPrimary');
  const action=review.body.querySelector('[data-royal-mail-action="review"], [data-royal-mail-action="create"], [data-royal-mail-action="label"]:not(.soft)');
  primary.replaceChildren(...(action?[action]:[]));
 }
 // Replace label (shared/royal-mail-replace.js): cancel the old label in Click & Drop, then request a new one.
 function replaceSection(review,can){
  return window.SCRoyalMailReplace?.section(review.replace??={},{can,busy:!!review.busy,
   send:body=>staffJson('POST',shippingPath(review.row)+'/replace',{...body,ifVersion:review.result.orderVersion}),
   redraw:()=>{if(shippingIsOpen(review))renderShipping(review);},
   done:()=>{if(!shippingIsOpen(review))return;review.feedback='Old label cancelled in Click & Drop. Request a new label below.';void readShipping(review,false,true);}})??null;
 }
 function renderShipping(review){
  if(review.boxesHost?.isConnected)return;
  const body=review.body,result=review.result,shipment=result?.shipment;
  if(review.dialog.contains(document.activeElement)&&document.activeElement.dataset.royalMailAction)review.focusedAction=document.activeElement.dataset.royalMailAction;
  syncShippingDone(review);
  const other=$('otherCourier');
  other.hidden=review.row.status!=='Ready'||!result||result.orderVersion!==review.row.version||result.multiBox||!!review.busy||labelRequests.has(review.row.id)||['partial','confirming','dispatched'].includes(result.scanDispatch?.state);
  other.onclick=()=>{if(shippingIsOpen(review)&&!other.hidden)reviewDispatch(review.row,review.changes,true);};
  const local=$('localDelivery');
  local.hidden=other.hidden||!!shipment&&shipment.state!=='failed';
  local.onclick=()=>{if(shippingIsOpen(review)&&!local.hidden)reviewDispatch(review.row,review.changes,'local');};
  const {business,locationName,reference}=review.row;
  const orderMeta=[locationName===business?'':locationName,reference].filter(Boolean).join(' · ');
  const stale=!!result&&(result.orderVersion!==review.row.version||findOrder(review.row.id)?.version!==review.row.version);
  if(shipment?.retiredTest&&!stale){
   body.replaceChildren(el('div',{class:'royal-mail-panel'},
    review.embedded?null:el('div',{class:'royal-mail-heading'},el('h3',{},business),orderMeta?el('p',{class:'desk-meta'},orderMeta):null),
    el('p',{class:'royal-mail-carrier',role:'status'},'Test postage request archived')));
   return;
  }
  const unsentLookup=unsentReferenceCheck(shipment);
  const labelNeedsReview=shipment?.orderChanged&&!unsentLookup||shipment?.reviewRequired;
  const onHold=shippingOnHold(result)||unsentLookup&&!!financialHold(result);
  const number=labelNeedsReview||onHold?'':royalMailTrackingNumber(shipment?.trackingNumber);
  const tracking=['labelled','dispatched'].includes(shipment?.state)?royalMailLink(number):null,pending=shipment?.state==='booking'||shipment?.state==='review'||shipment?.reviewRequired;
  const stateLabels={booking:'Awaiting carrier confirmation',review:'Carrier confirmation pending',created:'Shipment booked',labelled:'Label ready',dispatched:'Marked dispatched in Royal Mail',failed:'Booking needs attention'};
  const recovery=!stale&&shipment?.recovery;
  const recoveryHeadline=recovery?(shipment.requestedAt?'Postage request unconfirmed':'Postage request pending'):'';
  const lastCheck=shipment?.checkedAt||recovery?.lastCheckedAt;
  const checkMessage=recovery&&shipment.problem;
  const shipmentHeadline=shipment&&!unsentLookup?(Object.hasOwn(stateLabels,shipment.state)?stateLabels[shipment.state]:'Shipment linked'):
   result?(bookingNotice(result)?.[0]||'No Royal Mail shipment'):'Shipment';
  const lookupFailure=shipment?.state==='failed'&&shipment.referenceLookupFailure;
  const recoveryOnly=lookupFailure==='unconfirmed';
  const labelProblem=!labelNeedsReview&&!onHold&&bookedLabelProblem(shipment);
  const scan=SCWholesalePreparation.royalMailScanStage(result?.scanDispatch);
  const scanVisible=scan&&(result.multiBox||shipment?.labelDownloadedAt||result.scanDispatch.deliveryProgress||['partial','confirming','dispatched','review'].includes(result.scanDispatch.state));
  const headline=review.busy==='preflight'?'Checking booking details…':result?.multiBox?(scanVisible?scan.title:`Multiple boxes · ${result.boxesReadyForHandover} of ${result.boxCount} labels downloaded`):labelNeedsReview?'Label needs review':onHold?'Label on hold':scanVisible?scan.title:recoveryHeadline||(recoveryOnly?'Check the earlier postage request':labelProblem?'Label needs attention':unsentLookup&&shippingCanCreate(result)?'Ready for a Royal Mail label':shipmentHeadline);
  const labelReady=result?.canDownloadLabel??(shipment?.orderId&&!labelNeedsReview&&['labelled','dispatched'].includes(shipment.state));
  const canRefresh=result?.enabled&&shipment&&(shipment.state!=='failed'||recoveryOnly);
  const refreshLabel=recoveryOnly||recovery?'Check label request':pending?'Check request':'Check shipment';
  const request=labelRequests.get(review.row.id),needsCheck=!!request&&!review.busy&&!stale;
  const guidance=stale||needsCheck||labelNeedsReview&&!onHold||recovery&&!onHold?'':scanVisible&&!onHold?scan.detail:shippingGuidance(review);
  const publicTracking=stale?[]:SCWholesalePreparation.publicTrackingLines(result?.scanDispatch, date);
  const retry=!result&&review.error;
  const recheck=!canRefresh&&review.row.status==='Ready'&&!!shippingBlocker(result);
  const canBook=(!review.busy||review.busy==='preflight')&&!request&&!stale&&!tooHeavyForOneParcel(review.row)&&shippingCanCreate(result);
  body.replaceChildren(el('div',{class:'royal-mail-panel','aria-busy':String(Boolean(review.busy))},
   review.embedded?el('h3',{class:'royal-mail-step'},'Royal Mail label'):el('div',{class:'royal-mail-heading'},el('h3',{},business),orderMeta?el('p',{class:'desk-meta'},orderMeta):null),
   packing.deliveryTrack(review.row,result?.scanDispatch,!!shipment?.labelDownloadedAt||result?.multiBox&&result.readyForHandover),
   result&&!canBook?el('div',{class:'royal-mail-carrier'},
    el('h4',{class:'royal-mail-state'},headline),
    recovery?el('span',{},'Another postage purchase is blocked while this request is unresolved.'):null,
    recovery&&shipment.requestedAt?el('small',{},'Requested '+date(shipment.requestedAt)+' (UK time)'):null,
    recovery&&lastCheck?el('small',{},'Last checked '+date(lastCheck)+' (UK time)'):null,
    recovery&&recoveryMessage(shipment)?el('small',{},recoveryMessage(shipment)):null,
    recoveryOnly?el('span',{},'The outcome of earlier postage is unconfirmed. Check the saved request before continuing.'):null,
    labelProblem?el('span',{},'Postage has already been requested for this order.'):null,
    Number.isSafeInteger(shipment?.weightGrams)&&shipment.weightGrams>0?el('span',{},'Parcel weight '+weight(shipment.weightGrams)):null,
    labelDestination(shipment)?el('div',{class:'royal-mail-address'},el('b',{},recovery?'Requested delivery address':'Label destination'),el('p',{},labelDestination(shipment))):null,
    number?shippingReference(review,number):null):null,
   publicTracking.length?el('section',{class:'royal-mail-carrier'},el('h4',{},'Royal Mail tracking page'),
    ...publicTracking.map(line=>el('p',{},line))):null,
   stale?el('p',{class:'edit-error',role:'status'},'The order changed while you were reviewing it. Reload the order before continuing.'):null,
   needsCheck?el('p',{class:'edit-error',role:'status'},request.pending?'This label request is still being sent. Check it before requesting another label.':'Sending the label request could not be confirmed. Check the request before trying again.'):null,
   labelNeedsReview?el('p',{class:'edit-error',role:'status'},shipment.orderChanged
    ?(result?.canReplaceLabel?'The order changed after the label was made. Replace the label so it matches the order.':'The order changed after booking. Ask an admin to review the label in Click & Drop before dispatch.')
    :'The carrier record needs review. Ask an admin to check the label in Click & Drop.'):null,
   recovery&&shipment.requestProblem?el('p',{class:'edit-error',role:'status'},el('strong',{},'Postage request'),el('br',{}),shipment.requestProblem):null,
   checkMessage&&checkMessage!==review.error&&(!recovery||checkMessage!==shipment.requestProblem)?el('p',{class:'edit-error',role:'status'},
    recovery?el('strong',{},'Latest check'):null,recovery?el('br',{}):null,checkMessage):null,
   !recovery&&!unsentLookup&&shipment?.problem&&shipment.problem!==review.error&&shipment.problem!==checkMessage?el('p',{class:'edit-error',role:'status'},shipment.problem):null,
   (recovery||recoveryOnly||labelProblem)&&!stale&&!needsCheck?el('section',{class:'royal-mail-carrier','aria-label':recovery?'Order reference':'Find the order in Click & Drop'},
    el('b',{},recovery?'Order reference':'Find the order in Click & Drop'),
    labelProblem?el('p',{},'Royal Mail order '+shipment.orderId):null,
    el('p',{},labelProblem?'Find the existing booking using this full order reference.':recovery?'Give this reference to Admin if a matching parcel appears in Click & Drop.':'Use Check label request to check the saved attempt. An admin can link an existing Click & Drop booking.'),
    shippingReference(review,review.row.id,true)):null,
   guidance?el('p',{class:'hint',role:'status'},guidance):null,
   review.error?el('p',{class:'edit-error',role:'alert'},review.error):null,
   review.feedback?el('p',{class:labelReady&&review.feedback==='Royal Mail label ready.'?'sr-only':'hint',role:'status'},review.feedback):null,
   review.trackingFeedback?el('p',{class:'hint',role:'status'},review.trackingFeedback):null,
   canBook?shippingBookingForm(review):null,
   !stale && !review.confirming && !review.busy && !needsCheck && (result?.multiBox || !request && review.row.packs>1 && shippingCanCreate(result)) ?
    el('button',{type:'button',class:'btn soft','data-royal-mail-action':'boxes',onclick:()=>openShippingBoxes(review)},result.multiBox?'Manage boxes':'Pack in multiple boxes'):null,
   stale||retry||needsCheck||recheck||canRefresh||labelReady&&result?.enabled||tracking?el('div',{class:'royal-mail-actions'},
    stale?el('button',{type:'button',class:'btn soft','data-royal-mail-action':'reload',disabled:!!review.busy,onclick:()=>reloadShippingOrder(review)},'Reload order'):null,
    !stale&&(retry||needsCheck||recheck)?el('button',{type:'button',class:'btn soft','data-royal-mail-action':'retry',disabled:!!review.busy||!!request?.pending,onclick:()=>readShipping(review,needsCheck&&!!shipment)},needsCheck?'Check label request':recheck?'Recheck eligibility':'Try again'):null,
    !stale&&!needsCheck&&canRefresh&&result.trackingEnabled&&shipment?.labelDownloadedAt&&number&&['labelled','dispatched'].includes(shipment.state)&&
     !royalMailTrackingComplete(result.scanDispatch)?el('button',{type:'button',class:'btn soft','data-royal-mail-action':'tracking',disabled:!!review.busy,onclick:()=>readShipping(review,'tracking')},'Refresh tracking'):null,
    !stale&&!needsCheck&&canRefresh?el('button',{type:'button',class:'btn soft','data-royal-mail-action':'refresh',disabled:!!review.busy,onclick:()=>readShipping(review,true)},review.busy==='refresh'?'Checking…':refreshLabel):null,
    !stale&&!needsCheck&&result?.enabled&&labelReady&&!onHold?el('button',{type:'button',class:shipment?.labelDownloadedAt?'btn soft':'btn','data-royal-mail-action':'label',disabled:!!review.busy,onclick:()=>downloadShippingLabel(review)},review.busy==='label'?'Opening label…':shipment?.labelDownloadedAt?'Reprint label PDF':'Download label PDF'):null,
    !stale&&tracking?el('a',{class:'btn soft','data-royal-mail-action':'track-link',href:tracking,target:'_blank',rel:'noopener noreferrer'},'Track with Royal Mail'):null):null,
   replaceSection(review,!stale&&!needsCheck&&!result?.multiBox&&result?.canReplaceLabel===true)));
  pinShippingAction(review);
  if(!review.busy&&review.focusedAction&&(document.activeElement===document.body||document.activeElement===review.dialog)){
   const action=review.focusedAction==='label'&&canLeavePreparedParcel(review.row,result)?$('doneShipping'):
    review.dialog.querySelector('[data-royal-mail-action="'+review.focusedAction+'"]')||
    (review.focusedAction==='tracking'?review.dialog.querySelector('[data-royal-mail-action="track-link"]'):null)||
    review.dialog.querySelector('[data-royal-mail-action="label"]')||review.dialog.querySelector('[data-royal-mail-action]');
   action?.focus({preventScroll:true});
  }
 }
 function stopWatching(){
  clearTimeout(recoveryTimer);
  stopTracking?.();
  stopTracking=null;
 }
 function watchShipping(review,queued=false){
  stopWatching();
  const attempt=labelRequests.get(review.row.id);
  const recovering=attempt&&!attempt.pending||review.result?.shipment?.recovery?.status==='checking';
  const result=review.result,state=result?.scanDispatch?.state;
  const watchingTracking=canWatchRoyalMailTracking(result);
  const waiting=review.row.status==='Ready'&&!watchingTracking&&(['awaiting','partial','confirming','overdue'].includes(state)||
   state==='unavailable'&&result.multiBox&&result.trackingEnabled&&result.readyForHandover);
  if(recovering||waiting){
   recoveryTimer=setTimeout(()=>{
    if(!shippingIsOpen(review))return;
    if(document.hidden||review.busy)watchShipping(review);
    else void readShipping(review,false,true,!recovering);
   },attempt?5000:recovering?20000:45000);
  }
  const current=()=>{
   if(!shippingIsOpen(review)||review.boxesHost?.isConnected||review.result?.orderVersion!==review.row.version||
      !canWatchRoyalMailTracking(review.result))return false;
   const latest=findOrder(review.row.id);
   return latest?.version===review.row.version||latest?.version===review.row.version+1&&latest.status==='Dispatched';
  };
  if(!current())return;
  if(queued||!review.trackingUntil)review.trackingUntil=Date.now()+royalMailTrackingFastWindow;
  stopTracking=watchRoyalMailTracking({current,quickUntil:review.trackingUntil,delay:queued?15000:undefined,check:async signal=>{
   const before=review.result,row=review.row;
   const canApply=()=>!signal.aborted&&current()&&!review.busy&&!review.replace?.open&&review.result===before&&review.row===row;
   if(!canApply())return;
   const result=verifyShippingResult(await staffJson('GET',shippingPath(row)+'?trackingOnly=1',undefined,{signal}));
   if(!canApply()||findOrder(row.id)?.version>result.orderVersion||!royalMailTrackingUpdate(before,result))return;
   const updated=result.orderVersion===row.version?null:await readDispatchedOrder(row,result,signal);
   if(!canApply()||!updated&&result.orderVersion!==row.version)return;
   if(updated)review.row=updated;
   review.result=result;review.trackingFeedback='';
   rememberShipping(review.row,result);
   if(updated)applyShippingOrder(updated);
   if(!shippingIsOpen(review))return;
   const scrollHost=review.body.closest('.dialog-body'), scrollTop=scrollHost.scrollTop;
   const field=$('royalMailReference');
   const selected=!!field&&document.activeElement===field;
   const selection=selected?[field.selectionStart,field.selectionEnd,field.selectionDirection]:null;
   renderShipping(review);
   scrollHost.scrollTop=scrollTop;
   if(selected){
    const reference=$('royalMailReference');
    reference?.focus({preventScroll:true});
    reference?.setSelectionRange(...selection);
   }
  }});
 }
 async function readDispatchedOrder(row,result,signal){
  const {order:updated}=await staffJson('GET','orders/'+encodeURIComponent(row.id),undefined,{signal});
  if(updated?.id===row.id&&updated.version===result.orderVersion&&updated.status==='Dispatched'&&Array.isArray(updated.lines)&&
     !(findOrder(updated.id)?.version>updated.version))return updated;
 }
 async function readShipping(review,refresh=false,background=false,trackingOnly=false){
  if(!shippingIsOpen(review)||review.busy)return;
  stopWatching();
  const request=labelRequests.get(review.row.id);
  const before=review.result;
  review.busy=refresh?'refresh':'load';
  if(!background){review.error='';review.feedback='';review.trackingFeedback='';renderShipping(review);}
  try{
   const suffix=refresh==='tracking'?'/refresh-tracking':refresh?'/refresh':trackingOnly?'?trackingOnly=1':'';
   const result=verifyShippingResult(await staffJson(refresh?'POST':'GET',shippingPath(review.row)+suffix,refresh?{}:undefined,{signal:AbortSignal.timeout(refresh ? 35000 : 15000)}));
   if(!shippingIsOpen(review))return;
   if(refresh==='tracking'){
    if(!royalMailTrackingUpdate(before,result)){
     if(sameRoyalMailTracking(before,result)&&result.orderVersion===before.orderVersion)review.trackingFeedback=result.trackingWarning||'';
     return;
    }
   }else review.trackingFeedback='';
   if(request&&!request.pending&&labelRequests.get(review.row.id)===request){
    labelRequests.delete(review.row.id);
    review.error='';
    if(!result.shipment)review.feedback='No label request was found. Review the parcel before trying again.';
   }
   if(result.scanDispatch?.state==='dispatched'&&result.orderVersion!==review.row.version){
    const updated=await readDispatchedOrder(review.row,result);
    if(!shippingIsOpen(review))return;
    if(updated){
     review.row=updated;
     applyShippingOrder(updated);
    }else if(refresh==='tracking')return;
   }
   review.result=result;rememberShipping(review.row,result);
  }catch(error){
   if(shippingIsOpen(review)&&!error.quiet&&!background){
    const message=error.message||'Royal Mail couldn’t be reached. Try again.';
    if(refresh==='tracking')review.trackingFeedback=message;
    else review.error=message;
   }
  }
  finally{if(shippingIsOpen(review)){review.busy=null;renderShipping(review);watchShipping(review,refresh==='tracking');}}
 }
 async function reloadShippingOrder(review){
  if(!shippingIsOpen(review)||review.busy)return;
  review.busy='load';review.error='';renderShipping(review);
  try{
   const {order:latest}=await staffJson('GET','orders/'+encodeURIComponent(review.row.id));
   if(!shippingIsOpen(review))return;
   if(latest?.id!==review.row.id||!Array.isArray(latest.lines)||!canViewShipping(latest)||findOrder(latest.id)?.version>latest.version){
    throw new Error('This order changed or is no longer available for shipping. Return to orders.');
   }
   applyShippingOrder(latest);review.row=latest;
  }catch(error){
   if(shippingIsOpen(review)){review.busy=null;review.result=null;review.error=error.message||'Unable to reload this order.';renderShipping(review);}
   return;
  }
  review.busy=null;review.result=null;review.confirming=false;review.weight='';
  await readShipping(review);
 }
 function recordShippingHold(review,error){
  review.result={...review.result,canCreate:false,canDownloadLabel:false,eligibility:{eligible:false,code:error.code,message:error.message}};
  rememberShipping(review.row,review.result);
 }
 async function createShippingLabel(review){
  const {row,result}=review;
  if(!shippingIsOpen(review)||review.busy||!review.confirming||!review.reviewedBooking||!review.preflight?.ready||!shippingCanCreate(result)||labelRequests.has(row.id))return;
  if(result.orderVersion!==row.version||findOrder(row.id)?.version!==row.version){renderShipping(review);return;}
  const grams=Number(review.weight);
  if(!Number.isSafeInteger(grams)||grams<Math.max(1,row.grams)||grams>royalMailMaxWeight)return;
  const request={pending:true};
  labelRequests.set(row.id,request);
  review.busy='create';review.confirming=false;review.error='';review.feedback='';renderShipping(review);
  try{
   // Allow time for the reference search, postage request and a separate booking-ID confirmation.
   const booked=verifyShippingResult(await staffJson('POST',shippingPath(row),review.reviewedBooking,{signal:AbortSignal.timeout(65000)}));
   if(!booked.shipment)throw new Error('The label request could not be verified.');
   if(labelRequests.get(row.id)!==request)return;
   labelRequests.delete(row.id);
   rememberShipping(row,booked);
   if(!shippingIsOpen(review))return;
   review.result=booked;review.weight='';
   if(booked.canDownloadLabel)review.feedback='Royal Mail label ready.';
  }catch(error){
   if(labelRequests.get(row.id)!==request)return;
   const held=isFinancialShippingError(error.code);
   if(held||[400,422].includes(error.status))labelRequests.delete(row.id);
   if(shippingIsOpen(review)&&!error.quiet){
    if(held)recordShippingHold(review,error);
    else if([400,404,409,422,503].includes(error.status)&&error.code)review.error=error.message;
    else review.error='Royal Mail did not confirm the label request.';
   }
  }finally{
   request.pending=false;
   if(shippingIsOpen(review)){review.busy=null;renderShipping(review);watchShipping(review);}
   else {
    const reopened=currentReview();
    if(reopened?.row.id===row.id&&shippingIsOpen(reopened)&&!reopened.busy)void readShipping(reopened);
   }
  }
 }
 async function downloadShippingLabel(review){
  if(!shippingIsOpen(review)||review.busy)return;
  review.busy='label';review.error='';review.feedback='';renderShipping(review);
  try{
   const response=await fetch('/api/staff-orders/'+shippingPath(review.row)+'/label',{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)});
   if(!shippingIsOpen(review))return;
   if(response.status===403){
    lock(true);message('You no longer have access to wholesale orders.',{denied:true});return;
   }
   if(!response.ok||!/^application\/pdf(?:;|$)/i.test(response.headers.get('content-type')||'')){
    const error=await response.json().catch(()=>({}));
    if(shippingIsOpen(review)&&isFinancialShippingError(error.code)){recordShippingHold(review,error);return;}
    throw new Error(error.message||'The Royal Mail label couldn’t be opened.');
   }
   const pdf=await response.blob();
   if(!pdf.size||pdf.size>10*1024*1024||await pdf.slice(0,5).text()!=='%PDF-')throw new Error('Royal Mail did not return a valid label PDF. Check the shipment and try again.');
   if(!shippingIsOpen(review))return;
   const url=URL.createObjectURL(pdf),link=el('a',{href:url,download:'Royal-Mail-'+review.row.id+'.pdf'});
   document.body.append(link);link.click();link.remove();
   setTimeout(()=>URL.revokeObjectURL(url),30000);
   review.feedback='Label downloaded. Open the PDF to print it.';
   // Re-read the server's recorded download and current scan state without buying postage or polling the carrier.
   try{
    const latest=verifyShippingResult(await staffJson('GET',shippingPath(review.row),undefined,{signal:AbortSignal.timeout(6000)}));
    if(shippingIsOpen(review)){review.result=latest;rememberShipping(review.row,latest);}
   }catch(error){if(shippingIsOpen(review)&&!error.quiet)review.feedback+=' Reopen delivery to refresh its tracking status.';}
  }catch(error){if(shippingIsOpen(review))review.error=error.message||'The Royal Mail label couldn’t be opened.';}
  finally{if(shippingIsOpen(review)){review.busy=null;renderShipping(review);watchShipping(review);}}
 }
 return {
  open(review){renderShipping(review);void readShipping(review);},
  stopWatching
 };
};
