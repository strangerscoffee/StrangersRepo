// Payment Hub shares Admin controls and the existing invoice workflow sheets.
window.WholesaleInvoiceWorkspace = function ({ api, html, raw, svg, put, title, footer, field, show, busy, reload, closeSheet, toast, revealFigures,
  money, date, today, checked, openInvoice, openReminder, openBillingReview, orderDetail, renderInvoice }) {
  const root = "/api/admin/wholesale/invoicing";
  const tabs = [["today", "Today"], ["invoices", "Invoices"], ["payments", "Payments"], ["reconciliation", "Reconciliation"]];
  const defaultMonth = () => today().slice(0, 7);
  const monthName = (value) => new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(value + "-15T00:00:00Z"));
  const scheduleLabel = (value) => value === "monthly" ? "Monthly" : "On dispatch";
  const stages = { issue: "Issue invoices", export: "Issue and post to QuickBooks", email: "Issue, post and email" };
  const statementPath = (id) => root + "/accounts/" + encodeURIComponent(id) + "/statement";
  let active = "today", accountId = "", accountSearch = "", directory = null, searchTimer, accountSheetRequest = 0, statementRequest = 0;
  let reviewMonth = "", reviewData = null, reviewRequest = 0;
  let picker = null;
  let todayData, todayRequest = 0, recoveryReview, receipts, todayFilter = "all", todaySelection;
  const done = async () => { closeSheet(); await reload(); };
  const accountEndpoint = (id) => root + "/accounts/" + encodeURIComponent(id);
  const crmBillingPath = (id) => "#payment-hub/invoices?" + new URLSearchParams({ tool: "account", customer: id, branch: "all" });
  const crmDirectory = "#crm/customers?source=wholesale";
  const workspaceAccountsPath = (search, after = "") => root + "/accounts?workspace=1&q=" + encodeURIComponent(search) +
    (after ? "&after=" + encodeURIComponent(after) : "");
  const batchEndpoint = (id) => root + "/batches/" + encodeURIComponent(id);
  const query = (value) => encodeURIComponent(value || "");
  const countLabel = (number, label) => number + " " + label + (number === 1 ? "" : "s");

  const action = (label, name, id = "", primary = false) => html`<button class="btn ${primary ? "" : "soft"} sm" type="button" data-act="wh-invoice-${name}" data-id="${id}">${label}</button>`;
  const inSheet = (label, name, id = "", primary = false) => html`<button class="btn ${primary ? "" : "soft"} sm" type="button" data-sheet="${name}" data-id="${id}">${label}</button>`;
  const tag = (label, tone = "") => html`<span class="pill ${tone}">${label}</span>`;
  const stat = (label, value, note) => html`<div class="stat glass"><span class="k">${label}</span><span class="v num">${privateValue(value)}</span>${note ? html`<span class="s">${note}</span>` : ""}</div>`;
  const stats = (entries) => html`<div class="stats wi-stats iw-stats">${entries.map(entry => stat(...entry))}</div>`;
  const heading = (name, detail, controls = "") => html`<header class="iw-heading"><div><h2>${name}</h2>${detail ? html`<p class="hint">${detail}</p>` : ""}</div>${controls}</header>`;
  const panel = (name, body, extra = "") => html`<section class="glass group iw-panel"><header><h3>${name}</h3>${extra}</header>${body}</section>`;
  const note = (text) => html`<p class="hint iw-note">${text}</p>`;
  const split = (left, right, css = "") => html`<div class="iw-split ${css}"><div class="iw-stack">${left}</div><div class="iw-stack">${right}</div></div>`;
  const keyValues = (entries) => html`<dl class="iw-pairs">${entries.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}</dl>`;
  const item = (name, detail, icon, tone, control) => html`<div class="item has-action iw-item"><span class="ic ${tone}">${svg(icon)}</span><div class="tx"><b>${name}</b><span>${detail}</span></div><div class="iw-item-action">${control}</div></div>`;

  const link = (view, values = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) if (value) params.set(key, value);
    return "#payment-hub" + (view === "today" ? "" : `/${view}`) + (params.size ? `?${params}` : "");
  };
  const filters = (choices, current, name, label) => html`<div class="ph-filters w-queue-controls" role="group" aria-label="${label}">${choices.map(([id, label]) => html`<button class="btn sm soft" type="button" data-act="wh-invoice-${name}" data-id="${id}" aria-pressed="${String(current === id)}">${label}</button>`)}</div>`;
  const balances = entries => html`<dl class="ph-balances">${entries.map(([label, value]) => html`<div><dt>${label}</dt><dd>${privateValue(value)}</dd></div>`)}</dl>`;
  const detail = ({ title, subtitle, status, back = "Back to work queue", stickyBack = false, body, actions, actionClass = "", publicTitle = false }) => {
    const backButton = html`<button type="button" class="btn soft sm ph-back" data-act="wh-invoice-detail-back">${svg("chev")}${back}</button>`;
    return html`<section class="glass group iw-panel ph-record-detail" aria-labelledby="phDetailTitle">
      ${stickyBack ? html`<div class="ph-backbar">${backButton}</div>` : ""}
      <header>${stickyBack ? "" : backButton}
        <div><h3 id="phDetailTitle" tabindex="-1">${publicTitle ? title : privateValue(title)}</h3>${subtitle ? html`<p class="hint ph-detail-subtitle">${privateValue(subtitle)}</p>` : ""}</div>${status || ""}</header>
      ${body || actions ? html`<div class="iw-panel-body">${body}${actions ? html`<div class="ph-record-actions ${actionClass}">${actions}</div>` : ""}</div>` : ""}
    </section>`;
  };
  const register = (queue, selection, open = false) => html`<div class="iw-register ph-register${open ? " ph-detail-open" : ""}"><div class="ph-register-queue">${queue}</div><div class="iw-stack iw-register-context ph-register-detail">${selection}</div></div>`;
  const row = ({ name, detail, amount, status, classification, tone = "acc", icon = "doc", action, id, className = "", selected = false }) => html`<button class="item ph-row ${className}" type="button" data-act="wh-invoice-${action}" data-id="${id}" data-ph-row ${selected ? raw('data-selected="true" aria-current="true"') : ""}>
    <span class="ic ${tone}">${svg(icon)}</span><span class="tx"><b>${privateValue(name)}</b>${detail ? html`<span>${privateValue(detail)}</span>` : ""}</span>
    <span class="ph-row-end">${amount ? html`<strong class="num">${privateValue(amount)}</strong>` : ""}${status ? tag(status, tone) : ""}${classification ? tag(classification) : ""}</span><span class="chev">${svg("chev")}</span></button>`;
  function finishDetail(pane, content) {
    const active = document.activeElement;
    const restore = pane.contains(active) ? (active.matches(".ph-back") ? ".ph-back" : "#phDetailTitle") : "";
    put(pane, content);
    pane.removeAttribute("aria-busy");
    if (restore) pane.querySelector(restore)?.focus({ preventScroll: true });
  }
  const ui = { action, tag, stats, heading, panel, note, keyValues, privateValue: (value) => privateValue(value), register, filters, balances, detail, finishDetail, row, link, accountLink: crmBillingPath, countLabel };

  function nav(search, view = active) {
    const reconciliation = view === "reconciliation";
    return html`<div class="iw-navigation">
      <nav class="seg iw-tabs" aria-label="Payment Hub views">${tabs.map(([id, label]) => html`<a class="btn sm" href="${link(id)}" aria-current="${view === id ? "page" : "false"}" aria-pressed="${String(view === id)}" data-act="wh-invoice-view" data-id="${id}">${label}</a>`)}</nav>
      <label class="iw-view-picker field"><span class="sc-sr-only">Payment Hub view</span><select id="iwView" class="wi-picker">${tabs.map(([id, label]) => html`<option value="${id}" ${view === id ? raw("selected") : ""}>${label}</option>`)}</select></label>
      ${search === undefined ? "" : html`<label class="search ph-search">${svg("search")}<input id="wiSearch" type="search" aria-label="${reconciliation ? "Filter CSV exports and receipts in review" : "Search Payment Hub"}" placeholder="${reconciliation ? "Filter CSVs and receipt review" : "Search business or reference"}" maxlength="120" value="${search}"></label>`}
    </div>`;
  }

  const recoveryStates = {
    unconfirmed: ["Posting unconfirmed", "Check whether QuickBooks received the original invoice.", "QuickBooks posting unconfirmed", "Pending"],
    unavailable: ["QuickBooks unavailable", "QuickBooks could not be reached. Check again when it’s available.", "QuickBooks unavailable", "Pending"],
    unresolved: ["Posting still unconfirmed", "The check did not verify that QuickBooks received or rejected the original invoice.", "Posting still unconfirmed", "Pending"],
    retryable: ["Ready to retry", "QuickBooks rejected the original posting. You can retry the same invoice.", "Original posting rejected", "Ready to retry"],
    retrying: ["Retry requested", "QuickBooks posting is in progress. Check for the result here.", "Retry requested", "In progress"],
    linked: ["Linked to existing invoice", "An existing QuickBooks invoice matched the original posting request and was linked.", "Linked to existing QuickBooks invoice", "Linked"],
    posted: ["Posted to QuickBooks", "QuickBooks posted the invoice from the original request and linked it to your records.", "Posted to QuickBooks", "Posted"],
  };
  const recoveryActivity = {
    attempted: "Original QuickBooks posting attempted",
    unavailable: "QuickBooks check unavailable",
    unresolved: "QuickBooks check left posting unconfirmed",
    retryable: "QuickBooks rejected the original posting",
    retrying: "Retry requested for the original invoice",
    linked: "Existing QuickBooks invoice found and linked",
    posted: "Retry posted and linked the invoice",
  };
  const emailLabels = { pending: "Pending", sending: "Sending", sent: "Sent", unconfirmed: "Unconfirmed", not_requested: "Not requested" };
  const recoveryDone = (entry) => ["linked", "posted"].includes(entry.state);
  const recoveryLabel = (entry) => entry.state === "retryable" && entry.canRetry !== true
    ? ["Retry unavailable", "QuickBooks rejected the original posting. A retry is unavailable for this invoice.", "Original posting rejected", "On hold"]
    : recoveryStates[entry.state] || recoveryStates.unconfirmed;
  const recoveryRows = (data) => [...data.issues, ...(data.resolved || [])].filter(row => row.recovery);
  const recoveryRow = (data, id) => recoveryRows(data).find(row => String(row.recovery.exportId) === id);
  const invoiceNumber = (number) => number ? "#" + String(number).replace(/^#/, "") : "Unavailable";
  const privateValue = (value) => html`<span class="iw-recovery-value ph-private"><span class="iw-recovery-private ph-private-value">${value}</span><span class="iw-recovery-hidden ph-private-mask">Hidden</span></span>`;
  const recoveryTime = (value) => html`<time datetime="${new Date(value).toISOString()}">${checked(value)}</time>`;
  const recoveryPath = (id, suffix = "") => "/api/admin/wholesale/quickbooks/exports/" + encodeURIComponent(id) + "/recovery" + suffix + "?environment=production";
  const recoveryButton = (label, name, id, primary = false) => html`<button type="button" class="btn ${primary ? "" : "soft"} sm"
    data-act="wh-invoice-recovery-${name}" data-id="${id}">${label}</button>`;

  function recoveryItem(row, model, review) {
    const entry = row.recovery, id = String(entry.exportId), done = recoveryDone(entry), selected = review?.id === id;
    const status = recoveryLabel(entry)[2];
    return html`<div class="iw-recovery-row" data-iw-recovery-id="${id}">${item(
      privateValue(row.business || "Customer"),
      html`<span class="iw-recovery-identity">${privateValue(invoiceNumber(row.number))}${Number.isFinite(entry.totalPence) ? html` · ${privateValue(money(entry.totalPence))}` : ""}</span>
        <span class="iw-recovery-label">${status}</span>
        <small class="iw-recovery-label">${done && entry.resolvedAt ? html`Resolved ${recoveryTime(entry.resolvedAt)}` : entry.checkedAt ? html`Last checked ${recoveryTime(entry.checkedAt)}` : entry.attemptedAt ? html`Attempted ${recoveryTime(entry.attemptedAt)} · Check pending` : "Check pending"}</small>`,
      done ? "ok" : "warn", done ? "ok" : "warn",
      html`<button type="button" class="btn soft sm" data-act="wh-invoice-recovery-open" data-id="${id}"
        aria-expanded="${String(selected)}" ${selected ? raw('aria-controls="iwRecovery"') : ""}>${done ? "View result" : "Review invoice"}</button>`)}
      ${selected ? recoveryDetail(row, model, review) : ""}</div>`;
  }

  function recoveryDetail(row, model, review) {
    const entry = row.recovery, id = review.id, done = recoveryDone(entry), retrying = entry.state === "retrying";
    const pending = model.pending.get(id), failure = model.failures.get(id);
    const canRetry = entry.state === "retryable" && entry.canRetry === true && !failure;
    const [headline, detail, , posting] = recoveryLabel(entry);
    const amount = Number.isFinite(entry.totalPence) ? money(entry.totalPence) : "Unavailable";
    const activity = [...(entry.activity || [])].filter(event => Object.hasOwn(recoveryActivity, event.type)).sort((a, b) => b.at - a.at);
    const stamp = entry.checkedAt ? html`Last checked ${recoveryTime(entry.checkedAt)}` : "Not checked yet";
    return html`<section class="glass group iw-panel iw-recovery-panel" id="iwRecovery" aria-labelledby="iwRecoveryTitle">
      <header><div><h3 id="iwRecoveryTitle" tabindex="-1">QuickBooks posting</h3><p class="hint">Invoice ${privateValue(invoiceNumber(row.number))}</p></div>
        <button type="button" class="btn soft sm iw-recovery-close" data-act="wh-invoice-recovery-close" data-id="${id}" aria-label="Close invoice review">${svg("x")}</button></header>
      <div class="iw-panel-body">
        ${keyValues([["Customer", privateValue(row.business || "Customer")], ["Order", entry.orderReference ? privateValue(entry.orderReference) : "Unavailable"],
          ["Invoice total", privateValue(amount)], ...(entry.remoteNumber ? [["QuickBooks invoice", privateValue(invoiceNumber(entry.remoteNumber))]] : [])])}
        <section class="iw-recovery-status" data-tone="${done ? "ok" : "warn"}" aria-labelledby="iwRecoveryStatus">
          <span class="ic ${done ? "ok" : "warn"}">${svg(done ? "ok" : retrying ? "clock" : "warn")}</span>
          <div><h4 id="iwRecoveryStatus" tabindex="-1">${headline}</h4><p class="hint">${detail}</p><p class="hint iw-recovery-stamp">${stamp}</p></div>
        </section>
        <dl class="iw-recovery-delivery" aria-label="Posting and delivery status">
          <div><dt>QuickBooks</dt><dd>${tag(posting, done ? "ok" : "warn")}</dd></div>
          <div><dt>Customer email</dt><dd>${tag(emailLabels[entry.emailState] || "Pending", entry.emailState === "sent" ? "ok" : "")}</dd></div>
        </dl>
        ${failure ? html`<p class="wi-reasons">${failure}</p>` : ""}
        ${pending ? html`<p class="hint iw-recovery-progress">${pending}</p>`
          : review.confirm && canRetry ? html`<section class="iw-recovery-confirm" aria-labelledby="iwRecoveryConfirm">
            <h4 id="iwRecoveryConfirm" tabindex="-1">Retry QuickBooks posting?</h4>
            <p class="hint">Post invoice ${privateValue(invoiceNumber(row.number))} for ${privateValue(amount)} with its original request reference. Customer email is a separate step.</p>
            <div class="iw-recovery-actions">${recoveryButton("Back", "cancel", id)}${recoveryButton("Confirm retry", "retry", id, true)}</div>
          </section>`
          : failure || retrying ? html`<div class="iw-recovery-actions">${recoveryButton("Refresh status", "refresh", id, true)}</div>`
          : !done ? html`<div class="iw-recovery-actions">
            <p class="hint">${canRetry ? "Uses the original posting request" : "Read-only check in QuickBooks"}</p>
            ${recoveryButton(canRetry ? "Retry same invoice" : entry.checkedAt ? "Check again" : "Check QuickBooks", canRetry ? "confirm" : "check", id, true)}</div>` : ""}
        ${activity.length ? html`<section class="iw-recovery-activity" aria-labelledby="iwRecoveryActivity">
          <h4 id="iwRecoveryActivity">Activity</h4><ol>${activity.map(event => html`<li><span class="iw-recovery-label">${recoveryActivity[event.type]}</span>${recoveryTime(event.at)}</li>`)}</ol>
        </section>` : ""}
      </div>
    </section>`;
  }

  const todayFilters = [["all", "All"], ["review", "Exceptions"], ["overdue", "Overdue"], ["ready", "Ready to invoice"]];
  function todayPath(q, cursor = "", recovery = "") {
    const params = new URLSearchParams({ ...(q ? { q } : {}), ...(cursor ? { recoveryAfter: cursor } : {}), ...(recovery ? { recovery } : {}) });
    return root + "/today" + (params.size ? `?${params}` : "");
  }

  const todayGroup = (heading, body) => html`<section class="ph-queue-group"><h4>${heading}</h4>${body}</section>`;
  const queueMessage = (message, icon, tone = "mut") => html`<div class="ph-queue-message" role="status">
    <span class="ic ${tone}" aria-hidden="true">${svg(icon)}</span><p>${message}</p></div>`;

  function receiptQueueNotice(data) {
    if (!data) return "The QuickBooks receipt queue is unavailable.";
    if (data.company?.status !== "connected") return "Connect QuickBooks to check for payment exceptions.";
    if (data.sync?.stale || data.sync?.lastError) return "QuickBooks receipt coverage needs another check.";
    if (!data.sync?.coveredThrough || data.sync.pending || data.sync.historyComplete === false) return "QuickBooks receipt coverage is pending.";
    if (!Number.isSafeInteger(data.summary?.reviewCount)) return "QuickBooks receipt review totals are unavailable.";
    return "";
  }

  const reviewQueueLink = (data, queue, q) => link("payments", { queue, q, env: data?.company?.environment, realmId: data?.company?.realmId });
  const receiptCountLabel = (number, label = "receipt") => `${number.toLocaleString("en-GB")} ${label}${number === 1 ? "" : "s"}`;
  const refreshQueueLink = (data, count, q) => html`<a class="btn soft sm" href="${reviewQueueLink(data, "refresh", q)}" data-iw-filter-action>
    ${receiptCountLabel(count)} awaiting QuickBooks refresh</a>`;

  function todayContent(model, review) {
    const { summary, issues, resolved = [], overdue, dispatched, ready = [], recoveryNext } = model.data;
    const { reviewCount = 0, overdueCount = 0, overduePence = 0, outstandingPence = 0 } = summary || {};
    const reviewReceipts = model.receipts?.receipts || [];
    const split = model.receipts?.reviewFilter === "decision" ? receipts.reviewCounts?.(model.receipts, "decision") : null;
    const receiptCount = split?.decision ?? model.receipts?.summary?.reviewCount ?? reviewReceipts.length;
    const awaitingRefreshCount = split?.refresh;
    const environment = model.receipts?.company?.environment === "sandbox" ? "Sandbox" : "Live";
    const company = model.receipts?.company?.name || "QuickBooks";
    const receiptWarning = receiptQueueNotice(model.receipts), reviewTotal = reviewCount + receiptCount;
    const receiptSource = receiptWarning || `${receiptCountLabel(receiptCount)} ${split ? "for decision" : "in review"} · ${company} ${environment}`;
    const needsReview = receiptWarning ? html`<span aria-hidden="true">${reviewTotal ? `${reviewTotal}+` : "—"}</span>
      <span class="sc-sr-only">${reviewTotal ? `At least ${reviewTotal}. Receipt coverage is incomplete.` : "Unconfirmed"}</span>` : reviewTotal;
    const all = todayFilter === "all", searching = Boolean(model.q), searchAll = all && searching;
    const shown = key => all || todayFilter === key;
    const resolvedRows = resolved.filter(invoice => invoice.recovery);
    const receiptNotice = shown("review") ? receiptWarning : "";
    const matchingInvoices = searchAll ? (model.matches || []) : [];
    const matchingReceipts = searchAll ? (model.matchingReceipts?.receipts || []) : [];
    const invoiceSearchUnavailable = searchAll && !model.matches;
    const receiptSearchUnavailable = searchAll && !model.matchingReceipts;
    const searchNotice = invoiceSearchUnavailable && receiptSearchUnavailable
      ? "Invoice and receipt search is unavailable." : invoiceSearchUnavailable ? "Invoice search is unavailable."
      : receiptSearchUnavailable && model.receipts ? "Receipt search is unavailable." : "";
    const moreExceptions = !searching && reviewCount > issues.length && !recoveryNext;
    const moreOverdue = !searching && overdueCount > overdue.length;
    const dispatchCount = !searching ? dispatched : 0;
    const moreDispatches = dispatchCount > ready.filter(order => order.cadence !== "monthly").length;
    const batchReady = moreDispatches || ready.some(order => order.cadence === "monthly");
    const moreReceiptReviews = receiptCount > Math.min(reviewReceipts.length, 5);
    const hasExceptions = issues.length || reviewReceipts.length || moreReceiptReviews || recoveryNext || moreExceptions;
    const showExceptions = shown("review") && (!all || hasExceptions);
    const showOverdue = shown("overdue") && (!all || overdue.length || moreOverdue);
    const showReady = shown("ready") && (!all || ready.length || batchReady);
    const showResolved = shown("review") && resolvedRows.length;
    const hasResults = matchingInvoices.length || matchingReceipts.length || showExceptions || showOverdue || showReady || showResolved;
    const hasSelectable = model.selection || matchingInvoices.length || matchingReceipts.length || showResolved ||
      (showExceptions && (issues.length || reviewReceipts.length)) || (showOverdue && overdue.length) || (showReady && ready.length);
    const noMatches = !hasResults && searchAll && !(invoiceSearchUnavailable && receiptSearchUnavailable);
    const selected = (kind, id) => !review && model.record?.kind === kind && model.record.id === String(id);

    const queue = html`<section class="glass group iw-panel ph-today-queue" aria-labelledby="phTodayQueueTitle">
      <header><h3 id="phTodayQueueTitle">Work queue</h3></header>
      ${filters(todayFilters, todayFilter, "today-filter", "Today’s queues")}
      ${matchingInvoices.length ? todayGroup("Matching invoices", html`<div class="iw-list">${matchingInvoices.map(invoice => row({ name: invoice.billTo.name,
        detail: invoice.number, status: "Invoice", icon: "doc", action: "today-invoice", id: invoice.id, selected: selected("invoice", invoice.id) }))}</div>`) : ""}
      ${matchingReceipts.length ? todayGroup("Matching receipts", html`<div class="iw-list">${matchingReceipts.slice(0, 8).map(receipt => receipts.row(receipt, model.matchingReceipts.company, true, selected("payment", receipt.paymentId)))}</div>
        <div class="ph-queue-link"><a class="btn soft sm" href="${link("payments", { q: model.q })}">View matching receipts</a></div>`) : ""}
      ${showExceptions ? todayGroup("Exceptions", html`
        ${reviewReceipts.length || issues.length ? html`<div class="iw-list">${reviewReceipts.slice(0, 5).map(receipt => receipts.row(receipt, model.receipts.company, true, selected("payment", receipt.paymentId)))}
          ${issues.map(invoice => invoice.recovery ? recoveryItem(invoice, model, review) : row({ name: invoice.business,
            detail: invoice.number + " · " + invoice.reason, status: "Review invoice", tone: "warn", icon: "warn", action: "today-invoice", id: invoice.id, selected: selected("invoice", invoice.id) }))}</div>`
          : !hasExceptions ? queueMessage(receiptNotice ? "No invoice exceptions in this queue." : "No billing or payment exceptions in this queue.", "ok") : ""}
        ${moreReceiptReviews ? html`<div class="ph-queue-link"><a class="btn soft sm" href="${reviewQueueLink(model.receipts, split ? "decision" : "review", model.q)}">${split ? "View receipts needing your decision" : "View receipt reviews"}</a></div>` : ""}
        ${recoveryNext ? html`<div class="w-more iw-recovery-pages">
          ${model.pageFailed ? html`<p class="hint" role="status">Couldn’t load more QuickBooks reviews.</p>` : ""}
          <button class="btn soft sm" type="button" data-act="wh-invoice-recovery-more" data-id="" aria-disabled="${String(!!model.loadingPage)}">${model.loadingPage ? "Loading QuickBooks reviews…" : "Load more QuickBooks reviews"}</button>
        </div>` : ""}
        ${moreExceptions ? html`<div class="ph-queue-link"><a class="btn soft sm" href="${link("invoices", { queue: "review" })}">View all invoice exceptions</a></div>` : ""}`) : ""}
      ${showOverdue ? todayGroup("Overdue invoices", html`
        ${overdue.length ? html`<div class="iw-list">${overdue.map(invoice => row({ name: invoice.business, detail: invoice.number + " · Due " + date(invoice.due),
          amount: money(invoice.balancePence), status: "Overdue", tone: "bad", icon: "clock", action: "today-invoice", id: invoice.id, selected: selected("invoice", invoice.id) }))}</div>`
          : !moreOverdue ? queueMessage("No overdue invoices in this queue.", "ok") : ""}
        ${moreOverdue ? html`<div class="ph-queue-link"><a class="btn soft sm" href="${link("invoices", { queue: "overdue" })}">View overdue invoices</a></div>` : ""}`) : ""}
      ${showReady ? todayGroup("Orders ready to invoice", html`
        ${ready.length ? html`<div class="iw-list">${ready.map(order => row({ name: order.business,
          detail: `${order.reference || order.id} · ${order.cadence === "monthly" ? "Monthly" : "Dispatched"}`,
          status: "Ready to invoice", icon: "doc", action: "today-order", id: order.id, selected: selected("order", order.id) }))}</div>`
          : queueMessage(dispatchCount ? countLabel(dispatchCount, "dispatched order") + " ready this month."
            : searching ? "No orders ready to invoice match this search." : "No eligible dispatches this month.", dispatchCount ? "doc" : "ok")}
        ${batchReady ? html`<div class="ph-queue-link">${action("Review monthly batch", "batch")}</div>` : ""}`) : ""}
      ${showResolved ? todayGroup("Resolved today", html`<div class="iw-list">${resolvedRows.map(invoice => recoveryItem(invoice, model, review))}</div>`) : ""}
      ${noMatches ? queueMessage(searchNotice || receiptNotice ? "No matches in the available records." : "No matches in this work queue.", "search") : ""}
      ${!hasResults && !searching && !receiptNotice ? queueMessage("Nothing needs attention today.", "ok", "ok") : ""}
      ${searchNotice ? queueMessage(searchNotice, "warn", "warn") : ""}
      ${receiptNotice && !(invoiceSearchUnavailable && receiptSearchUnavailable && !model.receipts) ? queueMessage(receiptNotice, "warn", "warn") : ""}
      ${shown("review") && awaitingRefreshCount > 0 ? html`<div class="ph-queue-link ph-refresh-queue-link">${refreshQueueLink(model.receipts, awaitingRefreshCount, model.q)}</div>` : ""}
    </section>`;
    return html`${stats([["Confirmed outstanding", money(outstandingPence), "QuickBooks and Strangers records"], ["Overdue", money(overduePence), countLabel(overdueCount, "invoice")],
      ["Needs review", needsReview, `${receiptSource} · ${countLabel(reviewCount, "invoice")}`]])}
      ${hasSelectable ? register(queue, html`<div class="iw-recovery-desktop"></div>
        <div class="ph-today-selection" ${model.selectionPending ? raw('aria-busy="true"') : ""}>${model.selection || panel("Selected record", note("Choose a receipt, invoice or order from the work queue."))}</div>`, !!model.detailOpen) : queue}`;
  }

  async function todayView(read, q, routeSelection = {}) {
    resetToday();
    const request = todayRequest, route = location.hash;
    const [data, stock, matches, matchingReceipts] = await Promise.all([
      read(todayPath(q, "", routeSelection.recovery)), receipts.review(read, q, "decision"), q ? read("/api/admin/wholesale/invoices?" + new URLSearchParams({ q })).catch(() => null) : null,
      q ? receipts.search(read, q) : null,
    ]);
    const model = { data, q, receipts: stock, matches: matches?.invoices?.slice(0, 8), matchingReceipts, route, request, revision: 0, pending: new Map(), failures: new Map() };
    const firstIssue = data.issues.find(entry => !entry.recovery);
    const firstReceipt = stock?.receipts?.[0];
    const selection = todaySelection || (routeSelection.order ? { kind: "order", id: routeSelection.order, open: true }
      : firstReceipt ? { kind: "payment", id: firstReceipt.paymentId }
      : firstIssue ? { kind: "invoice", id: firstIssue.id }
      : data.overdue[0] ? { kind: "invoice", id: data.overdue[0].id }
      : data.ready?.[0] ? { kind: "order", id: data.ready[0].id } : null);
    if (selection) {
      model.record = { kind: selection.kind, id: String(selection.id) };
      model.selection = await todayRecord(model, selection.kind, String(selection.id));
      model.detailOpen = !!selection.open;
    }
    if (request === todayRequest && route === location.hash && active === "today") todayData = model;
    const checkedAt = data.lastConfirmedAt;
    return html`${heading("Today", checkedAt ? "Last confirmed QuickBooks check " + checked(checkedAt) : "No confirmed QuickBooks balance check recorded", action("Create batch", "batch", "", true))}
      <div id="iwToday" data-today-request="${request}"><div class="iw-today-content">${todayContent(model)}</div><p class="sc-sr-only" data-iw-recovery-notice role="status"></p></div>`;
  }

  async function todayRecord(model, kind, id, current = () => true) {
    try {
      if (kind === "payment") {
        const result = await receipts.get(path => api("GET", path), id, model.receipts?.company || model.matchingReceipts?.company);
        if (current() && model.request === todayRequest && model.route === location.hash) receipts.present(result);
        return receipts.receiptDetail(result, "Back to work queue");
      }
      if (kind === "order") return orderDetail(id, model.data.ready?.find(entry => entry.id === id));
      return await renderInvoice(id, "Back to work queue");
    } catch (error) {
      return detail({ title: "Record unavailable", publicTitle: true, body: note(error.message),
        actions: action("Try again", "today-" + kind, id) });
    }
  }

  async function selectToday(kind, id, trigger, focusDetail) {
    const model = todayData, host = document.getElementById("iwToday");
    if (!visibleToday(model, host)) return;
    const request = model.selectionRequest = (model.selectionRequest || 0) + 1;
    stopRecovery();
    todaySelection = { kind, id, open: true };
    model.record = todaySelection;
    model.detailOpen = true;
    model.selectionPending = true;
    model.selection = detail({ title: "Loading record…", publicTitle: true, body: "" });
    const pane = host.querySelector(".ph-today-selection");
    pane.hidden = false;
    put(pane, model.selection);
    put(host.querySelector(".iw-recovery-desktop"), html``);
    pane.setAttribute("aria-busy", "true");
    focusDetail(trigger);

    const selected = await todayRecord(model, kind, id, () => model.selectionRequest === request);
    if (!visibleToday(model, host) || model.selectionRequest !== request) return;
    model.selectionPending = false;
    model.selection = selected;
    finishDetail(host.querySelector(".ph-today-selection"), selected);
  }

  function hideDetail() {
    if (todayData) todayData.detailOpen = false;
    if (todaySelection) todaySelection.open = false;
  }

  const visibleToday = (model, host) => todayData === model && host?.isConnected && host.dataset.todayRequest === String(model.request)
    && model.route === location.hash && active === "today";
  const reviewButton = (host, id) => host.querySelector(`[data-act="wh-invoice-recovery-open"][data-id="${CSS.escape(id)}"]`);

  function positionRecovery(review) {
    const pane = review.host.querySelector("#iwRecovery");
    const wide = review.workspace.getBoundingClientRect().width > 740;
    const slot = wide ? review.host.querySelector(".iw-recovery-desktop") : pane && reviewButton(review.host, review.id)?.closest(".iw-recovery-row");
    const normalDetail = review.host.querySelector(".ph-today-selection");
    if (normalDetail) normalDetail.hidden = wide;
    if (!pane || !slot || pane.parentElement === slot) return;
    const focused = pane.contains(document.activeElement) ? document.activeElement : null;
    slot.append(pane);
    focused?.focus({ preventScroll: true });
  }

  function drawToday(model, host, focus) {
    const review = recoveryReview?.host === host ? recoveryReview : null;
    const previous = document.activeElement;
    const ownedFocus = host.contains(previous);
    const previousControl = ownedFocus && previous.dataset.act && `[data-act="${CSS.escape(previous.dataset.act)}"][data-id="${CSS.escape(previous.dataset.id || "")}"]`;
    const previousHeading = ownedFocus && previous.id && "#" + CSS.escape(previous.id);
    put(host.querySelector(".iw-today-content"), todayContent(model, review));
    if (review) positionRecovery(review);
    if (ownedFocus || focus && previous === document.body) {
      const target = (focus && host.querySelector(focus)) || (previousControl && host.querySelector(previousControl)) ||
        (previousHeading && host.querySelector(previousHeading)) || (review && host.querySelector("#iwRecoveryTitle"));
      target?.focus?.({ preventScroll: true });
      return target;
    }
  }

  function stopRecovery() {
    if (!recoveryReview) return;
    recoveryReview.observer.disconnect();
    recoveryReview.events.abort();
    clearTimeout(recoveryReview.timer);
    recoveryReview = null;
  }

  function resetToday() {
    stopRecovery();
    todayData = undefined;
    todayRequest++;
  }

  function closeRecovery(model, host) {
    const id = recoveryReview.id;
    stopRecovery();
    drawToday(model, host, `[data-act="wh-invoice-recovery-open"][data-id="${CSS.escape(id)}"]`);
    reviewButton(host, id)?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }

  function openRecovery(model, host, id) {
    stopRecovery();
    const events = new AbortController();
    const review = { host, id, workspace: host.closest(".iw-workspace"), events, confirm: false, polls: 0 };
    review.observer = new ResizeObserver(() => {
      if (visibleToday(model, host)) positionRecovery(review);
      else if (recoveryReview === review) stopRecovery();
    });
    review.observer.observe(review.workspace);
    host.addEventListener("keydown", event => {
      if (event.key !== "Escape" || !event.target.closest("#iwRecovery") || !visibleToday(model, host)) return;
      event.preventDefault();
      event.stopPropagation();
      closeRecovery(model, host);
    }, { signal: events.signal });
    recoveryReview = review;
    const target = drawToday(model, host, "#iwRecoveryTitle");
    target?.scrollIntoView({ block: "nearest", behavior: "instant" });
    scheduleRecoveryPoll(model, review);
  }

  function saveRecovery(model, id, entry) {
    const row = recoveryRow(model.data, id);
    if (!row || String(entry?.exportId) !== id) throw new Error("Missing recovery status");
    const becameResolved = recoveryDone(entry) && !recoveryDone(row.recovery);
    row.recovery = entry;
    model.revision++;
    if (becameResolved && model.data.issues.includes(row)) {
      model.data.issues = model.data.issues.filter(invoice => invoice !== row);
      model.data.resolved = [row, ...(model.data.resolved || [])];
      if (model.data.summary?.reviewCount > 0) model.data.summary.reviewCount--;
    }
    return becameResolved;
  }

  async function syncRecoveryToday(model, host, id) {
    if (model.paged || model.loadingPage) return;
    const revision = model.revision;
    try {
      const data = await api("GET", todayPath(model.q));
      if (!visibleToday(model, host) || model.revision !== revision || model.pending.size || model.loadingPage || !recoveryRow(data, id)) return;
      if (recoveryReview?.host === host && !recoveryRow(data, recoveryReview.id)) return;
      model.data = data;
      drawToday(model, host);
    } catch {
      // The returned recovery result stays visible if the Today list cannot refresh.
    }
  }

  async function loadRecoveryPage(model, host) {
    if (!model.data.recoveryNext || model.loadingPage) return;
    const cursor = model.data.recoveryNext, focus = '[data-act="wh-invoice-recovery-more"]';
    model.loadingPage = true;
    model.pageFailed = false;
    drawToday(model, host, focus);
    let added = [];
    try {
      const next = await api("GET", todayPath(model.q, cursor));
      if (!visibleToday(model, host)) return;
      const known = new Set(recoveryRows(model.data).map(row => String(row.recovery.exportId)));
      added = next.issues.filter(row => row.recovery && !known.has(String(row.recovery.exportId)));
      model.data.issues.push(...added);
      model.data.recoveryNext = next.recoveryNext;
      model.paged = true;
      model.revision++;
    } catch {
      model.pageFailed = true;
    } finally {
      model.loadingPage = false;
      if (visibleToday(model, host)) {
        const current = document.activeElement.matches(focus);
        const next = added.length ? `[data-act="wh-invoice-recovery-open"][data-id="${CSS.escape(String(added[0].recovery.exportId))}"]` : focus;
        drawToday(model, host, current ? next : "");
        if (added.length) host.querySelector("[data-iw-recovery-notice]").textContent = countLabel(added.length, "QuickBooks review") + " loaded.";
      }
    }
  }

  function scheduleRecoveryPoll(model, review) {
    clearTimeout(review.timer);
    if (review.polls >= 8 || model.failures.has(review.id) || model.pending.has(review.id) ||
      recoveryRow(model.data, review.id)?.recovery.state !== "retrying") return;
    review.timer = setTimeout(() => {
      if (review !== recoveryReview || !visibleToday(model, review.host) || document.hidden) return;
      review.polls++;
      void runRecovery(model, review.host, review.id, "poll");
    }, 1800);
  }

  async function runRecovery(model, host, id, operation) {
    const row = recoveryRow(model.data, id), poll = operation === "poll";
    if (!row || !visibleToday(model, host) || model.pending.has(id)) return;
    const previous = row.recovery, read = poll || operation === "refresh", retry = operation === "retry";
    const progress = { check: "Checking QuickBooks…", retry: "Requesting retry…", refresh: "Refreshing posting status…", poll: "Refreshing posting status…" }[operation];
    const notice = (message) => { host.querySelector("[data-iw-recovery-notice]").textContent = message; };
    model.pending.set(id, poll ? "" : progress);
    if (!poll) {
      model.failures.delete(id);
      drawToday(model, host, "#iwRecoveryStatus");
      notice(progress);
    }
    let becameResolved = false;
    try {
      const result = read ? await api("GET", recoveryPath(id))
        : await api("POST", recoveryPath(id, "-" + operation), { ifVersion: previous.version, ...(retry ? { confirmed: true } : {}) });
      if (!visibleToday(model, host)) return;
      if (poll && result.recovery?.version === previous.version && result.recovery?.state === previous.state) return;
      becameResolved = saveRecovery(model, id, result.recovery);
    } catch (error) {
      if (!visibleToday(model, host)) return;
      if (!read && error.status !== 403) {
        try {
          const result = await api("GET", recoveryPath(id));
          if (!visibleToday(model, host)) return;
          becameResolved = saveRecovery(model, id, result.recovery);
          if (becameResolved || row.recovery.state === "retrying") return;
        } catch {
          if (!visibleToday(model, host)) return;
        }
      }
      const messages = {
        quickbooks_company_changed: "Connect the original Live QuickBooks company before checking this invoice.",
        quickbooks_busy: "QuickBooks posting is in progress. Refresh its status to see the result.",
        quickbooks_paid_invoice: "This invoice has been marked paid. Review the payment before retrying.",
        quickbooks_recovery_missing: "Recovery is no longer available for this invoice. Refresh Today to see its current status.",
      };
      const message = error.status === 403 ? "Your account can’t perform this action."
        : messages[error.code] || (error.status === 409 ? "The invoice changed. Refresh its status before continuing."
          : "Couldn’t confirm the result. Refresh the posting status to continue.");
      model.failures.set(id, message);
    } finally {
      model.pending.delete(id);
      if (visibleToday(model, host)) {
        const current = recoveryReview?.host === host && recoveryReview.id === id ? recoveryReview : null;
        const changed = row.recovery !== previous || model.failures.has(id);
        if (!poll || changed) {
          const focus = current && document.activeElement.id === "iwRecoveryStatus"
            ? "#iwRecovery .iw-recovery-actions .btn:not(.soft)" : "";
          const target = drawToday(model, host, focus);
          if (current && (focus || becameResolved)) target?.scrollIntoView({ block: "nearest", behavior: "instant" });
          if (current) notice(model.failures.get(id) || recoveryLabel(row.recovery)[0]);
        }
        if (current) scheduleRecoveryPoll(model, current);
        if (becameResolved) void syncRecoveryToday(model, host, id);
      }
    }
  }

  async function recoveryAct(name, id, trigger) {
    const model = todayData, host = trigger?.closest("#iwToday");
    if (!model || !visibleToday(model, host) || host.closest('#main[aria-busy="true"]')) return;
    if (name === "more") { await loadRecoveryPage(model, host); return; }
    const entry = recoveryRow(model.data, id)?.recovery;
    if (!entry) return;
    const review = recoveryReview;
    if (name === "open") {
      if (review?.id === id) closeRecovery(model, host);
      else openRecovery(model, host, id);
      return;
    }
    if (review?.id !== id || review.host !== host) return;
    if (name === "close") { closeRecovery(model, host); return; }
    if (model.pending.has(id)) return;
    const canRetry = entry.state === "retryable" && entry.canRetry === true && !model.failures.has(id);
    if (name === "confirm" && canRetry) {
      review.confirm = true;
      drawToday(model, host, "#iwRecoveryConfirm")?.scrollIntoView({ block: "nearest", behavior: "instant" });
    } else if (name === "cancel") {
      review.confirm = false;
      drawToday(model, host, '[data-act="wh-invoice-recovery-confirm"]');
    } else if (name === "retry" && review.confirm && canRetry) {
      review.confirm = false;
      await runRecovery(model, host, id, name);
    } else if (name === "refresh" || name === "check" && !recoveryDone(entry) && entry.state !== "retrying" && !model.failures.has(id)) {
      if (name === "refresh") review.polls = 0;
      await runRecovery(model, host, id, name);
    }
  }

  function ledgerRows(lines, sheet) {
    return lines.length ? html`<div class="iw-list">${lines.map(line => {
      const detail = [date(line.invoiceDate), line.dueDate && line.balancePence > 0 ? "Due " + date(line.dueDate) : "", line.source].filter(Boolean).join(" · ");
      const tone = line.voided ? "" : line.balancePence === null ? "warn" : line.balancePence === 0 ? "ok" : "acc";
      const amount = line.voided ? "Voided" : line.balancePence === null ? "Unconfirmed" : money(line.balancePence) + " due";
      const button = sheet ? inSheet("Open invoice", "account-invoice", line.id) : action("Open invoice", "open", line.id);
      const status = tag(amount, tone);
      return item(privateValue(line.number), privateValue(detail), "doc", tone,
        html`${line.voided || line.balancePence === null ? status : privateValue(status)}${button}`);
    })}</div>` : note("No invoices issued for this account.");
  }

  function accountContent(account, sheet = false) {
    const statement = sheet ? inSheet("Preview statement", "account-statement", account.id, true) : action("Preview statement", "statement", account.id, true);
    const schedule = sheet ? inSheet("Billing schedule", "account-schedule", account.id) : action("Billing schedule", "schedule", account.id);
    const open = (id) => sheet ? inSheet("Review billing", "account-invoice", id) : action("Review billing", "open", id);
    const address = [account.address, account.postcode].filter(Boolean).join("\n");
    return html`
      ${panel("Billing details", html`<div class="iw-panel-body iw-account-details">
        ${keyValues([["Bill to", address ? privateValue(address) : "Add a billing address"],
          ["Recipient", account.recipient ? privateValue(account.recipient) : "Add an accounts email"],
          ["Payment terms", account.terms.label], ["Invoice when", scheduleLabel(account.schedule.cadence)]])}
        ${account.terms.note ? note(privateValue(account.terms.note)) : ""}
        <div class="wi-workflow-actions">${sheet ? statement : ""}${schedule}</div>
      </div>`, account.confirmed ? tag("Address confirmed", "ok") : "")}
      ${account.exception ? panel("Billing exception", item(privateValue(account.exception.number), account.exception.reason, "warn", "warn", open(account.exception.id))) : ""}
      ${stats([["Outstanding", money(account.balance?.balancePence || 0)], ["Overdue", money(account.balance?.overduePence || 0)], ["Unbilled orders", account.unbilled]])}
      ${panel("Recent invoices", ledgerRows(account.invoices, sheet))}
      ${panel("Dispatched orders to invoice", account.orders.length ? html`<div class="iw-list">${account.orders.map(order =>
        item(privateValue(order.reference || order.id), html`${order.dispatchedAt ? privateValue(checked(order.dispatchedAt)) : "Dispatched"}${order.tab ? " · On tab" : ""}`,
          "coffee", "mut", ""))}</div>` : note("All dispatched orders have an invoice."),
        account.unbilled > account.orders.length ? tag("Latest " + account.orders.length) : "")}`;
  }

  const accountLoadProgress = () => html`<div class="glass iw-panel-body"><p class="hint" role="status">Loading billing details…</p></div>`;
  async function accountsView(read = path => api("GET", path)) {
    const search = accountSearch;
    const results = directory || await read(workspaceAccountsPath(search)).catch(() => null);
    if (search !== accountSearch) return accountsView(read);
    directory = results;
    const customers = results?.customerDirectory ? panel("Wholesale customer directory", html`<div class="iw-panel-body">
      ${note("Open a wholesale customer’s Billing & delivery section to review their balance, statement and invoice schedule.")}
      <a href="${crmDirectory}" class="btn">Open Customers</a>
    </div>`) : "";
    const header = heading("Billing accounts", "Addresses, payment terms and account statements.");
    if (results?.customerDirectory && !results.legacyAccounts) return html`${header}${customers}`;
    const entries = results?.accounts || [];
    const selected = entries.find(value => value.id === accountId) || entries[0];
    if (results) accountId = selected?.id || "";
    const directoryView = html`<div class="iw-panel-body">
      <label class="search">${svg("search")}<input id="iwAccountSearch" type="search" aria-label="Search billing accounts" placeholder="Search billing accounts" value="${search}" maxlength="120"></label>
      ${!results ? html`<p class="hint" role="alert">The billing account directory could not be loaded.</p>${action("Retry billing accounts", "accounts-refresh")}`
        : entries.length ? html`<div class="iw-account-list iw-list group">${entries.map(entry => html`<button class="item" type="button" data-act="wh-invoice-account" data-id="${entry.id}" aria-pressed="${String(entry.id === accountId)}">
          <span class="tx"><b>${privateValue(entry.business)}</b><span>${scheduleLabel(entry.cadence)}</span><span data-iw-account-feedback aria-live="polite"></span></span>
          <span class="chev">${svg("chev")}</span></button>`)}</div>`
          : note("No matching billing accounts.")}
      ${results?.next ? action("More accounts", "accounts-more") : ""}
    </div>`;
    return html`${header}${customers}
      ${split(panel(results?.customerDirectory ? "Other billing accounts" : "Accounts", directoryView,
        results ? tag(countLabel(entries.length, "account") + (results.next ? " shown" : "")) : ""),
        selected ? html`<div class="iw-stack iw-account-preview" data-iw-account-detail="${selected.id}" tabindex="-1">${accountLoadProgress()}</div>` : "", "iw-accounts")}`;
  }

  function mountAccountDetails(host) {
    const pane = host.querySelector("[data-iw-account-detail]");
    if (!pane) return;
    const id = pane.dataset.iwAccountDetail, search = accountSearch;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && pane.isConnected && search === accountSearch && id === accountId;
    async function load() {
      const account = await api("GET", accountEndpoint(id), undefined, controller.signal).catch(() => null);
      if (!current()) return;
      put(pane, account ? html`${heading(privateValue(account.business), "", action("Preview statement", "statement", account.id, true))}
        ${accountContent(account)}` : panel("Billing details unavailable", html`<div class="iw-panel-body">
          <p class="hint" role="alert">The selected billing account could not be loaded.</p>
          <button type="button" class="btn sm soft" data-iw-account-retry>Retry billing details</button>
        </div>`));
      if (document.activeElement === pane) pane.querySelector("[data-iw-account-retry], [data-act='wh-invoice-statement']")?.focus({ preventScroll: true });
    }
    pane.addEventListener("click", event => {
      const retry = event.target.closest("[data-iw-account-retry]");
      if (!retry || !current()) return;
      if (document.activeElement === retry) pane.focus({ preventScroll: true });
      put(pane, accountLoadProgress());
      void load();
    }, { signal: controller.signal });
    const observer = new ResizeObserver(() => {
      if (!current() || !pane.getClientRects().length) return;
      observer.disconnect();
      void load();
    });
    observer.observe(pane);
    return () => { observer.disconnect(); controller.abort(); };
  }

  async function openAccount(id, back, stillOpen = () => true, { handoff = false, opener, feedback } = {}) {
    const opened = ++accountSheetRequest, route = location.hash, view = active;
    const current = () => opened === accountSheetRequest && route === location.hash && view === active && stillOpen();
    let account;
    try { account = await api("GET", accountEndpoint(id) + (handoff ? "?workspace=1" : "")); }
    catch (error) {
      if (!current()) return;
      if (!feedback) throw error;
      feedback.textContent = "Could not load details. Select to try again.";
      return;
    }
    if (!current()) return;
    if (feedback) feedback.textContent = "";
    if (account.crmBilling) {
      closeSheet();
      location.hash = crmBillingPath(account.id);
      return;
    }
    const reopen = () => openAccount(id, back, undefined, { opener });
    show(html`<div class="wi-sheet wi-workflow iw-account-sheet">${title("Billing account", account.business)}<div class="wi-body">
      <button type="button" class="btn soft ph-reveal-figures" data-sheet="account-reveal">Reveal figures</button>
      ${accountContent(account, true)}</div>${footer(null, "Back")}</div>`,
      async (name, element, form) => {
        if (name === "account-reveal") { revealFigures(); return; }
        await busy(form, async () => {
          if (name === "account-invoice") await openInvoice(element.dataset.id, reopen);
          if (name === "account-statement") await openStatement(id, reopen, () => form.isConnected);
          if (name === "account-schedule") await editSchedule(id, reopen);
        });
      }, back, opener);
  }

  async function openStatement(id, back = done, stillOpen = () => true) {
    const opened = ++statementRequest, route = location.hash;
    const current = () => opened === statementRequest && route === location.hash && stillOpen();
    let data;
    try { data = await api("GET", statementPath(id)); }
    catch (error) { if (current()) throw error; return; }
    if (!current()) return;
    show(html`<div id="iwStatement" class="wi-sheet wi-wide">
      ${title("Account statement", data.business)}
      <div class="wi-body">
        <button type="button" class="btn soft ph-reveal-figures" data-sheet="statement-reveal">Reveal figures</button>
        ${stats([["Balance recorded", money(data.balancePence)], ["Invoices", data.lines.length], ["Unconfirmed", data.unconfirmed]])}
        <section class="wi-section">
          ${keyValues([["Recipient", data.recipient ? privateValue(data.recipient) : "No accounts email saved"], ["Statement date", checked(data.asAt)], ["Billing address", data.address || data.postcode ? privateValue([data.address, data.postcode].filter(Boolean).join(" · ")) : "Address required"]])}
          <p class="hint">Open invoices and invoices issued since ${date(data.periodStart)}. Balances reflect the checks shown below.</p>
          ${data.unconfirmed ? html`<p class="wi-reasons">Unconfirmed balances are excluded from the total.</p>` : ""}
        </section>
        ${data.lines.length ? html`<div class="wi-table-wrap iw-table-wrap"><table class="iw-table"><caption class="sc-sr-only">Statement invoice balances</caption>
          <thead><tr><th>Invoice</th><th>Amount</th><th>Applied</th><th>Balance</th></tr></thead>
          <tbody>${data.lines.map(line => html`<tr>
            <th scope="row"><b>${privateValue(line.number)}</b><span>${privateValue(line.source + (line.checkedAt ? " · " + checked(line.checkedAt) : ""))}</span>
              ${line.dueDate ? html`<span>${privateValue("Due " + date(line.dueDate))}</span>` : ""}</th>
            <td data-label="Amount" class="num">${privateValue(money(line.totalPence))}</td>
            <td data-label="Applied" class="num">${line.appliedPence === null ? "—" : privateValue(money(line.appliedPence))}</td>
            <td data-label="Balance" class="num">${line.voided ? "Voided" : line.balancePence === null ? "Unconfirmed" : privateValue(money(line.balancePence))}</td>
          </tr>`)}</tbody></table></div>` : note("No activity for this statement.")}
        <p class="hint">Applied includes payments, credits and adjustments reflected in each balance.</p>
      </div><footer class="wi-foot"><div class="row"><button type="button" class="btn soft" data-sheet="wi-back">Back</button>
        <a class="btn" href="${statementPath(id)}/pdf${data.downloadToken ? '?review=' + query(data.downloadToken) : ''}" target="_blank" rel="noopener">Download PDF</a></div></footer>
    </div>`, name => { if (name === "statement-reveal") revealFigures(); }, back);
  }

  async function editSchedule(id, back = done, afterSave = back) {
    const account = await api("GET", accountEndpoint(id));
    show(html`<form id="iwBillingSchedule" class="wi-sheet wi-choice">
      ${title("Billing schedule", account.business)}
      <div class="wi-body wi-section">${field("Invoice eligible orders", html`<select name="cadence" class="wi-picker">
        ${["dispatch", "monthly"].map(value => html`<option value="${value}" ${account.schedule.cadence === value ? raw("selected") : ""}>${scheduleLabel(value)}</option>`)}
      </select>`)}<p class="hint">On-dispatch orders follow the automatic invoicing settings. Monthly orders are reviewed as a group after the billing month ends. Orders on tabs follow their tab.</p></div>
      ${footer("Save schedule", "Back")}</form>`, async (name, _element, form) => {
      if (name !== "submit") return;
      await busy(form, async () => {
        await api("PUT", accountEndpoint(id) + "/schedule", { cadence: form.elements.cadence.value, ifVersion: account.schedule.version });
        directory = null;
        toast("Billing schedule saved.");
        await afterSave();
      });
    }, back);
  }

  const closeChecks = [
    ["dispatches", "Unbilled dispatches"], ["monthly", "Monthly billing"], ["posting", "QuickBooks posting"],
    ["verification", "Billing and balance exceptions"], ["overdue", "Overdue follow-up"],
  ];
  const receiptSnapshotScope = "Receipt sync coverage and exceptions are reviewed separately.";
  function monthCounts(review) {
    return {
      dispatches: countLabel(review.orders.unbilled, "order") + (review.orders.tabs ? " · " + review.orders.tabs + " on tabs" : ""),
      monthly: countLabel(review.orders.monthly, "account") + (review.closed ? " to review" : " accruing"),
      posting: review.totals.awaiting + " awaiting QuickBooks",
      verification: countLabel(review.totals.adjustments, "exception") + (review.totals.unconfirmed ? " · " + countLabel(review.totals.unconfirmed, "unconfirmed balance") : ""),
      overdue: html`${privateValue(money(review.balances.overduePence))} across ${countLabel(review.balances.overdue, "invoice")}`,
    };
  }
  function reviewPeriod(period, details = "") {
    return html`<div class="iw-period glass">
      ${field("Billing month", html`<input type="month" id="iwClosePeriod" value="${period}" min="1900-01" max="${defaultMonth()}">`)}
      <div>${details}
        <p id="iwClosePending" class="hint" role="status" hidden>Loading the selected billing month…</p>
        <p id="iwFilterPending" class="hint" role="status" hidden>Updating the export filter and receipt review…</p>
      </div>
    </div>`;
  }
  function reconciliationReports(accounting) {
    return panel("Reporting and payroll", html`<div class="iw-panel-body ph-reconciliation-reports">
      <a class="btn soft" href="${link("reconciliation", { tool: "quickbooks" })}">QuickBooks activity</a>
      ${accounting?.available ? html`<a class="btn soft" href="${link("reconciliation", { tool: "accounting" })}">QuickBooks accounting</a>` : ""}
      <a class="btn soft" href="${link("reconciliation", { tool: "sales" })}">Sales reports</a>
      <a class="btn soft" href="${link("reconciliation", { tool: "payroll" })}">Payroll review and CSV</a>
    </div>`);
  }

  async function reconciliationView(read, search = "") {
    const request = ++reviewRequest;
    const period = reviewMonth || defaultMonth();
    const [data, receiptReview, accounting] = await Promise.all([
      read(root + "/reconciliation?period=" + query(period)).catch(() => null),
      receipts.review(read, search),
      read("/api/admin/wholesale/insights/accounting/status").catch(() => null),
    ]);
    if (request !== reviewRequest) return html``;
    const subtitle = "Invoice balances, receipt sync coverage and reporting";
    const monthEnd = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).toISOString().slice(0, 10);
    const exportReceipts = receipts.exportUrl(receiptReview?.company, { from: `${period}-01`, to: monthEnd, q: search });
    const receiptSplit = receipts.reviewCounts?.(receiptReview);
    const receiptCoverage = panel("Receipt sync coverage", receiptReview ? html`${receipts.coverage(receiptReview, false)}
      ${receiptSplit?.refresh > 0 ? html`<div class="ph-queue-link ph-refresh-queue-link">${refreshQueueLink(receiptReview, receiptSplit.refresh, search)}</div>` : ""}
      ${exportReceipts ? html`<div class="ph-queue-link"><a class="btn soft sm" href="${exportReceipts}" data-iw-filter-action download>${svg("dl")}Export receipts for month</a></div>` : ""}`
      : note("QuickBooks receipt coverage is unavailable."));
    reviewData = data?.period === period ? data : null;
    if (!reviewData) return html`<div class="ph-reconciliation">
      ${heading("Reconciliation", subtitle)}
      ${reviewPeriod(period)}
      ${panel("Invoice review unavailable", html`<div class="iw-panel-body">
        <p class="hint" role="alert">The invoice review for ${monthName(period)} could not be loaded.</p>
        ${action("Retry invoice review", "close-refresh")}
      </div>`)}
      <div data-iw-receipt-cover>${receiptCoverage}</div>
      ${reconciliationReports(accounting)}
    </div>`;
    const exportPath = "/api/admin/wholesale/invoices/register.csv?" + new URLSearchParams({ period, ...(search ? { q: search } : {}) });
    const last = data.snapshots[0], counts = monthCounts(data);
    const diff = last ? data.orders.unbilled - last.orders.unbilled : 0;
    const receiptCount = receiptReview?.summary?.reviewCount;
    const receiptDifference = receiptSplit
      ? receiptSplit.decision > 0 ? html`<a class="btn soft sm" href="${reviewQueueLink(receiptReview, "decision", search)}" data-iw-filter-action>
          ${receiptCountLabel(receiptSplit.decision, search ? "matching receipt" : "receipt")} ${receiptSplit.decision === 1 ? "needs" : "need"} your decision</a>`
        : search ? note("No matching receipt decisions in the loaded records.") : ""
      : receiptCount > 0 ? html`<a class="btn soft sm" href="${reviewQueueLink(receiptReview, "review", search)}" data-iw-filter-action>${countLabel(receiptCount, search ? "matching receipt" : "receipt")} in review across sync coverage</a>`
        : receiptCount === 0 && search ? note("No matching receipts in review.") : "";
    const differences = html`
      ${data.issues.length ? html`<div class="iw-list">${data.issues.map(invoice => item(privateValue(invoice.business),
        html`${privateValue(invoice.number)} · ${invoice.reason}`, "warn", "warn",
        html`<a href="${link("invoices", { invoice: invoice.id })}" class="btn sm soft">View invoice</a>`))}</div>` : ""}
      ${!data.issues.length || receiptDifference ? html`<div class="iw-panel-body ph-reconciliation-differences">
        ${!data.issues.length ? note("No invoice differences in this review.") : ""}${receiptDifference}
      </div>` : ""}`;
    return html`<div class="ph-reconciliation">${heading("Reconciliation", subtitle, html`<div class="ph-reconciliation-actions">
      <a class="btn soft sm" href="${exportPath}" data-iw-filter-action download>${svg("dl")}Export invoice register</a>${action("Save invoice snapshot", "close-review", "", true)}</div>`)}
      ${reviewPeriod(data.period, html`<p class="hint">Balances on ${date(data.asOf)} for invoices dated through ${monthName(data.period)}. The filter applies to CSV exports and receipts in review.</p>
        ${last ? html`<p class="hint">Last invoice snapshot ${checked(last.at)}${diff ? " · " + countLabel(Math.abs(diff), (diff < 0 ? "fewer" : "more") + " unbilled order") : ""}</p>` : ""}`)}
      ${stats([["Issued in period", money(data.totals.issuedPence), countLabel(data.totals.issued, "invoice")], ["Posted to QuickBooks", money(data.totals.postedPence),
        countLabel(data.totals.posted, "linked invoice")], ["Overdue", money(data.balances.overduePence), countLabel(data.balances.overdue, "invoice")]])}
      ${split(html`${panel("Invoice close checklist", html`<div class="iw-list">${closeChecks.map(([key, label]) => item(label, counts[key], key === "overdue" ? "clock" : "doc",
        "acc", key === "dispatches" ? action("Review batch", "batch", data.period) : key === "overdue" ? action("Collections", "view", "collections")
          : key === "verification" ? action("Review invoices", "queue", "review") : ""))}</div>`, tag(data.closed ? "Month closed" : "In progress"))}
        ${panel("Unresolved differences", differences)}
        ${panel("Saved invoice snapshots", last ? html`<div class="iw-list">${data.snapshots.map(entry => item(checked(entry.at), html`${privateValue(entry.by)} · ${entry.checked.length} reviewed`,
          "doc", "mut", action("View invoice snapshot", "close-snapshot", entry.id)))}</div>` : note("Save an invoice snapshot to compare later reviews."))}`,
        html`${panel("Ledger totals", html`<div class="iw-panel-body">${keyValues([["Applied in QuickBooks", privateValue(money(data.totals.appliedPence))],
          ["Outstanding through month end", privateValue(money(data.balances.outstandingPence))], ["Unconfirmed balances this month", data.totals.unconfirmed]])}</div>`)}
        ${receiptCoverage}
        ${panel("QuickBooks history", html`<div class="iw-panel-body">${note("Review imported invoices, credit notes and refunds from QuickBooks accounting history.")}${action("Review history", "quickbooks-activity")}</div>`)}
        ${panel("Overdue ageing", html`<div class="iw-panel-body">${keyValues([["1–30 days", privateValue(money(data.balances.age30))], ["31–60 days", privateValue(money(data.balances.age60))], ["61+ days", privateValue(money(data.balances.ageOlder))]])}</div>`)}
        ${panel("Overdue by account", data.accounts.length ? html`<div class="iw-list">${data.accounts.map(account => item(privateValue(account.business),
          html`${privateValue(money(account.amountPence))} · ${countLabel(account.invoices, "invoice")}`, "clock", "warn", action("Billing account", "account-sheet", account.id)))}</div>` : note("No overdue balances for this review."))}`
      )}
      ${reconciliationReports(accounting)}
    </div>`;
  }

  function closeReview(data) {
    const counts = monthCounts(data);
    const form = show(html`<form id="iwCloseReview" class="wi-sheet wi-workflow w-sensitive">${title("Save invoice snapshot", monthName(data.period))}
      <div class="wi-body wi-section"><p class="hint">Mark the items you’ve checked. The snapshot records invoice figures, unbilled dispatch counts and your notes. ${receiptSnapshotScope}</p>
        ${closeChecks.map(([key, label]) => html`<label class="wi-check"><input name="reviewed" type="checkbox" value="${key}"><span><strong>${label}</strong><span class="iw-check-note">${counts[key]}</span></span></label>`)}
        ${field("Notes (optional)", html`<textarea name="note" maxlength="500"></textarea>`)}
      </div><footer class="wi-foot"><p class="err" id="wiError" role="alert"></p><div class="row iw-review-footer">
        <span class="iw-batch-progress" data-review-count role="status">0 of ${closeChecks.length} checked</span>
        ${inSheet("Back", "wi-back")}<button class="btn" type="submit">Save invoice snapshot</button>
      </div></footer></form>`, async (name, _element, form) => {
      if (name !== "submit") return;
      await busy(form, async () => {
        const checked = [...form.querySelectorAll("[name=reviewed]:checked")].map(input => input.value);
        await api("POST", root + "/reconciliation?period=" + query(data.period), { revision: data.revision, checked, note: form.elements.note.value.trim() });
        toast("Invoice snapshot saved.");
        await done();
      });
    }, done);
    form.addEventListener("change", () => {
      const selected = form.querySelectorAll("[name=reviewed]:checked").length;
      form.querySelector("[data-review-count]").textContent = selected + " of " + closeChecks.length + " checked";
    });
  }
  function closeSnapshot(data, entry) {
    show(html`<div class="wi-sheet wi-workflow w-sensitive">${title("Invoice reconciliation snapshot", checked(entry.at))}
      <div class="wi-body">${panel(monthName(data.period), html`<div class="iw-panel-body">
        ${keyValues([["Issued", privateValue(money(entry.totals.issuedPence))], ["Unbilled dispatches", entry.orders.unbilled], ["Overdue", privateValue(money(entry.balances.overduePence))],
          ["Reviewed by", privateValue(entry.by)]])}
        ${entry.note ? html`<p class="wi-workflow-note wi-address">${privateValue(entry.note)}</p>` : ""}
      </div>`)}
      ${note(receiptSnapshotScope)}
      ${panel("Checklist at time of review", html`<div class="iw-panel-body">${keyValues(closeChecks.map(([key, label]) => [label, entry.checked.includes(key) ? tag("Reviewed", "ok") : tag("Open")]))}</div>`)}
      </div>${footer(null, "Back")}</div>`, () => {}, done);
  }

  async function openBatch(period = defaultMonth(), back = done) {
    picker = { period, selected: new Set(), delivery: "issue", items: [], next: null, back };
    await loadBatchCandidates(picker);
  }

  async function loadBatchCandidates(state, more = false) {
    const data = await api("GET", root + "/batches?period=" + query(state.period) + (more ? "&after=" + query(state.next) : ""));
    Object.assign(state, { ...data, items: more ? [...state.items, ...data.candidates] : data.candidates });
    batchPicker(state);
  }

  function batchPicker(state) {
    const form = show(html`<form id="iwBatchPicker" class="wi-sheet wi-wide iw-batch w-sensitive">
      ${title("Create invoice batch", monthName(state.period))}
      <div class="wi-body">
        <div class="wi-settings-grid">${field("Dispatch month", html`<input id="iwBatchPeriod" type="month" value="${state.period}" max="${defaultMonth()}">`)}
          ${field("After issuing", html`<select name="delivery" class="wi-picker">${Object.entries(stages).map(([id, label]) => html`<option value="${id}" ${state.delivery === id ? raw("selected") : ""}>${label}</option>`)}</select>`)}</div>
        ${panel("Dispatches to invoice", state.items.length ? html`<div class="iw-list">${state.items.map(entry => {
          const accruing = entry.monthly && !state.closed;
          return html`<label class="item wi-check iw-batch-check"><input type="checkbox" name="entry" value="${entry.id}" ${state.selected.has(entry.id) ? raw("checked") : ""} ${accruing ? raw("disabled") : ""}>
            <span class="tx"><b>${entry.business}</b><span>${entry.monthly ? "Monthly · " : ""}${entry.orders} ${entry.orders === 1 ? "order" : "orders"} · ${checked(entry.dispatchedAt)}</span></span>
            ${accruing ? tag("Month in progress") : ""}</label>`;
        })}</div>` : note("No eligible dispatches in this month."), tag("Up to " + state.maxSelection + " entries"))}
        ${state.next ? inSheet("More dispatches", "batch-more") : ""}
        <div class="iw-qb-match-link"><p class="hint">Invoiced by hand in QuickBooks already?</p>${inSheet("Match with QuickBooks", "qb-matches")}</div>
        ${state.recent.length ? panel("Recent runs", html`<div class="iw-list">${state.recent.map(entry => item(monthName(entry.period),
          checked(entry.at) + " · " + entry.issued + " of " + entry.entries + " issued", "doc", "mut", inSheet("View run", "batch-open", entry.id)))}</div>`) : ""}
      </div><footer class="wi-foot"><p class="err" id="wiError" role="alert"></p><div class="row">
        <span class="iw-batch-progress" data-selection role="status"></span>
        ${inSheet("Back", "wi-back")}
        ${state.items.some(entry => !entry.monthly || state.closed) ? html`<button type="submit" class="btn" disabled>Review selected</button>` : ""}
      </div></footer>
    </form>`, async (name, element, form) => {
      await busy(form, async () => {
        state.delivery = form.elements.delivery.value;
        if (name === "batch-more") await loadBatchCandidates(state, true);
        if (name === "qb-matches") { await quickbooksMatches(() => loadBatchCandidates(state)); return; }
        if (name === "batch-open") batchReview(await api("GET", batchEndpoint(element.dataset.id)), () => loadBatchCandidates(state));
        if (name !== "submit") return;
        if (!state.selected.size || state.selected.size > state.maxSelection) throw new Error("Choose up to " + state.maxSelection + " invoice entries.");
        const review = await api("POST", root + "/batches/preview", { period: state.period, selected: [...state.selected], delivery: state.delivery });
        batchReview(review, () => loadBatchCandidates(state));
      });
    }, state.back);
    const updateSelection = () => {
      const size = state.selected.size;
      const tooMany = size > state.maxSelection;
      form.querySelector("[data-selection]").textContent = tooMany ? size + " selected · Choose up to " + state.maxSelection : size + " selected";
      const review = form.querySelector("[type=submit]");
      if (review) review.disabled = !size || tooMany;
    };
    form.addEventListener("change", event => {
      const control = event.target;
      if (control.name !== "entry") return;
      if (control.checked) state.selected.add(control.value);
      else state.selected.delete(control.value);
      updateSelection();
    });
    updateSelection();
  }

  // Orders invoiced by hand in QuickBooks before automatic invoicing: matched to the QuickBooks invoice so they stop
  // showing as unbilled. Nothing is issued, posted or emailed, and QuickBooks isn't changed.
  async function quickbooksMatches(back, after = null, limit = null, previous = []) {
    const query = new URLSearchParams();
    if (after) query.set("after", after);
    if (limit) query.set("limit", limit);
    const data = await api("GET", root + "/quickbooks-matches" + (query.size ? "?" + query : ""));
    const limitedChoices = data.suggestions.some(entry => entry.candidateCount > entry.candidates?.length);
    const shrink = data.limit > 1 && (data.complete === false || limitedChoices);
    const groups = [["exact", "Found in QuickBooks", "One eligible order and one invoice share a customer and total. Check the details before marking the order."],
      ["ambiguous", "Choose a QuickBooks invoice", "An invoice could match several orders, or an order could match several invoices. Check the invoice number and date against the order before choosing."],
      ["amount", "Found with a different total", "Check the invoice before ticking an order with a different total."],
      ["none", "Not found in QuickBooks", "No matching QuickBooks invoice. These stay unbilled."]];
    const when = (entry) => "Ordered " + checked(entry.createdAt) + (entry.dispatchedAt ? " · dispatched " + checked(entry.dispatchedAt) : "") + (entry.onTab ? " · on a tab" : "");
    const orderDetails = (entry) => "Order " + (entry.orderReference ? entry.orderReference + " · " : "") + money(entry.totalPence) + " · " + when(entry);
    const invoiceDates = new Map(), invoiceTotals = new Map();
    const invoiceDetails = (invoice) => {
      if (!invoiceDates.has(invoice.date)) invoiceDates.set(invoice.date, date(invoice.date));
      if (!invoiceTotals.has(invoice.totalPence)) invoiceTotals.set(invoice.totalPence, money(invoice.totalPence));
      return invoiceDates.get(invoice.date) + " · " + invoiceTotals.get(invoice.totalPence) + (invoice.balancePence === 0 ? " · paid" : "");
    };
    const invoiceLabel = (invoice, includeId = false) => [
      invoice.number, !invoice.number || includeId ? "Invoice ID " + invoice.id : "", invoiceDetails(invoice)
    ].filter(Boolean).join(" · ");
    const labelCounts = (labels) => {
      const counts = new Map();
      for (const label of labels) counts.set(label, (counts.get(label) || 0) + 1);
      return counts;
    };
    const orderLabels = new Map(data.suggestions.map(entry => [entry.orderId, orderDetails(entry)]));
    const orderLabelKey = (entry) => entry.business + "\n" + orderLabels.get(entry.orderId);
    const orderLabelCounts = labelCounts(data.suggestions.filter(entry => entry.match === "ambiguous").map(orderLabelKey));
    const choice = (entry) => {
      const id = "iwQb-" + entry.orderId;
      const limited = entry.candidateCount > entry.candidates.length;
      const includeOrderId = !entry.orderReference || orderLabelCounts.get(orderLabelKey(entry)) > 1;
      const options = entry.candidates.map(invoice => ({ invoice, label: invoiceLabel(invoice) }));
      const optionLabelCounts = labelCounts(options.map(option => option.label));
      return html`<div class="iw-panel-body iw-qb-match-choice">
        <div class="iw-qb-match-order"><b id="${id}-business">${entry.business}</b>
          <span id="${id}-order">${orderLabels.get(entry.orderId)}${includeOrderId ? " · Order ID " + entry.orderId : ""}</span>
        </div>
        <label class="field iw-qb-match-field"><span class="fl" id="${id}-label">QuickBooks invoice</span>
          <select class="wi-picker" name="invoice-choice" data-order-id="${entry.orderId}" aria-labelledby="${id}-label ${id}-business ${id}-order"
            ${limited ? html`aria-describedby="${id}-limit"` : ""}>
            <option value="">Choose an invoice</option>
            ${options.map(({ invoice, label }) => html`<option value="${invoice.id}">${optionLabelCounts.get(label) > 1 ? invoiceLabel(invoice, true) : label}</option>`)}
          </select>
        </label>
        <p class="hint iw-note iw-qb-match-mask-note">Show figures to choose an invoice.</p>
        ${limited ? html`<p class="hint iw-note" id="${id}-limit">Showing ${entry.candidates.length} of ${entry.candidateCount} possible invoices. Review fewer orders to see more choices.</p>` : ""}
      </div>`;
    };
    const row = (entry) => {
      if (entry.match === "ambiguous") return choice(entry);
      if (!entry.invoice) return item(entry.business, orderLabels.get(entry.orderId), "doc", "mut", "");
      return html`<label class="item wi-check iw-batch-check"><input type="checkbox" name="match" value="${entry.orderId}"
          data-remote-id="${entry.invoice.id}" ${entry.match === "exact" ? raw("checked") : ""}>
        <span class="tx"><b>${entry.business}</b><span>${orderLabels.get(entry.orderId)}</span>
        <span>QuickBooks ${invoiceLabel(entry.invoice)}</span></span>
        ${entry.match === "amount" ? tag("Total differs", "warn") : tag("Suggested", "ok")}</label>`;
    };
    const selection = (form) => {
      const picks = new Map(), counts = new Map();
      for (const control of form.querySelectorAll("[name=match]:checked, [name=invoice-choice]")) {
        if (!control.value) continue;
        const remoteId = control.dataset.remoteId || control.value;
        picks.set(control.dataset.orderId || control.value, remoteId);
        counts.set(remoteId, (counts.get(remoteId) || 0) + 1);
      }
      return { picks, counts, conflict: counts.size < picks.size };
    };
    const conflictMessage = "Each QuickBooks invoice can be linked to one order. Clear the duplicate selections to continue.";
    const form = show(html`<form id="iwQbMatches" class="wi-sheet wi-wide iw-batch w-sensitive">
      ${title("Match with QuickBooks", data.company ? "QuickBooks Live · " + data.company : "QuickBooks Live")}
      <div class="wi-body"><p class="hint">For orders already invoiced by hand in QuickBooks. Mark the selected orders as invoiced to remove them from unbilled orders. Nothing is sent to customers, and nothing changes in QuickBooks.</p>
        ${data.suggestions.length ? groups.map(([kind, name, hint]) => {
          const entries = data.suggestions.filter(entry => entry.match === kind);
          return entries.length ? panel(name, html`<div class="iw-panel-body">${note(hint)}
            ${kind === "ambiguous" && shrink && limitedChoices ? html`<div class="wi-workflow-actions">${inSheet("Review fewer orders", "wi-matches-smaller")}</div>` : ""}
          </div><div class="iw-list">${entries.map(row)}</div>`, tag(String(entries.length))) : "";
        }) : data.complete === false
          ? note("This date range contains too many orders or QuickBooks invoices to confirm matches." + (shrink ? " Try reviewing fewer orders at once." : data.next ? " Continue to the next order to keep reviewing." : ""))
          : note("No unbilled dispatches on this page.")}
        ${shrink && data.complete === false ? inSheet("Review fewer orders", "wi-matches-smaller") : ""}
      </div><footer class="wi-foot"><p class="err" id="wiError" role="alert"></p><p class="err" id="iwQbConflict" role="alert"></p><div class="row">
        <span class="iw-batch-progress" data-selection role="status"></span>
        ${inSheet("Back", "wi-back")}
        ${previous.length ? inSheet("Previous orders", "wi-matches-previous") : ""}
        ${data.next ? inSheet("Next orders", "wi-matches-next") : ""}
        ${data.suggestions.some(entry => entry.invoice || entry.candidates?.length) ? html`<button type="submit" class="btn">Mark as already invoiced</button>` : ""}
      </div></footer></form>`, async (name, _element, form) => {
      if (name === "wi-matches-smaller") return busy(form, () => quickbooksMatches(back, after, Math.ceil(data.limit / 2), previous));
      if (name === "wi-matches-next") return busy(form, () => quickbooksMatches(back, data.next, limit, [...previous, { after, limit }]));
      if (name === "wi-matches-previous") {
        const page = previous.at(-1);
        return busy(form, () => quickbooksMatches(back, page.after, page.limit, previous.slice(0, -1)));
      }
      if (name !== "submit") return;
      await busy(form, async () => {
        const { picks, conflict } = selection(form);
        if (conflict) throw new Error(conflictMessage);
        const matches = data.suggestions.filter(entry => picks.has(entry.orderId))
          .map(entry => ({ orderId: entry.orderId, version: entry.version, remoteId: picks.get(entry.orderId) }));
        if (!matches.length) throw new Error("Select the orders to mark as already invoiced.");
        const result = await api("POST", root + "/quickbooks-matches", { matches, review: data.review, after, limit });
        toast(countLabel(result.recorded, "order") + " marked as invoiced in QuickBooks. Nothing was emailed.");
        await back();
      });
    }, back);
    const update = () => {
      const { picks, counts, conflict } = selection(form);
      const size = picks.size;
      form.querySelector("[data-selection]").textContent = size + " selected";
      const feedback = form.querySelector("#iwQbConflict");
      feedback.textContent = conflict ? conflictMessage : "";
      for (const control of form.querySelectorAll("[name=invoice-choice]")) {
        if (counts.get(control.value) > 1) {
          control.setAttribute("aria-invalid", "true");
          control.setAttribute("aria-errormessage", feedback.id);
        } else {
          control.removeAttribute("aria-invalid");
          control.removeAttribute("aria-errormessage");
        }
      }
      const submit = form.querySelector("[type=submit]");
      if (submit) { submit.disabled = !size || conflict; submit.textContent = size ? "Mark " + countLabel(size, "order") + " as already invoiced" : "Mark as already invoiced"; }
    };
    form.addEventListener("change", update);
    update();
  }

  function batchReview(review, back) {
    const approved = review.state === "approved";
    const pending = review.items.filter(value => ["waiting", "working"].includes(value.state));
    const complete = review.items.filter(value => value.state === "issued");
    const caption = stages[review.delivery] + (review.environment ? " · QuickBooks " + (review.environment === "production" ? "Live" : "Sandbox") : "");
    const next = async () => batchReview(await api("GET", batchEndpoint(review.id)), back);
    show(html`<form id="iwBatchReview" class="wi-sheet wi-wide iw-batch w-sensitive">
      ${title(approved ? "Batch progress" : "Review invoice batch", monthName(review.period) + " · " + caption)}
      <div class="wi-body">
        ${stats(approved ? [["Issued", complete.length + " of " + review.items.length], ["Posted", review.items.filter(value => value.posted).length],
          ["Emailed", review.items.filter(value => value.emailed).length]]
          : [["Ready", pending.length], ["Invoice total", money(pending.reduce((sum, value) => sum + value.grossPence, 0))],
            ["Needs attention", review.items.length - pending.length]])}
        ${panel("Invoices", html`<div class="iw-list">${review.items.map(entry => {
          const status = entry.state === "failed" ? tag("Needs review", "warn") : entry.state === "issued" ? tag("Issued", "ok") : tag(approved ? "Waiting" : "Ready", "acc");
          return html`<div class="item iw-batch-entry"><div class="tx"><b>${entry.business}</b><span>${entry.number ? entry.number + " · " : ""}${entry.orders.length} ${entry.orders.length === 1 ? "order" : "orders"}${entry.due ? " · Due " + date(entry.due) : ""}</span>
            <span>${entry.email ? (review.delivery === "email" ? "Send to " : "Billing email ") + entry.email : "No email on file"}</span>
            ${entry.reason ? html`<span class="iw-batch-reason">${entry.reason}</span>` : ""}</div>
            <div class="iw-batch-entry-end">${entry.grossPence !== null ? html`<strong class="num">${money(entry.grossPence)}</strong>` : ""}
              <div class="wi-workflow-actions">${status}${entry.posted ? tag("Posted", "ok") : ""}${entry.emailed ? tag("Emailed", "ok") : ""}</div>
              ${entry.invoiceId ? inSheet("Open invoice", "batch-invoice", entry.invoiceId) : ""}
              ${entry.jobState === "held" && entry.exportState !== "review" && entry.exportState !== "paused" ? inSheet("Retry delivery", "batch-retry", entry.id) : ""}
            </div></div>`;
        })}</div>`)}
        <p class="wi-approval-feedback wi-workflow-note" data-batch-feedback role="status"></p>
        ${approved ? html`<div class="wi-workflow-actions">${inSheet("Refresh progress", "batch-refresh")}${pending.length ? inSheet("Continue issuing", "batch-run") : ""}</div>` : ""}
      </div>${footer(!approved && pending.length ? "Approve and issue" : null, "Back")}
    </form>`, async (name, element, form) => {
      await busy(form, async () => {
        if (name === "batch-invoice") await openInvoice(element.dataset.id, next);
        if (name === "batch-refresh") batchReview(await api("GET", batchEndpoint(review.id)), back);
        if (name === "batch-retry") {
          await api("POST", "/api/admin/wholesale/auto-invoicing/batch:" + element.dataset.id + "/retry", {});
          batchReview(await api("GET", batchEndpoint(review.id)), back);
        }
        if (name === "batch-run" || (name === "submit" && !approved)) {
          const feedback = form.querySelector("[data-batch-feedback]");
          feedback.textContent = approved ? "Continuing this batch…" : "Approving batch…";
          let progress = approved ? review : await api("POST", batchEndpoint(review.id) + "/approve", { reviewed: true });
          const waiting = progress.items.filter(value => ["waiting", "working"].includes(value.state));
          for (const [index, entry] of waiting.entries()) {
            feedback.textContent = "Processing invoice " + (index + 1) + " of " + waiting.length + "…";
            progress = await api("POST", batchEndpoint(progress.id) + "/items/" + entry.id + "/run", {});
          }
          batchReview(progress, back);
        }
      });
    }, back);
  }

  function select(id) {
    if (id === "collections") id = "invoices";
    if (active !== id && (id === "accounts" || tabs.some(([key]) => key === id))) { resetToday(); active = id; }
  }
  function searchAccounts(value) {
    accountSearch = value; directory = null;
    const preview = document.querySelector("[data-iw-account-detail]");
    if (preview) preview.hidden = true;
    const feedback = document.querySelector("[data-iw-account-feedback]:not(:empty)");
    if (feedback) feedback.textContent = "";
    accountSheetRequest++;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { if (document.getElementById("iwAccountSearch")) void reload(); }, 220);
  }
  function filterPending() {
    const view = document.querySelector(".ph-reconciliation");
    if (!view) return;
    for (const control of view.querySelectorAll("[data-iw-filter-action]")) control.inert = true;
    view.querySelector("#iwFilterPending").hidden = false;
  }
  async function change(target) {
    if (target.id === "iwView") { location.hash = link(target.value); return; }
    if (target.id === "iwClosePeriod") {
      if (!target.value || !target.validity.valid) {
        target.value = reviewMonth || defaultMonth();
        return;
      }
      reviewMonth = target.value;
      const panel = target.closest(".ph-reconciliation");
      for (const region of panel.querySelectorAll(".ph-reconciliation-actions, .iw-split, [data-iw-receipt-cover], [data-act='wh-invoice-close-refresh']")) region.inert = true;
      panel.querySelector("#iwClosePending").hidden = false;
      await reload();
      return;
    }
    if (target.id === "iwBatchPeriod" && picker && target.value) {
      const state = picker, old = state.period, previousSelection = state.selected;
      await busy(target.form, async () => {
        state.delivery = target.form.elements.delivery.value;
        state.period = target.value; state.selected = new Set();
        try { await loadBatchCandidates(state); }
        catch (error) { state.period = old; state.selected = previousSelection; target.value = old; throw error; }
      });
    }
  }
  async function act(name, id, trigger) {
    if (name.startsWith("recovery-")) { await recoveryAct(name.slice("recovery-".length), id, trigger); return true; }
    if (name === "view") { location.hash = id === "collections" ? link("invoices", { queue: "overdue" }) : link(id); return true; }
    if (name === "today-filter") { todayFilter = todayFilters.some(([key]) => key === id) ? id : "all"; await reload(); return true; }
    if (name === "account") {
      accountId = id;
      if (!document.querySelector(".iw-accounts > .iw-stack:last-child")?.getClientRects().length) {
        const previous = trigger.closest(".iw-account-list").querySelector("[data-iw-account-feedback]:not(:empty)");
        if (previous) previous.textContent = "";
        const feedback = trigger.querySelector("[data-iw-account-feedback]");
        feedback.textContent = "Loading billing details…";
        await openAccount(id, done, () => trigger.isConnected, { opener: trigger, feedback });
      }
      else await reload();
      return true;
    }
    if (name === "account-sheet") { await openAccount(id, done, undefined, { handoff: true }); return true; }
    if (name === "accounts-more" && directory?.next) {
      const previous = directory, search = accountSearch;
      const page = await api("GET", workspaceAccountsPath(search, previous.next));
      if (directory !== previous || accountSearch !== search) return true;
      directory = previous.customerDirectory === page.customerDirectory ? { ...page, accounts: [...previous.accounts, ...page.accounts] } : null;
      await reload(); return true;
    }
    if (name === "accounts-refresh") { await reload(); return true; }
    if (name === "statement") { await openStatement(id, closeSheet, () => trigger.getClientRects().length && accountId === id); return true; }
    if (name === "schedule") { await editSchedule(id, closeSheet, done); return true; }
    if (name === "reminder") { await openReminder(id); return true; }
    if (name === "review-billing") { await openBillingReview(id); return true; }
    if (name === "batch") { await openBatch(id || undefined); return true; }
    if (name === "close-refresh") { await reload(); return true; }
    if (name === "close-review" && reviewData) { closeReview(reviewData); return true; }
    if (name === "close-snapshot" && reviewData) {
      const entry = reviewData.snapshots.find(value => String(value.id) === id);
      if (entry) closeSnapshot(reviewData, entry);
      return true;
    }
    return false;
  }

  return {
    nav, heading, ui, todayView, accountsView, mountAccountDetails, reconciliationView, openAccount, openStatement, filterPending, change, act, searchAccounts, select, resetToday, selectToday, hideDetail,
    registerReceipts(value) { receipts = value; },
    resetTodaySelection() { todaySelection = undefined; },
    current: () => active,
    state: () => ({ active, accountId, accountSearch, reviewMonth, todayFilter, todaySelection }),
    restore(saved) {
      if (!saved) return;
      select(saved.active); accountId = saved.accountId || ""; accountSearch = saved.accountSearch || "";
      reviewMonth = saved.reviewMonth || ""; todayFilter = saved.todayFilter || "all"; todaySelection = saved.todaySelection; directory = null;
    },
    clear() { resetToday(); accountSheetRequest++; statementRequest++; reviewRequest++; active = "today"; todayFilter = "all"; todaySelection = undefined; accountId = accountSearch = reviewMonth = ""; directory = reviewData = picker = null; clearTimeout(searchTimer); },
  };
};
