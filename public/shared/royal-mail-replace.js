// Replace label (src/royalMailReplace.ts): cancels an order's Royal Mail labels in Click & Drop so new ones can be made
// for the order as it is now. Shared by the staff orders page, Admin's shipping sheet and the multi-box packing desk.
(() => {
  'use strict';
  const {el} = SC;
  // state: kept by the caller between redraws ({open, reason, confirmed, error, sending}).
  // send(body): posts to …/shipping/replace and resolves with its result. done(result): after a successful replacement.
  function section(state, {can, busy, boxes, send, redraw, done}) {
    if (!can) { state.open = false; return null; }
    const what = boxes ? 'labels' : 'label';
    if (!state.open) {
      return el('button',{type:'button',class:'btn soft','data-royal-mail-action':'replace',disabled:!!busy || !!state.sending,
        onclick:()=>{ Object.assign(state,{open:true,reason:'',confirmed:false,error:''}); redraw(); setTimeout(()=>document.querySelector('[data-replace-reason]')?.focus(),0); }},
        boxes ? 'Replace labels' : 'Replace label');
    }
    const sending = !!state.sending;
    const reason = el('input',{type:'text',maxlength:300,autocomplete:'off',value:state.reason || '',disabled:sending,'data-replace-reason':'',
      placeholder:'For example, the customer added two bags',oninput:event=>{state.reason=event.target.value;}});
    const confirmed = el('input',{type:'checkbox',checked:!!state.confirmed,disabled:sending,'data-replace-confirm':'',
      onchange:event=>{state.confirmed=event.target.checked;}});
    const submit = async () => {
      if (sending) return;
      const why = (state.reason || '').trim();
      state.error = !why ? 'Say briefly why the '+what+(boxes?' are':' is')+' being replaced.' :
        !state.confirmed ? 'Tick to confirm the old '+what+(boxes?' are':' is')+' off the '+(boxes?'boxes':'box')+'.' : '';
      if (state.error) { redraw(); return; }
      state.sending = true; redraw();
      try {
        const result = await send({confirmRemoved:true, reason:why});
        Object.assign(state,{open:false,reason:'',confirmed:false,error:'',sending:false});
        done?.(result);
      } catch (error) {
        state.sending = false;
        state.error = error?.message || 'The '+what+' could not be replaced. Check your connection and try again.';
        redraw();
      }
    };
    return el('section',{class:'royal-mail-replace',role:'group','aria-label':'Replace the Royal Mail '+what,'data-royal-mail-replace':''},
      el('h4',{},boxes ? 'Replace the Royal Mail labels' : 'Replace the Royal Mail label'),
      el('p',{},'This cancels the old '+what+' in Click & Drop so you can request '+(boxes?'new ones':'a new one')+' for the order as it is now. '+
        'Royal Mail charges for a cancelled label if it\'s scanned later, so take it off the '+(boxes?'boxes':'box')+' and throw it away.'),
      el('label',{class:'field'},el('span',{},'Why it\'s being replaced'),reason),
      el('label',{class:'royal-mail-replace-confirm'},confirmed,' The old '+what+(boxes?' are':' is')+' off the '+(boxes?'boxes':'box')+' and '+(boxes?'haven\'t':'hasn\'t')+' been handed to Royal Mail.'),
      state.error ? el('p',{class:'edit-error',role:'alert'},state.error) : null,
      el('div',{class:'royal-mail-actions'},
        el('button',{type:'button',class:'btn danger','data-royal-mail-action':'replace-confirm',disabled:sending,onclick:submit},
          sending ? 'Cancelling in Click & Drop…' : 'Cancel old '+what+' and replace'),
        el('button',{type:'button',class:'btn soft',disabled:sending,onclick:()=>{Object.assign(state,{open:false,error:''});redraw();}},'Keep '+(boxes?'these labels':'this label'))));
  }
  window.SCRoyalMailReplace = Object.freeze({section});
})();
