// Account-scoped Royal Mail records. Loading this view never refreshes a carrier or creates a label.
(() => {
  'use strict';
  const formatTime = new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',dateStyle:'medium',timeStyle:'short'});
  const label = {unbooked:'No booking recorded',booking:'Booking in progress',failed:'Booking failed',review:'Booking needs review',
    created:'Booking created',labelled:'Label issued',dispatched:'Dispatched',received:'Received by Royal Mail',
    in_transit:'In transit',exception:'Delivery exception',returned:'Returned to sender',delivered:'Delivered',
    observed:'Tracking page read',unavailable:'Tracking unavailable',blocked:'Tracking access blocked','rate-limited':'Carrier rate limit'};
  const failure = {'reference-mismatch':'Reference did not match','page-unavailable':'Tracking page unavailable','status-unreadable':'Status could not be read','different-page':'Unexpected tracking page'};
  const date = at => at ? formatTime.format(at) : '';
  function loadInto(ui,target,request,paint) {
    const load = async () => {
      target.setAttribute('aria-busy','true');
      target.replaceChildren(ui.note('Loading…'));
      try {
        const result = await request();
        if (!ui.signal.aborted) target.replaceChildren(paint(result));
      } catch (error) {
        if (!ui.signal.aborted) target.replaceChildren(ui.note(error.message || 'Could not load delivery details.'),ui.action('Try again',load));
      } finally { target.removeAttribute('aria-busy'); }
    };
    load();
  }
  function delivery(ui) {
    const {el,block,note,field,select,editor,action,rows,row,badge,accountRequest} = ui;
    const body = el('div',{});
    const endpoint = '/shipping/service?branch='+encodeURIComponent(ui.branch);
    loadInto(ui,body,()=>accountRequest(endpoint),data => {
      const normal = data.defaultService ? 'Account default · '+data.defaultService : 'Account default';
      const description = !data.bookingEnabled ? 'New Royal Mail bookings are currently unavailable.' : 'Applies to new bookings for every location.';
      const current = data.serviceCode || data.defaultService || 'Service not configured';
      function change() {
        const options = [['',normal],...data.choices.map(service => [service.code,service.label])];
        const control = select(options,data.serviceCode);
        const preview = el('p',{class:'ac-review','aria-live':'polite'});
        function show() { preview.textContent = control.value===data.serviceCode ? 'Current setting: '+current+'.'
          : 'New bookings will use '+(control.value || data.defaultService || 'the account default')+' for this business. Existing bookings keep their original service.'; }
        control.addEventListener('change',show); show();
        editor('Change Royal Mail service',[field('Business service',control),preview],() =>
          accountRequest(endpoint,{method:'PUT',body:{branch:'all',revision:data.revision,serviceCode:control.value}}),
          {submit:'Save business service',hint:ui.customer.name+' · All delivery locations'});
      }
      return el('div',{},rows(row(current,data.serviceCode?'Business service override':'Wholesale default service',
        badge(data.bookingEnabled?'Available':'Unavailable',data.bookingEnabled?'green':'amber'),description)),
        ui.branch==='all' ? action('Change service',change) : note('Select Whole account to change the business service.'));
    });
    return block('Royal Mail service',body);
  }

  function evidence(ui,order) {
    const {el,note,badge} = ui;
    const address = v => v && [v.name,v.address,v.postcode].filter(Boolean).join(' · ');
    function facts(items) {
      return el('dl',{class:'ac-shipping-facts'},...items.map(([title,value]) =>
        el('div',{},el('dt',{},title),el('dd',{},value))));
    }
    function box(piece) {
      const tracking = piece.trackingNumber ? el('a',{href:'https://www.royalmail.com/track-your-item#/tracking-results/'+encodeURIComponent(piece.trackingNumber),
        target:'_blank',rel:'noopener noreferrer','aria-label':'Track parcel '+piece.trackingNumber+' on Royal Mail'},piece.trackingNumber) : 'Not recorded';
      const checked = piece.lastCheck;
      const scan = piece.lastScan;
      const status = label[piece.state] || 'Booking status unavailable';
      const items = [
        ['Tracking number',tracking],['Booked service',piece.bookedService || 'Not recorded'],
        ['Label destination',address(piece.destination) || 'Not recorded on this booking'],
        ['Latest confirmed progress',scan ? (label[scan.stage] || scan.stage)+' · '+date(scan.at)+
          (scan.source==='public'?' · Observed on the tracking page':' · Carrier scan') : 'No confirmed scan'],
        ['Last tracking check',checked ? date(checked.at)+' · '+(label[checked.outcome] || 'Result unavailable')+
          (failure[checked.reason]?' · '+failure[checked.reason]:'') : 'No check recorded'],
      ];
      return el('section',{class:'ac-shipping-box'},el('header',{},el('h4',{},'Parcel '+piece.box+' of '+piece.count),
        badge(status,piece.state==='review'||piece.state==='failed'?'amber':'neutral')),
        ['labelled','dispatched','created'].includes(piece.state) ? facts(items) : note(piece.state==='review'
          ? 'The booking could not be matched to this parcel. Review the shipment in Wholesale.'
          : piece.state==='failed' ? 'A confirmed carrier booking is unavailable.' : 'Parcel evidence will appear when the booking is confirmed.'));
    }
    return el('div',{class:'ac-shipping-evidence'},
      el('div',{class:'ac-shipping-address'},el('strong',{},'Delivery address on the order'),note(address(order.orderDestination) || 'No delivery address saved on this order.')),
      ...order.parcels.map(box));
  }

  function history(ui) {
    const {el,note,action,block,accountRequest} = ui;
    const branch = encodeURIComponent(ui.branch);
    const endpoint = '/shipping/orders?branch='+branch;
    const target = el('div',{});
    const detail = (id,body) => loadInto(ui,body,()=>accountRequest('/shipping/order/'+encodeURIComponent(id)+'?branch='+branch),order=>evidence(ui,order));
    if (ui.orderId) {
      detail(ui.orderId,target);
      return block('Parcel evidence',target);
    }
    const search = el('input',{type:'search',maxlength:35,'aria-label':'Search order reference',placeholder:'Order reference'});
    const form = el('form',{class:'ac-shipping-search',role:'search'},search,el('button',{class:'ac-button',type:'submit'},'Search'));
    let generation = 0;
    function renderOrder(order) {
      const body = el('div',{});
      const header = el('summary',{},el('strong',{},order.id),el('small',{},
        [ui.locationName(order.branch),order.status,order.boxes+' '+(order.boxes===1?'parcel':'parcels'),date(order.createdAt)].filter(Boolean).join(' · ')));
      const card = el('details',{class:'ac-shipping-order'},header,body);
      let requested = false;
      card.addEventListener('toggle',() => {
        if (card.open && !requested) { requested = true; detail(order.id,body); }
      });
      return card;
    }
    function begin() {
      const token = ++generation;
      const query = search.value.trim();
      const list = el('div',{}),more = el('div',{role:'status'});
      target.replaceChildren(list,more);
      async function fetchPage(cursor) {
        more.setAttribute('aria-busy','true');
        more.replaceChildren(note('Loading deliveries…'));
        try {
          const response = await accountRequest(endpoint+'&q='+encodeURIComponent(query)+(cursor?'&after='+encodeURIComponent(cursor):''));
          if (ui.signal.aborted || token!==generation) return;
          list.append(...response.orders.map(renderOrder));
          if (!cursor && !response.orders.length) list.append(note(query?'No deliveries match this reference.':'No postal deliveries recorded for this location.'));
          more.replaceChildren(...(response.nextCursor?[action('Load more deliveries',()=>fetchPage(response.nextCursor))]:[]));
        } catch (error) {
          if (!ui.signal.aborted && token===generation) more.replaceChildren(note(error.message||'Could not load deliveries.'),action('Try again',()=>fetchPage(cursor)));
        } finally { more.removeAttribute('aria-busy'); }
      }
      fetchPage(null);
    }
    form.onsubmit = event => {event.preventDefault();begin();};
    begin();
    return block('Delivery history',el('div',{},form,target));
  }
  window.AdminCrmAccountShipping = Object.freeze({delivery,history});
})();
