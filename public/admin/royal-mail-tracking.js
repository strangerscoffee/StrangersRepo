// Read-only parcel evidence. The admin API resolves each history token against the current booking.
(() => {
  'use strict';

  const {el} = window.SC;
  const refreshInterval = 60_000;
  const statusNames = {awaiting:'Awaiting Royal Mail', 'in-transit':'In transit', 'out-for-delivery':'Out for delivery', delivered:'Delivered', exception:'Delivery exception'};
  const checkProblems = {'reference-mismatch':'Tracking number did not match', 'different-page':'Tracking result unavailable', 'status-unreadable':'Tracking status unavailable', 'page-unavailable':'Tracking page unavailable'};
  const sourceNames = new Map([['browser','Cloudflare Browser Run'],['carrier','Royal Mail']]);
  const sourceNotRecorded = 'Source not recorded';
  const pauseReasons = new Map([
    ['browser-rate-limited','Cloudflare Browser Run limited the check rate.'],
    ['carrier-rate-limited','Royal Mail limited the check rate.'],
    ['browser-blocked','Cloudflare Browser Run blocked a check.'],
    ['carrier-blocked','Royal Mail blocked a check.'],
    ['unknown-rate-limited','A check was rate limited. Source not recorded.'],
    ['unknown-blocked','A check was blocked. Source not recorded.'],
  ]);
  const ukTime = new Intl.DateTimeFormat('en-GB', {timeZone:'Europe/London', day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
  const time = stamp => el('time',{datetime:new Date(stamp).toISOString()},ukTime.format(stamp));
  const detail = (label,value) => el('div',{},el('dt',{},label),el('dd',{},value));
  const button = (label,click,attributes={}) => el('button',{type:'button',class:'btn soft sm',onclick:click,...attributes},label);
  const restricted = check => check.lastResult === 'blocked' || check.lastResult === 'rate-limited';

  function checkResult(check, includeLimitSource = false) {
    const service = sourceNames.get(check.failureSource);
    if (check.lastResult === 'blocked') return includeLimitSource && service ? service + ' blocked the check' : 'Tracking check blocked';
    if (check.lastResult === 'rate-limited') return includeLimitSource && service ? service + ' rate limit' : 'Tracking check rate limited';
    if (check.lastResult === 'unavailable') {
      if (service && check.failureReason === 'page-unavailable') return service + ' tracking unavailable';
      return checkProblems[check.failureReason] || 'Tracking result unavailable';
    }
    if (check.returnedAt) return 'Returned to sender';
    return statusNames[check.status] || 'No confirmed status';
  }

  function mount(host,load) {
    let controller, background, timer, cursor = null, scope = null, query = '', disposed = false;
    let pages = 0, retryMode = 'search', monitorKey, refreshOnFocus = false;
    const rows = new Map();
    const input = el('input',{type:'search',id:'rm-tracking-query',maxlength:'70',placeholder:'Full number',autocomplete:'off',spellcheck:'false'});
    const refresh = button('Reload',()=>read('reload'),{'aria-label':'Reload saved tracking results'});
    const search = el('form',{class:'rt-search',role:'search','aria-label':'Search tracked parcels'},
      el('label',{for:input.id},'Order or tracking number'),
      el('div',{class:'rt-search-actions'},input,el('button',{class:'btn soft sm',type:'submit'},'Search'),refresh));
    const monitorNotice = el('div',{class:'rt-monitor',role:'status',hidden:true});
    const feedback = el('p',{class:'rt-feedback',role:'status'});
    const retry = button('Try again',()=>read(retryMode),{hidden:true});
    const list = el('ul',{class:'rt-parcels','aria-label':'Tracked parcels'});
    const more = button('Load more parcels',()=>read('more'),{hidden:true});
    host.replaceChildren(el('div',{class:'rt-toolbar'},search),monitorNotice,el('div',{class:'rt-message'},feedback,retry),list,more);

    function showMonitor(monitor) {
      const key = JSON.stringify(monitor);
      if (key === monitorKey) return;
      monitorKey = key;
      if (!monitor || (monitor.enabled && !monitor.pauseUntil)) {
        monitorNotice.hidden = true;
        monitorNotice.replaceChildren();
        return;
      }
      if (!monitor.enabled) {
        monitorNotice.dataset.tone = '';
        monitorNotice.replaceChildren(el('strong',{},'Automatic tracking is off'),el('p',{},'Saved checks are available below.'));
      } else {
        monitorNotice.dataset.tone = 'warn';
        const description = el('p',{},pauseReasons.get(monitor.pauseReason) || 'Recent tracking checks failed.');
        if (Number.isFinite(new Date(monitor.pauseUntil).getTime())) {
          description.append(' Scheduled checks can resume from ',time(monitor.pauseUntil),'.');
        }
        monitorNotice.replaceChildren(el('strong',{},'Automatic tracking paused'),description);
      }
      monitorNotice.hidden = false;
    }

    function history(parcel) {
      const summary = el('summary',{},'Check history');
      const note = el('p',{class:'hint'},'Past checks are available from when recording began.');
      const log = el('ol',{class:'rt-checks','aria-label':'Recorded checks'});
      const message = el('p',{class:'hint',role:'status'});
      const moreHistory = button('More checks',()=>readHistory('more'),{hidden:true});
      const retryHistory = button('Try again',()=>readHistory(retryMode),{hidden:true});
      const disclosure = el('details',{class:'rt-history'},summary,note,log,message,moreHistory,retryHistory);
      let next = null, loaded = false, request, retryMode, refreshedAt;
      async function readHistory(mode) {
        if (request || !disclosure.open) return;
        const more = mode === 'more';
        const quiet = mode === 'refresh';
        const checkAt = parcel.checkedAt;
        const current = request = new AbortController();
        if (!quiet) message.textContent='Loading checks…';
        retryHistory.hidden=true;
        const params = new URLSearchParams({shipmentId:parcel.shipmentId,bookingToken:parcel.bookingToken,limit:'15'});
        if (more && next) params.set('cursor',next);
        try {
          const result = await load(params,current.signal);
          if (current.signal.aborted || !disclosure.isConnected) return;
          const latest = Number(log.firstElementChild?.dataset.checkedAt ?? 0);
          // If the new page overlaps the existing log, keep older loaded checks and their cursor.
          const overlap = loaded && latest && (result.checks.some(check => check.checkedAt <= latest) || !result.nextCursor);
          if (!more && !overlap) log.replaceChildren();
          const items = [];
          for (const check of result.checks) {
            if (!more && overlap && check.checkedAt <= latest) continue;
            const outcome = el('span',{},checkResult(check,true));
            if (restricted(check) && !sourceNames.has(check.failureSource)) outcome.append(el('small',{class:'rt-check-detail'},sourceNotRecorded));
            if (check.customerName && check.customerName!==parcel.customerName) outcome.append(el('small',{class:'rt-check-detail'},check.customerName));
            items.push(el('li',{'data-checked-at':check.checkedAt},time(check.checkedAt),outcome));
          }
          if (more) log.append(...items);
          else log.prepend(...items);
          if (more || !overlap) next = result.nextCursor;
          if (!more) refreshedAt = checkAt;
          loaded = true; moreHistory.hidden=!next;
          message.textContent=log.childElementCount ? '' : 'No checks recorded for this booking yet.';
        } catch (error) {
          if (current.signal.aborted || !disclosure.isConnected) return;
          if (error.status===409) {
            log.replaceChildren(); next=null; loaded=false; moreHistory.hidden=true;
            message.textContent='This booking changed. Refresh tracked parcels to see its current record.';
          } else {
            retryMode = mode;
            message.textContent='Could not load check history.'; retryHistory.hidden=false;
          }
        } finally {
          if (request===current) request=null;
          if (!current.signal.aborted && parcel.checkedAt !== checkAt) update(parcel);
        }
      }
      function update(current) {
        parcel = current;
        if (!disclosure.open) return;
        if (!loaded) void readHistory('first');
        else if (refreshedAt !== parcel.checkedAt) void readHistory('refresh');
      }
      disclosure.ontoggle = () => update(parcel);
      return {node:disclosure,update,destroy:()=>request?.abort()};
    }

    function parcelDetails(parcel,monitor) {
      const issue = parcel.lastResult && parcel.lastResult !== 'observed';
      const status = parcel.returnedAt ? 'Returned to sender' : statusNames[parcel.status];
      const title = status || (issue ? 'Tracking unconfirmed' : parcel.checkedAt ? 'No confirmed status' : 'Awaiting first check');
      const tone = parcel.returnedAt || parcel.status==='exception' || (issue && !status) ? 'warn' : parcel.status==='delivered' ? 'ok' : '';
      const meta = el('dl',{class:'rt-metadata'},detail('Tracking number',el('code',{},parcel.trackingNumber)));
      if (parcel.boxNumber != null) meta.append(detail('Parcel','Box '+parcel.boxNumber+(parcel.boxCount ? ' of '+parcel.boxCount : '')));
      const lastCheck = el('dd',{},parcel.checkedAt ? time(parcel.checkedAt) : 'Awaiting first check');
      if (issue) lastCheck.append(el('span',{class:'rt-check-problem'},checkResult(parcel)));
      meta.append(el('div',{},el('dt',{},'Last checked'),lastCheck));
      if (restricted(parcel)) meta.append(detail('Limit imposed by',el('strong',{},sourceNames.get(parcel.failureSource) ?? sourceNotRecorded)));
      if (issue && parcel.observedAt) {
        const lastMatch = parcel.returnedAt===parcel.observedAt ? 'Returned to sender' : statusNames[parcel.status];
        if (lastMatch) meta.append(detail('Latest update',el('span',{},lastMatch,' · ',time(parcel.observedAt))));
      }
      const eligibleAt = parcel.checkedAt ? parcel.nextCheckAt : parcel.firstCheckAt;
      if ((issue || !parcel.checkedAt) && monitor?.enabled && eligibleAt) {
        const eligible = parcel.checkedAt ? 'Eligible for retry' : 'Eligible for first check';
        const label = eligible + (eligibleAt > Date.now() ? ' from' : ' since');
        meta.append(detail(label,time(eligibleAt)));
      }
      if (!parcel.checkedAt && parcel.labelledAt) meta.append(detail('Label downloaded',time(parcel.labelledAt)));
      return [el('div',{class:'rt-parcel-head'},el('strong',{},parcel.customerName || 'Wholesale customer'),
        el('span',{class:'pill '+tone},title),el('span',{class:'rt-order-ref'},parcel.orderId)),meta];
    }

    function updateParcel(parcel,monitor) {
      let row = rows.get(parcel.shipmentId);
      if (row?.bookingToken !== parcel.bookingToken) {
        const checks = history(parcel);
        const details = el('div');
        const link = window.SCWholesalePreparation?.royalMailTrackingUrl(parcel.trackingNumber);
        const node = el('li',{'data-parcel-row':parcel.shipmentId,class:'group glass rt-parcel'},details,
          link && el('a',{class:'btn soft sm rt-carrier-link',href:link,target:'_blank',rel:'noopener noreferrer'},'Track on Royal Mail'),checks.node);
        if (row) {
          const hadFocus = row.node.contains(document.activeElement);
          row.checks.destroy();
          row.node.replaceWith(node);
          if (hadFocus) input.focus({preventScroll:true});
        }
        row = {node,details,checks,bookingToken:parcel.bookingToken};
        rows.set(parcel.shipmentId,row);
      }
      const key = JSON.stringify([parcel, !!monitor?.enabled, (parcel.checkedAt ? parcel.nextCheckAt : parcel.firstCheckAt) > Date.now()]);
      if (row.key !== key) {
        row.key = key;
        row.details.replaceChildren(...parcelDetails(parcel,monitor));
      }
      row.checks.update(parcel);
      return row.node;
    }

    function removeParcel(id) {
      const row = rows.get(id);
      if (row.node.contains(document.activeElement)) input.focus({preventScroll:true});
      row.checks.destroy();
      row.node.remove();
      rows.delete(id);
    }

    function showResults(connected) {
      more.hidden=!cursor;
      const message = rows.size ? rows.size+(rows.size===1?' parcel':' parcels')+(cursor?' shown':'') :
        !connected ? 'Connect the Click & Drop account in Shipping settings to view its parcels.' :
        query ? 'No parcels match that order or tracking number.' : 'No tracked parcels in the last 90 days.';
      if (feedback.textContent !== message) feedback.textContent = message;
    }

    function showError(error,mode) {
      feedback.setAttribute('role','alert');
      const denied = error.status===403 || error.status===401;
      if (denied) {
        for (const id of rows.keys()) removeParcel(id);
        pages=0; cursor=null; scope=null; showMonitor(null); more.hidden=true;
      }
      feedback.textContent=denied ? 'Admin access is required to view tracked parcels.' : error.status===400 && query ? 'Enter the complete wholesale order or tracking number.' : 'Could not load tracked parcels.';
      retryMode=denied ? 'search' : mode;
      retry.hidden=error.status===400 && !!query;
    }

    function listParams() {
      const params = new URLSearchParams({limit:'30'});
      if (query) params.set('q',query);
      return params;
    }

    function scheduleRefresh() {
      clearTimeout(timer);
      if (canRefresh()) timer = setTimeout(refreshRows,refreshInterval);
    }

    function canRefresh() {
      return !disposed && !controller && !background && !refreshOnFocus && rows.size && host.isConnected && document.visibilityState==='visible';
    }

    async function refreshRows() {
      if (!canRefresh()) return;
      clearTimeout(timer);
      const request = background = new AbortController();
      const deadline = setTimeout(() => request.abort(),12_000);
      let parcelIds = [...rows.keys()];
      if (parcelIds.length > 50) {
        parcelIds = parcelIds.map(id => {
          const {node,checks} = rows.get(id);
          const rect = node.getBoundingClientRect();
          const distance = Math.max(0,rect.top-window.innerHeight,-rect.bottom);
          return {id,priority:distance && checks.node.open ? 1 : distance};
        }).sort((a,b) => a.priority-b.priority).slice(0,50).map(({id}) => id);
      }
      const current = () => !request.signal.aborted && !disposed && host.isConnected && document.visibilityState==='visible';
      try {
        const params = listParams();
        for (const id of parcelIds) params.append('refreshShipmentId',id);
        const result = await load(params,request.signal);
        if (!current()) return;
        if (!result.connected || result.scope !== scope) {
          void read('search');
          return;
        }
        const updated = new Map(result.parcels.map(parcel => [parcel.shipmentId,parcel]));
        showMonitor(result.monitor);
        for (const id of parcelIds) {
          const parcel = updated.get(id);
          if (parcel) updateParcel(parcel,result.monitor);
          else removeParcel(id);
        }
        if (retry.hidden) showResults(true);
      } catch (error) {
        if (current() && (error.status===403 || error.status===401)) showError(error,'search');
      } finally {
        clearTimeout(deadline);
        if (background===request) {
          background=null;
          scheduleRefresh();
        }
      }
    }

    async function read(mode) {
      if (disposed || mode==='more' && (controller || !cursor)) return;
      clearTimeout(timer);
      background?.abort(); background=null;
      controller?.abort();
      if (mode==='search') {
        for (const id of rows.keys()) removeParcel(id);
        pages=0; cursor=null; scope=null;
        showMonitor(null);
      }
      const request = controller = new AbortController();
      list.setAttribute('aria-busy','true'); retry.hidden=true; more.hidden=!cursor;
      more.setAttribute('aria-disabled','true');
      feedback.setAttribute('role','status');
      feedback.textContent=mode==='more' ? 'Loading more parcels…' : 'Loading tracked parcels…';
      const wantedPages = mode==='reload' ? Math.max(1,pages) : 1;
      let next = mode==='more' ? cursor : null, loaded = 0, result;
      const parcels = new Map();
      const current = () => !disposed && request===controller && host.isConnected;
      try {
        do {
          const params = listParams();
          if (next) params.set('cursor',next);
          result = await load(params,request.signal);
          if (!current()) return;
          for (const parcel of result.parcels) parcels.set(parcel.shipmentId,parcel);
          next=result.nextCursor;
          loaded++;
        } while (loaded<wantedPages && next && scope===result.scope);
        if (mode==='more' && scope!==result.scope) {
          void read('search');
          return;
        }
        if (mode!=='more') {
          for (const id of rows.keys()) if (!parcels.has(id)) removeParcel(id);
        }
        showMonitor(result.connected ? result.monitor : null);
        let previous = null;
        for (const parcel of parcels.values()) {
          const node = updateParcel(parcel,result.monitor);
          if (mode==='more') {
            if (!node.isConnected) list.append(node);
          } else {
            const position = previous ? previous.nextElementSibling : list.firstElementChild;
            if (node !== position) {
              const focused = node.contains(document.activeElement) ? document.activeElement : null;
              list.insertBefore(node,position);
              focused?.focus({preventScroll:true});
            }
            previous = node;
          }
        }
        pages = mode==='more' ? pages+loaded : loaded;
        cursor=next; scope=result.scope;
        showResults(result.connected);
      } catch (error) {
        if (current()) {
          if (error.status===400 && next) void read('search');
          else showError(error,mode);
        }
      } finally {
        if (current()) {
          controller=null;
          list.setAttribute('aria-busy','false');
          more.removeAttribute('aria-disabled');
          scheduleRefresh();
        }
      }
    }
    function pauseRefresh() {
      refreshOnFocus=true;
      clearTimeout(timer);
      background?.abort(); background=null;
    }
    function resumeRefresh() {
      if (refreshOnFocus && document.visibilityState==='visible') {
        refreshOnFocus=false;
        void refreshRows();
      }
    }
    function visibilityChanged() {
      if (document.visibilityState==='visible') resumeRefresh();
      else pauseRefresh();
    }
    search.onsubmit=event=>{event.preventDefault(); query=input.value.trim(); void read('search');};
    input.onsearch=()=>{if(!input.value && query){query=''; void read('search');}};
    document.addEventListener('visibilitychange',visibilityChanged);
    window.addEventListener('blur',pauseRefresh);
    window.addEventListener('focus',resumeRefresh);
    void read('search');
    return {destroy(){
      disposed=true; controller?.abort(); background?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange',visibilityChanged);
      window.removeEventListener('blur',pauseRefresh);
      window.removeEventListener('focus',resumeRefresh);
      for (const row of rows.values()) row.checks.destroy();
      host.replaceChildren();
    }};
  }
  window.SCTrackedParcels=Object.freeze({mount});
})();
