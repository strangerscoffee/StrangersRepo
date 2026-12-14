// The Royal Mail shipping sheet is opened by Orders, packing and the dispatch queue.
window.WholesaleShipping = function ({ $, api, bookedTrackingUrl, canShipRoyalMail, dispatchOrder, editorHead, field,
  finishParcelPreparation, getPackingSession, html, openSheet, packing, preparation, put, raw, saveForm, svg, toast, weight }) {
  const { royalMailTrackingComplete, canWatchRoyalMailTracking, sameRoyalMailTracking, royalMailTrackingUpdate, royalMailTrackingFastWindow, watchRoyalMailTracking } = preparation;
  // Labels and physical dispatch are separate: booking never confirms that a box has left the roastery.
  return async function royalMailShipping(row, returnToOrder, backLabel = "Back to order", targetBox, hasDraft = !!$("#wPackSheet[data-unsaved-order]")) {
    if (!canShipRoyalMail(row)) return;
    const path = `/api/admin/wholesale/orders/${row.id}/shipping`, session = getPackingSession(), route = location.hash;
    let shipping = null, uncertain = false, changed = false, needsReload = false, reviewing = false, reviewReadyAt = 0, cleanup = () => {};
    const snapshot = row.locationSnapshot || row.customerSnapshot || {};
    const estimate = preparation.parcelEstimate(row);
    const heavy = preparation.tooHeavyForOneParcel(row);
    let preflight = null, billing = null, reviewedBooking = null;
    const draft = { name: "", line1: "", line2: "", city: "", county: "", postcode: "", weightGrams: estimate ? String(estimate) : "" };
    let locationReview = null, locationSaved = false, serviceAdvice = "";
    let linkOpen = false, linkNumber = "", linkError = "";
    const replaceState = {};
    const recipientForLabel = () => {
      const postcode = draft.postcode.trim().toUpperCase().replace(/ /g, "");
      return { name: draft.name.trim(), line1: draft.line1.trim(), line2: draft.line2.trim(), city: draft.city.trim(),
        county: draft.county.trim(), postcode: postcode.length > 3 ? postcode.slice(0, -3) + " " + postcode.slice(-3) : postcode };
    };
    const destinationChanged = () => {
      const original = shipping?.recipient;
      const next = recipientForLabel();
      return !original || ["line1", "line2", "city", "county", "postcode"].some(key => next[key] !== (original[key] || ""));
    };
    let trackingFeedback = "", trackingUntil = Date.now() + royalMailTrackingFastWindow, trackingDelay;
    function receive(result) {
      trackingFeedback = "";
      linkOpen = false;
      if (result.bookingVersion !== shipping?.bookingVersion || result.bookingService !== shipping?.bookingService) serviceAdvice = "";
      if (!shipping) {
        const recipient = result.recipient || result.recipientDraft;
        for (const key of ["name", "line1", "line2", "city", "county", "postcode"]) draft[key] = recipient?.[key] || "";
      }
      shipping = result;
    }
    const bookingBody = () => ({ifVersion:row.version, recipient:recipientForLabel(), weightGrams:Number(draft.weightGrams),
      bookingVersion:shipping.bookingVersion, bookingService:shipping.bookingService, ...(billing ? {billing:{...billing}} : {})});
    function dispatchManually(multiple) {
      cleanup();
      const tracking = multiple ? "" : bookedTrackingUrl(shipping.shipment) || row.trackingUrl || "";
      return dispatchOrder(row, tracking, () => royalMailShipping(row, returnToOrder, backLabel, null, hasDraft),
        false, multiple ? "boxes" : true);
    }
    function openBoxes() {
      cleanup();
      openSheet(html`<section class="w-sheet w-editor">${editorHead("Royal Mail shipping")}<div id="wRoyalMailBoxes" class="w-editor-body box-desk"></div></section>`);
      const host = $("#wRoyalMailBoxes");
      const current = () => session === getPackingSession() && host.isConnected;
      SCWholesaleBoxes.mount(host,{row,shipping,admin:true,recipient:recipientForLabel(),boxNumber:targetBox,
        request:(method,subpath,body)=>api(method,path+subpath,body), pdfUrl:subpath=>path+subpath, current,
        onDone:()=>{ if (current()) return finishParcelPreparation(hasDraft); },
        changed:plan=>{if (plan.boxes.length || shipping.multiBox) changed=true;},
        dispatchOther:()=>{if(current())dispatchOrder(row,"",() => royalMailShipping(row,returnToOrder,backLabel,null,hasDraft),true);},
        dispatchManual:()=>{if(current())return dispatchManually(true);},
        exit:async()=>{
          try {
            const result=await api("GET",path);
            if (!current()) return;
            receive(result);draw();
            $("#wRoyalMailForm [data-sheet='shipping-boxes']")?.focus();
          } catch (err) { if(current())draw(err.message); }
        }});
      targetBox=null;
    }
    const stateText = (shipment) => ({ booking: "Label request pending", review: "Check label request", failed: "Label request needs attention", created: "Postage request recorded", labelled: "Label ready", dispatched: "Royal Mail shipment dispatched" }[shipment?.state] || (shipment ? "Royal Mail shipment recorded" : "Review parcel details"));
    const carrierDate = (value) => {
      const at = new Date(value);
      return Number.isFinite(at.getTime()) ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }).format(at) + " (UK time)" : "Update time unavailable";
    };
    const capture = (form) => { for (const key of Object.keys(draft)) { const input = form.querySelector(`[name="${key}"]`); if (input) draft[key] = input.value; } };
    const latestOrder = async () => {
      const result = await api("GET", "/api/admin/wholesale/orders?q=" + encodeURIComponent(row.id));
      const latest = result.orders?.find(order => order.id === row.id);
      if (!latest) throw new Error("This order is no longer available. Close this window and reload orders.");
      return latest;
    };
    const back = async () => {
      const form = $("#wRoyalMailForm");
      if (!form || form.dataset.whBusy) return;
      await saveForm(form, async () => {
        let latest = row, warning = "";
        if (changed || needsReload || (shipping && shipping.orderVersion !== row.version)) {
          try { latest = await latestOrder(); }
          catch { warning = "Could not reload this order. Your draft keeps its earlier version; reload orders before saving or dispatching."; }
        }
        if (session !== getPackingSession() || !form.isConnected) return;
        const tracking = shipping?.orderVersion === latest.version && !preparation.canFinishParcelPreparation(shipping) ? bookedTrackingUrl(shipping.shipment) : null;
        cleanup(); returnToOrder(latest, tracking);
        if (warning) toast(warning);
      });
    };
    function shippingViewState(form, active = document.activeElement) {
      const focus = active?.id ? "#" + CSS.escape(active.id) : active?.dataset.sheet ? `[data-sheet="${CSS.escape(active.dataset.sheet)}"]`
        : active?.matches("a[href]") ? `a[href="${CSS.escape(active.getAttribute("href"))}"]`
        : active?.matches("summary") ? "." + CSS.escape(active.parentElement.classList[0]) + " > summary" : "";
      return { focus: form.contains(active) ? focus : "", scroll: form.querySelector(".w-editor-body").scrollTop,
        details: [...form.querySelectorAll("details")].map(node => [node.className, node.open]) };
    }
    function draw(error = "", viewState = null) {
      cleanup();
      const completed = shipping?.scanDispatch?.state === "dispatched";
      const shipment = shipping?.shipment, recorded = !!shipment && shipment.state !== "failed";
      const stale = needsReload || shipping && shipping.orderVersion !== row.version && !completed;
      const archived = shipment?.retiredTest === true;
      const safeShipment = !stale && !shipment?.orderChanged && !shipment?.reviewRequired;
      const labelReady = ["labelled", "dispatched"].includes(shipment?.state);
      const recipient = recipientForLabel();
      const streetLines = [recipient.line1, recipient.line2, recipient.city, recipient.county, recipient.postcode].filter(Boolean);
      const canVerify = shipment?.reviewRequired && !shipment.orderChanged && !stale && shipment.orderId;
      const trackingUrl = bookedTrackingUrl(shipment);
      const canRefreshTracking = safeShipment && !archived && shipping?.trackingEnabled && labelReady && !!shipment?.labelDownloadedAt &&
        !!trackingUrl && !royalMailTrackingComplete(shipping.scanDispatch);
      const refreshText = shipment?.orderId && safeShipment ? "Check shipment" : "Check label request";
      const needsLabelReview = recorded && !safeShipment;
      const recovery = !stale ? shipment?.recovery : null;
      const recoveryStatus = recovery ? (shipment.requestedAt ? "Postage request unconfirmed" : "Postage request pending") : "";
      const lastCheck = shipment?.checkedAt || recovery?.lastCheckedAt;
      const schedule = preparation.royalMailRecoverySchedule(recovery, carrierDate);
      const checkMessage = recovery && shipment.problem;
      const failed = shipment?.state === "failed";
      const lookupFailure = failed && shipment.referenceLookupFailure;
      const recoveryOnly = lookupFailure === "unconfirmed";
      const canBook = shipping?.canCreate && !recorded && !recoveryOnly && !shipment?.orderId && !shipment?.reviewRequired;
      const canLink = !stale && !uncertain && shipping?.canLinkOrder === true && typeof shipping.linkOperation === "string" && !!shipping.linkOperation;
      const replacementConnection = shipment?.replacementConnectionRequired === true;
      const unsentLookup = lookupFailure === "before_postage";
      const labelProblem = safeShipment && shipment?.state === "created" && shipment.orderId && shipment.problem;
      const resolutionVisible = !reviewing && !stale && !uncertain && (recovery || recoveryOnly || labelProblem || linkOpen || canLink && !canBook && !archived);
      const failureStatus = recoveryOnly ? "Check the earlier postage request" : failed && !unsentLookup ? (shipment.requestedAt ? "Label request rejected" : "Booking needs attention") : "";
      const scan = !stale || shipping?.scanDispatch?.state === "dispatched" ? preparation.royalMailScanStage(shipping?.scanDispatch) : null;
      const hasDownloaded = !!shipment?.labelDownloadedAt;
      const done = row.status === "Ready" && !stale && !uncertain && preparation.canFinishParcelPreparation(shipping);
      const downloadNext = safeShipment && !!shipment?.orderId && labelReady && !hasDownloaded && !completed && !shipping?.multiBox;
      // A parcel that has gone but can't be confirmed by Royal Mail's scan (tracking unavailable or not yet scanned,
      // or postage bought outside the website): an admin can mark it dispatched by hand (the owner's request, 30 Nov 2026).
      const publicTracking = stale ? [] : preparation.publicTrackingLines(shipping?.scanDispatch, carrierDate);
      const dispatchReview = shipping?.scanDispatch?.parcels?.some(parcel => parcel.issue === "delivery_review");
      const waitingScan = ["unavailable", "overdue", "awaiting"].includes(shipping?.scanDispatch?.state);
      const canManual = !!shipping && !archived && !reviewing && !linkOpen && !uncertain && !stale && !completed && row.status === "Ready" &&
        (shipping.multiBox ? preparation.canManuallyDispatchBoxes(shipping) : !shipment || waitingScan && labelReady && safeShipment);
      const status = scan ? scan.title : shipping?.multiBox ? `${shipping.boxesReadyForHandover || 0} of ${shipping.boxCount} labels downloaded` : uncertain ? "Check booking status" : recoveryStatus || failureStatus || (labelProblem ? "Label needs attention" : needsLabelReview ? "Label needs review" : reviewing && !recorded ? "Ready to request a label" : unsentLookup ? "Review parcel details" : stateText(shipment));
      const tone = scan ? (shipping.scanDispatch.parcels?.some(parcel => parcel.issue) || ["review","overdue","unavailable"].includes(shipping.scanDispatch.state) ? "warn" : shipping.scanDispatch.state === "dispatched" ? "ok" : "") : failureStatus && !recoveryOnly ? "bad" : recoveryOnly || labelProblem || needsLabelReview || ["booking", "review"].includes(shipment?.state) || uncertain ? "warn" : labelReady ? "ok" : "";
      openSheet(html`<form id="wRoyalMailForm" class="w-sheet w-editor w-shipping-sheet">${editorHead("Royal Mail shipping")}<div class="w-editor-body"><div class="w-shipping-heading"><h3>${row.business || row.createdName}</h3><details class="w-shipping-order-ref"><summary>Order details</summary><p class="w-id">${row.id}</p>${row.reference ? html`<p>Reference ${row.reference}</p>` : ""}<p>Order placed ${carrierDate(row.createdAt)}</p></details></div>
        ${archived ? html`<p id="wShippingState" class="w-shipping-status" role="status">Test postage request archived</p>` : html`
        <section class="w-shipping-step" aria-label="Delivery progress"><div class="w-delivery-track" data-shipping-track></div><div id="wShippingState" class="w-shipping-status" data-tone="${tone}" role="status"><h3>${shipping ? status : "Checking Royal Mail shipping…"}</h3><p>${scan ? scan.detail : shipping?.multiBox ? "Review and print a label for each box. Dispatch updates once Royal Mail has received every box." : uncertain ? "Check the original request before continuing." : recoveryStatus ? "Another postage purchase is blocked while this request is unresolved." : recoveryOnly ? "The outcome of earlier postage is unconfirmed. Check the saved request before continuing." : labelProblem ? "Postage has already been requested for this order." : failed && !unsentLookup ? "Review the parcel and the booking service before requesting postage again." : recorded ? (labelReady ? "Print and attach the label. Royal Mail tracking updates dispatch after the first physical scan." : shipment.orderId ? "Finish postage and generate the label in Click & Drop, then check this shipment." : "Check the existing request for its label.") : reviewing ? "Check this parcel summary before requesting postage." : "Check the delivery address and weigh the sealed parcel."}</p>${shipment?.requestedAt ? html`<small>Requested ${carrierDate(shipment.requestedAt)}</small>` : ""}${lastCheck ? html`<small>Last checked ${carrierDate(lastCheck)}</small>` : ""}${schedule ? html`<small>${schedule}</small>` : recovery?.status === "needs_admin" ? html`<small>Automatic checks have stopped. Admin review is needed.</small>` : ""}</div></section>
        ${shipping && (shipping.enabled === false || shipping.bookingConfigured === false) ? html`<p class="w-shipping-notice">New Royal Mail booking setup is incomplete. Check Wholesale → Royal Mail. Existing labels and tracking links remain available.</p>` : shipping?.bookingEnabled === false ? html`<p class="w-shipping-notice">New Royal Mail bookings are paused in Wholesale → Royal Mail. Existing shipments, label downloads and tracking remain available.</p>` : shipping?.enabled && !canBook && !recorded && row.status !== "Ready" ? html`<p class="w-shipping-notice">Pack the order and mark it Ready before requesting postage.</p>` : ""}
        ${trackingFeedback ? html`<p class="hint" role="status">${trackingFeedback}</p>` : ""}
        ${publicTracking.length ? html`<section class="w-shipping-scan"><h3>Royal Mail tracking page</h3>${publicTracking.map(line => html`<p>${line}</p>`)}</section>` : ""}
        ${!archived && !stale && !uncertain && !reviewing && !linkOpen && (shipping?.multiBox || !recorded && canBook && row.packs > 1) ? html`<section class="box-group"><div class="w-section-head"><h3>${shipping.multiBox ? "Box plan" : "Shipping in several boxes?"}</h3><button type="button" class="btn soft" data-sheet="shipping-boxes">${shipping.multiBox ? "Manage boxes" : "Pack in multiple boxes"}</button></div>${heavy || shipping.multiBox ? html`<p class="hint">Weigh and label each box separately. Maximum 30 kg per box.</p>` : ""}</section>` : ""}
        ${recovery && shipment.requestProblem ? html`<p class="w-shipping-notice" role="status"><strong>Postage request</strong><br>${shipment.requestProblem}</p>` : ""}
        ${checkMessage && checkMessage !== error && (!recovery || checkMessage !== shipment.requestProblem) ? html`<p class="w-shipping-notice" role="status">${recovery ? html`<strong>Latest check</strong><br>` : ""}${checkMessage}</p>` : ""}
        ${!recovery && shipment?.problem && !unsentLookup && !uncertain && shipment.problem !== error && shipment.problem !== checkMessage ? html`<p class="w-shipping-notice" role="status">${shipment.problem}</p>` : ""}
        `}
        ${resolutionVisible ? html`<section class="w-shipping-recovery" aria-label="${recovery ? "Check in Click & Drop" : "Find the order in Click & Drop"}"><h3>${recovery ? "Check in Click & Drop" : "Find the order in Click & Drop"}</h3>
          <p>${labelProblem ? "Find the existing booking using this wholesale order reference." : recoveryOnly ? "Use Check label request to check the saved attempt. An existing Click & Drop booking can be matched by its Royal Mail order number." : recovery ? canLink ? "Search Orders across all statuses using this reference. If you find a matching parcel, link its numeric Royal Mail order number." : "Search Orders across all statuses using this reference and compare the recipient and postcode." : "Enter the numeric Royal Mail order number if this parcel is already booked in Click & Drop."}</p>
          <code id="wLookupReference">${row.id}</code><div class="w-recovery-actions"><button type="button" class="btn sm soft" data-sheet="shipping-copy-reference" aria-label="Copy order reference">${svg("copy")}Copy reference</button><a class="btn sm soft" href="https://business.parcel.royalmail.com/" target="_blank" rel="noopener noreferrer">Open Click &amp; Drop</a></div>
          ${canLink && !linkOpen ? html`<button type="button" class="btn sm soft" data-sheet="shipping-link-open">Link existing booking</button>` : ""}
          ${canLink && linkOpen ? html`<div class="w-recovery-entry"><h3>Link an existing booking</h3><p>${recovery || recoveryOnly ? "Compare the recipient, postcode and parcel weight before entering the matching Royal Mail order number." : "Use this if postage was already bought in Click & Drop. Enter the numeric Royal Mail order number from the matching booking. Submitting it reserves this wholesale order for linking and blocks another postage purchase."}</p>
            ${field("Royal Mail order number", html`<input id="wCarrierOrderNumber" value="${linkNumber}" inputmode="numeric" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="20" aria-describedby="wCarrierNumberHint">`)}
            <p id="wCarrierNumberHint" class="hint">Enter the digits from the order details. Tracking numbers and WS references belong to different fields.</p>
            ${replacementConnection ? html`<p class="hint">In Click &amp; Drop, compare the recipient, delivery address and packed weight with the saved request.</p><label class="w-shipping-confirm"><input id="wReplacementConnection" type="checkbox"><span>I verified that the replacement key opens the original Click &amp; Drop account and that the parcel details and any named shipping account match.</span></label>` : ""}
            <div class="w-recovery-actions"><button type="button" class="btn soft" data-sheet="shipping-link-confirm">Check and link booking</button><button type="button" class="btn sm soft" data-sheet="shipping-link-cancel">Cancel</button></div>
            <p id="wLinkError" class="err" role="alert">${linkError}</p></div>` : ""}
        </section>` : ""}
        ${archived ? "" : html`
        ${failed && !lookupFailure && !heavy && shipping?.bookingService && !stale && !uncertain ? html`<section class="w-shipping-review" aria-label="Check parcel service"><div class="kv"><span>Configured service</span><strong>${shipping.bookingService}</strong></div><button class="btn soft" type="button" data-sheet="shipping-service-check">Check service for this parcel</button><p class="hint">Checks the service for this postcode and packed weight without buying postage.</p><p role="status" id="wServiceAdvice" ${serviceAdvice ? "" : raw("hidden")}>${serviceAdvice}</p><p class="hint">To change the booking service, open Shipping settings in Royal Mail and edit the Click &amp; Drop connection.</p></section>` : ""}
        ${uncertain && !recoveryStatus ? html`<p class="w-shipping-notice">The label request could not be confirmed. Check the existing request before trying anything else.</p>` : ""}
        ${shipment?.orderChanged && !unsentLookup ? html`<p class="w-shipping-notice">The order changed after this label request. Check the saved destination, bags and label before handing over the parcel.</p>` : ""}
        ${shipment?.reviewRequired ? html`<p class="w-shipping-notice">This Royal Mail record needs verification in Click &amp; Drop before using its label or tracking link.</p>` : ""}
        ${stale ? html`<p class="w-shipping-notice">This order changed since you opened it. Return to the latest order before requesting a label or confirming dispatch.</p>` : ""}
        ${recorded ? html`

          ${shipment.trackingNumber ? html`<div class="w-shipping-tracking"><span><b>Tracking number</b><code>${shipment.trackingNumber}</code></span>${safeShipment ? html`<button class="btn sm soft" type="button" data-sheet="shipping-copy" aria-label="Copy tracking number">${svg("copy")}Copy</button>` : ""}</div>` : ""}
          ${safeShipment ? html`<div class="w-shipping-tools">${canRefreshTracking ? html`<button type="button" class="btn soft" data-sheet="tracking-refresh">Refresh tracking</button>` : ""}${downloadNext || done ? html`<button type="button" class="btn soft" data-sheet="shipping-refresh">${refreshText}</button>` : ""}${shipment.orderId && labelReady && !downloadNext ? html`<button type="button" class="btn ${hasDownloaded ? "soft" : ""} w-shipping-label" data-sheet="shipping-label">${svg("dl")}${hasDownloaded ? "Download label again" : "Download label PDF"}</button>` : ""}${trackingUrl ? html`<a class="btn soft" href="${trackingUrl}" target="_blank" rel="noopener noreferrer">Track on Royal Mail</a>` : ""}</div>` : ""}
          ${shipment.destination ? html`<section class="w-shipping-review"><h3>${recovery ? "Requested delivery address" : "Booked delivery address"}</h3><p class="w-address">${[shipment.destination.address, shipment.destination.postcode].join("\n")}</p></section>` : ""}
          ${shipment.orderId ? html`<p class="w-id">Royal Mail order ${shipment.orderId}${shipment.weightGrams ? " · Packed weight " + weight(shipment.weightGrams) : ""}</p>` : ""}
          ${!recoveryStatus && !labelProblem && (!shipment.orderId || !safeShipment || !labelReady) ? html`<section class="w-shipping-recovery"><h3>Find this request in Click &amp; Drop</h3><p>Search using the full order reference below. Compare the recipient, address and parcel weight with this order. Keep the existing request while its outcome is checked.</p><code>${row.id}</code></section>` : ""}
          ${canVerify ? html`<section class="w-shipping-verify"><h3>Verify the existing shipment</h3><p>After checking Click &amp; Drop, enter the tracking number from the matching label.</p>${field("Tracking number on the checked label", html`<input id="wShippingVerifyTracking" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="30">`)}<label class="w-shipping-confirm"><input id="wShippingVerifyConfirmed" type="checkbox"><span>I checked the label recipient, address and parcel weight against this order.</span></label><button type="button" class="btn" data-sheet="shipping-verify">Verify existing shipment</button></section>` : ""}` : recoveryOnly || linkOpen || shipping?.multiBox || heavy && canBook ? "" : reviewing ? html`
          <section class="w-shipping-review" aria-labelledby="wShippingReviewTitle"><div class="w-section-head"><h3 id="wShippingReviewTitle" tabindex="-1">Parcel review</h3><button type="button" class="btn sm soft" data-sheet="shipping-edit">Edit details</button></div><p class="w-address">${[recipient.name, row.business?.slice(0, 100), ...streetLines].filter(Boolean).join("\n")}</p><div class="kv"><span>Packed parcel</span><strong>${weight(Number(draft.weightGrams))} · ${Number(draft.weightGrams).toLocaleString("en-GB")} g</strong></div>${shipping?.bookingService ? html`<div class="kv"><span>Royal Mail service</span><strong>${shipping.bookingService}</strong></div>` : ""}<p class="hint">One parcel · Great Britain · up to 30 kg</p><div id="wBillingSummary"></div><button type="button" class="btn sm soft" data-sheet="shipping-billing-edit">Edit billing address</button></section>
          ${destinationChanged() && row.customerId ? html`<section class="w-shipping-review" aria-label="Saved delivery location">
            ${locationSaved ? html`<p role="status">Delivery address saved for future orders.</p>` : locationReview ? html`
              <h3>Update ${locationReview.name} for future orders?</h3><p class="hint">Current address in the customer’s address book</p>
              <p class="w-address">${[locationReview.address, locationReview.postcode].filter(Boolean).join("\n") || "No address saved"}</p>
              <p class="hint">Save the street address and postcode shown in the parcel review to this location. The contact and existing orders keep their original details.</p>
              <div class="row w-actions"><button type="button" class="btn soft" data-sheet="shipping-location-cancel">Keep current address</button>
              <button type="button" class="btn" data-sheet="shipping-location-save">Save delivery address</button></div>` :
              html`<p>Address correction for this parcel</p><button type="button" class="btn soft" data-sheet="shipping-location-review">Update saved location for future orders</button>`}
          </section>` : ""}<p class="hint">Requesting this label buys postage through your Royal Mail account. Print it and attach it to the parcel.</p>` : shipping ? html`
          ${heavy && !canBook ? html`<p class="hint">${preparation.OVER_LIMIT_STEPS}</p>` : ""}
          <fieldset id="wShippingFields" class="w-shipping-fields" ${!canBook || uncertain || stale || heavy ? raw("disabled") : ""}>
          <legend>Sealed parcel</legend>
          ${field("Packed weight (grams)", html`<input name="weightGrams" type="number" inputmode="numeric" min="${Math.max(1,row.grams)}" max="30000" step="1" required value="${draft.weightGrams}" aria-describedby="wWeightHint">`)}
          <p id="wWeightHint" class="hint">${estimate ? "Filled in with an estimate. Weigh the box with all bags and packing inside." : "Weigh the box with all bags and packing inside."} Coffee weighs ${weight(row.grams)}. Maximum 30 kg per box.</p></fieldset>
          <fieldset class="w-shipping-fields w-shipping-address" ${!canBook || uncertain || stale || heavy ? raw("disabled") : ""}>
          <legend>Delivery address</legend>
          <details class="w-shipping-snapshot" ${!draft.city ? raw("open") : ""}><summary>Saved order address</summary><p class="w-address">${[snapshot.contact, snapshot.address, snapshot.postcode].filter(Boolean).join("\n") || "No delivery address recorded"}</p></details>
          ${field("Addressee", html`<input name="name" maxlength="100" autocomplete="shipping name" required value="${draft.name}">`)}
          ${field("Address line 1", html`<input name="line1" maxlength="100" autocomplete="shipping address-line1" required value="${draft.line1}">`)}
          ${field("Address line 2 (optional)", html`<input name="line2" maxlength="100" autocomplete="shipping address-line2" value="${draft.line2}">`)}
          ${field("Town or city", html`<input name="city" maxlength="100" autocomplete="shipping address-level2" required value="${draft.city}">`)}
          ${field("County (optional)", html`<input name="county" maxlength="100" autocomplete="shipping address-level1" value="${draft.county}">`)}
          ${field("UK postcode", html`<input name="postcode" maxlength="12" autocomplete="shipping postal-code" required value="${draft.postcode}">`)}
          </fieldset><div id="wBillingIssues"></div><div id="wBillingEditor"></div>` : ""}
        `}
        ${canLink && !resolutionVisible && !reviewing ? html`<button type="button" class="btn sm soft" data-sheet="shipping-link-open">Link existing booking</button>` : ""}
        ${shipping && !shipping.multiBox && !shipment && !archived && !reviewing && !linkOpen && !uncertain && !stale && row.status === "Ready" ? html`<details class="w-shipping-snapshot"><summary>Other delivery options</summary><p>For a parcel collected by another carrier, record its tracking link.</p><button type="button" class="btn soft" data-sheet="shipping-other">Use another courier</button><p>Delivered by us or a local courier with no tracking? Mark it dispatched with nothing else to enter.</p><button type="button" class="btn soft" data-sheet="shipping-local">Local delivery (no tracking)</button><p>If postage was bought in Click &amp; Drop and the parcel has already gone, record its tracking link and mark it dispatched.</p><button type="button" class="btn soft" data-sheet="shipping-manual">Mark dispatched without a scan</button></details>` : ""}
        ${canManual && (shipment || shipping.multiBox) ? html`<details class="w-shipping-snapshot" ${dispatchReview ? raw("open") : ""}><summary>${shipping.multiBox ? "All boxes gone but scans are incomplete?" : "Parcel gone but no Royal Mail scan?"}</summary><p>${shipping.multiBox ? "Confirm only after every box has left the Roastery. The customer’s email uses each box’s saved tracking link." : "If the parcel has left the Roastery and the scan isn’t coming through, mark it dispatched by hand."} Invoicing follows as usual.</p><button type="button" class="btn soft" data-sheet="shipping-manual">Mark dispatched without a scan</button></details>` : ""}
        ${shipping?.canReplaceLabel && !shipping.multiBox && !archived && !stale && !uncertain && !reviewing && !linkOpen ? html`<div id="wReplaceLabel" class="w-replace-label"></div>` : ""}
        </div><footer class="w-editor-footer"><p id="wErr" class="err" role="alert">${error}</p><div class="row w-actions"><button type="button" class="btn soft" data-sheet="shipping-back">${backLabel}</button>${done ? html`<button type="button" class="btn" data-sheet="parcel-done">Done</button>` : downloadNext ? html`<button type="button" class="btn" data-sheet="shipping-label">${svg("dl")}Download label PDF</button>` : (uncertain || !archived && (recorded || !shipping || recoveryOnly && !stale && shipping.enabled)) ? html`<button type="button" class="btn soft" data-sheet="shipping-refresh">${refreshText}</button>` : stale ? html`<button type="button" class="btn" data-sheet="shipping-back">Reload latest order</button>` : canBook && !heavy && !locationReview && !linkOpen ? html`<button type="submit" class="btn" ${reviewing && performance.now() < reviewReadyAt ? raw("disabled") : ""}>${reviewing ? "Request Royal Mail label" : "Review label request"}</button>` : ""}</div></footer></form>`, async (action, element) => {
        const form = element.closest("form");
        if (!form || form.dataset.whBusy) return;
        if (action === "shipping-other" && shipping && !shipping.multiBox && !shipping.shipment && !uncertain && !stale && row.status === "Ready") {
          cleanup(); dispatchOrder(row, undefined, () => royalMailShipping(row, returnToOrder, backLabel, null, hasDraft), true);
          return;
        }
        if (action === "shipping-local" && shipping && !shipping.multiBox && !shipping.shipment && !uncertain && !stale && row.status === "Ready") {
          cleanup(); dispatchOrder(row, "", () => royalMailShipping(row, returnToOrder, backLabel, null, hasDraft), false, false, true);
          return;
        }
        if (action === "shipping-manual" && canManual) {
          dispatchManually(shipping.multiBox);
          return;
        }
        if (action === "parcel-done" && done) { await finishParcelPreparation(hasDraft, element); return; }
        if (action === "shipping-back") { await back(); return; }
        if (action === "shipping-boxes") { capture(form); openBoxes(); return; }
        if (action === "shipping-billing-reset") {
          capture(form);billing=null;preflight=null;reviewedBooking=null;draw();return;
        }
        if (action === "shipping-billing-edit") {
          billing={...(billing || preflight?.billingDraft || recipientForLabel())};
          reviewing=false;preflight=null;draw();$("#wBillingEditor input")?.focus();return;
        }
        if (action === "shipping-edit") {
          preflight = null; reviewing = false; locationReview = null; locationSaved = false; draw();
          $('#wShippingFields input[name="weightGrams"]')?.focus();
          return;
        }
        if (action === "shipping-location-cancel") { locationReview = null; draw(); $("#wShippingReviewTitle")?.focus(); return; }
        if (action === "shipping-location-review" || action === "shipping-location-save") {
          if (!reviewing || recorded || uncertain || stale || !canBook || !destinationChanged()) return;
          await saveForm(form, async () => {
            if (action === "shipping-location-review") {
              const current = await api("GET", path + "/location");
              if (session !== getPackingSession() || !form.isConnected) return;
              locationReview = current;
            } else if (locationReview) {
              try {
                await api("PUT", path + "/location", { customerId: locationReview.customerId, locationId: locationReview.locationId,
                  ifVersion: locationReview.version, orderVersion: shipping.orderVersion, recipient });
              } catch (error) {
                if (error.status === 409 && session === getPackingSession() && form.isConnected) { locationReview = null; draw(error.message); return; }
                throw error;
              }
              if (session !== getPackingSession() || !form.isConnected) return;
              locationReview = null; locationSaved = true;
            }
            draw();
            ($("#wRoyalMailForm [data-sheet='shipping-location-cancel']") || $("#wShippingReviewTitle"))?.focus();
          });
          return;
        }
        if (action === "shipping-verify") {
          if (!canVerify) return;
          const trackingNumber = preparation.royalMailTrackingNumber(form.querySelector("#wShippingVerifyTracking").value);
          if (!form.querySelector("#wShippingVerifyConfirmed").checked || !trackingNumber) {
            form.querySelector("#wErr").textContent = "Check the recipient, address and parcel weight in Click & Drop, then enter the matching tracking number and tick the confirmation."; return;
          }
          await saveForm(form, async () => {
            const result = await api("POST", path + "/verify", { ifVersion: shipping.orderVersion, trackingNumber, confirmed: true });
            if (session !== getPackingSession() || !form.isConnected) return;
            if (!Number.isSafeInteger(result.orderVersion) || typeof result.enabled !== "boolean" || !Object.hasOwn(result, "shipment")) throw new Error("The verification could not be confirmed. Check the shipment again before using its label.");
            shipping = result; changed = true; draw();
          });
          return;
        }
        if (action === "shipping-link-open" && canLink) {
          capture(form);
          linkOpen = true; linkNumber = ""; linkError = ""; draw(); $("#wCarrierOrderNumber")?.focus();
          return;
        }
        if (action === "shipping-link-cancel") {
          linkOpen = false; draw(); $("#wRoyalMailForm [data-sheet='shipping-link-open']")?.focus();
          return;
        }
        if (action === "shipping-link-confirm" && canLink && linkOpen) {
          const input = form.querySelector("#wCarrierOrderNumber"), errorBox = form.querySelector("#wLinkError");
          const orderNumber = input.value.trim();
          if (!/^[1-9][0-9]{0,15}$/.test(orderNumber) || !Number.isSafeInteger(Number(orderNumber))) {
            errorBox.textContent = "Enter the positive numeric order number shown in Click & Drop."; input.focus(); return;
          }
          const replacement = form.querySelector("#wReplacementConnection");
          if (replacement && !replacement.checked) {
            errorBox.textContent = "Confirm that the replacement connection opens the original Click & Drop account and the parcel details match."; replacement.focus(); return;
          }
          await saveForm(form, async () => {
            errorBox.textContent = "";
            try {
              const result = await api("POST", path + "/link-order", { ifVersion: shipping.orderVersion, bookingVersion: shipping.bookingVersion,
                operation: shipping.linkOperation, orderNumber, ...(replacement ? {confirmReplacementConnection:true} : {}) });
              if (session !== getPackingSession() || !form.isConnected) return;
              if (result?.orderVersion !== row.version || Number(result.shipment?.orderId) !== Number(orderNumber) || !result.shipment?.reviewRequired) throw new Error("The match could not be confirmed. Reopen the order to check the linked shipment.");
              receive(result); changed = true; draw(); toast("Existing Royal Mail booking linked. Check its details before using the label.");
            } catch (error) {
              if (session !== getPackingSession() || !form.isConnected) return;
              linkError = error.status ? error.message : "The link could not be confirmed. Check the saved shipment before continuing.";
              // The link attempt may have reserved this fresh order, even if the carrier refused its number.
              try {
                const latest = await api("GET", path);
                if (session !== getPackingSession() || !form.isConnected) return;
                if (latest.orderVersion !== row.version || typeof latest.enabled !== "boolean" || !Object.hasOwn(latest, "shipment")) throw new Error();
                receive(latest); changed = true;
                linkOpen = latest.canLinkOrder === true; linkNumber = orderNumber;
                draw(linkOpen || latest.shipment?.orderId ? "" : linkError);
                if (linkOpen) $("#wCarrierOrderNumber")?.focus();
              } catch {
                if (session !== getPackingSession() || !form.isConnected) return;
                needsReload = true; linkOpen = false; draw("Reopen this order to check the saved shipment before continuing.");
              }
            }
          });
          return;
        }
        if (action === "shipping-copy-reference") {
          try {
            await navigator.clipboard.writeText(row.id);
            if (form.isConnected) toast("Order reference copied.");
          } catch {
            const reference = form.querySelector("#wLookupReference");
            if (reference?.isConnected) {
              const range = document.createRange();
              range.selectNodeContents(reference);
              document.getSelection()?.removeAllRanges();
              document.getSelection()?.addRange(range);
              toast("Order reference selected for copying.");
            }
          }
          return;
        }
        if (action === "shipping-copy") {
          await saveForm(form, async () => {
            if (!navigator.clipboard?.writeText) throw new Error("Copy is unavailable on this browser. Select the tracking number to copy it.");
            const verifiedNumber = async () => {
              if (!(await window.SC.ensureSession({ force: true })) || session !== getPackingSession() || !form.isConnected) throw new Error("Sign-in changed.");
              return shipping.shipment.trackingNumber;
            };
            try {
              // Starting the clipboard operation within the tap also supports Safari's user-gesture requirement.
              if (navigator.clipboard.write && window.ClipboardItem) await navigator.clipboard.write([new ClipboardItem({ "text/plain": verifiedNumber().then(value => new Blob([value], { type: "text/plain" })) })]);
              else await navigator.clipboard.writeText(await verifiedNumber());
            }
            catch { throw new Error("Could not copy the tracking number. Select the number to copy it manually."); }
            if (session !== getPackingSession() || !form.isConnected) return;
            element.textContent = "Copied"; element.setAttribute("aria-label", "Tracking number copied");
            setTimeout(() => { if (element.isConnected) { put(element, html`${svg("copy")}Copy`); element.setAttribute("aria-label", "Copy tracking number"); } }, 2500);
          });
          return;
        }
        if (action === "shipping-service-check") {
          if (!failed || lookupFailure || !shipping.bookingService || stale || uncertain) return;
          capture(form);
          const posted = { ifVersion: shipping.orderVersion, bookingVersion: shipping.bookingVersion, postcode: recipientForLabel().postcode, weightGrams: Number(draft.weightGrams) };
          const parcel = JSON.stringify(draft);
          await saveForm(form, async () => {
            serviceAdvice = "";
            const advice = form.querySelector("#wServiceAdvice");
            advice.hidden = false;
            advice.textContent = `Checking ${shipping.bookingService}…`;
            const key = shipping.bookingService;
            try {
              const result = await api("POST", path + "/service-check", posted);
              if (session !== getPackingSession() || !form.isConnected) return;
              capture(form);
              if (JSON.stringify(draft) !== parcel) return;
              if (result.bookingService !== key || ![true, false, null].includes(result.available) || typeof result.message !== "string" || !result.message) {
                throw new Error("The service result could not be confirmed.");
              }
              serviceAdvice = `${key} · ${posted.weightGrams.toLocaleString("en-GB")} g · ${posted.postcode}. ${result.message}`;
              advice.hidden = false; advice.textContent = serviceAdvice;
            } catch (error) {
              if (session !== getPackingSession() || !form.isConnected) return;
              capture(form);
              if (JSON.stringify(draft) !== parcel) return;
              serviceAdvice = ""; advice.textContent = ""; advice.hidden = true;
              if (error.status === 409) { needsReload = true; draw(error.message); } else throw error;
            }
          });
          return;
        }
        if (action === "shipping-label") {
          await saveForm(form, async () => {
            // Shared fetch verifies the Admin identity again before releasing private binary data.
            const response = await fetch(path + "/label", { cache: "no-store" });
            if (!response.ok) { const problem = await response.json().catch(() => ({})); throw new Error(problem.message || "The label is not available yet. Check the label request and try again."); }
            const pdf = await response.blob();
            if (pdf.type.split(";")[0] !== "application/pdf" || !pdf.size || pdf.size > 10 * 1024 * 1024 || await pdf.slice(0,5).text() !== "%PDF-") throw new Error("Royal Mail did not return a valid PDF label. Check the label request before trying again.");
            if (session !== getPackingSession() || !form.isConnected) return;
            const url = URL.createObjectURL(pdf), link = document.createElement("a");
            link.href = url; link.download = `Royal-Mail-${row.id}.pdf`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
            changed = true;
            try {
              const current = await api("GET", path);
              if (session === getPackingSession() && form.isConnected) {
                receive(current);
                draw();
                if (!hasDownloaded) $('#wRoyalMailForm [data-sheet="parcel-done"]')?.focus({preventScroll:true});
              }
            } catch {
              if (session === getPackingSession() && form.isConnected) draw("The PDF downloaded. Reopen the delivery to see its latest tracking status.");
            }
          });
          return;
        }
        if (action === "tracking-refresh" && canRefreshTracking) {
          const before = shipping, viewState = shippingViewState(form, element);
          await saveForm(form, async () => {
            try {
              const result = await api("POST", path + "/refresh-tracking", {}, AbortSignal.timeout(35_000));
              if (session !== getPackingSession() || route !== location.hash || !form.isConnected) return;
              if (royalMailTrackingUpdate(before, result)) {
                shipping = result;
                trackingFeedback = "";
              } else if (sameRoyalMailTracking(before, result) && result.orderVersion === before.orderVersion) {
                trackingFeedback = result.trackingWarning || "";
              }
            } catch (error) {
              if (session !== getPackingSession() || route !== location.hash || !form.isConnected) return;
              trackingFeedback = error.message;
            }
          });
          if (session === getPackingSession() && route === location.hash && form.isConnected) {
            trackingUntil = Date.now() + royalMailTrackingFastWindow;
            trackingDelay = 15_000;
            draw("", viewState);
          }
          return;
        }
        if (!["submit", "shipping-refresh"].includes(action)) return;
        capture(form);
        if (action === "submit" && (linkOpen || locationReview || !canBook || (shipping.shipment && shipping.shipment.state !== "failed") || uncertain || shipping.orderVersion !== row.version)) return;
        if (action === "submit" && !reviewing) {
          const input = form.elements.namedItem("postcode"), normal = recipientForLabel().postcode;
          input.setCustomValidity(/^(?:GIR 0AA|[A-Z]{1,2}[0-9][0-9A-Z]? [0-9][A-Z]{2})$/.test(normal) && !/^(?:BT|GY|JE|IM)/.test(normal) ? "" : "Enter a Great Britain postcode.");
          input.oninput = () => input.setCustomValidity("");
        }
        if (action === "submit" && (!form.reportValidity() || !Number.isSafeInteger(Number(draft.weightGrams)) || Number(draft.weightGrams) < 1)) return;
        if (action === "submit" && !reviewing) {
          const submit = form.querySelector('button[type="submit"]');
          if (!submit) return;
          const label = submit.textContent;
          await saveForm(form, async () => {
            submit.textContent = "Checking booking details…";
            const request = bookingBody();
            const sent = JSON.stringify(request);
            const result = SCWholesaleBoxes.checkReview(await api("POST", path + "/preflight", request));
            if (session !== getPackingSession() || !form.isConnected) return;
            capture(form);
            if (sent !== JSON.stringify(bookingBody())) { draw("The parcel details changed. Review them again."); return; }
            preflight = result;
            reviewing = result.ready;
            reviewedBooking = result.ready ? {...request,billingRevision:result.billingRevision} : null;
            if (!result.ready && result.issues.some(issue=>issue.field.startsWith("billing."))) billing = {...(billing || result.billingDraft || recipientForLabel())};
            reviewReadyAt = performance.now() + 450;
            draw(); ($("#wShippingReviewTitle") || $("#wBillingIssues [role=alert]"))?.focus();
          });
          if (submit.isConnected) {
            submit.textContent = label;
            requestAnimationFrame(() => {
              if (submit.isConnected && document.activeElement === document.body) submit.focus({ preventScroll: true });
            });
          }
          return;
        }
        if (action === "submit" && (!reviewedBooking || !preflight?.ready || performance.now() < reviewReadyAt)) return;
        await saveForm(form, async () => {
          try {
            const button = form.querySelector(action === "submit" ? 'button[type="submit"]' : '[data-sheet="shipping-refresh"]');
            if (button) button.textContent = action === "submit" ? "Requesting label…" : shipment?.orderId ? "Checking shipment…" : "Checking request…";
            // Lock before a request leaves: a lost response is recovered, never automatically rebooked.
            if (action === "submit") { uncertain = true; serviceAdvice = ""; }
            const result = await api(action === "submit" || shipping ? "POST" : "GET", path + (action === "shipping-refresh" && shipping ? "/refresh" : ""), action === "submit" ? reviewedBooking : action === "shipping-refresh" && shipping ? {} : undefined);
            if (session !== getPackingSession() || !form.isConnected) return;
            if (!Number.isSafeInteger(result.orderVersion) || typeof result.enabled !== "boolean" || !Object.hasOwn(result, "shipment")) throw new Error("The shipping result could not be confirmed. Check the existing request.");
            receive(result); uncertain = false; changed = true;
            if (result.shipment?.state === "failed") reviewing = false;
            draw();
          } catch (error) {
            if (session !== getPackingSession() || !form.isConnected) return;
            // A confirmed validation refusal has not created a job; uncertain/network failures stay recovery-only.
            if (action === "submit" && [400, 403, 404, 409, 422].includes(error.status)) uncertain = false;
            if (action === "submit" && [400, 422].includes(error.status)) {
              reviewing = false;
              // Some refusals are recorded against the order. Reload their status without resending postage.
              try {
                const latest = await api("GET", path);
                if (session !== getPackingSession() || !form.isConnected) return;
                if (Number.isSafeInteger(latest.orderVersion) && Object.hasOwn(latest, "shipment")) receive(latest);
              } catch { /* The form still shows the confirmed validation error. */ }
            }
            if (error.status === 409) needsReload = true;
            draw(error.message);
          }
        });
      });
      const form = $("#wRoyalMailForm"), controller = new AbortController(), scrim = $("#scrim");
      const track = form.querySelector("[data-shipping-track]");
      if (track) track.replaceChildren(packing.deliveryTrack(completed ? {...row, status:"Dispatched"} : row, shipping?.scanDispatch, hasDownloaded || shipping?.readyForHandover));
      // Replace label (shared/royal-mail-replace.js): cancel the old label in Click & Drop, then request a new one here.
      const replaceHost = form.querySelector("#wReplaceLabel");
      const drawReplace = () => {
        if (!replaceHost?.isConnected) return;
        replaceHost.replaceChildren(...SC.kids(SCRoyalMailReplace.section(replaceState, {can:true, busy:!!form.dataset.whBusy,
          send:body => api("POST", path + "/replace", {...body, ifVersion:shipping.orderVersion}),
          redraw:drawReplace,
          done:async () => {
            toast("Old label cancelled in Click & Drop. Request a new label.");
            try { const result = await api("GET", path); if (session !== getPackingSession() || !form.isConnected) return; receive(result); draw(); }
            catch (err) { if (session === getPackingSession() && form.isConnected) draw(err.message); }
          }})));
      };
      drawReplace();
      if (preflight) {
        const issue=SCWholesaleBoxes.issues(preflight,true);
        if (issue) {issue.tabIndex=-1;form.querySelector("#wBillingIssues")?.append(issue);}
        if (reviewing) form.querySelector("#wBillingSummary")?.append(SCWholesaleBoxes.preflightSummary(preflight,true));
      }
      if (billing && !reviewing) {
        const holder = form.querySelector("#wBillingEditor");
        if (holder) {
          holder.append(SCWholesaleBoxes.addressEditor("Billing address for this booking",billing),
            SC.el("button",{type:"button",class:"btn sm soft","data-sheet":"shipping-billing-reset"},"Use saved billing details"));
        }
      }
      if (!reviewing) for (const issue of preflight?.issues || []) {
        const [section,fieldName] = issue.field.split(".");
        const input = section === "billing" ? [...form.querySelectorAll("#wBillingEditor [data-address-field]")].find(node=>node.dataset.addressField===fieldName)
          : section === "recipient" || section === "parcel" ? form.elements.namedItem(fieldName) : null;
        if (input) {input.setAttribute("aria-invalid","true");input.setAttribute("aria-describedby","wBillingIssues");}
      }
      form.querySelector("#wCarrierOrderNumber")?.addEventListener("keydown", event => {
        if (event.key === "Enter") { event.preventDefault(); form.querySelector('[data-sheet="shipping-link-confirm"]')?.click(); }
      }, { signal: controller.signal });
      const advice = form.querySelector("#wServiceAdvice");
      if (advice) form.addEventListener("input", () => {
        serviceAdvice = ""; advice.textContent = ""; advice.hidden = true;
      }, { signal: controller.signal });
      if (reviewing && performance.now() < reviewReadyAt) setTimeout(() => {
        if (form.isConnected && !form.dataset.whBusy) form.querySelector('button[type="submit"]')?.removeAttribute("disabled");
      }, reviewReadyAt - performance.now());
      const current = () => session === getPackingSession() && route === location.hash && form.isConnected && !scrim.hidden;
      const stopTracking = !stale && canWatchRoyalMailTracking(shipping) && watchRoyalMailTracking({
        current, quickUntil: trackingUntil, delay: trackingDelay, check: async signal => {
          const before = shipping;
          const canApply = () => current() && !signal.aborted && !form.dataset.whBusy && !replaceState.open &&
            !linkOpen && !reviewing && shipping === before;
          if (!canApply()) return;
          const result = await api("GET", path + "?trackingOnly=1", undefined, signal);
          if (!canApply() || !royalMailTrackingUpdate(before, result)) return;
          shipping = result;
          trackingFeedback = "";
          draw(form.querySelector("#wErr").textContent, shippingViewState(form));
        },
      });
      trackingDelay = undefined;
      const observer = new MutationObserver(() => { if (!current()) cleanup(); });
      cleanup = () => { stopTracking && stopTracking(); controller.abort(); observer.disconnect(); };
      observer.observe($("#sheet"), { childList: true });
      window.addEventListener("hashchange", () => { if (!current()) cleanup(); }, { signal: controller.signal });
      if (viewState) {
        for (const [name, open] of viewState.details) {
          const detail = [...form.querySelectorAll("details")].find(node => node.className === name);
          if (detail) detail.open = open;
        }
        form.querySelector(".w-editor-body").scrollTop = viewState.scroll;
        if (viewState.focus) form.querySelector(viewState.focus)?.focus({ preventScroll: true });
      }
      document.addEventListener("keydown", event => { if (event.key !== "Escape" || !form.isConnected) return; event.preventDefault(); event.stopImmediatePropagation(); back(); }, { capture: true, signal: controller.signal });
      scrim.addEventListener("click", event => { if (event.target !== scrim || !form.isConnected) return; event.preventDefault(); event.stopImmediatePropagation(); back(); }, { capture: true, signal: controller.signal });
    }
    draw();
    const form = $("#wRoyalMailForm");
    try {
      const result = await api("GET", path);
      if (session !== getPackingSession() || !form.isConnected) return;
      if (!Number.isSafeInteger(result.orderVersion) || typeof result.enabled !== "boolean" || !Object.hasOwn(result, "shipment")) throw new Error("The shipping details could not be confirmed. Check again.");
      receive(result);
      if (targetBox && result.multiBox && result.orderVersion === row.version) openBoxes(); else draw();
    } catch (error) { if (session === getPackingSession() && form.isConnected) draw(error.message); }
  };
};
