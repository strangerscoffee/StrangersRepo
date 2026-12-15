// Native Admin → Wholesale view. Uses the admin shell, escaped templates and shared D1 wholesale APIs.
window.WholesaleAdmin = function ({ install, isActive, getSheetVersion, featureForRoute, wideOrders, orderListPath, navigationPath, api, html, raw, svg, put, head, openSheet, closeSheet, reload, toast, onNavigationChange = () => {}, onSectionChange = () => {}, onShippingViewChange = () => {}, onPaymentHub, closePaymentHubReceipt }) {
  const $ = (selector) => document.querySelector(selector);
  function orderStatusControl() {
    const select = $("#wOrderStatus");
    return select?.getClientRects().length ? select : $(`[data-act="wh-status"][data-id="${status}"]`);
  }
  const packing = window.SCWholesalePacking, preparation = window.SCWholesalePreparation;
  const featureOptions = { api, html, raw, svg, put, openSheet, closeSheet, reload, toast, confirmAction, revealFigures };
  const printUI = install(window.WholesalePrint, featureOptions);
  let invoiceUI, insightsUI, tabsUI, setupChecks, bikeCourierUI;
  let pendingRoastPlan = false;
  let customerTools = false, customerDirectory = false;

  async function confirmAction({ opener, ...options }) {
    if (!packing?.confirmAction) {
      toast("Confirmation couldn’t open. Reload Admin and try again.");
      return false;
    }
    const approved = await packing.confirmAction(options);
    if (!approved && opener) requestAnimationFrame(() => {
      if (document.activeElement === document.body && opener.isConnected && !opener.disabled) {
        opener.focus({ preventScroll: true });
      }
    });
    return approved;
  }

  async function loadFeature(group) {
    const session = packingSession, route = location.hash;
    await window.SCAdminAssets.load(group);
    if (session !== packingSession || !isActive() || route !== location.hash) return false;
    if (group === "wh-invoices") invoiceUI ??= install(window.WholesaleInvoices, { ...featureOptions, closePaymentHubReceipt });
    if (group === "wh-insights") insightsUI ??= install(window.WholesaleInsights, featureOptions);
    if (group === "wh-tabs") tabsUI ??= install(window.WholesaleTabs, featureOptions);
    if (group === "wh-bike") bikeCourierUI ??= install(window.WholesaleBikeCourier, featureOptions);
    if (group === "wh-checks") setupChecks ??= install(window.WholesaleRoyalMailChecks, featureOptions);
    return true;
  }
  async function useInvoices() {
    if (!await loadFeature("wh-invoices")) return false;
    if (!invoiceUI) toast("Payment Hub couldn’t start. Reload Admin to try again.");
    return Boolean(invoiceUI);
  }
  const unavailable = (feature, inSheet = false) => html`<div class="group glass" role="alert"><div class="item has-action"><span class="tx">${feature} couldn’t start.</span><button class="btn soft" type="button" ${raw(inSheet ? 'data-sheet="reload-admin"' : 'data-act="reload-admin"')}>Reload Admin</button></div></div>`;
  // Picking orders to print: while on, tapping an order ticks it instead of opening it.
  let picking = false; const picked = new Set();
  // Batch actions on the picked orders: {status, confirm} while asking, {running, done, total} while saving.
  let batch = null;
  const FLOW = ["New", "Preparing", "Ready", "Dispatched"];
  const bikeOrder = row => row.delivery === "Local bike delivery";
  const deliveredOrder = row => bikeOrder(row) || /^(delivery|courier)$/i.test(row.delivery);
  const movable = (row, to) => {
    if (bikeOrder(row) && (to === "Ready" || to === "Dispatched" && (row.status !== "Ready" || !row.bikeParcel))) return false;
    return row.preview === false && FLOW.includes(row.status) && FLOW.indexOf(row.status) < FLOW.indexOf(to) && !(to === "Dispatched" && canShipRoyalMail(row));
  };
  const wholesaleMenus = ".w-print-menu[open], .ins-tools[open]";
  document.addEventListener("click", event => {
    for (const menu of document.querySelectorAll(wholesaleMenus)) {
      if (!menu.contains(event.target)) menu.open = false;
      else if (event.target.closest("[data-act]")) {
        menu.open = false;
        menu.querySelector("summary").focus({ preventScroll: true });
      }
    }
  });
  document.addEventListener("focusin", event => {
    for (const menu of document.querySelectorAll(wholesaleMenus)) if (!menu.contains(event.target)) menu.open = false;
  });
  document.addEventListener("keydown", event => {
    const menu = $(wholesaleMenus);
    if (event.key === "Escape" && menu) {
      menu.open = false;
      menu.querySelector("summary").focus({ preventScroll: true });
    }
  });
  const money = (pence) => new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(pence / 100);
  const orderTotal = (row) => Number.isSafeInteger(row.totalPence) ? money(row.totalPence) : "Unavailable";
  const weight = (grams) => `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 }).format(grams / 1000)} kg`;
  const shortId = (id) => id.slice(0, 20);
  const date = (ms) => new Date(ms).toLocaleString("en-GB", { timeZone: "Europe/London", year: "numeric", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  let tab = "orders", status = "open", approval = "all", query = "", data = null, timer, sequence = 0, emailDraft = null, emailHealthToken = 0;
  let packingSheetRow = null, packingSheetBack = null;
  const orderQueueLabels = {
    prepare: "to prepare", ready: "ready to dispatch", "due-prepare": "to prepare today", "due-ready": "ready to dispatch today",
    "late-dispatch": "late dispatch", "standing-requests": "standing order requests",
  };
  let orderQueue = "", previewOrder = "", packingOrder = "", hideOrderPreview = false;
  // Orders list newest first by default (the owner's request, 23 Nov 2026), on every screen; the column headings change
  // it. The Dispatched list keeps newest dispatched first unless a heading is tapped (sortChosen).
  let dispatchScope = "all", deliveryMethod = "all", orderSort = "ordered", sortChosen = false, packingSession = 0;
  wideOrders.addEventListener("change", () => {
    if (!$("#wOrdersTitle")) return;
    orderPages = 1;
    reload();
  });
  let orderPages = 1, customerPages = 1, loadingMore = false;
  let royalMailConfig = null, royalMailBusy = false, royalMailNeedsReload = false, royalMailIssue = "", royalMailFeedback = "", royalMailGeneration = 0;
  let dispatchQueue = null, dispatchHost = null, dispatchStage = "all", shippingView = "queue";
  let collection = null, collectionHost = null, collectionRequestedOnly = false;
  let labelsLibrary = null, labelsHost = null, labelsState = null;
  let attention = null, attentionHost = null;
  let trackedParcels = null, trackingHost = null;
  const shippingViews = { queue: "Dispatch queue", attention: "Delivery issues", labels: "Labels", settings: "Shipping settings", checks: "Setup checks" };
  const validShippingView = view => view === "tracking" || view === "collection" || Object.hasOwn(shippingViews, view);
  const sectionGroups = [
    ["Order management", [["orders", "Orders & dispatch", "doc"], ["customers", "Customers", "people"], ["royal-mail", "Royal Mail", "tune"], ["bike-courier", "Bike courier", "bag"]]],
    ["Catalogue and reporting", [["catalogue", "Coffee catalogue", "coffee"], ["custom", "Custom coffees", "pen"], ["insights", "Insights", "pulse"]]],
  ];
  const sections = sectionGroups.flatMap(([, group]) => group);
  const sectionMenu = sectionGroups.map(([title,group]) => [title,group.filter(([id]) => id !== "royal-mail")]);
  const menuSection = () => tab === "royal-mail" ? "orders" : tab;
  const pendingReviews = () => data?.stats?.pendingAccounts ?? data?.accounts?.filter((row) => row.approvalStatus === "pending").length ?? 0;
  function navigation({ active = true } = {}) {
    const pending = pendingReviews();
    return html`${sectionMenu.flatMap(([,group])=>group).map(([id, label]) => html`<span class="nav-wholesale-item"><button class="nav nav-wholesale-child" type="button" data-act="wh-tab" data-id="${id}" aria-current="${active && menuSection() === id ? "page" : "false"}">${label}</button>${id === "customers" && pending > 0 ? html`<button class="nav-wholesale-review" type="button" data-act="wh-pending" aria-label="${pending} ${pending === 1 ? "account awaits" : "accounts await"} review">${pending}</button>` : ""}</span>`)}`;
  }
  function openNavigation(opener, onSelect) {
    openSheet(html`<div class="w-section-list">
      <div class="w-section-handle" aria-hidden="true"></div>
      <div class="w-section-head"><h2 id="sheetTitle">Wholesale sections</h2><button class="w-section-close" type="button" data-sheet="close" aria-label="Close sections">${svg("x")}</button></div>
      ${sectionMenu.map(([title, group]) => html`<section class="w-section-group" aria-label="${title}">
        <h3 class="side-label">${title}</h3>
        <div class="group">
          ${group.map(([id, label, icon]) => html`<button class="item" type="button" data-sheet="${id}" aria-current="${menuSection() === id ? "page" : "false"}">${svg(icon)}<span>${label}</span>${menuSection() === id ? svg("ok") : ""}</button>`)}
        </div>
      </section>`)}
    </div>`, (id) => {
      closeSheet();
      if (id !== tab) return onSelect(id);
    }, opener);
  }
  function mountSettingsChecks() {
    const host = $("#wRoyalMailChecks");
    if (host) setupChecks?.mount(host);
  }
  function syncNavigation(desktop, active = true, settingsChecks = false, dispatchFocus) {
    if (!active) { releaseTracking(); releaseAttention(); releaseDispatchQueue(); releaseCollection(); releaseLabels(); if (settingsChecks) mountSettingsChecks(); else setupChecks?.unmount(); return; }
    const checksHost = tab === "royal-mail" && shippingView === "checks" ? $("#wRoyalMailChecks") : null;
    if (checksHost) setupChecks?.mount(checksHost);
    else setupChecks?.unmount();
    const queueHost = tab === "royal-mail" && shippingView === "queue" ? $("#wDispatchQueue") : null;
    if (dispatchHost !== queueHost) {
      releaseDispatchQueue();
      if (queueHost && window.SCDispatchQueue) {
        dispatchHost = queueHost;
        dispatchQueue = window.SCDispatchQueue.mount(queueHost, {
          initialStage: dispatchStage,
          restore: dispatchFocus,
          load: params => api("GET", "/api/admin/wholesale/dispatch-queue?" + params),
          onAction: entry => openDispatchTask(entry),
          onManualDispatch: (entry, opener) => openDispatchTask(entry, opener),
        });
      }
    }
    const handoverHost = tab === "royal-mail" && shippingView === "collection" ? $("#wCollectionHandover") : null;
    if (handoverHost !== collectionHost) {
      releaseCollection();
      if (handoverHost && window.SCCollectionHandover) {
        const path = "/api/admin/wholesale/handover";
        const activeVisit = () => handoverHost.isConnected && handoverHost === collectionHost && isActive();
        collectionHost = handoverHost;
        collection = window.SCCollectionHandover.mount(handoverHost, {
          role: "admin", requestedOnly: collectionRequestedOnly,
          load: (params, signal) => api("GET", path + "?" + params, undefined, signal),
          submit: (body, signal) => {
            if (!activeVisit()) throw new Error("Open Daily collection again before confirming the handover.");
            return api("POST", path, body, signal);
          },
          onChange: () => { if (activeVisit()) onNavigationChange(); },
        });
      }
    }
    const issuesHost = tab === "royal-mail" && shippingView === "attention" ? $("#wDeliveryIssues") : null;
    if (issuesHost !== attentionHost) {
      releaseAttention();
      if (issuesHost && window.SCRoyalMailAttention) {
        attentionHost = issuesHost;
        attention = window.SCRoyalMailAttention.mount(issuesHost, {
          load: (params,signal) => api("GET","/api/admin/wholesale/royal-mail/attention?" + params,undefined,signal),
          open: openDeliveryIssue,
        });
      }
    }
    const tracker = tab === "royal-mail" && shippingView === "tracking" ? $("#wTrackedParcels") : null;
    if (tracker !== trackingHost) {
      releaseTracking();
      if (tracker && window.SCTrackedParcels) {
        trackingHost = tracker;
        trackedParcels = window.SCTrackedParcels.mount(tracker, (params, signal) =>
          api("GET", "/api/admin/wholesale/royal-mail/tracked-parcels?" + params, undefined, signal));
      }
    }
    const libraryHost = tab === "royal-mail" && shippingView === "labels" ? $("#wLabelLibrary") : null;
    if (libraryHost !== labelsHost) {
      releaseLabels();
      if (libraryHost && window.SCRoyalMailLabels) {
        labelsHost = libraryHost;
        labelsLibrary = window.SCRoyalMailLabels.mount(libraryHost, {
          initialState: labelsState,
          onOpenShipping: openLabelRequest,
          load: (params, signal) => api("GET", "/api/admin/wholesale/royal-mail/labels?" + params, undefined, signal),
        });
      }
    }
    const journey = $("#wAdminPreviewJourney");
    if (tab === "orders" && journey && wideOrders.matches && !hideOrderPreview && !journey.dataset.mounted) hydrateJourney(packingRow(journey.dataset.id), journey);
    const checklist = $("#wPackChecklist");
    if (tab === "orders" && checklist && !checklist.hasChildNodes()) mountPacking(checklist);
    const stages = $(".w-preview-stages");
    if (stages && !stages.hasChildNodes()) mountStages(stages);
    const host = $("#wSectionsHost");
    if (!host) return;
    const pending = pendingReviews();
    const key = JSON.stringify([desktop, tab, pending]);
    if (host.dataset.navigation === key) return;
    host.dataset.navigation = key; host.hidden = desktop;
    const current = sections.find(([id]) => id === menuSection())?.[1];
    put(host, desktop ? html`` : html`
      <div class="w-section-picker">
        <button id="wSection" class="glass" type="button" data-act="wh-sections" aria-haspopup="dialog" aria-controls="sheet" aria-label="Wholesale section: ${current}">
          ${svg("grid")}<span class="w-section-value">${current}</span>${svg("chev")}
        </button>
        ${pending ? html`<button class="btn sm soft" type="button" data-act="wh-pending">${pending} awaiting review</button>` : ""}
      </div>`);
  }
  function workspaceState() {
    return { tab, status, approval, query, customerTools, orderQueue, orderPages, customerPages, previewOrder, packingOrder, hideOrderPreview, dispatchScope, deliveryMethod, orderSort, sortChosen, shippingView, collectionRequestedOnly, labels: labelsLibrary?.state ?? labelsState, dispatchStage: dispatchQueue?.stage ?? dispatchStage, insights: insightsUI?.state() };
  }
  function restoreWorkspace(saved) {
    if (!saved || !sections.some(([id]) => id === saved.tab)) return;
    clearTimeout(timer);
    customerTools = saved.tab === "customers" && saved.customerTools === true;
    ({ tab, status, approval, query, orderQueue, orderPages, customerPages, previewOrder, packingOrder, hideOrderPreview, dispatchScope, deliveryMethod = "all", orderSort, sortChosen = false } = saved);
    releaseTracking(); releaseAttention(); releaseDispatchQueue(); releaseCollection(); releaseLabels(); labelsState = saved.labels || null; shippingView = validShippingView(saved.shippingView) ? saved.shippingView : saved.shippingSettingsOpen ? "settings" : "queue"; dispatchStage = saved.dispatchStage || "all";
    collectionRequestedOnly = shippingView === "collection" && saved.collectionRequestedOnly === true;
    insightsUI?.restore(saved.insights);
  }

  function selectSection(id, { pending = false, queue = "", resetStatus = false, tools = false } = {}) {
    if (!sections.some(([value]) => value === id)) return false;
    customerTools = id === "customers" && tools;
    if (tab !== id) { releaseTracking(); releaseAttention(); releaseDispatchQueue(); releaseCollection(); releaseLabels(); labelsState = null; shippingView = "queue"; dispatchStage = "all"; collectionRequestedOnly = false; }
    clearTimeout(timer); pendingRoastPlan = false; tab = id; query = ""; previewOrder = packingOrder = ""; dispatchScope = deliveryMethod = "all"; approval = pending && id === "customers" ? "pending" : "all"; orderPages = customerPages = 1;
    orderQueue = id === "orders" && Object.hasOwn(orderQueueLabels, queue) ? queue : "";
    if (orderQueue || resetStatus) status = "all";
    onNavigationChange(); return true;
  }
  const quickBusy = new Set(), orderErrors = new Map();
  const nextStatus = (row) => row.preview === false ? ({ New: "Preparing", Preparing: "Ready", Ready: "Dispatched" }[row.status] || null) : null;
  const customer = (id) => data?.customers?.find((row) => row.id === id);
  const isCustomCoffee = (coffee) => coffee.customerOnly === true || !!coffee.whiteLabel?.length;
  const assignedNames = (coffee) => (coffee.whiteLabel || []).map(id => (data.customerNames || data.customers).find(row => row.id === id)?.business).filter(Boolean);
  const accountFor = (id) => data.accounts.find((row) => row.customerId === id);
  const pill = (value) => html`<span class="pill ${["New", "Pending review", "Out of stock", "Needs customers"].includes(value) ? "warn" : ["Ready", "Active", "In stock"].includes(value) ? "ok" : ["Cancelled", "On hold", "Declined"].includes(value) ? "bad" : ""}">${value}</span>`;
  // In the order list (the queue's narrow Status column, and the right-hand side of each order on phones and iPads) the
  // long Royal Mail stages take a shorter name (the owner's reports, 5 Dec 2026: "Awaiting Royal Mail scan" was cut off);
  // the full name stays on hover and for screen readers, and in the order preview and details.
  const SHORT_STAGE = { tracking: "Awaiting scan", checking: "Checking" };
  function orderPill(row, compact = false) {
    const step = preparation.dispatchStep(row);
    if (step && compact && SHORT_STAGE[step.stage]) return html`<span class="pill fulfil-state" data-stage="${step.stage}" title="${step.stageLabel}"><span aria-hidden="true">${SHORT_STAGE[step.stage]}</span><span class="sc-sr-only">${step.stageLabel}</span></span>`;
    if (step) return html`<span class="pill fulfil-state" data-stage="${step.stage}">${step.stageLabel}</span>`;
    const label = row.status === "Dispatched" && preparation.royalMailDeliveredLabel(row.deliveryProgress);
    return label ? html`<span class="pill ${label === "Delivered" ? "ok" : "w-partial-delivery"}">${label}</span>` : pill(row.status);
  }
  function dispatchReferences(row) {
    if (row.status !== "Dispatched" || !Array.isArray(row.trackingNumbers)) return "";
    return trackingReferences(row.trackingNumbers);
  }
  function trackingReferences(numbers) {
    return numbers.map((number, index) => html`<div class="kv w-dispatch-reference">
      <span>${numbers.length === 1 ? "Royal Mail tracking number" : `Box ${index + 1} tracking number`}</span>
      <a class="link num" href="${preparation.royalMailTrackingUrl(number)}" target="_blank" rel="noopener noreferrer">${number}</a>
    </div>`);
  }
  function bikeParcelSummary(row) {
    if (!bikeOrder(row) || !row.bikeParcel) return "";
    const { boxes, weightGrams } = row.bikeParcel;
    return html`<div class="kv"><span>Packed parcel</span><strong>${boxes} ${boxes === 1 ? "box" : "boxes"} · ${weightGrams / 1000} kg</strong></div>`;
  }
  // Dispatch day and standing order (src/wholesaleStanding.ts).
  const EVERY = [[1, "Every week"], [2, "Every 2 weeks"], [4, "Every 4 weeks"], ["month", "Every month (same date)"]];
  const requestedStanding = (row) => row.standingRequest?.status === "requested" && !row.standing;
  const today = () => window.SC?.londonToday?.() || new Date().toISOString().slice(0, 10);
  const day = (iso) => new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const everyText = (n) => n === "month" ? "every month" : n === 1 ? "every week" : `every ${n} weeks`;
  const scheduleOf = (form) => form.querySelector("#wDispatchDate") ? { dispatchDate: form.querySelector("#wDispatchDate").value || null, every: form.querySelector("#wStanding").checked ? (form.querySelector("#wEvery").value === "month" ? "month" : Number(form.querySelector("#wEvery").value)) : 0 } : undefined;
  const draftOf = (form, row) => ({ status: form.querySelector("#wStatus").value, customerId: row.preview === false ? row.customerId : form.querySelector("#wCustomer").value || null, note: form.querySelector("#wNote").value, trackingUrl: form.querySelector("#wTrackingUrl").value, schedule: scheduleOf(form), ...(form.querySelector("#wBikeBoxes") ? { boxes: form.querySelector("#wBikeBoxes").value, packedKg: form.querySelector("#wBikeKg").value, requirePacked: form.hasAttribute("data-require-packed") } : {}) });
  function hasOrderEdits(row, draft) {
    return draft.status !== row.status || draft.note !== (row.note || "") || draft.trackingUrl !== (row.trackingUrl || "") ||
      (draft.schedule?.dispatchDate || null) !== (row.dispatchDate || null) || (draft.schedule?.every || 0) !== (row.standing?.every || 0);
  }
  // "250 g £6.50 · 1 kg £21.50", or "1 kg bags only £21.50" for a coffee sold in one size.
  const sizesText = (p) => p.packs?.length === 1 ? (p.packs[0] === "kilo" ? `1 kg bags only ${money(p.prices.kilo)}` : `250 g bags only ${money(p.prices.quarter)}`) : `250 g ${money(p.prices.quarter)} · 1 kg ${money(p.prices.kilo)}`;
  const field = (label, input) => html`<label class="field"><span class="fl">${label}</span>${input}</label>`;
  const buttons = (label) => html`<p class="err" id="wErr" role="alert"></p><div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn" type="submit">${label}</button></div>`;
  const editorHead = (title, close = "") => html`<header class="w-editor-head"><h2 id="sheetTitle" tabindex="-1">${title}</h2>${close ? html`<button class="btn soft" type="button" data-sheet="close" aria-label="${close}">${svg("x")}</button>` : ""}</header>`;
  const note = html`<p class="hint">Manage payment and invoicing according to the customer’s agreed terms.</p>`;
  const {grindFor,decafLine,coffeeColour,coffeeFill,coffeeStyle} = preparation || {};
  const matches = (value) => value.toLowerCase().includes(query.toLowerCase().trim());
  const minimumKg = () => `${(data?.minimumOrderGrams || 6000) / 1000} kg`;
  const termsFor = (row) => data.paymentTermChoices.find((term) => term.id === row.paymentTerms)?.label || "To be agreed";
  const search = (label, placeholder) => html`<label class="search">${svg("search")}<input id="wq" type="search" maxlength="120" aria-label="${label}" placeholder="${placeholder}" value="${query}"></label>`;
  const resultCount = (loaded, total, noun) => `${loaded < total ? loaded + " of " + total : total} ${total === 1 ? noun : noun + "s"}`;
  const emptyState = (icon, title, text, filtered = false) => html`<div class="w-empty"><span class="ic mut">${svg(icon)}</span><h3>${title}</h3><p>${text}</p>${filtered ? html`<button class="btn soft" type="button" data-act="wh-clear">Clear filters</button>` : ""}</div>`;
  function listing(id, title, count, tools, contents, footer, actions = "") {
    const orders = id === "wOrdersTitle";
    const heading = html`<h2 id="${id}">${title}</h2>`;
    const result = html`<span class="w-result-count">${count}</span>`;
    return html`<section class="w-list-panel glass ${orders ? "w-orders-panel" : id === "wCustomersTitle" ? "w-customer-directory" : "w-catalogue-directory"}" aria-labelledby="${id}"><header class="w-list-header">
      ${orders ? html`<div class="w-queue-heading">${heading}${result}</div>` : heading}
      <div class="w-header-actions">${orders ? "" : result}${actions}</div></header><div class="w-panel-tools">${tools}${query.trim() || (tab === "orders" && (!["all","open"].includes(status) || orderQueue || dispatchScope !== "all" || deliveryMethod !== "all")) || (tab === "customers" && approval !== "all") ? html`<div class="w-active-filters"><span>Filtered results${orderQueue ? ` · Customer orders: ${orderQueueLabels[orderQueue]}` : ""}${query.trim() ? ` · “${query.trim()}”` : ""}</span><button class="btn sm soft" type="button" data-act="wh-clear">Clear filters</button></div>` : ""}</div><div class="group w-record-list">${contents}</div>${footer}</section>`;
  }
  const merge = (first, next) => [...new Map([...first, ...next].map((row) => [row.id, row])).values()];
  const packingRow = id => data?.orders?.find(order => order.id === id) || (data?.packingSelection?.id === id ? data.packingSelection : packingSheetRow?.id === id ? packingSheetRow : null);

  function orderQuery() {
    const params = new URLSearchParams({ workspace: "1", fulfilment: "1" });
    if (orderQueue) params.set("queue", orderQueue);
    if (query.trim()) params.set("q", query.trim());
    if (status !== "all") params.set("status", status);
    if (dispatchScope !== "all") params.set("dispatch", dispatchScope);
    if (deliveryMethod !== "all") params.set("method", deliveryMethod);
    if (sortChosen) params.set("sort", orderSort);
    return params;
  }
  const fetchOrderPage = params => api("GET", orderListPath(params));
  function appendOrderPage(current, next) {
    return { ...current, ...next, orders: merge(current.orders, next.orders),
      customers: merge(current.customers, next.customers), productColours: merge(current.productColours, next.productColours) };
  }
  async function orderWorkspace(visit, read) {
    const params = orderQuery();
    let result = await read(orderListPath(params));
    // Returning to a saved route or refreshing after a write rebuilds its visible pages from current records.
    for (let page = 1; page < orderPages && result.nextCursor && visit === sequence && isActive(); page++) {
      params.set("cursor", result.nextCursor);
      result = appendOrderPage(result, await read(orderListPath(params)));
    }
    const active = $("#wPackSheet")?.dataset.id || packingOrder;
    if (active && !result.orders.some(row => row.id === active) && visit === sequence && isActive()) {
      const selected = await read(orderListPath(new URLSearchParams({ workspace: "1", q: active })));
      result.packingSelection = selected.orders.find(row => row.id === active);
      result.customers = merge(result.customers, selected.customers);
      result.productColours = merge(result.productColours, selected.productColours);
    }
    return result;
  }
  async function customerWorkspace() {
    const params = new URLSearchParams();
    if (query.trim()) params.set("q", query.trim());
    if (approval !== "all") params.set("approval", approval);
    const snapshot = await api("GET", "/api/admin/wholesale");
    let rows = snapshot.customers, accounts = snapshot.accounts, cursor = snapshot.customerCursor, count = snapshot.counts.customer || 0;
    if (params.size) {
      const first = await api("GET", "/api/admin/wholesale/customers?" + params);
      rows = first.customers; cursor = first.nextCursor; count = first.count;
      accounts = merge(accounts, first.accounts);
    }
    for (let page = 1; page < customerPages && cursor; page++) {
      params.set("cursor", cursor);
      const next = await api("GET", "/api/admin/wholesale/customers?" + params);
      rows = merge(rows, next.customers); cursor = next.nextCursor; count = next.count;
      accounts = merge(accounts, next.accounts);
    }
    return { ...snapshot, customers: rows, accounts, nextCursor: cursor, matchingCount: count };
  }
  async function saveForm(form, work) {
    if (!form?.isConnected || form.dataset.whBusy) return;
    form.dataset.whBusy = "1";
    form.setAttribute("aria-busy", "true");
    const controls = [...form.querySelectorAll("button:enabled")];
    controls.forEach((button) => { button.disabled = true; });
    const error = form.querySelector("#wErr");
    if (error) error.textContent = "";
    try { await work(); }
    catch (problem) {
      if (form.isConnected && error) { error.textContent = problem.message; error.scrollIntoView({ block: "nearest" }); }
      else toast(problem.message);
    } finally {
      delete form.dataset.whBusy; form.removeAttribute("aria-busy");
      controls.forEach((button) => { if (button.isConnected) button.disabled = false; });
    }
  }

  async function view(read) {
    const current = ++sequence, section = tab, settingsGeneration = royalMailGeneration;
    if (section === "customers") {
      const route = location.hash;
      const meta = await read(navigationPath).catch(() => null);
      if (current !== sequence || !isActive() || location.hash !== route) return html``;
      customerDirectory = meta?.customerDirectory === true;
      if (customerDirectory && !customerTools) {
        location.replace("#crm/customers?source=wholesale" + (approval === "pending" ? "&status=pending" : ""));
        return html``;
      }
    }
    const dedicated = ["insights", "bike-courier"].includes(section);
    const feature = featureForRoute(section, shippingView);
    if (feature && (!await loadFeature(feature) || current !== sequence)) return html``;
    if (section === "insights" && pendingRoastPlan) { insightsUI?.openRoastPlan(); pendingRoastPlan = false; }
    if ((!preparation && ["orders", "customers", "custom", "catalogue"].includes(section)) || (!packing && section === "orders")) {
      return workspace(section, unavailable(sections.find(([id]) => id === section)[1]));
    }
    if (dedicated) {
      const sectionUI = section === "insights" ? insightsUI : bikeCourierUI;
      const navigation = read(navigationPath).catch(() => null);
      const [meta, content] = await Promise.all([navigation, sectionUI ? sectionUI.view(read) : unavailable(sections.find(([id]) => id === section)[1])]);
      if (current !== sequence || !isActive()) return html``;
      const count = meta?.pendingAccounts;
      data = { stats: { pendingAccounts: Number.isSafeInteger(count) && count >= 0 ? count : pendingReviews() } };
      onNavigationChange();
      return workspace(section, content);
    }
    let snapshot;
    if (section === "orders") snapshot = await orderWorkspace(current, read);
    else if (section === "customers") snapshot = await customerWorkspace();
    else if (section === "royal-mail") snapshot = { stats: data?.stats, accounts: data?.accounts };
    else snapshot = await api("GET", "/api/admin/wholesale");
    if (current !== sequence || !isActive()) return html``;
    if (section === "custom") snapshot.customerNames = (await api("GET", "/api/admin/wholesale/customers/names")).customers;
    if (section === "customers") snapshot.invites = (await api("GET", "/api/admin/wholesale/customers/invites")).invites;
    if (section === "royal-mail" && shippingView === "settings" && !royalMailBusy) {
      try { snapshot.royalMail = checkedRoyalMailConfig(await api("GET", "/api/admin/wholesale/royal-mail")); }
      catch (error) { snapshot.royalMailIssue = error.message; }
    }
    if (current !== sequence || !isActive()) return html``;
    data = snapshot;
    if (section === "royal-mail" && shippingView === "settings" && !royalMailBusy && settingsGeneration === royalMailGeneration) {
      if (snapshot.royalMail?.version !== royalMailConfig?.version) royalMailFeedback = "";
      royalMailConfig = snapshot.royalMail || null; royalMailIssue = snapshot.royalMailIssue || ""; royalMailNeedsReload = !!royalMailIssue;
    }
    onNavigationChange();
    const content = section === "orders" ? orderContent()
      : section === "customers" ? html`${window.SCCustomerImport ? "" : unavailable("QuickBooks customer import")}${customers()}`
      : section === "royal-mail" ? shippingPanel()
      : catalogue();
    if (current !== sequence) return html``;
    return workspace(section, content);
  }
  const hubHref = (view, params) => "#payment-hub/" + view + (params ? "?" + new URLSearchParams(params) : "");
  const receiptSyncHref = "#payment-hub/payments?tool=receipt-sync";

  function paymentHubMast(view) {
    const syncLabel = html`<span class="ph-sync-dot" aria-hidden="true"></span><span class="ph-sync-label" data-sync-heading>Receipt sync</span><span class="ph-sync-icon" aria-hidden="true">${svg("refresh")}</span>`;
    return html`<div class="ph-shell-head">
      <header class="ph-mast">
        <div class="ph-brand"><span class="ph-mark ph-mark-wide" aria-hidden="true">S</span>
          <button type="button" class="ph-admin-nav ph-admin-desktop" aria-label="Admin navigation" aria-expanded="false" aria-controls="sideNav"><span class="ph-mark" aria-hidden="true">S</span></button>
          <button type="button" class="ph-admin-nav ph-admin-mobile" aria-label="Admin navigation" data-go="more"><span class="ph-mark" aria-hidden="true">S</span></button>
          <h1>Payment Hub</h1></div>
        <button id="phFindPage" type="button" class="ph-mast-search" data-act="find-page" aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K" aria-label="Search Admin">${svg("search")}</button>
        ${view === "payments" ? html`<button id="phPaymentSyncToggle" type="button" class="ph-sync-toggle" data-act="wh-invoice-payment-sync-open" aria-controls="phPaymentCoverage" aria-expanded="false">${syncLabel}</button>`
          : html`<details class="ph-mast-sync" data-preserve-open="ph-mast-sync"><summary class="ph-sync-toggle">${syncLabel}</summary>
            <div class="ph-sync-strip"><div data-ph-mast-status aria-live="polite">Checking QuickBooks receipt coverage…</div><a href="${receiptSyncHref}">View receipt sync</a></div>
          </details>`}
        ${privacyToggle(true)}
      </header>
      ${invoiceUI.navigation(view)}
    </div>`;
  }

  function mountHubAdminNavigation(host) {
    const trigger = host.querySelector(".ph-admin-desktop"), sidebar = document.querySelector(".app>.side");
    if (!trigger || !sidebar) return;
    const controller = new AbortController(), options = {signal:controller.signal};
    const open = () => trigger.getAttribute("aria-expanded") === "true";
    const close = (restore = false) => {
      trigger.setAttribute("aria-expanded", "false");
      if (restore) trigger.focus({preventScroll:true});
    };
    trigger.addEventListener("click", () => {
      if (open()) { close(); return; }
      trigger.setAttribute("aria-expanded", "true");
      sidebar.querySelector('[aria-current="page"],button')?.focus({preventScroll:true});
    }, options);
    document.addEventListener("click", event => {
      if (open() && !sidebar.contains(event.target) && !trigger.contains(event.target)) close();
    }, options);
    document.addEventListener("focusin", event => {
      if (open() && !sidebar.contains(event.target) && !trigger.contains(event.target)) close();
    }, options);
    document.addEventListener("keydown", event => {
      if (open() && event.key === "Escape") close(true);
    }, options);
    return () => controller.abort();
  }

  function mountHubSync(host) {
    const receiptSync = host.querySelector(".ph-mast-sync");
    if (!receiptSync) return;
    const summary = receiptSync.querySelector("summary");
    const heading = summary.querySelector("[data-sync-heading]");
    const details = receiptSync.querySelector("[data-ph-mast-status]");
    const controller = new AbortController(), {signal} = controller;
    const current = () => receiptSync.isConnected && !signal.aborted;
    const london = {timeZone:"Europe/London"};
    function show({company, sync}) {
      const connected = company?.status === "connected";
      const running = connected && ["running", "queued", "retry"].includes(sync?.activity);
      const synced = connected && sync?.lastSuccessAt && !sync.stale && !sync.pending && !sync.lastError && sync.activity !== "attention";
      const time = synced ? new Date(sync.lastSuccessAt).toLocaleTimeString("en-GB", {...london, hour:"2-digit", minute:"2-digit"}) : "";
      heading.textContent = synced ? `Synced ${time}` : running ? "Syncing" : "Receipt sync";
      summary.dataset.syncTone = synced ? "ok" : connected && !running ? "warn" : "mut";
      const last = sync?.lastSuccessAt ? `Last successful sync ${date(sync.lastSuccessAt)}.` : "";
      const day = value => new Date(value).toLocaleDateString("en-GB", {...london, day:"numeric", month:"short", year:"numeric"});
      const range = sync?.historyComplete && sync?.coveredFrom && sync?.coveredThrough
        ? `Coverage ${day(sync.coveredFrom)} to ${day(sync.coveredThrough)}.` : "";
      const mode = company?.environment === "sandbox" ? "Sandbox" : "Live";
      const status = synced ? last : running ? "Receipt sync is in progress." : "Receipt coverage is unconfirmed.";
      details.textContent = connected ? [`QuickBooks ${mode}.`, status, range].filter(Boolean).join(" ")
        : "Connect QuickBooks to check for receipts.";
    }
    const evidence = invoiceUI?.receiptStatus?.();
    if (evidence) show(evidence);
    let loading = false;
    async function refresh() {
      if (!receiptSync.open || loading) return;
      loading = true;
      try {
        const data = await api("GET", "/api/admin/wholesale/quickbooks/receipts/sync?env=production", undefined, signal);
        if (current()) show(data);
      } catch {
        if (current() && !evidence) details.textContent = "Receipt sync status is temporarily unavailable.";
      } finally {
        loading = false;
      }
    }
    receiptSync.addEventListener("toggle", refresh, {signal});
    return () => controller.abort();
  }

  function toolPane(title, body, back, backLabel) {
    return html`<section class="group glass iw-panel ph-record-detail ph-tool-pane" aria-labelledby="phToolTitle">
      <header><a class="btn soft sm ph-tool-pane-back" href="${back}" aria-label="${backLabel}">${svg("chev")}Back</a><h3 id="phToolTitle">${title}</h3></header>
      <div class="iw-panel-body">${body}</div></section>`;
  }
  const quickBooksRoot = "/api/admin/wholesale/quickbooks";
  const activityTime = value => Number.isSafeInteger(value) && value > 0 && Number.isFinite(new Date(value).getTime()) ? value : 0;
  function quickBooksTimeline(scopedExports, applied, review, realmId) {
    const receiptEvent = (row, pending) => {
      const payment = String(row.paymentId);
      if (row.internalShop || !/^\d{1,32}$/.test(payment)) return null;
      const identity = [row.accountName || row.matchedAccountName || row.customerName, row.reference || `Receipt #${payment}`,
        row.currency === "GBP" && Number.isSafeInteger(row.totalPence) ? money(row.totalPence) : ""].filter(Boolean).join(" · ");
      const label = !pending ? "Applied receipt" : row.reviewKind === "refresh" ? "Receipt check"
        : row.suggestedSplit ? "Review receipt allocation" : "Review receipt evidence";
      const status = row.reviewKind === "refresh" ? "Awaiting refresh" : row.reviewKind === "decision" ? "Decision" : "In review";
      return {label, status, privateText:identity,
        at:activityTime(pending ? row.observedAt : row.providerUpdatedAt) || activityTime(row.observedAt),
        clock:pending ? "Checked" : "Updated", pending,
        href:hubHref("payments", {payment, env:"production", realmId})};
    };
    const invoiceEvent = row => {
      if (row.environment !== "production" || row.realmId !== realmId || !Number.isSafeInteger(row.invoiceId) || row.invoiceId < 1) return null;
      const label = {linked:"Invoice linked", review:"Posting check", paused:"Posting paused", queued:"Posting queued", uncertain:"Posting unconfirmed", sending:"Posting invoice"}[row.state];
      if (!label) return null;
      return {label, privateText:row.number ? `Invoice ${row.number}` : "", at:activityTime(row.updatedAt) || activityTime(row.createdAt),
        clock:"Updated", pending:row.state !== "linked", href:hubHref("invoices", {invoice:row.invoiceId})};
    };
    const sync = review?.sync || applied?.sync;
    const scan = activityTime(sync?.lastSuccessAt);
    const rows = [...(scopedExports?.exports || []).map(invoiceEvent),
      ...(applied?.receipts || []).filter(row => row.status === "applied").map(row => receiptEvent(row, false)),
      ...(review?.receipts || []).map(row => receiptEvent(row, true)),
      scan ? {label:"Receipt scan completed", at:scan, href:hubHref("payments", {tool:"receipt-sync", env:"production", realmId})} : null,
    ].filter(Boolean).sort((a,b) => b.at - a.at);
    const recent = new Set([...rows.filter(row => row.pending).slice(0, 3), ...rows.filter(row => !row.pending).slice(0, 4)]);
    return rows.filter(row => recent.has(row));
  }
  async function quickBooksActivity(read) {
    const state = await read(quickBooksRoot + "/status?environment=production").catch(() => null);
    const company = state?.connection, health = state?.health;
    const realmId = company?.realmId;
    const connected = company?.status === "connected" && typeof realmId === "string" && /^\d{1,32}$/.test(realmId)
      && (!state.environment || state.environment === "production");
    let items = [], unavailable = false, changed = false;
    if (connected) {
      const scope = new URLSearchParams({environment:"production", realmId});
      const receipts = status => quickBooksRoot + "/receipts?" + new URLSearchParams({env:"production", realmId, status, scope:"external"});
      const responses = await Promise.allSettled([read(quickBooksRoot + "/exports?" + scope), read(receipts("applied")), read(receipts("review"))]);
      const [exports, applied, review] = responses.map(response => response.status === "fulfilled" ? response.value : null);
      const wrongCompany = result => result && (result.company?.environment !== "production" || result.company?.realmId !== realmId || result.company?.status !== "connected");
      changed = responses.some(response => response.status === "rejected" && response.reason?.status === 409) || wrongCompany(applied) || wrongCompany(review);
      unavailable = responses.some(response => response.status === "rejected");
      if (!changed) items = quickBooksTimeline(exports, applied, review, realmId);
    }
    const body = html`<div class="ph-tool-identity"><strong>QuickBooks activity</strong>
      <p class="hint">${company?.name ? company.name + " · " : ""}Live · ${connected && !changed ? "Connected" : state ? "Connection needs review" : "Activity unavailable"}</p></div>
      ${changed ? html`<p class="hint" role="status">The QuickBooks company changed. Reopen the activity log.</p>` : ""}
      ${connected && unavailable && !changed ? html`<p class="hint" role="status">Some QuickBooks activity could not be loaded.</p>` : ""}
      ${items.length ? html`<ol class="ph-quickbooks-timeline" aria-label="Recent Live QuickBooks activity">${items.map(item => html`<li>
        <a class="ph-quickbooks-event" href="${item.href}"><span class="ic ${item.pending ? "warn" : "ok"}">${svg(item.pending ? "clock" : "ok")}</span>
          <span class="ph-quickbooks-event-text"><strong>${item.label}</strong><span class="hint">
            ${item.at ? html`${item.clock || ""} <time datetime="${new Date(item.at).toISOString()}">${date(item.at)}</time>` : ""}
            ${item.privateText ? html`${item.at ? " · " : ""}${privateHubDetail(item.privateText)}` : ""}</span></span>
          ${item.pending ? html`<span class="pill warn">${item.status || "Pending"}</span>` : svg("chev")}</a></li>`)}</ol>`
        : connected && !unavailable && !changed ? html`<p class="hint">No recent QuickBooks activity for this Live company.</p>` : ""}
      ${connected && health && !changed ? html`<details class="ph-quickbooks-queue"><summary>Queue totals</summary><dl class="iw-pairs">
        <div><dt>Pending exports</dt><dd>${health.exports?.pending ?? "Unavailable"}</dd></div><div><dt>Exports to review</dt><dd>${health.exports?.review ?? "Unavailable"}</dd></div>
        <div><dt>Payment updates queued</dt><dd>${health.events?.pending ?? "Unavailable"}</dd></div></dl></details>` : ""}
      <div class="ph-record-actions"><button class="btn" type="button" data-act="wh-invoice-quickbooks-history">${svg("clock")}Review history</button>
      <button class="btn soft sm" type="button" data-act="wh-invoice-quickbooks-links">Customer links</button>
      <button class="btn soft sm" type="button" data-act="wh-invoice-quickbooks-activity">Open QuickBooks activity</button>
      <a class="btn soft sm" href="${receiptSyncHref}">Receipt coverage</a></div>`;
    return {body, company:connected && !changed ? company.name : ""};
  }
  async function reconciliationTools(read, tool, title, body, company) {
    const accountingStatus = await read("/api/admin/wholesale/insights/accounting/status").catch(() => null);
    const reports = invoiceUI.reconciliationReports(tool === "reports" ? "" : tool, accountingStatus?.available === true, company);
    const pane = toolPane(title, body, hubHref("reconciliation"), "Back to Reconciliation");
    return html`<div class="iw-register ph-register ph-reports-register${tool === "reports" ? "" : " ph-detail-open"}">
      <div class="ph-register-queue">${reports}</div><div class="iw-register-context ph-register-detail">${pane}</div></div>`;
  }
  async function paymentHub(read, route, {refresh, saved, payroll}) {
    if (!await useInvoices()) return unavailable("Payment Hub");
    document.documentElement.toggleAttribute("data-w-sensitive", true);
    const params = new URLSearchParams(route.query);
    const tool = params.get("tool");
    let content, title;
    const accountTools = hubHref("invoices", {tool:"accounts"});
    if (tool === "account-emails") {
      const entry = history.state?.adminEntry, route = location.hash;
      if (accountsEmailVisit?.entry !== entry || accountsEmailVisit?.route !== route) {
        accountsEmailVisit = {entry, route, state:{}, pending:"", request:0};
      }
    } else accountsEmailVisit = null;
    if (route.view === "invoices" && tool === "tabs") {
      if (!await loadFeature("wh-tabs")) return html``;
      title = "Customer tabs";
      content = tabsUI ? await tabsUI.view(read, {customer: params.get("customer"), branch: params.get("branch"), order: params.get("order")}) : unavailable(title);
    } else if (route.view === "reconciliation" && ["reports", "payroll", "sales", "accounting", "quickbooks"].includes(tool)) {
      const toolTitle = {reports:"QuickBooks activity", quickbooks:"Activity log", payroll:"Payroll", sales:"Sales reports", accounting:"QuickBooks accounting"}[tool];
      let body, company;
      if (["reports", "quickbooks"].includes(tool)) ({body, company} = await quickBooksActivity(read));
      else if (tool === "payroll") body = payroll(params);
      else {
        if (!await loadFeature("wh-insights")) return html``;
        if (!refresh && saved?.insights) insightsUI?.restore(saved.insights);
        body = insightsUI ? await insightsUI.view(read, {finance:tool}) : unavailable(toolTitle);
      }
      if (["sales", "payroll"].includes(tool)) {
        title = toolTitle;
        content = body;
      } else content = await reconciliationTools(read, tool, toolTitle, body, company);
    } else if (route.view === "invoices" && tool === "account") {
      title = "Billing account";
      content = html`${await invoiceUI.accountPaymentSummary(read, params.get("customer"), params.get("branch") || "all")}
        <div id="paymentHubAccount" class="admin-crm crm-account-page"></div>`;
    } else if (route.view === "invoices" && tool === "accounts") {
      title = "Billing accounts";
      if (!refresh && saved?.invoice) invoiceUI.restore(saved.invoice);
      content = await invoiceUI.billingAccounts(read);
    } else if (route.view === "invoices" && tool === "policy") {
      const customer = params.get("customer");
      const policy = await billingPolicyView(read, customer);
      content = await invoiceUI.billingAccounts(read, {customer, tool, selection:toolPane("Billing policy", policy, accountTools, "Back to billing accounts")});
    } else if (route.view === "invoices" && tool === "settings") {
      content = await invoiceUI.invoiceSettingsView(read);
    } else if (route.view === "invoices" && tool === "legacy-account") {
      title = "Billing account";
      const id = params.get("customer") || "";
      content = /^[A-Za-z0-9_-]{1,100}$/.test(id)
        ? html`${await invoiceUI.accountPaymentSummary(read, id)}<div class="wi-workflow-actions"><button class="btn soft" type="button" data-act="wh-billing-account" data-id="${id}">Open account statement and schedule</button>
          <a class="btn soft" href="${hubHref("invoices", {tool:"policy",customer:id})}">Edit billing policy</a></div>`
        : html`<p class="hint">Choose a customer account.</p>`;
    } else if (route.view === "invoices" && tool === "account-emails") {
      if (!await loadFeature("wh-customers")) return html``;
      const body = window.SCCustomerImport ? html`<div id="phAccountsEmailImport"></div>` : unavailable("Accounts email import");
      content = await invoiceUI.billingAccounts(read, {tool, selection:toolPane("Accounts email import", body, accountTools, "Back to billing accounts")});
    } else {
      if (!refresh) {
        if (saved?.invoice) invoiceUI.restore(saved.invoice);
        else invoiceUI.selectRoute(route);
      }
      const nav = route.view === "today" ? read(navigationPath).catch(() => null) : null;
      const payments = route.view === "invoices" && params.get("customer") ? invoiceUI.accountPaymentSummary(read, params.get("customer"), params.get("branch") || "all", false) : null;
      const [markup, meta, paymentSummary] = await Promise.all([invoiceUI.view(read), nav, payments]);
      content = markup;
      if (meta && Number.isSafeInteger(meta.pendingAccounts) && meta.pendingAccounts >= 0) {
        data = {...data, stats: {...data?.stats, pendingAccounts:meta.pendingAccounts}};
        onNavigationChange();
      }
      if (paymentSummary) content = html`${content}${paymentSummary}`;
    }
    const customer = params.get("customer");
    const back = hubHref(route.view, route.view === "invoices" && customer ? {customer, branch:params.get("branch") || "all"} : null);
    const accountWorkspace = route.view === "invoices" && ["accounts", "legacy-account", "policy", "account-emails"].includes(tool);
    const toolWorkspace = accountWorkspace || route.view === "reconciliation" && !!tool;
    const blurFigures = !(route.view === "invoices" && tool === "accounts");
    return html`<div class="w-workspace w-operations w-invoicing" data-ph-view="${route.view}">${paymentHubMast(route.view)}
      <div class="w-content ph-content${blurFigures ? " w-sensitive" : ""}${toolWorkspace ? " wi-workspace iw-workspace" : ""}">${title ? html`<div class="ph-tool-links"><a class="btn sm soft ph-tool-back" href="${back}">Back to ${route.view === "invoices" ? "Invoices" : "Reconciliation"}</a>
        ${["sales","payroll"].includes(tool) ? html`<a class="btn sm soft" href="${hubHref("reconciliation", {tool:"reports"})}">Reporting and payroll</a>` : ""}</div>
        ${["tabs","accounts"].includes(tool) ? "" : html`<h2>${title}</h2>`}` : ""}${content}</div></div>`;
  }
  const policyPath = id => "/api/admin/wholesale/customers/" + encodeURIComponent(id) + "/billing";
  async function billingPolicyView(read, id) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id || "")) return html`<p class="hint">Choose a customer account.</p>`;
    const [policy, account] = await Promise.all([
      read(policyPath(id)), read("/api/admin/wholesale/invoicing/accounts/" + encodeURIComponent(id)).catch(() => null),
    ]);
    return html`<div class="ph-tool-identity"><strong class="num">${policy.business}</strong><p class="hint">Wholesale account</p></div>
      <form id="wBillingPolicy" class="wi-section ph-policy-form" data-customer="${id}" data-version="${policy.version}">
        <div class="checks"><label><input name="noInvoice" type="checkbox" ${policy.noInvoice ? raw("checked") : ""}>Never invoice</label></div>
        ${account?.schedule ? html`<div class="field"><span class="fl">Invoice timing</span>
          <strong class="ph-policy-timing">${account.schedule.cadence === "monthly" ? "Monthly" : "On dispatch"}</strong></div>
          <div class="ph-billing-proof">${svg("doc")}<div><strong>Orders on a tab</strong><span>Orders on a tab are invoiced together when it is cleared.</span></div></div>` : ""}
        ${field("Payment terms", html`<select name="paymentTerms">${policy.choices.map(({id,label}) => html`<option value="${id}" ${id === policy.terms.id ? raw("selected") : ""}>${label}</option>`)}</select>`)}
        ${field("Accounts email", html`<input name="accountsEmail" type="email" maxlength="150" value="${policy.accountsEmail}" placeholder="${policy.email || "Order email"}">`)}
        ${field("Payment instructions (shown to the customer)", html`<textarea name="paymentNote" maxlength="500">${policy.terms.note}</textarea>`)}
        <div class="checks"><label><input name="hidePrices" type="checkbox" ${policy.hidePrices ? raw("checked") : ""}>Hide prices (our own shops)</label></div>
        <p class="hint">Existing orders keep their saved payment terms.</p>
        <p class="err" id="wErr" role="alert"></p>
        <button class="btn" type="submit">Save billing policy</button>
      </form>`;
  }
  async function saveBillingPolicy(form) {
    if (!form.reportValidity()) return;
    await saveForm(form, async () => {
      const fields = form.elements;
      await api("PUT", policyPath(form.dataset.customer), {ifVersion:Number(form.dataset.version),
        paymentTerms:fields.paymentTerms.value, accountsEmail:fields.accountsEmail.value,
        paymentNote:fields.paymentNote.value, noInvoice:fields.noInvoice.checked, hidePrices:fields.hidePrices.checked});
      if (form.isConnected) await reload();
      toast("Billing policy saved.");
    });
  }
  async function settingsView(topic, read, ui) {
    const endpoint = "/api/admin/wholesale/";
    if (topic === "display") return ui.card("Financial privacy", ui.row("Hide wholesale figures", "Blur financial figures in Payment Hub and Insights on this device.", privacyToggle()));
    if (topic === "announcement") {
      const notice = await read(endpoint + "announcement");
      return ui.card("Ordering page", ui.row(notice.title || "Announcement", notice.enabled ? notice.showing ? "Showing to customers" : "Enabled outside its display dates" : "Off", ui.action("Edit announcement", "wh-announcement")));
    }
    if (topic === "order-alerts") {
      const alerts = await read(endpoint + "order-emails");
      return html`${ui.card("New orders", html`${ui.row("Order emails", alerts.enabled ? "On" : "Off", ui.action("Manage notifications", "wh-order-emails"))}
        ${ui.row("Customer confirmations", alerts.confirmCustomers !== false ? "On" : "Off")}${ui.row("Orders Slack channel", alerts.slack ? "Connected" : "Needs setup")}`)}`;
    }
    if (topic === "royal-mail") {
      const generation = royalMailGeneration;
      if (!royalMailBusy) {
        try {
          const result = checkedRoyalMailConfig(await read(endpoint + "royal-mail"));
          if (generation !== royalMailGeneration) return html``;
          if (result.version !== royalMailConfig?.version) royalMailFeedback = "";
          royalMailConfig = result; royalMailIssue = ""; royalMailNeedsReload = false;
        } catch (error) {
          if (generation !== royalMailGeneration) return html``;
          royalMailConfig = null; royalMailIssue = error.message; royalMailNeedsReload = true;
        }
      }
      return html`${royalMailSettings()}${ui.card("Connection checks", ui.row("Carrier setup checks",
        "Check the connection and review saved evidence.", ui.action("Setup checks", "wh-royal-mail-view", "checks")))}`;
    }
    if (topic === "carrier-checks") {
      if (!await loadFeature("wh-checks") || !setupChecks) return unavailable("Carrier setup checks");
      return html`<div id="wRoyalMailChecks"></div>`;
    }
    if (topic === "bike-courier") {
      if (!await loadFeature("wh-bike") || !bikeCourierUI) return unavailable("Bike courier");
      return bikeCourierUI.view(read);
    }
    if (topic === "roasting") {
      if (!await loadFeature("wh-insights") || !insightsUI) return unavailable("Roast planning");
      return insightsUI.settingsView(read, ui);
    }
    if (!await useInvoices()) return unavailable("Invoicing");
    if (topic === "invoices") return invoiceUI.settingsView(read, ui);
    const accounting = await read(endpoint + "quickbooks/status?environment=sandbox");
    return ui.card("QuickBooks Online", ui.row("Accounting connection", accounting.activeEnvironment === "production" ? "Live environment" : "Sandbox environment", ui.action("Manage QuickBooks", "wh-invoice-quickbooks")));
  }
  function selectWorkStage(key) {
    if (!preparation?.workStages.some(([stage])=>stage===key)) return false;
    clearTimeout(timer);
    orderQueue = ["prepare","ready"].includes(key) ? key : "";
    status = orderQueue ? "all" : key;
    orderPages = 1;
    previewOrder = packingOrder = "";
    return true;
  }
  const currentWorkStage = () => tab === "orders" && (orderQueue.replace(/^due-/,"") || status);
  function workNavigation(section) {
    const selected = currentWorkStage();
    return html`<section class="fulfil-workspace" aria-label="Fulfilment workspace">
      <button type="button" class="fulfil-handover" data-act="wh-royal-mail-view" data-id="collection" aria-pressed="${section === "royal-mail" && shippingView === "collection"}">
        <span class="fulfil-van" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 6h11v10H3zM14 10h4l3 3v3h-3"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/></svg></span>
        <span class="fulfil-strip-copy"><strong>Daily handover</strong><span>Review staff handovers and confirm collection by Royal Mail.</span></span><span class="fulfil-strip-link">View handover</span>
      </button>
      <div class="fulfil-controls"><div class="fulfil-stages" role="group" aria-label="Work stage">${preparation.workStages.map(([key,label])=>html`<button type="button" data-act="wh-queue" data-id="${key}" aria-pressed="${key===selected}">${label}</button>`)}</div>
      ${section==="orders"?html`<div class="fulfil-tools"><button type="button" data-act="wh-royal-mail-view" data-id="queue">Postal stages</button><button type="button" data-act="wh-royal-mail-view" data-id="labels">Labels</button></div>`:""}</div>
    </section>`;
  }
  function workspace(section, content) {
    // The privacy preference can change while the section's data loads.
    const sensitive = section === "insights";
    document.documentElement.toggleAttribute("data-w-sensitive", sensitive);
    if (section === "royal-mail" && shippingView === "tracking") {
      return html`<div class="w-workspace w-operations"><div class="w-commerce-mast">
        <button id="wTrackingBack" class="btn sm soft" type="button" data-act="wh-royal-mail-view" data-id="settings">${svg("chev")} Shipping settings</button>
        ${head("Strangers tracking", "Royal Mail parcels labelled in the last 90 days. All times are UK time.")}</div>${content}</div>`;
    }
    const captions = {
      orders: "Review packing, postage and dispatch.",
      customers: "Manage ordering access, terms and saved delivery locations.",
      "royal-mail": shippingView === "attention" ? "Review postage, delayed scans and carrier-reported issues." : shippingView === "labels" ? "Find, preview and reprint wholesale shipping labels." : shippingView === "checks" ? "Verify the carrier connection and record dispatch checks." : shippingView === "settings" ? "Manage postage bookings and tracking." : "Pack orders, print postage labels and follow Royal Mail scans.",
      "bike-courier": "Manage WhatsApp updates for local bike deliveries.",
      catalogue: "Manage coffees, bag sizes and availability.",
      custom: "Manage coffees reserved for selected wholesale customers.",
      insights: "Review wholesale sales and plan upcoming roasts.",
    };
    const operational = section === "orders" || section === "royal-mail";
    const heading = operational ? "Orders & dispatch" : sections.find(([id]) => id === section)[1];
    const action = sensitive ? privacyToggle() : undefined;
    const shippingNav = section === "royal-mail" ? html`<nav class="w-rm-nav" aria-label="Royal Mail workspace">${Object.entries(shippingViews).map(([id, label]) => html`<button type="button" data-act="wh-royal-mail-view" data-id="${id}" aria-current="${shippingView === id ? "page" : "false"}">${label}</button>`)}</nav>` : "";
    return html`<div class="w-workspace w-operations"><div class="w-commerce-mast${section === "orders" ? " w-order-mast" : ""}">
      ${head(heading, captions[section], action)}
      <div id="wSectionsHost" class="w-sections-host" hidden></div>${shippingNav}</div>
      ${operational && preparation ? workNavigation(section) : ""}<div class="w-content${sensitive ? " w-sensitive" : ""}">${content}</div></div>`;
  }

  function releaseDispatchQueue() {
    if (dispatchQueue) {
      dispatchStage = dispatchQueue.stage;
      dispatchQueue.destroy();
    }
    dispatchQueue = dispatchHost = null;
  }
  function releaseCollection() {
    collection?.destroy();
    collection = collectionHost = null;
  }
  function refreshCollection() {
    if (!collection || !collectionHost?.isConnected || !isActive() || tab !== "royal-mail" || shippingView !== "collection") return false;
    // A live update can arrive before a collection submission finishes. Keep its review and receipt mounted.
    void collection.refresh({ quiet: true });
    return true;
  }
  function releaseTracking() {
    trackedParcels?.destroy();
    trackedParcels = trackingHost = null;
  }
  function releaseAttention() {
    attention?.destroy();
    attention = attentionHost = null;
  }
  function releaseLabels() {
    if (labelsLibrary) {
      labelsState = labelsLibrary.state;
      labelsLibrary.destroy();
    }
    labelsHost = labelsLibrary = null;
  }
  function selectShippingView(view, { requestedOnly } = {}) {
    if (tab !== "royal-mail" || royalMailBusy || !validShippingView(view)) return false;
    if (shippingView === view && (view !== "collection" || requestedOnly === undefined || requestedOnly === collectionRequestedOnly)) return false;
    releaseDispatchQueue();
    releaseCollection();
    releaseLabels();
    releaseAttention();
    releaseTracking();
    shippingView = view;
    collectionRequestedOnly = view === "collection" && requestedOnly === true;
    return true;
  }
  async function returnToDispatchQueue(id) {
    closeSheet();
    const queue = dispatchQueue;
    if (!queue) return;
    await queue.refresh();
    if (dispatchQueue !== queue || !$("#scrim").hidden) return;
    const target = dispatchHost.querySelector(`[data-queue-order="${CSS.escape(id)}"] button`) || dispatchHost.querySelector("button");
    target?.focus({ preventScroll: true });
  }
  async function finishParcelPreparation(hasDraft = false, opener) {
    if (hasDraft) {
      const editor = $("#sheet").firstElementChild;
      const approved = await confirmAction({
        title: "Discard unsaved order edits?",
        detail: "You’ll return to the dispatch queue and lose the unsaved changes in this order.",
        accept: "Discard and return",
        opener,
      });
      if (!approved || !isActive() || !editor?.isConnected) return;
    }
    closeSheet();
    if (tab !== "royal-mail") await onSectionChange("royal-mail");
    else if (shippingView !== "queue") await onShippingViewChange("queue");
    const queue = dispatchQueue;
    if (!queue) return;
    await queue.selectStage("work");
    if (queue === dispatchQueue && $("#scrim").hidden) {
      const target = dispatchHost.querySelector("[data-queue-order] button") || dispatchHost.querySelector(".dq-refresh");
      target?.focus({preventScroll:true});
    }
  }
  async function openDeliveryIssue(entry) {
    const host = attentionHost, session = packingSession, list = attention;
    const active = () => host?.isConnected && attentionHost === host && session === packingSession;
    const result = await api("GET","/api/admin/wholesale/orders?q=" + encodeURIComponent(entry.id));
    if (!active()) return;
    const order = result.orders?.find(row => row.id === entry.id);
    if (!order || order.version !== entry.version || !canShipRoyalMail(order)) {
      await list.refresh();
      toast("The order changed. Review its latest delivery details.");
      return;
    }
    const back = async () => {
      closeSheet();
      if (!active()) return;
      await list.refresh();
      host.querySelector('[data-issue-key="' + CSS.escape(window.SCRoyalMailAttention.keyFor(entry)) + '"]')?.focus({preventScroll:true});
    };
    await royalMailShipping(order,back,"Back to delivery issues",entry.isConsignment ? "all" : entry.box);
  }
  async function openLabelRequest(entry) {
    const host = labelsHost, session = packingSession, library = labelsLibrary;
    const active = () => host?.isConnected && labelsHost === host && library === labelsLibrary && session === packingSession;
    const parentId = entry.parentId || entry.id;
    const result = await api("GET", "/api/admin/wholesale/orders?q=" + encodeURIComponent(parentId));
    if (!active()) return;
    const order = result.orders?.find(row => row.id === parentId);
    if (!order || order.version !== entry.version || !canShipRoyalMail(order)) {
      await library.refresh();
      toast("The order changed. Review the updated requests.");
      return;
    }
    await royalMailShipping(order, async () => {
      closeSheet();
      if (!active()) return;
      await library.refresh();
      if (active()) {
        const button = host.querySelector(`[data-request-id="${CSS.escape(entry.id)}"]`);
        (button || host.querySelector('.lp-outstanding:not([hidden]) summary') || host.querySelector('input[type=search]'))?.focus({preventScroll:true});
      }
    }, "Back to labels", entry.isConsignment ? "all" : entry.boxNumber);
  }

  async function openDispatchTask(entry, manualOpener) {
    if (entry.action === "settings") return onShippingViewChange("settings");
    const host = dispatchHost, session = packingSession;
    const back = () => returnToDispatchQueue(entry.id);
    if (entry.action === "account") {
      if (!entry.customerId) throw new Error("The billing account is unavailable.");
      return onPaymentHub(hubHref("invoices", {tool:"legacy-account", customer:entry.customerId, from:"dispatch"}), {
        orderId: entry.id,
        count: dispatchQueue?.shownCount,
      });
    }
    const result = await api("GET", "/api/admin/wholesale/orders?q=" + encodeURIComponent(entry.id));
    if (packingSession !== session || !host?.isConnected || host !== dispatchHost) return;
    const order = result.orders?.find(row => row.id === entry.id);
    if (!order || order.version !== entry.version || !canShipRoyalMail(order)) {
      await dispatchQueue.refresh();
      toast("This order has changed. Review its latest queue action.");
      return;
    }
    if (manualOpener && entry.manualDispatch && order.status === "Ready") return reviewManualDispatch(order, back, manualOpener);
    if (entry.action === "order" && ["New", "Preparing"].includes(order.status)) {
      openPackingSheet(order, back, "Back to dispatch queue");
      return;
    }
    await royalMailShipping(order, back, "Back to dispatch queue");
    if (entry.stage === "print" && dispatchHost === host && session === packingSession) {
      $('#wRoyalMailForm [data-sheet="shipping-label"]')?.focus();
    }
  }

  const trackingHealthCopy = {
    off: ["Off", "Scheduled parcel checks are switched off."],
    "browser-unavailable": ["Needs setup", "The browser service for scheduled tracking is unavailable."],
    "missing-key": ["Needs setup", "Add a Click & Drop key to start scheduled parcel checks."],
    "unreadable-key": ["Needs setup", "Replace the saved Click & Drop credentials to resume scheduled parcel checks."],
    unavailable: ["Status unavailable", "Recent checks could not be loaded."],
    waiting: ["Awaiting checks", "No completed checks have been recorded for this connection in the past 7 days."],
    matched: ["Match recorded", "The latest check matched a parcel on Royal Mail’s tracking page."],
    "check-failed": ["Check unsuccessful", "The latest check did not confirm a Royal Mail tracking status."],
    paused: ["Paused", "Scheduled checks are waiting after repeated tracking failures or an access restriction."],
  };
  const trackingPauseCopy = {
    "browser-rate-limited": "The browser service reached a usage limit.",
    "browser-blocked": "The browser service blocked tracking checks.",
    "carrier-rate-limited": "Royal Mail limited scheduled tracking checks.",
    "carrier-blocked": "Royal Mail blocked scheduled tracking checks.",
  };
  function checkedRoyalMailConfig(value) {
    if (!value || typeof value.enabled !== "boolean" || !Number.isSafeInteger(value.version) || value.version < 0 ||
      typeof value.bookingConfigured !== "boolean" || typeof value.publicTrackingEnabled !== "boolean" ||
      !(value.serviceCode === null || typeof value.serviceCode === "string")) throw new Error("Royal Mail settings could not be confirmed. Reload settings before changing them.");
    const setup = value.credentialSetup;
    if (setup && (typeof setup.storageReady !== "boolean" || typeof setup.bookingReadable !== "boolean" ||
      !["admin", "worker", null].includes(setup.bookingSource) ||
      !(setup.serviceRegisterCode === null || typeof setup.serviceRegisterCode === "string") || !(setup.shippingAccountName === null || typeof setup.shippingAccountName === "string"))) throw new Error("Royal Mail credential setup could not be confirmed. Reload settings before changing it.");
    const health = value.publicTrackingHealth;
    if (!health || typeof health.state !== "string" || !Object.hasOwn(trackingHealthCopy, health.state) ||
      ![health.lastCheckedAt, health.lastMatchedAt, health.pauseUntil].every(at => at === null || (Number.isSafeInteger(at) && at > 0 && at <= 8.64e15)) ||
      (health.state === "matched" && (health.lastMatchedAt === null || health.lastMatchedAt !== health.lastCheckedAt)) ||
      ((health.state === "paused") !== (health.pauseUntil !== null)) ||
      !(health.pauseReason === null || typeof health.pauseReason === "string")) return { ...value, publicTrackingHealth: {
        state: "unavailable", lastCheckedAt: null, lastMatchedAt: null, pauseUntil: null, pauseReason: null,
      } };
    return value;
  }
  function shippingPanel() {
    if (shippingView === "tracking") return window.SCTrackedParcels ? html`<div id="wTrackedParcels"></div>` : unavailable("Strangers tracking");
    if (shippingView === "attention") return window.SCRoyalMailAttention ? html`<div id="wDeliveryIssues"></div>` : unavailable("Delivery issues");
    if (shippingView === "labels") return window.SCRoyalMailLabels ? html`<div id="wLabelLibrary"></div>` : unavailable("Generated labels");
    if (shippingView === "checks") return setupChecks ? html`<div id="wRoyalMailChecks"></div>` : unavailable("Royal Mail setup checks");
    if (shippingView === "settings") return royalMailSettings();
    const handover = shippingView === "collection";
    const panel = handover ? window.SCCollectionHandover ? html`<div id="wCollectionHandover"></div>` : unavailable("Daily collection") :
      window.SCDispatchQueue ? html`<div id="wDispatchQueue"></div>` : unavailable("Dispatch queue");
    return panel;
  }
  function royalMailSettings() {
    return html`<section id="wRoyalMailSettings" class="w-rm-settings" aria-label="Royal Mail setup" aria-busy="${String(royalMailBusy)}">${royalMailSettingsContent()}</section>`;
  }
  function royalMailTrackingHealth(health) {
    const { state, pauseReason, pauseUntil, lastCheckedAt, lastMatchedAt } = health;
    const [title, detail] = trackingHealthCopy[state];
    const color = state === "matched" ? "ok" : state === "off" || state === "waiting" ? "" : "warn";
    const summary = state === "paused" && Object.hasOwn(trackingPauseCopy, pauseReason) ? trackingPauseCopy[pauseReason] : detail;
    const time = at => html`<time datetime="${new Date(at).toISOString()}">${date(at)}</time>`;
    return html`<section class="group glass w-rm-card w-rm-connection" aria-labelledby="wRoyalMailTrackingTitle"><div class="w-rm-card-head"><span class="ic acc" aria-hidden="true">${svg("pulse")}</span><h2 id="wRoyalMailTrackingTitle">Strangers parcel tracking</h2><span class="pill ${color}">${title}</span></div>
      <p>${summary}</p>
      ${pauseUntil === null ? "" : html`<div class="kv"><span>Checks can resume from</span><strong>${time(pauseUntil)}</strong></div>`}
      ${lastCheckedAt === null ? "" : html`<p class="hint">Past 7 days for this Click &amp; Drop connection</p><div class="kv"><span>Last attempted check</span><strong>${time(lastCheckedAt)}</strong></div>
        <div class="kv"><span>Last matched check</span><strong>${lastMatchedAt === null ? "No match recorded" : time(lastMatchedAt)}</strong></div>`}
      <button class="btn soft" type="button" data-act="wh-royal-mail-view" data-id="tracking">View tracked parcels</button>
    </section>`;
  }
  function royalMailSettingsContent() {
    const config = royalMailConfig;
    if (!config) return html`<section class="group glass w-rm-card"><h2>Royal Mail setup</h2><p id="wRoyalMailSettingsError" class="err" role="alert">${royalMailIssue || "Royal Mail settings are unavailable."}</p><button class="btn soft" type="button" data-act="wh-royal-mail-reload" ${royalMailBusy ? raw("disabled") : ""}>Reload settings</button></section>`;
    const available = config.enabled && config.bookingConfigured, setup = config.credentialSetup;
    const bookingSource = setup?.bookingSource === "admin" ? setup.bookingReadable ? "Credentials saved in Admin." : "Saved Admin credentials need to be replaced." : setup?.bookingSource === "worker" ? "Using the existing server connection. Save credentials here to manage this connection in Admin." : "Add this connection securely in Admin.";
    const locked = royalMailBusy || royalMailNeedsReload || !setup?.storageReady;
    return html`<section class="group glass w-rm-card w-rm-booking"><div class="w-rm-switch-row"><span class="ic acc" aria-hidden="true">${svg("tune")}</span><div><h2 id="wRoyalMailBookingsTitle">New Royal Mail bookings</h2><p id="wRoyalMailBookingsHint">${available ? "Ready delivery orders can request new Royal Mail postage." : config.enabled ? "Complete the connection setup before requesting new postage." : "New postage requests are paused."}</p></div>
      <button class="wi-switch w-rm-switch" type="button" role="switch" aria-checked="${String(config.enabled)}" aria-labelledby="wRoyalMailBookingsTitle" aria-describedby="wRoyalMailBookingsHint" data-act="wh-royal-mail-toggle" ${royalMailBusy || royalMailNeedsReload || (!config.enabled && !config.bookingConfigured) ? raw("disabled") : ""}><span class="wi-switch-track" aria-hidden="true"><span class="wi-switch-thumb"></span></span><span class="w-rm-switch-state">${config.enabled ? "On" : "Off"}</span></button></div>
      <p class="w-rm-preserved">Existing shipments, label downloads and tracking stay available when new bookings are off.</p>
      ${royalMailNeedsReload ? html`<p class="err" id="wRoyalMailSettingsError" role="alert">${royalMailIssue}</p><button class="btn soft" type="button" data-act="wh-royal-mail-reload" ${royalMailBusy ? raw("disabled") : ""}>Reload settings</button>` : html`<p id="wRoyalMailSettingsError" class="err" role="alert"></p>`}<p class="hint w-rm-feedback" role="status">${royalMailBusy ? "Saving settings…" : royalMailFeedback}</p></section>
      ${setup?.storageReady ? "" : html`<section class="group glass w-rm-card w-rm-storage"><h2>Secure storage needs setup</h2><p>Before credentials can be saved in Admin, configure the site’s existing encryption key, QUICKBOOKS_TOKEN_KEY, once in the deployment settings. Existing server connections remain available.</p></section>`}
      <div class="w-rm-setup-grid"><section class="group glass w-rm-card w-rm-connection"><div class="w-rm-card-head"><span class="ic acc" aria-hidden="true">${svg("doc")}</span><h2>Click &amp; Drop</h2><span class="pill ${config.bookingConfigured ? "ok" : "warn"}">${config.bookingConfigured ? "Configured" : "Needs setup"}</span></div><p>${config.bookingConfigured ? "The postage connection and booking service are configured." : "A Click & Drop connection and a booking service are required before new bookings can be enabled."}</p><div class="kv"><span>Booking service</span><strong>${config.serviceCode || "Not set"}</strong></div><p class="hint">${bookingSource} Saved keys are never displayed.</p><button class="btn soft" type="button" data-act="wh-royal-mail-credentials" data-id="booking" ${locked ? raw("disabled") : ""}>${setup?.bookingSource === "admin" ? "Edit Click & Drop" : "Set up Click & Drop"}</button></section>
      ${royalMailTrackingHealth(config.publicTrackingHealth)}</div>
      <section class="group glass w-rm-card"><h2>From packing to dispatch</h2><ol class="w-rm-steps"><li><b>Pack the coffee</b><span>Check the customer’s instructions and tick each coffee as it goes into the parcel.</span></li><li><b>Label each box</b><span>Check its address, sealed weight and service. Request the label in Click &amp; Drop, then print and attach it.</span></li><li><b>Follow the first scan</b><span>Tracking confirms dispatch after Royal Mail receives every box. Delayed or unavailable scans appear in Delivery issues.</span></li></ol>
        <div class="row"><button class="btn soft" type="button" data-act="wh-royal-mail-view" data-id="queue">Dispatch queue</button><button class="btn soft" type="button" data-act="wh-tab" data-id="orders">Open orders</button></div></section>`;
  }
  async function changeRoyalMailSettings(reloadOnly = false) {
    if (royalMailBusy || (!reloadOnly && (!royalMailConfig || royalMailNeedsReload || !royalMailConfig.enabled && !royalMailConfig.bookingConfigured))) return;
    const session = packingSession, before = royalMailConfig, desired = !before?.enabled;
    const source = document.activeElement;
    royalMailGeneration++; royalMailBusy = true;
    const draw = () => { const host = $("#wRoyalMailSettings"); if (host) { host.setAttribute("aria-busy", String(royalMailBusy)); put(host, royalMailSettingsContent()); } };
    draw();
    try {
      const result = checkedRoyalMailConfig(await api(reloadOnly ? "GET" : "PUT", "/api/admin/wholesale/royal-mail", reloadOnly ? undefined : { enabled: desired, ifVersion: before.version }));
      if (session !== packingSession) return;
      if (!reloadOnly && (result.enabled !== desired || result.version <= before.version)) throw new Error("The booking setting could not be confirmed. Reload settings before changing it again.");
      royalMailConfig = result; royalMailNeedsReload = false; royalMailIssue = "";
      royalMailFeedback = reloadOnly ? "Settings reloaded." : result.enabled ? "New Royal Mail bookings are on." : "New Royal Mail bookings are off. Existing shipments remain available.";
    } catch (error) {
      if (session !== packingSession) return;
      royalMailNeedsReload = true; royalMailIssue = error.message + " Reload settings to check the saved state."; royalMailFeedback = "";
    } finally {
      if (session === packingSession) {
        royalMailBusy = false; const restore = document.activeElement === source || document.activeElement === document.body; draw();
        if (restore) $(royalMailNeedsReload ? '#wRoyalMailSettings [data-act="wh-royal-mail-reload"]' : '#wRoyalMailSettings [data-act="wh-royal-mail-toggle"]:enabled')?.focus({ preventScroll: true });
      }
    }
  }
  async function openRoyalMailCredentials(kind) {
    if (kind !== "booking" || royalMailBusy || royalMailNeedsReload || !royalMailConfig?.credentialSetup?.storageReady) return;
    const origin = $("#wRoyalMailSettings"), session = packingSession;
    await changeRoyalMailSettings(true);
    if (session !== packingSession || !origin?.isConnected || royalMailNeedsReload || !royalMailConfig?.credentialSetup?.storageReady) return;
    const reviewed = royalMailConfig, setup = reviewed.credentialSetup;
    const keeping = setup.bookingSource === "admin" && setup.bookingReadable;
    const title = "Click & Drop credentials";
    let cleanup = () => {};
    const back = () => {
      const form = $("#wRoyalMailCredentials"); if (!form || form.dataset.whBusy) return;
      cleanup(); closeSheet(); $(`[data-act="wh-royal-mail-credentials"][data-id="${kind}"]`)?.focus({ preventScroll: true });
    };
    const secret = (name, label) => field(label, html`<input type="password" name="${name}" maxlength="512" autocomplete="new-password" autocapitalize="none" spellcheck="false" placeholder="${keeping ? "Saved · leave blank to keep" : "Enter credential"}" ${keeping ? "" : raw("required")}>`);
    openSheet(html`<form id="wRoyalMailCredentials" class="w-sheet w-editor w-rm-credentials" method="post" autocomplete="off"><header class="w-editor-head"><h2 id="sheetTitle" tabindex="-1">${title}</h2><button class="btn soft" type="button" data-sheet="rm-credentials-back" aria-label="Close credentials">${svg("x")}</button></header><div class="w-editor-body">
      <p class="hint">${keeping ? "Credentials are saved securely. Leave a password field blank to keep its saved value." : "Enter the Royal Mail credentials once to save this connection securely in Admin."} Keys are never displayed after saving.</p>
      ${setup.bookingSource === "admin" && !setup.bookingReadable ? html`<p class="w-shipping-notice">The saved credentials cannot be read. Enter replacement credentials before saving.</p>` : ""}
      <fieldset id="wRoyalMailCredentialFields" class="w-rm-credential-fields">${secret("key", "Click & Drop API key")}
        ${field("Booking service code", html`<input name="serviceCode" value="${reviewed.serviceCode || ""}" maxlength="10" autocomplete="off" autocapitalize="characters" spellcheck="false" required>`)}
        ${field("Service register code (optional)", html`<input name="serviceRegisterCode" value="${setup.serviceRegisterCode || ""}" maxlength="2" inputmode="numeric" autocomplete="off">`)}
        ${field("Shipping account name", html`<input name="shippingAccountName" value="${setup.shippingAccountName || ""}" maxlength="50" autocomplete="off">`)}<p class="hint">Find the service and register under Click &amp; Drop → Settings → Shipping services. Copy the account name from Settings → Shipping carriers. It is required if you have multiple shipping accounts.</p></fieldset>
      <p class="hint">Saving credentials keeps the new bookings switch ${reviewed.enabled ? "on" : "off"}. It does not request postage or contact Royal Mail.</p></div><footer class="w-editor-footer"><p id="wErr" class="err" role="alert"></p><button class="btn soft" type="button" data-sheet="rm-credentials-reload" hidden>Reload saved setup</button><div class="row w-actions"><button class="btn soft" type="button" data-sheet="rm-credentials-back">Cancel</button><button class="btn" type="submit">Save credentials</button></div></footer></form>`, async (action, element) => {
      const form = element.closest("form"); if (!form || form.dataset.whBusy) return;
      if (action === "rm-credentials-back") { back(); return; }
      if (action === "rm-credentials-reload") {
        cleanup(); closeSheet(); await changeRoyalMailSettings(true);
        if (session === packingSession && !royalMailNeedsReload) await openRoyalMailCredentials(kind);
        return;
      }
      if (action !== "submit" || form.dataset.needsReload || !form.reportValidity()) return;
      await saveForm(form, async () => {
        royalMailBusy = true; royalMailGeneration++;
        form.querySelector("#wRoyalMailCredentialFields").disabled = true;
        try {
          const read = name => form.elements.namedItem(name).value.trim();
          const result = checkedRoyalMailConfig(await api("PUT", "/api/admin/wholesale/royal-mail/credentials", {
            ifVersion: reviewed.version, kind, key: read("key"), serviceCode: read("serviceCode").toUpperCase(),
            serviceRegisterCode: read("serviceRegisterCode"), shippingAccountName: read("shippingAccountName"),
          }));
          if (session !== packingSession || !form.isConnected) return;
          if (result.version <= reviewed.version || result.enabled !== reviewed.enabled || result.credentialSetup?.bookingSource !== "admin" || !result.credentialSetup.bookingReadable) throw new Error("The saved credentials could not be confirmed. Reload saved setup before trying again.");
          royalMailConfig = result; royalMailNeedsReload = false; royalMailIssue = ""; royalMailFeedback = "Click & Drop credentials saved securely.";
          cleanup(); closeSheet(); toast(royalMailFeedback);
        } catch (error) {
          if (session === packingSession && form.isConnected && ![400, 422].includes(error.status)) {
            form.dataset.needsReload = "1"; form.querySelector("#wRoyalMailCredentialFields").disabled = true;
            form.querySelector('[data-sheet="rm-credentials-reload"]').hidden = false;
            royalMailNeedsReload = true; royalMailIssue = "Reload settings to check the saved credentials before changing this connection again.";
          }
          throw error;
        } finally {
          if (session === packingSession) {
            royalMailBusy = false; const host = $("#wRoyalMailSettings"); if (host) put(host, royalMailSettingsContent());
            if (form.isConnected && !form.dataset.needsReload) form.querySelector("#wRoyalMailCredentialFields").disabled = false;
            if (!form.isConnected) $(`[data-act="wh-royal-mail-credentials"][data-id="${kind}"]`)?.focus({ preventScroll: true });
          }
        }
      });
      if (form.isConnected && form.dataset.needsReload) form.querySelector('button[type="submit"]').disabled = true;
    }, $(`[data-act="wh-royal-mail-credentials"][data-id="${kind}"]`));
    const form = $("#wRoyalMailCredentials"), controller = new AbortController(), scrim = $("#scrim");
    const observer = new MutationObserver(() => { if (!form.isConnected) cleanup(); });
    cleanup = () => { for (const input of form.querySelectorAll('input[type="password"]')) input.value = ""; controller.abort(); observer.disconnect(); };
    observer.observe($("#sheet"), { childList: true });
    window.addEventListener("pagehide", () => { if (form.isConnected) { cleanup(); closeSheet(); } }, { signal: controller.signal });
    document.addEventListener("keydown", event => { if (event.key !== "Escape" || !form.isConnected) return; event.preventDefault(); event.stopImmediatePropagation(); back(); }, { capture: true, signal: controller.signal });
    scrim.addEventListener("click", event => { if (event.target !== scrim || !form.isConnected) return; event.preventDefault(); event.stopImmediatePropagation(); back(); }, { capture: true, signal: controller.signal });
  }

  function more(kind) {
    return data.nextCursor ? html`<div class="w-more"><button class="btn soft" type="button" data-act="wh-more" data-id="${kind}">Load more ${kind}</button></div>` : "";
  }
  const orderContent = () => html`${printUI ? "" : unavailable("Printing and packing totals")}${orders()}`;
  async function loadMoreOrders(button) {
    const previous = data, visit = sequence, params = orderQuery(), filter = params.toString();
    params.set("cursor", previous.nextCursor);
    const next = await fetchOrderPage(params);
    if (!isActive() || tab !== "orders" || visit !== sequence || previous !== data || filter !== orderQuery().toString()) return;
    const panel = $("#main .w-content");
    const active = document.activeElement;
    const followPage = active === button;
    const searchSelection = active?.id === "wq" ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
    const openPrint = panel.querySelector(".w-print-menu")?.open;
    const selected = packingRow(previewOrder);
    data = appendOrderPage(previous, next);
    orderPages++;
    const fresh = document.createElement("div");
    put(fresh, orderContent());
    const printMenu = fresh.querySelector(".w-print-menu");
    if (openPrint && printMenu) printMenu.open = true;
    // Only replace parts the new page changes. Keep controls, open menus and the active preview connected
    // whenever possible: the operator can continue working while the next page is on its way.
    for (const selector of [".w-order-controls", ".w-panel-tools", ".w-result-count", ".w-more", "#wOrderPreview"]) {
      if (selector === "#wOrderPreview" && selected && selected === packingRow(previewOrder)) continue;
      const current = panel.querySelector(selector), updated = fresh.querySelector(selector);
      if (current && updated && !current.isEqualNode(updated)) current.replaceWith(updated);
      else if (current && !updated) current.remove();
    }
    const list = panel.querySelector(".w-record-list");
    const entries = new Map([...list.querySelectorAll("[data-order-entry]")].map(row => [row.dataset.orderEntry, row]));
    if (!entries.size) list.replaceWith(fresh.querySelector(".w-record-list"));
    else for (const row of fresh.querySelectorAll("[data-order-entry]")) {
      const current = entries.get(row.dataset.orderEntry);
      if (!current) list.append(row);
      else if (!current.isEqualNode(row)) current.replaceWith(row);
    }
    onNavigationChange();
    if (followPage) {
      const firstId = next.orders.find(row => !entries.has(row.id))?.id;
      const firstAction = firstId && panel.querySelector(`[data-order-entry="${CSS.escape(firstId)}"] > button`);
      const lastAction = panel.querySelector("[data-order-entry]:last-child > button:enabled");
      const target = panel.querySelector(".w-more button") || firstAction || lastAction || panel.querySelector("#wOrdersTitle");
      if (target?.id === "wOrdersTitle") target.tabIndex = -1;
      target?.focus({ preventScroll: true });
    } else if (active?.isConnected === false && document.activeElement === document.body) {
      // A count or a row can legitimately change while it is focused. Restore that control, not pagination.
      const fromPrint = !!active.closest(".w-print-menu");
      const scope = fromPrint ? ".w-print-menu " : active.dataset.act === "wh-pick-start" ? ".w-print-bar > " : "";
      const selector = active.id ? `#${CSS.escape(active.id)}` : active.dataset.act
        ? `${scope}[data-act="${CSS.escape(active.dataset.act)}"]${active.dataset.id ? `[data-id="${CSS.escape(active.dataset.id)}"]` : ":not([data-id])"}`
        : active.matches(".w-print-menu summary") ? ".w-print-menu summary" : "";
      const equivalent = selector && panel.querySelector(selector);
      const restored = equivalent && !equivalent.matches(":disabled") ? equivalent : fromPrint ? panel.querySelector(".w-print-menu summary") : null;
      if (restored) {
        restored.focus({ preventScroll: true });
        if (searchSelection) restored.setSelectionRange(...searchSelection);
      }
    }
  }
  function orders() {
    const rows = data.orders, filtered = !!query.trim() || status !== "all" || !!orderQueue || dispatchScope !== "all" || deliveryMethod !== "all";
    if (!packingRow(previewOrder)) { previewOrder = rows[0]?.id || ""; packingOrder = ""; }
    const canPrintShown = rows.length > 0 && rows.length <= 200;
    const counts = data.stats?.statusCounts;
    const allCount = counts ? Object.values(counts).reduce((sum, n) => sum + n, 0) : data.count;
    const hasNew = counts ? (counts.New || 0) > 0 : true;
    const hasPreparation = counts ? (counts.New || 0) + (counts.Preparing || 0) > 0 : true;
    const queueControls = data.standingIssues?.length ? html`<button class="btn sm soft" type="button" data-act="wh-review-queue">Needs review</button>` : "";
    const countStatus = value => value === "all" ? allCount : value === "open" ? data.stats?.openOrders : counts?.[value];
    const statusChoices = ["all", "open", ...data.statuses];
    const statusLabel = value => value === "all" ? "Any status" : value === "open" ? "Open orders" : value;
    const dispatch = html`<label class="w-dispatch-scope"><span>Dispatch date</span><select id="wDispatchScope" aria-label="Dispatch date">${[["all","All dates"],["today","Today"],["upcoming","Upcoming"]].map(([id,label]) => html`<option value="${id}" ${dispatchScope === id ? raw("selected") : ""}>${label}</option>`)}</select></label>`;
    const method = html`<label class="w-dispatch-scope"><span>Delivery method</span><select id="wDeliveryMethod" aria-label="Delivery method">${preparation.deliveryMethods.map(([value,label])=>html`<option value="${value}" ${value===deliveryMethod?raw("selected"):""}>${label}</option>`)}</select></label>`;
    const requests = data.standingRequests || [];
    const requestPanel = requests.length ? html`<div class="w-order-feedback w-standing-request" id="wStandingRequests" role="status"><b>${requests[0].count} standing order ${requests[0].count === 1 ? "request" : "requests"} to review</b><p>Customers asked for these orders to repeat. Open one to choose its dispatch day and set it up, or decline it.</p><div class="toolbar">${requests.slice(0, 5).map(request => html`<button class="btn sm soft" type="button" data-act="wh-standing-review" data-id="${request.id}">${request.business || "Customer"}, ${everyText(request.every)}</button>`)}</div></div>` : "";
    const tools = html`${queueControls}${requestPanel}${data.standingIssues?.length ? html`<div class="w-order-feedback" id="wStandingIssues" role="status"><b>${data.standingIssues[0].count} standing ${data.standingIssues[0].count === 1 ? "delivery needs" : "deliveries need"} review</b><p>The next delivery is paused. Check the business account, saved delivery location and available coffee, size and grind before retrying.</p><div class="toolbar">${data.standingIssues.slice(0, 5).map(issue => html`<button class="btn sm soft" type="button" data-act="wh-standing-review" data-id="${issue.id}">Review ${issue.business || "standing order"}</button>`)}</div></div>` : ""}<div class="w-order-toolbar"><div class="toolbar">${search("Search wholesale orders", "Order, name or location")}${dispatch}${method}</div>
      <div class="segwrap w-filters"><div class="seg" role="group" aria-label="Order status">${statusChoices.map(value => html`<button type="button" data-act="wh-status" data-id="${value}" aria-pressed="${!orderQueue && status === value}">${statusLabel(value)}${dispatchScope === "all" && countStatus(value) > 0 ? html`<span class="w-status-count">${countStatus(value)}</span>` : ""}</button>`)}</div></div>
      <select class="w-status-select" id="wOrderStatus" aria-label="Order status">${orderQueue || ["history","attention"].includes(status) ? html`<option value="" selected disabled>Filter by status</option>` : ""}${statusChoices.map(value => html`<option value="${value}" ${!orderQueue && status === value ? raw("selected") : ""}>${statusLabel(value)}</option>`)}</select>
      ${picking ? html`<div class="w-print-bar w-picking" role="region" aria-label="Choose orders"><span class="w-picked-count" aria-live="polite">${picked.size ? `${picked.size} selected` : "Tap orders to select them"}</span><button class="btn sm soft" type="button" data-act="wh-pick-all">Select all shown</button><button class="btn sm soft" type="button" data-act="wh-totals" ${printUI && picked.size ? "" : raw("disabled")}>Bag totals</button><button class="btn sm" type="button" data-act="wh-print-picked" ${printUI && picked.size ? "" : raw("disabled")}>${svg("doc")}Print selected</button><button class="btn sm soft" type="button" data-act="wh-pick-done">Done</button><div class="w-batch" id="wBatch" role="group" aria-label="Change the selected orders">${batchControls()}</div></div>`
        : html`<div class="w-print-bar">${!printUI ? "" : hasNew || rows.length ? html`<details class="w-print-menu"><summary class="btn sm ${rows.length ? "" : "soft"}">${svg("doc")}Print<span aria-hidden="true">⌄</span></summary><div class="w-print-options"><button class="btn sm soft" type="button" data-act="wh-print-shown" ${canPrintShown ? "" : raw("disabled")}>${rows.length > 200 ? "Print up to 200 selected orders" : "Print shown orders"}</button><button class="btn sm soft" type="button" data-act="wh-print-new" ${hasNew ? "" : raw("disabled")}>Print new orders</button><button class="btn sm soft" type="button" data-act="wh-pick-start" ${rows.length ? "" : raw("disabled")}>Select to print</button></div></details>` : html`<button class="btn sm" type="button" disabled>${svg("doc")}Print<span aria-hidden="true">⌄</span></button>`}<button class="btn sm soft" type="button" data-act="wh-pick-start" ${rows.length ? "" : raw("disabled")}>Select</button><button class="btn sm soft" type="button" data-act="wh-totals" ${printUI && hasPreparation ? "" : raw("disabled")}>Bag totals</button></div>`}</div>`;
    const list = listing("wOrdersTitle", "Order queue", resultCount(rows.length, data.count, "order"), wideOrders.matches ? html`` : tools,
      rows.length ? html`${orderColumns()}${rows.map(orderRow)}` : emptyState(filtered ? "search" : "coffee", filtered ? "No matching orders" : "No orders yet", filtered ? "Try another search or status, or clear your filters to see all orders." : "Customer orders will appear here when they’re placed.", filtered),
      html`${more("orders")}<p class="hint">Coffee subtotals are saved with each order. Delivery and invoicing are managed separately.</p>`, html`<button class="btn sm soft w-expand-queue" type="button" data-act="wh-full-queue" aria-pressed="${hideOrderPreview}">${hideOrderPreview ? "Show preview" : "Full width"}</button><a class="btn sm w-new-order" href="${(data.links?.diary || "").replace(/\/$/, "")}/orders#new"><svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>New order</a> <a class="btn sm soft w-order-settings" href="#settings" data-settings-search="Wholesale" aria-label="Wholesale settings" title="Wholesale settings"><span class="w-settings-label">Settings</span><span class="w-settings-icon" aria-hidden="true">${svg("tune")}</span></a>`);
    return html`${wideOrders.matches ? html`<div class="w-order-controls glass">${tools}</div>` : ""}<div class="w-order-layout ${picking ? "is-picking" : ""} ${hideOrderPreview ? "w-queue-expanded" : ""}">${list}<div class="w-order-preview" id="wOrderPreview" ${hideOrderPreview ? raw("hidden") : ""}>${orderPreview()}</div></div>`;
  }
  // Hide figures (the owner's request, 23 Nov 2026): on Insights and Invoicing, one tap blurs sales, money, customer
  // names and charts on screen, for when someone's looking at the display. On this device only (localStorage
  // sc.admin.hideFigures), a screen shield rather than security: the data is still in the page.
  try { document.documentElement.toggleAttribute("data-hide-figures", localStorage.getItem("sc.admin.hideFigures") === "1"); } catch {}
  const figuresHidden = () => document.documentElement.hasAttribute("data-hide-figures");
  function privacyToggle(compact = false) {
    const on = figuresHidden();
    return html`<button class="${compact ? "ph-mast-privacy" : "btn soft"} w-privacy-toggle" type="button" data-act="wh-privacy" aria-pressed="${on ? "true" : "false"}" title="${on ? "Show figures (H)" : "Hide figures (H)"}">${raw(on
      ? '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3.2 3.9M6.6 6.6C3.8 8.4 2 12 2 12s4 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>'
      : '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>')}<span class="${compact ? "sc-sr-only" : ""}">${on ? "Figures hidden" : "Hide figures"}</span></button>`;
  }
  function setFiguresHidden(on, focusToggle = true) {
    try { if (on) localStorage.setItem("sc.admin.hideFigures", "1"); else localStorage.removeItem("sc.admin.hideFigures"); } catch {}
    document.documentElement.toggleAttribute("data-hide-figures", on);
    for (const button of document.querySelectorAll('[data-act="wh-privacy"]')) {
      const next = document.createElement("div");
      put(next, privacyToggle(button.classList.contains("ph-mast-privacy")));
      button.replaceWith(next.firstElementChild);
    }
    if (focusToggle) $('[data-act="wh-privacy"]')?.focus({ preventScroll: true });
    toast(on ? "Figures hidden on this screen" : "Figures shown");
  }
  function revealFigures() {
    setFiguresHidden(false, false);
    $("#sheetTitle")?.focus({ preventScroll: true });
  }
  // "H" switches it too (not while typing).
  document.addEventListener("keydown", (event) => {
    if (event.key.toLowerCase() !== "h" || event.metaKey || event.ctrlKey || event.altKey || !document.documentElement.hasAttribute("data-w-sensitive")) return;
    if (event.target.closest?.("input,textarea,select,[contenteditable]")) return;
    if (!document.querySelector('[data-act="wh-privacy"]')) return;
    event.preventDefault(); setFiguresHidden(!figuresHidden());
  });
  function orderColumns() {
    const arrow = (up, down) => status === "Dispatched" && !sortChosen ? "" : orderSort === up ? " ↑" : orderSort === down ? " ↓" : "";
    return html`<div class="w-order-columns"><span>Customer</span><button type="button" data-act="wh-sort" data-id="ordered" aria-label="Sort by order date${orderSort.startsWith("ordered") ? orderSort === "ordered" ? ", currently newest first" : ", currently oldest first" : ""}">Ordered${arrow("ordered-asc","ordered")}</button><button type="button" data-act="wh-sort" data-id="dispatch" aria-label="Sort by dispatch date${orderSort.startsWith("dispatch") ? orderSort === "dispatch" ? ", currently earliest first" : ", currently latest first" : ""}">Dispatch${arrow("dispatch","dispatch-desc")}</button><span class="w-order-method">Fulfilment</span><button type="button" data-act="wh-sort" data-id="bags" aria-label="Sort by bag count${orderSort.startsWith("bags") ? orderSort === "bags-asc" ? ", currently fewest first" : ", currently most first" : ""}">Bags${arrow("bags-asc","bags")}</button><span class="w-order-weight">Weight</span><span>Total</span><span>Status</span></div>`;
  }
  // When the order was placed, in UK time ("Mon, 23 Nov"; the year too if it isn't this year).
  function orderedOn(at) {
    if (!at) return "";
    const d = new Date(at), year = (t) => new Intl.DateTimeFormat("en-GB", { year: "numeric", timeZone: "Europe/London" }).format(t);
    return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", ...(year(d) === year(new Date()) ? {} : { year: "numeric" }), timeZone: "Europe/London" }).format(d);
  }
  function compactOrder(row) {
    return html`<span class="w-order-compact"><span class="w-order-customer"><b>${row.business || row.createdName}</b><small>${row.locationSnapshot?.name || "Main location"}${row.reference ? " · " + row.reference : ""}${row.customerNote ? " · Customer note" : ""}${requestedStanding(row) ? " · Standing order requested" : ""}${row.preview !== false ? " · Staff preview" : ""}</small></span><span class="w-order-placed">${orderedOn(row.createdAt)}</span><span>${row.dispatchDate ? day(row.dispatchDate).replace(/,? \d{4}$/, "") : "Unscheduled"}</span><span class="w-order-method">${bikeOrder(row) ? "Bike delivery" : deliveredOrder(row) ? "Delivery" : "Collection"}</span><span class="num">${row.packs}</span><span class="w-order-weight num">${weight(row.grams)}</span><strong class="num">${orderTotal(row)}</strong>${orderPill(row, true)}</span>`;
  }
  function orderPreview() {
    const row = packingRow(previewOrder) || data.orders[0];
    const active = row && row.id === packingOrder;
    const guided = row && canShipRoyalMail(row) && FLOW.includes(row.status);
    return html`<section class="group glass w-preview-panel ${active ? "w-is-packing" : ""}" aria-label="${active ? "Order processing" : "Order preview"}"><header><h2>${active ? "Order processing" : "Order preview"}</h2>${row ? orderPill(row) : ""}</header>
      ${row ? html`<div class="w-preview-body"><div><div class="w-order-heading"><h3>${row.business || row.createdName}</h3></div><p class="w-preview-meta">${row.reference ? row.reference + " · " : ""}${row.packs} ${row.packs === 1 ? "bag" : "bags"} · ${weight(row.grams)}</p><p class="w-id">${row.id}</p></div>
        ${guided && !active ? html`<section id="wAdminPreviewJourney" data-id="${row.id}" class="w-delivery-journey" aria-label="Delivery journey">${orderJourney(row, null, true)}</section>`
          : html`<div class="w-preview-stages" data-order-stage="${row.status}" data-id="${row.id}"></div>`}
        <div class="w-preview-destination"><b>${row.delivery}${row.locationSnapshot?.name ? " · " + row.locationSnapshot.name : ""}</b><span>${row.dispatchDate ? day(row.dispatchDate) : "Unscheduled"}</span>${deliveredOrder(row) && row.locationSnapshot?.address ? html`<span>${[row.locationSnapshot.address,row.locationSnapshot.postcode].filter(Boolean).join(", ")}</span>` : ""}</div>
        ${dispatchReferences(row)}
        ${row.customerNote ? html`<p class="wp-work-note"><b>Customer note</b>${row.customerNote}</p>` : ""}
        ${active ? html`<div id="wPackChecklist" data-id="${row.id}"></div><div class="w-preview-actions">${printUI ? html`<button class="btn sm soft" type="button" data-act="wh-print-one" data-id="${row.id}">Print list</button>` : ""}<button class="btn sm soft" type="button" data-act="wh-exit-pack">Exit packing</button></div>` : html`
          <section class="w-preview-lines" aria-label="Packing list">
            <h3 class="w-preview-lines-title">Packing list</h3>${(row.lines || []).map(line => html`<div class="kv"><span>${line.title} · ${grindFor(line).label}</span><strong>${line.quantity} × ${line.packLabel}</strong></div>`)}
            <div class="kv"><span>Order total</span><strong>${orderTotal(row)}</strong></div>
          </section>
          <div class="w-preview-actions">${!guided && nextStatus(row) ? html`<button class="btn sm" type="button" data-act="wh-pack" data-id="${row.id}">${row.status === "Ready" ? (bikeOrder(row) ? "Review dispatch" : "Review collection") : "Pack order"}</button>` : ""}
            <button class="btn sm soft" type="button" data-act="wh-edit-preview" data-id="${row.id}">Open order</button>
            ${row.preview === false ? html`<a class="btn sm soft" href="${orderInvoiceLink(row)}">${row.invoice ? "Open invoice" : "Review invoice"}</a>` : ""}
          </div>`}</div>` : html`<p class="hint w-preview-body">Select an order to see its packing list and dispatch details.</p>`}
      </section>`;
  }
  function mountStages(node) {
    const row = packingRow(node.dataset.id);
    const track = row && canShipRoyalMail(row) ? packing.deliveryTrack(row) : packing.stageTrack(node.dataset.orderStage);
    if (track) node.replaceChildren(track);
  }
  function drawOrderPreview(animate = false) {
    const pane = $("#wOrderPreview");
    if (!pane || !data) return;
    pane.hidden = hideOrderPreview;
    pane.closest(".w-order-layout").classList.toggle("w-queue-expanded", hideOrderPreview);
    put(pane, orderPreview());
    const journey = pane.querySelector("#wAdminPreviewJourney");
    if (journey && !pane.hidden && wideOrders.matches) hydrateJourney(packingRow(journey.dataset.id), journey);
    const stages = pane.querySelector(".w-preview-stages");
    const checklist = pane.querySelector("#wPackChecklist");
    if (stages) mountStages(stages);
    if (checklist) mountPacking(checklist);
    for (const button of document.querySelectorAll('.w-order-layout [data-act="wh-order"]')) {
      const selected = !hideOrderPreview && button.dataset.id === previewOrder;
      button.setAttribute("aria-pressed", String(selected));
      button.closest(".w-order-entry").classList.toggle("w-order-selected", selected);
    }
    const toggle = $(".w-expand-queue");
    if (toggle) {
      toggle.textContent = hideOrderPreview ? "Show preview" : "Full width";
      toggle.setAttribute("aria-pressed", String(hideOrderPreview));
    }
    if (animate && !pane.hidden) SC.reveal(pane.firstElementChild, { offset: 4 });
  }
  function mountPacking(node) {
    const row = packingRow(node.dataset.id);
    if (!row || row.preview !== false) {
      node.replaceChildren(SC.el("p", { class: "hint" }, "This order is outside the current queue."));
      return;
    }
    const guided = canShipRoyalMail(row);
    const controls = packing.checklist(ticks.view(row), {
      nextLabel: row.status === "Ready" && (guided || bikeOrder(row)) ? (guided ? "Prepare Royal Mail label" : "Review bike dispatch") : undefined,
      busy: quickBusy.has(row.id), saving: ticks.saving(row.id), problem: orderErrors.get(row.id)?.message || "",
      change: (line, packed) => { const latest = packingRow(row.id); if (latest && !orderErrors.has(row.id)) ticks.tick(latest, line, packed); },
      all: lines => { const latest = packingRow(row.id); if (latest && !orderErrors.has(row.id)) ticks.set(latest, lines); },
      advance: async () => { if (await ticks.settle(row.id)) advanceOrder(row.id, true); },
      back: async to => {
        if (!(await ticks.settle(row.id))) return;
        const latest = packingRow(row.id);
        if (!latest || packing.BACK[latest.status] !== to || !(await packing.confirmBack(latest, to))) return;
        const current = packingRow(row.id);
        if (isActive() && node.isConnected && current?.version === latest.version && current.status === latest.status) advanceOrder(row.id, true, to);
      },
      refresh: async () => { ticks.forget(row.id); orderErrors.delete(row.id); await reload(); refreshPacking(row.id); }
    });
    const title = node.closest(".w-pack-sheet")?.querySelector("#wPackSheetTitle");
    if (title) title.textContent = row.business || row.createdName;
    node.replaceChildren(...(guided && node.id === "wPackSheet" ? [packing.deliveryTrack(row)] : []), controls);
  }
  function refreshPacking(id) {
    for (const node of document.querySelectorAll("#wPackSheet, #wPackChecklist")) if (node.dataset.id === id) mountPacking(node);
  }
  // Ticks show at once and save in the background (packQueue in public/shared/wholesale-packing.js).
  const ticks = packing?.packQueue({
    get: id => packingRow(id),
    send: async (order, lines) => {
      const session = packingSession;
      const { order: saved } = await api("PATCH", `/api/admin/wholesale/orders/${order.id}/packing`, { ifVersion: order.version, packedLines: lines });
      if (session !== packingSession) throw Object.assign(new Error("Packing closed."), { quiet: true });
      return saved;
    },
    saved: order => {
      if (packingSheetRow?.id === order.id && packingSheetRow.version <= order.version) packingSheetRow = order;
      const index = data?.orders?.findIndex(item => item.id === order.id) ?? -1;
      if (index >= 0 && data.orders[index].version <= order.version) data.orders[index] = order;
      if (data?.packingSelection?.id === order.id && data.packingSelection.version <= order.version) data.packingSelection = order;
    },
    failed: (id, error) => { const row = packingRow(id); if (row) orderErrors.set(id, { version: row.version, message: (error.message || "Could not save the ticks.") + " Reload the order to see what was saved." }); },
    redraw: id => refreshPacking(id)
  });
  function openPackingSheet(row, back, backLabel = "Back to order", hasDraft = false) {
    packingSheetRow = row; packingSheetBack = back;
    openSheet(html`<section class="w-sheet w-editor w-pack-sheet"><header class="w-editor-head"><h2 id="sheetTitle" tabindex="-1">Order packing</h2>
      <button type="button" class="btn soft w-pack-back" data-sheet="back" aria-label="${backLabel}">${svg("chev")}Back</button></header>
      <div class="w-editor-body"><div class="w-shipping-heading"><h3 id="wPackSheetTitle">${row.business || row.createdName}</h3>
        <p>${row.packs} ${row.packs === 1 ? "bag" : "bags"} · ${weight(row.grams)}${row.dispatchDate ? " · " + day(row.dispatchDate) : ""}</p>
        <p class="w-id">${row.id}</p></div>
        ${row.customerNote ? html`<p class="wp-work-note"><b>Customer note</b>${row.customerNote}</p>` : ""}
        <div id="wPackSheet" data-id="${row.id}" ${hasDraft ? raw("data-unsaved-order") : ""}></div></div></section>`,
      action => { if (action === "back") back(); });
    mountPacking($("#wPackSheet"));
  }
  function orderWorkAction(row) {
    const step = preparation.dispatchStep(row);
    // Keep the per-order delivery options accessible while Admin can resolve setup or billing in Attention.
    if (status !== "attention" && ["settings","account"].includes(step?.action)) return null;
    return step;
  }
  const orderActionLabel = (row) => orderWorkAction(row)?.actionLabel || (canShipRoyalMail(row)
    ? ({New:"Open packing list", Preparing:"Continue packing", Ready:"Open delivery"}[row.status] || "View delivery")
    : "Mark " + nextStatus(row)?.toLowerCase());
  function orderRow(row) {
    const next = nextStatus(row), busy = quickBusy.has(row.id), problem = orderErrors.get(row.id);
    const chosen = picked.has(row.id);
    return html`<div class="w-order-entry ${picking ? "is-picking" : row.id === previewOrder && !hideOrderPreview ? "w-order-selected" : ""}" data-order-entry="${row.id}" aria-busy="${busy}"><button class="item w-order" type="button" data-act="${picking ? "wh-pick" : "wh-order"}" data-id="${row.id}" ${picking ? html`aria-pressed="${chosen}"` : wideOrders.matches ? html`aria-pressed="${row.id === previewOrder && !hideOrderPreview}" aria-controls="wOrderPreview"` : ""} ${busy ? raw("disabled") : ""}><span class="ic ${picking ? chosen ? "ok w-pick-on" : "mut w-pick-off" : row.preview === false ? "acc" : "mut"}">${picking ? chosen ? svg("ok") : html`<span class="w-pick-ring" aria-hidden="true"></span>` : svg("coffee")}</span><span class="tx"><b>${row.business || customer(row.customerId)?.business || row.createdName}</b><span>${shortId(row.id)}… · ${date(row.createdAt)}</span><span>${row.locationSnapshot?.name ? row.locationSnapshot.name + " · " : ""}${row.delivery} · ${row.packs} ${row.packs === 1 ? "bag" : "bags"} · ${weight(row.grams)}</span>${row.dispatchDate || row.standing ? html`<span class="w-dispatch">${row.dispatchDate ? `Dispatch ${day(row.dispatchDate)}` : ""}${row.dispatchDate && row.standing ? " · " : ""}${row.standing ? `Standing order, ${everyText(row.standing.every)}` : ""}</span>` : ""}${row.reference ? html`<span>Reference: ${row.reference}</span>` : ""}${row.customerNote ? html`<span class="w-has-note">Customer comments</span>` : ""}${requestedStanding(row) ? html`<span class="w-has-note">Standing order requested, ${everyText(row.standingRequest.every)}</span>` : ""}${row.takenFor ? html`<span>Taken by ${row.createdName} (${row.takenFor.source.toLowerCase()})</span>` : ""}${row.tab && !row.tabClearedId ? html`<span class="w-has-note">On tab</span>` : ""}${row.preview === false ? "" : html`<span class="w-test-label">Staff preview · ${row.createdName}</span>`}</span><span class="end"><strong class="num">${orderTotal(row)}</strong>${orderPill(row, true)}<span class="chev">${svg("chev")}</span></span>${compactOrder(row)}</button>
      ${!picking && (next || problem) ? html`<div class="w-order-actions"><div class="w-order-feedback" data-order-error="${row.id}" role="alert" ${problem ? "" : raw("hidden")}>${problem ? html`<p>${problem.message}</p><button class="btn sm soft" type="button" data-act="wh-refresh-orders" data-id="${row.id}">Reload orders</button>` : ""}</div>${next ? html`<button class="btn sm soft" type="button" data-act="wh-next" data-id="${row.id}" aria-label="${orderActionLabel(row)} · ${row.business || "order"}" ${busy || problem ? raw("disabled") : ""}>${busy ? "Saving…" : orderActionLabel(row)}</button>` : ""}</div>` : ""}</div>`;
  }
  // Who gets an email for each new customer order (sent from orders@staffstrangerscoffee.com).
  async function openOrderEmails() {
    emailHealthToken++;
    const visit = location.hash, session = packingSession, opener = document.activeElement;
    const retained = emailDraft;
    let settings = retained?.settings || await api("GET", "/api/admin/wholesale/order-emails");
    if (!isActive() || session !== packingSession || visit !== location.hash) return;
    const view = () => html`<div class="w-sheet wp-sheet"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">New-order alerts</h2><p class="hint">An email for every new customer order, from ${settings.from}. Replies go to the customer.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      ${settings.sending ? "" : html`<p class="err">Order email delivery is unavailable. Check System health for provider status.</p>`}
      <form id="wOrderEmailsForm" class="w-order-emails" novalidate><div class="checks"><label><input id="wOrderEmailsOn" type="checkbox" ${(retained?.enabled ?? settings.enabled) ? raw("checked") : ""}>Email new orders</label></div>
      <label class="field"><span class="fl">Send to</span><textarea id="wOrderEmailsTo" rows="3" autocapitalize="none" spellcheck="false" aria-describedby="wOrderEmailsHint">${retained?.toText ?? settings.to.join("\n")}</textarea></label><p class="hint" id="wOrderEmailsHint">One address per line, up to 5.</p>
      <h3>Customers</h3><div class="checks"><label><input id="wConfirmCustomers" type="checkbox" ${(retained?.confirmCustomers ?? settings.confirmCustomers !== false) ? raw("checked") : ""}>Email customers about their orders</label></div><p class="hint">When an order is placed, when a collection is ready to collect, and when it's shipped or collected.</p>
      <p class="hint">The business’s current order email receives the confirmation and the shipping or collection notice. It also receives changes Strangers makes to standing orders. Replies come to the first address above.</p>
      <p class="err" id="wOrderEmailsErr" role="alert" hidden></p></form>
      <div class="row w-actions"><button class="btn soft" type="button" data-sheet="test" ${(settings.emailTestAvailable ?? settings.sending) ? "" : raw("disabled")}>Send a test email</button><button class="btn" type="button" data-sheet="save">Save</button></div>
      <h3>Slack</h3><p class="hint" id="wSlackState">${settings.slack ? "Each new order is posted to the orders channel: straight away from 07:45 to 16:45 (Sunday 10:00 to 15:30), otherwise at 07:50 (Sunday 10:00)." : "Slack order delivery is unavailable. Check System health for provider status."}</p>
      <div class="row w-actions"><button class="btn soft" type="button" data-sheet="slack-test" ${(settings.slackTestAvailable ?? settings.slack) ? "" : raw("disabled")}>Send a test to Slack</button></div>
      ${(settings.sending && settings.emailTestAvailable === false || settings.slack && settings.slackTestAvailable === false) ? html`<p class="hint">Direct tests require provider credentials on this Worker.</p>` : ""}</div>`;
    const deliveryView = () => html`<section class="w-order-section" aria-label="Notification delivery"><h3 id="wDeliveryTitle" tabindex="-1">Notification delivery</h3><p class="hint">Provider acceptance is separate from delivery and inbox placement.</p><button class="btn sm soft" type="button" data-sheet="email-health">Email health and setup</button>${["email", "slack"].map(channel => { const counts = settings.delivery?.[channel] || {pending:0,failed:0,unknown:0}; return html`<p id="wDelivery-${channel}" class="hint">${channel === "email" ? "Order emails" : "Slack posts"}: ${counts.pending} waiting · ${counts.failed} retrying or failed · ${counts.unknown} need review${channel === "email" && counts.skipped ? ` · ${counts.skipped} skipped after internal recipients changed` : ""}${counts.oldestWaitingAt && Date.now() - counts.oldestWaitingAt >= 60000 ? ` · oldest due ${Math.floor((Date.now() - counts.oldestWaitingAt) / 60000)} min ago` : ""}</p><div class="toolbar">${counts.failed ? html`<button class="btn sm soft" type="button" data-sheet="retry-${channel}">Retry failed ${channel === "email" ? "emails" : "posts"}</button>` : ""}${counts.unknown ? html`<button class="btn sm soft" type="button" data-sheet="review-${channel}">Review uncertain ${channel === "email" ? "emails" : "posts"}</button>` : ""}</div>`; })}<div id="wLegacyDispatch">${(settings.delivery?.legacyDispatch || []).map(row => html`<button class="btn sm soft" type="button" data-sheet="review-legacy" data-id="${row.id}">Review previous failed dispatch: ${row.business}</button>`)}</div><div id="wRetryConfirm" class="w-order-feedback" role="group" aria-label="Confirm notification retry" aria-describedby="wRetryWarning" tabindex="-1" hidden><p id="wRetryWarning">Check whether these notifications already arrived. Retrying an uncertain delivery may send a duplicate.</p><div class="toolbar"><button class="btn sm" type="button" data-sheet="retry-reviewed">Retry after checking</button><button class="btn sm soft" type="button" data-sheet="retry-cancel">Cancel</button></div></div></section>`;
    let reviewedChannel = null, reviewedOrder = null, reviewTrigger = null, retrying = false;
    const fail = (error) => { const box = $("#wOrderEmailsErr"); if (box) { box.textContent = error.message; box.hidden = false; } };
    openSheet(view(), async (action, button) => {
      if (action === "close") { closeSheet(); return; }
      $("#wOrderEmailsErr").hidden = true;
      if (action === "email-health") { emailDraft = {settings,enabled:$("#wOrderEmailsOn").checked,toText:$("#wOrderEmailsTo").value,confirmCustomers:$("#wConfirmCustomers").checked}; try { await openEmailHealth(); } catch(error) { fail(error); } return; }
      if (action === "retry-cancel") {
        $("#wRetryConfirm").hidden = true;
        reviewTrigger?.focus();
        reviewedChannel = reviewedOrder = reviewTrigger = null;
        return;
      }
      if (action.startsWith("review-")) {
        reviewedChannel = action.slice(7);
        reviewedOrder = button?.dataset.id || null;
        reviewTrigger = button;
        const confirmation = $("#wRetryConfirm");
        confirmation.hidden = false;
        confirmation.scrollIntoView({ block: "center", behavior: "instant" });
        confirmation.focus({ preventScroll: true });
        return;
      }
      if (action.startsWith("retry-") && action !== "retry-cancel") {
        if (retrying) return;
        const unknown = action === "retry-reviewed", channel = unknown ? reviewedChannel : action.slice(6);
        if (!["email", "slack", "legacy"].includes(channel)) return;
        retrying = true;
        try {
          const result = await api("POST", `/api/admin/wholesale/order-emails/${channel}-retry`, { acknowledgeUnknown: unknown, ...(channel === "legacy" ? { orderId: reviewedOrder } : {}) });
          settings.delivery = result.delivery;
          reviewedChannel = reviewedOrder = reviewTrigger = null;
          const active = document.activeElement;
          put(deliveryHost, deliveryView());
          if (active === document.body || !active?.isConnected) deliveryHost.querySelector("#wDeliveryTitle").focus();
          toast(`${result.queued} notifications queued for retry`);
        }
        catch (error) { fail(error); } finally { retrying = false; }
        return;
      }
      if (action === "save") {
        const to = $("#wOrderEmailsTo").value.split(/[\s,;]+/).map((value) => value.trim()).filter(Boolean);
        try { settings = await api("PUT", "/api/admin/wholesale/order-emails", { ifVersion: settings.version, enabled: $("#wOrderEmailsOn").checked, to, confirmCustomers: $("#wConfirmCustomers").checked }); emailDraft = null; closeSheet(); toast(settings.enabled ? "Order emails saved" : "Order emails switched off"); await reload(); }
        catch (error) { if (error.code === "conflict") { settings = await api("GET", "/api/admin/wholesale/order-emails"); } fail(error); }
      }
      if (action === "slack-test") {
        try { await api("POST", "/api/admin/wholesale/order-emails/slack-test", {}); toast("Test posted to Slack"); }
        catch (error) { fail(error); }
      }
      if (action === "test") {
        try { const result = await api("POST", "/api/admin/wholesale/order-emails/test", {}); toast(`Test email sent to ${result.sent.join(", ")}`); }
        catch (error) { fail(error); }
      }
    }, opener);
    const deliveryHost = document.createElement("div"); put(deliveryHost, deliveryView()); $("#sheet .w-sheet").append(deliveryHost);
  }
  async function openEmailHealth(existing) {
    const current = sequence, token = ++emailHealthToken, origin = $("#sheet .w-sheet");
    let health = existing || await api("GET", "/api/admin/wholesale/order-emails/delivery");
    if (current !== sequence || token !== emailHealthToken || (origin && !origin.isConnected)) return;
    const labels = {accepted:"Accepted by provider",delivered:"Delivered to mail server",delayed:"Delivery delayed",bounced:"Bounced",complained:"Marked as spam",failed:"Delivery failed",suppressed:"Suppressed"};
    const code = value => html`<code class="w-email-code">${value}</code>`;
    const view = () => html`<div class="w-sheet w-email-health"><div class="wp-sheet-head"><div><button class="btn sm soft" type="button" data-sheet="email-back">Back to order alerts</button><h2 id="sheetTitle" tabindex="-1">Email health</h2><p class="hint">Delivery feedback and sender authentication for wholesale and staff emails.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      <section><h3>Delivery feedback</h3><p class="hint" id="wEmailWebhook">${health.webhookConfigured ? health.lastWebhookAt ? `Signed feedback last received ${date(health.lastWebhookAt)}.` : "Signing secret configured. Waiting for the first verified event." : "Not connected. Complete the Resend webhook setup below to receive delivery feedback."}</p><p class="hint">Delivered means the recipient’s mail server accepted it. The inbox or spam folder is decided by their provider.</p><button class="btn sm soft" type="button" data-sheet="email-refresh">Refresh feedback</button>
      ${health.staff && (health.staff.queued || health.staff.retrying || health.staff.needsReview) ? html`<p class="hint">Staff email · ${health.staff.queued} queued · ${health.staff.retrying} retrying · ${health.staff.needsReview} need review. Review Activity for details.</p>` : ""}
      <div class="w-email-messages" id="wEmailMessages">${health.messages.length ? health.messages.map(message => html`<article>
        <b>${message.name || message.recipient}</b><span>${message.recipient}</span><span>${message.subject}</span>
        ${message.orderReference ? html`<span class="hint">${message.orderReference}</span>` : ""}
        <span class="hint">${message.stream === "wholesale" ? "Wholesale" : message.stream === "crm" ? "Customers" : "Staff rota"} · ${date(message.acceptedAt)}</span>
        <strong>${labels[message.status] || "Awaiting feedback"}</strong>${message.detail ? html`<span class="hint">${message.detail}</span>` : ""}
      </article>`) : html`<p class="hint">Messages appear here after Resend accepts them.</p>`}</div></section>
      <section><h3>Suppressed addresses</h3><p class="hint">Further sends to these addresses are blocked. Correct the address or resolve the issue in Resend; only verified provider feedback removes the block.</p>${health.suppressed.length ? health.suppressed.map(row=>html`<p class="hint">${row.email} · ${row.source}</p>`) : html`<p class="hint">No verified suppressions recorded.</p>`}</section>
      <section><h3>Sender authentication</h3><p class="hint">${health.setup.senders.join(" · ")}</p><p class="hint">DMARC reporting address · ${health.setup.reportTo || "Set a monitored inbox"}. External reporters need a TXT record in the receiving domain’s DNS.</p><button class="btn sm soft" type="button" data-sheet="email-dns">Check published DNS</button><p class="hint" id="wEmailDns" role="status">Use Check published DNS to see the current records.</p>
      ${health.setup.records.map((record,index)=>html`<div class="w-email-record"><b>${record.type} record</b>${code(record.name)}${code(record.value)}<button class="btn sm soft" type="button" data-sheet="email-copy-record" data-id="${index}">Copy record</button></div>`)}</section>
      <section><h3>Connect Resend feedback</h3><p class="hint">In Resend → Webhooks, add this endpoint and subscribe to delivery, bounce, complaint, failure and suppression events:</p>${code(health.setup.webhookUrl)}<button class="btn sm soft" type="button" data-sheet="email-copy-url">Copy webhook URL</button><p class="hint">Save Resend’s signing secret in Cloudflare Worker → Settings → Variables and Secrets as ${health.setup.webhookSecretName}. The secret is never displayed here.</p><p class="hint">In Resend’s sending-domain settings, keep open and click tracking disabled for operational emails. Public DNS records alone cannot prove a received message passed SPF, DKIM and DMARC; check its original headers.</p><p class="hint">DNS records and provider settings require configuration in their respective dashboards. This window checks DNS without changing it.</p></section><p class="err" id="wEmailHealthError" hidden role="alert"></p></div>`;
    openSheet(view(), async(action,button)=>{
      const error = $("#wEmailHealthError"); if (error) error.hidden=true;
      try {
        if (action === "email-back") { await openOrderEmails(); return; }
        if (action === "email-refresh") { const next=await api("GET","/api/admin/wholesale/order-emails/delivery");if(current===sequence && token===emailHealthToken && panel.isConnected)await openEmailHealth(next);return; }
        if (action === "email-dns") {
          const result = await api("GET", "/api/admin/wholesale/order-emails/delivery/dns"), target = panel.querySelector("#wEmailDns");
          if (target && panel.isConnected) target.textContent = result.domains.map(row => {
            const checks = [`DMARC ${row.dmarc}`, `Resend DKIM ${row.dkim}`, `bounce-domain SPF ${row.bounceSpf}`];
            if (row.reportAddress) checks.push(`reporting address ${row.reportAddress}`);
            if (row.reportAuthorization) checks.push(`external reporting authorisation ${row.reportAuthorization.status}`);
            return `${row.domain} · ${checks.join(" · ")}`;
          }).join(". ");
          return;
        }
        if (action === "email-copy-url") { await navigator.clipboard.writeText(health.setup.webhookUrl);toast("Webhook URL copied");return; }
        if (action === "email-copy-record") { const record=health.setup.records[Number(button.dataset.id)];if(record){await navigator.clipboard.writeText(`${record.name}\n${record.type}\n${record.value}`);toast("DNS record copied");} }
      } catch(e) { if(error?.isConnected){error.textContent=e.message;error.hidden=false;} }
    });
    const panel = $("#sheet .w-email-health");
  }
  // The ordering page's announcement bar: a heading, a message, Information or Important, optional dates, on or off.
  let announcementRequest = 0;
  async function openAnnouncement(opener) {
    const visit = location.hash, session = packingSession;
    const routeCurrent = () => isActive() && session === packingSession && visit === location.hash;
    const sheet = getSheetVersion(), request = ++announcementRequest;
    const endpoint = "/api/admin/wholesale/announcement";
    const opening = () => routeCurrent() && opener?.isConnected && sheet === getSheetVersion() && request === announcementRequest;
    let a;
    try { a = await api("GET", endpoint); }
    catch (error) { if (opening()) throw error; return; }
    if (!opening()) return;
    const fmtDay = (d) => d ? new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "";
    const state = () => !a.enabled ? "Off: customers don’t see it." : a.showing ? `Showing on the ordering page now${a.until ? `, until the end of ${fmtDay(a.until)}` : ""}.` : a.from ? `Switched on: shows from ${fmtDay(a.from)}${a.until ? ` to ${fmtDay(a.until)}` : ""}.` : "Switched on, but its dates have passed.";
    const view = () => html`<div class="w-sheet wp-sheet"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Announcement</h2><p class="hint">A message at the top of the wholesale ordering page, such as Christmas dispatch dates or a closure. Customers can close it; a new message shows again.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      <p class="hint w-ann-state" id="wAnnState">${state()}</p>
      <form id="wAnnForm" class="w-ann" novalidate>
        <div class="checks"><label><input id="wAnnOn" type="checkbox" ${a.enabled ? raw("checked") : ""}>Show it to customers</label></div>
        <label class="field"><span class="fl">Heading (optional)</span><input id="wAnnTitle" maxlength="80" value="${a.title}" placeholder="Christmas dispatch dates"></label>
        <label class="field"><span class="fl">Message</span><textarea id="wAnnMessage" rows="5" maxlength="500" placeholder="Last dispatch before Christmas: Friday 19 December. We reopen on Monday 5 January.">${a.message}</textarea></label>
        <p class="hint"><span id="wAnnCount">${a.message.length}</span> of 500 characters. New lines are kept.</p>
        <fieldset class="field w-ann-tone"><legend class="fl">Style (see the preview)</legend><div class="checks"><label><input type="radio" name="wAnnTone" value="info" ${a.tone !== "important" ? raw("checked") : ""}>Information</label><label><input type="radio" name="wAnnTone" value="important" ${a.tone === "important" ? raw("checked") : ""}>Important</label></div></fieldset>
        <div class="w-ann-dates"><label class="field"><span class="fl">Show from (optional)</span><input id="wAnnFrom" type="date" value="${a.from}"></label><label class="field"><span class="fl">Until the end of (optional)</span><input id="wAnnUntil" type="date" value="${a.until}"></label></div>
        <h3>Preview</h3>
        <div class="w-ann-preview" id="wAnnPreview" aria-live="polite"></div>
        <p class="err" id="wAnnErr" role="alert" hidden></p>
        <section id="wAnnLatest" aria-labelledby="wAnnLatestTitle" hidden></section>
      </form>
      <div class="row w-actions"><button class="btn" type="button" data-sheet="save">Save</button></div></div>`;
    const field = selector => form.querySelector(selector);
    const draft = () => ({
      enabled: field("#wAnnOn").checked,
      title: field("#wAnnTitle").value,
      message: field("#wAnnMessage").value,
      tone: field('input[name="wAnnTone"]:checked')?.value || "info",
      from: field("#wAnnFrom").value,
      until: field("#wAnnUntil").value,
    });
    const preview = () => {
      const box = field("#wAnnPreview"), values = draft();
      const title = values.title.trim(), message = values.message.trim(), important = values.tone === "important";
      field("#wAnnCount").textContent = String(values.message.length);
      box.className = `w-ann-preview${important ? " important" : ""}`;
      box.replaceChildren(...(message ? [Object.assign(document.createElement("strong"), { textContent: title, hidden: !title }), Object.assign(document.createElement("p"), { textContent: message })] : [Object.assign(document.createElement("p"), { className: "hint", textContent: "Write a message to see it here." })]));
    };
    const fail = message => {
      const box = field("#wAnnErr");
      box.textContent = message;
      box.hidden = false;
    };
    openSheet(view(), async (action, button) => {
      if (action !== "save") return;
      const current = () => routeCurrent() && form.isConnected;
      const submitted = draft();
      const latest = field("#wAnnLatest");
      field("#wAnnErr").hidden = true;
      let saved;
      try {
        saved = await api("PUT", endpoint, { ifVersion: a.version, ...submitted });
      } catch (error) {
        if (!current()) return;
        if (error.code !== "conflict") { fail(error.message); return; }
        try {
          const newer = await api("GET", endpoint);
          if (!current()) return;
          a = newer;
        } catch {
          if (!current()) return;
          latest.hidden = true;
          button.textContent = "Save";
          fail("The announcement changed elsewhere. We couldn’t load the latest version. Your draft is still here. Try saving again to check the latest version.");
          return;
        }
        fieldState.textContent = state();
        put(latest, html`<h3 id="wAnnLatestTitle">Latest saved announcement</h3>
          <p>${a.enabled ? "On" : "Off"} · ${a.tone === "important" ? "Important" : "Information"} · ${a.from ? fmtDay(a.from) : "No start date"} to ${a.until ? fmtDay(a.until) : "no end date"}</p>
          <div class="w-ann-preview">${a.title ? html`<strong>${a.title}</strong>` : ""}<p>${a.message || "No message"}</p></div>`);
        latest.hidden = false;
        button.textContent = "Save my draft";
        fail("The announcement changed elsewhere. Compare the latest saved announcement with your draft before saving again.");
        return;
      }
      if (!current()) return;
      a = saved;
      if (JSON.stringify(draft()) !== JSON.stringify(submitted)) {
        fieldState.textContent = state();
        latest.hidden = true;
        button.textContent = "Save";
        toast("Submitted announcement saved. Your newer edits are still open.");
        return;
      }
      closeSheet();
      toast(a.showing ? "Announcement showing on the ordering page" : a.enabled ? "Announcement saved: it shows on its start date" : "Announcement switched off");
      await reload();
    }, opener);
    const form = $("#wAnnForm"), fieldState = $("#wAnnState");
    preview();
    form.addEventListener("input", preview);
  }
  // Mark the picked orders preparing, ready or dispatched: one version-checked save each, the same as the quick
  // step (dispatch emails and standing orders work as usual). Orders only move forward; staff previews are left
  // alone. Dispatching asks once more, because customers are emailed.
  function batchControls() {
    const chosen = (data?.orders || []).filter((row) => picked.has(row.id));
    if (batch?.running) return html`<span class="w-batch-label" aria-live="polite">Saving ${batch.done} of ${batch.total}…</span>`;
    if (batch?.confirm) {
      const n = chosen.filter((row) => movable(row, "Dispatched")).length;
      return html`<span class="w-batch-label">Mark ${n} ${n === 1 ? "order" : "orders"} dispatched? Customers are emailed that their order has been shipped or collected.</span><button class="btn sm" type="button" data-act="wh-batch-confirm">Dispatch ${n}</button><button class="btn sm soft" type="button" data-act="wh-batch-cancel">Cancel</button>`;
    }
    return html`<span class="w-batch-label">Selected orders:</span>${[["Preparing", "Mark preparing"], ["Ready", "Mark ready"], ["Dispatched", "Mark dispatched"]].map(([to, label]) => { const n = chosen.filter((row) => movable(row, to)).length; return html`<button class="btn sm soft" type="button" data-act="wh-batch" data-id="${to}" ${n ? "" : raw("disabled")}>${n ? `${label} (${n})` : label}</button>`; })}${chosen.some(row => bikeOrder(row) && ["New", "Preparing"].includes(row.status)) ? html`<span class="w-batch-label">Open each bike order to enter its box count and packed weight before marking it ready.</span>` : ""}`;
  }
  function refreshBatch() { const box = $("#wBatch"); if (box) put(box, batchControls()); }
  async function runBatch(to) {
    const targets = data.orders.filter((row) => picked.has(row.id) && movable(row, to)).map(row => ({ ...row }));
    if (!targets.length || batch?.running) return;
    const operation = { running: true, done: 0, total: targets.length };
    batch = operation; refreshBatch();
    let saved = 0, failed = 0, conflict = false;
    for (const row of targets) {
      if (batch !== operation) return;
      try {
        const result = await api("PATCH", `/api/admin/wholesale/orders/${row.id}`, { ifVersion: row.version, status: to, customerId: row.customerId, note: row.note || "", trackingUrl: row.trackingUrl || "" });
        if (batch !== operation) return;
        if (result.order?.id !== row.id || result.order.status !== to || !Number.isSafeInteger(result.order.version) || result.order.version <= row.version) throw new Error("The status update could not be confirmed.");
        saved++; picked.delete(row.id);
      } catch (error) { if (batch !== operation || error.code === "session_changed" || error.code === "session_unverified" || error.status === 401 || error.status === 403) { if (batch === operation) batch = null; return; } failed++; if (error.code === "conflict") conflict = true; }
      operation.done++; refreshBatch();
    }
    if (batch !== operation) return; batch = null;
    await reload();
    const word = to.toLowerCase();
    toast(failed ? `${saved} marked ${word}. ${failed} couldn't be saved${conflict ? " (changed elsewhere)" : ""}; they're still selected.` : `${saved} ${saved === 1 ? "order" : "orders"} marked ${word}.`);
  }
  function refreshPicks() {
    document.querySelectorAll('[data-act="wh-pick"]').forEach((button) => {
      const chosen = picked.has(button.dataset.id), icon = button.querySelector(".ic");
      button.setAttribute("aria-pressed", String(chosen));
      icon.className = `ic ${chosen ? "ok w-pick-on" : "mut w-pick-off"}`;
      put(icon, chosen ? svg("ok") : html`<span class="w-pick-ring" aria-hidden="true"></span>`);
    });
    const count = $(".w-picked-count"); if (count) count.textContent = picked.size ? `${picked.size} selected` : "Tap orders to select them";
    for (const act of ["wh-totals", "wh-print-picked"]) { const button = $(`.w-picking [data-act="${act}"]`); if (button) button.disabled = !printUI || !picked.size; }
    if (!batch?.running) { batch = null; refreshBatch(); }
  }
  function refreshOrderFeedback(id) {
    const entry = document.querySelector(`[data-order-entry="${id}"]`);
    if (!entry) return;
    const row = data.orders.find((order) => order.id === id);
    if (!row) return;
    const busy = quickBusy.has(id), problem = orderErrors.get(id), next = nextStatus(row);
    entry.setAttribute("aria-busy", String(busy));
    const orderButton = entry.querySelector('[data-act="wh-order"]');
    if (orderButton) orderButton.disabled = busy;
    const button = entry.querySelector('[data-act="wh-next"]');
    if (button) { button.disabled = busy || !!problem || !next; button.textContent = busy ? "Saving…" : next ? orderActionLabel(row) : "Up to date"; }
    const feedback = entry.querySelector('[data-order-error]');
    if (feedback) {
      feedback.hidden = !problem;
      put(feedback, problem ? html`<p>${problem.message}</p><button class="btn sm soft" type="button" data-act="wh-refresh-orders" data-id="${id}">Reload orders</button>` : html``);
    }
  }
  async function advanceOrder(id, fromChecklist = false, backTo = null) {
    if (quickBusy.has(id) || orderErrors.has(id)) return;
    const row = packingRow(id), next = row && (backTo || nextStatus(row));
    if (!next) return;
    const step = !backTo && orderWorkAction(row);
    if (step?.action === "settings") return onShippingViewChange("settings");
    if (step?.action === "handover") return onShippingViewChange("collection");
    if (step?.action === "account" && row.customerId) {
      return onPaymentHub(hubHref("invoices", {tool:"legacy-account", customer:row.customerId, from:"dispatch"}));
    }
    if (bikeOrder(row) && next === "Ready" && (!backTo || !row.bikeParcel)) {
      editOrder(id, {status: "Ready", requirePacked: fromChecklist && !backTo}, row);
      requestAnimationFrame(() => $("#wBikeBoxes")?.focus());
      return;
    }
    if (canShipRoyalMail(row) && !backTo) {
      const back = latest => editOrder(row.id, null, latest || packingRow(row.id));
      if (next === "Dispatched") {
        if (!fromChecklist) {
          await royalMailShipping(row, async () => {
            closeSheet(); await reload();
            const action = document.querySelector(`[data-act="wh-next"][data-id="${CSS.escape(row.id)}"]`);
            if (action) action.focus({preventScroll:true}); else focusOrderList(row.id);
          }, "Back to orders");
        } else await royalMailShipping(row, $("#wPackSheet") && packingSheetBack || back);
        return;
      }
      if (!fromChecklist) {
        openPackingSheet(row, back);
        return;
      }
    }
    if (next === "Dispatched" && !backTo) { dispatchOrder(row); return; }
    const session = packingSession;
    const source = fromChecklist ? document.activeElement : document.querySelector(`[data-act="wh-next"][data-id="${id}"]`);
    const wasFocused = document.activeElement === source;
    let restoreFocus = false;
    quickBusy.add(id); refreshOrderFeedback(id); if (fromChecklist) refreshPacking(id);
    try {
      const result = await api("PATCH", `/api/admin/wholesale/orders/${id}`, { ifVersion: row.version, status: next, customerId: row.customerId, note: row.note || "", ...(fromChecklist && next === "Ready" && !backTo ? { requirePacked: true } : {}) });
      if (session !== packingSession) return;
      if (result.order?.id !== id || result.order.status !== next || result.order.version !== row.version + 1) throw new Error("The status update could not be confirmed. Reload orders to check the latest status.");
      if (packingSheetRow?.id === id) packingSheetRow = result.order;
      orderErrors.delete(id);
      restoreFocus = wasFocused && (document.activeElement === source || document.activeElement === document.body);
      await reload();
      if (session === packingSession && fromChecklist && !backTo && next === "Ready" && canShipRoyalMail(row)) {
        if ($("#wPackSheet")?.dataset.id === id || packingOrder === id && $("#scrim").hidden) {
          await royalMailShipping(result.order, $("#wPackSheet") && packingSheetBack || (latest => editOrder(id, null, latest)));
        }
      }
      if (session === packingSession) toast(backTo ? `${row.business || "Order"} moved back to ${next === "New" ? "Received" : next}.` : `${row.business || "Order"} marked ${next.toLowerCase()}.`);
    } catch (error) {
      if (session !== packingSession) return;
      orderErrors.set(id, { version: row.version, message: error.message + " Reload orders before updating this order again." });
      restoreFocus = wasFocused && (document.activeElement === source || document.activeElement === document.body);
    } finally {
      if (session === packingSession) { quickBusy.delete(id); refreshOrderFeedback(id); if (fromChecklist) refreshPacking(id); }
      if (session === packingSession && restoreFocus && $("#scrim").hidden) {
        const target = (fromChecklist && document.querySelector(`[data-id="${id}"] [data-pack-line]:enabled, [data-id="${id}"] [data-pack-next]:enabled`)) || document.querySelector(`[data-act="wh-refresh-orders"][data-id="${id}"]`) || document.querySelector(`[data-act="wh-next"][data-id="${id}"]`) || document.querySelector(`[data-act="wh-order"][data-id="${id}"]`) || orderStatusControl();
        target?.focus({ preventScroll: true });
      }
    }
  }
  function bookedTrackingUrl(shipment) {
    if (!shipment || shipment.orderChanged || shipment.reviewRequired || !["labelled", "dispatched"].includes(shipment.state)) return null;
    const canonical = preparation.royalMailTrackingUrl(shipment.trackingNumber);
    return canonical && canonical === shipment.trackingUrl ? canonical : null;
  }
  function validTrackingUrl(value) {
    if (!value) return true;
    if (value.length > 2000 || !/^https?:\/\//i.test(value) || /[\u0000-\u001f\u007f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value)) return false;
    try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !!url.hostname && !url.username && !url.password; }
    catch { return false; }
  }
  const canShipRoyalMail = (row) => row.preview === false && !!row.customerId && /^(delivery|courier)$/i.test(row.delivery) && row.status !== "Cancelled";
  function deliveryStep(row, shipping) {
    const scan = shipping?.scanDispatch, shipment = shipping?.shipment;
    if (row.status === "New") return {title:"Order received", detail:"Check the packing list and customer instructions before you start.", action:"Open packing list"};
    if (row.status === "Preparing") return {title:"Pack the coffee", detail:"Tick each coffee as you pack it. Once every line is packed, continue to the label.", action:"Continue packing"};
    if (row.status === "Dispatched" && !scan) return {title:"Dispatched", detail:"View the delivery and its tracking details.", action:"View delivery"};
    if (!shipping) return {title:"Ready for dispatch", detail:"Open the delivery to check its label and tracking.", action:"Open delivery"};
    if (shipping.orderVersion !== row.version && scan?.state !== "dispatched") return {title:"Order updated", detail:"Review the latest order before continuing.", action:"View delivery"};
    const scanStage = preparation.royalMailScanStage(scan);
    if (scanStage) return {...scanStage, action:scan.parcels?.some(parcel => parcel.issue) ? "Review dispatch" : shipping.multiBox ? "View boxes" : ["unavailable", "review", "overdue"].includes(scan.state) ? "Review tracking" : "View tracking"};
    if (shipping.multiBox) return {title:"Label each box", detail:`${shipping.boxesReadyForHandover || 0} of ${shipping.boxCount} labels downloaded. Review each box’s contents and sealed weight.`, action:"Manage boxes"};
    if (shipment?.retiredTest) return {title:"Test request archived",detail:"Review the archived request or link an existing booking.",action:"Review postage"};
    if (shipment?.recovery || shipment?.state === "booking" || shipment?.state === "review") return {title:"Postage request pending",detail:"Check the existing request before taking another action.",action:"Check label request"};
    if (shipment?.state === "failed" || shipment?.orderChanged || shipment?.reviewRequired || shipment?.problem) return {title:"Postage needs attention", detail:"Review the existing shipment and its latest message.",action:"Review postage"};
    if (shipment?.orderId && ["labelled", "dispatched"].includes(shipment.state)) return {title:"Label ready to print", detail:"Download the label PDF and attach it to the sealed parcel.",action:"Open label"};
    if (shipment?.orderId) return {title:"Postage recorded", detail:"Check the existing booking for its label.", action:"Check shipment"};
    if (shipping.bookingEnabled === false || !shipping.enabled || shipping.bookingConfigured === false) return {title:"Royal Mail booking unavailable", detail:"Review shipping settings or record a delivery with another courier.", action:"Review delivery"};
    return {title:"Prepare a Royal Mail label", detail:"Check the delivery address and sealed parcel weight before requesting postage.",action:"Prepare Royal Mail label"};
  }
  function orderJourney(row, shipping, desktop = false) {
    const step = deliveryStep(row, shipping);
    const packingStage = ["New", "Preparing"].includes(row.status);
    const done = row.status === "Ready" && shipping?.orderVersion === row.version && preparation.canFinishParcelPreparation(shipping);
    const manual = row.status === "Ready" && canShipRoyalMail(row) && shipping?.orderVersion === row.version && preparation.canReviewManualHandover(shipping);
    const scanState = shipping?.scanDispatch?.state;
    const needsReview = shipping?.scanDispatch?.parcels?.some(parcel => parcel.issue) || ["unavailable", "review", "overdue"].includes(scanState) || (!scanState && (shipping?.shipment?.problem || shipping?.shipment?.reviewRequired));
    const mark = needsReview ? "warn" : scanState === "dispatched" || row.status === "Dispatched" ? "ok" : done ? "clock" : packingStage ? "coffee" : "doc";
    return html`<div class="w-journey-heading"><span class="w-journey-icon w-journey-icon-${mark}">${svg(mark)}</span><span>Delivery journey</span></div>
      <div data-delivery-track></div><div class="w-journey-instruction"><h3>${step.title}</h3><p>${step.detail}</p></div>
      <div class="w-journey-actions${manual ? " has-manual" : ""}">${done ? html`<button class="btn" type="button" title="Return to parcels to prepare" ${desktop ? html`data-act="wh-parcel-done"` : html`data-sheet="parcel-done"`}>Done</button>` : ""}
        <button class="btn${done ? " soft" : ""}" type="button" ${desktop ? html`data-act="${packingStage ? "wh-pack" : "wh-preview-shipment"}" data-id="${row.id}"` : html`data-sheet="${packingStage ? "pack-order" : "royal-mail"}"`}>${manual && !shipping.multiBox ? "View tracking" : step.action}${svg("chev")}</button>
        ${manual ? html`<button class="btn soft" type="button" ${desktop ? html`data-act="wh-manual-handover" data-id="${row.id}"` : html`data-sheet="manual-handover"`}>Manual dispatch</button>` : ""}</div>`;
  }
  async function hydrateJourney(row, host = $("#wAdminJourney")) {
    if (!host || !row) return;
    host.dataset.mounted = "true";
    const session = packingSession;
    const mount = shipping => {
      const track = packing.deliveryTrack(row, shipping?.scanDispatch, !!shipping?.shipment?.labelDownloadedAt || shipping?.readyForHandover);
      if (track) host.querySelector("[data-delivery-track]").replaceChildren(track);
    };
    mount();
    if (["Ready", "Dispatched"].includes(row.status)) {
      try {
        const shipping = await api("GET", `/api/admin/wholesale/orders/${encodeURIComponent(row.id)}/shipping`);
        if (session !== packingSession || !host.isConnected) return;
        const focused = host.contains(document.activeElement) && document.activeElement.closest("button");
        put(host, orderJourney(row, shipping, host.id === "wAdminPreviewJourney")); mount(shipping);
        if (focused) host.querySelector(focused.dataset.sheet ? `[data-sheet="${focused.dataset.sheet}"]` : `[data-act="${focused.dataset.act}"]`)?.focus({preventScroll:true});
      } catch { /* The Open delivery action retries the current shipping view and shows request errors. */ }
    }
    if (host.isConnected) host.dataset.loaded = "";
  }
  let shippingSheet, shippingRequest = 0;
  async function royalMailShipping(row, returnToOrder, backLabel = "Back to order", targetBox, hasDraft = !!$("#wPackSheet[data-unsaved-order]")) {
    if (!canShipRoyalMail(row)) return;
    if (!shippingSheet) {
      const sheet = $("#sheet"), request = ++shippingRequest, view = sequence, selected = previewOrder;
      // Leave the original order and its draft usable while the file downloads. A different
      // sheet, a new draft edit, or a different selection supersedes the original action.
      const cancel = () => { if (request === shippingRequest) shippingRequest++; };
      const observer = new MutationObserver(cancel);
      observer.observe(sheet, { childList: true });
      sheet.addEventListener("input", cancel);
      try {
        // The loader reports and retries a failed stylesheet. The original action remains available.
        let loaded;
        try { loaded = await loadFeature("wh-shipping"); }
        catch { return; }
        if (!loaded || request !== shippingRequest || observer.takeRecords().length ||
            view !== sequence || selected !== previewOrder) return;
        shippingSheet = install(window.WholesaleShipping, { $, ...featureOptions, bookedTrackingUrl, canShipRoyalMail,
          dispatchOrder, editorHead, field, finishParcelPreparation, getPackingSession: () => packingSession,
          packing, preparation, saveForm, weight });
        if (!shippingSheet) {
          const inSheet = !$("#scrim").hidden, host = inSheet ? sheet : $("#main");
          let notice = host.querySelector(".w-shipping-unavailable");
          if (!notice) { notice = document.createElement("div"); notice.className = "w-shipping-unavailable"; host.append(notice); }
          put(notice, unavailable("Royal Mail shipping", inSheet));
          notice.querySelector("button").focus();
          return;
        }
      } finally {
        observer.disconnect();
        sheet.removeEventListener("input", cancel);
      }
    }
    return shippingSheet(row, returnToOrder, backLabel, targetBox, hasDraft);
  }
  // Admin can confirm dispatch without a scan. For "boxes", use the verified parcel records on the server
  // instead of accepting one tracking link for the whole order.
  // `local`: "Local delivery (no tracking)" (the owner's request, 30 Nov 2026), for our own or a local courier's
  // delivery with no tracking link: nothing to enter, the shipped email goes without a link and invoicing follows.
  async function reviewManualDispatch(row, back, opener) {
    if (row?.status !== "Ready" || !canShipRoyalMail(row)) return;
    const session = packingSession, path = `/api/admin/wholesale/orders/${encodeURIComponent(row.id)}/handover`;
    let selection, saving = false;
    const current = () => form.isConnected && session === packingSession && isActive();
    const leave = async dispatched => {
      if (!current()) return;
      closeSheet();
      if (dispatched) { await reload(); toast("Dispatched. Tracking saved to the wholesale order."); }
      if (session === packingSession && isActive() && $("#scrim").hidden) await back(dispatched);
    };
    openSheet(html`<form class="w-sheet w-editor" id="wManualHandover">${editorHead("Manual dispatch")}
      <div class="w-editor-body"><h3>${row.business || row.createdName}</h3><p class="w-id">${row.id}</p>
      <div class="w-order-section" data-handover-details><p class="hint" role="status">Checking parcel tracking numbers…</p></div></div>
      <footer class="w-editor-footer"><p class="err" role="alert"></p><div class="row w-actions"><button type="button" class="btn soft" data-sheet="handover-cancel">Cancel</button>
      <fieldset disabled class="w-delete-confirm-controls"><button type="submit" class="btn">Confirm dispatch</button></fieldset></div></footer></form>`, async action => {
      if (saving || !current()) return;
      if (action === "handover-cancel") { await leave(false); return; }
      if (action !== "submit" || !selection || !form.querySelector("input")?.checked) return;
      saving = true; controls.disabled = true; cancel.disabled = true;
      try {
        const reply = await api("POST", path, {confirmed:true, orders:[selection]});
        if (!current()) return;
        const result = reply.results?.[0];
        if (reply.results?.length !== 1 || result?.id !== row.id || result.ok !== true) throw new Error(result?.message || "Dispatch could not be confirmed.");
      } catch (error) {
        if (current()) {
          selection = null; saving = false; cancel.disabled = false;
          form.querySelector("input").disabled = true;
          form.querySelector(".err").textContent = error.message + " Reopen the order to check its latest parcel details.";
        }
        return;
      }
      await leave(true);
    }, opener);
    const form = $("#wManualHandover"), controls = form.querySelector("fieldset"), cancel = form.querySelector("[data-sheet=handover-cancel]");
    const details = form.querySelector("[data-handover-details]");
    const scrim = $("#scrim"), controller = new AbortController();
    const observer = new MutationObserver(() => { if (!form.isConnected) { controller.abort(); observer.disconnect(); } });
    observer.observe($("#sheet"), {childList:true});
    const dismiss = event => {
      if (!current() || (event.type === "keydown" ? event.key !== "Escape" : event.target !== scrim)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (!saving) cancel.click();
    };
    document.addEventListener("keydown", dismiss, {capture:true, signal:controller.signal});
    scrim.addEventListener("click", dismiss, {capture:true, signal:controller.signal});
    try {
      const {order, action} = await api("GET", path, undefined, controller.signal);
      if (!current()) return;
      const numbers = Array.isArray(order?.parcels) ? order.parcels.map(parcel => preparation.royalMailTrackingNumber(parcel?.number)) : [];
      if (action !== "dispatch" || order?.id !== row.id || order.version !== row.version || typeof order.token !== "string" || !order.token ||
          !numbers.length || numbers.some(number => !number) || new Set(numbers).size !== numbers.length) {
        throw new Error("The parcel details changed. Reopen the order to check its tracking numbers.");
      }
      selection = {id:order.id, version:order.version, token:order.token};
      put(details, html`${trackingReferences(numbers)}
        <label class="w-shipping-confirm"><input type="checkbox">${numbers.length === 1 ? "I confirm the parcel was handed to the driver." : "I confirm every listed parcel was handed to the driver."}</label>
        <p class="hint">Confirming dispatch saves ${numbers.length === 1 ? "the tracking number" : "these tracking numbers"} to the wholesale order.</p>`);
      const check = details.querySelector("input");
      check.addEventListener("change", () => { controls.disabled = saving || !selection || !check.checked; });
    } catch (error) {
      if (current()) { details.replaceChildren(); form.querySelector(".err").textContent = error.message; }
    }
  }
  function dispatchOrder(row, restoredTracking, returnToShipping = null, otherCourier = false, manual = false, local = false) {
    const collection = row.delivery === "Roastery collection", session = packingSession;
    const manualBoxes = manual === "boxes";
    const confirmation = collection ? "Confirm collection" : manual ? "Mark dispatched" : "Confirm dispatch";
    let cleanup = () => {};
    const back = () => {
      cleanup();
      if (returnToShipping) return returnToShipping();
      closeSheet(); focusOrderList(row.id);
    };
    openSheet(html`<form id="wDispatchOrderForm" class="w-sheet w-editor">${editorHead(collection ? "Confirm collection" : bikeOrder(row) ? "Dispatch bike delivery" : local ? "Local delivery" : otherCourier ? "Other courier" : manual ? "Dispatched without a scan" : "Dispatch order")}
      <div class="w-editor-body"><div class="w-order-heading"><h3>${row.business || row.createdName}</h3>${orderPill(row)}</div>
      <p class="w-id">${row.packs} ${row.packs === 1 ? "bag" : "bags"} · ${weight(row.grams)} · ${row.id}</p>
      <div class="w-preview-destination"><b>${row.delivery}</b>${row.locationSnapshot?.name ? html`<span>${row.locationSnapshot.name}</span>` : ""}${!collection && row.locationSnapshot?.address ? html`<span>${[row.locationSnapshot.address,row.locationSnapshot.postcode].filter(Boolean).join(", ")}</span>` : ""}</div>
      ${collection ? html`<p class="hint">Confirm once the customer has collected their order.</p>` : bikeOrder(row) ? html`<p class="hint">Confirm when the bike courier collects the ${row.bikeParcel?.boxes === 1 ? "box" : "boxes"} from the Roastery.</p>${bikeParcelSummary(row)}` : local ? html`<p class="hint">Confirm once the order has been delivered or has left with the driver. There’s no tracking link: the customer’s shipped email goes without one.</p>` : manualBoxes ? html`
        <p class="hint">Confirm after every box has left the Roastery. The customer’s dispatch email uses the tracking links saved for each box.</p>
        <label class="w-shipping-confirm"><input type="checkbox" id="wManualConfirm"> I’ve checked every box has left the Roastery</label>` : html`
        ${field(otherCourier ? "Courier tracking link" : manual ? "Royal Mail tracking number or link" : "Tracking link (optional)",html`<input id="wDispatchTracking" type="${manual ? "text" : "url"}" maxlength="2000" inputmode="${manual ? "text" : "url"}" autocapitalize="none" spellcheck="false" autocomplete="off" placeholder="${manual ? "Tracking number or Royal Mail link" : "https://"}" value="${restoredTracking ?? row.trackingUrl ?? ""}" ${otherCourier ? raw("required") : ""}>`)}
        <p class="hint">${otherCourier ? "Enter the other courier’s tracking link after it collects the parcel." : manual ? "Use this only when the parcel has left the Roastery and Royal Mail’s scan can’t confirm it. The tracking link goes in the customer’s email." : "Confirm when this delivery leaves the roastery."}</p>
        ${manual ? html`<label class="w-shipping-confirm"><input type="checkbox" id="wManualConfirm"> I’ve checked this parcel has left the Roastery</label>` : ""}`}
      <p class="hint">The customer will be notified where order emails are enabled.</p></div>
      <footer class="w-editor-footer"><p class="err" id="wErr" role="alert"></p><button class="btn soft" type="button" data-sheet="dispatch-reload" hidden>Reload latest order</button>
      <div class="row w-actions"><button class="btn soft" type="button" data-sheet="dispatch-cancel">${returnToShipping ? "Back to shipping" : collection ? "Cancel" : "Keep as Ready"}</button>
      <fieldset id="wDispatchConfirmControls" class="w-delete-confirm-controls" ${otherCourier ? raw("disabled") : ""}><button class="btn" type="submit">${confirmation}</button></fieldset></div></footer></form>`, async (action, element) => {
      const form = element.closest("form");
      if (form.dataset.whBusy) return;
      if (action === "dispatch-cancel") { await back(); return; }
      if (action === "dispatch-reload") {
        const result = await api("GET", "/api/admin/wholesale/orders?q=" + encodeURIComponent(row.id));
        if (session !== packingSession || !form.isConnected) return;
        const latest = result.orders?.find(order => order.id === row.id);
        if (!latest) { await back(); return; }
        cleanup(); orderErrors.delete(row.id);
        if (latest.status === "Ready") dispatchOrder(latest, latest.trackingUrl, returnToShipping, otherCourier, manual, local);
        else { await reload(); editOrder(latest.id, null, latest); }
        return;
      }
      if (action !== "submit" || form.querySelector("#wDispatchConfirmControls").disabled || quickBusy.has(row.id)) return;
      let tracking = local || manualBoxes ? "" : form.querySelector("#wDispatchTracking")?.value.trim() || "";
      if (manual && !form.querySelector("#wManualConfirm")?.checked) {
        form.querySelector("#wErr").textContent = manualBoxes ? "Tick to confirm every box has left the Roastery." : "Tick to confirm the parcel has left the Roastery.";
        form.querySelector("#wManualConfirm")?.focus(); return;
      }
      if (manual && !manualBoxes) {
        tracking = preparation.royalMailTrackingUrl(tracking) || preparation.royalMailTrackingUrl(preparation.numberFromRoyalMailLink(tracking));
        if (!tracking) {
          form.querySelector("#wErr").textContent = "Enter a valid Royal Mail tracking number or tracking link.";
          form.querySelector("#wDispatchTracking").focus(); return;
        }
      }
      if (!validTrackingUrl(tracking) || otherCourier && (!tracking || preparation.isRoyalMailTrackingHost(new URL(tracking).hostname))) {
        form.querySelector("#wErr").textContent = otherCourier ? "Enter the tracking link provided by the other courier." : "Use a full HTTP or HTTPS tracking link without a username or password.";
        form.querySelector("#wDispatchTracking")?.focus(); return;
      }
      quickBusy.add(row.id); refreshOrderFeedback(row.id);
      try {
        await saveForm(form, async () => {
          const result = await api("PATCH", `/api/admin/wholesale/orders/${row.id}`, { ifVersion:row.version, status:"Dispatched", customerId:row.customerId, note:row.note || "", trackingUrl:tracking, ...(manual ? { manualHandover:true } : {}) });
          if (session !== packingSession || !form.isConnected) return;
          if (result.order?.id !== row.id || result.order.status !== "Dispatched" || !Number.isSafeInteger(result.order.version) || result.order.version <= row.version) throw new Error("The dispatch could not be confirmed. Reload the latest order.");
          orderErrors.delete(row.id); cleanup(); closeSheet(); await reload();
          toast(collection ? "Collection confirmed." : local ? "Local delivery recorded." : manual ? "Marked dispatched." : "Courier dispatch recorded.");
        });
        if (form.isConnected && form.querySelector("#wErr").textContent) {
          form.querySelector("#wDispatchConfirmControls").disabled = true;
          form.querySelector('[data-sheet="dispatch-reload"]').hidden = false;
        }
      } finally { if (session === packingSession) { quickBusy.delete(row.id); refreshOrderFeedback(row.id); } }
    });
    const form = $("#wDispatchOrderForm"), controller = new AbortController(), scrim = $("#scrim");
    if (otherCourier) {
      api("GET", `/api/admin/wholesale/orders/${encodeURIComponent(row.id)}/shipping`).then(shipping => {
        if (session !== packingSession || !form.isConnected) return;
        const allowed = shipping.orderVersion === row.version && (shipping.multiBox ? shipping.canDispatchWithOtherCourier === true : Object.hasOwn(shipping,"shipment") && !shipping.shipment);
        form.querySelector("#wDispatchConfirmControls").disabled = !allowed;
        if (!allowed) form.querySelector("#wErr").textContent = "Review the latest Royal Mail shipment before recording another courier.";
      }).catch(() => {
        if (session !== packingSession || !form.isConnected) return;
        form.querySelector("#wErr").textContent = "Could not check the latest booking. Reload the order to try again.";
        form.querySelector('[data-sheet="dispatch-reload"]').hidden = false;
      });
    }
    const observer = new MutationObserver(() => { if (!form.isConnected) cleanup(); });
    cleanup = () => { controller.abort(); observer.disconnect(); };
    observer.observe($("#sheet"), { childList: true });
    document.addEventListener("keydown", (event) => { if (event.key !== "Escape" || !form.isConnected) return; event.preventDefault(); event.stopImmediatePropagation(); if (!form.dataset.whBusy) back(); }, { capture: true, signal: controller.signal });
    scrim.addEventListener("click", (event) => { if (event.target !== scrim || !form.isConnected) return; event.preventDefault(); event.stopImmediatePropagation(); if (!form.dataset.whBusy) back(); }, { capture: true, signal: controller.signal });
    $("#sheetTitle").focus({ preventScroll: true }); $("#sheet").scrollTop = 0;
  }
  // Invites to order online (src/wholesaleImport.ts): what each business's sign-in looks like before it has one.
  const inviteText = (id) => { const i = data.invites?.[id]; return !i ? "No sign-in yet" : i.used ? "Invite accepted" : i.expired ? "Invite ran out" : `Invited ${date(i.invitedAt)}`; };
  const invitable = (row) => !accountFor(row.id) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email || "");
  const keyOf = (v) => String(v || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  const OWN = /strangers|pottergate/i;
  async function sendInvites(ids, onProgress) {
    const sent = [], problems = {};
    for (let i = 0; i < ids.length; i += 25) {
      const r = await api("POST", "/api/admin/wholesale/customers/invites", { customerIds: ids.slice(i, i + 25) });
      for (const [id, result] of Object.entries(r.results)) (result === "sent" ? sent : (problems[result] ||= [])).push(id);
      onProgress?.(sent.length);
      if (problems.limit || problems.off) break;
    }
    return { sent, problems, notTried: ids.length - sent.length - Object.values(problems).flat().length };
  }
  const inviteSummary = ({ sent, problems, notTried }) => [
    `${sent.length} ${sent.length === 1 ? "invite" : "invites"} sent.`,
    problems.limit ? "Some invites weren’t sent: today’s email limit was reached. Send them tomorrow." : "",
    notTried && !problems.limit ? `${notTried} ${notTried === 1 ? "invite wasn’t" : "invites weren’t"} attempted.` : "",
    problems.off ? "Email delivery isn’t configured; invites that haven’t been sent need to wait until it is set up." : "",
    problems.no_email ? `${problems.no_email.length} had no email address.` : "",
    problems.account ? `${problems.account.length} already had a sign-in.` : "",
    problems.failed ? `${problems.failed.length} couldn’t be sent; see Activity.` : "",
  ].filter(Boolean).join(" ");
  // Import from QuickBooks: read the exported customer list, tick who to bring in (by default everyone who bought in
  // the last 12 months, from the QuickBooks history in Insights, except Strangers' own businesses), then add or fill in.
  function openCustomerImport(state = {}) {
    const rows = state.rows || [], picked = state.picked || new Set();
    const existing = new Map(data.customers.map((c) => [keyOf(c.quickbooksName || c.business), c]));
    const recent = state.recent || new Map();
    const stateOf = (r) => existing.get(keyOf(r.quickbooksName)) || existing.get(keyOf(r.business)) ? "Already set up: fills any gaps" : "New";
    const lastOf = (r) => recent.get(keyOf(r.quickbooksName)) || recent.get(keyOf(r.business));
    openSheet(html`<form class="w-sheet w-import-sheet" novalidate><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Import customers from QuickBooks</h2><p class="hint">Each ticked customer becomes a wholesale business with their contact details and delivery address. No logins are made and nothing is emailed: invite them afterwards.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      ${rows.length ? html`<p class="w-import-count"><b>${picked.size}</b> of ${rows.length} customers ticked · from ${state.fileName}</p>
        <div class="row w-import-picks"><button class="btn sm soft" type="button" data-sheet="pick-recent">Bought in the last 12 months</button><button class="btn sm soft" type="button" data-sheet="pick-all">All</button><button class="btn sm soft" type="button" data-sheet="pick-none">None</button></div>
        <div class="group w-import-list">${rows.map((r, i) => { const last = lastOf(r); return html`<label class="item w-import-row"><input type="checkbox" data-import-row="${i}" ${picked.has(i) ? raw("checked") : ""}><span class="tx"><b>${r.business}</b><span>${[r.contact, r.email || "No email", r.postcode].filter(Boolean).join(" · ")}</span><span>${last ? `Last bought ${new Date(last.last + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}` : "No sales in the last 12 months"}${OWN.test(r.business) ? " · Strangers business" : ""}</span></span><span class="end">${pill(stateOf(r))}</span></label>`; })}</div>
        <p class="err" id="wErr" role="alert"></p><div class="row w-actions"><button class="btn soft" type="button" data-sheet="import-file">Choose another file</button><button class="btn" type="submit">Import ${picked.size} ${picked.size === 1 ? "customer" : "customers"}</button></div>`
      : html`<ol class="ins-steps"><li>In QuickBooks, go to <b>Sales → Customers</b>.</li><li>Choose <b>Export to Excel</b> (the icon above the list). The Customer Contact List report works too.</li><li>Choose the file here.</li></ol>
        <label class="btn ins-file">${svg("plus")}Choose the customer list<input type="file" id="wImportFile" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label><p class="err" id="wErr" role="alert">${state.error || ""}</p>`}
      </form>`, async (action, element) => {
      const form = element.closest("form") || element;
      for (const box of form.querySelectorAll("[data-import-row]")) box.checked ? picked.add(Number(box.dataset.importRow)) : picked.delete(Number(box.dataset.importRow));
      if (action === "import-file") return openCustomerImport({});
      if (action === "pick-all") { rows.forEach((_, i) => picked.add(i)); return openCustomerImport({ ...state, picked }); }
      if (action === "pick-none") { picked.clear(); return openCustomerImport({ ...state, picked }); }
      if (action === "pick-recent") { picked.clear(); rows.forEach((r, i) => { if (lastOf(r) && !OWN.test(r.business)) picked.add(i); }); return openCustomerImport({ ...state, picked }); }
      if (action !== "submit") return;
      if (!picked.size) { form.querySelector("#wErr").textContent = "Tick at least one customer to import."; return; }
      await saveForm(form, async () => {
        const r = await api("POST", "/api/admin/wholesale/customers/import", { customers: [...picked].sort((a, b) => a - b).map((i) => rows[i]) });
        closeSheet(); query = ""; await reload();
        toast(`${r.created} ${r.created === 1 ? "business" : "businesses"} added${r.updated ? `, ${r.updated} filled in` : ""}${r.unchanged ? `, ${r.unchanged} already up to date` : ""}.`);
      });
    });
    // Ticking and unticking keeps the count and the button up to date.
    $("#sheet .w-import-sheet")?.addEventListener("change", (event) => {
      const box = event.target.closest?.("[data-import-row]"); if (!box) return;
      box.checked ? picked.add(Number(box.dataset.importRow)) : picked.delete(Number(box.dataset.importRow));
      const count = $("#sheet .w-import-count b"), submit = $('#sheet button[type="submit"]');
      if (count) count.textContent = picked.size; if (submit) submit.textContent = `Import ${picked.size} ${picked.size === 1 ? "customer" : "customers"}`;
    });
    const input = $("#wImportFile");
    input?.addEventListener("change", async () => {
      const file = input.files?.[0]; if (!file) return;
      try {
        const parsed = await window.SCCustomerImport.parseFile(file);
        const recentMap = new Map();
        let hasRecentHistory = false;
        try {
          const ins = await api("GET", "/api/admin/wholesale/insights");
          const cutoff = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
          const ambiguous = new Set();
          for (const account of ins.customers.filter(row => row.last >= cutoff)) {
            hasRecentHistory = true;
            const key = keyOf(account.name);
            if (recentMap.has(key)) { recentMap.delete(key); ambiguous.add(key); }
            else if (!ambiguous.has(key)) recentMap.set(key, account);
          }
        } catch {}
        const pickedNow = new Set(); parsed.rows.forEach((r, i) => { if ((recentMap.get(keyOf(r.quickbooksName)) || recentMap.get(keyOf(r.business))) && !OWN.test(r.business)) pickedNow.add(i); });
        if (!pickedNow.size && !hasRecentHistory) parsed.rows.forEach((r, i) => { if (!OWN.test(r.business)) pickedNow.add(i); });
        openCustomerImport({ rows: parsed.rows, fileName: parsed.fileName, picked: pickedNow, recent: recentMap });
      } catch (error) { openCustomerImport({ error: error.message }); }
    });
    $("#sheetTitle").focus({ preventScroll: true });
  }
  // Match a QuickBooks export first, then save selected changes against their previewed versions.
  const accountsEmailPath = "/api/admin/wholesale/customers/accounts-emails";
  const accountsEmailLabels = {
    update: "Add accounts email", replace: "Replace accounts email", same: "Same as the order email: nothing to do",
    already: "Already has this accounts email", notFound: "Not on the website: not added",
    ambiguous: "More than one business has this name: skipped", noEmail: "No email in the list",
    updated: "Accounts email saved", changed: "Changed since preview: check this account",
  };
  let accountsEmailVisit;
  const accountsEmailChange = row => row.status === "update" || row.status === "replace";
  const accountsEmailCount = count => count + " accounts " + (count === 1 ? "email" : "emails");
  const importAddressLabel = count => "Import " + count + " email " + (count === 1 ? "address" : "addresses");
  const privateHubDetail = value => html`<span class="ph-private"><span class="ph-private-value">${value}</span><span class="ph-private-mask">Hidden</span></span>`;
  function accountsEmailBody(state, pending) {
    const results = state.results || [];
    const changes = results.filter(accountsEmailChange);
    const groups = Object.entries(accountsEmailLabels).filter(([status]) => !["update", "replace"].includes(status));
    const file = html`<label class="btn soft ph-email-file">${svg("plus")}${results.length ? "Choose another file" : "Choose the customer list"}
      <input type="file" id="wAeFile" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ${pending === "save" ? raw("disabled") : ""}></label>`;
    return html`<form class="ph-email-import-form wi-section" aria-busy="${String(Boolean(pending))}" novalidate>
      <div class="ph-email-source" tabindex="-1"><span class="hint">Source</span><strong>QuickBooks customer list</strong>${state.fileName ? html`<span class="hint">${privateHubDetail(state.fileName)}</span>` : ""}</div>
      ${results.length ? html`
        <dl class="ph-email-preview-stats"><div><dt>QuickBooks records</dt><dd>${results.length}</dd></div>
          ${state.applied ? html`<div><dt>Accounts emails saved</dt><dd>${state.updated}</dd></div>`
          : html`<div><dt>Ready to update</dt><dd>${changes.length}</dd></div><div><dt>Conflicts</dt><dd>${results.filter(row => row.status === "ambiguous").length}</dd></div>`}</dl>
        ${state.applied ? html`<p class="hint" role="status">${accountsEmailCount(state.updated)} saved</p>` : html`
          <div class="ph-email-list">${changes.map(row => html`<label class="ph-email-choice">
            <input type="checkbox" name="accountsEmail" value="${row.customerId}" ${state.selected.has(row.customerId) ? raw("checked") : ""} ${pending === "save" ? raw("disabled") : ""}>
            <span><b>${privateHubDetail(row.business || row.company)}</b><span>${privateHubDetail(row.accountsEmail)}</span>${row.status === "replace" ? html`<small>${accountsEmailLabels.replace} · was ${privateHubDetail(row.current)}</small>` : ""}</span>
          </label>`)}</div>`}
        ${groups.map(([status, label]) => {
          const entries = results.filter(row => row.status === status);
          if (!entries.length) return "";
          return html`<details class="ph-email-result w-ae-group" ${["updated", "changed", "ambiguous"].includes(status) ? raw("open") : ""}>
            <summary>${label} · ${entries.length}</summary><ul>${entries.map(row => html`<li>${privateHubDetail(row.business || row.company)}${row.accountsEmail ? html`<span> · ${privateHubDetail(row.accountsEmail)}</span>` : ""}</li>`)}</ul></details>`;
        })}
        ${state.applied ? "" : html`<button class="btn" type="submit" ${state.selected.size && !pending ? "" : raw("disabled")}>${importAddressLabel(state.selected.size)}</button>`}
      ` : html`<p class="hint">In QuickBooks, export the customer list from Sales → Customers. Choose the CSV or XLSX file to preview matches before saving.</p>`}
      ${file}<p class="err" id="wErr" role="alert">${state.error || ""}</p>
    </form>`;
  }
  function mountAccountsEmails(host) {
    const pane = host.querySelector("#phAccountsEmailImport"), visit = accountsEmailVisit;
    if (!pane || !visit) return;
    const activeVisit = () => isActive() && accountsEmailVisit === visit && location.hash === visit.route && history.state?.adminEntry === visit.entry;
    const draw = (focus = false) => {
      if (!activeVisit()) return;
      const current = $("#phAccountsEmailImport");
      if (!current) return;
      put(current, accountsEmailBody(visit.state, visit.pending));
      if (focus) current.querySelector(".ph-email-source")?.focus({preventScroll:true});
    };
    draw();
    pane.addEventListener("change", async event => {
      const target = event.target;
      if (target.name === "accountsEmail") {
        const selected = visit.state.selected;
        if (target.checked) selected.add(target.value);
        else selected.delete(target.value);
        const submit = pane.querySelector('[type="submit"]');
        submit.textContent = importAddressLabel(selected.size);
        submit.disabled = Boolean(visit.pending) || !selected.size;
        return;
      }
      if (target.id !== "wAeFile" || !target.files?.[0] || visit.pending === "save") return;
      const request = ++visit.request;
      const current = () => activeVisit() && request === visit.request;
      visit.pending = "preview";
      const form = target.form;
      form.setAttribute("aria-busy", "true");
      const submit = form.querySelector('[type="submit"]');
      if (submit) submit.disabled = true;
      try {
        const parsed = await window.SCCustomerImport.parseFile(target.files[0]);
        if (!current()) return;
        const rows = parsed.rows.filter(row => row.company).map(row => ({company:row.company, emails:row.emails}));
        if (!rows.length) throw new Error("Export the QuickBooks customer list with the Company name column.");
        const result = await api("POST", accountsEmailPath, {rows, apply:false});
        if (current()) visit.state = {rows, fileName:parsed.fileName, results:result.results,
          selected:new Set(result.results.filter(accountsEmailChange).map(row => row.customerId))};
      } catch (error) {
        if (current()) visit.state = {...visit.state, error:error.message};
      } finally {
        if (current()) {
          visit.pending = "";
          draw(true);
        }
      }
    });
    pane.addEventListener("submit", async event => {
      event.preventDefault();
      const state = visit.state;
      if (!activeVisit() || visit.pending || !state.selected?.size || state.applied) return;
      visit.pending = "save";
      draw();
      try {
        const selected = state.results.filter(row => accountsEmailChange(row) && state.selected.has(row.customerId));
        const companies = new Set(selected.map(row => row.company));
        const versions = Object.fromEntries(selected.map(row => [row.customerId, row.version]));
        const rows = state.rows.filter(row => companies.has(row.company.trim().slice(0, 200)));
        const result = await api("POST", accountsEmailPath, {rows, apply:true, versions});
        if (activeVisit()) {
          visit.state = {...state, results:result.results, updated:result.updated, applied:true, error:""};
          toast(accountsEmailCount(result.updated) + " saved.");
        }
      } catch (error) {
        if (activeVisit()) visit.state = {...state, error:error.message};
      } finally {
        if (activeVisit()) {
          visit.pending = "";
          draw(true);
        }
      }
    });
  }

  // Invite to order online: every business without a sign-in that has an email, not invited in the last 14 days
  // ticked; sent 25 at a time, stopping at the day's email limit.
  async function openInvites(state = {}) {
    if (!state.rows) {
      const all = await api("GET", "/api/admin/wholesale"), invites = (await api("GET", "/api/admin/wholesale/customers/invites")).invites;
      const accounts = new Set(all.accounts.map((a) => a.customerId));
      const rows = all.customers.filter((c) => !accounts.has(c.id)).sort((a, b) => a.business.localeCompare(b.business));
      const ok = (c) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email || "");
      const fresh = (c) => invites[c.id] && !invites[c.id].expired && !invites[c.id].used;
      state = { rows, invites, picked: new Set(rows.filter((c) => ok(c) && !fresh(c) && c.status === "Active").map((c) => c.id)), ok };
    }
    const { rows, invites, picked, ok } = state;
    openSheet(html`<form class="w-sheet w-import-sheet" novalidate><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Invite to order online</h2><p class="hint">Each ticked business is emailed a link to set up their own username and password (it lasts 14 days and works once). Their account is ready to order as soon as they do.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      ${rows.length ? html`<p class="w-import-count"><b>${picked.size}</b> of ${rows.length} businesses without a sign-in ticked</p>
      <div class="group w-import-list">${rows.map((c) => { const i = invites[c.id]; return html`<label class="item w-import-row ${ok(c) ? "" : "off"}"><input type="checkbox" data-invite="${c.id}" ${picked.has(c.id) ? raw("checked") : ""} ${ok(c) ? "" : raw("disabled")}><span class="tx"><b>${c.business}</b><span>${c.email || "No email address: add one to invite them"}</span></span><span class="end">${i ? pill(i.expired ? "Invite ran out" : i.used ? "Accepted" : `Invited ${date(i.invitedAt)}`) : ""}</span></label>`; })}</div>
      <p class="hint">Emails share the site’s daily email limit; if it’s reached, the rest can be sent tomorrow.</p>
      <p class="err" id="wErr" role="alert"></p><div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn" type="submit">Send ${picked.size} ${picked.size === 1 ? "invite" : "invites"}</button></div>` : html`<p class="hint">Every business already has a sign-in.</p>`}</form>`, async (action, element) => {
      const form = element.closest("form") || element;
      for (const box of form.querySelectorAll("[data-invite]")) box.checked ? picked.add(box.dataset.invite) : picked.delete(box.dataset.invite);
      if (action !== "submit") return;
      if (!picked.size) { form.querySelector("#wErr").textContent = "Tick at least one business."; return; }
      await saveForm(form, async () => {
        const submit = form.querySelector('button[type="submit"]');
        const result = await sendInvites([...picked], (n) => { if (submit) submit.textContent = `Sending… ${n} sent`; });
        closeSheet(); await reload(); toast(inviteSummary(result));
      });
    });
    $("#sheet .w-import-sheet")?.addEventListener("change", (event) => {
      const box = event.target.closest?.("[data-invite]"); if (!box) return;
      box.checked ? picked.add(box.dataset.invite) : picked.delete(box.dataset.invite);
      const count = $("#sheet .w-import-count b"), submit = $('#sheet button[type="submit"]');
      if (count) count.textContent = picked.size; if (submit) submit.textContent = `Send ${picked.size} ${picked.size === 1 ? "invite" : "invites"}`;
    });
    $("#sheetTitle").focus({ preventScroll: true });
  }
  function customers() {
    const rows = [...data.customers].sort((a,b) => Number(accountFor(b.id)?.approvalStatus === "pending") - Number(accountFor(a.id)?.approvalStatus === "pending"));
    const filtered = !!query.trim() || approval !== "all";
    const tools = html`${customerTools && customerDirectory ? html`<a class="link" href="#crm/customers?source=wholesale">Back to customer directory</a>` : ""}<div class="toolbar">${search("Search wholesale customers by business, contact or email", "Business, contact, email")}<button class="btn" type="button" data-act="wh-customer">${svg("plus")}Add customer</button>${window.SCCustomerImport ? html`<button class="btn soft" type="button" data-act="wh-import-customers">Import from QuickBooks</button><a class="btn soft" href="#payment-hub/invoices?tool=account-emails">${svg("mail")}Import account emails</a>` : ""}<button class="btn soft" type="button" data-act="wh-invite-customers">${svg("mail")}Invite to order online</button></div>
      <div class="segwrap w-filters"><div class="seg" role="group" aria-label="Customer access">${[["all", "All customers"], ["pending", "Awaiting review"]].map(([id, label]) => html`<button type="button" data-act="wh-approval" data-id="${id}" aria-pressed="${approval === id}">${label}</button>`)}</div></div>`;
    return listing("wCustomersTitle", customerTools && customerDirectory ? "Wholesale customer tools" : "Customers", resultCount(rows.length, data.matchingCount, "customer"), tools,
      rows.length ? rows.map((row) => html`<button class="item w-customer" type="button" data-act="wh-customer" data-id="${row.id}"><span class="ic ${accountFor(row.id)?.approvalStatus === "pending" ? "warn" : "ok"}">${svg("people")}</span><span class="tx"><b>${row.business}</b><span>${[row.contact, row.email].filter(Boolean).join(" · ") || "No contact details"}</span><span>${accountFor(row.id)?.approvalStatus === "pending" ? "Awaiting account approval" : accountFor(row.id) ? accountFor(row.id).active ? "Sign-in enabled" : "Sign-in disabled" : inviteText(row.id)} · ${termsFor(row)}${row.noMinimumOrder ? " · No minimum order" : ""}${row.hidePrices ? " · Prices hidden" : ""}${row.autoTab ? " · On a tab" : ""}${row.noInvoice ? " · Never invoiced" : ""}${row.freeDelivery ? " · Free delivery" : ""}${row.localBikeDelivery ? " · Local bike delivery" : ""}${!row.localBikeDelivery && row.royalMailService ? ` · Royal Mail ${row.royalMailService}` : ""}</span></span><span class="end">${pill(row.status)}<span class="chev">${svg("chev")}</span></span></button>`) : emptyState(filtered ? "search" : "people", filtered ? "No matching customers" : "No customers yet", filtered ? "Try another search or clear your filters to see all customers." : "Add a business, or review new registrations as they arrive.", filtered),
      html`${more("customers")}<p class="hint">Customers can access ordering after an admin approves their registration.</p>`);
  }
  function catalogue() {
    const custom = tab === "custom", title = custom ? "Custom coffees" : "Coffee catalogue";
    const coffees = data.products.filter(row => isCustomCoffee(row) === custom);
    const rows = coffees.filter(row => matches(`${row.title} ${row.name} ${row.origin} ${row.process} ${row.notes} ${assignedNames(row).join(" ")}`));
    const tools = html`<div class="toolbar">${search(custom ? "Search custom coffees by coffee or customer" : "Search coffee catalogue by coffee, origin or tasting notes", custom ? "Coffee or customer" : "Coffee, origin or notes")}<button class="btn" type="button" data-act="wh-coffee">${svg("plus")}${custom ? "Add custom coffee" : "Add coffee"}</button></div>`;
    return listing("wCatalogueTitle", title, resultCount(rows.length, coffees.length, "coffee"), tools,
      rows.length ? rows.map((row) => html`<div class="item w-coffee w-coffee-tone" style="${coffeeStyle(row)}">${row.imageUrls.length ? html`<img src="${row.imageUrls[0]}" alt="" width="52" height="52" loading="lazy">` : html`<span class="ic mut">${svg("coffee")}</span>`}<span class="tx"><b><span class="w-coffee-swatch" aria-hidden="true"></span>${row.title}${custom ? html`<span class="w-wl-tag">Custom</span>` : ""}</b><span>${sizesText(row)}</span>${custom ? html`<span>${assignedNames(row).length ? `For ${assignedNames(row).join(", ")}` : row.whiteLabel?.length ? `For ${row.whiteLabel.length} selected ${row.whiteLabel.length === 1 ? "customer" : "customers"}` : "No customers selected · Hidden from customers"}</span>` : ""}${row.recipe?.length ? html`<span>Made from ${row.recipe.map((p) => `${p.percent}% ${p.name}`).join(" · ")}</span>` : ""}<span>${row.notes}</span></span><span class="end"><span class="w-coffee-state">${pill(custom && !row.whiteLabel?.length ? "Needs customers" : row.active ? "Visible" : "Hidden")}${pill(row.inStock ? "In stock" : "Out of stock")}</span><button class="btn sm soft" type="button" data-act="wh-coffee" data-id="${row.id}" aria-label="Edit ${row.name || row.title}">Edit</button></span></div>`) : emptyState(query.trim() ? "search" : "coffee", query.trim() ? "No matching coffees" : custom ? "Your custom coffees" : "Your catalogue starts here", query.trim() ? "Try another search or clear your filters to see all coffees." : custom ? "Add a coffee and choose the customers who can see and order it." : "Add your first coffee, with its prices, photos and availability.", !!query.trim()),
      html`<p class="hint">${custom ? "Only selected customers can see and order these coffees. Unassigned custom coffees stay private. Staff preview includes all coffees." : "Edit coffees, bag prices, photos and availability. Manage customer-specific products in Custom coffees."} Existing orders retain their original details.</p>`);
  }
  function scheduleSection(row, draft, requestConflict) {
    const dispatchDate = draft ? draft.dispatchDate || "" : row.dispatchDate || "", every = draft ? draft.every : row.standing?.every || 0;
    const closed = ["Dispatched", "Cancelled"].includes(row.status);
    const locationIssue = row.standingIssue?.code === "delivery_location_missing"
      ? "The saved delivery location was removed. Untick Standing order and save. Then use New order in the Orders section to place an order for the correct location and set its dispatch day and repeat schedule."
      : row.standingIssue?.code === "delivery_location_changed"
      ? "The saved delivery location needs a street address and postcode. Edit that location under Customers, then return here and save the order to retry."
      : "";
    // The customer asked at checkout for this order to repeat (the owner's request, 7 Dec 2026): setting it up as a
    // standing order here approves it; Decline keeps it a one-off. Either way the customer is emailed.
    const request = row.standingRequest, asking = request?.status === "requested" && !row.standing;
    const requestNote = asking ? html`<div class="w-order-feedback w-standing-request" id="wStandingRequest" role="status"><b>${row.business || "The customer"} asked for this order to repeat ${everyText(request.every)}</b><p>Choose the day it's dispatched, then Save order to set it up. They're emailed when you set it up or decline it.</p><div class="toolbar"><button class="btn sm" type="button" data-sheet="standing-accept">Set up ${everyText(request.every)}</button><button class="btn sm soft" type="button" data-sheet="standing-decline">Decline request</button></div></div>`
      : request && request.status !== "requested" ? html`<p class="hint" id="wStandingDecision" tabindex="-1">The customer asked for a standing order ${everyText(request.every)} when ordering. ${request.status === "approved" ? "Set up" : "Declined"}${request.decidedBy ? ` by ${request.decidedBy}` : ""}${request.decidedAt ? ` on ${date(request.decidedAt)}` : ""}.</p>` : "";
    return html`<section class="w-order-section w-schedule" aria-labelledby="wScheduleTitle"><h3 id="wScheduleTitle" tabindex="-1">Dispatch and standing order</h3>
      ${requestNote}
      ${request ? html`<div id="wStandingConflict" ${requestConflict ? "" : raw("hidden")}><p class="err" role="alert">${requestConflict || ""}</p><button class="btn sm soft" type="button" data-sheet="standing-reload">Reload latest order</button></div>` : ""}
      ${locationIssue ? html`<p class="w-order-feedback" role="status">${locationIssue}</p>` : ""}
      ${field("Dispatch day", html`<input id="wDispatchDate" type="date" min="${dispatchDate && dispatchDate < today() ? dispatchDate : today()}" value="${dispatchDate}">`)}
      <div class="checks"><label><input id="wStanding" type="checkbox" ${every ? raw("checked") : ""}>Standing order</label></div>
      ${field("Repeats", html`<select id="wEvery">${EVERY.map(([n, label]) => html`<option value="${n}" ${n === (every || 1) ? raw("selected") : ""}>${label}</option>`)}</select>`)}
      <p class="hint">${row.nextRunId ? html`The next run has been made: <button class="link" type="button" data-sheet="open-run" data-id="${row.nextRunId}">${shortId(row.nextRunId)}…</button>` : closed && row.standing ? (locationIssue ? "" : "Saving makes the next run.") : "When a standing order is marked dispatched (or cancelled, to skip one), the next run is made straight away as a New order for the next dispatch day, so you can prepare it and change its bags in advance."}${row.standing?.run > 1 ? ` This is run ${row.standing.run}.` : ""}${row.previousRunId ? html` <button class="link" type="button" data-sheet="open-run" data-id="${row.previousRunId}">Previous run</button>` : ""}</p>
      <p class="hint">Untick Standing order to stop it repeating. The customer sees the dispatch day and the schedule on their orders.</p></section>`;
  }
  // Change the bags on a customer order until it's dispatched. Kept lines keep the price they were ordered at; added ones
  // take today's catalogue price. `back` reopens the order with what was typed there.
  function editLines(row, coffees, state = null, back = null) {
    const lines = state || row.lines.map((line) => ({ ...line }));
    const total = lines.reduce((sum, l) => sum + l.quantity, 0), grams = lines.reduce((sum, l) => sum + (l.pack === "kilo" ? 1000 : l.pack === "half" ? 500 : 250) * l.quantity, 0);
    openSheet(html`<form class="w-sheet w-lines-sheet w-editor" novalidate>${editorHead("Edit bags")}<div class="w-editor-body"><p class="hint">${row.business} · ${shortId(row.id)}…</p>
      <div class="w-edit-lines">${lines.length ? lines.map((line, i) => html`<div class="w-edit-line"><span class="w-edit-tx"><b>${line.title}</b><span>${line.packLabel} · ${line.grindLabel}</span></span><input class="w-qty" type="number" inputmode="numeric" min="1" max="999" step="1" value="${line.quantity}" data-line-qty="${i}" aria-label="Bags of ${line.title}, ${line.packLabel}, ${line.grindLabel}"><button class="btn sm soft" type="button" data-sheet="remove-line" data-index="${i}" aria-label="Remove ${line.title} ${line.packLabel} ${line.grindLabel}">Remove</button></div>`) : html`<p class="hint">No bags on this order. Add at least one.</p>`}</div>
      <p class="hint" id="wLinesTotal">${total} ${total === 1 ? "bag" : "bags"} · ${weight(grams)}</p>
      <fieldset class="w-add-line"><legend>Add a coffee</legend>
        ${field("Coffee and grind", html`<select id="wAddCoffee"><option value="">Choose a coffee</option>${coffees.map((p) => html`<optgroup label="${p.title}">${p.grindOptions.filter((g) => g.enabled).map((g) => html`<option value="${p.id}|${g.id}">${p.name || p.title} · ${g.label}</option>`)}</optgroup>`)}</select>`)}
        <div class="w-add-row">${field("Bag size", html`<select id="wAddPack"><option value="quarter">250 g bag</option><option value="kilo">1 kg bag</option></select>`)}${field("Bags", html`<input id="wAddQty" type="number" inputmode="numeric" min="1" max="999" value="1">`)}</div>
        <button class="btn sm soft" type="button" data-sheet="add-line">Add to order</button></fieldset>
      ${row.standing ? html`<fieldset class="w-add-line w-scope"><legend>Change</legend><label class="w-check"><input type="radio" name="wScope" value="once" ${lines.scope !== "ongoing" ? "checked" : ""}> Just this delivery <span class="hint">(the next delivery goes back to the usual bags)</span></label><label class="w-check"><input type="radio" name="wScope" value="ongoing" ${lines.scope === "ongoing" ? "checked" : ""}> This and every delivery after it <span class="hint">(these become the usual bags)</span></label></fieldset>` : ""}
      <p class="hint">Bags already on the order keep their price; added bags use today's price. The order total and delivery charge are worked out again. The customer sees the updated order.</p></div>
      <footer class="w-editor-footer"><p class="err" id="wErr" role="alert"></p><div class="row w-actions"><button class="btn soft" type="button" data-sheet="lines-back">Back</button><button class="btn" type="submit">Save bags</button></div></footer></form>`, async (action, element) => {
      const form = element.closest("form") || element;
      const scopeInput = form.querySelector('input[name="wScope"]:checked'); if (scopeInput) lines.scope = scopeInput.value;
      for (const input of form.querySelectorAll("[data-line-qty]")) lines[Number(input.dataset.lineQty)].quantity = Number(input.value);
      const error = form.querySelector("#wErr");
      if (action === "lines-back") { editOrder(row.id, back, row); return; }
      if (action === "remove-line") { lines.splice(Number(element.dataset.index), 1); editLines(row, coffees, lines, back); return; }
      if (action === "add-line") {
        const [productId, grind] = form.querySelector("#wAddCoffee").value.split("|"), pack = form.querySelector("#wAddPack").value, quantity = Number(form.querySelector("#wAddQty").value);
        const product = coffees.find((p) => p.id === productId), option = product?.grindOptions.find((g) => g.id === grind);
        if (!product || !option) { error.textContent = "Choose a coffee and grind to add."; return; }
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) { error.textContent = "Choose from 1 to 999 bags."; return; }
        if (product.packs?.length === 1 && !product.packs.includes(pack)) { error.textContent = `${product.name || product.title} is sold in ${product.packs[0] === "kilo" ? "1 kg" : "250 g"} bags only.`; return; }
        const same = lines.find((l) => l.productId === productId && l.pack === pack && l.grind === grind);
        if (same) same.quantity += quantity;
        else lines.push({ productId, pack, grind, quantity, title: product.title, packLabel: pack === "kilo" ? "1 kg bag" : "250 g bag", grindLabel: option.label });
        editLines(row, coffees, lines, back); return;
      }
      if (action !== "submit") return;
      if (!lines.length) { error.textContent = "Keep at least one coffee on the order, or cancel the order instead."; return; }
      if (lines.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > 999)) { error.textContent = "Each line needs from 1 to 999 bags. Use Remove to take a coffee off."; return; }
      await saveForm(form, async () => {
        const result = await api("PUT", `/api/admin/wholesale/orders/${row.id}/lines`, { ifVersion: row.version, lines: lines.map(({ productId, pack, grind, quantity }) => ({ productId, pack, grind, quantity })), ...(row.standing ? { scope: lines.scope === "ongoing" ? "ongoing" : "once" } : {}) });
        await reload();
        toast("Bags updated.");
        editOrder(row.id, back, data.orders.find((r) => r.id === row.id) || result.order);
      });
    });
    $("#sheetTitle").focus({ preventScroll: true });
  }
  const orderInvoiceLink = row => hubHref("invoices", row.invoice?.paired
    ? {tool:"account", customer:row.customerId, branch:row.locationSnapshot?.id || row.locationId || "primary", paired:row.id}
    : row.invoice ? {invoice: row.invoice.id} : {order: row.id});
  function orderPanel(row) {
    if (row.preview !== false) return html``;
    const status = row.invoice?.number ? (row.invoice.paired ? "Recorded in QuickBooks · " : "Issued · ") + row.invoice.number
      : row.status === "Cancelled" ? "Cancelled order" : row.tab ? "On a customer tab" : "No Strangers invoice recorded";
    return html`<section class="w-order-section" aria-labelledby="wiOrderTitle"><h3 id="wiOrderTitle">Invoice</h3><p class="hint">${status}</p>
      <div class="row"><button class="btn soft" type="button" data-sheet="invoice-open">Open invoice</button></div></section>`;
  }
  async function loadOrderCustomerChoices(select) {
    const session = packingSession;
    select.setAttribute("aria-busy", "true");
    try {
      const { customers } = await api("GET", "/api/admin/wholesale/customers/names");
      if (session !== packingSession || !select.isConnected || !isActive()) return;
      const selected = select.selectedOptions[0], options = [new Option("Not linked to a customer", "")];
      if (selected?.value && !customers.some(customer => customer.id === selected.value)) options.push(selected.cloneNode(true));
      for (const customer of customers) options.push(new Option(customer.business, customer.id));
      select.replaceChildren(...options);
      select.value = selected?.value || "";
    } catch {
      if (session !== packingSession || !select.isConnected || !isActive()) return;
      const retry = document.createElement("button");
      retry.type = "button"; retry.className = "btn sm soft"; retry.textContent = "Retry loading all customers";
      retry.addEventListener("click", () => { retry.remove(); loadOrderCustomerChoices(select); }, { once: true });
      select.after(retry);
    } finally { select.removeAttribute("aria-busy"); }
  }
  async function readStandingOrder(id) {
    const { orders } = await api("GET", orderListPath(new URLSearchParams({ q: id })));
    return orders.find(order => order.id === id);
  }
  const standingConflictMessage = "This order changed on another device. Reload the latest order to review it with your unsaved edits.";
  function standingOrderDraft(form, row, latest) {
    const draft = draftOf(form, row), overlaps = [];
    const fields = [["status", "order status"], ["note", "internal note"], ["trackingUrl", "tracking link"]];
    for (const [key, label] of fields) {
      const previous = row[key] || "", saved = latest[key] || "";
      if (draft[key] === previous) delete draft[key];
      else if (saved !== previous && draft[key] !== saved) overlaps.push({ key, label, saved, draft: draft[key] });
    }
    const previousDay = row.dispatchDate || null, latestDay = latest.dispatchDate || null;
    if (draft.schedule.dispatchDate === previousDay) draft.schedule.dispatchDate = latestDay;
    else if (latestDay !== previousDay && draft.schedule.dispatchDate !== latestDay) {
      overlaps.push({ key: "dispatchDate", label: "dispatch day", saved: latestDay, draft: draft.schedule.dispatchDate });
    }
    if (!requestedStanding(latest)) draft.schedule.every = latest.standing?.every || 0;
    return { draft, overlaps };
  }
  function reviewStandingEdits(form, opener, latest, draft, overlaps) {
    const dialog = document.createElement("dialog");
    dialog.className = "wp-confirm";
    dialog.setAttribute("aria-labelledby", "wStandingReviewTitle");
    put(dialog, html`<div class="w-sheet"><h2 id="wStandingReviewTitle">Review conflicting order edits</h2>
      ${overlaps.map(field => html`<section class="w-order-section"><h3>${field.label}</h3>
        <p class="w-address"><strong>Saved value</strong><br>${field.saved || "Blank"}</p>
        <p class="w-address"><strong>Your draft</strong><br>${field.draft || "Blank"}</p></section>`)}
      <div class="wp-confirm-actions"><button class="btn soft" type="button" value="cancel" autofocus>Cancel</button>
        <button class="btn soft" type="button" value="saved">Use saved values</button><button class="btn" type="button" value="draft">Keep my edits</button></div></div>`);
    dialog.addEventListener("click", event => {
      const choice = event.target.closest("button");
      if (choice) dialog.close(choice.value);
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (!form.isConnected || !isActive()) return;
      if (dialog.returnValue === "saved") {
        for (const field of overlaps) {
          if (field.key === "dispatchDate") draft.schedule.dispatchDate = field.saved;
          else delete draft[field.key];
        }
      } else if (dialog.returnValue !== "draft") {
        opener.focus({ preventScroll: true });
        return;
      }
      restoreStandingEditor(form, latest, draft);
    }, { once: true });
    form.append(dialog);
    dialog.showModal();
  }
  function restoreStandingEditor(form, latest, draft) {
    const active = document.activeElement;
    const field = form.contains(active) && active.matches("input, select, textarea") ? active : null;
    const selection = field?.selectionStart != null ? [field.selectionStart, field.selectionEnd, field.selectionDirection] : null;
    const body = form.querySelector(".w-editor-body"), scroll = body.scrollTop;
    editOrder(latest.id, draft, latest);
    const editor = $("#sheet .w-order-sheet");
    editor.querySelector(".w-editor-body").scrollTop = scroll;
    const target = (field && editor.querySelector(`#${field.id}`)) || editor.querySelector("#wStandingDecision") || editor.querySelector("#wScheduleTitle");
    target?.focus({ preventScroll: true });
    if (selection && target?.id === field.id) target.setSelectionRange(...selection);
    target?.scrollIntoView({ block: "nearest" });
  }
  // Royal Mail or the bike courier for one order (the owner's request, 10 Dec 2026), until it goes out.
  const courierSwitchable = row => row.preview === false && row.customerId && ["New", "Preparing", "Ready"].includes(row.status) && (row.delivery === "Delivery" || bikeOrder(row));
  function courierSwitch(row) {
    if (!courierSwitchable(row)) return "";
    const bike = bikeOrder(row), askParcel = !bike && row.status === "Ready";
    return html`<div class="w-courier-switch"><p><span>Sending by</span> <strong>${bike ? "Bike courier" : "Royal Mail"}</strong></p>
      <button class="btn sm soft" type="button" data-sheet="switch-courier">${bike ? "Send by Royal Mail instead" : "Send by bike courier instead"}</button>
      ${askParcel ? html`<fieldset id="wCourierParcel" class="w-courier-parcel" hidden><legend>Ready already: tell the courier straight away</legend>
        <div class="row"><label class="field"><span class="fl">Number of boxes</span><input id="wCourierBoxes" type="number" min="1" max="100" step="1" inputmode="numeric" value="1"></label>
        <label class="field"><span class="fl">Packed weight (kg)</span><input id="wCourierWeight" type="number" min="${Math.max(1, row.grams) / 1000}" max="1000" step="0.001" inputmode="decimal"></label></div>
        <p class="hint">Total weight including boxes and packing. Coffee: ${(row.grams / 1000).toLocaleString("en-GB")} kg.</p>
        <p class="err" id="wCourierError" role="alert"></p>
        <button class="btn sm" type="button" data-sheet="switch-courier-confirm">Send by bike courier</button></fieldset>` : ""}</div>`;
  }
  async function switchCourierFromSheet(row, form, opener, bikeParcel = null) {
    const toBike = !bikeOrder(row);
    if (!bikeParcel && !await confirmAction(toBike ? { title: `Send ${row.business} by bike courier?`, detail: "The courier will be messaged when the order is marked Ready. Its delivery charge stays the same.", accept: "Send by bike courier", opener }
      : { title: `Send ${row.business} by Royal Mail?`, detail: "If the courier was already told it's ready to collect, he'll be sent a message cancelling the collection.", accept: "Send by Royal Mail", opener })) return;
    if (!form.isConnected || form.dataset.whBusy) return;
    form.dataset.whBusy = "1";
    try {
      const result = await api("PUT", `/api/admin/wholesale/orders/${row.id}/courier`, { ifVersion: row.version, courier: toBike ? "bike" : "royal-mail", ...(bikeParcel ? { bikeParcel } : {}) });
      toast(toBike ? (bikeParcel ? `${row.business}: going by bike courier. The courier is being told it's ready.` : `${row.business}: going by bike courier`)
        : (result.cancellation ? `${row.business}: going by Royal Mail. The courier is being sent a cancellation.` : `${row.business}: going by Royal Mail`));
      await reload();
      if (form.isConnected) editOrder(row.id);
    } catch (e) {
      delete form.dataset.whBusy;
      const error = form.querySelector("#wCourierError");
      if (error && bikeParcel) error.textContent = e.message; else toast(e.message);
    }
  }
  function editOrder(id, draft = null, displayed = null) {
    const row = displayed || data.orders.find((row) => row.id === id);
    if (!row || quickBusy.has(id)) return;
    const snapshot = row.customerSnapshot, selectedCustomer = draft && Object.hasOwn(draft, "customerId") ? draft.customerId : row.customerId;
    const guided = canShipRoyalMail(row) && FLOW.includes(row.status);
    const needsBikeParcel = bikeOrder(row) && !row.bikeParcel;
    const grinds = row.lines.map(grindFor), choices = [...new Map(grinds.map(grind => [grind.key, grind])).values()];
    openSheet(html`<form class="w-sheet w-order-sheet w-editor" ${draft?.requirePacked ? raw("data-require-packed") : ""}><header class="w-editor-head"><h2 id="sheetTitle" tabindex="-1">Order details</h2><button class="btn soft w-order-back" type="button" data-sheet="close" aria-label="Close order details"><span>${svg("chev")}Back</span>${svg("x")}</button></header><div class="w-editor-body"><div class="w-order-editor-summary"><div class="w-order-heading"><h3>${row.business || row.createdName}</h3>${orderPill(row)}${row.preview === false ? "" : html`<span class="pill">Staff preview</span>`}</div><p class="w-id">${row.id}</p><div class="w-order-editor-actions">
      ${!guided && nextStatus(row) ? html`<button class="btn sm soft w-sheet-pack" type="button" data-sheet="pack-order">${row.status === "Ready" ? (bikeOrder(row) ? "Review dispatch" : "Review collection") : "Pack order"}</button>` : ""}</div></div>
      ${guided ? html`<section id="wAdminJourney" class="w-delivery-journey" aria-label="Delivery journey">${orderJourney(row)}</section>` : ""}
      ${row.customerNote ? html`<section class="w-order-section w-customer-note" aria-labelledby="wCustomerNoteTitle"><h3 id="wCustomerNoteTitle">Customer comments</h3><p class="w-address">${row.customerNote}</p></section>` : ""}
      <div class="kvs">${row.locationSnapshot?.name ? html`<div class="kv"><span>Location</span><span>${row.locationSnapshot.name}</span></div>` : ""}<div class="kv"><span>Received</span><span>${date(row.createdAt)}</span></div><div class="kv"><span>Reference</span><span>${row.reference || "None supplied"}</span></div><div class="kv"><span>${row.takenFor ? "Taken by" : "Ordered by"}</span><span>${row.takenFor ? `${row.createdName} (${row.takenFor.source.toLowerCase()})` : row.createdName}</span></div></div>
      <section class="w-order-section" aria-labelledby="wPackingTitle"><div class="w-section-head"><h3 id="wPackingTitle">Packing list</h3>${row.preview === false && ["New", "Preparing"].includes(row.status) ? html`<span class="row">${row.standing ? html`<button class="btn sm soft" type="button" data-sheet="skip-run">Skip this delivery</button>` : ""}<button class="btn sm soft" type="button" data-sheet="edit-lines">Edit bags</button></span>` : ""}</div>${row.amendedAt ? html`<p class="hint w-amended">Bags changed${row.amendedBy ? ` by ${row.amendedBy}${row.amendedByCustomer ? " (the customer)" : ""}` : ""} on ${date(row.amendedAt)}${row.repeatLines ? ", for this delivery only: the next delivery goes back to the usual bags" : ""}. The customer sees the updated order.</p>` : ""}${row.skipped ? html`<p class="hint w-amended">Delivery skipped by ${row.skipped.by}${row.skipped.customer ? " (the customer)" : ""} on ${date(row.skipped.at)}.</p>` : ""}${choices.length > 1 ? html`<div class="w-grind-filters" role="group" aria-label="Filter packing list by grind"><button type="button" data-sheet="grind-filter" data-grind-key="" aria-pressed="true">All grinds</button>${choices.map(grind => html`<button type="button" class="w-grind-tone" style="--w-grind-h:${grind.hue}" data-sheet="grind-filter" data-grind-key="${grind.key}" aria-pressed="false">${svg(grind.icon)}${grind.label}</button>`)}</div><p id="wGrindCount" class="hint" role="status">${row.lines.length} packing lines · Order totals include all lines.</p>` : ""}<div class="group w-packing-list">${row.lines.map((line, index) => { const grind = grinds[index]; return html`<div class="item w-packing-line w-grind-tone w-coffee-tone" style="--w-grind-h:${grind.hue};${coffeeStyle(line, data.productColours || data.products)}" data-grind-line="${grind.key}"><span class="w-pack-quantity"><b>${line.quantity}</b><span>${line.quantity === 1 ? "bag" : "bags"}</span></span><span class="tx"><b class="w-pack-coffee"><span class="w-coffee-swatch" aria-hidden="true"></span>${line.title}${decafLine(line) ? html`<span class="w-decaf-label">Decaf</span>` : ""}</b>${line.recipe ? html`<span class="w-recipe">Made from ${line.recipe}</span>` : ""}<span class="w-pack-size">${line.packLabel}</span><span class="w-grind-details"><span class="w-grind-badge">${svg(grind.icon)}${grind.label}</span>${grind.hint ? html`<span class="w-grind-hint">${grind.hint}</span>` : ""}</span></span><span class="end num">${money(line.price * line.quantity)}</span></div>`; })}</div><div class="kv"><span>${row.packs} ${row.packs === 1 ? "bag" : "bags"} · ${weight(row.grams)} total</span><strong>${money(row.pence)}</strong></div>${Number.isSafeInteger(row.deliveryPence) ? html`<div class="kv"><span>${deliveredOrder(row) ? "Delivery (including VAT)" : "Roastery collection"}</span><strong>${row.deliveryPence ? money(row.deliveryPence) : "Free"}</strong></div><div class="kv"><span>Order total</span><strong>${orderTotal(row)}</strong></div>` : ""}</section>
      <section class="w-order-section" aria-labelledby="wDeliveryTitle"><h3 id="wDeliveryTitle">${row.delivery}</h3>${snapshot ? html`<p class="w-address">${[snapshot.contact, snapshot.email, snapshot.phone].filter(Boolean).join(" · ") || "No contact details recorded"}</p>${deliveredOrder(row) ? html`<div class="kvs"><div class="kv"><span>Delivery address at checkout</span><span class="w-address">${[snapshot.address, snapshot.postcode].filter(Boolean).join("\n") || "Not recorded"}</span></div><div class="kv"><span>Delivery instructions</span><span class="w-address">${row.deliveryNotes || "None supplied"}</span></div></div>` : ""}` : html`<p class="hint">Staff preview order.</p>`}${bikeParcelSummary(row)}${dispatchReferences(row)}${courierSwitch(row)}</section>
      ${row.preview === false ? html`<section class="w-order-section" aria-labelledby="wTermsTitle"><h3 id="wTermsTitle">Payment terms at order</h3><p>${row.paymentTerms?.label || "Not recorded on this order"}</p>${row.paymentTerms?.note ? html`<p class="w-address">${row.paymentTerms.note}</p>` : ""}</section>` : ""}
      ${orderPanel(row)}
      ${row.preview === false && row.customerId ? html`<section class="w-order-section" aria-labelledby="wTabTitle"><div class="w-section-head"><h3 id="wTabTitle">Customer tab</h3><button class="btn sm soft" type="button" data-sheet="tab-open">Open customer tab</button></div>
        <p class="hint">${row.tabClearedId ? "On a tab that has been cleared." : row.tab ? `On this customer’s tab${row.tab.auto ? " (added automatically)" : row.tab.by ? ` (added by ${row.tab.by})` : ""}.` : "Not on a tab."}</p></section>` : ""}
      ${row.preview === false ? scheduleSection(row, draft?.schedule, draft?.standingConflict) : ""}
      <section class="w-order-section w-order-management" aria-labelledby="wManageTitle"><h3 id="wManageTitle">Manage order</h3>${field("Order status", html`<select id="wStatus">${data.statuses.filter(value => value !== "Dispatched" || row.status === value || !guided && (!bikeOrder(row) || row.status === "Ready" && row.bikeParcel)).map((value) => html`<option ${value === (draft?.status ?? row.status) ? raw("selected") : ""}>${value}</option>`)}</select>`)}
      ${row.bikeCourierPausedUntil && row.status === "Preparing" ? html`<p class="hint">Bike pickup paused for a closure. Mark Ready again on or after ${day(row.bikeCourierPausedUntil)}.</p>` : ""}
      ${needsBikeParcel ? html`<fieldset class="w-bike-parcel-fields" id="wBikeParcel"><legend>Bike courier parcel</legend><p class="hint">Enter the actual number of boxes and their combined weight, including packaging.</p>
        ${field("Number of boxes", html`<input id="wBikeBoxes" required type="number" inputmode="numeric" min="1" max="100" step="1" value="${draft?.boxes ?? ""}">`)}
        ${field("Packed weight (kg)", html`<input id="wBikeKg" required type="number" inputmode="decimal" min="${Math.max(1, row.grams) / 1000}" max="1000" step="0.001" value="${draft?.packedKg ?? ""}">`)}
      </fieldset>` : ""}
      ${row.preview === false ? html`<div class="field"><span class="fl">Customer</span><p id="wCustomerName">${selectedCustomer ? customer(selectedCustomer)?.business || snapshot?.business || row.business : "Not linked to a customer"}</p></div>` : field("Customer", html`<select id="wCustomer"><option value="">Not linked to a customer</option>${selectedCustomer && !customer(selectedCustomer) ? html`<option value="${selectedCustomer}" selected>${snapshot?.business || row.business}</option>` : ""}${data.customers.map((value) => html`<option value="${value.id}" ${value.id === selectedCustomer ? raw("selected") : ""}>${value.business}</option>`)}</select>`)}
      ${field("Tracking link (optional)", html`<input id="wTrackingUrl" type="url" inputmode="url" maxlength="2000" placeholder="https://" autocapitalize="none" spellcheck="false" autocomplete="off" value="${draft?.trackingUrl ?? row.trackingUrl ?? ""}">`)}<p class="hint">Add, edit or clear the link. Customers see it on dispatched delivery orders.</p>
      ${field("Internal note", html`<textarea id="wNote" maxlength="1000">${draft?.note ?? row.note}</textarea>`)}</section>${note}<div class="w-order-danger"><button class="btn bad" type="button" data-sheet="delete-order">Delete order</button></div></div><footer class="w-editor-footer">${buttons("Save order")}</footer></form>`, async (action, element) => {
      const form = element.closest("form");
      if (action === "parcel-done" && !form.dataset.whBusy) {
        await finishParcelPreparation(hasOrderEdits(row, draftOf(form, row)), element);
        return;
      }
      if (action === "manual-handover" && !form.dataset.whBusy) {
        const draft = draftOf(form, row);
        const hasDraft = hasOrderEdits(row, draft);
        await reviewManualDispatch(row, async dispatched => {
          if (!dispatched) { editOrder(row.id, draft, row); return; }
          if (hasDraft) {
            const latest = (await api("GET", "/api/admin/wholesale/orders?q=" + encodeURIComponent(row.id))).orders?.find(order => order.id === row.id);
            if (latest && isActive() && $("#scrim").hidden) {
              delete draft.status;
              if (draft.trackingUrl === (row.trackingUrl || "")) delete draft.trackingUrl;
              editOrder(row.id, draft, latest);
            }
          }
        }, element);
        return;
      }
      if (action === "royal-mail") {
        if (form.dataset.whBusy) return;
        const draft = draftOf(form, row);
        const hasDraft = hasOrderEdits(row, draft);
        if (draft.status === row.status) delete draft.status;
        if (draft.note === (row.note || "")) delete draft.note;
        if (draft.trackingUrl === (row.trackingUrl || "")) delete draft.trackingUrl;
        if (draft.schedule?.dispatchDate === (row.dispatchDate || null) && draft.schedule?.every === (row.standing?.every || 0)) delete draft.schedule;
        await royalMailShipping(row, (latest, tracking) => editOrder(row.id, { ...draft, ...(tracking === null || Object.hasOwn(draft, "trackingUrl") ? {} : { trackingUrl: tracking }) }, latest), "Back to order", null, hasDraft); return;
      }
      if (action === "switch-courier") {
        const parcel = form.querySelector("#wCourierParcel");
        if (parcel) { parcel.hidden = false; element.hidden = true; form.querySelector("#wCourierWeight")?.focus(); return; }
        await switchCourierFromSheet(row, form, element);
        return;
      }
      if (action === "switch-courier-confirm") {
        const boxes = Number(form.querySelector("#wCourierBoxes").value), grams = Math.round(Number(form.querySelector("#wCourierWeight").value) * 1000);
        const error = form.querySelector("#wCourierError");
        if (!Number.isInteger(boxes) || boxes < 1 || boxes > 100 || !Number.isFinite(grams) || grams < Math.max(1, row.grams)) {
          error.textContent = `Enter 1–100 boxes and a packed weight of at least ${(row.grams / 1000).toLocaleString("en-GB")} kg.`;
          return;
        }
        await switchCourierFromSheet(row, form, element, { boxes, weightGrams: grams });
        return;
      }
      if (action === "pack-order") {
        const draft = draftOf(form, row);
        const hasDraft = hasOrderEdits(row, draft);
        if (draft.status === row.status) delete draft.status;
        openPackingSheet(row, () => editOrder(row.id, draft, packingRow(row.id)), "Back to order", hasDraft);
        return;
      }
      if (action === "grind-filter") {
        const key = element.dataset.grindKey;
        for (const button of form.querySelectorAll('[data-sheet="grind-filter"]')) button.setAttribute("aria-pressed", String(button.dataset.grindKey === key));
        let shown = 0;
        for (const line of form.querySelectorAll("[data-grind-line]")) { line.hidden = !!key && line.dataset.grindLine !== key; if (!line.hidden) shown++; }
        form.querySelector("#wGrindCount").textContent = `${shown} of ${row.lines.length} packing lines · Order totals include all lines.`;
        return;
      }
      if (action === "invoice-open" || action === "tab-open") {
        const draft = draftOf(form, row);
        if (hasOrderEdits(row, draft) && !await confirmAction({
          title: "Leave unsaved order changes?", text: "Save the order first to use the updated details on its invoice.",
          confirm: "Leave order", danger: true, opener: element,
        })) return;
        await onPaymentHub(action === "invoice-open" ? orderInvoiceLink(row) : hubHref("invoices", {tool:"tabs", customer:row.customerId, order:row.id}));
        return;
      }
      if (action === "delete-order") {
        confirmOrderDeletion(row, draftOf(form, row));
        return;
      }
      if (action === "edit-lines") {
        await saveForm(form, async () => {
          const { products } = await api("GET", "/api/admin/wholesale/orders/" + encodeURIComponent(row.id) + "/bag-options");
          if (form.isConnected && isActive()) editLines(row, products, null, draftOf(form, row));
        });
        return;
      }
      if (action === "skip-run") {
        const approved = await confirmAction({
          title: `Skip this delivery for ${row.business}?`,
          detail: `Nothing goes out${row.dispatchDate ? ` on ${new Date(row.dispatchDate + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" })}` : ""}, and the next delivery is made with the usual bags.`,
          accept: "Skip this delivery",
          opener: element,
        });
        if (!approved || !form.isConnected || !isActive()) return;
        await saveForm(form, async () => {
          await api("POST", `/api/admin/wholesale/orders/${row.id}/skip`, { ifVersion: row.version });
          await reload(); toast("Delivery skipped. The next one is made.");
          const fresh = data.orders.find((r) => r.id === row.id); if (fresh) editOrder(row.id, null, fresh);
        });
        return;
      }
      if (action === "standing-accept") {
        const request = row.standingRequest;
        form.querySelector("#wStanding").checked = true;
        form.querySelector("#wEvery").value = String(request.every);
        const dayInput = form.querySelector("#wDispatchDate");
        dayInput.focus();
        form.querySelector("#wStandingRequest p").textContent = `Standing order ticked, ${everyText(request.every)}. Choose the dispatch day${request.every === "month" ? " (the 1st to the 28th)" : ""}, then Save order.`;
        return;
      }
      if (action === "standing-decline") {
        const approved = await confirmAction({
          title: `Decline ${row.business}'s standing order request?`,
          detail: "This order stays a one-off.",
          accept: "Decline request",
          opener: element,
        });
        if (!approved || !form.isConnected || !isActive()) return;
        const session = packingSession, current = () => form.isConnected && isActive() && session === packingSession;
        await saveForm(form, async () => {
          let saved;
          try {
            ({ order: saved } = await api("PATCH", `/api/admin/wholesale/orders/${row.id}`, { ifVersion: row.version, status: row.status, customerId: row.customerId, standingRequest: "decline" }));
          } catch (problem) {
            if (problem.code !== "conflict") throw problem;
            if (current()) showStandingConflict(standingConflictMessage);
            return;
          }
          if (saved?.id !== row.id || saved.standingRequest?.status !== "declined" || !Number.isSafeInteger(saved.version) || saved.version <= row.version) {
            throw new Error("Could not confirm the decision. Reload the order to check the request.");
          }
          if (session !== packingSession) return;
          if (isActive() && tab === "orders") await reload();
          if (current()) {
            const listed = data?.orders?.find(order => order.id === row.id && order.version >= saved.version);
            const found = listed || await readStandingOrder(row.id).catch(() => null);
            if (current()) {
              const latest = found?.version >= saved.version ? found : saved;
              const { draft, overlaps } = standingOrderDraft(form, row, latest);
              if (overlaps.length) {
                // Keep the saved version until the admin explicitly reviews the overlapping changes.
                restoreStandingEditor(form, saved, { ...standingOrderDraft(form, row, saved).draft, standingConflict: standingConflictMessage });
              } else restoreStandingEditor(form, latest, draft);
            }
          }
          if (session === packingSession) toast("Standing order request declined.");
        });
        return;
      }
      if (action === "standing-reload") {
        await saveForm(form, async () => {
          const latest = await readStandingOrder(row.id).catch(() => null);
          if (!form.isConnected || !isActive()) return;
          if (!latest) { showStandingConflict("Could not reload this order. Try again."); return; }
          const { draft, overlaps } = standingOrderDraft(form, row, latest);
          if (overlaps.length) reviewStandingEdits(form, element, latest, draft, overlaps);
          else restoreStandingEditor(form, latest, draft);
        });
        return;
      }
      if (action === "open-run") { const run = data.orders.find((r) => r.id === element.dataset.id); if (run) editOrder(run.id); else { query = element.dataset.id; closeSheet(); await reload(); } return; }
      if (action !== "submit") return;
      await saveForm(form, async () => {
        const schedule = scheduleOf(form);
        const bikeParcel = needsBikeParcel && $("#wStatus").value === "Ready" ? {
          boxes: $("#wBikeBoxes").valueAsNumber, weightGrams: Math.round($("#wBikeKg").valueAsNumber * 1000),
        } : null;
        const result = await api("PATCH", `/api/admin/wholesale/orders/${row.id}`, { ifVersion: row.version, status: $("#wStatus").value, ...(bikeParcel ? {bikeParcel, requirePacked: !!draft?.requirePacked} : {}), customerId: row.preview === false ? row.customerId : $("#wCustomer").value || null, note: $("#wNote").value, trackingUrl: $("#wTrackingUrl").value, ...(schedule ? { schedule } : {}) });
        orderErrors.delete(row.id);
        if (form.isConnected) closeSheet(); await reload();
        const nextRun = result.order?.nextRunId && !row.nextRunId ? data.orders.find((r) => r.id === result.order.nextRunId) : null;
        const approvedNow = requestedStanding(row) && result.order?.standing;
        toast((result.order?.nextRunId && !row.nextRunId ? `Order saved. The next standing order run is ready${nextRun?.dispatchDate ? ` for ${day(nextRun.dispatchDate)}` : ""}.` : approvedNow ? "Standing order set up." : "Order saved.") + (approvedNow ? " The customer has been emailed." : ""));
      });
      function showStandingConflict(message) {
        const panel = form.querySelector("#wStandingConflict");
        panel.hidden = false;
        panel.querySelector("[role=alert]").textContent = message;
        panel.scrollIntoView({ block: "nearest" });
      }
    });
    const bikeFields = $("#sheet #wBikeParcel");
    if (bikeFields) {
      const statusSelect = $("#sheet #wStatus");
      const showBikeParcel = () => {
        bikeFields.hidden = bikeFields.disabled = statusSelect.value !== "Ready";
      };
      statusSelect.addEventListener("change", showBikeParcel);
      showBikeParcel();
    }
    const customerSelect = $("#sheet #wCustomer");
    if (customerSelect) loadOrderCustomerChoices(customerSelect);
    if (guided) {
      hydrateJourney(row);
      const form = $("#sheet .w-order-sheet"), footer = form.querySelector(".w-editor-footer");
      const updateFooter = () => {
        footer.hidden = !hasOrderEdits(row, draftOf(form, row));
      };
      form.addEventListener("input", updateFooter);
      form.addEventListener("change", updateFooter);
      updateFooter();
    }
    $("#sheetTitle").focus({ preventScroll: true });
    $("#sheet").scrollTop = 0;
  }
  function confirmOrderDeletion(row, draft) {
    let cleanup = () => {};
    const back = () => { cleanup(); editOrder(row.id, draft, row); };
    openSheet(html`<form id="wDeleteOrderForm" class="w-sheet"><h2 id="sheetTitle" tabindex="-1">Delete order?</h2><p>${row.preview === false ? "This removes the order from Admin and the customer’s order history." : "This removes the staff preview order from Admin."}</p><div class="kvs w-delete-summary"><div class="kv"><span>Business</span><strong>${row.business || row.createdName}</strong></div><div class="kv"><span>Order</span><span class="w-id">${row.id}</span></div><div class="kv"><span>Coffee subtotal</span><strong>${money(row.pence)}</strong></div><div class="kv"><span>Status</span><span>${row.status}</span></div></div><p>The order cannot be restored from this page. An audit record is kept.</p><p>Payments are unchanged. No refund is issued. Issued invoices remain available.</p><p class="err" id="wErr" role="alert"></p><button class="btn soft" type="button" data-sheet="reload-delete" hidden>Reload latest order</button><div class="row w-actions"><button class="btn soft" type="button" data-sheet="cancel-delete">Cancel</button><fieldset id="wDeleteConfirmControls" class="w-delete-confirm-controls"><button class="btn solidbad" type="submit">Confirm delete order</button></fieldset></div></form>`, async (action, element) => {
      const form = element.closest("form");
      if (form.dataset.whBusy) return;
      if (action === "cancel-delete") { back(); return; }
      if (action === "reload-delete") {
        await saveForm(form, async () => {
          await reload();
          let latest = data.orders.find((order) => order.id === row.id);
          if (!latest) latest = (await api("GET", "/api/admin/wholesale/orders?q=" + encodeURIComponent(row.id))).orders.find((order) => order.id === row.id);
          cleanup();
          if (latest) editOrder(row.id, null, latest);
          else { closeSheet(); focusOrderList(row.id); toast("This order is no longer available."); }
        });
        return;
      }
      if (action !== "submit" || form.querySelector("#wDeleteConfirmControls").disabled) return;
      const position = data.orders.findIndex((order) => order.id === row.id), button = form.querySelector('button[type="submit"]');
      button.textContent = "Deleting…";
      await saveForm(form, async () => {
        const result = await api("DELETE", `/api/admin/wholesale/orders/${row.id}`, { ifVersion: row.version });
        if (result.deleted !== true || result.id !== row.id) throw new Error("The deletion could not be confirmed. Reload the latest order to check its status.");
        orderErrors.delete(row.id); cleanup(); closeSheet(); await reload(); focusOrderList(data.orders[Math.min(Math.max(position, 0), data.orders.length - 1)]?.id); toast("Order deleted from the order lists.");
      });
      if (form.isConnected) {
        button.textContent = "Confirm delete order";
        if (form.querySelector("#wErr").textContent) { form.querySelector("#wDeleteConfirmControls").disabled = true; form.querySelector('[data-sheet="reload-delete"]').hidden = false; }
      }
    });
    const form = $("#wDeleteOrderForm"), controller = new AbortController(), scrim = $("#scrim");
    const observer = new MutationObserver(() => { if (!form.isConnected) cleanup(); });
    cleanup = () => { controller.abort(); observer.disconnect(); };
    observer.observe($("#sheet"), { childList: true });
    // Cancel confirmation gestures return to the original editor without discarding its draft.
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !form.isConnected) return;
      event.preventDefault(); event.stopImmediatePropagation(); if (!form.dataset.whBusy) back();
    }, { capture: true, signal: controller.signal });
    scrim.addEventListener("click", (event) => {
      if (event.target !== scrim || !form.isConnected) return;
      event.preventDefault(); event.stopImmediatePropagation(); if (!form.dataset.whBusy) back();
    }, { capture: true, signal: controller.signal });
    $("#sheetTitle").focus({ preventScroll: true }); $("#sheet").scrollTop = 0;
  }
  function focusOrderList(id) {
    const target = id && document.querySelector(`[data-act="wh-order"][data-id="${id}"]`) || orderStatusControl() || document.querySelector('[data-act="wh-tab"][data-id="orders"]');
    target?.focus({ preventScroll: true });
  }
  const locationKeys = ["contact", "phone", "address", "postcode", "deliveryNotes"];
  function customerLocations(row) {
    return row.locations?.length ? row.locations.map((location) => ({ ...location })) : [{ id: "primary", name: row.business || "Main location", ...Object.fromEntries(locationKeys.map((key) => [key, row[key] || ""])) }];
  }
  // The usual service is the one in Royal Mail settings; a business can be set to another (src/royalMailServices.ts).
  function royalMailServiceOptions() {
    return [{ value: "", label: "Usual service", detail: "The service in Royal Mail settings, for nearly every business." },
      ...(data.royalMailServiceChoices || []).map((service) => ({ value: service.code, label: service.label, detail: `Every Royal Mail label for this business uses ${service.code}.` }))];
  }
  function customerChoiceField(label, id, value, options) {
    const selected = options.find((option) => option.value === value) || options[0];
    return html`<div class="field w-customer-choice-field"><span class="fl" id="${id}Label">${label}</span><select id="${id}" hidden aria-hidden="true" tabindex="-1">${options.map((option) => html`<option value="${option.value}" ${option.value === selected?.value ? raw("selected") : ""}>${option.label}</option>`)}</select><button class="w-customer-choice-trigger" type="button" data-sheet="customer-choice" data-choice="${id}" aria-haspopup="dialog" aria-labelledby="${id}Label ${id}Value"><span id="${id}Value">${selected?.label || "Choose"}</span><span class="chev">${svg("chev")}</span></button></div>`;
  }
  function editCustomer(id, restored = null, displayed = null) {
    const row = displayed || (id ? customer(id) : { business: "", contact: "", email: "", status: "Active", note: "" });
    if (!row) return;
    const state = restored || { ...row, locations: customerLocations(row), defaultLocationId: row.defaultLocationId || "primary" };
    const locations = state.locations.map((location) => ({ ...location }));
    const defaultId = locations.some((location) => location.id === state.defaultLocationId) ? state.defaultLocationId : "primary";
    let form;
    const capture = () => {
      const fields = { business: "wBusiness", contact: "wContact", email: "wEmail", phone: "wPhone", address: "wAddress", postcode: "wPostcode", deliveryNotes: "wDeliveryNotes", status: "wStatus", note: "wNote", royalMailService: "wRoyalMailService" };
      if (!id) Object.assign(fields,{accountsEmail:"wAccountsEmail",paymentTerms:"wPaymentTerms",paymentNote:"wPaymentNote"});
      const draft = Object.fromEntries(Object.entries(fields).map(([key, input]) => [key, form.querySelector("#" + input).value]));
      draft.locations = locations.map((location) => ({ ...location }));
      draft.locations[0] = { ...draft.locations[0], ...Object.fromEntries(locationKeys.map((key) => [key, draft[key]])) };
      draft.defaultLocationId = form.querySelector("#wDefaultLocation").value;
      draft.noMinimumOrder = form.querySelector("#wNoMinimum").checked;
      if (!id) draft.hidePrices = form.querySelector("#wHidePrices").checked;
      draft.autoTab = form.querySelector("#wAutoTab").checked;
      if (!id) draft.noInvoice = form.querySelector("#wNoInvoice").checked;
      draft.freeDelivery = form.querySelector("#wFreeDelivery").checked;
      draft.localBikeDelivery = form.querySelector("#wLocalBike").checked;
      draft.scrollTop = $("#sheet").scrollTop;
      return draft;
    };
    openSheet(html`<form id="wCustomerForm" class="w-sheet"><header id="wCustomerHeader" class="w-customer-header"><div><h2 id="sheetTitle" tabindex="-1">${id ? "Edit customer" : "Add customer"}</h2><p>${state.business || "Business account and delivery locations"}</p>${id && (row.crmProfile || customerTools && customerDirectory) ? html`<a href="#crm/customers/${encodeURIComponent("wholesale:"+id)}?source=wholesale" class="link">Open customer profile</a>` : ""}</div><button class="btn soft w-customer-close" type="button" data-sheet="close" aria-label="Close customer editor">${svg("x")}</button></header>
      <div class="w-customer-layout"><div class="w-customer-column"><section class="w-customer-card" aria-labelledby="wBusinessTitle"><h3 id="wBusinessTitle">Business details</h3>
      ${field("Business name", html`<input id="wBusiness" value="${state.business}" maxlength="120" required>`)}
      ${field("Contact name (optional)", html`<input id="wContact" value="${state.contact || ""}" maxlength="120">`)}
      ${field("Order email (optional)", html`<input id="wEmail" type="email" value="${state.email || ""}" maxlength="150">`)}
      ${!id ? field("Accounts email (optional, if different)", html`<input id="wAccountsEmail" type="email" value="${state.accountsEmail || ""}" maxlength="150" placeholder="For invoices and statements">`) : ""}
      ${field("Phone (optional)", html`<input id="wPhone" type="tel" value="${state.phone || ""}" maxlength="40">`)}
      </section><section class="w-customer-card" aria-labelledby="wMainLocationTitle"><h3 id="wMainLocationTitle">Main location</h3>
      ${field("Main location address", html`<textarea id="wAddress" maxlength="500">${state.address || ""}</textarea>`)}
      ${field("Postcode", html`<input id="wPostcode" value="${state.postcode || ""}" maxlength="20">`)}
      ${field("Delivery notes", html`<textarea id="wDeliveryNotes" maxlength="1000">${state.deliveryNotes || ""}</textarea>`)}
      </section><section class="w-location-section w-customer-card" aria-labelledby="wLocationsTitle"><div class="w-location-heading"><h3 id="wLocationsTitle">Saved locations</h3><button class="btn sm soft" type="button" data-sheet="location-add" ${locations.length >= 20 ? raw("disabled") : ""}>${svg("plus")}Add location</button></div><p class="hint">Keep an address and contact for each shop. Location changes save when you save the customer.</p><div class="group w-location-list" id="wLocations">${locations.map((location, index) => html`<button class="item" type="button" data-sheet="location-edit" data-index="${index}"><span class="ic mut">${svg("house")}</span><span class="tx"><b>${location.name}</b><span>${[location.address, location.postcode].filter(Boolean).join(", ") || "No address yet"}</span>${!location.id ? html`<span>Not saved yet</span>` : ""}</span><span class="end">${location.id === defaultId ? html`<span class="pill acc">Default</span>` : index === 0 ? html`<span class="pill">Main</span>` : ""}<span class="chev">${svg("chev")}</span></span></button>`)}</div>
      ${customerChoiceField("Default location", "wDefaultLocation", defaultId, locations.filter((location) => location.id).map((location) => ({ value: location.id, label: location.name })))}<p class="hint">${locations.some((location) => !location.id) ? "Save new locations before choosing one as default." : "The default is preselected for new orders."} ${locations.length} of 20 locations.</p></section></div>
      <div class="w-customer-column"><section class="w-customer-card" aria-labelledby="wOrderingTitle"><h3 id="wOrderingTitle">Ordering${!id ? " and payment" : ""}</h3>
      ${id ? html`<div class="kv"><span>Payment terms</span><span>${termsFor(row)}</span></div><button class="btn soft" type="button" data-sheet="billing-policy">Open billing policy</button>`
        : html`${customerChoiceField("Payment terms", "wPaymentTerms", state.paymentTerms || "to-agree", data.paymentTermChoices.map((term) => ({ value: term.id, label: term.label })))}
          ${field("Payment instructions (shown to the customer)", html`<textarea id="wPaymentNote" maxlength="500">${state.paymentNote || ""}</textarea>`)}`}
      ${customerChoiceField("Status", "wStatus", state.status, [{ value: "Active", label: "Active" }, { value: "On hold", label: "On hold" }])}
      <div class="checks w-minimum-check"><label><input id="wNoMinimum" type="checkbox" ${state.noMinimumOrder ? raw("checked") : ""}>No minimum order (invoice as they go)</label></div><p class="hint">Only Strangers sees this setting. Without it, orders must be at least ${minimumKg()} of coffee. The customer just won’t see a minimum.</p>
      ${!id ? html`<div class="checks w-minimum-check"><label><input id="wHidePrices" type="checkbox" ${state.hidePrices ? raw("checked") : ""}>Hide prices (our own shops)</label></div><p class="hint">Ordering shows bags and weights to this business. Admin retains recorded prices.</p>
        <div class="checks w-minimum-check"><label><input id="wNoInvoice" type="checkbox" ${state.noInvoice ? raw("checked") : ""}>Never invoice</label></div><p class="hint">Orders do not count towards unbilled dispatches.</p>` : ""}
      <div class="checks w-minimum-check"><label><input id="wAutoTab" type="checkbox" ${state.autoTab ? raw("checked") : ""}>Put orders on a tab</label></div><p class="hint">New orders go on this business’s tab automatically.</p>
      <div class="checks w-minimum-check"><label><input id="wFreeDelivery" type="checkbox" ${state.freeDelivery ? raw("checked") : ""}>Free delivery</label></div><p class="hint">No delivery charge on this business’s delivered orders, including standing order deliveries.</p>
      <div class="checks w-minimum-check"><label><input id="wLocalBike" type="checkbox" ${state.localBikeDelivery ? raw("checked") : ""}>Local bike delivery</label></div><p class="hint">Route new delivery orders to the bike courier. Customers can still collect from the Roastery.</p>
      ${customerChoiceField("Royal Mail service", "wRoyalMailService", state.royalMailService || "", royalMailServiceOptions())}<p class="hint">Every Royal Mail label for this business’s orders uses this service, whoever requests it. Leave it on the usual service unless the business ships differently.</p></section>
      ${id ? ((own) => html`<section class="w-customer-card" aria-labelledby="wWlCustomerTitle"><h3 id="wWlCustomerTitle">Custom coffees</h3>${own.length ? html`<div class="group">${own.map((p) => html`<div class="item w-coffee-tone" style="${coffeeStyle(p)}"><span class="tx"><b><span class="w-coffee-swatch" aria-hidden="true"></span>${p.title}</b><span>${sizesText(p)}${p.active ? "" : " · Hidden"}</span>${p.recipe?.length ? html`<span>Made from ${p.recipe.map((r) => `${r.percent}% ${r.name}`).join(" · ")}</span>` : ""}</span></div>`)}</div>` : html`<p class="hint">None yet.</p>`}<p class="hint">These coffees are available to this business and any other selected customers. Manage access, prices and recipes in Custom coffees.</p></section>`)(data.products.filter((p) => p.whiteLabel?.includes(id))) : ""}
      ${id ? html`<section class="w-customer-card" aria-labelledby="wSigninTitle"><h3 id="wSigninTitle">Wholesale sign-in</h3><div class="kv"><span>Username</span><span>${accountFor(id)?.username || "Not created"}</span></div><button class="btn soft" type="button" data-sheet="account">${accountFor(id)?.approvalStatus === "pending" ? "Save and review sign-in" : accountFor(id) ? "Save and manage sign-in" : "Save and create sign-in"}</button>${accountFor(id) ? "" : html`<button class="btn soft" type="button" data-sheet="invite">${svg("mail")}${data.invites?.[id] && !data.invites[id].used ? "Save and send a new invite" : "Save and invite to order online"}</button><p class="hint">${inviteText(id)}. The invite emails a link to choose their own username and password.</p>`}</section>` : ""}
      <section class="w-customer-card" aria-labelledby="wInternalNoteTitle"><h3 id="wInternalNoteTitle">Internal notes</h3>${field("Internal account note", html`<textarea id="wNote" maxlength="1000">${state.note || ""}</textarea>`)}${note}</section></div></div>
      <footer id="wCustomerFooter" class="w-customer-footer"><p class="err" id="wErr" role="alert"></p><div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn" type="submit">Save customer</button></div></footer></form>`, async (action, element) => {
      if (action === "billing-policy") {
        const draft = capture();
        const changed = Object.entries(draft).some(([key,value]) => key !== "scrollTop" && JSON.stringify(value) !== JSON.stringify(
          key === "locations" ? customerLocations(row) : key === "defaultLocationId" ? row.defaultLocationId || "primary"
            : typeof value === "boolean" ? !!row[key] : row[key] ?? ""));
        if (!changed || await confirmAction({ title:"Leave unsaved customer changes?", text:"Save customer details before opening the billing policy.", confirm:"Leave customer", danger:true, opener:element })) {
          await onPaymentHub(hubHref("invoices", {tool:"policy",customer:id}));
        }
        return;
      }
      if (action === "location-add" || action === "location-edit") {
        const draft = capture(), index = action === "location-add" ? -1 : Number(element.dataset.index);
        draft.focusLocationIndex = index;
        editCustomerLocation(id, index, draft, row);
        return;
      }
      if (action === "customer-choice") {
        const key = element.dataset.choice;
        if (!["wPaymentTerms", "wDefaultLocation", "wStatus", "wRoyalMailService"].includes(key)) return;
        const draft = capture(); draft.focusChoiceId = key;
        editCustomerChoice(id, key, draft, row);
        return;
      }
      if (!["submit", "account", "invite"].includes(action)) return;
      const draft = capture();
      await saveForm(form, async () => {
        const { scrollTop, focusLocationIndex, focusChoiceId, ...body } = draft;
        const saved = await api(id ? "PUT" : "POST", "/api/admin/wholesale/customers" + (id ? `/${id}` : ""), { ...body, ifVersion: row.version });
        const stillOpen = form.isConnected;
        if (stillOpen && action === "account") {
          editAccount(id, saved.customer);
          await reload();
          return;
        }
        if (stillOpen) closeSheet();
        if (stillOpen && action === "submit" && customerTools && customerDirectory && saved?.customer?.id) {
          location.hash = "#crm/customers/" + encodeURIComponent("wholesale:"+saved.customer.id) + "?source=wholesale";
          toast("Customer saved.");
          return;
        }
        await reload();
        if (action === "invite") { const result = await sendInvites([id]); await reload(); toast(result.sent.length ? `Invite sent to ${body.email}.` : inviteSummary(result)); }
        else toast("Customer saved.");
      });
    });
    form = $("#wCustomerForm");
    let target = $("#sheetTitle");
    if (restored?.focusChoiceId) target = form.querySelector(`[data-sheet="customer-choice"][data-choice="${restored.focusChoiceId}"]`) || target;
    else if (restored) target = (restored.focusLocationIndex >= 0 ? form.querySelector(`[data-sheet="location-edit"][data-index="${restored.focusLocationIndex}"]`) : form.querySelector('[data-sheet="location-add"]')) || target;
    target.focus({ preventScroll: true }); $("#sheet").scrollTop = restored?.scrollTop || 0;
  }
  function editCustomerChoice(customerId, key, draft, row) {
    const fieldKey = { wPaymentTerms: "paymentTerms", wDefaultLocation: "defaultLocationId", wStatus: "status", wRoyalMailService: "royalMailService" }[key];
    const title = { wPaymentTerms: "Payment terms", wDefaultLocation: "Default location", wStatus: "Customer status", wRoyalMailService: "Royal Mail service" }[key];
    const options = key === "wRoyalMailService" ? royalMailServiceOptions() : key === "wPaymentTerms" ? data.paymentTermChoices.map((term) => ({ value: term.id, label: term.label, detail: term.id === "custom" ? "Add the agreed terms in payment instructions." : "" })) : key === "wDefaultLocation" ? draft.locations.filter((location) => location.id).map((location) => ({ value: location.id, label: location.name, detail: [location.address, location.postcode].filter(Boolean).join(", ") })) : [{ value: "Active", label: "Active", detail: "Approved accounts can submit new orders." }, { value: "On hold", label: "On hold", detail: "Customers can view their orders but cannot submit a new one." }];
    let cleanup = () => {};
    const back = () => { cleanup(); editCustomer(customerId, draft, row); };
    openSheet(html`<div id="wCustomerChoice" class="w-customer-choice"><header class="w-customer-choice-header"><h2 id="sheetTitle" tabindex="-1">${title}</h2><p>${draft.business || "Customer account"}</p></header><div class="w-customer-choice-body"><div class="group" role="group" aria-label="${title}">${options.map((option) => html`<button class="item w-customer-choice-option" type="button" data-sheet="customer-choice-apply" data-value="${option.value}" aria-pressed="${draft[fieldKey] === option.value}"><span class="tx"><b>${option.label}</b>${option.detail ? html`<span>${option.detail}</span>` : ""}</span><span class="w-choice-check" aria-hidden="true">${draft[fieldKey] === option.value ? svg("ok") : ""}</span></button>`)}</div>${key === "wDefaultLocation" && draft.locations.some((location) => !location.id) ? html`<p class="hint">Save new locations before choosing one as default.</p>` : ""}</div><footer class="w-customer-choice-footer"><button class="btn soft" type="button" data-sheet="customer-choice-cancel">Cancel</button></footer></div>`, (action, element) => {
      if (action === "customer-choice-cancel") { back(); return; }
      if (action !== "customer-choice-apply" || !options.some((option) => option.value === element.dataset.value)) return;
      draft[fieldKey] = element.dataset.value; back();
    });
    const panel = $("#wCustomerChoice"), controller = new AbortController(), scrim = $("#scrim");
    const observer = new MutationObserver(() => { if (!panel.isConnected) cleanup(); });
    cleanup = () => { controller.abort(); observer.disconnect(); };
    observer.observe($("#sheet"), { childList: true });
    document.addEventListener("keydown", (event) => { if (event.key !== "Escape" || !panel.isConnected) return; event.preventDefault(); event.stopImmediatePropagation(); back(); }, { capture: true, signal: controller.signal });
    scrim.addEventListener("click", (event) => { if (event.target !== scrim || !panel.isConnected) return; event.preventDefault(); event.stopImmediatePropagation(); back(); }, { capture: true, signal: controller.signal });
    $("#sheetTitle").focus({ preventScroll: true }); $("#sheet").scrollTop = 0;
  }
  function editCustomerLocation(customerId, index, draft, row) {
    if (index < 0 && draft.locations.length >= 20) { editCustomer(customerId, draft, row); toast("A customer can have up to 20 saved locations."); return; }
    const location = index < 0 ? { name: "", contact: "", phone: "", address: "", postcode: "", deliveryNotes: "" } : draft.locations[index];
    if (!location) return;
    let cleanup = () => {};
    const back = () => { cleanup(); editCustomer(customerId, draft, row); };
    openSheet(html`<form id="wLocationForm" class="w-sheet"><h2 id="sheetTitle" tabindex="-1">${index < 0 ? "Add location" : "Edit location"}</h2><p>${draft.business || "Customer location"}</p>
      ${field("Location name", html`<input id="wLocationName" maxlength="80" required value="${location.name}" placeholder="e.g. City centre café">`)}
      ${field("Contact name (optional)", html`<input id="wLocationContact" maxlength="120" value="${location.contact || ""}">`)}
      ${field("Phone (optional)", html`<input id="wLocationPhone" type="tel" maxlength="40" value="${location.phone || ""}">`)}
      ${field("Address", html`<textarea id="wLocationAddress" maxlength="500">${location.address || ""}</textarea>`)}
      ${field("Postcode", html`<input id="wLocationPostcode" maxlength="20" value="${location.postcode || ""}">`)}
      ${field("Delivery instructions", html`<textarea id="wLocationNotes" maxlength="1000">${location.deliveryNotes || ""}</textarea>`)}
      <p class="hint">Apply the location, then save the customer to keep these changes. Existing orders retain their saved address.</p><p class="err" id="wErr" role="alert"></p><div class="row"><button class="btn soft" type="button" data-sheet="location-cancel">Cancel</button><button class="btn" type="submit">Apply location</button></div>
      ${index > 0 ? html`<div class="w-order-danger"><button class="btn bad" type="button" data-sheet="location-remove">Remove location</button></div><div class="w-location-remove" id="wLocationRemoveConfirm" hidden><p>Remove this saved location? Existing orders keep their original location and address.</p><div class="row"><button class="btn soft" type="button" data-sheet="location-remove-cancel">Keep location</button><button class="btn bad" type="button" data-sheet="location-remove-confirm">Confirm remove location</button></div></div>` : index === 0 ? html`<p class="hint">The main location stays linked to the business contact and address.</p>` : ""}</form>`, (action) => {
      const form = $("#wLocationForm");
      if (action === "location-cancel") { back(); return; }
      if (action === "location-remove") { form.querySelector("#wLocationRemoveConfirm").hidden = false; form.querySelector('[data-sheet="location-remove-confirm"]').focus(); return; }
      if (action === "location-remove-cancel") { form.querySelector("#wLocationRemoveConfirm").hidden = true; form.querySelector('[data-sheet="location-remove"]').focus(); return; }
      if (action === "location-remove-confirm" && index > 0) {
        draft.locations.splice(index, 1);
        if (draft.defaultLocationId === location.id) draft.defaultLocationId = "primary";
        draft.focusLocationIndex = Math.max(0, index - 1); back(); return;
      }
      if (action !== "submit") return;
      const value = (id) => form.querySelector(id).value.trim();
      const updated = { ...(location.id ? { id: location.id } : {}), name: value("#wLocationName"), contact: value("#wLocationContact"), phone: value("#wLocationPhone"), address: value("#wLocationAddress"), postcode: value("#wLocationPostcode"), deliveryNotes: value("#wLocationNotes") };
      if (!updated.name) { form.querySelector("#wErr").textContent = "Add a location name."; return; }
      if (index < 0) { draft.locations.push(updated); draft.focusLocationIndex = draft.locations.length - 1; }
      else draft.locations[index] = updated;
      if (index === 0) for (const key of locationKeys) draft[key] = updated[key];
      back();
    });
    const form = $("#wLocationForm"), controller = new AbortController(), scrim = $("#scrim");
    const observer = new MutationObserver(() => { if (!form.isConnected) cleanup(); });
    cleanup = () => { controller.abort(); observer.disconnect(); };
    observer.observe($("#sheet"), { childList: true });
    document.addEventListener("keydown", (event) => { if (event.key !== "Escape" || !form.isConnected) return; event.preventDefault(); event.stopImmediatePropagation(); back(); }, { capture: true, signal: controller.signal });
    scrim.addEventListener("click", (event) => { if (event.target !== scrim || !form.isConnected) return; event.preventDefault(); event.stopImmediatePropagation(); back(); }, { capture: true, signal: controller.signal });
    $("#sheetTitle").focus({ preventScroll: true }); $("#sheet").scrollTop = 0;
  }
  function showCredentials(row, result) {
    openSheet(html`<h2 id="sheetTitle">Wholesale sign-in</h2><p>Give these details to ${row.business}. They will choose their own password on first sign-in. The temporary password is shown only once.</p><div class="secret"><span>Username</span><b>${result.account.username}</b></div><div class="secret"><span>Temporary password</span><b id="wTemporaryPassword">${result.temporaryPassword}</b></div><div class="row"><button class="btn soft" type="button" data-sheet="copy">${svg("copy")}Copy both</button><button class="btn" type="button" data-sheet="close">Done</button></div>`, async (action) => {
      if (action !== "copy") return;
      try { await navigator.clipboard.writeText(`Username: ${result.account.username}\nTemporary password: ${result.temporaryPassword}`); toast("Sign-in details copied."); }
      catch {
        const password = $("#wTemporaryPassword");
        if (!password || getSheetVersion() !== sheetVersion) return;
        const selection = getSelection(), range = document.createRange();
        range.selectNodeContents(password); selection.removeAllRanges(); selection.addRange(range);
        toast("Select and copy the temporary password.");
      }
    });
    const sheetVersion = getSheetVersion();
  }
  function editAccount(customerId, savedCustomer) {
    const row = savedCustomer || customer(customerId), account = accountFor(customerId);
    if (!row) return;
    openSheet(html`<form class="w-sheet"><h2 id="sheetTitle">${account?.approvalStatus === "pending" ? "Review wholesale account" : account ? "Manage wholesale sign-in" : "Create wholesale sign-in"}</h2><p>${row.business}</p>
      <fieldset class="w-account-fields">
      ${field("Username", html`<input id="wUsername" value="${account?.username || ""}" minlength="3" maxlength="32" autocapitalize="none" required>`)}
      ${account ? html`${field("Account approval", html`<select id="wApproval"><option value="pending" ${account.approvalStatus === "pending" ? raw("selected") : ""}>Pending review</option><option value="approved" ${account.approvalStatus === "approved" ? raw("selected") : ""}>Approved</option><option value="rejected" ${account.approvalStatus === "rejected" ? raw("selected") : ""}>Declined</option></select>`)}<div class="checks"><label><input id="wAccountActive" type="checkbox" ${account.active || account.approvalStatus === "pending" ? raw("checked") : ""}>Allow sign-in when approved</label></div><p class="hint">Pending and declined accounts cannot access the catalogue or order. Disabling an account or changing its username signs it out on every device.</p><button class="btn soft" type="button" data-sheet="reset">Reset password and unlock</button>` : html`<p class="hint">A temporary password will be generated. This sign-in is approved immediately.</p>`}</fieldset>
      ${buttons(account ? "Save account" : "Create sign-in")}</form>`, async (action, element) => {
      if (!["submit", "reset"].includes(action)) return;
      const form = element.closest("form");
      const fields = form.querySelector("fieldset");
      await saveForm(form, async () => {
        fields.disabled = true;
        const result = await api(action === "reset" || !account ? "POST" : "PUT", `/api/admin/wholesale/customers/${customerId}/account${action === "reset" ? "/reset-password" : ""}`, action === "reset" ? { ifVersion: account.version } : { username: $("#wUsername").value, ...(account ? { ifVersion: account.version, active: $("#wAccountActive").checked, approvalStatus: $("#wApproval").value } : {}) });
        if (result.temporaryPassword && form.isConnected) showCredentials(row, result);
        else if (result.temporaryPassword) toast(action === "reset"
          ? "Password reset. Reopen wholesale sign-in to generate a new temporary password."
          : "Sign-in created. Reopen wholesale sign-in to generate a new temporary password.");
        else {
          if (form.isConnected) closeSheet();
          toast("Wholesale account saved.");
        }
        await reload();
      }).finally(() => { fields.disabled = false; });
    });
  }
  // copyOf: the coffee being duplicated. The copy opens as a new coffee with everything filled in from it (prices, sizes,
  // grinds, colours, white label and recipe) except photos, and starts hidden so customers don't see it until it's ready.
  function editCoffee(id, copyOf = null) {
    let current = id ? data.products.find((row) => row.id === id) : copyOf ? { ...copyOf, id: null, title: `${copyOf.title} (copy)`, name: `${copyOf.name || copyOf.title} (copy)`, active: false, images: [], imageUrls: [], version: 0 } : { id: null, title: "", name: "", origin: "", process: "", notes: "", badge: "", categories: ["single-origin"], prices: { quarter: 0, half: 0, kilo: 0 }, active: true, inStock: true, images: [], imageUrls: [], version: 0 };
    if (!current) return;
    if (!id && !copyOf && tab === "custom") current = { ...current, customerOnly: true, whiteLabel: [], active: false };
    let form, busy = false, pendingRemoval = null, colourChoice = copyOf?.colours?.length ? { colours: [...copyOf.colours], colourStyle: copyOf.colourStyle || "solid" } : undefined;
    const drawPhotos = () => {
      if (!form?.isConnected) return;
      const content = html`${current.imageUrls.length ? html`<div class="w-photos">${current.imageUrls.map((url, i) => html`<div class="w-photo"><img src="${url}" alt="${current.title} photo ${i + 1}"><button class="btn sm soft" type="button" data-sheet="photo-remove" data-ref="${current.images[i]}" aria-label="Remove photo ${i + 1}">Remove</button>${pendingRemoval === current.images[i] ? html`<div class="w-photo-confirm" role="group" aria-label="Remove this photo"><p>Remove this uploaded photo?</p><button class="btn sm bad" type="button" data-sheet="photo-confirm" data-ref="${current.images[i]}">Confirm remove photo</button><button class="btn sm soft" type="button" data-sheet="photo-keep">Keep photo</button></div>` : ""}</div>`)}</div>` : html`<p class="hint">No photos yet.</p>`}${current.sourceImage && !current.images.includes("source:" + current.image) ? html`<button class="btn sm soft" type="button" data-sheet="photo-restore">Restore original photo</button>` : ""}`;
      put(form.querySelector('#wPhotos'), content);
    };
    const defaultOptions = [["beans", "Beans", "Whole beans, for your own grinder"], ["espresso", "Fine", "Commercial espresso machine"], ["filter", "Medium", "Filter"], ["cafetiere", "Coarse", "Cafetiere and batch brewers"]].map(([id, label, hint]) => ({ id, label, hint, enabled: true }));
    const grindRow = option => html`<div class="w-grind-row" data-grind-id="${option.id}"><label class="field"><span class="fl">Grind name</span><input data-grind-label value="${option.label}" maxlength="60" required></label><label class="field"><span class="fl">What it's for (optional)</span><input data-grind-hint value="${option.hint || ""}" maxlength="120" placeholder="e.g. Commercial espresso machine"></label><label class="w-grind-enabled"><input type="checkbox" data-grind-enabled ${option.enabled ? raw("checked") : ""}>Available</label><button type="button" class="btn soft sm" data-sheet="grind-remove" aria-label="Remove ${option.label}">${svg("x")}</button></div>`;
    const others = data.products.filter((p) => p.id !== current.id);
    const recipeRow = (part) => html`<div class="w-recipe-row" data-recipe><label class="field"><span class="fl">Coffee</span><select data-recipe-coffee><option value="">Another coffee (type its name)</option>${others.map((p) => html`<option value="${p.id}" ${p.id === part.coffee ? raw("selected") : ""}>${p.name || p.title}</option>`)}</select></label><label class="field" ${part.coffee ? raw("hidden") : ""}><span class="fl">Name</span><input data-recipe-name value="${part.coffee ? "" : part.name || ""}" maxlength="80" placeholder="e.g. Brazil Cerrado"></label><label class="field w-recipe-pc"><span class="fl">%</span><input data-recipe-percent type="number" min="1" max="100" step="1" inputmode="numeric" value="${part.percent || ""}" required></label><button type="button" class="btn soft sm" data-sheet="recipe-remove" aria-label="Remove this part">${svg("x")}</button></div>`;
    openSheet(html`<form id="wCoffeeForm" class="w-sheet w-editor">${editorHead(id ? "Edit coffee" : copyOf ? "Duplicate coffee" : tab === "custom" ? "Add custom coffee" : "Add coffee", "Close coffee editor")}<div class="w-editor-body">${id ? html`<button class="btn sm soft w-duplicate" type="button" data-sheet="duplicate">${svg("plus")}Duplicate this coffee</button>` : copyOf ? html`<p class="hint">A copy of ${copyOf.title}. Change what you need and add it. It starts hidden from customers; photos aren't copied.</p>` : ""}
      ${field("Product name", html`<input id="wCoffeeTitle" value="${current.title}" maxlength="180" required>`)}
      ${field("Short name (optional)", html`<input id="wCoffeeName" value="${current.name}" maxlength="120" placeholder="For catalogue cards">`)}
      ${field("Origin", html`<input id="wCoffeeOrigin" value="${current.origin}" maxlength="100">`)}
      ${field("Process", html`<input id="wCoffeeProcess" value="${current.process}" maxlength="120">`)}
      ${field("Tasting notes", html`<textarea id="wCoffeeNotes" maxlength="400">${current.notes}</textarea>`)}
      ${field("Photo label (optional)", html`<input id="wCoffeeBadge" value="${current.badge}" maxlength="60" placeholder="e.g. Natural">`)}
      <fieldset class="w-categories"><legend>Categories</legend>${[["single-origin","Single origin"],["blend","Blend"],["decaf","Decaf"]].map(([key,label]) => html`<label><input type="checkbox" name="coffeeCategory" value="${key}" ${current.categories.includes(key) ? raw("checked") : ""}>${label}</label>`)}</fieldset>
      <fieldset class="w-sizes"><legend>Bag sizes and prices</legend>${[["quarter", "250 g bags", "250 g bag (£)"], ["kilo", "1 kg bags", "1 kg bag (£)"]].map(([key, sold, label]) => html`<div class="w-size"><label class="w-size-on"><input type="checkbox" data-pack-on="${key}" ${!current.packs?.length || current.packs.includes(key) ? raw("checked") : ""}>Sell ${sold}</label>${field(label, html`<input id="wPrice-${key}" type="number" min="0.01" max="10000" step="0.01" inputmode="decimal" required value="${current.prices?.[key] ? (current.prices[key] / 100).toFixed(2) : ""}">`)}</div>`)}<p class="hint" id="wSizesHint">Turn one size off for a coffee only sold in the other, such as a white-label blend in 1 kg bags. Customers then see only the size on sale.</p></fieldset>
      <div class="checks"><label><input id="wActive" type="checkbox" ${current.active ? raw("checked") : ""}>Visible in catalogue</label><label><input id="wInStock" type="checkbox" ${current.inStock ? raw("checked") : ""}>In stock</label></div><p class="hint">Out-of-stock coffees remain visible but cannot be ordered. Hidden coffees are removed from the ordering list.</p>
      <section aria-labelledby="wWlTitle"><h3 id="wWlTitle">Customer visibility</h3><div class="checks"><label><input id="wWhiteLabel" type="checkbox" ${isCustomCoffee(current) ? raw("checked") : ""}>Only selected customers can see and order this coffee</label></div><p class="hint" id="wVisibilityHint"></p>
        <div id="wWlPick" ${isCustomCoffee(current) ? "" : raw("hidden")}><label class="field"><span class="fl">Find a business</span><input id="wWlSearch" type="search" autocomplete="off" placeholder="Business name"></label><p class="hint" id="wWlCount" aria-live="polite"></p><div id="wWlList" class="w-wl-list" role="group" aria-label="Businesses this coffee belongs to"><p class="hint">Loading businesses…</p></div></div></section>
      <section aria-labelledby="wRecipeTitle"><h3 id="wRecipeTitle">Made from</h3><p class="hint">What this coffee or blend is made of, for wholesale staff: shown on orders, packing sheets and Bags to process, never to customers. Leave empty for a single coffee.</p><div id="wRecipe">${(current.recipe || []).map(recipeRow)}</div><p class="hint" id="wRecipeTotal" aria-live="polite"></p><button class="btn soft" type="button" data-sheet="recipe-add">${svg("plus")}Add a coffee</button></section>
      <section aria-labelledby="wColourTitle"><h3 id="wColourTitle">Packaging colour</h3><p class="hint" id="wColourSource"></p><div class="w-colour-row"><span class="w-coffee-swatch w-coffee-swatch-lg" id="wColourPreview" aria-hidden="true"></span>${[["A", "Colour"], ["B", "Second colour"]].map(([key, label]) => html`<div class="w-colour-pick" id="wColourPick${key}"><span class="fl">${label}</span><span class="w-colour-inputs"><input type="color" id="wColour${key}" aria-label="${label}"><input id="wColour${key}Hex" type="text" maxlength="7" placeholder="#4B8E68" autocapitalize="characters" spellcheck="false" autocomplete="off" aria-label="${label} hex code"></span></div>`)}</div>
      <div class="checks"><label><input id="wColourTwo" type="checkbox">Two colours (shown as stripes)</label><label><input id="wColourStriped" type="checkbox">Striped, to tell it from a similar colour</label></div><button class="btn soft sm" type="button" data-sheet="colour-reset">Use the packaging or automatic colour</button></section>
      <section aria-labelledby="wGrindTitle"><h3 id="wGrindTitle">Grind options</h3><p class="hint">Choose the names and options customers can order for this coffee. Keep at least one available. Changes save with the coffee; existing orders keep their original details.</p><div id="wGrindOptions">${(current.grindOptions || defaultOptions).map(grindRow)}</div><button class="btn soft" type="button" data-sheet="grind-add">${svg("plus")}Add grind option</button></section>
      <h3>Photos</h3><div id="wPhotos"></div>${id ? html`<label class="field"><span class="fl">Add photos</span><input id="wPhotoFiles" type="file" accept="image/jpeg,image/png,image/webp" multiple></label><p class="hint">Photos save immediately. Up to six per coffee. JPEG, PNG or WebP, up to 5 MB each.</p><button class="btn soft" type="button" data-sheet="photo-upload">Upload photos</button>` : html`<p class="hint">Save the coffee, then add its photos.</p>`}
      </div><footer class="w-editor-footer">${buttons(id ? "Save coffee" : copyOf ? "Add the copy" : "Add coffee")}</footer></form>`, async (action, element) => {
      if (busy) return;
      if (action === "grind-add") {
        if (form.querySelectorAll("[data-grind-id]").length >= 20) { form.querySelector("#wErr").textContent = "Each coffee supports up to 20 grind options."; return; }
        const holder = document.createElement("div"); put(holder, grindRow({ id: "grind-" + crypto.randomUUID(), label: "", enabled: true }));
        const row = holder.firstElementChild; form.querySelector("#wGrindOptions").append(row); row.querySelector("input").focus(); return;
      }
      if (action === "grind-remove") { element.closest("[data-grind-id]").remove(); return; }
      if (action === "colour-reset") { colourChoice = null; drawColour(); return; }
      if (action === "duplicate") { editCoffee(null, current); return; }
      if (action === "recipe-add") { if (form.querySelectorAll("[data-recipe]").length >= 10) { form.querySelector("#wErr").textContent = "A recipe has up to 10 parts."; return; } const holder = document.createElement("div"); put(holder, recipeRow({ percent: "" })); form.querySelector("#wRecipe").append(holder.firstElementChild); drawRecipe(); form.querySelector("#wRecipe [data-recipe]:last-child select").focus(); return; }
      if (action === "recipe-remove") { element.closest("[data-recipe]").remove(); drawRecipe(); return; }
      if (!["submit", "photo-upload", "photo-remove", "photo-confirm", "photo-keep", "photo-restore"].includes(action)) return;
      if (action === "photo-keep") { pendingRemoval = null; drawPhotos(); return; }
      if (action === "photo-remove" && element.dataset.ref.startsWith("upload:")) { pendingRemoval = element.dataset.ref; drawPhotos(); return; }
      busy = true; form.setAttribute("aria-busy", "true");
      const buttons = [...form.querySelectorAll('button')]; buttons.forEach((button) => { button.disabled = true; });
      form.querySelector('#wErr').textContent = "";
      try {
        if (action === "photo-upload") {
          const files = [...form.querySelector('#wPhotoFiles').files];
          if (!files.length) throw new Error("Choose a photo first.");
          if (current.images.length + files.length > 6) throw new Error("Each coffee can have up to six photos.");
          for (const file of files) {
            if (file.size > 5 * 1024 * 1024) throw new Error("Photos can be up to 5 MB.");
            const response = await fetch(`/api/admin/wholesale/catalogue/${current.id}/images?ifVersion=${current.version}`, { method: "POST", headers: { "content-type": file.type, "x-file-name": encodeURIComponent(file.name) }, body: file });
            const result = await response.json();
            if (response.status === 401) SC.goSignIn();
            if (!response.ok) throw new Error(result.message || "Could not upload the photo.");
            current = result.product; drawPhotos();
          }
          if (form.isConnected) form.querySelector('#wPhotoFiles').value = "";
          drawPhotos(); await reload(); toast("Photos added.");
        } else if (action === "photo-remove" || action === "photo-confirm" || action === "photo-restore") {
          const result = await api("PATCH", `/api/admin/wholesale/catalogue/${current.id}/images`, { ifVersion: current.version, ...(action === "photo-restore" ? { restore: true } : { remove: element.dataset.ref }) });
          current = result.product; pendingRemoval = null; drawPhotos(); await reload(); toast(action === "photo-restore" ? "Original photo restored." : "Photo removed.");
        } else {
          const value = (selector) => form.querySelector(selector).value;
          const packs = ["quarter", "kilo"].filter((key) => form.querySelector(`[data-pack-on="${key}"]`).checked);
          if (!packs.length) throw new Error("Sell this coffee in at least one bag size.");
          const prices = Object.fromEntries(["quarter", "kilo"].filter((key) => packs.includes(key) || value("#wPrice-" + key) !== "").map((key) => [key, Math.round(Number(value("#wPrice-" + key)) * 100)]));
          const whiteLabel = form.querySelector("#wWhiteLabel").checked ? [...chosen] : [];
          const customerOnly = form.querySelector("#wWhiteLabel").checked;
          const recipe = readRecipe();
          if (recipe.length && recipe.reduce((t, p) => t + p.percent, 0) !== 100) throw new Error("The recipe's percentages need to add up to 100.");
          const result = await api(id ? "PUT" : "POST", "/api/admin/wholesale/catalogue" + (id ? "/" + current.id : ""), { ifVersion: current.version, title: value('#wCoffeeTitle'), name: value('#wCoffeeName') || value('#wCoffeeTitle'), origin: value('#wCoffeeOrigin'), process: value('#wCoffeeProcess'), notes: value('#wCoffeeNotes'), badge: value('#wCoffeeBadge'), categories: [...form.querySelectorAll('[name="coffeeCategory"]:checked')].map(input => input.value), grindOptions: [...form.querySelectorAll("[data-grind-id]")].map(row => ({ id: row.dataset.grindId, label: row.querySelector("[data-grind-label]").value.trim(), hint: row.querySelector("[data-grind-hint]").value.trim(), enabled: row.querySelector("[data-grind-enabled]").checked })), prices, active: form.querySelector('#wActive').checked, inStock: form.querySelector('#wInStock').checked, packs, whiteLabel, customerOnly, recipe, ...(colourChoice === undefined ? {} : colourChoice === null ? { colours: null } : colourChoice) });
          const stillOpen = form.isConnected;
          if (stillOpen) closeSheet();
          const destination = customerOnly ? "custom" : "catalogue";
          if (stillOpen && tab !== destination) await onSectionChange(destination);
          else await reload();
          toast(id ? "Coffee saved." : "Coffee added. You can now add photos.");
          if (!id && stillOpen) editCoffee(result.product.id);
        }
      } catch (error) { if (form.isConnected) { form.querySelector('#wErr').textContent = error.message; form.querySelector('#wErr').scrollIntoView({ block: "nearest" }); } else toast(error.message); }
      finally { busy = false; form.removeAttribute("aria-busy"); drawPhotos(); buttons.forEach((button) => { if (button.isConnected) button.disabled = false; }); }
    });
    form = $('#wCoffeeForm');
    // Bag sizes: a size that's off keeps its price box (greyed, not needed), so turning it back on is one tick.
    const drawSizes = () => { if (!form.isConnected) return; for (const box of form.querySelectorAll("[data-pack-on]")) { const input = form.querySelector("#wPrice-" + box.dataset.packOn); input.disabled = !box.checked; input.required = box.checked; } };
    form.querySelectorAll("[data-pack-on]").forEach((box) => box.addEventListener("change", () => { if (![...form.querySelectorAll("[data-pack-on]")].some((b) => b.checked)) { box.checked = true; form.querySelector("#wErr").textContent = "Sell this coffee in at least one bag size."; } drawSizes(); }));
    drawSizes();
    // White label: the businesses it belongs to (all of them listed, searchable; ticked ones first).
    const chosen = new Set(current.whiteLabel || []);
    let names = null;
    const updateVisibility = () => {
      const picked = (names || []).filter(c => chosen.has(c.id)).map(c => c.business);
      form.querySelector("#wWlCount").textContent = !form.querySelector("#wActive").checked
        ? "Hidden in the catalogue. Assigned businesses: " + (picked.join(", ") || "none") + "."
        : picked.length ? "Visible to " + picked.join(", ") + "." : "Private. No businesses selected.";
    };
    form.querySelector("#wActive").addEventListener("change", updateVisibility);
    const drawBusinesses = () => {
      if (!form.isConnected || !names) return;
      const q = form.querySelector("#wWlSearch").value.trim().toLowerCase();
      const shown = names.filter((c) => !q || c.business.toLowerCase().includes(q)).sort((a, b) => Number(chosen.has(b.id)) - Number(chosen.has(a.id))).slice(0, 80);
      put(form.querySelector("#wWlList"), shown.length ? html`${shown.map((c) => html`<label><input type="checkbox" data-wl value="${c.id}" ${chosen.has(c.id) ? raw("checked") : ""}><span>${c.business || "Unnamed business"}</span></label>`)}` : html`<p class="hint">No business matches.</p>`);
      updateVisibility();
    };
    const loadBusinesses = async () => {
      if (names) return drawBusinesses();
      form.querySelector("#wWlList").replaceChildren(SC.skeleton({label:"Loading businesses…",rows:2}));
      try {
        names = (await api("GET", "/api/admin/wholesale/customers/names")).customers;
        // Keep unavailable saved choices removable, without inventing a replacement customer.
        for (const id of chosen) if (!names.some(row => row.id === id)) names.push({ id, business: "Unavailable customer" });
        drawBusinesses();
      }
      catch (error) { if (form.isConnected) put(form.querySelector("#wWlList"), html`<p class="hint">${error.message}</p>`); }
    };
    const drawVisibility = () => {
      const only = form.querySelector("#wWhiteLabel").checked;
      form.querySelector("#wWlPick").hidden = !only;
      form.querySelector("#wVisibilityHint").textContent = only ? "Only the selected customers can see and order this coffee. Without a selection it stays private. Staff preview can see all custom coffees." : "This coffee is available to all approved wholesale customers when visible. Select the option above to restrict it to chosen customers.";
      if (only) loadBusinesses();
    };
    form.querySelector("#wWhiteLabel").addEventListener("change", drawVisibility);
    drawVisibility();
    form.querySelector("#wWlSearch").addEventListener("input", drawBusinesses);
    form.querySelector("#wWlList").addEventListener("change", (event) => { const box = event.target.closest("[data-wl]"); if (!box) return; box.checked ? chosen.add(box.value) : chosen.delete(box.value); updateVisibility(); });

    // Made from: coffees from the catalogue, or a typed name, with whole percentages adding up to 100.
    function readRecipe() {
      return [...form.querySelectorAll("[data-recipe]")].map((row) => {
        const coffee = row.querySelector("[data-recipe-coffee]").value, product = others.find((p) => p.id === coffee);
        return { ...(coffee ? { coffee } : {}), name: product ? (product.name || product.title) : row.querySelector("[data-recipe-name]").value.trim(), percent: Math.round(Number(row.querySelector("[data-recipe-percent]").value)) };
      });
    }
    function drawRecipe() {
      if (!form.isConnected) return;
      form.querySelectorAll("[data-recipe]").forEach((row) => { row.querySelector("[data-recipe-name]").closest(".field").hidden = !!row.querySelector("[data-recipe-coffee]").value; });
      const parts = readRecipe(), total = parts.reduce((t, p) => t + (p.percent || 0), 0);
      form.querySelector("#wRecipeTotal").textContent = parts.length ? (total === 100 ? `Adds up to 100%: ${parts.map((p) => `${p.percent}% ${p.name || "…"}`).join(" · ")}` : `Adds up to ${total}%. Make it 100%.`) : "";
    }
    form.querySelector("#wRecipe").addEventListener("input", drawRecipe);
    form.querySelector("#wRecipe").addEventListener("change", drawRecipe);
    drawRecipe();
    // Packaging colour: unchanged (undefined) keeps what the coffee has; null goes back to the packaging/automatic colour.
    const hexOk = value => /^#[0-9a-f]{6}$/i.test(value);
    const currentColour = () => coffeeColour(colourChoice === null ? { ...current, colours: undefined, title: form.querySelector("#wCoffeeTitle").value } : colourChoice ? colourChoice : { ...current, title: form.querySelector("#wCoffeeTitle").value });
    function drawColour() {
      const shown = currentColour(), two = shown.colours.length > 1;
      form.querySelector("#wColourPreview").setAttribute("style", "--w-coffee:" + coffeeFill(shown));
      for (const [key, value] of [["A", shown.colours[0]], ["B", shown.colours[1] || shown.colours[0]]]) {
        form.querySelector("#wColour" + key).value = value.toLowerCase();
        if (document.activeElement !== form.querySelector("#wColour" + key + "Hex")) form.querySelector("#wColour" + key + "Hex").value = value.toUpperCase();
      }
      form.querySelector("#wColourTwo").checked = two; form.querySelector("#wColourPickB").hidden = !two;
      form.querySelector("#wColourStriped").checked = !two && shown.striped; form.querySelector("#wColourStriped").disabled = two;
      form.querySelector("#wColourSource").textContent = colourChoice ? "Shown beside this coffee in packing lists and the catalogue. Saves with the coffee." : shown.source === "saved" ? "Set in Admin. Shown beside this coffee in packing lists and the catalogue." : shown.source === "packaging" ? "From the packaging. Change it here if you need to." : "Picked automatically so it stands apart. Type the packaging’s hex code here when you have it.";
    }
    function pickColour(event) {
      const t = event.target; if (!t.closest?.(".w-colour-row, .checks") || !/^wColour/.test(t.id)) return;
      if (t.id.endsWith("Hex")) { const v = t.value.trim().replace(/^([0-9a-f]{6})$/i, "#$1"); if (!hexOk(v)) return; form.querySelector("#" + t.id.slice(0, -3)).value = v.toLowerCase(); }
      const a = form.querySelector("#wColourA").value.toUpperCase(), b = form.querySelector("#wColourB").value.toUpperCase(), two = form.querySelector("#wColourTwo").checked;
      colourChoice = { colours: two ? [a, b] : [a], colourStyle: two || form.querySelector("#wColourStriped").checked ? "striped" : "solid" };
      drawColour();
    }
    form.addEventListener("input", event => { if (event.target.id === "wCoffeeTitle" && colourChoice === undefined) drawColour(); else pickColour(event); });
    form.addEventListener("change", pickColour);
    drawColour();
    drawPhotos();
  }
  return {
    clear() { customerTools = customerDirectory = false; pendingRoastPlan = false; packingSheetRow = packingSheetBack = null; setupChecks?.unmount(); releaseTracking(); releaseAttention(); releaseDispatchQueue(); releaseCollection(); releaseLabels(); labelsState = null; dispatchStage = "all"; shippingView = "queue"; collectionRequestedOnly = false; invoiceUI?.clear(); insightsUI?.clear(); tabsUI?.clear(); sequence++; emailHealthToken++; packingSession++; royalMailGeneration++; royalMailConfig = null; royalMailBusy = royalMailNeedsReload = false; royalMailIssue = royalMailFeedback = ""; data = null; previewOrder = packingOrder = ""; hideOrderPreview = false; quickBusy.clear(); orderErrors.clear(); emailDraft = null; batch = null; picked.clear(); picking = false; clearTimeout(timer); },
    view,
    navigation,
    settingsView, mountSettingsChecks, syncNavigation,
    refreshCollection,
    openNavigation,
    selectSection,
    selectOrder(id) { query = previewOrder = id; status = "all"; orderQueue = ""; orderPages = 1; },
    openSelectedOrder(id) { if (packingRow(id)) editOrder(id); },
    currentSection: () => tab, customerToolsActive: () => tab === "customers" && customerTools, currentWorkStage, selectWorkStage,
    selectShippingView,
    currentShippingView: () => shippingView,
    workspaceState, restoreWorkspace,
    paymentHub,
    mountPaymentHubReceiptSync(host) {
      mountAccountsEmails(host);
      const disposeNavigation = mountHubAdminNavigation(host);
      const disposeMast = mountHubSync(host);
      const disposeReceipts = invoiceUI?.mountReceiptCoverage(host);
      const disposeBilling = invoiceUI?.mountBillingAccountDetails?.(host);
      const header = host.querySelector(".ph-shell-head"), scrim = document.getElementById("scrim");
      const mastSize = header && scrim ? new ResizeObserver(() => {
        if (header.isConnected) scrim.style.setProperty("--ph-mast-height", header.getBoundingClientRect().height + "px");
      }) : null;
      mastSize?.observe(header, {box:"border-box"});
      return () => {
        disposeNavigation?.(); disposeMast?.(); disposeReceipts?.(); disposeBilling?.();
        mastSize?.disconnect(); scrim?.style.removeProperty("--ph-mast-height");
      };
    },
    saveBillingPolicy,
    paymentHubState: () => ({invoice: invoiceUI?.state(), insights: insightsUI?.state()}),
    afterPaymentHubRoute(route) {
      const params = new URLSearchParams(route.query);
      const tool = params.get("tool");
      if (route.view === "invoices" && tool === "legacy-account" && params.get("from") === "dispatch") {
        const id = params.get("customer") || "";
        if (/^[A-Za-z0-9_-]{1,100}$/.test(id)) return invoiceUI?.openBillingAccount(id, () => { closeSheet(); history.back(); });
      }
      if (!tool) return invoiceUI?.afterRoute?.(route);
    },
    openRoastPlan: () => { pendingRoastPlan = true; },
    searchInvoices: query => invoiceUI?.search(query),
    searchBillingAccounts: query => invoiceUI?.accountsSearch(query),
    invoicingChange: (...args) => invoiceUI?.workspaceChange(...args),
    submitInvoiceClose: form => invoiceUI?.submitClose(form),
    async act(name, id, el) {
      if (name === "wh-billing-account") { await invoiceUI?.openBillingAccount(id, closeSheet, undefined, { opener: el }); return; }
      if (name === "wh-royal-mail-credentials") { await openRoyalMailCredentials(id); return; }
      if (name === "wh-royal-mail-toggle" || name === "wh-royal-mail-reload") { await changeRoyalMailSettings(name === "wh-royal-mail-reload"); return; }
      if (name.startsWith("wh-bike-")) { await bikeCourierUI?.act(name, el); return; }
      if (name.startsWith("wh-invoice-")) { await invoiceUI?.act(name, id, el); return; }
      if (name.startsWith("wh-ins-")) { await insightsUI?.act(name, id); return; }
      if (name.startsWith("wh-tabs-")) { await tabsUI?.act(name, id, el); return; }
      if (name === "wh-standing-review") { if (!preparation || !packing) return; selectSection("orders"); query = id; status = "all"; orderQueue = ""; await reload(); editOrder(id); return; }
      if (name === "wh-method" && preparation.deliveryMethods.some(([key])=>key===id)) { deliveryMethod=id; orderPages=1; await reload(); $("#wDeliveryMethod")?.focus({preventScroll:true}); return; }
      if (name === "wh-review-queue") { $("#wStandingIssues")?.scrollIntoView({ block: "center" }); $("#wStandingIssues button")?.focus({ preventScroll: true }); return; }
      if (name === "wh-privacy") { setFiguresHidden(!figuresHidden()); return; }
      if (name === "wh-full-queue") { hideOrderPreview = !hideOrderPreview; drawOrderPreview(!hideOrderPreview); return; }
      if (name === "wh-dispatch-scope" && ["all","today","upcoming"].includes(id)) {
        dispatchScope = id; packingOrder = ""; orderPages = 1; await reload(); $("#wDispatchScope")?.focus({ preventScroll:true }); return;
      }
      if (name === "wh-sort") {
        sortChosen = true;
        orderSort = id === "dispatch" ? (orderSort === "dispatch" ? "dispatch-desc" : "dispatch") : id === "ordered" ? (orderSort === "ordered" ? "ordered-asc" : "ordered") : (orderSort === "bags" ? "bags-asc" : "bags");
        orderPages = 1; await reload(); $(`[data-act="wh-sort"][data-id="${id}"]`)?.focus({ preventScroll:true }); return;
      }
      if (name === "wh-pack" || name === "wh-exit-pack") {
        const next = name === "wh-pack" ? id : "";
        const changed = packingOrder !== next;
        packingOrder = next; drawOrderPreview(changed);
        ($("#wPackChecklist [data-pack-line]:enabled:not(:checked)") || $("#wPackChecklist [data-pack-next]:enabled") || $('[data-act="wh-pack"]'))?.focus({ preventScroll:true });
        return;
      }
      if (name === "wh-parcel-done") { await finishParcelPreparation(); return; }
      if (name === "wh-manual-handover") {
        if (previewOrder === id) await reviewManualDispatch(packingRow(id), () => focusOrderList(id), el);
        return;
      }
      if (name === "wh-preview-shipment") {
        const row = packingRow(id);
        if (row) await royalMailShipping(row, (latest, tracking) => editOrder(id, tracking ? { trackingUrl: tracking } : null, latest));
        return;
      }
      if (name === "wh-edit-preview") { editOrder(id); return; }
      if (name === "wh-order-emails") { await openOrderEmails(); return; }
      if (name === "wh-announcement") { await openAnnouncement(el); return; }
      if (name === "wh-print-shown" && data.orders.length && data.orders.length <= 200) { await printUI?.printOrders({ ids: data.orders.map(row => row.id), label: "Orders in this view" }); return; }
      if (name === "wh-print-one" && id) { await printUI?.printOrders({ ids: [id], label: "Order packing list" }); return; }
      if (name === "wh-print-new") { await printUI?.printOrders(printUI.scopes.New); return; }
      if (name === "wh-totals") { await printUI?.openTotals(picking ? [...picked] : []); return; }
      if (name === "wh-pick-start" || name === "wh-pick-done") { if (batch?.running) return; picking = name === "wh-pick-start"; picked.clear(); batch = null; await reload(); return; }
      if (name === "wh-batch" && id) { if (batch?.running) return; if (id === "Dispatched") { batch = { confirm: true }; refreshBatch(); $('[data-act="wh-batch-confirm"]')?.focus({ preventScroll: true }); } else await runBatch(id); return; }
      if (name === "wh-batch-confirm") { await runBatch("Dispatched"); return; }
      if (name === "wh-batch-cancel") { batch = null; refreshBatch(); return; }
      if (name === "wh-pick" && id) { picked.has(id) ? picked.delete(id) : picked.add(id); refreshPicks(); return; }
      if (name === "wh-pick-all") { for (const row of data.orders) picked.add(row.id); refreshPicks(); return; }
      if (name === "wh-print-picked" && picked.size) { await printUI?.printOrders({ ids: [...picked], label: `${picked.size} selected ${picked.size === 1 ? "order" : "orders"}` }); return; }
      if (name === "wh-import-customers") { if (window.SCCustomerImport) openCustomerImport(); return; }
      if (name === "wh-invite-customers") { await openInvites(); return; }
      if (name === "wh-tab" && selectSection(id)) await reload();
      if ((name === "wh-status" || name === "wh-status-select") && ["all", "open", ...data.statuses].includes(id)) {
        clearTimeout(timer);
        orderQueue = "";
        packingOrder = "";
        status = id;
        orderPages = 1;
        await reload();
        if (name === "wh-status-select" && document.activeElement === document.body) $("#wOrderStatus")?.focus({ preventScroll:true });
      }
      if (name === "wh-approval" && ["all", "pending"].includes(id)) { clearTimeout(timer); approval = id; customerPages = 1; await reload(); }
      if (name === "wh-pending") { selectSection("customers", { pending: true }); await reload(); }
      if (name === "wh-clear") { clearTimeout(timer); query = ""; orderQueue = ""; status = approval = dispatchScope = deliveryMethod = "all"; orderPages = customerPages = 1; await reload(); $("#wq")?.focus({ preventScroll: true }); }
      if (name === "wh-more" && id === tab && data.nextCursor && !loadingMore) {
        loadingMore = true;
        const button = $(".w-more button");
        if (button) {
          if (id === "orders") button.setAttribute("aria-disabled", "true");
          else button.disabled = true;
          button.setAttribute("aria-busy", "true");
        }
        try {
          if (id === "orders") await loadMoreOrders(button);
          else if (id === "customers") { customerPages++; await reload(); }
        } finally {
          loadingMore = false;
          if (button?.isConnected) { button.disabled = false; button.removeAttribute("aria-disabled"); button.removeAttribute("aria-busy"); }
        }
      }
      if (name === "wh-next") await advanceOrder(id);
      if (name === "wh-refresh-orders") { orderErrors.delete(id); await reload(); (document.querySelector(`[data-act="wh-next"][data-id="${id}"]`) || document.querySelector(`[data-act="wh-order"][data-id="${id}"]`))?.focus({ preventScroll: true }); }
      if (name === "wh-order") {
        if (!wideOrders.matches || hideOrderPreview) editOrder(id);
        else {
          const changed = previewOrder !== id;
          if (changed) packingOrder = "";
          previewOrder = id; drawOrderPreview(changed);
        }
      }
      if (name === "wh-customer") editCustomer(id);
      if (name === "wh-coffee") editCoffee(id);
    },
    search(value) {
      query = value; packingOrder = ""; orderPages = customerPages = 1; clearTimeout(timer);
      timer = setTimeout(async () => { await reload(); const input = $("#wq"); if (input) { input.focus(); input.setSelectionRange(query.length, query.length); } }, 250);
    },
  };
};
