// QuickBooks receipts use their own company-scoped register and versioned review actions.
window.PaymentHubReceipts = function ({ api, html, raw, svg, put, show, title, footer, field, busy, closeSheet, reload, toast, date, checked, ui, reviewReceiptMatch, openSandboxMappings }) {
  const root = "/api/admin/wholesale/quickbooks/receipts";
  const internalLabel = "Internal shop";
  const filters = [["all", "All"], ["reserved", "Reserved"], ["available", "Available"], ["applied", "Applied"], ["review", "In review"], ["internal", internalLabel]];
  const labels = { reserved: ["Reserved", "acc"], available: ["Available", "ok"], applied: ["Applied", "ok"], review: ["In review", "warn"], void: ["Voided", "bad"], voided: ["Voided", "bad"], deleted: ["Deleted", "bad"] };
  const effects = { cash: "Cash receipt", credit: "Credit application", noncash: "Non-cash allocation", reversal: "Reversal", unknown: "Unclassified transaction" };
  const relatedTypes = { Invoice: "Invoice", CreditMemo: "Credit note", RefundReceipt: "Cash refund", JournalEntry: "Journal entry", Payment: "Payment", Reversal: "Reversal" };
  const amount = (pence, currency = "GBP") => pence == null ? "Unconfirmed" : new Intl.NumberFormat("en-GB", { style: "currency", currency: /^[A-Z]{3}$/.test(currency) ? currency : "GBP" }).format(pence / 100);
  const name = receipt => (!receipt.internalShop && receipt.accountName) || receipt.customerName || "Customer unverified";
  const reference = receipt => receipt.reference || `Payment ${receipt.paymentId}`;
  const currency = (receipt, company) => receipt.currency || company?.currency || "GBP";
  const scoped = company => ({ env: company?.environment, realmId: company?.realmId });
  const registerScope = values => ({ ...scoped(values), accountId: values?.accountId, orderId: values?.orderId, from: values?.from, to: values?.to });
  const availableFilters = new Set(filters.map(([id]) => id));
  let filter = "all", selectedId = "", companyScope = {}, model = null, opening = 0;
  let register, loadingMore;

  function invalidateRegister() {
    register = null;
    loadingMore?.abort();
    loadingMore = null;
    opening++;
  }

  function url(suffix = "", params = {}) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
    return root + suffix + (query.size ? `?${query}` : "");
  }
  const resource = (id, suffix = "") => `/${encodeURIComponent(id)}${suffix}`;
  const internalException = receipt => receipt.internalShop && ["review", "void", "voided", "deleted"].includes(receipt.status);
  const status = receipt => receipt.internalShop && !internalException(receipt) ? [internalLabel, "mut"] : labels[receipt.status] || ["In review", "warn"];

  const syncLabels = {
    requesting: ["Requesting receipt sync…", "refresh"],
    running: ["Receipt sync is in progress.", "refresh"],
    queued: ["Receipt sync is waiting for the next batch.", "clock"],
    waiting: ["Waiting for the first receipt check.", "clock"],
    retry: ["Receipt sync is waiting to retry.", "clock"],
    idle: ["Receipt sync is up to date.", "ok"],
    stale: ["Coverage needs refreshing. Receipt evidence stays visible for review.", "warn"],
    attention: ["QuickBooks receipt sync needs attention. Showing the last confirmed records.", "warn"],
    offline: ["Connect QuickBooks to check for receipts.", "warn"],
    unavailable: ["Receipt sync status is temporarily unavailable.", "warn"],
    changed: ["The QuickBooks company changed. Reopen the receipt register.", "warn"],
    failed: ["The receipt sync could not be requested. Try again.", "warn"],
  };
  const syncBusy = activity => activity === "running" || activity === "requesting";
  const coverageActions = new WeakMap();
  function syncActivity({ company, sync } = {}) {
    if (company?.status !== "connected") return "offline";
    if (sync?.activity === "idle" && sync.stale) return "stale";
    if (Object.hasOwn(syncLabels, sync?.activity)) return sync.activity;
    if (sync?.lastError) return "attention";
    if (sync?.stale) return "stale";
    return sync?.pending || !sync?.lastSuccessAt ? "waiting" : "idle";
  }
  function coverageConfirmed(data) {
    const { company, sync } = data;
    return company?.status === "connected" && sync?.coveredThrough && sync.historyComplete !== false && !sync.stale && !sync.pending && !sync.lastError && syncActivity(data) !== "attention";
  }
  function coverageHistory(sync) {
    const period = sync?.coveredFrom && sync?.coveredThrough ? `Coverage ${date(String(sync.coveredFrom).slice(0, 10))} to ${date(String(sync.coveredThrough).slice(0, 10))} · ` : "";
    return period + (sync?.lastSuccessAt ? `Last successful sync ${checked(sync.lastSuccessAt)}` : "No successful receipt sync yet.");
  }
  function syncProgress(sync) {
    if (sync?.historyComplete !== false) return "";
    let recent = "";
    if (sync.recentFrom) {
      const from = date(sync.recentFrom);
      recent = `Checking receipts dated ${from} onward first.`;
      if (sync.recentComplete) {
        recent = `Checked ${ui.countLabel(sync.recentVerified, "receipt")} returned by the recent scan for dates from ${from} onward.`;
      } else if (Number.isSafeInteger(sync.recentTotal)) {
        recent = `Checked ${sync.recentVerified} of ${sync.recentTotal} receipts returned by the recent scan for dates from ${from} onward.`;
      }
    }
    let history = "Full receipt history is still unconfirmed.";
    if (Number.isSafeInteger(sync.historyTotal) && sync.historyVerified < sync.historyTotal) {
      history = `Full history check incomplete. ${sync.historyVerified} of ${sync.historyTotal} receipts checked.`;
    }
    return [recent, history].filter(Boolean).join(" ");
  }
  function syncStatusContent(activity) {
    const [label, icon] = syncLabels[activity];
    return html`${svg(icon)}<span>${label}</span>`;
  }
  function coverage(data, allowSync = true) {
    const { company, sync } = data || {};
    const activity = syncActivity(data || {}), connected = activity !== "offline";
    const environment = company?.environment === "sandbox" ? "Sandbox" : "Live";
    const progress = connected ? syncProgress(sync) : "";
    return html`<div class="ph-coverage" data-sync-environment="${company?.environment}" data-sync-realm="${company?.realmId}" data-sync-live="${String(Boolean(sync?.activity))}" data-sync-success="${sync?.lastSuccessAt || 0}" data-sync-recent-verified="${sync?.recentVerified || 0}">
      <div class="ph-coverage-copy"><strong>${company?.name || "QuickBooks Online"}${company?.environment ? ` · ${environment}` : ""}</strong>
        <p class="hint" data-sync-history>${coverageHistory(sync)}</p>
        <p class="hint" data-sync-progress ${progress ? "" : raw("hidden")}>${progress}</p>
        <p class="hint ph-sync-status" data-sync-activity="${activity}" role="status">${syncStatusContent(activity)}</p>
      </div>
      <div class="ph-coverage-controls" ${!allowSync && connected ? raw("hidden") : ""}>
        ${allowSync ? html`<button class="btn soft sm" type="button" data-act="wh-invoice-payment-sync" aria-disabled="${String(syncBusy(activity))}" ${connected ? "" : raw("hidden")}>Check for receipts</button>
          <button class="btn soft sm" type="button" data-act="wh-invoice-payment-refresh" hidden>Show updated receipts</button>` : ""}
        <a class="btn soft sm" href="#settings/quickbooks" data-sync-settings ${connected ? raw("hidden") : ""}>QuickBooks settings</a>
      </div>
    </div>`;
  }

  function mountCoverage(host) {
    const card = host.querySelector(".ph-coverage[data-sync-realm]");
    if (!card?.dataset.syncRealm) return;
    const status = card.querySelector("[data-sync-activity]"), history = card.querySelector("[data-sync-history]");
    const progress = card.querySelector("[data-sync-progress]");
    const button = card.querySelector('[data-act="wh-invoice-payment-sync"]'), settings = card.querySelector("[data-sync-settings]");
    const updated = card.querySelector('[data-act="wh-invoice-payment-refresh"]');
    const lastRenderedSuccess = Number(card.dataset.syncSuccess);
    const summaryNode = host.querySelector("[data-receipt-summary]");
    const renderedPage = model, internalOnly = filter === "internal";
    let summaryConfirmed = Boolean(summaryNode && renderedPage && coverageConfirmed(renderedPage));
    const path = url("/sync", { env: card.dataset.syncEnvironment, realmId: card.dataset.syncRealm });
    const controller = new AbortController(), { signal } = controller;
    let timer, revision = 0, requesting = false, pollSupported = card.dataset.syncLive === "true";
    const active = () => card.isConnected && !signal.aborted;

    function markSummaryUnconfirmed() {
      if (!summaryConfirmed) return;
      summaryConfirmed = false;
      put(summaryNode, receiptStats(renderedPage, internalOnly, false));
    }
    function showActivity(activity) {
      if (status.dataset.syncActivity === activity) return;
      status.dataset.syncActivity = activity;
      put(status, syncStatusContent(activity));
      const offline = activity === "offline" || activity === "changed";
      if (button) {
        button.hidden = offline;
        button.setAttribute("aria-disabled", String(syncBusy(activity)));
      }
      if (updated && offline) updated.hidden = true;
      settings.hidden = !offline;
      settings.parentElement.hidden = !button && !offline;
    }
    function schedule() {
      clearTimeout(timer);
      if (!active() || !pollSupported || document.hidden || requesting) return;
      const activity = status.dataset.syncActivity;
      timer = setTimeout(refreshStatus, activity === "running" ? 2500 : activity === "queued" ? 8000 : 30000);
    }
    async function refreshStatus(afterRequest = false) {
      if (!active() || requesting) return;
      const started = ++revision;
      try {
        const data = await api("GET", path, undefined, signal);
        if (!active() || started !== revision) return;
        pollSupported = Boolean(data.sync?.activity);
        if (!pollSupported && afterRequest) { await refreshLegacyRegister(); return; }
        const confirmed = coverageHistory(data.sync);
        if (history.textContent !== confirmed) history.textContent = confirmed;
        const progressText = data.company?.status === "connected" ? syncProgress(data.sync) : "";
        if (progress.textContent !== progressText) progress.textContent = progressText;
        progress.hidden = !progressText;
        if (updated) updated.hidden = data.company?.status !== "connected" || !(
          data.sync?.lastSuccessAt > lastRenderedSuccess || data.sync?.recentVerified > Number(card.dataset.syncRecentVerified));
        if (!coverageConfirmed(data) || data.sync.lastSuccessAt > lastRenderedSuccess) markSummaryUnconfirmed();
        showActivity(syncActivity(data));
      } catch (error) {
        if (!active() || started !== revision) return;
        if (error.status === 404 || error.status === 409) pollSupported = false;
        if (error.status === 404 && afterRequest) { await refreshLegacyRegister(); return; }
        markSummaryUnconfirmed();
        showActivity(error.status === 409 ? "changed" : "unavailable");
      } finally {
        if (started === revision) schedule();
      }
    }
    function refreshLegacyRegister() {
      toast("Receipt sync requested.");
      return reload();
    }
    async function requestSync() {
      if (!active() || !button || requesting || button.hidden || syncBusy(status.dataset.syncActivity)) return;
      requesting = true;
      revision++;
      clearTimeout(timer);
      showActivity("requesting");
      let error;
      try { await api("POST", path, {}, signal); }
      catch (problem) { error = problem; }
      finally { requesting = false; }
      if (!active()) return;
      if (error) {
        if (error.status === 409) pollSupported = false;
        showActivity(error.status === 409 ? "changed" : "failed");
        schedule();
      } else if (pollSupported) {
        await refreshStatus(true);
      } else {
        await refreshLegacyRegister();
      }
    }
    coverageActions.set(card, { requestSync, summaryConfirmed: () => summaryConfirmed });
    document.addEventListener("visibilitychange", () => {
      clearTimeout(timer);
      if (pollSupported && !document.hidden) void refreshStatus();
    }, { signal });
    schedule();
    return () => {
      controller.abort();
      clearTimeout(timer);
      coverageActions.delete(card);
    };
  }

  function receiptStats(page, internalOnly, covered = coverageConfirmed(page)) {
    const summary = page.summary || {};
    const creditConfirmed = covered && summary.reviewCount === 0;
    const summaryAmount = (pence, confirmed) => !page.company?.realmId ? "Unavailable"
      : Number.isSafeInteger(pence) && (pence > 0 || confirmed) ? amount(pence, page.company.currency) : "Unconfirmed";
    const evidenceNote = (pence, confirmed, note) => confirmed ? note : pence > 0 ? "Checked receipts only" : "Receipt evidence incomplete";
    const stats = [[internalOnly ? "Confirmed receipts" : "Confirmed external receipts", summaryAmount(summary.receivedPence, covered),
      evidenceNote(summary.receivedPence, covered, "Within sync coverage")]];
    if (!internalOnly) {
      stats.push(["Reserved", summaryAmount(summary.reservedPence, creditConfirmed), evidenceNote(summary.reservedPence, creditConfirmed, "Against specific orders")],
        ["Available credit", summaryAmount(summary.availablePence, creditConfirmed), evidenceNote(summary.availablePence, creditConfirmed, "On verified accounts")]);
      if (summary.heldPence > 0) stats.push(["Held for review", summaryAmount(summary.heldPence, true), "Against specific orders"]);
    }
    return ui.stats(stats);
  }

  async function review(read, q) {
    try { return await read(url("", { status: "review", q })); }
    catch { return null; }
  }

  async function search(read, q) {
    try { return await read(url("", { q })); } catch { return null; }
  }

  function row(receipt, company, businessFirst = false) {
    const [label, tone] = status(receipt);
    return ui.row({ name: businessFirst ? name(receipt) : reference(receipt),
      detail: [businessFirst ? reference(receipt) : name(receipt), receipt.transactionDate && date(receipt.transactionDate)].filter(Boolean).join(" · "),
      amount: amount(receipt.totalPence, currency(receipt, company)), status: label, tone, icon: "db",
      classification: [internalException(receipt) ? internalLabel : "", receipt.needsReview && receipt.status !== "review" ? "In review" : ""].filter(Boolean).join(" · "),
      action: businessFirst ? "today-payment" : "payment-select", id: receipt.paymentId });
  }

  function registerReceiptDetail(data) {
    const { accountId, orderId, from, to, q } = model.exportFilter;
    return receiptDetail(data, undefined, { accountId, orderId, from, to, q, queue: filter === "all" ? "" : filter });
  }

  function receiptDetail(data, back = "Back to payments", register = {}) {
    const { receipt, company } = data, ccy = currency(receipt, company);
    const [label, tone] = status(receipt);
    const internalShop = receipt.internalShop;
    const tags = html`<span class="ph-receipt-statuses">${ui.tag(label, tone)}
      ${internalException(receipt) ? ui.tag(internalLabel) : ""}
      ${receipt.needsReview && receipt.status !== "review" ? ui.tag("In review", "warn") : ""}</span>`;
    const reservations = receipt.reservations || [];
    const needsCheck = entry => entry.canReconcile && ["review", "uncertain", "reserved"].includes(entry.status);
    const invoiceHref = invoiceId => ui.link("invoices", { invoice: invoiceId });
    const orderHref = orderId => ui.link("today", { order: orderId });
    const allocations = receipt.allocations || [];
    const canReserve = !internalShop && receipt.accountId && receipt.availablePence > 0 && receipt.effect === "cash";
    const reservationAction = entry => !internalShop && entry.canApply && !data.sync?.stale
      ? ui.action("Apply payment", "payment-apply", entry.id, true)
      : needsCheck(entry) ? ui.action("Check QuickBooks", "payment-reconcile", entry.id, true) : "";
    const unknownOwner = !internalShop && !receipt.accountId && receipt.customerId && /^Verify which wholesale business owns/.test(receipt.reason || "");
    let bestAction;
    if (canReserve) bestAction = ["Reserve for order", "reserve"];
    else if (receipt.status === "review" && !reservations.some(needsCheck)) {
      if (unknownOwner) bestAction = ["Review match", "review"];
      else if (company?.status === "connected") bestAction = ["Check QuickBooks", "refresh-original"];
      else if (!internalShop) bestAction = ["Review evidence", "review"];
    }
    const privateText = ui.privateValue;
    const orderLinks = (ids) => ids.map(id => html`<a href="${orderHref(id)}">${privateText(id)}</a>`);
    const allocationLink = entry => {
      const label = privateText(entry.invoiceNumber || `Invoice ${entry.invoiceId}`);
      if (company.environment === "sandbox") {
        const href = ui.link("payments", { ...register, payment: receipt.paymentId, ...scoped(company), exportId: entry.exportId, remoteId: entry.id });
        return html`<a href="${href}">${label} · QuickBooks Sandbox</a>`;
      }
      return html`<a href="${invoiceHref(entry.invoiceId)}">${label}</a>`;
    };
    const adjustment = entry => html`<details class="ph-related-record"><summary><span>${relatedTypes[entry.type] || "Related transaction"} ${privateText(entry.invoiceNumber || entry.id)}</span>${entry.amountPence !== null && entry.amountPence !== undefined ? privateText(amount(entry.amountPence, ccy)) : ""}</summary>
      <div class="ph-related-evidence">${ui.keyValues([["QuickBooks reference", privateText(entry.id)], ["Transaction type", relatedTypes[entry.type] || entry.type], ...(entry.status ? [["Status", entry.status]] : [])])}${entry.orderIds?.length ? html`<div class="ph-record-links">${orderLinks(entry.orderIds)}</div>` : ""}</div>
    </details>`;
    const balances = [["Received", amount(receipt.totalPence, ccy)]];
    if (internalShop) balances.push(["Unapplied in QuickBooks", amount(receipt.unappliedPence, ccy)]);
    else balances.push([(receipt.needsReview || receipt.status === "review") && receipt.reservedPence > 0 ? "Held for review" : "Reserved for orders", amount(receipt.reservedPence, ccy)],
      ["Available credit", receipt.status === "review" && !receipt.availablePence ? "Unconfirmed" : amount(receipt.availablePence, ccy)]);
    return ui.detail({ title: reference(receipt), subtitle: name(receipt), status: tags, back,
      body: html`${ui.balances(balances)}
      ${receipt.reason ? html`<p class="wi-workflow-note ph-warning">${receipt.reason}</p>` : ""}
      ${ui.keyValues([["Company", company?.name || company?.realmId || "Unavailable"], ["Currency", ccy], ["Accounting effect", effects[receipt.effect] || "Unclassified transaction"],
        ["Received", receipt.transactionDate ? date(receipt.transactionDate) : "Unavailable"], ["Recorded customer", privateText(receipt.customerName || receipt.customerId || "Unverified")],
        ...(!internalShop && receipt.accountId ? [["Wholesale account", html`<a href="${ui.accountLink(receipt.accountId)}">${privateText(receipt.accountName || receipt.accountId)}</a>`]] : []),
        ...(!internalShop ? [["Unapplied in QuickBooks", privateText(amount(receipt.unappliedPence, ccy))]] : []),
        ["Last checked", checked(receipt.observedAt)],
        ...(receipt.providerUpdatedAt ? [["Updated in QuickBooks", checked(receipt.providerUpdatedAt)]] : [])])}
      ${reservations.length ? html`<section class="ph-related"><h4>Order reservations</h4>${reservations.map(entry => html`<div class="ph-related-line"><div>
        <a href="${orderHref(entry.orderId)}">${privateText(entry.orderReference || entry.orderId)}</a>
        ${entry.invoiceId ? html`<a href="${invoiceHref(entry.invoiceId)}">${privateText(entry.invoiceNumber || `Invoice ${entry.invoiceId}`)}</a>` : ""}
        <span class="hint">${entry.reason || ({ active: "Reserved", applied: "Applied", released: "Released", review: "In review" }[entry.status] || entry.status)}</span>
      </div><div class="ph-reservation-amount">${entry.amountPence > 0 ? html`<strong>${privateText(amount(entry.amountPence, ccy))} reserved</strong>` : ""}
        ${entry.appliedPence > 0 ? html`<strong>${privateText(amount(entry.appliedPence, ccy))} applied</strong>` : ""}
        ${!entry.amountPence && !entry.appliedPence && entry.requestedPence > 0 ? html`<strong>${privateText(amount(entry.requestedPence, ccy))} originally reserved</strong>` : ""}
      </div><div class="ph-reservation-actions">${reservationAction(entry)}${["reserved", "review"].includes(entry.status) ? ui.action("Release reservation", "payment-release", entry.id) : ""}</div></div>`)}</section>` : ""}
      ${allocations.length ? html`<section class="ph-related"><h4>QuickBooks allocations</h4>${allocations.map(entry => entry.invoiceId && (company.environment === "production" || entry.exportId) ? html`<div class="ph-related-line"><div>
        ${allocationLink(entry)}${entry.orderIds?.length ? orderLinks(entry.orderIds) : ""}${entry.reversed ? ui.tag("Reversed", "bad") : ""}
      </div>${entry.amountPence == null ? "" : html`<strong>${privateText(amount(entry.amountPence, ccy))}</strong>`}</div>` : adjustment(entry))}</section>` : ""}`,
      actions: bestAction ? ui.action(bestAction[0], `payment-${bestAction[1]}`, "", true) : "" });
  }

  async function view(read, q, detailOpen) {
    invalidateRegister();
    const pageFilter = filter, paymentId = selectedId, token = opening;
    const internalOnly = pageFilter === "internal";
    const requestFilters = { status: pageFilter === "all" || internalOnly ? "" : pageFilter, scope: internalOnly ? "internal" : "", q };
    let page;
    try {
      page = await read(url("", { ...companyScope, ...requestFilters }));
      if ((companyScope.env && companyScope.env !== page.company?.environment) || (companyScope.realmId && companyScope.realmId !== page.company?.realmId)) throw new Error("The QuickBooks company changed. Reopen the receipt register.");
    } catch (error) {
      if (token !== opening) return html``;
      model = null;
      return html`${ui.heading("Payments", "QuickBooks receipt register")}${ui.panel("Payment register", ui.note(error.message || "The payment register is unavailable."),
        companyScope.realmId ? html`<a class="btn sm soft" href="${ui.link("payments")}">Open current company</a>` : ui.action("Try again", "payment-refresh"))}`;
    }

    const selected = paymentId || page.receipts?.[0]?.paymentId;
    let detail = null, detailError = "";
    const [response, readiness, capabilities] = await Promise.all([
      selected ? read(url(resource(selected), scoped(page.company))).catch(error => { detailError = error.message || "The receipt is unavailable."; return null; }) : null,
      page.company?.environment === "production" && page.company?.status === "connected" ? read(url("/application-readiness", scoped(page.company))).catch(() => null) : null,
      page.company?.status === "connected" ? read(url("/capabilities", scoped(page.company))).catch(() => null) : null,
    ]);
    detail = response;
    if (token !== opening) return html``;
    selectedId = selected || "";
    model = { ...page, detail, readiness, capabilities, exportFilter: { ...companyScope, ...scoped(page.company), ...requestFilters } };
    register = model;
    const covered = coverageConfirmed(page);
    let empty = "Connect QuickBooks to load the receipt register.";
    if (page.company?.realmId) {
      if (q || pageFilter !== "all") empty = page.sync?.historyComplete === false ? "No matching receipts loaded yet." : "No matching receipts.";
      else empty = covered ? "No receipts in the confirmed sync period." : "Receipt coverage is unconfirmed. Check for receipts.";
    }
    return html`${ui.heading("Payments", "QuickBooks receipt register", page.company?.realmId ? ui.action("Export receipts", "payment-export") : "")}
      ${ui.panel("Receipt sync", coverage(page))}
      <div data-receipt-summary>${receiptStats(page, internalOnly, covered)}</div>
      ${ui.register(ui.panel("Payment register", html`${ui.filters(filters, pageFilter, "payment-filter", "Receipt queues")}
        <div class="iw-list" data-receipt-list>${page.receipts?.length ? page.receipts.map(receipt => row(receipt, page.company)) : ui.note(empty)}</div>
        <p class="hint iw-note" data-receipt-page-status role="status" hidden></p>
        ${page.nextCursor ? html`<div class="w-more">${ui.action("Load more receipts", "payment-more")}</div>` : ""}`,
        html`<span data-receipt-count>${Number.isSafeInteger(page.count) ? ui.tag(ui.countLabel(page.count, "receipt")) : ""}</span>`),
        detail ? registerReceiptDetail(detail) : detailError ? ui.detail({ title: "Payment receipt", back: "Back to payments", body: ui.note(detailError) }) : ui.panel("Payment receipt", ui.note("Select a receipt to see its details.")), detailOpen)}
      ${receiptSettings(page.company, capabilities, readiness)}`;
  }

  async function appendPage(trigger) {
    const current = register, cursor = current?.nextCursor;
    const host = trigger?.closest(".ph-register-queue");
    if (!cursor || loadingMore || !host?.isConnected) return;
    const list = host.querySelector("[data-receipt-list]");
    const count = host.querySelector("[data-receipt-count]");
    const notice = host.querySelector("[data-receipt-page-status]");
    const workspace = host.closest(".iw-workspace");
    const route = location.hash, keyboard = trigger.matches(":focus-visible");
    const controller = loadingMore = new AbortController();
    const active = () => register === current && trigger.isConnected && location.hash === route;
    const message = text => {
      notice.hidden = !text;
      notice.textContent = text;
    };
    trigger.setAttribute("aria-disabled", "true");
    list.setAttribute("aria-busy", "true");
    message("");
    try {
      const next = await api("GET", url("", { ...current.exportFilter, cursor }), undefined, controller.signal);
      if (!active()) return;
      if (next.company?.environment !== current.company?.environment || next.company?.realmId !== current.company?.realmId) {
        throw new Error("The QuickBooks company changed. Reopen the receipt register.");
      }
      const seen = new Set(current.receipts.map(receipt => receipt.paymentId));
      const added = next.receipts.filter(receipt => {
        if (seen.has(receipt.paymentId)) return false;
        seen.add(receipt.paymentId);
        return true;
      });
      const template = document.createElement("template");
      put(template, html`${added.map(receipt => row(receipt, current.company))}`);
      const first = template.content.firstElementChild;
      list.append(template.content);
      Object.assign(current, { receipts: current.receipts.concat(added), summary: next.summary, count: next.count,
        nextCursor: next.nextCursor, accountEvidence: next.accountEvidence });
      put(count, Number.isSafeInteger(next.count) ? ui.tag(ui.countLabel(next.count, "receipt")) : html``);
      const summary = workspace.querySelector("[data-receipt-summary]");
      const action = coverageActions.get(workspace.querySelector(".ph-coverage"));
      if (summary) put(summary, receiptStats(current, filter === "internal",
        (action?.summaryConfirmed() ?? coverageConfirmed(current)) && coverageConfirmed(next)));
      if (document.activeElement === trigger && (keyboard || !next.nextCursor)) {
        const target = first || (!next.nextCursor && list.lastElementChild);
        target?.focus({ preventScroll: true });
      }
      if (!next.nextCursor) trigger.parentElement.remove();
    } catch (error) {
      if (active()) message(error.message || "Could not load more receipts. Try again.");
    } finally {
      if (loadingMore === controller) loadingMore = null;
      if (active()) trigger.removeAttribute("aria-disabled");
      if (register === current) list.removeAttribute("aria-busy");
    }
  }

  function confirmation(action, id, data, refresh) {
    const { receipt, company } = data;
    const reservation = receipt.reservations?.find(entry => String(entry.id) === id);
    const text = {
      reserve: ["Reserve for order", "Enter the exact order reference or ID. The reservation uses the verified QuickBooks customer and the remaining eligible order amount.", "Reserve payment"],
      release: ["Release reservation", receipt.internalShop ? "Release this order reservation. The original receipt stays in QuickBooks." : "The reserved amount returns to available credit on this verified account.", "Release reservation"],
      reconcile: ["Check QuickBooks", "Refresh this receipt and check whether QuickBooks applied, changed or voided the reservation.", "Check QuickBooks"],
      "refresh-original": ["Check QuickBooks", "Check the original receipt in the selected QuickBooks company.", "Check QuickBooks"],
      apply: ["Apply existing payment", "Apply the reserved amount from this QuickBooks receipt to the verified invoice covering its order.", "Apply payment"],
      review: ["Review payment match", receipt.reason || "Check the company, customer and exact order reference before recording a match.", ""],
    }[action];
    const back = () => closeSheet();
    const ownerMatch = action === "review" && !receipt.accountId && receipt.customerId && company?.status === "connected";
    const reopen = () => confirmation(action, id, data, refresh);
    const closeAfterMatch = async () => { toast("QuickBooks customer link confirmed."); closeSheet(); await refresh(); };
    const initialOrderReference = document.documentElement.hasAttribute("data-hide-figures") ? "" : receipt.reference || "";
    const form = show(html`<form class="wi-sheet wi-workflow w-sensitive" id="phReceiptReview">${title(text[0])}
      <div class="wi-body">${ui.keyValues([["Company", company?.name || company?.realmId || "Unavailable"], ["Customer", ui.privateValue(name(receipt))],
        ["Receipt", ui.privateValue(reference(receipt))], ["Amount", ui.privateValue(amount(reservation?.amountPence ?? receipt.unappliedPence, currency(receipt, company)))],
        ...(reservation ? [["Order", ui.privateValue(reservation.orderReference || reservation.orderId)]] : []),
        ...(reservation?.invoiceId ? [["Invoice", ui.privateValue(reservation.invoiceNumber || reservation.invoiceId)]] : [])])}
        <p class="hint">${text[1]}</p>
        ${ownerMatch ? html`<button type="button" class="btn soft sm" data-sheet="ph-review-owner">${company.environment === "production" ? "Confirm customer match" : "Review Sandbox mappings"}</button>`
          : action === "review" ? html`<a class="btn soft sm" href="#settings/quickbooks">QuickBooks settings</a>` : ""}
        ${action === "reconcile" && !data.applyEnabled && reservation?.invoiceId ? html`<p class="hint">Apply the original receipt in QuickBooks, then recheck the allocation here.</p>` : ""}
        ${action === "reserve" ? field("Order reference or ID", html`<input name="orderId" maxlength="80" required autocomplete="off" value="${initialOrderReference}">`) : ""}
      </div>${footer(text[2], "Back")}</form>`, async (event, _element, form) => {
      if (event === "ph-review-owner" && ownerMatch) {
        await busy(form, () => company.environment === "production" ? reviewReceiptMatch(data, reopen, closeAfterMatch) : openSandboxMappings(reopen));
        return;
      }
      if (event !== "submit" || !text[2]) return;
      await busy(form, async () => {
        const payload = { version: receipt.version };
        if (action === "reserve") payload.orderId = form.elements.orderId.value.trim();
        else if (reservation) Object.assign(payload, { reservationId: reservation.id, reservationVersion: reservation.version });
        let result;
        try {
          result = await api("POST", url(resource(receipt.paymentId, action === "refresh-original" ? "/refresh" : `/${action}`), scoped(company)), payload);
        } catch (problem) {
          if (action === "refresh-original" && form.isConnected) {
            closeSheet();
            await refresh();
          }
          throw problem;
        }
        const outcome = result.status || result.reservation?.status;
        const message = action === "reserve" ? "Payment reserved." : action === "release" ? "Reservation released."
          : action === "reconcile" && result.reason ? result.reason
          : outcome === "applied" ? "QuickBooks confirmed the application."
          : action === "reconcile" && result.reservation?.appliedPence > reservation?.appliedPence ? "QuickBooks confirmed a new allocation."
          : "Receipt checked. Review the current QuickBooks status.";
        toast(message);
        closeSheet();
        await refresh();
      });
    }, back);
    const orderInput = form.elements.orderId;
    if (orderInput?.defaultValue) {
      const observer = new MutationObserver(() => {
        if (!form.isConnected) observer.disconnect();
        else if (document.documentElement.hasAttribute("data-hide-figures")) {
          orderInput.value = orderInput.defaultValue = "";
          observer.disconnect();
        }
      });
      observer.observe(document.documentElement, { attributeFilter: ["data-hide-figures"] });
      observer.observe(form.parentElement, { childList: true });
      orderInput.addEventListener("input", () => observer.disconnect(), { once: true });
    }
  }

  function exportRegister(current) {
    const { company, exportFilter, count } = current;
    const month = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", timeZone: "Europe/London" }).format(new Date());
    const end = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
    const from = exportFilter.from || (count > 5000 ? `${month}-01` : "");
    const to = exportFilter.to || (count > 5000 ? end : "");
    const back = () => closeSheet();
    show(html`<form class="wi-sheet wi-workflow w-sensitive">${title("Export receipts", company.name || company.realmId)}
      <div class="wi-body wi-section"><p class="hint">Choose dates for up to 5,000 receipts in this register.</p>
        ${field("From", html`<input type="date" name="from" value="${from}">`)}
        ${field("To", html`<input type="date" name="to" value="${to}">`)}
      </div>${footer("Download CSV", "Back")}</form>`, async (event, _element, form) => {
      if (event !== "submit") return;
      await busy(form, async () => {
        const from = form.elements.from.value, to = form.elements.to.value;
        if (from && to && from > to) throw new Error("Choose an end date on or after the start date.");
        const response = await fetch(url("/export.csv", { ...exportFilter, from, to }));
        if (!response.ok) {
          const error = await response.json().catch(() => ({}));
          throw new Error(error.message || "The receipt register could not be exported.");
        }
        const file = URL.createObjectURL(await response.blob());
        const link = Object.assign(document.createElement("a"), { href: file, download: "payment-receipts.csv" });
        link.click();
        setTimeout(() => URL.revokeObjectURL(file), 1500);
        closeSheet();
      });
    }, back);
  }

  function receiptSettings(company, capabilities, readiness) {
    if (!company) return "";
    const activity = capabilities ? (capabilities.autoReserve ? "Auto-reserve on" : "Auto-reserve off") : "";
    const pilot = company?.environment === "sandbox" ? (capabilities?.sandboxApply ? "Sandbox pilot on" : "Sandbox pilot off")
      : readiness?.enabled ? "Live application on" : "Live application off";
    return html`<details class="glass group iw-panel ph-receipt-settings" data-preserve-open="ph-receipt-settings">
      <summary><strong>Receipt controls</strong><span class="hint">${[activity, pilot].filter(Boolean).join(" · ")}</span></summary>
      <div class="iw-panel-body">
        <div class="ph-control-row"><div><h4>Receipt company</h4><p class="hint">${company.name || "QuickBooks Online"} · ${company.environment === "sandbox" ? "Sandbox" : "Live"}</p></div>
          <a class="btn soft sm" href="${ui.link("payments", { env: company.environment === "sandbox" ? "production" : "sandbox" })}">View ${company.environment === "sandbox" ? "Live" : "Sandbox"} receipts</a>
        </div>
        ${capabilities ? html`<div class="ph-control-row"><div><h4>${company.environment === "sandbox" ? "Reservations and Sandbox pilot" : "Automatic reservations"}</h4><p class="hint">Review the controls for this company.</p></div>${ui.action("Review receipt controls", "payment-capabilities")}</div>` : ""}
        ${readiness ? html`<div class="ph-control-row"><div><h4>Live application</h4><p class="hint">${readiness.reason || "Review the linked invoice and receipt before applying funds."}</p></div>
          <div class="ph-control-actions">${readiness.canPause ? ui.action("Pause Live application", "payment-pause") : ""}
          ${readiness.canApprove && !readiness.enabled ? ui.action("Review Live approval", "payment-approval") : ""}</div>
        </div>` : ""}
      </div>
    </details>`;
  }

  function reviewCapabilities({ company, capabilities }) {
    const back = () => closeSheet(), sandbox = company.environment === "sandbox";
    show(html`<form class="wi-sheet wi-workflow w-sensitive">${title("Receipt controls", company.name || company.realmId)}
      <div class="wi-body wi-section">
        <label class="wi-check"><input name="autoReserve" type="checkbox" ${capabilities.autoReserve ? raw("checked") : ""}><span>Automatically reserve receipts with a verified customer and exact order reference</span></label>
        <p class="hint">Agree who approves allocations and the VAT tax-point treatment before enabling automatic reservations.</p>
        ${sandbox ? html`<label class="wi-check"><input name="sandboxApply" type="checkbox" ${capabilities.sandboxApply ? raw("checked") : ""}><span>Allow reviewed applications in the UK Sandbox pilot</span></label>` : ""}
        <label class="wi-check"><input type="checkbox" required name="confirmed"><span>I’ve reviewed these controls for the selected company.</span></label>
      </div>${footer("Save receipt controls", "Back")}</form>`, async (event, _element, form) => {
      if (event !== "submit" || !form.elements.confirmed.checked) return;
      await busy(form, async () => {
        await api("POST", url("/capabilities", scoped(company)), {
          confirmed: true, version: capabilities.version, connectionVersion: capabilities.connectionVersion,
          autoReserve: form.elements.autoReserve.checked, sandboxApply: sandbox && form.elements.sandboxApply.checked,
        });
        toast("Receipt controls saved.");
        closeSheet();
        await reload();
      });
    }, back);
  }

  function reviewApplicationSetting({ company, readiness }, pause = false) {
    const back = () => closeSheet();
    show(html`<form class="wi-sheet wi-workflow w-sensitive">${title(pause ? "Pause Live payment application" : "Approve Live payment application")}
      <div class="wi-body"><p class="hint">${pause ? "Pause new applications for this Live company. You can still check existing applications in QuickBooks." : "QuickBooks confirmed the payment application in the UK Sandbox. Approval enables reviewed payment application for this Live company."}</p>
        ${ui.keyValues([["Company", company.name || company.realmId], ["Environment", "Live"]])}
        <label class="wi-check"><input type="checkbox" required name="confirmed"><span>${pause ? "I confirm that new applications should pause for this company." : "I approve applying existing payments for this Live company after review."}</span></label>
      </div>${footer(pause ? "Pause Live application" : "Approve Live application", "Back")}</form>`, async (event, _element, form) => {
      if (event !== "submit" || !form.elements.confirmed.checked) return;
      await busy(form, async () => {
        await api("POST", url(pause ? "/application-pause" : "/application-approve", scoped(company)), {
          confirmed: true, connectionVersion: readiness.connectionVersion, approvalVersion: readiness.approvalVersion,
          ...(!pause ? { proofId: readiness.proofId, settingsVersion: readiness.settingsVersion, readinessFingerprint: readiness.readinessFingerprint } : {}),
        });
        toast(pause ? "Live payment application paused for this company." : "Live payment application approved for this company.");
        closeSheet();
        await reload();
      });
    }, back);
  }

  async function act(action, id, trigger, { openDetail, openAfterSearch, startToday } = {}) {
    if (action === "today-payment") { await startToday(id, trigger); return true; }
    if (!action.startsWith("payment-")) return false;
    if (action === "payment-filter") { filter = availableFilters.has(id) ? id : "all"; selectedId = ""; invalidateRegister(); await reload(); return true; }
    if (action === "payment-export") { if (model?.company?.realmId) exportRegister(model); return true; }
    if (action === "payment-refresh") { await reload(); return true; }
    if (action === "payment-capabilities") { if (model?.capabilities) reviewCapabilities(model); return true; }
    if (action === "payment-approval") { if (model?.readiness?.canApprove) reviewApplicationSetting(model); return true; }
    if (action === "payment-pause") { if (model?.readiness?.canPause) reviewApplicationSetting(model, true); return true; }
    if (action === "payment-select") {
      const host = document.querySelector(".ph-register");
      const company = model?.company, request = ++opening;
      if (!host || !company) return true;
      selectedId = id;
      if (openAfterSearch) { await openAfterSearch(trigger); return true; }
      if (String(model.detail?.receipt?.paymentId) === id) { openDetail(trigger); return true; }
      const preview = host.querySelector(".ph-register-detail");
      preview.setAttribute("aria-busy", "true");
      try {
        const detail = await api("GET", url(resource(id), scoped(company)));
        if (request !== opening || !host.isConnected) return true;
        model.detail = detail;
        put(preview, registerReceiptDetail(detail));
      } catch (error) {
        if (request !== opening || !host.isConnected) return true;
        model.detail = null;
        put(preview, ui.detail({ title: "Payment receipt", back: "Back to payments", body: ui.note(error.message) }));
      } finally { if (request === opening) preview.removeAttribute("aria-busy"); }
      openDetail(trigger);
      return true;
    }
    if (action === "payment-more") {
      await appendPage(trigger);
      return true;
    }
    if (action === "payment-sync") {
      await coverageActions.get(trigger?.closest(".ph-coverage"))?.requestSync();
      return true;
    }
    const operation = action.slice("payment-".length);
    if (["reserve", "release", "reconcile", "apply", "review", "refresh-original"].includes(operation)) {
      if (model?.detail && !(model.detail.receipt.internalShop && ["reserve", "apply", "review"].includes(operation))) confirmation(operation, id, model.detail, reload);
      return true;
    }
    return true;
  }

  return { view, review, search, row, coverage, mountCoverage, act, receiptDetail,
    hasSandboxAllocation({ paymentId, realmId, exportId, remoteId }) {
      const { company, receipt } = model?.detail || {};
      return company?.environment === "sandbox" && company.realmId === realmId && receipt?.paymentId === paymentId &&
        receipt.allocations?.some(entry => entry.type === "Invoice" && entry.exportId && String(entry.exportId) === exportId && entry.id === remoteId);
    },
    async accountData(accountId, orderId) {
      const params = { env: "production", accountId, orderId };
      try { return await api("GET", url("", params)); } catch { return null; }
    },
    exportUrl: (company, values) => company?.realmId ? url("/export.csv", { ...scoped(company), ...values }) : "",
    async get(read, id, company) { return read(url(resource(id), scoped(company))); },
    present(data) { invalidateRegister(); model = { ...data, detail: data }; },
    select(id, nextFilter = "all", scope = {}) { selectedId = id; filter = availableFilters.has(nextFilter) ? nextFilter : "all"; companyScope = registerScope(scope); model = null; invalidateRegister(); },
    resetSearch() { selectedId = ""; invalidateRegister(); },
    state: () => ({ filter, selectedId, companyScope }),
    restore(saved = {}) { filter = saved.filter || "all"; selectedId = saved.selectedId || ""; companyScope = saved.companyScope || {}; model = null; invalidateRegister(); },
  };
};
