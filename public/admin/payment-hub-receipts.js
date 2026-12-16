// QuickBooks receipts use their own company-scoped register and versioned review actions.
window.PaymentHubReceipts = function ({ api, html, raw, svg, put, show, title, footer, field, busy, closeSheet, reload, toast, date, checked, ui, reviewReceiptMatch, openSandboxMappings }) {
  const root = "/api/admin/wholesale/quickbooks/receipts";
  const internalLabel = "Internal shop";
  const filters = [["all", "All"], ["review", "Review"], ["unapplied", "Unapplied"], ["applied", "Applied"]];
  const types = [["all", "All types"], ["available", "Available credit"], ["reserved", "Reserved"], ["refresh", "Awaiting sync"], ["ownership", "Needs customer link"], ["internal", internalLabel], ["held", "On hold"]];
  const sorts = [["newest", "Newest first"], ["largest", "Largest first"], ["business", "Business A–Z"]];
  const reviewLabels = { review: "All in review", decision: "Needs your decision", refresh: "Awaiting QuickBooks refresh" };
  const reviewTones = { decision: "warn", refresh: "mut" };
  const labels = { reserved: ["Reserved", "acc"], available: ["Available", "ok"], unapplied: ["Unapplied", "mut"], applied: ["Applied", "ok"], review: ["In review", "warn"], void: ["Voided", "bad"], voided: ["Voided", "bad"], deleted: ["Deleted", "bad"] };
  const effects = { cash: "Cash receipt", credit: "Credit application", noncash: "Non-cash allocation", reversal: "Reversal", unknown: "Unclassified transaction" };
  const relatedTypes = { Invoice: "Invoice", CreditMemo: "Credit note", RefundReceipt: "Cash refund", JournalEntry: "Journal entry", Payment: "Payment", Reversal: "Reversal" };
  const amount = (pence, currency = "GBP") => pence == null ? "Unconfirmed" : new Intl.NumberFormat("en-GB", { style: "currency", currency: /^[A-Z]{3}$/.test(currency) ? currency : "GBP" }).format(pence / 100);
  const maskReceiptValue = value => html`<span class="ph-private"><span class="ph-private-value">${value}</span><span class="ph-private-mask"><span aria-hidden="true">••••</span><span class="sc-sr-only">Hidden</span></span></span>`;
  const amountStatus = value => value === "Unconfirmed" || value === "Unavailable" ? html`<span class="ph-amount-status">${value}</span>` : value;
  const registerCount = count => Number.isSafeInteger(count) ? html`<span class="pill" aria-label="${ui.countLabel(count, "receipt")}">${count.toLocaleString("en-GB")}</span>` : html``;
  const receiptRowDate = value => {
    const label = date(value);
    const liveYear = new Intl.DateTimeFormat("en-GB", {year:"numeric", timeZone:"Europe/London"}).format(new Date());
    return value.startsWith(liveYear) ? label.slice(0, -5) : label;
  };
  const name = receipt => (!receipt.internalShop && (receipt.accountName || receipt.matchedAccountName)) || receipt.customerName || "Customer unverified";
  const isRecordedNonCash = receipt => receipt.effect === "noncash" && receipt.status === "recorded";
  const isNameMatch = receipt => !receipt.internalShop && !receipt.accountId && Boolean(receipt.matchedAccountId);
  const canVerifyCredit = (receipt, company) => isNameMatch(receipt) && receipt.status === "unapplied" && receipt.customerId
    && company?.environment === "production" && company.status === "connected";
  const needsOwnerReview = receipt => !receipt.internalShop && !receipt.accountId && receipt.customerId
    && receipt.status === "review" && receipt.reviewKind !== "refresh" && /^Verify which wholesale business owns/.test(receipt.reason || "");
  const reference = receipt => receipt.reference || `Payment ${receipt.paymentId}`;
  const currency = (receipt, company) => receipt.currency || company?.currency || "GBP";
  const scoped = company => ({ env: company?.environment, realmId: company?.realmId });
  const registerScope = values => ({ ...scoped(values), accountId: values?.accountId, orderId: values?.orderId, from: values?.from, to: values?.to });
  const availableFilters = new Set([...filters.map(([id]) => id), ...types.map(([id]) => id), "decision"]);
  const reviewSubset = value => Object.hasOwn(reviewTones, value);
  const reviewLabel = receipt => reviewSubset(receipt.reviewKind) ? reviewLabels[receipt.reviewKind] : "In review";
  let filter = "all", sort = "newest", advanced = false, utility = "", selectedId = "", companyScope = {}, model = null, opening = 0, registerOpening = 0;
  let register, loadingMore, prefetched;
  const prefetchAge = 3_000;
  const moreAction = '[data-act="wh-invoice-payment-more"]';

  function clearPrefetch(entry = prefetched, abort = true) {
    if (!entry) return;
    clearTimeout(entry.timeout);
    if (prefetched === entry) prefetched = null;
    if (abort) entry.controller.abort();
  }

  function invalidateRegister() {
    const more = document.querySelector(".ph-payments-view " + moreAction);
    if (more) more.disabled = true;
    register = null;
    clearPrefetch();
    loadingMore?.abort();
    loadingMore = null;
    opening++;
    registerOpening++;
  }

  function url(suffix = "", params = {}) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
    return root + suffix + (query.size ? `?${query}` : "");
  }
  const resource = (id, suffix = "") => `/${encodeURIComponent(id)}${suffix}`;
  const allocation = window.PaymentHubAllocation?.({ api, html, raw, svg, put, busy, toast, ui:{ ...ui, privateValue:maskReceiptValue }, url, resource, scoped, amount, currency, reference });
  const internalException = receipt => receipt.internalShop && ["review", "void", "voided", "deleted"].includes(receipt.status);
  const status = receipt => receipt.evidenceHold || receipt.status === "held" ? ["On hold", "mut"]
    : receipt.internalShop && !internalException(receipt) ? [internalLabel, "mut"]
    : isRecordedNonCash(receipt) ? ["Recorded", "mut"]
    : receipt.status === "review" ? [reviewLabel(receipt), reviewTones[receipt.reviewKind] || "warn"] : labels[receipt.status] || ["In review", "warn"];
  const registerStatus = receipt => receipt.internalShop && !internalException(receipt) ? [internalLabel, "mut"]
    : receipt.suggestedSplit || receipt.splitCandidates?.length && !receipt.splitStatus ? ["Review split", "warn"]
    : receipt.status === "review" && receipt.reviewKind === "refresh" ? ["Awaiting sync", "mut"]
    : needsOwnerReview(receipt) && !receipt.evidenceHold ? ["Check owner", "warn"]
    : receipt.status === "available" ? ["Available", "acc"] : status(receipt);

  const syncLabels = {
    requesting: ["Requesting receipt sync…", "refresh"],
    running: ["Receipt sync is in progress.", "refresh"],
    queued: ["Receipt sync is waiting for the next batch.", "clock"],
    waiting: ["Waiting for the first receipt check.", "clock"],
    retry: ["Receipt sync is waiting to retry.", "clock"],
    idle: ["Receipt sync is up to date.", "ok"],
    stale: ["Coverage needs refreshing. Receipt evidence stays visible for review.", "warn"],
    attention: ["QuickBooks receipt sync needs attention.", "warn"],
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
    const period = sync?.historyComplete !== false && sync?.coveredFrom && sync?.coveredThrough
      ? `Coverage ${date(String(sync.coveredFrom).slice(0, 10))} to ${date(String(sync.coveredThrough).slice(0, 10))}` : "";
    const latest = sync?.lastSuccessAt ? `Last successful sync ${checked(sync.lastSuccessAt)}` : "";
    return [period, latest].filter(Boolean).join(" · ");
  }
  function mastSync(activity, sync) {
    if (activity === "idle" && sync?.lastSuccessAt) {
      const time = new Intl.DateTimeFormat("en-GB", { hour:"2-digit", minute:"2-digit", timeZone:"Europe/London" }).format(new Date(sync.lastSuccessAt));
      return ["Synced " + time, "ok"];
    }
    if (["waiting", "queued", "running", "requesting"].includes(activity)) return ["Syncing", "mut"];
    return activity === "offline" ? ["QuickBooks offline", "mut"] : ["Sync delayed", "warn"];
  }
  const validCheckCount = count => Number.isSafeInteger(count) && count >= 0;
  const formatCheckCount = count => count.toLocaleString("en-GB");
  const checkedCount = count => `${formatCheckCount(count)} ${count === 1 ? "receipt" : "receipts"} checked`;
  const checkFraction = (count, total) => `${formatCheckCount(count)} of ${formatCheckCount(total)} ${total === 1 ? "receipt" : "receipts"} checked`;
  function syncProgress(sync, activity) {
    if (sync?.historyComplete !== false) return html``;
    const { historyVerified, historyTotal, recentFrom, recentVerified, recentTotal, recentComplete } = sync;
    const countKnown = validCheckCount(historyVerified);
    const measuring = countKnown && validCheckCount(historyTotal) && historyTotal > 0 && historyVerified < historyTotal;
    const allChecked = countKnown && historyVerified > 1 && historyVerified === historyTotal;
    const history = measuring ? checkFraction(historyVerified, historyTotal)
      : allChecked ? `All ${checkedCount(historyVerified)}` : countKnown && historyVerified > 0 ? checkedCount(historyVerified) : "";
    if (activity === "waiting" && !history && !recentFrom) return html``;
    const recentCountKnown = validCheckCount(recentVerified);
    const checkingRecent = !recentComplete && recentCountKnown && validCheckCount(recentTotal) && recentVerified < recentTotal;
    const recent = checkingRecent ? checkFraction(recentVerified, recentTotal)
      : recentCountKnown && (recentComplete || recentVerified > 0) ? checkedCount(recentVerified)
      : recentComplete ? "Scan finished" : "Checks pending";
    const percent = measuring ? `${Math.floor(historyVerified * 100 / historyTotal)}%` : "";
    return html`<div class="ph-sync-checks">
      <div class="ph-sync-check-heading"><p class="hint">Full receipt history</p>${percent ? html`<strong>${percent}</strong>` : ""}</div>
      ${measuring ? html`<progress aria-label="Full receipt history check" aria-valuetext="${history}" value="${historyVerified}" max="${historyTotal}"></progress>` : ""}
      ${history ? html`<strong>${history}</strong>` : ""}
      <p class="hint">Full coverage is still unconfirmed.</p>
    </div>${recentFrom ? html`<div class="ph-sync-checks">
      <p class="hint">Recent scan · since ${date(recentFrom)}</p>
      <strong>${recent}</strong>
    </div>` : ""}`;
  }
  function syncStatusContent(activity) {
    const [label, icon] = syncLabels[activity];
    return html`${svg(icon)}<span>${label}</span>`;
  }
  function coverage(data, allowSync = true) {
    const { company, sync } = data || {};
    const activity = syncActivity(data || {}), connected = activity !== "offline";
    const environment = company?.environment === "sandbox" ? "Sandbox" : "Live";
    return html`<div class="ph-coverage" data-sync-environment="${company?.environment}" data-sync-realm="${company?.realmId}" data-sync-live="${String(Boolean(sync?.activity))}" data-sync-success="${sync?.lastSuccessAt || 0}" data-sync-recent-verified="${sync?.recentVerified || 0}">
      <div class="ph-coverage-copy"><strong>${company?.name || "QuickBooks Online"}${company?.environment ? ` · ${environment}` : ""}</strong>
        <p class="hint ph-sync-status" data-sync-activity="${activity}" role="status">${syncStatusContent(activity)}</p>
        <p class="hint" data-sync-history>${coverageHistory(connected ? sync : undefined)}</p>
      </div>
      <div class="ph-sync-progress" data-sync-progress>${connected ? syncProgress(sync, activity) : ""}</div>
      <div class="ph-coverage-controls" ${!allowSync && connected ? raw("hidden") : ""}>
        ${allowSync ? html`<button class="btn soft sm" type="button" data-act="wh-invoice-payment-sync" aria-disabled="${String(syncBusy(activity))}" ${connected ? "" : raw("hidden")}>Check for receipts</button>
          <button class="btn soft sm" type="button" data-act="wh-invoice-payment-refresh" hidden>Show updated receipts</button>` : ""}
        <a class="btn soft sm" href="#settings/quickbooks" data-sync-settings ${connected ? raw("hidden") : ""}>QuickBooks settings</a>
      </div>
    </div>`;
  }

  function mountCoverage(host) {
    const card = host.querySelector(".ph-coverage[data-sync-realm]");
    if (!card) return;
    const wrapper = card.closest("[data-receipt-utility='sync']"), mast = host.querySelector("#phPaymentSyncToggle") || document.getElementById("phPaymentSyncToggle");
    const mastLabel = mast?.querySelector("[data-sync-heading]");
    const status = card.querySelector("[data-sync-activity]"), history = card.querySelector("[data-sync-history]");
    const progress = card.querySelector("[data-sync-progress]");
    const button = card.querySelector('[data-act="wh-invoice-payment-sync"]'), settings = card.querySelector("[data-sync-settings]");
    const updated = card.querySelector('[data-act="wh-invoice-payment-refresh"]');
    const lastRenderedSuccess = Number(card.dataset.syncSuccess);
    const summaryNode = host.querySelector("[data-receipt-summary]");
    const reviewScope = host.querySelector("[data-review-count-scope]");
    const renderedPage = model, internalOnly = filter === "internal";
    let summaryConfirmed = Boolean(summaryNode && renderedPage && coverageConfirmed(renderedPage));
    const path = url("/sync", { env: card.dataset.syncEnvironment, realmId: card.dataset.syncRealm });
    const controller = new AbortController(), { signal } = controller;
    let timer, revision = 0, requesting = false, pollSupported = card.dataset.syncLive === "true";
    const active = () => card.isConnected && !signal.aborted;
    function labelMast(activity, sync) {
      if (!mastLabel) return;
      const [label, tone] = mastSync(activity, sync);
      mastLabel.textContent = label;
      mast.dataset.syncTone = tone;
    }
    if (wrapper) {
      const warmPage = event => {
        const button = event.target.closest?.(moreAction);
        if (button && register === renderedPage) prefetchNextPage(button);
      };
      host.addEventListener("focusin", warmPage, { signal });
      host.addEventListener("pointerover", event => { if (event.pointerType === "mouse") warmPage(event); }, { signal });
      host.addEventListener("pointerdown", event => { if (event.pointerType === "touch") warmPage(event); }, { signal });
      window.addEventListener("hashchange", () => clearPrefetch(), { signal });
      labelMast(status.dataset.syncActivity, renderedPage?.sync);
      mast?.setAttribute("aria-expanded", String(utility === "sync"));
      if (renderedPage?.restoreFocus) {
        const replacement = host.querySelector(renderedPage.restoreFocus);
        if (replacement?.getClientRects().length) replacement.focus({ preventScroll:true });
      }
      const search = host.querySelector(".ph-payments-view #wiSearch");
      if (search) {
        const placeholder = search.placeholder;
        let value = renderedPage?.exportFilter?.q || "";
        const updatePrivacy = () => {
          const hidden = document.documentElement.hasAttribute("data-hide-figures");
          if (hidden) clearPrefetch();
          if (hidden && !search.disabled) value = search.value || value;
          if (hidden || search.disabled) search.value = hidden ? "" : value;
          search.disabled = hidden;
          search.placeholder = hidden ? "Figures hidden" : placeholder;
        };
        const observer = new MutationObserver(updatePrivacy);
        observer.observe(document.documentElement, { attributeFilter:["data-hide-figures"] });
        signal.addEventListener("abort", () => observer.disconnect(), { once:true });
        updatePrivacy();
      }
      const options = host.querySelector("[data-payment-filters]");
      options?.addEventListener("change", async event => {
        const control = event.target;
        if (control.matches("[data-payment-type]")) filter = availableFilters.has(control.value) ? control.value : "all";
        else if (control.matches("[data-payment-sort]") && sorts.some(([id]) => id === control.value)) sort = control.value;
        else return;
        utility = selectedId = "";
        invalidateRegister();
        const route = location.hash, keyboard = control.matches(":focus-visible");
        if (await reload() && keyboard && route === location.hash && document.activeElement?.id === "main") document.getElementById(control.id)?.focus();
      }, { signal });
      host.querySelector("[data-payment-company]")?.addEventListener("change", event => {
        location.hash = ui.link("payments", { env:event.target.value, tool:"receipt-controls" });
      }, { signal });
      const approval = host.querySelector("[data-receipt-approval-form]");
      if (approval) {
        const consent = approval.elements.confirmed;
        const submit = approval.querySelector("button[type=submit]");
        consent.addEventListener("change", () => { submit.disabled = !consent.checked; }, { signal });
        approval.addEventListener("submit", async event => {
          event.preventDefault();
          if (!consent.checked || !renderedPage?.readiness?.canApprove) return;
          await saveApplicationSetting(approval, renderedPage, false, reload);
        }, { signal });
      }
    }

    function markSummaryUnconfirmed() {
      if (!summaryConfirmed) return;
      summaryConfirmed = false;
      put(summaryNode, totalContents(renderedPage, internalOnly, false));
      if (reviewScope) reviewScope.hidden = false;
    }
    function showActivity(activity, sync) {
      if (wrapper) labelMast(activity, sync);
      if (status.dataset.syncActivity === activity) return;
      status.dataset.syncActivity = activity;
      put(status, syncStatusContent(activity));
      const offline = activity === "offline" || activity === "changed";
      if (offline) {
        history.textContent = "";
        put(progress, html``);
      }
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
      if (!active() || !card.dataset.syncRealm || !pollSupported || document.hidden || requesting) return;
      const activity = status.dataset.syncActivity;
      timer = setTimeout(refreshStatus, activity === "running" ? 2500 : activity === "queued" ? 8000 : 30000);
    }
    async function refreshStatus(afterRequest = false) {
      if (!active() || !card.dataset.syncRealm || requesting) return;
      const started = ++revision;
      try {
        const data = await api("GET", path, undefined, signal);
        if (!active() || started !== revision) return;
        pollSupported = Boolean(data.sync?.activity);
        if (!pollSupported && afterRequest) { await refreshLegacyRegister(); return; }
        const activity = syncActivity(data);
        const sync = data.company?.status === "connected" ? data.sync : undefined;
        const confirmed = coverageHistory(sync);
        if (history.textContent !== confirmed) history.textContent = confirmed;
        put(progress, syncProgress(sync, activity));
        if (updated) updated.hidden = data.company?.status !== "connected" || !(
          data.sync?.lastSuccessAt > lastRenderedSuccess || data.sync?.recentVerified > Number(card.dataset.syncRecentVerified));
        if (!coverageConfirmed(data) || data.sync.lastSuccessAt > lastRenderedSuccess) markSummaryUnconfirmed();
        showActivity(activity, sync);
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
      if (document.hidden) clearPrefetch();
      if (pollSupported && !document.hidden) void refreshStatus();
    }, { signal });
    schedule();
    return () => {
      controller.abort();
      if (prefetched?.register === renderedPage) clearPrefetch();
      clearTimeout(timer);
      coverageActions.delete(card);
    };
  }

  function receiptStats(page, internalOnly, covered = coverageConfirmed(page)) {
    const summary = page.summary || {};
    const creditConfirmed = covered && summary.reviewCount === 0 && !(summary.awaitingRefreshCount > 0 || summary.needsDecisionCount > 0);
    const awaitingOwnership = summary.unverifiedCreditCount > 0;
    const summaryAmount = (pence, confirmed) => !page.company?.realmId ? "Unavailable"
      : Number.isSafeInteger(pence) && (pence > 0 || confirmed) ? amount(pence, page.company.currency) : "Unconfirmed";
    const evidenceNote = (pence, confirmed, note) => confirmed ? note : pence > 0 ? "Checked receipts only" : "Receipt evidence incomplete";
    const stats = [[internalOnly ? "Confirmed receipts" : "Confirmed external receipts", summaryAmount(summary.receivedPence, covered),
      evidenceNote(summary.receivedPence, covered, "Within sync coverage")]];
    if (!internalOnly) {
      stats.push(["Reserved", summaryAmount(summary.reservedPence, creditConfirmed), evidenceNote(summary.reservedPence, creditConfirmed, "Against specific orders")],
        ["Available credit", summaryAmount(summary.availablePence, creditConfirmed && !awaitingOwnership),
          awaitingOwnership ? "Unapplied credit needs ownership verification" : evidenceNote(summary.availablePence, creditConfirmed, "On verified accounts")]);
      if (summary.heldPence > 0) stats.push(["Held for review", summaryAmount(summary.heldPence, true), "Against specific orders"]);
    }
    return ui.stats(stats.map(([label, value, note]) => [label, amountStatus(value), note]));
  }

  function reviewCounts(page, status = "review") {
    const { reviewCount, needsDecisionCount, awaitingRefreshCount } = page?.summary || {};
    if (!page?.company?.realmId || ![reviewCount, needsDecisionCount, awaitingRefreshCount].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    const total = needsDecisionCount + awaitingRefreshCount;
    const selected = status === "decision" ? needsDecisionCount : status === "refresh" ? awaitingRefreshCount : total;
    return Number.isSafeInteger(total) && reviewCount === selected ? { review: total, decision: needsDecisionCount, refresh: awaitingRefreshCount } : null;
  }

  async function readRegister(read, params) {
    if (!reviewSubset(params.status)) return { page: await read(url("", params)), params };
    try {
      const page = await read(url("", params));
      if (reviewCounts(page, params.status)) return { page, params };
    } catch (error) {
      if (error.status !== 422 && (error.status !== 400 || error.message !== "Choose a receipt status.")) throw error;
    }
    const aggregate = { ...params, status: "review" };
    return { page: await read(url("", aggregate)), params: aggregate };
  }

  async function review(read, q, status = "review") {
    try {
      const result = await readRegister(read, { status, q });
      return { ...result.page, reviewFilter: result.params.status };
    }
    catch { return null; }
  }

  async function search(read, q) {
    try { return await read(url("", { q })); } catch { return null; }
  }

  function row(receipt, company, businessFirst = false, selected = false) {
    const [label, tone] = registerStatus(receipt);
    const classification = [internalException(receipt) ? internalLabel : "", isNameMatch(receipt) ? "Name matched" : "", receipt.needsReview && receipt.status !== "review" && !receipt.evidenceHold && !receipt.suggestedSplit ? reviewLabel(receipt) : ""].filter(Boolean).join(" · ");
    if (!businessFirst) {
      const grouped = receipt.ownershipReceiptCount > 1;
      const subtitle = grouped ? html`${ui.countLabel(receipt.ownershipReceiptCount, "receipt")} · ${maskReceiptValue(`QuickBooks #${receipt.customerId}`)}`
        : maskReceiptValue([receipt.transactionDate && receiptRowDate(receipt.transactionDate), `#${receipt.paymentId}`].filter(Boolean).join(" · "));
      return html`<button class="item ph-row ph-receipt-row" type="button" data-act="wh-invoice-payment-select" data-id="${receipt.paymentId}" data-ph-row ${selected ? raw('data-selected="true" aria-current="true"') : ""}>
        <span class="ph-receipt-initials" aria-hidden="true">${maskReceiptValue(ui.initials(name(receipt)))}</span><span class="tx"><b>${maskReceiptValue(name(receipt))}</b><span>${subtitle}</span>
          ${grouped ? "" : html`<span class="ph-a11y-reference">${maskReceiptValue(reference(receipt))}</span>`}</span>
        <span class="ph-row-end">${grouped ? "" : html`<strong class="num">${maskReceiptValue(amount(receipt.totalPence, currency(receipt, company)))}</strong>`}${ui.tag(label, tone)}${classification ? ui.tag(classification) : ""}</span>
      </button>`;
    }
    const grouped = receipt.ownershipReceiptCount > 1;
    return ui.row({ name: name(receipt),
      detail: grouped ? `${ui.countLabel(receipt.ownershipReceiptCount, "receipt")} · QuickBooks #${receipt.customerId}`
        : [reference(receipt), receipt.transactionDate && receiptRowDate(receipt.transactionDate)].filter(Boolean).join(" · "),
      amount: grouped ? "" : amount(receipt.totalPence, currency(receipt, company)), status: label, tone, icon: "db",
      classification,
      className: "ph-receipt-row",
      action: "today-payment", id: receipt.paymentId, selected });
  }

  const paymentDetail = options => ui.detail({ ...options, back: "Back to payments", stickyBack: true });

  function registerReceiptDetail(data) {
    const { accountId, orderId, from, to, q } = model.exportFilter;
    if (data.ownershipGroup?.count > 1) return ownershipDetail(data);
    return receiptDetail(data, undefined, { accountId, orderId, from, to, q, queue: filter === "all" ? "" : filter });
  }

  async function readReceipt(read, id, company, grouped) {
    const detail = read(url(resource(id), scoped(company)));
    if (!grouped) return detail;
    const [data, ownershipGroup] = await Promise.all([detail, read(url(resource(id, "/ownership"), scoped(company)))]);
    if (data.receipt.customerId !== ownershipGroup.customerId) throw new Error("The receipt customer changed. Reopen the review.");
    return { ...data, ownershipGroup };
  }

  const opensOwnershipGroup = (receipt, filters) => receipt.ownershipReceiptCount > 1 ||
    Boolean(receipt.ownershipReceiptCount && (filters.q || filters.from || filters.to));

  function ownerCandidatesList(candidates, privateText) {
    if (!candidates.length) return "";
    const evidence = { trading: "Trading or company name", alias: "Verified historical customer ID", email: "Verified email match" };
    return html`<section class="ph-owner-candidates"><h4>Possible accounts</h4>${ui.keyValues(candidates.map(candidate => [
      privateText(candidate.business), html`${privateText(candidate.postcode || "Postcode unavailable")}${evidence[candidate.evidence] ? html`<br><span class="hint">${evidence[candidate.evidence]}</span>` : ""}`,
    ]))}</section>`;
  }

  function ownershipDetail({ receipt, company, ownershipGroup: group }) {
    const title = name(receipt);
    const canConfirm = group.confirmationId && company.status === "connected";
    const confirm = canConfirm ? ui.action(company.environment === "production" ? "Confirm customer ownership" : "Review Sandbox mappings",
      "payment-ownership-confirm", group.confirmationId, true) : "";
    const guidance = company.status !== "connected" ? "Reconnect this QuickBooks company to confirm ownership."
      : !canConfirm ? "Wait for QuickBooks to finish checking a receipt before confirming ownership."
      : company.environment === "sandbox" ? "Review the mapping for this Sandbox customer."
      : "Choose the wholesale business and confirm this customer once.";
    return paymentDetail({ title, subtitle: `QuickBooks customer #${group.customerId} · ${company.name || company.realmId}`,
      status: ui.tag("Check owner", "warn"),
      body: html`<section class="ph-related" aria-label="Affected receipts">
        <h4>${ui.countLabel(group.count, "affected receipt")}</h4>
        <p class="hint">${guidance}</p>
        ${ownerCandidatesList(receipt.ownerCandidates || [], maskReceiptValue)}
        <div class="ph-record-actions">${confirm || (company.status === "connected"
          ? ui.action("See receipt sync", "payment-sync-open") : ui.action("Receipt controls", "payment-controls"))}</div>
        <div class="group" data-ownership-list>${group.receipts.map(item => html`<button type="button" class="item" data-act="wh-invoice-payment-ownership-receipt" data-id="${item.paymentId}">
          <span class="tx"><b>${maskReceiptValue(reference(item))}</b><span>${maskReceiptValue([item.transactionDate && date(item.transactionDate), `#${item.paymentId}`].filter(Boolean).join(" · "))}</span></span>
          <strong class="num">${maskReceiptValue(amount(item.totalPence, currency(item, company)))}</strong>${svg("chev")}
        </button>`)}</div>
        ${group.nextOffset != null ? ui.action("Load more affected receipts", "payment-ownership-more", receipt.paymentId) : ""}
      </section>` });
  }

  const decisionReceipt = receipt => !isRecordedNonCash(receipt) && !receipt.evidenceHold && receipt.status !== "held" &&
    (receipt.reviewKind === "decision" || receipt.suggestedSplit || receipt.status === "review" && receipt.reviewKind !== "refresh");
  function receiptPane(receipt, company, { status, body, actions, accountId, panelTitle, back, todayQueue, ownershipBack }) {
    const decisions = (todayQueue || model?.receipts || []).filter(decisionReceipt);
    const index = decisions.findIndex(item => item.paymentId === receipt.paymentId);
    const next = index >= 0 && decisions[index + 1];
    const subtitle = [`Receipt #${receipt.paymentId}`, receipt.transactionDate && date(receipt.transactionDate)].filter(Boolean).join(" · ");
    return html`<section class="glass group iw-panel ph-record-detail ph-receipt-detail" aria-labelledby="phReceiptAccessibleHeading">
      <div class="ph-backbar ph-receipt-subhead${ownershipBack ? " ph-ownership-subhead" : ""}"><button type="button" class="btn soft sm ph-back" data-act="${ownershipBack ? "wh-invoice-payment-ownership-back" : "wh-invoice-detail-back"}" aria-label="${ownershipBack ? "Back to affected receipts" : back}">${svg("chev")}Back</button>
        <strong>${todayQueue && !isRecordedNonCash(receipt) ? "Receipt review" : index >= 0 ? `Review ${index + 1} of ${decisions.length}` : panelTitle || "Receipt details"}</strong>
        ${next && !ownershipBack ? ui.action(html`Next ${svg("chev")}`, todayQueue ? "today-payment" : "payment-next", next.paymentId) : ""}</div>
      <div class="iw-panel-body ph-receipt-main">
        <div class="ph-receipt-identity"><h3 id="phDetailTitle" aria-describedby="phReceiptAccessibleHeading" tabindex="-1">${maskReceiptValue(name(receipt))}</h3>
          ${accountId ? html`<a class="btn soft sm ph-receipt-account" href="${ui.accountLink(accountId)}">Account ${svg("chev")}</a>` : ""}
          <p class="hint ph-detail-subtitle">${maskReceiptValue(subtitle)}</p></div>
        <div class="ph-receipt-head-amount"><strong>${maskReceiptValue(amount(receipt.totalPence, currency(receipt, company)))}</strong>${status}</div>
        ${body}${actions ? html`<div class="ph-record-actions ph-receipt-actions">${actions}</div>` : ""}
      </div>
    </section>`;
  }

  function receiptDetail(data, back = "Back to payments", register = {}, todayQueue = null) {
    const { receipt, company } = data, ccy = currency(receipt, company);
    const businessFirst = !!todayQueue || back === "Back to payments";
    const [label, tone] = businessFirst ? registerStatus(receipt) : status(receipt);
    const recordedNonCash = isRecordedNonCash(receipt);
    const internalShop = receipt.internalShop;
    const nameMatch = isNameMatch(receipt);
    const unapplied = receipt.status === "unapplied";
    const reviewingSplit = Boolean(receipt.splitCandidates?.length && !receipt.splitStatus);
    const tags = html`<span class="ph-receipt-statuses">${ui.tag(label, tone)}
      ${internalException(receipt) ? ui.tag(internalLabel) : ""}
      ${nameMatch ? ui.tag("Name matched") : ""}
      ${receipt.needsReview && receipt.status !== "review" && !reviewingSplit ? ui.tag(reviewLabel(receipt), reviewTones[receipt.reviewKind] || "warn") : ""}</span>`;
    const reservations = receipt.reservations || [];
    const needsCheck = entry => entry.canReconcile && ["review", "uncertain", "reserved"].includes(entry.status);
    const invoiceHref = invoiceId => ui.link("invoices", { invoice: invoiceId });
    const orderHref = orderId => ui.link("today", { order: orderId });
    const allocations = receipt.allocations || [];
    const priorAllocations = receipt.reviewKind === "refresh" || (receipt.effect === "noncash" && receipt.needsReview);
    const sandboxEvidence = data.sandboxEvidence || [];
    const ownerCandidates = recordedNonCash ? [] : receipt.ownerCandidates || [];
    const todayGroup = todayQueue?.find(entry => entry.paymentId === receipt.paymentId && entry.ownershipReceiptCount > 1);
    const canReserve = !internalShop && !receipt.splitCandidates?.length && !receipt.splitStatus && !receipt.evidenceHold
      && receipt.accountId && receipt.availablePence > 0 && receipt.effect === "cash";
    const reservationAction = entry => !internalShop && receipt.accountId && entry.canApply && !data.sync?.stale
      ? ui.action("Apply payment", "payment-apply", entry.id, true)
      : needsCheck(entry) ? ui.action("Check QuickBooks", "payment-reconcile", entry.id, true) : "";
    const canCheckReceipt = receipt.status === "review" && !receipt.splitStatus && !reservations.some(needsCheck) && company?.status === "connected";
    let bestAction;
    if (canReserve) bestAction = ["Reserve for order", "reserve"];
    else if (receipt.status === "review" && receipt.reviewKind !== "refresh" && !reservations.some(needsCheck)) {
      if (needsOwnerReview(receipt)) bestAction = register.ownershipBack ? undefined : ["Review match", "review"];
      else if (canCheckReceipt) bestAction = ["Check QuickBooks", "refresh-original"];
      else if (!internalShop) bestAction = ["Review evidence", "review"];
    }
    const privateText = businessFirst ? maskReceiptValue : ui.privateValue;
    const accountId = !internalShop && (receipt.accountId || receipt.matchedAccountId);
    const accountName = (nameMatch ? receipt.matchedAccountName : receipt.accountName) || accountId;
    const verifiedAccount = company.environment === "production" ? receipt.verifiedAccount : null;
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
    const balances = businessFirst || recordedNonCash ? [] : [["Received", amount(receipt.totalPence, ccy)]];
    if (!recordedNonCash) {
      if (internalShop || unapplied) balances.push(["Unapplied in QuickBooks", amount(receipt.unappliedPence, ccy)]);
      else if (receipt.status !== "applied" && !receipt.splitCandidates?.length && !needsOwnerReview(receipt)) balances.push([(receipt.needsReview || receipt.status === "review") && receipt.reservedPence > 0 ? "Held for review" : "Reserved for orders", amount(receipt.reservedPence, ccy)],
        ["Available credit", receipt.status === "review" && !receipt.availablePence ? "Unconfirmed" : amount(receipt.availablePence, ccy)]);
    }
    const detail = businessFirst ? options => receiptPane(receipt, company, { ...options, todayQueue, ownershipBack: register.ownershipBack }) : ui.detail;
    return detail({ title: reference(receipt), subtitle: name(receipt), status: tags, back,
      accountId: !nameMatch ? accountId : "", panelTitle:sandboxEvidence.length ? "Sandbox evidence" : "",
      body: html`${internalShop ? html`<div class="ph-receipt-proof">${svg("info")}<div><strong>Internal shop receipt</strong><p>Shown separately from external receipts and wholesale credit.</p></div></div>` : ""}
      ${recordedNonCash ? html`<div class="ph-receipt-proof">${svg("doc")}<div><strong>No action needed</strong><p>This entry didn’t move cash or create credit.</p></div></div>` : ""}
      ${receipt.accountId && receipt.status === "available" && !reviewingSplit ? html`<div class="ph-receipt-proof ph-receipt-proof-verified">${svg("ok")}<div><strong>Customer verified</strong><p>${privateText(receipt.customerId && `QuickBooks #${receipt.customerId} · ${name(receipt)}`)}</p></div></div>` : ""}
      ${balances.length ? ui.balances(balances.map(([label, value]) => [label, amountStatus(value)]), privateText) : ""}
      ${receipt.reviewKind === "refresh" && !receipt.splitStatus ? html`<div class="wi-workflow-note ph-refresh-note">
        <strong>Waiting for confirmation</strong>${receipt.reason ? html`<p>${privateText(receipt.reason)}</p>` : ""}
        <p class="hint">The Hub is waiting for updated QuickBooks information. ${back === "Back to payments" ? "See Receipt sync for progress." : html`<a href="${ui.link("payments", { ...scoped(company), tool:"receipt-sync" })}">See receipt sync in Payments</a>.`}</p>
      </div>` : ownerCandidates.length > 1 && ownerCandidates.every(candidate => !candidate.evidence) ? html`<div class="ph-receipt-proof ph-receipt-proof-warning">${svg("warn")}<div><strong>Multiple accounts share this name</strong>
        <p>Use the billing details to confirm who owns this receipt.</p></div></div>`
        : receipt.reason && !receipt.splitStatus && !receipt.splitCandidates?.length && !receipt.evidenceHold ? html`<p class="wi-workflow-note ph-warning">${privateText(receipt.reason)}</p>` : ""}
      ${ownerCandidatesList(ownerCandidates, privateText)}
      ${verifiedAccount && (verifiedAccount.tradingName || verifiedAccount.locations.length) ? html`<section class="ph-related" aria-label="Linked account details">
        <h4>Linked account details</h4>
        ${ui.keyValues([
          ...(verifiedAccount.tradingName ? [["Saved QuickBooks name", privateText(verifiedAccount.tradingName)]] : []),
          ...(verifiedAccount.locations.length ? [["Locations on related orders", html`<div class="ph-record-links">
            ${verifiedAccount.locations.map(location => html`<a href="${ui.accountLink(accountId, location.id)}">${privateText(location.name)}</a>`)}
          </div>`]] : []),
        ])}</section>` : ""}
      ${allocation?.body(data) || ""}
      ${sandboxEvidence.length ? html`<section class="ph-related ph-sandbox-evidence"><h4>Sandbox evidence</h4>
        ${sandboxEvidence.map(entry => html`<div class="ph-receipt-proof ph-receipt-proof-verified">${svg("ok")}<div><strong>Allocation recorded</strong>
          <p>${ui.countLabel(entry.receipts.length, "payment")} linked to ${privateText(`QuickBooks invoice #${entry.invoiceReference}`)}.</p></div></div>
          ${ui.keyValues([["Sandbox invoice", privateText(entry.invoiceNumber)], ...entry.receipts.map(row => [privateText(`Payment ${row.paymentId}`), privateText(amount(row.amountPence, ccy))]),
            ["Outstanding", privateText(amount(entry.outstandingPence, ccy))], ["Checked", checked(entry.checkedAt)]])}`)}
        <a class="btn" href="${ui.link("payments", {env:"production", tool:"receipt-approval"})}">Review Live approval</a></section>`
        : receipt.status === "applied" && allocations.length ? html`<div class="ph-receipt-proof ph-receipt-proof-verified">${svg("ok")}<div><strong>Payment applied</strong><p>QuickBooks recorded the allocation.</p></div></div>` : ""}
      ${allocations.length ? html`<section class="ph-related"><h4>${priorAllocations ? "Last recorded QuickBooks allocations" : "QuickBooks allocations"}</h4>${allocations.map(entry => entry.invoiceId && (company.environment === "production" || entry.exportId) ? html`<div class="ph-related-line"><div>
        ${allocationLink(entry)}${entry.orderIds?.length ? orderLinks(entry.orderIds) : ""}${entry.reversed ? ui.tag("Reversed", "bad") : ""}
      </div>${entry.amountPence == null ? "" : html`<strong>${privateText(amount(entry.amountPence, ccy))}</strong>`}</div>` : adjustment(entry))}</section>` : ""}
      ${reservations.length ? html`<section class="ph-related"><h4>Order reservations</h4>${reservations.map(entry => html`<div class="ph-related-line"><div>
        <a href="${orderHref(entry.orderId)}">${privateText(entry.orderReference || entry.orderId)}</a>
        ${entry.invoiceId ? html`<a href="${invoiceHref(entry.invoiceId)}">${privateText(entry.invoiceNumber || `Invoice ${entry.invoiceId}`)}</a>` : ""}
        <span class="hint">${entry.reason ? privateText(entry.reason) : ({ active: "Reserved", applied: "Applied", released: "Released", review: "In review" }[entry.status] || entry.status)}</span>
      </div><div class="ph-reservation-amount">${entry.amountPence > 0 ? html`<strong>${privateText(amount(entry.amountPence, ccy))} reserved</strong>` : ""}
        ${entry.appliedPence > 0 ? html`<strong>${privateText(amount(entry.appliedPence, ccy))} applied</strong>` : ""}
        ${!entry.amountPence && !entry.appliedPence && entry.requestedPence > 0 ? html`<strong>${privateText(amount(entry.requestedPence, ccy))} originally reserved</strong>` : ""}
      </div><div class="ph-reservation-actions">${reservationAction(entry)}${["reserved", "review"].includes(entry.status) ? ui.action("Release reservation", "payment-release", entry.id) : ""}</div></div>`)}</section>` : ""}
      ${ui.keyValues([["Reference", html`<span id="${businessFirst ? "phReceiptAccessibleHeading" : ""}">${privateText(reference(receipt))}</span>`], ["Company", company?.name || company?.realmId || "Unavailable"], ["Currency", ccy], ["Accounting effect", effects[receipt.effect] || "Unclassified transaction"],
        ["Received", receipt.transactionDate ? date(receipt.transactionDate) : "Unavailable"], ["QuickBooks customer", privateText(receipt.customerName || "Unverified")],
        ...(receipt.customerId ? [["QuickBooks customer ID", privateText(receipt.customerId)]] : []),
        ...(accountId ? [[nameMatch ? "Wholesale account (name match)" : "Wholesale account",
          html`<a href="${ui.accountLink(accountId)}">${privateText(accountName)}</a>
            ${unapplied ? html`<p class="hint">Verify ownership before using this credit.</p>` : ""}`]] : []),
        ...(!recordedNonCash && !internalShop && !unapplied ? [["Unapplied in QuickBooks", privateText(amount(receipt.unappliedPence, ccy))]] : []),
        ["Last checked", checked(receipt.observedAt)],
        ...(receipt.providerUpdatedAt ? [["Updated in QuickBooks", checked(receipt.providerUpdatedAt)]] : [])])}`,
      actions: todayGroup && needsOwnerReview(receipt) ? html`<a class="btn sm" href="${ui.link("payments", {
        ...scoped(company), queue:"decision", payment:receipt.paymentId, ownership:"1",
      })}">Review affected receipts</a>`
        : bestAction ? ui.action(bestAction[0], `payment-${bestAction[1]}`, "", true)
        : canVerifyCredit(receipt, company) ? ui.action("Verify for credit", "payment-verify-credit")
        : receipt.reviewKind === "refresh" && canCheckReceipt ? ui.action("Check QuickBooks", "payment-refresh-original", "", true) : "" });
  }

  function reviewControls(page, current) {
    const counts = reviewCounts(page, current);
    if (!counts) return html``;
    return html`<div class="ph-review-filters">
      <div role="group" aria-label="Receipt review queues">${Object.entries(reviewLabels).map(([id, label]) => html`
        <button class="btn soft sm" type="button" data-act="wh-invoice-payment-review-filter" data-id="${id}" aria-pressed="${String(current === id)}">
          <span>${label}</span><strong>${counts[id].toLocaleString("en-GB")}</strong>
        </button>`)}</div>
      <p class="hint" data-review-count-scope ${coverageConfirmed(page) ? raw("hidden") : ""}>Counts reflect receipts loaded so far.</p>
    </div>`;
  }

  const receiptUnavailable = (id, message) => paymentDetail({ title: "Receipt unavailable", publicTitle: true, body: ui.note(message),
    actions: ui.action("Try again", "payment-select", id) });

  function registerHeader(page, q, reviewQueue) {
    const currentType = types.some(([id]) => id === filter) ? filter : "all";
    const hasType = currentType !== "all" && !(filter === "refresh" && reviewQueue && !advanced);
    const typeLabel = types.find(([id]) => id === currentType)?.[1];
    const reviewCount = page.summary?.needsDecisionCount;
    const active = reviewQueue ? "review" : filter;
    const select = (choices, current) => choices.map(([id, label]) => html`<option value="${id}" ${id === current ? raw("selected") : ""}>${label}</option>`);
    const visibleQuery = document.documentElement.hasAttribute("data-hide-figures") ? "" : q;
    return html`<header class="ph-receipts-header"><div class="ph-receipts-title">
        <div><h3 id="phReceiptRegisterTitle" aria-label="Payments" tabindex="-1">${page.company?.environment === "sandbox" ? "Sandbox receipts" : "Receipts"}</h3><span data-receipt-count>${registerCount(page.count)}</span></div>
        <button class="btn soft sm ph-totals-link" type="button" data-act="wh-invoice-payment-totals" aria-controls="phReceiptTotals"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 20v-7m6 7V4m6 16V9"/></svg>Totals</button></div>
      <div class="ph-receipts-toolbar">${ui.search(visibleQuery, "payments")}
        <button class="btn soft sm ph-filter-toggle" type="button" data-act="wh-invoice-payment-filters" aria-controls="phReceiptFilters" aria-expanded="${String(advanced)}">${svg("tune")}Filters${hasType || sort !== "newest" ? " •" : ""}</button></div>
      <div class="ph-receipts-filters" id="phReceiptFilters" data-payment-filters ${advanced ? "" : raw("hidden")}>
        ${field("Receipt type", html`<select id="phReceiptType" data-payment-type>${select(types, currentType)}</select>`)}
        ${field("Sort by", html`<select id="phReceiptSort" data-payment-sort>${select(sorts, sort)}</select>`)}</div>
      <div class="ph-filters w-queue-controls" role="group" aria-label="Receipt queues">${hasType && filter !== "refresh" ? html`
        <button class="btn soft sm" type="button" data-act="wh-invoice-payment-filter" data-id="all" aria-pressed="true" aria-label="${typeLabel}">${typeLabel}${svg("x")}</button>` : filters.map(([id, label]) => html`
        <button class="btn soft sm" type="button" data-act="wh-invoice-payment-filter" data-id="${id}" aria-pressed="${String(active === id)}" ${id === "review" ? raw('aria-label="In review"') : ""}>${label}
          ${id === "review" && Number.isSafeInteger(reviewCount) && reviewCount > 0 ? html`<span class="ph-receipt-review-count" aria-hidden="true">${reviewCount.toLocaleString("en-GB")}</span>` : ""}</button>`)}</div></header>`;
  }

  function totalContents(page, internalOnly, covered) {
    const { totals, company } = page;
    const period = totals?.from && totals?.to ? totals.from === totals.to ? date(totals.from) : `${date(totals.from)} – ${date(totals.to)}` : "All receipt dates";
    const totalValue = pence => ui.privateValue(amountStatus(amount(Number.isSafeInteger(pence) && (pence > 0 || covered) ? pence : null, company?.currency)));
    return html`<p class="hint ph-totals-period">${period} · ${company?.currency || "GBP"}</p>
      ${receiptStats(page, internalOnly, covered)}
      ${totals && !internalOnly ? ui.keyValues([["Internal shops", totalValue(totals.internalPence)], ["Awaiting allocation check", totalValue(totals.awaitingAllocationPence)]]) : ""}
      <div class="ph-receipt-proof">${svg("db")}<div><strong>${covered ? `Coverage through ${date(String(page.sync.coveredThrough).slice(0, 10))}` : "Coverage unconfirmed"}</strong>
        <p>${covered ? "Internal transfers are shown separately from external receipts and wholesale credit." : "Totals reflect checked receipts. The historical scan may still change them."}</p></div></div>
      ${page.summary?.awaitingRefreshCount > 0 ? ui.action("See pending checks", "payment-review-filter", "refresh") : ""}`;
  }

  const receiptTools = { totals: "phReceiptTotals", sync: "phPaymentCoverage", controls: "phReceiptControls", approval: "phReceiptApproval" };
  function utilityPane(tool, label, heading, body) {
    return html`<section class="glass group iw-panel ph-record-detail ph-receipt-utility" id="${receiptTools[tool]}" data-receipt-utility="${tool}" aria-labelledby="${receiptTools[tool]}Title" ${utility === tool ? "" : raw("hidden")}>
      <div class="ph-backbar ph-receipt-subhead"><button type="button" class="btn soft sm ph-back" data-act="wh-invoice-detail-back" aria-label="Back to payments">${svg("chev")}Back</button><strong>${label}</strong></div>
      <div class="iw-panel-body"><h3 id="${receiptTools[tool]}Title" class="ph-receipt-utility-title" tabindex="-1">${heading}</h3>${body}</div>
    </section>`;
  }

  function closeUtility() {
    if (!utility) return;
    utility = "";
    const host = document.querySelector(".ph-payments-view");
    host?.querySelectorAll("[data-receipt-utility]").forEach(panel => { panel.hidden = true; });
    const record = host?.querySelector("[data-receipt-current]");
    if (record) record.hidden = false;
    document.getElementById("phPaymentSyncToggle")?.setAttribute("aria-expanded", "false");
  }

  async function view(read, q, isDetailOpen) {
    invalidateRegister();
    let pageFilter = filter;
    const token = registerOpening;
    const internalOnly = pageFilter === "internal";
    let requestFilters = { status: pageFilter === "all" || internalOnly ? "" : pageFilter, scope: internalOnly ? "internal" : "", q, sort: sort === "newest" ? "" : sort };
    let page, usedAggregate = false;
    try {
      ({ page, params: requestFilters } = await readRegister(read, { ...companyScope, ...requestFilters }));
      if (reviewSubset(pageFilter) && requestFilters.status === "review") {
        pageFilter = "review";
        usedAggregate = true;
      }
      if ((companyScope.env && companyScope.env !== page.company?.environment) || (companyScope.realmId && companyScope.realmId !== page.company?.realmId)) throw new Error("The QuickBooks company changed. Reopen the receipt register.");
    } catch (error) {
      if (token !== registerOpening) return html``;
      model = null;
      return html`${ui.heading("Payments", "QuickBooks receipt register")}${ui.panel("Payment register", ui.note(error.message || "The payment register is unavailable."),
        companyScope.realmId ? html`<a class="btn sm soft" href="${ui.link("payments")}">Open current company</a>` : ui.action("Try again", "payment-refresh"))}`;
    }

    if (token !== registerOpening) return html``;
    const chosen = () => String(selectedId || page.receipts?.[0]?.paymentId || "");
    const routeParams = new URLSearchParams(location.hash.split("?")[1]);
    const groupBookmark = routeParams.get("ownership") === "1" ? routeParams.get("payment") : null;
    const readDetail = id => id ? readReceipt(read, id, page.company, id === groupBookmark ||
      page.receipts?.some(receipt => String(receipt.paymentId) === id && opensOwnershipGroup(receipt, requestFilters))).then(detail => ({ detail }),
      error => ({ detailError: error.message || "The receipt is unavailable." })) : {};
    let selected = chosen(), selectionRevision = opening;
    const [response, readiness, capabilities] = await Promise.all([
      readDetail(selected),
      page.company?.environment === "production" && page.company?.status === "connected" ? read(url("/application-readiness", scoped(page.company))).catch(() => null) : null,
      page.company?.status === "connected" ? read(url("/capabilities", scoped(page.company))).catch(() => null) : null,
    ]);
    let currentEvidence = response;
    // A record can be selected while the register is refreshing. Keep the new selection in the refreshed view.
    while (token === registerOpening && selectionRevision !== opening) {
      selected = chosen();
      selectionRevision = opening;
      currentEvidence = await readDetail(selected);
    }
    if (token !== registerOpening) return html``;
    const { detail, detailError } = currentEvidence;
    const activeElement = document.activeElement;
    let restoreFocus = "";
    const sameCompany = model?.company?.environment === page.company?.environment &&
      model?.company?.realmId === page.company?.realmId;
    if (sameCompany && activeElement?.matches(".ph-payments-view .ph-receipt-row[data-id]")) {
      restoreFocus = `.ph-payments-view .ph-receipt-row[data-id="${CSS.escape(activeElement.dataset.id)}"]`;
    } else if (activeElement?.closest(".ph-payments-view [data-receipt-current]")) {
      if (activeElement.matches(".ph-back")) restoreFocus = "[data-receipt-current] .ph-back";
      if (activeElement.matches("#phDetailTitle")) restoreFocus = "[data-receipt-current] #phDetailTitle";
    }
    filter = pageFilter;
    selectedId = selected;
    model = { ...page, detail, selectionId: selectedId, readiness, capabilities, restoreFocus,
      exportFilter: { ...requestFilters, ...scoped(page.company) } };
    register = model;
    const covered = coverageConfirmed(page);
    const reviewQueue = pageFilter === "review" || reviewSubset(pageFilter);
    let empty = "Connect QuickBooks to load the receipt register.";
    if (page.company?.realmId) {
      if (q || pageFilter !== "all") empty = page.sync?.historyComplete === false || reviewQueue && !covered ? "No matching receipts loaded yet." : "No matching receipts.";
      else empty = covered ? "No receipts in the confirmed sync period." : "Receipt coverage is unconfirmed. Check for receipts.";
    }
    const company = page.company;
    const emptyRegister = page.receipts?.length ? "" : html`<div class="ph-empty-receipts">
      <span aria-hidden="true">${svg(q || pageFilter !== "all" ? "search" : "db")}</span>
      <p class="hint" role="status">${empty}</p>
      ${company?.realmId && !q && pageFilter !== "all" ? html`<div class="ph-empty-actions">
        ${ui.action("Show all receipts", "payment-filter", "all")}
        ${pageFilter === "review" && covered ? html`<a class="btn soft sm" href="#payment-hub">Check invoice holds in Today</a>` : ""}
      </div>` : ""}
    </div>`;
    const registerPanel = html`<section class="glass group iw-panel ph-receipts-list-panel" role="region" aria-label="Payment register">
        ${registerHeader(page, q, reviewQueue)}
        ${reviewQueue ? html`<div data-receipt-review-controls>${reviewControls(page, pageFilter)}</div>` : ""}
        ${usedAggregate ? ui.note("Showing all receipts in review. This review queue is unavailable.") : ""}
        ${pageFilter === "ownership" && company?.realmId ? ui.note("These QuickBooks customers may trade under a different name or have no wholesale account.") : ""}
        <div class="iw-list" data-receipt-list>${page.receipts?.length ? page.receipts.map(receipt => row(receipt, page.company, false, String(receipt.paymentId) === selectedId)) : emptyRegister}</div>
        <p class="hint iw-note" data-receipt-page-status role="status" hidden></p>
        ${page.nextCursor ? html`<div class="w-more">${ui.action("Load more receipts", "payment-more")}</div>` : ""}
        <div class="ph-receipts-footer">${company ? ui.action("Receipt controls", "payment-controls") : ""}${company?.realmId ? html`<button class="btn soft sm" type="button" aria-label="Export receipts" data-act="wh-invoice-payment-export">Export CSV</button>` : ""}
          ${company?.environment === "sandbox" && company.status === "connected" ? ui.action("Customer mapping", "payment-sandbox-mappings") : ""}</div>
      </section>`;
    const current = detail ? registerReceiptDetail(detail) : detailError ? receiptUnavailable(selectedId, detailError) : ui.panel("Payment receipt", ui.note("Select a receipt to see its details."));
    const selectedView = html`<div data-receipt-current ${utility ? raw("hidden") : ""}>${current}</div>
      ${utilityPane("totals", "Totals and export", "Receipt totals", html`<div class="ph-receipt-totals" data-receipt-summary>${totalContents(page, internalOnly, covered)}</div>
        ${company?.realmId ? html`<p class="hint">${ui.countLabel(page.count ?? 0, "matching receipt")} · ${company.currency || "GBP"}</p>${ui.action(html`${svg("dl")}Export receipts CSV`, "payment-export", "", true)}` : ""}`)}
      ${utilityPane("sync", "Receipt sync", company?.name || "QuickBooks Online", html`${coverage(page)}${company ? ui.action("Receipt controls", "payment-controls") : ""}`)}
      ${company ? utilityPane("controls", "Receipt controls", company.name || "QuickBooks Online", receiptSettings(company, capabilities, readiness)) : ""}
      ${company?.environment === "production" ? utilityPane("approval", "Review Live approval", company.name || "QuickBooks Online", applicationApproval(company, readiness)) : ""}`;
    return html`<div class="ph-payments-view">${ui.register(registerPanel, selectedView, isDetailOpen() || Boolean(utility))}</div>`;
  }

  function nextPageRequest(current, cursor) {
    const controller = new AbortController();
    const promise = api("GET", url("", { ...current.exportFilter, cursor }), undefined, controller.signal);
    return { controller, promise };
  }

  function prefetchNextPage(button) {
    const current = register, cursor = current?.nextCursor;
    if (!cursor || !current.company?.realmId || current.exportFilter.q || current.exportFilter.sort || loadingMore ||
        document.hidden || document.documentElement.hasAttribute("data-hide-figures") ||
        button.disabled || !button.getClientRects().length || current.prefetchedCursor === cursor) return;
    current.prefetchedCursor = cursor;
    const entry = prefetched = { ...nextPageRequest(current, cursor), register:current, cursor, route:location.hash,
      expires:performance.now() + prefetchAge };
    entry.timeout = setTimeout(() => clearPrefetch(entry), prefetchAge);
    entry.promise.catch(() => { if (prefetched === entry) clearPrefetch(entry); });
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
    const warm = prefetched;
    const reusable = warm?.register === current && warm.cursor === cursor && warm.route === route &&
      warm.expires > performance.now() && !document.hidden && !document.documentElement.hasAttribute("data-hide-figures");
    clearPrefetch(warm, !reusable);
    const { controller, promise } = reusable ? warm : nextPageRequest(current, cursor);
    loadingMore = controller;
    const active = () => register === current && trigger.isConnected && location.hash === route;
    const message = text => {
      notice.hidden = !text;
      notice.textContent = text;
    };
    trigger.setAttribute("aria-disabled", "true");
    list.setAttribute("aria-busy", "true");
    message("");
    try {
      const next = await promise;
      if (!active()) return;
      if (next.company?.environment !== current.company?.environment || next.company?.realmId !== current.company?.realmId) {
        throw new Error("The QuickBooks company changed. Reopen the receipt register.");
      }
      const counts = reviewCounts(next, current.exportFilter.status);
      if (reviewSubset(current.exportFilter.status) && !counts) throw new Error("This review queue is unavailable. Open In review to see all receipt reviews.");
      const seen = new Set(current.receipts.map(receipt => receipt.paymentId));
      const added = next.receipts.filter(receipt => {
        if (seen.has(receipt.paymentId)) return false;
        seen.add(receipt.paymentId);
        return true;
      });
      const template = document.createElement("template");
      put(template, html`${added.map(receipt => row(receipt, current.company, false, String(receipt.paymentId) === current.selectionId))}`);
      const first = template.content.firstElementChild;
      if (first) list.querySelector(".ph-empty-receipts")?.remove();
      list.append(template.content);
      Object.assign(current, { receipts: current.receipts.concat(added), summary: next.summary, totals: next.totals, count: next.count,
        nextCursor: next.nextCursor, accountEvidence: next.accountEvidence });
      put(count, registerCount(next.count));
      const summary = workspace.querySelector("[data-receipt-summary]");
      const action = coverageActions.get(workspace.querySelector(".ph-coverage"));
      const covered = (action?.summaryConfirmed() ?? coverageConfirmed(current)) && coverageConfirmed(next);
      if (summary) put(summary, totalContents(current, filter === "internal", covered));
      if (counts) for (const button of host.querySelectorAll('[data-act="wh-invoice-payment-review-filter"]')) {
        button.querySelector("strong").textContent = counts[button.dataset.id].toLocaleString("en-GB");
      }
      const scope = host.querySelector("[data-review-count-scope]");
      if (scope) scope.hidden = covered;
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

  function confirmReservation(data, preview, back, refresh) {
    const { receipt, company } = data;
    const value = pence => ui.privateValue(amount(pence, currency(receipt, company)));
    const label = `Reserve ${amount(preview.amountPence, currency(receipt, company))}`;
    show(html`<form class="wi-sheet wi-workflow w-sensitive" id="phReceiptReview">${title("Reserve for order", `${name(receipt)} · Receipt #${receipt.paymentId}`)}
      <div class="wi-body">
        <div class="wi-workflow-note"><strong>Order belongs to ${ui.privateValue(name(receipt))}</strong></div>
        ${ui.keyValues([["Order reference", ui.privateValue(preview.orderReference)], ["Available now", value(preview.availablePence)],
          ["Order total", value(preview.orderTotalPence)], ["To reserve", value(preview.amountPence)], ["Credit remaining", value(preview.remainingPence)]])}
      </div>${footer(ui.privateValue(label), "Edit order")}</form>`, async (event, _element, form) => {
      if (event !== "submit" || document.documentElement.hasAttribute("data-hide-figures")) return;
      await busy(form, async () => {
        await api("POST", url(resource(receipt.paymentId, "/reserve"), scoped(company)), { version:receipt.version, orderId:preview.orderId,
          orderVersion:preview.orderVersion, expectedPence:preview.amountPence, expectedAvailablePence:preview.availablePence });
        toast("Payment reserved.");
        closeSheet();
        await refresh();
      });
    }, back);
  }

  function confirmation(action, id, data, refresh, orderDraft) {
    const { receipt, company } = data;
    const reservation = receipt.reservations?.find(entry => String(entry.id) === id);
    const text = {
      reserve: ["Reserve for order", "Enter the exact order reference or ID. The Hub checks the verified customer, the order and any linked invoice to determine how much can be reserved.", "Review reservation"],
      release: ["Release reservation", "Release the hold on this order. Any existing QuickBooks allocation stays in place.", "Release reservation"],
      reconcile: ["Check QuickBooks", "Refresh the receipt and check for changes to its allocation to the linked invoice.", "Check QuickBooks"],
      "refresh-original": ["Check QuickBooks", "Refresh the original receipt and its recorded allocations in the selected QuickBooks company.", "Check QuickBooks"],
      apply: ["Apply existing payment", "Apply the reserved amount from this QuickBooks receipt to the verified invoice covering its order.", "Apply payment"],
      review: ["Review payment match", receipt.reason || "Check the company, customer and exact order reference before recording a match.", ""],
    }[action];
    const figures = {
      reserve: [["Available on this receipt", receipt.availablePence]],
      release: [["Amount to release", reservation?.amountPence], ...(receipt.status === "reserved" && reservation?.status === "reserved" && Number.isSafeInteger(receipt.availablePence)
        ? [["Available credit", receipt.availablePence], ["Credit after release", receipt.availablePence + reservation.amountPence]] : [])],
      reconcile: [["Reserved for this order", reservation?.amountPence],
        ...(reservation?.appliedPence > 0 ? [["Previously applied", reservation.appliedPence]] : [])],
      "refresh-original": [["Receipt total", receipt.totalPence], ["Unapplied in QuickBooks", receipt.unappliedPence]],
      apply: [["Amount to apply", reservation?.amountPence], ["Remaining credit", receipt.availablePence]],
      review: [["Receipt total", receipt.totalPence]],
    }[action];
    const back = () => closeSheet();
    const ownerMatch = action === "review" && needsOwnerReview(receipt) && company?.status === "connected";
    const reopen = () => confirmation(action, id, data, refresh);
    const closeAfterMatch = async () => { toast("QuickBooks customer link confirmed."); closeSheet(); await refresh(); };
    const privacy = document.documentElement.hasAttribute("data-hide-figures");
    const initialOrderReference = privacy ? "" : orderDraft ?? receipt.reference ?? "";
    const form = show(html`<form class="wi-sheet wi-workflow w-sensitive" id="phReceiptReview">${title(text[0], `${name(receipt)} · Receipt #${receipt.paymentId}`)}
      <div class="wi-body">${ui.keyValues([["Company", company?.name || company?.realmId || "Unavailable"], ["QuickBooks customer", ui.privateValue(receipt.customerName || "Unverified")],
        ...(receipt.customerId ? [["QuickBooks customer ID", ui.privateValue(receipt.customerId)]] : []),
        ["Receipt", ui.privateValue(reference(receipt))],
        ...figures.map(([label, pence]) => [label, ui.privateValue(amountStatus(amount(Number.isSafeInteger(pence) ? pence : null, currency(receipt, company))))]),
        ...(reservation ? [["Order", ui.privateValue(reservation.orderReference || reservation.orderId)]] : []),
        ...(reservation?.invoiceId ? [["Invoice", ui.privateValue(reservation.invoiceNumber || reservation.invoiceId)]] : [])])}
        <p class="hint">${action === "review" && receipt.reason ? ui.privateValue(text[1]) : text[1]}</p>
        ${ownerMatch ? html`<button type="button" class="btn soft sm" data-sheet="ph-review-owner">${company.environment === "production" ? "Confirm customer match" : "Review Sandbox mappings"}</button>`
          : action === "review" ? html`<a class="btn soft sm" href="#settings/quickbooks">QuickBooks settings</a>` : ""}
        ${action === "reconcile" && !data.applyEnabled && reservation?.invoiceId && !receipt.internalShop && reservation.status === "reserved"
          ? html`<p class="hint">If you applied the receipt in QuickBooks, use this check to confirm the allocation.</p>` : ""}
        ${action === "reserve" ? field("Order reference or ID", html`<input name="orderId" maxlength="80" required autocomplete="off" value="${initialOrderReference}" ${privacy ? raw("disabled") : ""}>`) : ""}
      </div>${footer(text[2], "Back")}</form>`, async (event, _element, form) => {
      if (event === "ph-review-owner" && ownerMatch) {
        await busy(form, () => company.environment === "production" ? reviewReceiptMatch(data, reopen, closeAfterMatch, ui.privateValue) : openSandboxMappings(reopen));
        return;
      }
      if (event !== "submit" || !text[2]) return;
      await busy(form, async () => {
        const payload = { version: receipt.version };
        if (action === "reserve") {
          if (document.documentElement.hasAttribute("data-hide-figures")) throw new Error("Show figures to review the order reservation.");
          const orderId = form.elements.orderId.value.trim();
          const preview = await api("POST", url(resource(receipt.paymentId, "/reserve-preview"), scoped(company)), { ...payload, orderId });
          if (form.isConnected) confirmReservation(data, preview, () => confirmation(action, id, data, refresh, orderId), refresh);
          return;
        }
        if (reservation) Object.assign(payload, { reservationId: reservation.id, reservationVersion: reservation.version });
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
        const message = action === "release" ? "Reservation released."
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
    if (orderInput) {
      const observer = new MutationObserver(() => {
        if (!form.isConnected) observer.disconnect();
        else if (document.documentElement.hasAttribute("data-hide-figures")) {
          orderInput.value = "";
          orderInput.defaultValue = "";
          orderInput.disabled = true;
        } else if (orderInput.disabled) {
          orderInput.disabled = false;
        }
      });
      observer.observe(document.documentElement, { attributeFilter: ["data-hide-figures"] });
      observer.observe(form.parentElement, { childList: true });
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
    const sandbox = company.environment === "sandbox";
    const pilot = sandbox ? "Sandbox pilot" : "Live application";
    const enabled = sandbox ? capabilities?.sandboxApply : readiness?.enabled;
    const pilotStatus = company.status !== "connected" ? "" : `${pilot} ${typeof enabled === "boolean" ? enabled ? "on" : "off" : "status unavailable"}`;
    const currentCompany = `${company.name || "QuickBooks Online"} · ${sandbox ? "Sandbox" : "Live"}`;
    const otherEnvironment = sandbox ? "production" : "sandbox";
    const otherCompany = sandbox ? "Live QuickBooks company" : "QuickBooks Sandbox";
    const liveAction = readiness?.canPause && enabled ? "payment-pause" : readiness?.canApprove ? "payment-approval" : "";
    const switchRow = (label, description, on, action, accessible = label) => html`<div class="ph-control-switch-row"><div><strong>${label}</strong><p class="hint">${description}</p></div>
      <button class="ph-control-switch" type="button" role="switch" aria-label="${accessible}" aria-checked="${String(Boolean(on))}" data-act="${action && `wh-invoice-${action}`}" ${action ? "" : raw("disabled")}><span aria-hidden="true"></span></button></div>`;
    return html`<div class="ph-receipt-settings">
      <p class="hint">QuickBooks · ${sandbox ? "Sandbox" : "Live environment"}</p>
      ${field("Receipt company", html`<select data-payment-company><option value="${company.environment}" selected>${currentCompany}</option><option value="${otherEnvironment}">${otherCompany}</option></select>`)}
      ${switchRow("Automatic reservations", "Reserve only for verified order references.", capabilities?.autoReserve, capabilities ? "payment-capabilities" : "")}
      ${switchRow(pilot, pilotStatus || "Apply an existing reserved payment after approval.", enabled, sandbox && capabilities ? "payment-capabilities" : liveAction)}
      ${readiness?.reason ? html`<div class="ph-receipt-proof ph-receipt-proof-warning">${svg("warn")}<div>
        <strong>${readiness.canApprove ? "Live application is off" : "Live application eligibility"}</strong><p>${readiness.reason}</p></div></div>` : ""}
      <a class="btn" href="${ui.link("payments", { env:otherEnvironment })}">View ${sandbox ? "Live" : "Sandbox"} receipts</a>
      ${capabilities ? ui.action("Review reservation rules", "payment-capabilities") : ""}
      ${readiness && (!readiness.enabled || readiness.canApproveSplit) ? ui.action("Review Live approval", "payment-approval") : ""}
      ${readiness?.canPause && readiness.enabled ? ui.action("Pause Live application", "payment-pause") : ""}
    </div>`;
  }

  function applicationApproval(company, readiness) {
    const canApprove = readiness?.canApprove;
    return html`<p class="hint">Live QuickBooks company · ${company.currency || "GBP"}</p>
      ${ui.keyValues([["Sandbox pilot", readiness?.proofId ? ui.tag("Confirmed", "ok") : ui.tag("Pending confirmation", "warn")],
        ["Company readiness", canApprove ? ui.tag("Verified", "ok") : ui.tag("Pending review", "warn")],
        ["Application scope", "Existing reserved funds for a verified invoice and order"],
        ["Direct invoice splits", readiness?.splitEnabled ? ui.tag("Enabled", "ok") : "Off"]])}
      <div class="ph-receipt-proof ph-receipt-proof-warning">${svg("shield")}<div><strong>${readiness?.enabled ? "Live application is on" : "Live application is off"}</strong>
        <p>${readiness?.reason || "You can pause payment application for this company in Receipt controls."}</p></div></div>
      ${canApprove ? html`<form class="wi-body ph-receipt-approval" data-receipt-approval-form>
        <label class="wi-check"><input type="checkbox" name="confirmed" required><span>I have reviewed the company and payment rules.</span></label>
        ${readiness.canApproveSplit ? html`<label class="wi-check"><input type="checkbox" name="allowSplit" ${readiness.splitEnabled ? raw("checked") : ""}><span>Approve direct splits for receipts with exact invoice references.</span></label>` : ""}
        <p class="err" id="wiError" role="alert"></p><button type="submit" class="btn" disabled>Authorise Live application</button></form>` : html`<button type="button" class="btn" disabled>Authorise Live application</button>`}
      ${ui.action("Back to controls", "payment-controls")}`;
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

  function reviewApplicationPause({ company, readiness }) {
    const back = () => closeSheet();
    show(html`<form class="wi-sheet wi-workflow w-sensitive">${title("Pause Live payment application")}
      <div class="wi-body"><p class="hint">Pause new applications for this Live company. You can still check existing applications in QuickBooks.</p>
        ${ui.keyValues([["Company", company.name || company.realmId], ["Environment", "Live"], ["Currency", company.currency || "GBP"]])}
        <label class="wi-check"><input type="checkbox" required name="confirmed"><span>I confirm that new applications should pause for this company.</span></label>
      </div>${footer("Pause Live application", "Back")}</form>`, async (event, _element, form) => {
      if (event !== "submit" || !form.elements.confirmed.checked) return;
      await saveApplicationSetting(form, { company, readiness }, true, async () => {
        closeSheet();
        await reload();
      });
    }, back);
  }

  async function saveApplicationSetting(form, { company, readiness }, pause, done) {
    await busy(form, async () => {
      await api("POST", url(pause ? "/application-pause" : "/application-approve", scoped(company)), {
        confirmed: true, connectionVersion: readiness.connectionVersion, approvalVersion: readiness.approvalVersion,
        ...(!pause ? { proofId: readiness.proofId, settingsVersion: readiness.settingsVersion, readinessFingerprint: readiness.readinessFingerprint,
          ...(form.elements.allowSplit?.checked ? { allowSplit:true, splitProofId:readiness.splitProofId } : {}) } : {}),
      });
      toast(pause ? "Live payment application paused for this company." : "Live payment application approved for this company.");
      await done();
    });
  }

  async function act(action, id, trigger, { openDetail, closeDetail, openAfterSearch, startToday } = {}) {
    if (action === "today-payment") { await startToday(id, trigger); return true; }
    if (!action.startsWith("payment-")) return false;
    if (action === "payment-filter" || action === "payment-review-filter") {
      const keyboard = trigger?.matches(":focus-visible"), route = location.hash;
      filter = availableFilters.has(id) ? id : "all";
      closeUtility();
      selectedId = "";
      invalidateRegister();
      const shown = await reload();
      if (shown && keyboard && location.hash === route && reviewSubset(id) && filter === "review" && document.activeElement?.id === "main") {
        document.querySelector('[data-act="wh-invoice-payment-filter"][data-id="review"]')?.focus({ preventScroll: true });
      }
      return true;
    }
    if (action === "payment-filters") {
      const options = trigger?.closest(".ph-receipts-header")?.querySelector("[data-payment-filters]");
      if (options) {
        options.hidden = !(advanced = options.hidden);
        trigger.setAttribute("aria-expanded", String(advanced));
      }
      return true;
    }
    if (action === "payment-sync-open" || action === "payment-totals" || action === "payment-controls" || action === "payment-approval") {
      const mode = action === "payment-sync-open" ? "sync" : action.slice("payment-".length);
      if (utility === mode && trigger?.closest(".ph-register-queue,.ph-mast")) { closeDetail?.(); return true; }
      const panel = document.getElementById(receiptTools[mode]);
      if (!panel) return true;
      const queue = panel.closest(".ph-register");
      utility = mode;
      queue.querySelectorAll("[data-receipt-utility]").forEach(tool => { tool.hidden = tool !== panel; });
      queue.querySelector("[data-receipt-current]").hidden = true;
      const selected = [...queue.querySelectorAll('[data-act="wh-invoice-payment-select"]')].find(row => row.dataset.id === selectedId);
      openDetail?.(selected || trigger);
      if (panel.querySelector(".ph-back")?.getClientRects().length) queue.scrollIntoView({ block:"start" });
      panel.querySelector(".ph-receipt-utility-title")?.focus({ preventScroll:true });
      document.getElementById("phPaymentSyncToggle")?.setAttribute("aria-expanded", String(mode === "sync"));
      return true;
    }
    if (action === "payment-export") {
      if (model?.company?.realmId && !document.documentElement.hasAttribute("data-hide-figures")) exportRegister(model);
      return true;
    }
    if (action === "payment-refresh") { if (utility) closeDetail?.(); await reload(); return true; }
    if (action === "payment-capabilities") { if (model?.capabilities) reviewCapabilities(model); return true; }
    if (action === "payment-pause") { if (model?.readiness?.canPause) reviewApplicationPause(model); return true; }
    if (action === "payment-sandbox-mappings") { if (model?.company?.environment === "sandbox") await openSandboxMappings(closeSheet); return true; }
    if (action === "payment-next") {
      const row = [...(trigger?.closest(".ph-register")?.querySelectorAll('[data-act="wh-invoice-payment-select"]') || [])].find(entry => entry.dataset.id === id);
      if (row) await act("payment-select", id, row, { openDetail, closeDetail, openAfterSearch });
      return true;
    }
    if (["payment-ownership-receipt", "payment-ownership-back", "payment-ownership-more", "payment-ownership-confirm"].includes(action)) {
      const current = model, data = current?.detail, group = data?.ownershipGroup;
      const pane = trigger?.closest("[data-receipt-current]");
      if (!group || !pane || trigger.disabled) return true;
      const request = ++opening;
      const active = () => opening === request && model === current && pane.isConnected;
      trigger.disabled = true;
      try {
        if (action === "payment-ownership-back") {
          ui.finishDetail(pane, ownershipDetail(data));
          [...pane.querySelectorAll("[data-act='wh-invoice-payment-ownership-receipt']")]
            .find(button => button.dataset.id === current.inspectedReceipt)?.focus({ preventScroll: true });
        } else if (action === "payment-ownership-receipt") {
          const detail = await api("GET", url(resource(id), scoped(data.company)));
          if (!active()) return true;
          if (detail.receipt.customerId !== group.customerId || detail.receipt.internalShop) throw new Error("The receipt customer changed. Reopen the review.");
          current.inspectedReceipt = id;
          ui.finishDetail(pane, receiptDetail(detail, undefined, { ownershipBack: true }));
        } else if (action === "payment-ownership-more" && group.nextOffset != null) {
          const next = await api("GET", url(resource(data.receipt.paymentId, "/ownership"), { ...scoped(data.company), offset: group.nextOffset }));
          if (!active()) return true;
          if (next.customerId !== group.customerId || next.count !== group.count) throw new Error("The affected receipts changed. Reopen the review.");
          Object.assign(group, next, { receipts: [...new Map([...group.receipts, ...next.receipts].map(item => [item.paymentId, item])).values()] });
          ui.finishDetail(pane, ownershipDetail(data));
          [...pane.querySelectorAll("[data-act='wh-invoice-payment-ownership-receipt']")]
            .find(button => button.dataset.id === String(next.receipts[0]?.paymentId))?.focus({ preventScroll: true });
        } else if (action === "payment-ownership-confirm" && id === String(group.confirmationId)) {
          // Say at once that the tap registered (the owner's report, 12 Dec 2026).
          if (!trigger.dataset.label) trigger.dataset.label = trigger.textContent;
          trigger.textContent = "Opening…";
          trigger.setAttribute("aria-busy", "true");
          if (data.company.environment === "sandbox") await openSandboxMappings(closeSheet);
          else {
            const evidence = id === String(data.receipt.paymentId) ? data : await api("GET", url(resource(id), scoped(data.company)));
            if (!active()) return true;
            if (evidence.receipt.customerId !== group.customerId || !needsOwnerReview(evidence.receipt)) throw new Error("The ownership decision changed. Reopen the review.");
            await reviewReceiptMatch({ ...evidence, ownershipGroup: group }, closeSheet, async () => {
              toast("Customer ownership verified.");
              closeSheet();
              if (!active()) return;
              selectedId = "";
              closeDetail?.();
              await reload();
            }, maskReceiptValue);
          }
        }
      } catch (problem) { if (active()) toast(problem.message); }
      finally {
        if (trigger.isConnected) trigger.disabled = false;
        if (trigger.dataset.label) { trigger.textContent = trigger.dataset.label; delete trigger.dataset.label; trigger.removeAttribute("aria-busy"); }
      }
      return true;
    }
    if (action === "payment-select") {
      const pane = trigger?.closest(".ph-register")?.querySelector(".ph-register-detail");
      const preview = pane?.querySelector("[data-receipt-current]");
      const current = model, company = current?.company;
      if (!preview || !company) return true;
      closeUtility();
      const request = ++opening;
      selectedId = current.selectionId = id;
      if (!openAfterSearch && String(current.detail?.receipt?.paymentId) === id) {
        openDetail(trigger);
        return true;
      }

      current.detail = null;
      put(preview, paymentDetail({ title: "Loading receipt…", publicTitle: true, body: "" }));
      preview.setAttribute("aria-busy", "true");
      pane.setAttribute("aria-busy", "true");
      openDetail(trigger);
      if (openAfterSearch) { await openAfterSearch(); return true; }

      const isCurrent = () => request === opening && model === current && preview.isConnected;
      let content;
      try {
        const grouped = current.receipts?.some(receipt => String(receipt.paymentId) === id && opensOwnershipGroup(receipt, current.exportFilter));
        const detail = await readReceipt(target => api("GET", target), id, company, grouped);
        if (!isCurrent()) return true;
        content = registerReceiptDetail(detail);
        current.detail = detail;
      } catch (error) {
        if (!isCurrent()) return true;
        content = receiptUnavailable(id, error.message || "The receipt is unavailable.");
      }
      ui.finishDetail(preview, content);
      pane.removeAttribute("aria-busy");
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
    if (await allocation?.act(action, model?.detail, reload, trigger)) return true;
    if (action === "payment-verify-credit") {
      const data = model?.detail;
      if (trigger?.isConnected && !trigger.disabled && data && canVerifyCredit(data.receipt, data.company)) {
        trigger.disabled = true;
        try {
          await reviewReceiptMatch(data, closeSheet, async () => {
            toast("Customer ownership verified.");
            closeSheet();
            await reload();
          }, ui.privateValue, true);
        } catch (problem) { toast(problem.message); }
        finally { if (trigger.isConnected) trigger.disabled = false; }
      }
      return true;
    }
    const operation = action.slice("payment-".length);
    if (["reserve", "release", "reconcile", "apply", "review", "refresh-original"].includes(operation)) {
      if (trigger?.isConnected && model?.detail && !(model.detail.receipt.internalShop && ["reserve", "apply", "review"].includes(operation))) confirmation(operation, id, model.detail, reload);
      return true;
    }
    return true;
  }

  return { view, review, reviewCounts, search, row, coverage, mountCoverage, act, receiptDetail, closeUtility,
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
    select(id, nextFilter = "all", scope = {}) {
      selectedId = id; filter = availableFilters.has(nextFilter) ? nextFilter : "all"; sort = "newest"; advanced = false;
      const tool = new URLSearchParams(location.hash.split("?")[1]).get("tool");
      utility = Object.keys(receiptTools).find(key => `receipt-${key}` === tool) || "";
      companyScope = registerScope(scope); model = null; invalidateRegister();
    },
    resetSearch() { selectedId = ""; invalidateRegister(); },
    state: () => ({ filter, sort, advanced, utility, selectedId, companyScope }),
    restore(saved = {}) { filter = saved.filter || "all"; sort = saved.sort || "newest"; advanced = Boolean(saved.advanced); utility = saved.utility || ""; selectedId = saved.selectedId || ""; companyScope = saved.companyScope || {}; model = null; invalidateRegister(); },
  };
};
