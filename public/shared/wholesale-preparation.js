// Pure presentation of immutable wholesale line snapshots; no identities, storage or network calls.
(()=>{
"use strict";
  const grindStyles = {
    beans: { hue: 212, icon: "grind-beans", hint: "Your own grinder" },
    espresso: { hue: 276, icon: "grind-fine", hint: "Espresso" },
    filter: { hue: 170, icon: "grind-medium", hint: "Filter" },
    cafetiere: { hue: 32, icon: "grind-coarse", hint: "Cafetiere / batch brew" },
    moka: { hue: 276, icon: "grind-fine", hint: "Moka pot" },
  };
  function grindFor(line) {
    const savedLabel = line.grindLabel || "Unspecified grind", normal = savedLabel.trim().toLowerCase();
    const aliases = { "whole bean": "beans", "whole beans": "beans", beans: "beans", fine: "espresso", medium: "filter", coarse: "cafetiere" };
    const alias = Object.hasOwn(aliases, normal) ? aliases[normal] : null;
    const known = Object.hasOwn(grindStyles, line.grind) ? grindStyles[line.grind] : alias ? grindStyles[alias] : null;
    let hash = 0; for (const char of String(line.grind || savedLabel)) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
    return { key: JSON.stringify([line.grind || "", savedLabel]), label: line.grind === "beans" && normal === "beans" ? "Whole bean" : savedLabel,
      hue: known?.hue ?? [212, 276, 170, 32, 340, 230][hash % 6], icon: known?.icon || "coffee",
      hint: typeof line.grindHint === "string" ? line.grindHint : known?.hint || "" };
  }
  const decafLine = line => typeof line.decaf === "boolean" ? line.decaf : line.productId === "decaf" || /\bdecaf(?:feinated)?\b/i.test(line.title);

  // Each coffee's colour, from its packaging, so it can be told apart at a glance in a packing list. Two-colour bags
  // show as diagonal stripes; a colour too close to another coffee's (House/Roasters greys, Anserma/Rosalina purples)
  // shows as stripes of itself and a lighter shade. Admin can set the colours of any coffee (saved on the coffee as
  // colours/colourStyle); a coffee nobody has given colours to gets a steady automatic one, unlike any packaging colour.
  const packaging = [
    { ids: ["christmas"], match: /christmas/i, colours: ["#E35D4E", "#2A7162"] },
    { ids: ["brazil"], match: /bom jesus/i, colours: ["#4B8E68"] },
    { ids: ["campo"], match: /campo santo/i, colours: ["#FBAE42"] },
    { ids: ["house"], match: /wuchii|house blend/i, colours: ["#78797B"] },
    { ids: ["colombia"], match: /anserma/i, colours: ["#9F86C0"] },
    { ids: ["rosalina"], match: /rosalina/i, colours: ["#856388"], striped: true },
    { ids: ["rocko"], match: /rocko/i, colours: ["#ED1F24"] },
    { ids: ["ethiopia"], match: /idido/i, colours: ["#E29578"] },
    { ids: ["decaf"], match: /san lorenzo/i, colours: ["#7AB0A3"] },
    { ids: ["half-caff"], match: /half[ -]?caff/i, colours: ["#5D5DAB"] },
    { ids: ["twin-peaks"], match: /twin peaks/i, colours: ["#810A40"] },
    { ids: ["fine-city"], match: /fine city/i, colours: ["#EA4320", "#4A697B"] },
    { ids: ["roasters"], match: /roasters'? blend/i, colours: ["#4A697B"], striped: true },
  ];
  const HEX = /^#[0-9a-f]{6}$/i;
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const distance = (a, b) => { const [x, y] = [rgb(a), rgb(b)]; return Math.hypot(...x.map((v, i) => v - y[i])); };
  const used = packaging.flatMap(entry => entry.colours);
  function hslHex(h, s, l) {
    const k = n => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
    return "#" + [0, 8, 4].map(n => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))).toString(16).padStart(2, "0")).join("").toUpperCase();
  }
  // Steady for a coffee (from its id), and kept clear of every packaging colour.
  const candidates = [];
  for (let h = 0; h < 360; h += 12) for (const [s, l] of [[.62, .45], [.55, .62]]) { const hex = hslHex(h, s, l); if (used.every(c => distance(c, hex) > 70)) candidates.push(hex); }
  function automatic(key) {
    let hash = 2166136261; for (const char of String(key || "coffee")) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
    return candidates[hash % candidates.length];
  }
  function coffeeColour(item, products = []) {
    const id = item?.productId ?? item?.id ?? "", text = `${item?.title || ""} ${item?.name || ""}`;
    const product = (products || []).find(p => p.id === id) || (Array.isArray(item?.colours) ? item : null);
    if (Array.isArray(product?.colours) && product.colours.length && product.colours.every(c => HEX.test(c))) return { colours: product.colours.slice(0, 2), striped: product.colourStyle === "striped" || product.colours.length > 1, source: "saved" };
    const known = packaging.find(entry => entry.ids.includes(id)) || packaging.find(entry => entry.match.test(text));
    if (known) return { colours: [...known.colours], striped: !!known.striped || known.colours.length > 1, source: "packaging" };
    return { colours: [automatic(id || text)], striped: false, source: "automatic" };
  }
  // The colour as a CSS image (stripes, or a solid fill as an image so it can be sized like stripes).
  function coffeeFill({ colours, striped }) {
    const [a, b = striped ? `color-mix(in srgb, ${colours[0]} 45%, #fff)` : colours[0]] = colours;
    return a === b ? `linear-gradient(${a}, ${a})` : `repeating-linear-gradient(135deg, ${a} 0 5px, ${b} 5px 10px)`;
  }
  const coffeeStyle = (item, products) => `--w-coffee:${coffeeFill(coffeeColour(item, products))}`;

// Estimated packed parcel weight for a Royal Mail label (the owner's figures, 27 Nov 2026): the coffee, 10–15 g overfill
// in each bag (15 g used, so postage isn't under-declared), each empty bag (250 g bag about 18 g, 1 kg bag about 40 g)
// and about 500 g for the double-walled box, paper and tape. A starting value
// only: staff weigh the sealed parcel and change it, and the server still checks it covers the coffee and is under 30 kg.
const BAG_GRAMS=Object.freeze({quarter:18,kilo:40}),OVERFILL_GRAMS=15,BOX_GRAMS=500;
// The carrier limit applies to each sealed box. A heavier estimate opens the multi-box packing flow.
const PARCEL_LIMIT_GRAMS=30000;
const tooHeavyForOneParcel=row=>packedEstimate(row)>PARCEL_LIMIT_GRAMS;
const OVER_LIMIT_STEPS='This order needs several boxes. When it is ready to ship and bookings are enabled, use Pack in multiple boxes to assign the bags and enter each sealed weight. Each box can weigh up to 30 kg.';
function parcelEstimate(row){return Math.min(PARCEL_LIMIT_GRAMS,packedEstimate(row));}
// One box of a multi-box order, by the same figures: its bags (coffee, overfill, empty bag) plus a box and packing.
// counts[j] is how many of lines[j] are in the box. Not capped, so a box over 30 kg shows as too heavy.
function boxEstimate(lines,counts){
  let bags=0,grams=0;
  (Array.isArray(lines)?lines:[]).forEach((l,j)=>{
    const qty=Number(counts?.[j]),each=Number(l?.grams);
    if(!Number.isSafeInteger(qty)||qty<=0||!(each>0))return;
    bags+=qty;grams+=qty*(each+OVERFILL_GRAMS+(BAG_GRAMS[l.pack]??(each>=1000?BAG_GRAMS.kilo:BAG_GRAMS.quarter)));
  });
  return bags?Math.round(grams+BOX_GRAMS):0;
}
function packedEstimate(row){
  const lines=Array.isArray(row?.lines)?row.lines:[];
  const coffee=lines.reduce((sum,l)=>sum+(Number(l.grams)||0)*(Number(l.quantity)||0),0)||Number(row?.grams)||0;
  if(!coffee)return 0;
  const bags=lines.reduce((sum,l)=>sum+((BAG_GRAMS[l.pack]??(Number(l.grams)>=1000?40:18))+OVERFILL_GRAMS)*(Number(l.quantity)||0),0);
  return Math.max(Number(row?.grams)||0,Math.round(coffee+bags+BOX_GRAMS));
}
// Royal Mail S10 and 2D barcodes accept spaces and hyphens. Parcelforce
// references use the same public tracker and retain their original format.
const royalMailBarcodePattern = /^(?:[A-Z]{2}[0-9]{9}[A-Z]{2}|[0-9A-F]{21})$/;
function royalMailTrackingNumber(value) {
  if (typeof value !== 'string' || value.length > 45) return null;
  const text = value.trim();
  if (!/^[A-Za-z0-9 -]+$/.test(text)) return null;
  const number = text.toUpperCase();
  const compact = number.replace(/[ -]/g, '');
  if (royalMailBarcodePattern.test(compact)) return compact;
  if (![9, 11, 13, 14, 16, 21].includes(number.length) || !/[0-9]/.test(number)) return null;
  return /^[A-Z0-9]+$/.test(number) ? number : null;
}
function royalMailBarcode(value) {
  const number = royalMailTrackingNumber(value);
  return number && royalMailBarcodePattern.test(number) ? number : null;
}
function royalMailTrackingUrl(value) {
  const number = royalMailTrackingNumber(value);
  return number ? 'https://www.royalmail.com/track-your-item#/tracking-results/' + number : null;
}
// Older Parcelforce links can be reconciled with a booked label by the exact parcel number.
function numberFromRoyalMailLink(value) {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    const royalMail = /^(?:www\.)?royalmail\.com$/.test(url.hostname);
    const parcelforce = /^(?:www\.)?parcelforce\.com$/.test(url.hostname);
    if (royalMail && /^\/track-your-item\/?$/.test(url.pathname) && !url.search) {
      return royalMailTrackingNumber(/^#\/tracking-results\/([A-Za-z0-9]+)$/.exec(url.hash)?.[1]);
    }
    const legacy = royalMail && url.pathname === '/portal/rm/track' ||
      parcelforce && /^\/(?:track-trace\/?|portal\/pw\/track)$/.test(url.pathname);
    if (legacy && !url.hash) {
      const number = /^\?trackNumber=([A-Za-z0-9]+)(?:&track=1)?$/.exec(url.search)?.[1];
      return royalMailTrackingNumber(number);
    }
  } catch { /* An unrecognised courier link has no verified parcel reference. */ }
  return null;
}
// The recovery timestamp is the earliest time the five-minute queue may pick up the request.
function royalMailRecoverySchedule(recovery, formatDate) {
  const eligibleAt = recovery?.nextCheckAt;
  if (recovery?.status !== 'checking' || !Number.isFinite(eligibleAt) || eligibleAt <= 0) return '';
  if (eligibleAt <= Math.max(Date.now(), recovery.lastCheckedAt || 0)) {
    return 'Queued for an automatic check. The queue runs every five minutes.';
  }
  return 'Eligible for an automatic check from ' + formatDate(eligibleAt) + '. The queue runs every five minutes.';
}
// Finishing preparation closes the packing desk. It does not record a handover.
function canFinishParcelPreparation(shipping) {
  const scan = shipping?.scanDispatch;
  if (!scan || !Number.isSafeInteger(scan.total) || scan.total < 1 || shipping.planChanged || shipping.eligibility?.eligible === false) return false;
  if (scan.parcels?.some(parcel => parcel.issue)) return false;
  if (['awaiting', 'partial', 'confirming'].includes(scan.state)) return true;
  if (!['unavailable', 'overdue'].includes(scan.state)) return false;
  if (shipping.multiBox) return shipping.readyForHandover === true;
  const label = shipping.shipment;
  return !!(label?.labelDownloadedAt && ['labelled', 'dispatched'].includes(label.state) && !label.reviewRequired && !label.orderChanged);
}
function canReviewManualHandover(shipping) {
  const scan = shipping?.scanDispatch;
  if (!scan || !Number.isSafeInteger(scan.total) || scan.total < 1 ||
      shipping.planChanged || shipping.eligibility?.eligible === false ||
      !['awaiting', 'partial', 'overdue', 'unavailable'].includes(scan.state)) return false;
  // A delivery observed without the first scan specifically needs someone to confirm handover.
  if (scan.parcels?.some(parcel => parcel.issue && parcel.issue !== 'delivery_review')) return false;
  if (shipping.multiBox) return shipping.readyForHandover === true;
  const label = shipping.shipment;
  return !!(label && label.labelDownloadedAt > 0 && label.orderId > 0 && ['labelled', 'dispatched'].includes(label.state) &&
    !label.reviewRequired && !label.orderChanged && label.trackingNumber &&
    royalMailTrackingNumber(label.trackingNumber) === label.trackingNumber);
}
function canManuallyDispatchBoxes(shipping) {
  return shipping?.readyForHandover === true && !shipping.planChanged &&
    ['awaiting', 'partial', 'overdue', 'unavailable'].includes(shipping.scanDispatch?.state);
}
function royalMailReviewText(issue, boxes, total) {
  const subject = total === 1 ? 'the parcel' : (boxes.length === 1 ? 'box ' : 'boxes ') + boxes.join(', ') + ' of ' + total;
  if (issue === 'returned') return 'Royal Mail returned ' + subject + ' to the sender. Check the tracking details before arranging redelivery.';
  if (issue === 'exception') return 'Royal Mail reports a delivery issue for ' + subject + '. Check the tracking details.';
  return 'Royal Mail shows ' + subject + ' as delivered. The first acceptance scan is missing. An admin can verify the handover and record dispatch.';
}
function royalMailScanStage(scan) {
  if (!scan || !Number.isSafeInteger(scan.total) || scan.total < 1) return null;
  const count = scan.confirmed + ' of ' + scan.total + ' boxes scanned';
  const boxes = scan.total > 1;
  const delivery = scan.deliveryProgress;
  const deliveredLabel = delivery?.total === scan.total && royalMailDeliveredLabel(delivery);
  const issueTitles = {returned:'Returned to sender', exception:'Delivery needs attention', delivery_review:'Review dispatch'};
  for (const issue of Object.keys(issueTitles)) {
    const affected = (scan.parcels || []).filter(parcel => parcel.issue === issue).map(parcel => parcel.number);
    if (affected.length) return {title:issueTitles[issue],
      detail:royalMailReviewText(issue, affected, scan.total)};
  }
  if (deliveredLabel) {
    const allDelivered = delivery.delivered === scan.total;
    let detail = allDelivered ? (boxes ? 'Royal Mail reports that every box was delivered.' : 'Royal Mail reports that the parcel was delivered.')
      : 'Royal Mail has yet to confirm delivery of every box.';
    if (scan.state === 'preparing' && !allDelivered) detail += ' Check the labels for the remaining boxes.';
    else if (scan.state === 'review') detail += ' Review the booking details before completing dispatch.';
    else if (scan.state === 'confirming') detail += ' The order is updating.';
    else if (scan.state !== 'dispatched') detail += ' Dispatch is still pending on this order.';
    return {title:deliveredLabel,detail};
  }
  switch (scan.state) {
    case 'awaiting': return {title:'Awaiting Royal Mail scan',detail:boxes
      ? 'Set the labelled boxes aside for collection. Dispatch completes when Royal Mail scans every box.' : 'Set the labelled parcel aside for collection. Royal Mail’s first physical scan confirms dispatch.'};
    case 'partial': return {title:count,detail:'Dispatch completes when Royal Mail scans the remaining boxes.'};
    case 'confirming': return {title:boxes ? 'All boxes scanned' : 'Parcel scanned',detail:'Royal Mail has the parcel' + (boxes ? 's' : '') + '. The order is updating.'};
    case 'dispatched': {
      if (scan.source !== 'royal_mail_scan') return {title:'Dispatch complete',detail:'Dispatch is recorded on the order.'};
      const stamp = Number.isSafeInteger(scan.dispatchedAt) && scan.dispatchedAt > 0 ? new Date(scan.dispatchedAt) : null;
      const time = stamp && Number.isFinite(stamp.getTime()) ? new Intl.DateTimeFormat('en-GB',{
        timeZone:'Europe/London', day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',
      }).format(stamp) : '';
      const subject = boxes ? 'every box' : 'the parcel';
      return {title:'Dispatch complete',detail:'Royal Mail confirmed receipt of ' + subject + '.' + (time ? ' Dispatch recorded for ' + time + ' (UK time).' : '')};
    }
    case 'unavailable': return {title:'Tracking needs attention',detail:'Automatic scan updates are unavailable. Check the tracking connection and parcel reference.'};
    case 'overdue': return {title:'First scan overdue',detail:'A label was downloaded over 24 hours ago. Check collection and the parcel tracking.'};
    case 'review': return {title:'Review parcel details',detail:'The order or booking details need checking before dispatch can complete automatically.'};
    default: return null;
  }
}
function royalMailDeliveredLabel(progress) {
  if (!progress || !Number.isSafeInteger(progress.total) || !Number.isSafeInteger(progress.delivered) ||
      progress.delivered < 1 || progress.delivered > progress.total) return '';
  return progress.delivered === progress.total ? 'Delivered' : progress.delivered + ' of ' + progress.total + ' boxes delivered';
}
function publicTrackingLines(scan, formatDate) {
  const text = { awaiting: 'Royal Mail is expecting the parcel', 'in-transit': 'In transit',
    'out-for-delivery': 'Ready for delivery', delivered: 'Delivered', returned: 'Returned to sender', exception: 'Delivery needs attention' };
  return (scan?.parcels || []).flatMap(parcel => {
    const page = parcel.publicTracking;
    if (!page || !Number.isSafeInteger(page.checkedAt)) return [];
    const prefix = scan.total > 1 ? 'Box ' + parcel.number + ' · ' : '';
    const lines = [];
    if (Object.hasOwn(text, page.status) && Number.isSafeInteger(page.observedAt)) {
      lines.push(prefix + text[page.status] + ' · Seen ' + formatDate(page.observedAt));
    }
    if (page.result !== 'observed') {
      const failures = { 'different-page': 'Royal Mail opened a different page', 'reference-mismatch': 'The parcel reference could not be matched',
        'status-unreadable': 'No verifiable parcel status was shown', 'page-unavailable': 'Tracking page unavailable' };
      const restrictions = { browser: 'Cloudflare Browser Run restricted automated access', carrier: 'Royal Mail paused automated access' };
      const reason = page.result === 'blocked' || page.result === 'rate-limited'
        ? (Object.hasOwn(restrictions, page.source) ? restrictions[page.source] : 'Automated tracking access was restricted')
        : Object.hasOwn(failures, page.reason) ? failures[page.reason] : 'Tracking page unavailable';
      lines.push(prefix + reason + ' · Checked ' + formatDate(page.checkedAt));
    }
    return lines;
  });
}
function royalMailTrackingComplete(scan) {
  return !!(scan?.total > 0 && scan.deliveryProgress?.delivered === scan.total);
}
function canWatchRoyalMailTracking(result) {
  const shipment = result?.shipment, scan = result?.scanDispatch;
  return !!(result?.trackingEnabled && !result.multiBox && shipment?.orderId && shipment.labelDownloadedAt &&
    !shipment.orderChanged && !shipment.reviewRequired && !shipment.retiredTest &&
    ['labelled','dispatched'].includes(shipment.state) && royalMailTrackingNumber(shipment.trackingNumber) &&
    ['awaiting','unavailable','overdue','confirming','dispatched'].includes(scan?.state) &&
    !royalMailTrackingComplete(scan));
}
function sameRoyalMailTracking(before, after) {
  const old = before?.shipment, next = after?.shipment;
  return !!(old?.orderId && next && !after.multiBox && !next.orderChanged && !next.reviewRequired && !next.retiredTest &&
    ['labelled','dispatched'].includes(next.state) &&
    ['orderId','trackingNumber','requestedAt','labelDownloadedAt'].every(key => old[key] === next[key]));
}
function royalMailTrackingUpdate(before, after) {
  const scan = before.scanDispatch, next = after?.scanDispatch;
  if (!next || !sameRoyalMailTracking(before, after) || after.orderVersion !== before.orderVersion &&
      !(after.orderVersion === before.orderVersion + 1 && scan?.state !== 'dispatched' && next.state === 'dispatched')) return false;
  if (scan?.state === 'dispatched' && next.state !== 'dispatched') return false;
  const seen = scan?.parcels?.[0]?.publicTracking;
  const updated = next.parcels?.[0]?.publicTracking;
  if ((seen?.checkedAt || 0) > (updated?.checkedAt || 0) || (seen?.observedAt || 0) > (updated?.observedAt || 0)) return false;
  return JSON.stringify(scan) !== JSON.stringify(next);
}
// Read saved evidence while the shipment is visible. The ordinary tracking queue runs independently.
const royalMailTrackingFastWindow = 20 * 60_000;
function watchRoyalMailTracking({ current, quickUntil, check, delay }) {
  const lifetime = new AbortController();
  let timer, pending;
  function stop() {
    lifetime.abort();
    clearTimeout(timer);
    pending?.abort();
  }
  function active() {
    return !lifetime.signal.aborted && current();
  }
  function schedule(wait = Date.now() < quickUntil ? 45_000 : 180_000) {
    clearTimeout(timer);
    if (!active()) { stop(); return; }
    if (!document.hidden && !pending) timer = setTimeout(read, wait);
  }
  async function read() {
    if (!active()) { stop(); return; }
    if (document.hidden) return;
    const request = pending = new AbortController();
    try {
      await check(AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]));
    } catch {
      // Keep the last verified evidence on a failed or interrupted read.
    } finally {
      pending = null;
      schedule();
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(timer);
      pending?.abort();
    } else schedule(0);
  }, { signal: lifetime.signal });
  schedule(delay);
  return stop;
}
function isRoyalMailTrackingHost(hostname) {
  return typeof hostname === 'string' && /(?:^|\.)(?:royalmail\.(?:com|net)|parcelforce\.com)\.?$/i.test(hostname);
}
const workStages = Object.freeze([['open','All work'],['prepare','Packing'],['ready','Dispatch'],['attention','Attention'],['history','History']]);
const deliveryMethods = Object.freeze([['all','All methods'],['post','Royal Mail'],['bike','Bike courier'],['collection','Collection'],['other','Other delivery']]);
function dispatchStep(row) {
  return row?.status === 'Ready' && row.dispatchStep?.version === row.version ? row.dispatchStep : null;
}
globalThis.SCWholesalePreparation=Object.freeze({workStages,deliveryMethods,dispatchStep,canFinishParcelPreparation,canReviewManualHandover,canManuallyDispatchBoxes,royalMailDeliveredLabel,royalMailReviewText,publicTrackingLines,royalMailTrackingComplete,canWatchRoyalMailTracking,sameRoyalMailTracking,royalMailTrackingUpdate,royalMailTrackingFastWindow,watchRoyalMailTracking,royalMailScanStage,royalMailRecoverySchedule,royalMailTrackingNumber,royalMailBarcode,royalMailTrackingUrl,numberFromRoyalMailLink,isRoyalMailTrackingHost,grindFor,parcelEstimate,boxEstimate,tooHeavyForOneParcel,OVER_LIMIT_STEPS,decafLine,coffeeColour,coffeeFill,coffeeStyle,packagingColours:Object.freeze(packaging.map(e=>Object.freeze({...e}))),iconPaths:Object.freeze({"grind-beans": "<path d=\"M18 4c-4-3-11 1-13 6s0 10 4 11 10-3 12-8 1-7-3-9Z\"/><path d=\"M17 5c-6 3-2 8-10 14\"/>", "grind-fine": "<path d=\"M5 4h14v5H5zM7 9v4h10V9M9 13v3h6v-3M5 21h14M10 18v3M14 18v3\"/>", "grind-medium": "<path d=\"m3 4 9 12 9-12H3ZM12 16v4M8 21h8M7 4l5 8 5-8\"/>", "grind-coarse": "<path d=\"M6 8h11v11H6zM4 21h15M4 4h15M11 2v6M17 10h2a3 3 0 0 1 0 6h-2\"/>"})});
})();
