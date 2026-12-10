// Shared booking review and the multi-box packing desk for wholesale Admin and Staff.
(() => {
  'use strict';
  const {el} = SC;
  const maxWeight = 30000;
  const maxBoxes = 50;
  const addressFields = {name:'Addressee', line1:'Address line 1', line2:'Address line 2 (optional)', city:'Town or city', county:'County (optional)', postcode:'UK postcode'};
  const billingSources = {confirmed:'Confirmed billing address',delivery:'Same as delivery address',override:'Billing address for this booking'};
  const scanTime = new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
  const grams = amount => Number(amount).toLocaleString('en-GB') + ' g';
  const button = (text, click, primary = false, disabled = false, attrs = {}) =>
    el('button',{type:'button',class:primary ? 'btn' : 'btn soft',disabled,onclick:click,...attrs}, text);
  function checkReview(result) {
    if (!result || typeof result.ready !== 'boolean' || !Array.isArray(result.issues) ||
        !Number.isSafeInteger(result.billingRevision) || result.billingRevision < 0 ||
        !Object.hasOwn(billingSources,result.billingSource) ||
        !result.issues.every(issue => typeof issue?.field === 'string' && typeof issue.message === 'string') ||
        result.ready && result.issues.length) throw new Error('The booking details could not be checked. Review them again.');
    return result;
  }
  function issues(result, admin) {
    if (!result || result.ready) return null;
    return el('div',{class:'box-check-issues',role:'alert'},el('strong',{},'Check these booking details'),
      el('ul',{},result.issues.map(issue => el('li',{},issue.message))),
      !admin && result.issues.some(issue => /^(billing|recipient)\./.test(issue.field)) ? el('p',{},'Ask an admin to correct the address, then review the label again.') : null);
  }
  function addressEditor(title, draft, changed) {
    return el('fieldset',{class:'box-address-editor'},el('legend',{},title),
      Object.entries(addressFields).map(([key,label]) => el('label',{class:'field'},
        el('span',{},label), el('input',{type:'text',value:draft[key] || '',maxlength:key === 'postcode' ? 12 : 100,
          'data-address-field':key,autocomplete:'off',oninput:event=>{draft[key]=event.target.value; changed?.();}}))));
  }
  function addressText(address) {
    return address ? Object.keys(addressFields).map(key => address[key]).filter(Boolean).join(', ') : '';
  }
  function preflightSummary(result, admin) {
    if (!result) return null;
    return el('section',{class:'box-billing-summary','aria-label':'Billing address'},
      el('strong',{},'Billing address'),el('span',{},billingSources[result.billingSource]),
      admin && result.billingSource!=='delivery' && addressText(result.billingDraft) ? el('small',{},addressText(result.billingDraft)) : null);
  }

  function mount(host,{row,shipping,admin,recipient,request,pdfUrl,current,changed,exit,onDone,boxNumber,dispatchOther,dispatchManual,denied}) {
    let plan = null, weights = [], typed = [], contents = [], goodsValues = [], editing = false, busy = false, error = '', note = '';
    let selected = null, review = null, posted = null, billing = null, addressOpen = false;
    let needsRead = false, pendingLabel = '', recovery = null, confirmAt = 0;
    const replacing = {};
    host.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
    });
    const destination = {...recipient};
    const live = () => host.isConnected && current();
    const focus = selector => {
      const target = host.querySelector(selector);
      if (!target) return;
      target.focus({preventScroll:true});
      target.scrollIntoView({block:'nearest',inline:'nearest'});
    };
    function clearReview() { review = null; posted = null; confirmAt = 0; recovery = null; }
    function checkedPlan(value) {
      if (!value || value.orderVersion !== row.version || !Array.isArray(value.boxes) ||
          value.boxes.length > maxBoxes || value.boxes.some((box,i) => box.number !== i+1 ||
            !Number.isInteger(box.weightGrams) || box.weightGrams < 1 || box.weightGrams > maxWeight) ||
          value.boxes.length && (value.boxes.length < 2 || typeof value.planVersion !== 'string' || !value.planVersion)) {
        throw new Error('The box plan changed or could not be verified. Reopen the order to review its current details.');
      }
      return value;
    }
    const packingLines = () => Array.isArray(plan?.packingLines) ? plan.packingLines : row.lines || [];
    function resetEdits() {
      const lines = packingLines();
      weights = plan.boxes.length ? plan.boxes.map(box=>String(box.weightGrams)) :
        Array(Math.max(2,Math.min(maxBoxes,Math.ceil(row.grams/maxWeight)))).fill('');
      contents = weights.map((_,i) => lines.map((line,j)=>String(plan.boxes[i]?.contents?.[j] ?? 0)));
      goodsValues = weights.map((_,i) => Number.isSafeInteger(plan.boxes[i]?.goodsPence) ? (plan.boxes[i].goodsPence/100).toFixed(2) : '');
      // A saved plan keeps its weighed figures; a new plan is filled in from the bags in each box.
      typed = weights.map(w => w !== '');
    }
    // Estimated sealed weight of box i from its bags (the owner's packing figures), or '' while it's empty.
    const estimateFor = i => SCWholesalePreparation.boxEstimate(packingLines(), contents[i]);
    // Boxes nobody has typed a weight for follow their bags.
    function fillEstimates() {
      weights.forEach((_,i) => { if (!typed[i]) { const e = estimateFor(i); weights[i] = e ? String(e) : ''; } });
    }
    async function load() {
      plan = checkedPlan(await request('GET','/boxes'));
      if (!live()) return;
      needsRead = false;
      editing = !plan.boxes.length && plan.canChangePlan;
      resetEdits();
      changed?.(plan);
    }
    async function run(action, focusAfter, pending = 'Updating box details…') {
      if (!live() || busy) return;
      busy = true; pendingLabel=pending; error = ''; note = ''; draw();
      try { await action(); }
      catch (err) { if (live()) error = err.message || 'The request could not be completed.'; }
      finally {
        if (live()) {
          busy = false; pendingLabel=''; draw();
          if (error) focus('[data-box-error]');
          else if (focusAfter) focus(focusAfter);
        }
      }
    }
    function editor() {
      const lines = packingLines();
      const total = el('p',{class:'box-packed-total'});
      const lineLabels = lines.map(line => [line.title,line.packLabel,line.grindLabel].filter(Boolean).join(' · '));
      const remaining = lines.map(() => el('strong',{}));
      const leftOf = j => lines[j].quantity - contents.reduce((n,box)=>n + Number(box[j] || 0),0);
      const restButtons = [];
      // Puts every bag not yet in a box into box i, so the last box needs no counting.
      const addRest = i => {
        lines.forEach((_,j) => { const left = leftOf(j); if (left>0) contents[i][j] = String(Number(contents[i][j] || 0) + left); });
        fillEstimates(); draw(); focus('[data-box-weight="'+(i+1)+'"]');
      };
      const weightInputs = [], weightNotes = [];
      const updateNotes = () => weightNotes.forEach((note,i) => {
        const e = estimateFor(i), shown = Number(weights[i]);
        note.textContent = !e ? 'Fills in once bags are in this box.' :
          (typed[i] && shown !== e ? 'Estimate ' + grams(e) + '. ' : 'Estimated from its bags. ') +
          (e > maxWeight ? 'Over 30 kg: move some bags to another box.' : 'Weigh the sealed box and change it if it differs.');
        note.dataset.state = e > maxWeight ? 'over' : 'normal';
      });
      const allocationChanged = () => {
        fillEstimates();
        weightInputs.forEach((input,i) => { if (!typed[i] && input.value !== weights[i]) input.value = weights[i]; });
        updateTotal();
      };
      const updateTotal = () => {
        const sum = weights.reduce((acc,w)=>acc + (Number.isSafeInteger(Number(w)) ? Number(w) : 0),0);
        total.textContent = 'Packed total ' + grams(sum) + ' · Coffee ' + grams(row.grams);
        lines.forEach((line,j) => {
          const left = line.quantity - contents.reduce((n,box)=>n + Number(box[j] || 0),0);
          remaining[j].textContent = left===0?'All packed':left<0?Math.abs(left)+' too many':left+' to pack';
          remaining[j].dataset.state = left===0?'complete':left<0?'over':'open';
        });
        const open = lines.some((_,j)=>leftOf(j)>0);
        restButtons.forEach(b => { b.disabled = busy || !open; });
        updateNotes();
      };
      if (!admin && plan.manualGoodsValuesRequired) return el('p',{class:'box-check-issues',role:'status'},
        'Ask an admin to allocate the goods values and save the box plan. Once saved, you can review each box for postage.');
      const remove = i => {weights.splice(i,1);typed.splice(i,1);contents.splice(i,1);goodsValues.splice(i,1);draw();focus('[data-box-weight="'+Math.min(i+1,weights.length)+'"]');};
      const editorView = el('section',{class:'box-group box-plan-editor','aria-label':'Box weights'},el('h4',{},'Pack and weigh each box'),
        el('p',{class:'hint'},plan.bookAsConsignment ? 'Each sealed box can weigh up to 30 kg. Parcelforce books all the boxes as one consignment, with a label and tracking number for each box.'
          : 'Each sealed box can weigh up to 30 kg. Royal Mail books and charges postage separately for each box.'),
        weights.map((w,i) => el('section',{class:'box-card','aria-label':'Packing box '+(i+1)},
          el('div',{class:'box-card-head'},el('h4',{},'Box '+(i+1)),
            weights.length>2 ? button('Remove box '+(i+1),()=>remove(i),false,busy) : null),
          lines.map((line,j)=>el('label',{class:'box-line-qty'},el('span',{},lineLabels[j]),
            el('input',{type:'number',inputmode:'numeric',step:1,min:0,max:line.quantity,value:contents[i][j],
              'data-box-allocation':(i+1)+':'+j,'aria-label':'Box '+(i+1)+' · '+lineLabels[j]+' quantity',
              disabled:busy,oninput:event=>{contents[i][j]=event.target.value;allocationChanged();}}))),
          restButtons[i] = el('button',{type:'button',class:'btn soft box-add-rest','data-box-rest':i+1,
            'aria-label':'Put the remaining bags in box '+(i+1),onclick:()=>addRest(i)},'Put the remaining bags in this box'),
          el('div',{class:'box-weight'},el('label',{class:'field'},el('span',{},'Box '+(i+1)+' packed weight (g)'),
            weightInputs[i] = el('input',{type:'number',inputmode:'numeric',step:1,min:1,max:maxWeight,value:w,required:true,
              'data-box-weight':i+1,'aria-describedby':'box-weight-note-'+(i+1),disabled:busy,
              // Typing a weight keeps it; clearing the box goes back to the estimate.
              oninput:event=>{weights[i]=event.target.value;typed[i]=event.target.value.trim()!=='';updateTotal();},
              onchange:event=>{if(!typed[i]){fillEstimates();event.target.value=weights[i];updateTotal();}}})),
            weightNotes[i] = el('small',{class:'hint box-weight-note',id:'box-weight-note-'+(i+1),'data-box-weight-note':i+1})),
          admin && plan.manualGoodsValuesRequired ? el('label',{class:'field'},el('span',{},'Box '+(i+1)+' goods value (£)'),
            el('input',{type:'number',inputmode:'decimal',min:0,step:'.01',value:goodsValues[i],required:true,
              disabled:busy,oninput:event=>{goodsValues[i]=event.target.value;}})) : null)),
        el('section',{class:'box-allocation-summary','aria-label':'Packing check'},el('h4',{},'Packing check'),
          el('dl',{},lines.map((_,j)=>el('div',{},el('dt',{},lineLabels[j]),el('dd',{},remaining[j])))),total),
        admin && plan.manualGoodsValuesRequired && Number.isSafeInteger(plan.orderGoodsPence) ?
          el('p',{class:'hint'},'Allocate the recorded goods total of £'+(plan.orderGoodsPence/100).toFixed(2)+' across these boxes.') : null,
        el('div',{class:'box-actions'},
          weights.length<maxBoxes ? button('Add box',()=>{weights.push('');typed.push(false);contents.push(lines.map(()=>'0'));goodsValues.push('');draw();focus('[data-box-weight="'+weights.length+'"]');},false,busy) : null,
          button('Save box plan',savePlan,true,busy),
          plan.boxes.length ? button('Cancel edits',()=>{resetEdits();editing=false;draw();focus('[data-box-edit-weights]');},false,busy) : null));
      updateTotal();
      return editorView;
    }
    function savePlan() {
      const inputs = host.querySelectorAll('input[type=number]');
      for (const input of inputs) if (!input.reportValidity()) return;
      const lines=packingLines(), quantities=contents.map(box=>box.map(Number));
      const fieldIssue = (message,selector) => {error=message;draw();focus(selector);};
      for (let j=0;j<lines.length;j++) {
        if (quantities.reduce((n,box)=>n+box[j],0)!==lines[j].quantity)
          return fieldIssue('Allocate all '+lines[j].quantity+' bags of '+lines[j].title+' across the boxes.','[data-box-allocation="1:'+j+'"]');
      }
      for (let i=0;i<quantities.length;i++) {
        if (!quantities[i].some(n=>n>0)) return fieldIssue('Add at least one item to box '+(i+1)+'.','[data-box-allocation="'+(i+1)+':0"]');
        const coffee=quantities[i].reduce((n,qty,j)=>n+qty*lines[j].grams,0);
        if (coffee>Number(weights[i])) return fieldIssue('Box '+(i+1)+' must weigh at least '+grams(coffee)+' for its contents.','[data-box-weight="'+(i+1)+'"]');
      }
      const money=admin && plan.manualGoodsValuesRequired ? goodsValues.map(value=>Math.round(Number(value)*100)) : null;
      if (money && money.reduce((n,v)=>n+v,0)!==plan.orderGoodsPence)
        return fieldIssue('The box values must add up to the order goods total.','[data-box-error]');
      run(async () => {
        needsRead = true;
        await request('PUT','/boxes',{ifVersion:row.version,planVersion:plan.planVersion,weights:weights.map(Number),contents:quantities,...(money ? {goodsPence:money} : {})});
        await load();note=plan.consignment?'Box plan saved. Review all the boxes together before requesting their labels.':'Box plan saved. Review each box before requesting its label.';
      },'[data-box-number="1"]');
    }
    // The whole plan booked as one Parcelforce consignment goes to boxes/all; a box booked on its own to boxes/<n>.
    const boxPath = box => '/boxes/' + (box.all ? 'all' : box.number);
    function bookingBody(box) {
      return {ifVersion:row.version,planVersion:plan.planVersion,bookingVersion:plan.bookingVersion,bookingService:plan.bookingService,
        weightGrams:box.weightGrams,...(admin?{recipient:{...destination}}:{}),...(admin && billing ? {billing:{...billing}}: {})};
    }
    function checkBox(box) {
      selected=box.number; clearReview();addressOpen=false;
      const body=bookingBody(box);
      run(async()=>{
        review=checkReview(await request('POST',boxPath(box)+'/preflight',body));
        if (review.ready) {
          posted={...body,billingRevision:review.billingRevision};
          confirmAt=performance.now()+440;
          setTimeout(()=>{if(live() && posted && !busy)host.querySelector('[data-buy-box]')?.removeAttribute('disabled');},460);
        }
        else if (admin && review.issues.some(issue=>issue.field.startsWith('billing.'))) {
          billing={...(billing || review.billingDraft || destination)};
        }
      },'[data-box-review]','Checking booking details…');
    }
    function buy(box) {
      if (!review?.ready || !posted || selected !== box.number || performance.now()<confirmAt) return;
      const payload=posted;clearReview();selected=null;
      run(async()=>{
        needsRead=true;
        try { await request('POST',boxPath(box)+'/book',payload); }
        finally { await load(); }
      },'[data-box-number="'+box.number+'"]');
    }
    async function download(box) {
      const response=await fetch(pdfUrl(boxPath(box)+'/label'),{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(30000)});
      if (!response.ok) {
        const issue=await response.json().catch(()=>({}));
        if (live() && response.status===403 && issue.code!=='account_on_hold') denied?.();
        throw new Error(issue.message || 'This label could not be downloaded.');
      }
      const pdf=await response.blob();
      if (pdf.type.split(';')[0]!=='application/pdf'||!pdf.size||pdf.size>10*1024*1024||await pdf.slice(0,5).text()!=='%PDF-') {
        throw new Error('The carrier did not return a valid label PDF.');
      }
      if (!live()) return;
      const url=URL.createObjectURL(pdf);
      const link=el('a',{href:url,download:'Royal-Mail-'+row.id+(box.all?'-All-boxes':'-Box-'+box.number)+'.pdf'});
      document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
      await load();note=box.all?'Labels downloaded for all '+box.count+' boxes.':'Label downloaded for box '+box.number+'.';
    }
    function openRecovery(box) {
      clearReview();selected=null;
      run(async()=>{
        const detail=await request('GET',boxPath(box));
        if (!detail || detail.orderVersion !== row.version) throw new Error('The order changed. Reopen it before reviewing postage.');
        if (detail.canLinkOrder && typeof detail.linkOperation==='string') recovery={number:box.number,mode:'link',
          operation:detail.linkOperation,replacement:detail.shipment?.replacementConnectionRequired === true};
        else if (detail.shipment?.orderId && detail.shipment.reviewRequired && !detail.shipment.orderChanged) recovery={number:box.number,mode:'verify'};
        else throw new Error('There is no booking available to link or verify. Check its current status.');
      },'[data-box-recovery]','Checking the saved booking…');
    }
    function recoveryForm(box) {
      const link=recovery.mode==='link';
      const item=box.all?'this consignment':'box '+box.number;
      const numbers=Array.from({length:!link && box.all ? plan.boxes.length : 1},()=>el('input',{
        type:'text',inputmode:link?'numeric':'text',maxlength:link?16:40,autocomplete:'off',disabled:busy,
      }));
      const checked=el('input',{type:'checkbox',disabled:busy});
      const replacement=link && recovery.replacement ? el('input',{type:'checkbox',disabled:busy}) : null;
      const submit=()=>{
        const orderNumber=numbers[0].value.trim();
        const trackingNumbers=link?[]:numbers.map(field=>SCWholesalePreparation.royalMailTrackingNumber(field.value.trim()));
        const valid=link ? /^[1-9][0-9]{0,15}$/.test(orderNumber) && Number.isSafeInteger(Number(orderNumber)) :
          trackingNumbers.every(Boolean) && new Set(trackingNumbers).size === trackingNumbers.length;
        let invalidInput;
        if (!valid) {
          error=box.all && !link ? 'Enter a different valid tracking number for every box.' : 'Check the number entered for '+item+'.';
          invalidInput=numbers[trackingNumbers.findIndex(number=>!number)] ?? numbers[0];
        } else if (!checked.checked) {
          error='Confirm you checked the reference, recipient and packed weight for '+item+'.';
          invalidInput=checked;
        } else if (replacement && !replacement.checked) {
          error='Confirm that the replacement connection opens the original Click & Drop account and the parcel details match.';
          invalidInput=replacement;
        }
        if (invalidInput) {
          host.querySelector('[data-box-recovery-error]').textContent=error;
          invalidInput.focus();
          return;
        }
        const input = link ? {operation:recovery.operation,orderNumber,bookingVersion:plan.bookingVersion,
          ...(replacement ? {confirmReplacementConnection:true} : {})} :
          box.all ? {trackingNumbers,confirmed:true,bookingVersion:plan.bookingVersion} : {trackingNumber:trackingNumbers[0],confirmed:true};
        run(async()=>{
          needsRead=true;
          try {await request('POST',boxPath(box)+(link?'/link-order':'/verify'),{...input,ifVersion:row.version,planVersion:plan.planVersion});}
          finally {recovery=null;await load();}
        },'[data-box-number="'+box.number+'"]');
      };
      return el('section',{class:'box-review',tabindex:'-1','data-box-recovery':''},
        el('h4',{},link?'Link an existing booking':box.all?'Verify the consignment labels':'Verify the existing label'),
        el('p',{},box.all?'Compare the reference, recipient and packed weight of each box in Click & Drop.':'Compare the reference, recipient and packed weight for this box in Click & Drop.'),el('code',{},box.reference),
        el('a',{class:'btn soft',href:'https://business.parcel.royalmail.com/',target:'_blank',rel:'noopener noreferrer'},'Open Click & Drop'),
        numbers.map((input,i)=>el('label',{class:'field'},el('span',{},link?'Royal Mail order number':box.all?'Tracking number on box '+(i+1):'Tracking number on the checked label'),input)),
        el('label',{},checked,' I checked that this booking belongs to '+item+'.'),
        replacement ? el('p',{class:'hint'},'In Click & Drop, compare the recipient, delivery address and '+(box.all?'packed weight of each box':'packed weight')+' with the saved request.') : null,
        replacement ? el('label',{},replacement,' I verified that the replacement key opens the original Click & Drop account and that the parcel details and any named shipping account match.') : null,
        el('p',{class:'err',role:'alert','data-box-recovery-error':''}),
        el('div',{class:'box-actions'},button(link?'Check and link booking':box.all?'Verify labels':'Verify label',submit,true,busy),
          button('Cancel',()=>{
            recovery=null;draw();focus('[data-box-number="'+box.number+'"] [data-box-recover]');
          },false,busy)));
    }
    // The first step towards labels (the owner's wording, 10 Dec 2026: staff look for "Confirm").
    const confirmLabel = box => box.all ? 'Confirm all '+box.count+' boxes' : 'Confirm box '+box.number;
    const consignmentBox = () => plan.consignment ? {...plan.consignment, all:true, number:'all', count:plan.consignment.boxCount,
      weights:plan.boxes.map(b=>b.weightGrams)} : null;
    function inspect(box) {
      const s=box.shipment;
      const states={booking:'Request sent',review:'Booking unconfirmed',failed:'Booking needs attention',created:'Booked · label pending',labelled:'Label ready',dispatched:'Dispatched'};
      const scan=box.all?null:plan.scanDispatch?.parcels?.find(parcel=>parcel.number===box.number);
      const scanLabels={received:'Received by Royal Mail',awaiting:'Awaiting Royal Mail scan',overdue:'First scan overdue',unavailable:'Tracking needs attention',review:'Needs review'};
      const bookingLabel=s?.orderChanged||s?.reviewRequired?'Needs review':s?.labelDownloadedAt?'Label downloaded':states[s?.state] || 'Awaiting label';
      const label=({'returned':'Returned to sender','delivery_review':'Delivered · Review dispatch','exception':'Delivery needs attention'})[scan?.issue] || (scan?.delivered?'Delivered':scanLabels[scan?.state] || bookingLabel);
      const heading=box.all?'All '+box.count+' boxes · one Parcelforce consignment':'Box '+box.number+' of '+plan.boxes.length;
      const what=box.all?'all '+box.count+' boxes':'box '+box.number;
      const reviewing=selected===box.number&&!!review;
      const recovering=recovery?.number===box.number;
      const buyButton=reviewing&&posted ? button(box.all?'Request labels for all '+box.count+' boxes':'Request label for box '+box.number,()=>buy(box),true,busy||performance.now()<confirmAt) : null;
      buyButton?.setAttribute('data-buy-box','');
      const tracking=!box.all && (!s?.reviewRequired&&!s?.orderChanged) && SCWholesalePreparation.royalMailTrackingUrl(s?.trackingNumber);
      const attention = !!scan?.issue || ['review','overdue','unavailable'].includes(scan?.state) || s?.orderChanged || s?.reviewRequired || ['review','failed'].includes(s?.state);
      return el('section',{class:'box-card','data-box-number':box.number,tabindex:'-1','aria-label':heading},
        el('div',{class:'box-card-head'},el('h4',{},heading),el('strong',{},grams(box.weightGrams))),
        box.inConsignment ? el('p',{class:'hint'},'Booked in the consignment with the other boxes.') : null,
        el('p',{class:'box-state'},el('strong',{'data-tone':attention?'attention':scan?.state==='received'?'received':'normal'},label),
          scan?.state==='received' && Number.isSafeInteger(scan.receivedAt)
          ? el('time',{datetime:new Date(scan.receivedAt).toISOString()},scanTime.format(scan.receivedAt)+' (UK)') : null),
        Array.isArray(box.contents) ? el('ul',{class:'box-content-list'},packingLines().flatMap((line,j)=>box.contents[j]>0 ?
          [el('li',{},box.contents[j]+' × '+[line.title,line.packLabel,line.grindLabel].filter(Boolean).join(' · '))] : [])) : null,
        s?.destination ? el('p',{class:'hint'},[s.destination.address,s.destination.postcode].filter(Boolean).join(', ')) : null,
        s?.requestProblem || s?.problem ? el('p',{class:'hint'},s.requestProblem || s.problem) : null,
        reviewing ? el('div',{class:'box-review',tabindex:'-1','data-box-review':''},el('h4',{},'Review '+what),
          el('dl',{class:'box-review-facts'},
            plan.bookingService ? el('div',{},el('dt',{},'Royal Mail service'),el('dd',{},plan.bookingService)) : null,
            el('div',{},el('dt',{},'Packed weight'),el('dd',{},box.all ? box.weights.map(grams).join(' + ')+' = '+grams(box.weightGrams) : grams(box.weightGrams))),
            addressText(destination) ? el('div',{},el('dt',{},'Destination'),el('dd',{},addressText(destination))) : null),
          posted ? el('p',{class:'hint'},box.all ? 'This requests one Parcelforce consignment for all '+box.count+' boxes, with a label and tracking number for each box.'
            : 'This requests and charges postage for this box only.') : null,
          preflightSummary(review,admin),issues(review,admin),
          admin && billing && !posted ? addressEditor('Billing address for this booking',billing) : null,
          admin && (!billing || posted) ? button('Edit billing address',()=>{billing={...(review.billingDraft || destination)};posted=null;draw();focus('[data-box-review] [data-address-field]');},false,busy) : null,
          el('div',{class:'box-actions'},posted ? buyButton :
            button('Recheck '+what,()=>checkBox(box),true,busy),
            admin && billing ? button('Use saved billing details',()=>{billing=null;checkBox(box);},false,busy) : null,
            button('Cancel review',()=>{selected=null;clearReview();draw();focus('[data-box-number="'+box.number+'"] [data-box-check]');},false,busy))) : null,
        recovering ? recoveryForm(box) : null,
        !reviewing && !recovering ? el('div',{class:'box-actions'},box.canCreate ? button(confirmLabel(box),()=>checkBox(box),true,busy,{'data-box-check':''}) : null,
          box.canDownloadLabel ? button(box.all?'Download labels for all '+box.count+' boxes':'Download label for box '+box.number,()=>run(()=>download(box),'[data-box-number="'+box.number+'"]'),!s?.labelDownloadedAt,busy) : null,
          s && !box.inConsignment ? button(box.all?'Check the consignment':'Check box '+box.number,()=>run(async()=>{
            await request('POST',boxPath(box)+'/refresh',{});await load();
          },'[data-box-number="'+box.number+'"]'),false,busy) : null,
          admin && !box.inConsignment && !plan.planChanged && !s?.orderChanged &&
          (box.canLinkOrder || s?.orderId && s.reviewRequired) ?
            button(box.canLinkOrder ? (box.all?'Link an existing consignment':'Link existing booking for box '+box.number) :
              (box.all?'Verify the consignment labels':'Verify label for box '+box.number),()=>openRecovery(box),false,busy,{'data-box-recover':''}) : null,
          tracking && s?.labelDownloadedAt && plan.trackingEnabled && !plan.planChanged ? button('Refresh tracking for box '+box.number,()=>run(async()=>{
            const result=await request('POST',boxPath(box)+'/refresh-tracking',{}); await load(); note=result.trackingWarning || '';
          },'[data-box-number="'+box.number+'"]'),false,busy) : null,
          tracking ? el('a',{class:'btn soft',href:tracking,target:'_blank',rel:'noopener noreferrer'},'Track box '+box.number) : null) : null);
    }
    function draw() {
      if (!live()) return;
      host.setAttribute('aria-busy',String(busy));
      const scan=SCWholesalePreparation.royalMailScanStage(plan?.scanDispatch);
      const canFinish = row.status === 'Ready' && onDone && SCWholesalePreparation.canFinishParcelPreparation(plan);
      const canManual = admin && row.status === 'Ready' && dispatchManual && SCWholesalePreparation.canManuallyDispatchBoxes(plan);
      host.replaceChildren(...SC.kids(el('div',{class:'box-header'},el('h3',{tabindex:'-1'},'Multiple boxes'),el('p',{},row.business || row.reference || row.id)),
        error ? el('p',{class:'box-check-issues',role:'alert',tabindex:'-1','data-box-error':''},error) : null,
        pendingLabel || note ? el('p',{class:'hint',role:'status'},pendingLabel || note) : null,
        needsRead || !plan ? (busy ? null : button('Reload box plan',()=>run(load),false,busy)) :
          editing ? editor() : el('div',{class:'box-list'},
            scan ? el('section',{class:'box-group',role:'status'},el('h4',{},scan.title),el('p',{class:'hint'},scan.detail),
              canFinish ? button('Done',onDone,true,busy) : null) : null,
            canManual ? el('details',{class:'box-group',...(plan.scanDispatch?.parcels?.some(parcel=>parcel.issue==='delivery_review') ? {open:true} : {})},el('summary',{},'All boxes gone but scans are incomplete?'),
              el('p',{class:'hint'},'Confirm after every box has left the Roastery. The dispatch email uses the tracking links saved for each box.'),
              button('Mark dispatched without a scan',dispatchManual,false,busy)) : null,
            plan.planChanged ? el('p',{class:'box-check-issues',role:'alert'},plan.canReplaceLabel ? 'The order changed. Replace the labels so they match the order.' : 'The order changed. Review the existing labels before dispatch.') : null,
            plan.canReplaceLabel && window.SCRoyalMailReplace ? el('div',{class:'box-group'},SCRoyalMailReplace.section(replacing,{can:true,busy,boxes:true,redraw:draw,
              send:body=>request('POST','/replace',{...body,ifVersion:plan.orderVersion}),
              done:()=>run(async()=>{needsRead=true;clearReview();selected=null;await load();
                note='Old labels cancelled in Click & Drop. Check the boxes, then request new labels.';},'h3')})) : null,
            admin && (plan.consignment?.canCreate || plan.boxes.some(b=>b.canCreate)) ? el('div',{class:'box-group'},
              button(addressOpen?'Done editing address':'Edit delivery address for postage',()=>{
                clearReview();selected=null;addressOpen=!addressOpen;draw();
                focus(addressOpen?'[data-address-field]':'[data-box-edit-address]');
              },false,busy,{'data-box-edit-address':'','aria-expanded':String(addressOpen)}),
              addressOpen ? addressEditor('Delivery address',destination) : null) : null,
            admin && plan.canDispatchWithOtherCourier && dispatchOther ? el('section',{class:'box-group'},
              el('h4',{},'Dispatch with a different courier'),el('p',{class:'hint'},'If these amended boxes went with another courier, review any existing Royal Mail postage and record the actual handover using that courier’s tracking link.'),
              button('Record another courier’s handover',dispatchOther,false,busy)) : null,
            plan.consignment ? inspect(consignmentBox()) : null,
            plan.boxes.map(inspect),
            // The same button again below the boxes, where staff often look for it (the owner's request, 10 Dec 2026).
            plan.consignment?.canCreate && selected !== 'all' && recovery?.number !== 'all' ? el('div',{class:'box-actions box-confirm-end'},
              button(confirmLabel(consignmentBox()),()=>checkBox(consignmentBox()),true,busy,{'data-box-check-end':''})) : null,
            plan.canChangePlan && plan.boxes.length ? el('div',{class:'box-actions'},
              button('Edit box weights',()=>{
                clearReview();editing=true;draw();focus('[data-box-weight="1"]');
              },false,busy,{'data-box-edit-weights':''}),
              button('Return to one parcel',()=>run(async()=>{
                needsRead=true;await request('PUT','/boxes',{ifVersion:row.version,planVersion:plan.planVersion,weights:[]});await load(); if(live()) await exit();
              }),false,busy)) : null,
            !plan.boxes.length ? el('p',{class:'hint'},'A box plan cannot be added to this order.') : null),
        button('Back to shipping',()=>{if(!busy)void exit();},false,busy)));
    }
    const targetBox = boxNumber === 'all' ? 'all' : Number(boxNumber);
    void run(load,targetBox ? '[data-box-number="'+targetBox+'"]' : 'h3');
  }
  window.SCWholesaleBoxes=Object.freeze({mount,checkReview,preflightSummary,issues,addressEditor});
})();
