// Read-only parcel evidence. The admin API resolves each history token against the current booking.
(() => {
  'use strict';

  const {el} = window.SC;
  const statusNames = {awaiting:'Awaiting Royal Mail', 'in-transit':'In transit', 'out-for-delivery':'Out for delivery', delivered:'Delivered', exception:'Delivery exception'};
  const checkProblems = {'reference-mismatch':'Tracking number did not match', 'different-page':'Tracking result unavailable', 'status-unreadable':'Tracking status unavailable', 'page-unavailable':'Tracking page unavailable'};
  const ukTime = new Intl.DateTimeFormat('en-GB', {timeZone:'Europe/London', day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
  const time = stamp => el('time',{datetime:new Date(stamp).toISOString()},ukTime.format(stamp));
  const detail = (label,value) => el('div',{},el('dt',{},label),el('dd',{},value));
  const button = (label,click,attributes={}) => el('button',{type:'button',class:'btn soft sm',onclick:click,...attributes},label);

  function checkResult(check) {
    if (check.lastResult === 'blocked') return 'Access blocked';
    if (check.lastResult === 'rate-limited') return 'Check rate limited';
    if (check.lastResult === 'unavailable') return checkProblems[check.failureReason] || 'Tracking result unavailable';
    if (check.returnedAt) return 'Returned to sender';
    return statusNames[check.status] || 'No confirmed status';
  }

  function mount(host,load) {
    let controller, cursor = null, query = '', disposed = false, busy = false;
    const historyRequests = new Set();
    const seen = new Set();
    const input = el('input',{type:'search',id:'rm-tracking-query',maxlength:'70',placeholder:'Full number',autocomplete:'off',spellcheck:'false'});
    const search = el('form',{class:'rt-search',role:'search','aria-label':'Search tracked parcels'},
      el('label',{for:input.id},'Order or tracking number'),el('div',{class:'rt-search-actions'},input,el('button',{class:'btn soft sm',type:'submit'},'Search')));
    const refresh = button('Refresh',()=>read(),{'aria-label':'Refresh tracked parcels'});
    const feedback = el('p',{class:'rt-feedback',role:'status'});
    const retry = button('Try again',()=>read(Boolean(cursor)),{hidden:true});
    const list = el('ul',{class:'rt-parcels','aria-label':'Tracked parcels'});
    const more = button('Load more parcels',()=>read(true),{hidden:true});
    host.replaceChildren(el('div',{class:'rt-toolbar'},search,refresh),el('div',{class:'rt-message'},feedback,retry),list,more);

    function history(parcel) {
      const summary = el('summary',{},'Check history');
      const note = el('p',{class:'hint'},'Past checks are available from when recording began.');
      const log = el('ol',{class:'rt-checks','aria-label':'Recorded checks'});
      const message = el('p',{class:'hint',role:'status'});
      const moreHistory = button('More checks',()=>readHistory(),{hidden:true});
      const retryHistory = button('Try again',()=>readHistory(),{hidden:true});
      const disclosure = el('details',{class:'rt-history'},summary,note,log,message,moreHistory,retryHistory);
      let next = null, loaded = false, request;
      async function readHistory() {
        if (request || !disclosure.open) return;
        const current = request = new AbortController();
        historyRequests.add(current);
        message.textContent='Loading checks…'; retryHistory.hidden=true; moreHistory.hidden=true;
        const params = new URLSearchParams({shipmentId:parcel.shipmentId,bookingToken:parcel.bookingToken,limit:'15'});
        if (next) params.set('cursor',next);
        try {
          const result = await load(params,current.signal);
          if (current.signal.aborted || !disclosure.isConnected) return;
          for (const check of result.checks) {
            const outcome = el('span',{},checkResult(check));
            if (check.customerName && check.customerName!==parcel.customerName) outcome.append(el('small',{class:'rt-history-customer'},check.customerName));
            log.append(el('li',{},time(check.checkedAt),outcome));
          }
          next = result.nextCursor; loaded = true; moreHistory.hidden=!next;
          message.textContent=log.childElementCount ? '' : 'No checks recorded for this booking yet.';
        } catch (error) {
          if (current.signal.aborted || !disclosure.isConnected) return;
          if (error.status===409) {
            log.replaceChildren(); next=null; loaded=false;
            message.textContent='This booking changed. Refresh tracked parcels to see its current record.';
          } else {
            message.textContent='Could not load check history.'; retryHistory.hidden=false;
          }
        } finally {
          historyRequests.delete(current);
          if (request===current) request=null;
        }
      }
      disclosure.ontoggle=()=>{
        if (disclosure.open && !loaded) void readHistory();
      };
      return disclosure;
    }

    function parcelRow(parcel) {
      const issue = parcel.lastResult && parcel.lastResult !== 'observed';
      const status = parcel.returnedAt ? 'Returned to sender' : statusNames[parcel.status];
      const title = status || (parcel.checkedAt ? 'No confirmed status' : 'Awaiting first check');
      const tone = parcel.returnedAt || parcel.status==='exception' ? 'warn' : parcel.status==='delivered' ? 'ok' : '';
      const meta = el('dl',{class:'rt-metadata'},detail('Tracking number',el('code',{},parcel.trackingNumber)));
      if (parcel.boxNumber != null) meta.append(detail('Parcel','Box '+parcel.boxNumber+(parcel.boxCount ? ' of '+parcel.boxCount : '')));
      const lastCheck = el('dd',{},parcel.checkedAt ? time(parcel.checkedAt) : 'Awaiting first check');
      if (issue) lastCheck.append(el('span',{class:'rt-check-problem'},checkResult(parcel)));
      meta.append(el('div',{},el('dt',{},'Last checked'),lastCheck));
      if (issue && parcel.observedAt) {
        const lastMatch = parcel.returnedAt===parcel.observedAt ? 'Returned to sender' : statusNames[parcel.status];
        if (lastMatch) meta.append(detail('Latest update',el('span',{},lastMatch,' · ',time(parcel.observedAt))));
      }
      if (!parcel.checkedAt && parcel.labelledAt) meta.append(detail('Label downloaded',time(parcel.labelledAt)));
      return el('li',{'data-parcel-row':parcel.shipmentId,class:'group glass rt-parcel'},
        el('div',{class:'rt-parcel-head'},el('strong',{},parcel.customerName || 'Wholesale customer'),
          el('span',{class:'pill '+tone},title),el('span',{class:'rt-order-ref'},parcel.orderId)),meta,history(parcel));
    }

    async function read(append=false) {
      if (disposed || append && (busy || !cursor)) return;
      controller?.abort();
      if (!append) {
        for (const active of historyRequests) active.abort();
        cursor=null; seen.clear(); list.replaceChildren();
      }
      const request = controller = new AbortController();
      busy=true; list.setAttribute('aria-busy','true'); retry.hidden=true; more.hidden=true;
      feedback.setAttribute('role','status');
      feedback.textContent=append ? 'Loading more parcels…' : 'Loading tracked parcels…';
      const params = new URLSearchParams({limit:'30'});
      if (query) params.set('q',query);
      if (append) params.set('cursor',cursor);
      try {
        const result = await load(params,request.signal);
        if (disposed || request!==controller) return;
        for (const parcel of result.parcels) {
          if (seen.has(parcel.shipmentId)) continue;
          list.append(parcelRow(parcel)); seen.add(parcel.shipmentId);
        }
        cursor=result.nextCursor; more.hidden=!cursor;
        feedback.textContent = seen.size ? seen.size+(seen.size===1?' parcel':' parcels')+(cursor?' shown':'') :
          !result.connected ? 'Connect the Click & Drop account in Shipping settings to view its parcels.' :
          query ? 'No parcels match that order or tracking number.' : 'No tracked parcels in the last 90 days.';
      } catch (error) {
        if (disposed || request!==controller) return;
        feedback.setAttribute('role','alert');
        if (error.status===403) { list.replaceChildren(); seen.clear(); cursor=null; }
        feedback.textContent=error.status===403 ? 'Admin access is required to view tracked parcels.' : error.status===400 && query ? 'Enter the complete wholesale order or tracking number.' : 'Could not load tracked parcels.';
        retry.hidden=error.status===400 && !!query;
      } finally {
        if (!disposed && request===controller) {busy=false; list.setAttribute('aria-busy','false');}
      }
    }
    search.onsubmit=event=>{event.preventDefault(); query=input.value.trim(); void read();};
    input.onsearch=()=>{if(!input.value && query){query=''; void read();}};
    void read();
    return {destroy(){
      disposed=true; controller?.abort();
      for (const request of historyRequests) request.abort();
      host.replaceChildren();
    }};
  }
  window.SCTrackedParcels=Object.freeze({mount});
})();
