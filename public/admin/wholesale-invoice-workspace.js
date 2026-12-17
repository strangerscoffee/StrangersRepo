// Payment Hub shares Admin controls and the existing invoice workflow sheets.
window.WholesaleInvoiceWorkspace = function ({ api, html, raw, svg, put, title, footer, field, show, busy, reload, closeSheet, toast, revealFigures,
  money, date, today, checked, openInvoice, openReminder, openBillingReview, openAdjustments, orderDetail, renderInvoice, renderAutoItem }) {
  const root = "/api/admin/wholesale/invoicing";
  const tabs = [
    ["today", "Today", '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5"/>'],
    ["payments", "Payments", '<path d="M17 7 7 17m0-8v8h8"/>'],
    ["invoices", "Invoices", '<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6M9 16h6"/>'],
    ["reconciliation", "Reconcile", '<path d="M12 3v18m-5 0h10M4 6h16M5 6l-3 7c0 2 6 2 6 0L5 6Zm14 0-3 7c0 2 6 2 6 0l-3-7Z"/>'],
  ];
  const defaultMonth = () => today().slice(0, 7);
  const monthName = (value) => new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(value + "-15T00:00:00Z"));
  const scheduleLabel = (value) => value === "monthly" ? "Monthly" : "On dispatch";
  const stages = { issue: "Issue invoices", export: "Issue and post to QuickBooks", email: "Issue, post and email" };
  const statementPath = (id) => root + "/accounts/" + encodeURIComponent(id) + "/statement";
  let active = "today", accountId = "", accountSearch = "", directory = null, searchTimer, accountSheetRequest = 0, statementRequest = 0;
  let directoryRequest = 0;
  let reviewMonth = "", reviewRequest = 0;
  let picker = null;
  let todayData, todayRequest = 0, recoveryReview, receipts, todayFilter = "all", todaySelection;
  const done = async () => { closeSheet(); await reload(); };
  const accountEndpoint = (id) => root + "/accounts/" + encodeURIComponent(id);
  const crmBillingPath = (id, branch = "all") => "#payment-hub/invoices?" + new URLSearchParams({ tool: "account", customer: id, branch });
  const crmDirectory = "#crm/customers?source=wholesale";
  const workspaceAccountsPath = (search, after = "") => root + "/accounts?workspace=1&includeDirectory=1&q=" + encodeURIComponent(search) +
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
  const balances = (entries, mask = privateValue) => html`<dl class="ph-balances">${entries.map(([label, value]) => html`<div><dt>${label}</dt><dd>${mask(value)}</dd></div>`)}</dl>`;
  const detail = ({ title, subtitle, status, back = "Back to work queue", backAction = "detail-back", stickyBack = false, body, actions, actionClass = "", publicTitle = false }) => {
    const backButton = html`<button type="button" class="btn soft sm ph-back" data-act="wh-invoice-${backAction}">${svg("chev")}${back}</button>`;
    return html`<section class="glass group iw-panel ph-record-detail" aria-labelledby="phDetailTitle">
      ${stickyBack ? html`<div class="ph-backbar">${backButton}</div>` : ""}
      <header>${stickyBack ? "" : backButton}
        <div><h3 id="phDetailTitle" tabindex="-1">${publicTitle ? title : privateValue(title)}</h3>${subtitle ? html`<p class="hint ph-detail-subtitle">${privateValue(subtitle)}</p>` : ""}</div>${status || ""}</header>
      ${body || actions ? html`<div class="iw-panel-body">${body}${actions ? html`<div class="ph-record-actions ${actionClass}">${actions}</div>` : ""}</div>` : ""}
    </section>`;
  };
  const register = (queue, selection, open = false) => html`<div class="iw-register ph-register${open ? " ph-detail-open" : ""}"><div class="ph-register-queue">${queue}</div><div class="iw-stack iw-register-context ph-register-detail">${selection}</div></div>`;
  const initials = name => String(name || "Customer").trim().split(/\s+/).filter(word => /\p{L}/u.test(word)).slice(0, 2).map(word => [...word][0]).join("").toLocaleUpperCase("en-GB");
  const row = ({ name, detail, amount, status, classification, tone = "acc", icon = "doc", action, id, className = "", selected = false, publicLabel = false }) => html`<button class="item ph-row ${className}" type="button" data-act="wh-invoice-${action}" data-id="${id}" data-ph-row ${selected ? raw('data-selected="true" aria-current="true"') : ""}>
    ${action?.startsWith("today-") ? html`<span class="ic ph-work-avatar" aria-hidden="true">${privateValue(initials(name))}</span>` : html`<span class="ic ${tone}" aria-hidden="true">${svg(icon)}</span>`}
    <span class="tx"><b>${publicLabel ? name : privateValue(name)}</b>${detail ? html`<span>${publicLabel ? detail : privateValue(detail)}</span>` : ""}</span>
    <span class="ph-row-end">${amount ? html`<strong class="num">${privateValue(amount)}</strong>` : ""}${status ? tag(status, tone) : ""}${classification ? tag(classification) : ""}</span><span class="chev">${svg("chev")}</span></button>`;
  function finishDetail(pane, content) {
    const active = document.activeElement;
    const restore = pane.contains(active) ? (active.matches(".ph-back") ? ".ph-back" : "#phDetailTitle") : "";
    put(pane, content);
    pane.removeAttribute("aria-busy");
    if (restore) pane.querySelector(restore)?.focus({ preventScroll: true });
  }
  const searchCopy = {
    today: ["Search Payment Hub", "Search business or reference"],
    invoices: ["Search Payment Hub", "Business, invoice or order"],
    payments: ["Search Payment Hub", "Name, ref, amount"],
    reconciliation: ["Filter CSV exports and receipts in review", "Filter CSVs and receipt review"],
  };
  function search(value, view = active) {
    const [label, placeholder] = searchCopy[view] || searchCopy.today;
    return html`<label class="search ph-search">${svg("search")}<input id="wiSearch" type="search" aria-label="${label}" placeholder="${placeholder}" maxlength="120" value="${value}"></label>`;
  }
  const ui = { action, tag, stats, heading, panel, note, keyValues, privateValue: (value) => privateValue(value), register, filters, balances, detail, finishDetail, row, initials, link, search, accountLink: crmBillingPath, countLabel };

  function nav(view = active) {
    return html`<div class="iw-navigation"><nav class="iw-tabs" aria-label="Payment Hub views">
      ${tabs.map(([id, label, icon]) => html`<a href="${link(id)}" aria-current="${view === id ? "page" : "false"}" data-act="wh-invoice-view" data-id="${id}"><svg class="i" viewBox="0 0 24 24" aria-hidden="true">${raw(icon)}</svg>${label}</a>`)}
    </nav></div>`;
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
    return html`<section class="glass group iw-panel iw-recovery-panel ph-record-detail" id="iwRecovery" aria-labelledby="iwRecoveryTitle">
      <header><h3 id="iwRecoveryTitle" tabindex="-1">QuickBooks posting</h3>
        <button type="button" class="btn soft sm iw-recovery-close" data-act="wh-invoice-recovery-close" data-id="${id}" aria-label="Close invoice review">${svg("chev")} Back</button></header>
      <div class="iw-panel-body">
        ${workIdentity(row.business || "Customer", amount, html`Invoice ${privateValue(invoiceNumber(row.number))}${entry.orderReference ? html` · ${privateValue(entry.orderReference)}` : ""}`)}
        <section class="iw-recovery-status" data-tone="${done ? "ok" : "warn"}" aria-labelledby="iwRecoveryStatus">
          <span class="ic ${done ? "ok" : "warn"}">${svg(done ? "ok" : retrying ? "clock" : "warn")}</span>
          <div><h4 id="iwRecoveryStatus" tabindex="-1">${headline}</h4><p class="hint">${detail}</p><p class="hint iw-recovery-stamp">${stamp}</p></div>
        </section>
        ${entry.remoteNumber ? keyValues([["QuickBooks invoice", privateValue(invoiceNumber(entry.remoteNumber))]]) : ""}
        ${activity.length ? html`<section class="iw-recovery-activity" aria-labelledby="iwRecoveryActivity">
          <h4 id="iwRecoveryActivity">Activity</h4><ol>${activity.map(event => html`<li><span class="ic ${event.type === "attempted" || done ? "ok" : "warn"}" aria-hidden="true">${svg(event.type === "attempted" || done ? "ok" : "clock")}</span><div><strong class="iw-recovery-label">${recoveryActivity[event.type]}</strong>${recoveryTime(event.at)}</div></li>`)}</ol>
        </section>` : ""}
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
        <a class="btn soft sm ph-work-link" href="${link("invoices", { invoice: row.id })}">${done ? "Open invoice" : "View saved invoice"}</a>
      </div>
    </section>`;
  }

  const todayFilters = [["all", "All"], ["review", "Exceptions"], ["overdue", "Overdue"], ["ready", "Ready to invoice"]];
  function todayPath(q, cursor = "", recovery = "") {
    const params = new URLSearchParams({ ...(q ? { q } : {}), ...(cursor ? { recoveryAfter: cursor } : {}), ...(recovery ? { recovery } : {}) });
    return root + "/today" + (params.size ? `?${params}` : "");
  }

  const todayGroup = (heading, body) => html`<section class="ph-queue-group"><h4>${heading}</h4>${body}</section>`;
  const workIdentity = (name, amount, subtitle, isPublic = false) => html`<div class="ph-work-identity"><h4>${isPublic ? name : privateValue(name)}</h4>${subtitle ? html`<p class="hint">${subtitle}</p>` : ""}${amount ? html`<strong class="ph-work-amount">${privateValue(amount)}</strong>` : ""}</div>`;
  const workFooter = controls => html`<footer class="ph-work-footer">${controls}</footer>`;
  const automaticLink = (q = "", history = false) => link("today", { tool: "automatic", q, ...(history ? { activity: "history" } : {}) });
  const workButtonLink = (target, text, icon = "") => html`<a class="btn soft sm ph-work-link" href="${target}">${icon ? svg(icon) : ""}${text}</a>`;
  const workFilters = (label, body, open) => html`<details class="ph-work-filters" ${open || document.activeElement?.closest(".ph-work-filters") ? raw("open") : ""}>
    <summary class="btn soft sm">${svg("search")}${label}</summary><div>${body}</div></details>`;
  const workDate = value => new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/London" }).format(new Date(value + "T12:00:00Z"));
  const workShortDate = (value, fromDay = false) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" }).format(fromDay ? new Date(value + "T12:00:00Z") : value);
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
    if (model.automaticView) return automaticContent(model, review);
    const { summary, issues, resolved = [], overdue: overdueRows, dispatched, ready = [], recoveryNext } = model.data;
    const { reviewCount = 0, overdueCount = 0, overduePence = 0, outstandingPence = 0 } = summary || {};
    // The server excludes holds already represented by billing or posting reviews.
    const held = model.data.held?.items || [];
    const heldCount = model.data.held?.count ?? held.length;
    const moreHeld = model.data.held?.matches > held.length;
    const reviewReceipts = model.receipts?.receipts || [];
    const split = model.receipts?.reviewFilter === "decision" ? receipts.reviewCounts?.(model.receipts, "decision") : null;
    const receiptCount = split?.decision ?? model.receipts?.summary?.reviewCount ?? reviewReceipts.length;
    const awaitingRefreshCount = split?.refresh;
    const environment = model.receipts?.company?.environment === "sandbox" ? "Sandbox" : "Live";
    const company = model.receipts?.company?.name || "QuickBooks";
    const receiptWarning = receiptQueueNotice(model.receipts), reviewTotal = reviewCount + heldCount + receiptCount;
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
    // A held invoice is one task. Keep the full overdue balance and the dedicated filter.
    const overdue = all ? overdueRows.filter(invoice => !held.some(entry => entry.invoiceId === invoice.id)) : overdueRows;
    const overdueTasks = Math.max(0, overdueCount - (model.data.held?.overdueCount || 0));
    const moreOverdue = !searching && overdueCount > overdueRows.length;
    const dispatchCount = !searching ? dispatched : 0;
    const moreDispatches = dispatchCount > ready.filter(order => order.cadence !== "monthly").length;
    const batchReady = moreDispatches || ready.some(order => order.cadence === "monthly");
    const moreReceiptReviews = receiptCount > Math.min(reviewReceipts.length, 5);
    const hasExceptions = held.length || moreHeld || issues.length || reviewReceipts.length || moreReceiptReviews || recoveryNext || moreExceptions;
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
      <h3 id="phTodayQueueTitle" class="sc-sr-only">Work queue</h3>
      <div class="ph-work-head">${heading("Today", `${workDate(today())} · ${countLabel(reviewTotal + overdueTasks + Math.max(dispatched, ready.length), "task")}${receiptWarning ? " in available queues" : ""}`, action("Create batch", "batch"))}</div>
      ${matchingInvoices.length ? todayGroup("Matching invoices", html`<div class="iw-list">${matchingInvoices.map(invoice => row({ name: invoice.billTo.name,
        detail: invoice.number, status: "Invoice", icon: "doc", action: "today-invoice", id: invoice.id, selected: selected("invoice", invoice.id) }))}</div>`) : ""}
      ${matchingReceipts.length ? todayGroup("Matching receipts", html`<div class="iw-list">${matchingReceipts.slice(0, 8).map(receipt => receipts.row(receipt, model.matchingReceipts.company, true, selected("payment", receipt.paymentId)))}</div>
        <div class="ph-queue-link"><a class="btn soft sm" href="${link("payments", { q: model.q })}">View matching receipts</a></div>`) : ""}
      ${showExceptions ? todayGroup("Needs a decision", html`
        ${held.length || reviewReceipts.length || issues.length ? html`<div class="iw-list">${held.map(entry => row({
          name: entry.business || "Customer", detail: [entry.invoiceNumber ? "Invoice " + entry.invoiceNumber : entry.orderReference, entry.overdue ? "Overdue" : "",
            /^(?:QuickBooks: )?Number taken:/.test(entry.reason) ? "Number already in use in QuickBooks" : entry.reason || "Automatic invoice on hold"].filter(Boolean).join(" · "),
          status: "Review invoice", tone: "warn", action: "today-held", id: entry.source,
        }))}${reviewReceipts.slice(0, 5).map(receipt => receipts.row(receipt, model.receipts.company, true, selected("payment", receipt.paymentId)))}
          ${issues.map(invoice => invoice.recovery ? recoveryItem(invoice, model, review) : row({ name: invoice.business,
            detail: invoice.number + " · " + invoice.reason, status: "Review invoice", tone: "warn", icon: "warn", action: "today-invoice", id: invoice.id, selected: selected("invoice", invoice.id) }))}</div>`
          : !hasExceptions ? queueMessage(receiptNotice ? "No invoice exceptions in this queue." : "No billing or payment exceptions in this queue.", "ok") : ""}
        ${moreHeld ? html`<div class="ph-queue-link">${workButtonLink(automaticLink(model.q), "View automatic invoices")}</div>` : ""}
        ${moreReceiptReviews ? html`<div class="ph-queue-link"><a class="btn soft sm" href="${reviewQueueLink(model.receipts, split ? "decision" : "review", model.q)}">${split ? "View receipts needing your decision" : "View receipt reviews"}</a></div>` : ""}
        ${recoveryNext ? html`<div class="w-more iw-recovery-pages">
          ${model.pageFailed ? html`<p class="hint" role="status">Couldn’t load more QuickBooks reviews.</p>` : ""}
          <button class="btn soft sm" type="button" data-act="wh-invoice-recovery-more" data-id="" aria-disabled="${String(!!model.loadingPage)}">${model.loadingPage ? "Loading QuickBooks reviews…" : "Load more QuickBooks reviews"}</button>
        </div>` : ""}
        ${moreExceptions ? html`<div class="ph-queue-link"><a class="btn soft sm" href="${link("invoices", { queue: "review" })}">View all invoice exceptions</a></div>` : ""}`) : ""}
      ${showOverdue ? todayGroup("Overdue", html`
        ${overdue.length ? html`<div class="iw-list">${overdue.map(invoice => row({ name: invoice.business, detail: invoice.number + (invoice.due ? " · Due " + workShortDate(invoice.due, true) : ""),
          amount: money(invoice.balancePence), status: "Overdue", tone: "bad", icon: "clock", action: "today-invoice", id: invoice.id, selected: selected("invoice", invoice.id) }))}</div>`
          : !moreOverdue ? queueMessage("No overdue invoices in this queue.", "ok") : ""}
        ${moreOverdue ? html`<div class="ph-queue-link"><a class="btn soft sm" href="${link("invoices", { queue: "overdue" })}">View overdue invoices</a></div>` : ""}`) : ""}
      ${showReady ? todayGroup("Ready to invoice", html`
        ${ready.length ? html`<div class="iw-list">${ready.map(order => row({ name: order.business,
          detail: `${order.cadence === "monthly" ? "Monthly" : order.dispatchedAt ? `Dispatched ${workShortDate(order.dispatchedAt)}` : "Dispatched"} · ${order.reference || order.id}`,
          amount: Number.isFinite(order.totalPence) ? money(order.totalPence) : "", status: "Ready", icon: "box", action: "today-order", id: order.id, selected: selected("order", order.id) }))}</div>`
          : queueMessage(dispatchCount ? countLabel(dispatchCount, "dispatched order") + " ready this month."
            : searching ? "No orders ready to invoice match this search." : "No eligible dispatches this month.", dispatchCount ? "doc" : "ok")}
        ${batchReady ? html`<div class="ph-queue-link">${action("Review monthly batch", "batch")}</div>` : ""}`) : ""}
      ${showResolved ? todayGroup("Resolved today", html`<div class="iw-list">${resolvedRows.map(invoice => recoveryItem(invoice, model, review))}</div>`) : ""}
      ${noMatches ? queueMessage(searchNotice || receiptNotice ? "No matches in the available records." : "No matches in this work queue.", "search") : ""}
      ${!hasResults && !searching && !receiptNotice ? queueMessage("Nothing needs attention today.", "ok", "ok") : ""}
      ${searchNotice ? queueMessage(searchNotice, "warn", "warn") : ""}
      ${receiptNotice && !(invoiceSearchUnavailable && receiptSearchUnavailable && !model.receipts) ? queueMessage(receiptNotice, "warn", "warn") : ""}
      ${shown("review") && awaitingRefreshCount > 0 ? html`<div class="ph-queue-link ph-refresh-queue-link">${refreshQueueLink(model.receipts, awaitingRefreshCount, model.q)}</div>` : ""}
      ${workFooter(html`${workButtonLink(automaticLink(model.q), "Automatic invoices")}${workButtonLink(automaticLink(model.q, true), "Posting history")}
        ${workFilters("Find work", html`${ui.search(model.q, "today")}${filters(todayFilters, todayFilter, "today-filter", "Today’s queues")}`, searching || !all)}`)}
    </section>`;
    const selection = html`<div class="iw-recovery-desktop"></div>
      <div class="ph-today-selection" ${model.selectionPending ? raw('aria-busy="true"') : ""}>${model.selection || panel("Selected record", note("Choose a receipt, invoice or order from the work queue."))}</div>`;
    return html`${hasSelectable ? register(queue, selection, !!model.detailOpen) : queue}
      <details class="ph-work-totals"><summary>Queue totals</summary>${stats([["Confirmed outstanding", money(outstandingPence), "QuickBooks and Strangers records"], ["Overdue", money(overduePence), countLabel(overdueCount, "invoice")],
      ["Needs review", needsReview, `${receiptSource} · ${countLabel(reviewCount + heldCount, "invoice")}`]])}</details>`;
  }

  const automaticWaiting = item => ["pending", "issued", "exporting", "held"].includes(item.state);
  const automaticLabel = item => item.state === "held" ? "Needs attention" : item.quickbooks?.email === "sent" ? "Emailed"
    : item.quickbooks?.state === "linked" ? "Posted" : item.state === "skipped" ? "Do by hand" : item.invoiceId ? "Issued" : "Waiting";
  function automaticDetail(entry) {
    if (!entry) return detail({ title: "Posting status", publicTitle: true, body: note("No automatic invoice activity to review.") });
    const qb = entry.quickbooks;
    const steps = [
      ["Invoice issued", entry.issuedAt && checked(entry.issuedAt), entry.invoiceId ? "Issued" : "Waiting"],
      ["QuickBooks posting", qb?.environment === "sandbox" ? "Sandbox" : "Live", qb?.state === "linked" ? "Posted" : qb?.recoveryRequired ? "Unconfirmed" : qb?.state === "review" ? "Needs review" : qb ? "Waiting" : "No posting recorded"],
      ["Customer email", "", qb?.email === "sent" ? "Sent" : qb?.email ? emailLabels[qb.email] || "Waiting" : "No email recorded"],
    ];
    return detail({ title: "Posting status", publicTitle: true, back: "Back to automatic invoices", backAction: "automatic-back", stickyBack: true,
      body: html`${workIdentity(entry.business || "Customer", Number.isFinite(entry.totalPence) ? money(entry.totalPence) : "",
        [entry.invoiceNumber && `Invoice ${entry.invoiceNumber}`, entry.orderReference].filter(Boolean).join(" · "))}
        <ol class="ph-work-steps">${steps.map(([name, info, status]) => html`<li><span class="ic ${["Issued", "Posted", "Sent"].includes(status) ? "ok" : "acc"}" aria-hidden="true">${svg(["Issued", "Posted", "Sent"].includes(status) ? "ok" : "clock")}</span><div><strong>${name}</strong>${info ? html`<p class="hint">${info}</p>` : ""}</div>${tag(status)}</li>`)}</ol>
        ${automaticWaiting(entry) ? renderAutoItem(entry) : ""}`,
      actions: html`${qb?.recoveryRequired ? workButtonLink(link("today", { tool: "automatic", recovery: qb.id }), "Check posting") : ""}
        ${entry.invoiceId ? workButtonLink(link("invoices", { invoice: entry.invoiceId }), "Open invoice", "out") : ""}
        ${entry.orderId ? workButtonLink("#wholesale/orders?order=" + query(entry.orderId), "Open order", "out") : ""}` });
  }

  function automaticContent(model, review) {
    const { automatic, history, selectedAuto, q } = model;
    const recoveries = recoveryRows(model.data);
    const recoveryIds = new Set(recoveries.map(row => row.id));
    const entries = (automatic?.items || []).filter(entry => !recoveryIds.has(entry.invoiceId) && (!q ||
      [entry.business, entry.invoiceNumber, entry.orderReference, entry.orderId].some(value => String(value || "").toLowerCase().includes(q.toLowerCase()))));
    const waiting = entries.filter(automaticWaiting), completed = entries.filter(entry => !automaticWaiting(entry));
    const pending = recoveries.filter(value => !recoveryDone(value.recovery)), recovered = recoveries.filter(value => recoveryDone(value.recovery));
    const display = values => values.map(entry => row({ name: entry.business || "Customer", detail: [entry.invoiceNumber && `Invoice ${entry.invoiceNumber}`,
      entry.orderReference, checked(entry.updatedAt)].filter(Boolean).join(" · "), amount: Number.isFinite(entry.totalPence) ? money(entry.totalPence) : "",
      status: automaticLabel(entry), icon: automaticWaiting(entry) ? "clock" : "ok", tone: automaticWaiting(entry) ? "warn" : "ok",
      action: "today-automatic", id: entry.source, selected: selectedAuto === entry.source }));
    const recoveryButton = model.data.recoveryNext ? html`<div class="ph-queue-link"><button class="btn soft sm" type="button" data-act="wh-invoice-recovery-more" data-id="" aria-disabled="${String(!!model.loadingPage)}">${model.loadingPage ? "Loading QuickBooks reviews…" : "Load more QuickBooks reviews"}</button>${model.pageFailed ? note("Couldn’t load more QuickBooks reviews.") : ""}</div>` : "";
    const queue = html`<section class="glass group iw-panel ph-today-queue" aria-labelledby="phTodayQueueTitle">
      <h3 id="phTodayQueueTitle" class="sc-sr-only">Automatic invoice activity</h3>
      <div class="ph-work-head">${heading(history ? "Posting history" : "Automatic invoices", "Dispatch and QuickBooks activity", workButtonLink("#settings/invoices", "Settings"))}</div>
      ${!automatic ? queueMessage("Automatic invoice activity is unavailable.", "warn", "warn") : ""}
      ${!history && (waiting.length || pending.length || recoveryButton) ? todayGroup("Waiting", html`<div class="iw-list">${pending.map(entry => recoveryItem(entry, model, review))}${display(waiting)}</div>${recoveryButton}`) : ""}
      ${recovered.length || completed.length ? todayGroup("Completed", html`<div class="iw-list">${recovered.map(entry => recoveryItem(entry, model, review))}${display(completed)}</div>`) : ""}
      ${history && review && pending.some(entry => String(entry.recovery.exportId) === review.id) ? todayGroup("Waiting", html`<div class="iw-list">${pending.map(entry => recoveryItem(entry, model, review))}</div>`) : ""}
      ${!recovered.length && !completed.length && (history || !pending.length && !waiting.length) && automatic ? queueMessage(q ? "No matching automatic invoices." : "No automatic invoice activity to review.", "ok") : ""}
      ${workFooter(html`${workButtonLink(link("today", { q }), "Work queue")}${workButtonLink(automaticLink(q, !history), history ? "Automatic invoices" : "Retry history")}${workButtonLink("#settings/invoices", "Billing settings")}
        ${workFilters("Search activity", ui.search(q, "today"), Boolean(q))}`)}
    </section>`;
    const preview = selectedAuto ? entries.find(entry => entry.source === selectedAuto) : history ? completed[0] : waiting[0] || completed[0];
    const focusedJob = selectedAuto && automatic?.items.find(entry => entry.source === selectedAuto);
    const selectedRecovery = !review && (selectedAuto
      ? focusedJob?.invoiceId && recoveries.find(entry => entry.id === focusedJob.invoiceId)
      : history ? recovered[0] : pending[0] || recovered[0]);
    const selection = html`<div class="iw-recovery-desktop"></div><div class="ph-today-selection">
      ${selectedRecovery ? detail({ title: "Posting status", publicTitle: true,
        ...(selectedAuto ? { back: "Back to automatic invoices", backAction: "automatic-back", stickyBack: true } : {}),
        body: html`${workIdentity(selectedRecovery.business || "Customer", Number.isFinite(selectedRecovery.recovery.totalPence) ? money(selectedRecovery.recovery.totalPence) : "",
          html`Invoice ${privateValue(invoiceNumber(selectedRecovery.number))}`)}
          <div class="iw-recovery-status" data-tone="${recoveryDone(selectedRecovery.recovery) ? "ok" : "warn"}"><span class="ic ${recoveryDone(selectedRecovery.recovery) ? "ok" : "warn"}">${svg(recoveryDone(selectedRecovery.recovery) ? "ok" : "warn")}</span><div><h4>${recoveryLabel(selectedRecovery.recovery)[0]}</h4><p class="hint">${recoveryLabel(selectedRecovery.recovery)[1]}</p></div></div>`,
        actions: recoveryButtonFor(selectedRecovery) }) : selectedAuto && !preview
          ? detail({ title: "Automatic invoice", publicTitle: true, back: "Back to automatic invoices", backAction: "automatic-back", stickyBack: true,
              body: note(automatic ? "This hold is no longer in the queue. Check the current invoice status before taking action." : "Automatic invoice activity is unavailable."),
              actions: workButtonLink(link("today"), "Work queue") })
          : automaticDetail(preview)}
    </div>`;
    return html`<div class="ph-automatic${review ? " ph-recovery-open" : ""}">${register(queue, selection, !!review || !!model.detailOpen)}</div>`;
  }

  function recoveryButtonFor(entry) {
    return recoveryButton(recoveryDone(entry.recovery) ? "View result" : "Review invoice", "open", String(entry.recovery.exportId), true);
  }

  async function todayView(read, q, routeSelection = {}) {
    const previous = todayData;
    resetToday();
    const request = todayRequest, route = location.hash;
    const params = new URLSearchParams(route.split("?")[1]);
    const automaticView = params.get("tool") === "automatic";
    const focus = automaticView && !routeSelection.recovery && !q && params.get("activity") !== "history" ? params.get("focus") : null;
    const [data, stock, matches, matchingReceipts, automatic] = await Promise.all([
      read(todayPath(q, "", routeSelection.recovery)), automaticView ? null : receipts.review(read, q, "decision"),
      !automaticView && q ? read("/api/admin/wholesale/invoices?" + new URLSearchParams({ q })).catch(() => null) : null,
      !automaticView && q ? receipts.search(read, q) : null,
      automaticView ? read("/api/admin/wholesale/auto-invoicing" + (focus ? "?" + new URLSearchParams({ focus }) : "")).catch(() => null) : null,
    ]);
    if (automaticView) routeSelection.setAutomatic?.(automatic);
    const model = { data, q, receipts: stock, matches: matches?.invoices?.slice(0, 8), matchingReceipts, automaticView, automatic, history: params.get("activity") === "history", route, request, revision: 0, pending: new Map(), failures: new Map() };
    if (automaticView && previous?.route === route && automatic?.items.some(entry => entry.source === previous.selectedAuto)) {
      model.selectedAuto = previous.selectedAuto;
      model.detailOpen = previous.detailOpen;
    } else if (focus) {
      model.selectedAuto = focus;
      model.detailOpen = true;
    }
    const firstIssue = data.issues.find(entry => !entry.recovery);
    const firstOverdue = data.overdue.find(invoice => todayFilter !== "all" || !data.held?.items?.some(entry => entry.invoiceId === invoice.id));
    const firstReceipt = stock?.receipts?.[0];
    const selection = todaySelection || (routeSelection.order ? { kind: "order", id: routeSelection.order, open: true }
      : firstReceipt ? { kind: "payment", id: firstReceipt.paymentId }
      : firstIssue ? { kind: "invoice", id: firstIssue.id }
      : firstOverdue ? { kind: "invoice", id: firstOverdue.id }
      : data.ready?.[0] ? { kind: "order", id: data.ready[0].id } : null);
    if (!automaticView && selection) {
      model.record = { kind: selection.kind, id: String(selection.id) };
      model.selection = await todayRecord(model, selection.kind, String(selection.id));
      model.detailOpen = !!selection.open;
    }
    if (request === todayRequest && route === location.hash && active === "today") todayData = model;
    return html`<div id="iwToday" data-today-request="${request}"><div class="iw-today-content">${todayContent(model)}</div><p class="sc-sr-only" data-iw-recovery-notice role="status"></p></div>`;
  }

  async function todayRecord(model, kind, id, current = () => true) {
    try {
      if (kind === "payment") {
        const result = await receipts.get(path => api("GET", path), id, model.receipts?.company || model.matchingReceipts?.company);
        if (current() && model.request === todayRequest && model.route === location.hash) receipts.present(result);
        return receipts.receiptDetail(result, "Back to work queue", {}, model.receipts?.receipts || []);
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
    const wide = review.host.querySelector(".ph-automatic") || review.workspace.getBoundingClientRect().width > 740;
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
      // A posting update can arrive before the debounced search has applied the operator's input.
      if (previous.id === "wiSearch" && target?.id === previous.id) {
        target.value = previous.value;
        target.setSelectionRange(previous.selectionStart, previous.selectionEnd, previous.selectionDirection);
      }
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

  const positionPath = id => "/api/admin/wholesale/quickbooks/receipts/account-position/" + encodeURIComponent(id);
  const positionEventNames = {
    invoice: "Invoice issued", "manual-paid": "Invoice marked paid", "invoice-voided": "Invoice void confirmed", payment: "Payment recorded",
    "payment-voided": "Payment void confirmed", "payment-deleted": "Payment deletion confirmed",
    "credit": "Credit note", "credit-applied": "Credit applied", refund: "Refund receipt", sale: "Sales receipt",
    adjustment: "Adjustment needs review", allocation: "Invoice allocation recorded", "allocation-reversed": "Allocation reversal confirmed",
    "reservation-reserved": "Payment reserved", "reservation-review": "Reservation under review",
    "reservation-released": "Reservation released", "reservation-applied": "Reservation settled",
  };

  function accountPosition(result, showActivity = true, expandActivity = false) {
    const {accountId, company, status, invoices, credit, creditComplete, coverageThrough, illustrativeNetPence, events, next} = result || {};
    const positionPanel = body => html`<section class="glass group iw-panel" aria-label="Financial position">
      <header><h3>Financial position</h3></header>${body}
    </section>`;
    if (status !== "verified") return positionPanel(html`<div class="iw-panel-body">${note(
      status === "ownership-unconfirmed" ? "Confirm this business’s QuickBooks Live customer before viewing its financial position."
        : "QuickBooks Live evidence is unavailable."
    )}</div>`);
    const currency = (value, complete = true) => Number.isSafeInteger(value) && (complete || value > 0)
      ? privateValue(money(value)) : "Unconfirmed";
    const figures = [
      [invoices.unconfirmed ? "Confirmed tracked outstanding" : "Tracked outstanding", currency(invoices.outstandingPence, !invoices.unconfirmed)],
      ["Confirmed unapplied receipts", currency(credit.unappliedPence, creditComplete)],
      ["Reserved for orders", currency(credit.reservedPence, creditComplete)],
      ["Held for review", currency(credit.heldPence, creditComplete)],
      ["Available credit", currency(credit.availablePence, creditComplete)],
      ["Illustrative outstanding after credit", currency(illustrativeNetPence)],
    ];
    const coverage = creditComplete ? "Receipts checked through " + checked(Date.parse(coverageThrough))
      : "Receipt coverage is incomplete. Figures shown are confirmed amounts or recorded holds.";
    const scope = {env: company.environment, realmId: company.realmId};
    const paymentLink = link("payments", {...scope, accountId});
    const position = positionPanel(html`<div class="iw-panel-body ph-position-body">
      <p class="hint">QuickBooks Live · ${coverage}</p>
      ${balances(figures, value => value)}
      ${invoices.unconfirmed ? note("Some invoice balances need a current check. They are excluded from tracked outstanding.") : ""}
      <p class="hint">Available credit is unapplied cash after reservations and review holds. The illustrative figure leaves invoice balances as recorded.</p>
      <a class="btn soft sm" href="${paymentLink}">View account payments</a>
    </div>`);
    if (!showActivity) return position;
    const body = html`<div class="iw-panel-body ph-position-body"
      data-ph-position-account="${accountId}" data-ph-position-realm="${company.realmId}">
      <p class="hint">Invoice, receipt and reservation events can refer to the same funds.</p>
      ${events.length ? html`<ol class="iw-list ph-position-timeline">${positionEventRows(events, accountId, scope)}</ol>`
        : note("No confirmed financial activity recorded for this account.")}
      ${next ? html`<button type="button" class="btn soft sm" data-act="wh-invoice-position-more" data-sheet="position-more"
        data-before="${next}">Load earlier activity</button><p class="hint" role="status" data-ph-position-feedback></p>` : ""}
    </div>`;
    const activity = expandActivity ? panel("Financial activity", body)
      : html`<details class="glass group iw-panel ph-position-activity"><summary>Financial activity</summary>${body}</details>`;
    return html`${position}${activity}`;
  }

  function positionEventRows(events, accountId, scope) {
    return html`${events.map(event => {
      const dateLabel = ["payment-voided", "payment-deleted", "invoice-voided", "allocation-reversed"].includes(event.kind)
        || event.kind.startsWith("reservation-") ? checked(event.at) : date(new Date(event.at).toISOString().slice(0, 10));
      const paymentHref = event.paymentId ? link("payments", {...scope, payment:event.paymentId}) : "";
      const invoiceHref = event.invoiceId ? link("invoices", {customer:accountId, branch:"all", invoice:event.invoiceId}) : "";
      return html`<li tabindex="-1" data-ph-event="${event.eventKey}">${item(positionEventNames[event.kind] || "Financial event",
        html`${dateLabel} · ${event.source}${event.reference ? html` · ${privateValue(event.reference)}` : ""}`,
        event.kind === "reservation-reserved" ? "lock" : event.kind === "payment" ? "dl" : "doc", "mut",
        html`${Number.isSafeInteger(event.amountPence) ? html`<strong class="num">${privateValue(money(event.amountPence))}</strong>` : ""}
          ${paymentHref ? html`<a class="btn soft sm" href="${paymentHref}">Receipt</a>` : invoiceHref ? html`<a class="btn soft sm" href="${invoiceHref}">Invoice</a>` : ""}`)}
      </li>`;
    })}`;
  }

  async function earlierPositionEvents(button) {
    if (!button || button.getAttribute("aria-disabled") === "true") return;
    const section = button.closest("[data-ph-position-account]");
    const {phPositionAccount:accountId, phPositionRealm:realmId} = section.dataset;
    const list = section.querySelector(".ph-position-timeline"), feedback = section.querySelector("[data-ph-position-feedback]");
    const route = location.hash;
    button.setAttribute("aria-disabled", "true");
    feedback.textContent = "Loading earlier activity…";
    const query = new URLSearchParams({realmId, before:button.dataset.before});
    const result = await api("GET", positionPath(accountId) + "?" + query).catch(() => null);
    if (!section.isConnected || location.hash !== route) return;
    button.removeAttribute("aria-disabled");
    if (result?.status !== "verified" || result.accountId !== accountId || result.company.realmId !== realmId) {
      feedback.textContent = "Earlier activity could not load. Reopen the account if the company or ownership changed.";
      return;
    }
    const knownEvents = new Set(Array.from(list.children, row => row.dataset.phEvent));
    const added = result.events.filter(event => !knownEvents.has(event.eventKey));
    if (added.length) {
      const rows = document.createElement("ol");
      put(rows, positionEventRows(added, accountId, {env:result.company.environment, realmId}));
      if (document.activeElement === button) {
        const first = rows.firstElementChild;
        list.append(...rows.children);
        first.focus();
      } else list.append(...rows.children);
    }
    if (result.next) button.dataset.before = result.next;
    else button.remove();
    feedback.textContent = result.next ? "Earlier activity loaded." : "All recorded activity is shown.";
  }

  async function accountPaymentSummary(read, id, branch = "all", showActivity = true) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id || "")) return html``;
    if (branch !== "all") return html`<p class="hint">Review the financial position in
      <a class="btn sm soft" href="${crmBillingPath(id)}">Whole account</a></p>`;
    const result = await read(positionPath(id) + (showActivity ? "" : "?summary=1")).catch(() => null);
    return accountPosition(result?.accountId === id ? result : null, showActivity);
  }

  function ledgerRows(lines, sheet) {
    return lines.length ? html`<div class="iw-list">${lines.map(line => {
      const detail = [date(line.invoiceDate), line.dueDate && line.balancePence > 0 ? "Due " + date(line.dueDate) : "", line.source,
        line.cancellationReview ? "Review cancellation" : ""].filter(Boolean).join(" · ");
      const tone = line.voided ? "" : line.balancePence === null ? "warn" : line.balancePence === 0 ? "ok" : "acc";
      const amount = line.voided ? "Voided" : line.balancePence === null ? "Unconfirmed" : money(line.balancePence) + " due";
      const button = sheet ? inSheet("Open invoice", "account-invoice", line.id) : action("Open invoice", "open", line.id);
      const status = tag(amount, tone);
      return item(privateValue(line.number), privateValue(detail), "doc", tone,
        html`${line.voided || line.balancePence === null ? status : privateValue(status)}${button}`);
    })}</div>` : note("No invoices issued for this account.");
  }

  function accountContent(account, sheet = false, position = null) {
    const statement = sheet ? inSheet("Preview statement", "account-statement", account.id, true) : action("Preview statement", "statement", account.id, true);
    const schedule = sheet ? inSheet("Billing schedule", "account-schedule", account.id) : action("Edit schedule", "schedule", account.id);
    const open = id => sheet ? inSheet("Review billing", "account-invoice", id) : action("Review billing", "open", id);
    const address = [account.address, account.postcode].filter(Boolean).join(" · ");
    const { balance } = account;
    const activity = sheet ? inSheet("Activity", "account-activity", account.id) : action("Activity", "account-activity", account.id);
    return html`
      <div class="ph-account-body">
        <div class="ph-billing-identity"><h3>${privateValue(account.business)}</h3><p class="hint">Wholesale account</p></div>
        ${position?.status === "verified" ? "" : balances([["Invoice balance", balance?.unconfirmed ? "Unconfirmed" : money(balance?.balancePence || 0)], ["Overdue", balance?.unconfirmed ? "Unconfirmed" : money(balance?.overduePence || 0)]])}
        ${accountPosition(position, !sheet)}
        ${keyValues([["Bill to", address ? privateValue(address) : "Add a billing address"],
          ["Recipient", account.recipient ? privateValue(account.recipient) : "Add an accounts email"],
          ["Payment terms", account.terms.label], ["Invoice schedule", scheduleLabel(account.schedule.cadence)]])}
        ${account.terms.note ? note(privateValue(account.terms.note)) : ""}
        <div class="ph-record-actions ph-account-actions">${statement}${schedule}${activity}</div>
        ${sheet ? inSheet("Credit notes & refunds", "account-adjustments", account.id)
          : html`<button type="button" class="btn soft sm" data-act="wh-invoice-adjustments" data-id="${account.id}" data-business="${account.business}">Credit notes &amp; refunds</button>`}
        ${account.exception ? panel("Billing exception", item(privateValue(account.exception.number), account.exception.reason, "warn", "warn", open(account.exception.id))) : ""}
        ${panel("Recent invoices", ledgerRows(account.invoices, sheet))}
        ${account.orders.length ? panel("Dispatched orders to invoice", html`<div class="iw-list">${account.orders.map(order =>
          item(privateValue(order.reference || order.id), html`${order.dispatchedAt ? privateValue(checked(order.dispatchedAt)) : "Dispatched"}${order.tab ? " · On tab" : ""}`,
            "coffee", "mut", ""))}</div>`, account.unbilled > account.orders.length ? tag("Latest " + account.orders.length) : "") : ""}
        <a class="btn soft sm" href="${link("invoices", { tool: "policy", customer: account.id })}">Billing policy</a>
      </div>`;
  }

  function directoryRow(entry, mode) {
    const selected = entry.id === accountId;
    const state = entry.overduePence > 0 ? ["Overdue", "bad"] : entry.balancePence > 0 ? ["Open", ""] : entry.unconfirmed ? ["Needs review", "warn"] : entry.unbilled > 0 ? ["Ready", "acc"] : entry.paidCount > 0 ? ["Paid", "ok"] : [];
    const detail = [scheduleLabel(entry.cadence), entry.openCount && countLabel(entry.openCount, "open invoice"), entry.unbilled && countLabel(entry.unbilled, "unbilled order")].filter(Boolean).join(" · ");
    const content = html`<span class="ic acc">${svg("house")}</span><span class="tx"><b>${privateValue(entry.business)}</b><span>${detail}</span><span data-iw-account-feedback aria-live="polite"></span></span>
      <span class="ph-row-end">${entry.unconfirmed ? privateValue("Unconfirmed") : Number.isSafeInteger(entry.balancePence) ? html`<strong class="num">${privateValue(money(entry.balancePence))}</strong>` : ""}${state.length ? tag(...state) : ""}</span>`;
    if (mode === "policy") return html`<a class="item ph-row" href="${link("invoices", { tool: "policy", customer: entry.id })}" aria-current="${String(selected)}">${content}</a>`;
    if (mode === "link") return html`<a class="item ph-row" href="${crmBillingPath(entry.id)}">${content}</a>`;
    return html`<button class="item ph-row" type="button" data-act="wh-invoice-account" data-id="${entry.id}" aria-pressed="${String(selected)}" data-selected="${String(selected)}" aria-current="${String(selected)}">${content}</button>`;
  }

  const accountLoadProgress = () => html`<div class="glass iw-panel-body"><p class="hint" role="status">Loading billing details…</p></div>`;
  async function accountsView(read = path => api("GET", path), { selection, customer, tool } = {}) {
    const search = accountSearch, request = ++directoryRequest, route = location.hash;
    const mode = tool === "policy" ? "policy" : selection ? "link" : "account";
    // Keep the pages while inspecting accounts, but refresh balances on a new visit.
    const cached = document.getElementById("iwAccountSearch") && directory;
    const results = cached || await read(workspaceAccountsPath(search)).catch(() => null);
    if (request !== directoryRequest || route !== location.hash) return html``;
    if (search !== accountSearch) return accountsView(read, { selection, customer, tool });
    directory = results;
    const customers = results?.customerDirectory ? html`<a href="${crmDirectory}" class="btn soft sm">Open Customers</a>` : "";
    const header = html`<header><h3>Billing accounts</h3><a class="btn soft sm ph-account-import" href="${link("invoices", { tool: "account-emails" })}">Import emails</a></header>`;
    if (results?.customerDirectory && !results.legacyAccounts && !results.includeDirectory) {
      const directory = html`<div class="iw-panel group glass ph-billing-queue">${header}
        <div class="iw-panel-body">${note("Find billing details, statements and schedules in the wholesale customer directory.")}${customers}</div></div>`;
      return selection ? register(directory, selection, true) : directory;
    }
    const entries = results?.accounts || [];
    const selected = entries.find(value => value.id === (customer || accountId)) || entries[0];
    if (results) accountId = selected?.id || "";
    const directoryView = html`<section class="iw-panel group glass ph-billing-queue" aria-label="Billing account directory">${header}
      <div class="ph-billing-toolbar"><label class="search ph-search">${svg("search")}<input id="iwAccountSearch" type="search" aria-label="Search billing accounts" placeholder="Search billing accounts" value="${search}" maxlength="120"></label></div>
      ${!results ? html`<p class="hint iw-note" role="alert">The billing account directory could not be loaded.</p>${action("Retry billing accounts", "accounts-refresh")}`
        : entries.length ? html`<div class="iw-account-list iw-list" data-account-mode="${mode}">${entries.map(entry => directoryRow(entry, mode))}</div>` : note("No matching billing accounts.")}
      ${results?.next ? html`<div class="w-more"><p class="hint" role="status" hidden></p>${action("More accounts", "accounts-more")}</div>` : ""}
      <nav class="ph-billing-tools" aria-label="Billing account tools"><a class="btn soft sm" href="${link("invoices", { tool: "tabs" })}">Customer tabs</a>
        <a class="btn soft sm" href="${link("invoices", { tool: "settings" })}">Billing schedules</a>${customers}</nav></section>`;
    return html`<div class="iw-accounts ph-accounts-register">${register(directoryView,
      selection || (selected ? html`<div class="iw-stack iw-account-preview" data-iw-account-detail="${selected.id}" tabindex="-1">${accountLoadProgress()}</div>` : ""), !!selection)}</div>`;
  }

  async function appendAccounts(trigger) {
    const list = trigger.closest(".ph-billing-queue")?.querySelector(".iw-account-list");
    if (!list || trigger.getAttribute("aria-disabled") === "true") return;
    const previous = directory, search = accountSearch, route = location.hash;
    const notice = trigger.parentElement.querySelector("[role=status]");
    const current = () => directory === previous && search === accountSearch && route === location.hash && trigger.isConnected;
    trigger.setAttribute("aria-disabled", "true");
    list.setAttribute("aria-busy", "true");
    notice.hidden = true;
    try {
      const page = await api("GET", workspaceAccountsPath(search, previous.next));
      if (!current()) return;
      if (previous.customerDirectory !== page.customerDirectory || previous.includeDirectory !== page.includeDirectory) {
        directory = null;
        await reload();
        return;
      }
      if (page.next === previous.next) throw new Error("The billing account list could not advance.");
      const seen = new Set(previous.accounts.map(entry => entry.id));
      const added = page.accounts.filter(entry => {
        if (seen.has(entry.id)) return false;
        seen.add(entry.id);
        return true;
      });
      const template = document.createElement("template");
      put(template, html`${added.map(entry => directoryRow(entry, list.dataset.accountMode))}`);
      const first = template.content.firstElementChild;
      list.append(template.content);
      directory = { ...page, accounts: [...previous.accounts, ...added] };
      const target = first || (page.next ? null : list.lastElementChild);
      if (document.activeElement === trigger) target?.focus();
      if (!page.next) trigger.parentElement.remove();
    } catch (error) {
      if (!current()) return;
      if (error.status === 403) { directory = null; await reload(); return; }
      notice.textContent = "Couldn’t load more billing accounts. Try again.";
      notice.hidden = false;
    } finally {
      list.removeAttribute("aria-busy");
      trigger.removeAttribute("aria-disabled");
    }
  }

  function mountAccountDetails(host) {
    const pane = host.querySelector("[data-iw-account-detail]");
    if (!pane) return;
    const id = pane.dataset.iwAccountDetail, search = accountSearch;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && pane.isConnected && search === accountSearch && id === accountId;
    async function load() {
      const read = path => api("GET", path, undefined, controller.signal).catch(() => null);
      const [account, result] = await Promise.all([read(accountEndpoint(id)), read(positionPath(id))]);
      const position = result?.accountId === id ? result : null;
      if (!current()) return;
      put(pane, account ? panel("Billing details", accountContent(account, false, position), "") : panel("Billing details unavailable", html`<div class="iw-panel-body">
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
    const result = await api("GET", positionPath(id)).catch(() => null);
    if (!current()) return;
    const position = result?.accountId === id ? result : null;
    const reopen = () => openAccount(id, back, undefined, { opener });
    show(html`<div class="wi-sheet wi-workflow iw-account-sheet ph-billing-sheet">${title("Billing account")}<div class="wi-body">
      <button type="button" class="btn soft ph-reveal-figures" data-sheet="account-reveal">Reveal figures</button>
      <h3 class="sc-sr-only">Billing details</h3>${accountContent(account, true, position)}</div>${footer(null, "Back")}</div>`,
      async (name, element, form) => {
        if (name === "account-reveal") { revealFigures(); return; }
        await busy(form, async () => {
          if (name === "account-invoice") await openInvoice(element.dataset.id, reopen);
          if (name === "account-adjustments") await openAdjustments(id, account.business, reopen);
          if (name === "account-activity") accountActivity(account, reopen, position);
          if (name === "account-statement") await openStatement(id, reopen, () => form.isConnected);
          if (name === "account-schedule") await editSchedule(id, reopen);
        });
      }, back, opener);
  }

  function accountActivity(account, back = closeSheet, position = null) {
    show(html`<div class="wi-sheet wi-workflow ph-billing-sheet iw-account-sheet">${title("Account activity")}
      <div class="wi-body"><div class="ph-billing-identity"><h3>${privateValue(account.business)}</h3><p class="hint">Wholesale account</p></div>
        ${accountPosition(position, true, true)}
        ${position?.status === "verified" ? "" : panel("Recent invoices", ledgerRows(account.invoices, true))}
        <div class="ph-record-actions"><a class="btn soft sm" href="${link("payments", { accountId: account.id, env: "production" })}">View account payments</a>
          <a class="btn soft sm" href="${link("invoices", { customer: account.id, branch: "all" })}">View invoice register</a></div>
      </div>${footer(null, "Back")}</div>`, async (name, target, form) => {
      if (name === "position-more") await earlierPositionEvents(target);
      if (name === "account-invoice") await busy(form, () => openInvoice(target.dataset.id, () => accountActivity(account, back, position)));
    }, back);
  }

  async function openStatement(id, back = done, stillOpen = () => true) {
    const opened = ++statementRequest, route = location.hash;
    const current = () => opened === statementRequest && route === location.hash && stillOpen();
    let data;
    try { data = await api("GET", statementPath(id)); }
    catch (error) { if (current()) throw error; return; }
    if (!current()) return;
    const incoming = data.incomingReceipt;
    const reviewing = data.unconfirmed && !data.balancePence;
    const overdue = data.lines.reduce((sum, line) => sum + (!line.cancellationReview && line.dueDate && line.dueDate < today() ? line.balancePence || 0 : 0), 0);
    show(html`<div id="iwStatement" class="wi-sheet wi-wide ph-billing-sheet ph-statement-sheet">
      ${title("Account statement")}
      <div class="wi-body">
        <button type="button" class="btn soft ph-reveal-figures" data-sheet="statement-reveal">Reveal figures</button>
        <div class="ph-invoice-paper"><div class="ph-billing-identity"><h3>${privateValue(data.business)}</h3><p class="hint">Statement as at ${checked(data.asAt)}</p></div>
        <section class="wi-section">
          ${keyValues([["Recipient", data.recipient ? privateValue(data.recipient) : "No accounts email saved"], ["Statement date", checked(data.asAt)], ["Billing address", data.address || data.postcode ? privateValue([data.address, data.postcode].filter(Boolean).join(" · ")) : "Address required"]])}
          <p class="hint">Open invoices and invoices issued since ${date(data.periodStart)}. Balances reflect the checks shown below.</p>
          ${data.unconfirmed ? html`<p class="wi-reasons">Unconfirmed balances are excluded from the total.</p>` : ""}
          ${data.lines.some(line => line.cancellationReview) ? html`<p class="wi-reasons">Invoices under cancellation review are excluded from the statement balance.</p>` : ""}
        </section>
        ${data.lines.length ? html`<div class="wi-table-wrap iw-table-wrap"><table class="iw-table"><caption class="sc-sr-only">Statement invoice balances</caption>
          <thead><tr><th>Invoice</th><th>Amount</th><th>Applied</th><th>Balance</th></tr></thead>
          <tbody>${data.lines.map(line => html`<tr>
            <th scope="row"><b>${privateValue(line.number)}</b><span>${privateValue(line.source + (line.checkedAt ? " · " + checked(line.checkedAt) : ""))}</span>
              ${line.dueDate ? html`<span>${privateValue("Due " + date(line.dueDate))}</span>` : ""}</th>
            <td data-label="Amount" class="num">${privateValue(money(line.totalPence))}</td>
            <td data-label="Applied" class="num">${line.cancellationReview || line.appliedPence === null ? "—" : privateValue(money(line.appliedPence))}</td>
            <td data-label="Balance" class="num">${line.voided ? "Voided" : line.cancellationReview ? "Review cancellation" : line.balancePence === null ? "Unconfirmed" : privateValue(money(line.balancePence))}</td>
          </tr>`)}</tbody></table></div>` : note("No activity for this statement.")}
        ${balances([["Outstanding", reviewing ? "Under review" : money(data.balancePence)], ["Overdue", reviewing ? "—" : money(overdue)]])}</div>
        ${incoming ? html`<div class="ph-billing-proof warn"><div><strong>Payment awaiting allocation</strong><span>Review ${privateValue("receipt #" + incoming.paymentId)} before sharing this statement.</span></div></div>` : ""}
        <p class="hint">Applied includes payments, credits and adjustments reflected in each balance.</p>
      </div><footer class="wi-foot"><div class="row"><button type="button" class="btn soft" data-sheet="wi-back">Back</button>
        ${incoming ? html`<a class="btn" href="${link("payments", { payment: incoming.paymentId, env: "production", realmId: incoming.realmId })}">Review payment</a>` : ""}
        <a class="btn ${incoming ? "soft" : ""}" href="${statementPath(id)}/pdf${data.downloadToken ? '?review=' + query(data.downloadToken) : ''}" target="_blank" rel="noopener">Download PDF</a></div></footer>
    </div>`, name => { if (name === "statement-reveal") revealFigures(); }, back);
  }

  async function editSchedule(id, back = done, afterSave = back) {
    const account = await api("GET", accountEndpoint(id));
    show(html`<form id="iwBillingSchedule" class="wi-sheet wi-choice ph-billing-sheet">
      ${title("Billing schedule")}
      <div class="wi-body wi-section"><div class="ph-billing-identity"><h3>${privateValue(account.business)}</h3><p class="hint">Wholesale account</p></div>${field("Invoice eligible orders", html`<select name="cadence" class="wi-picker">
        ${["dispatch", "monthly"].map(value => html`<option value="${value}" ${account.schedule.cadence === value ? raw("selected") : ""}>${scheduleLabel(value)}</option>`)}
      </select>`)}<div class="ph-billing-proof"><div><strong>On dispatch</strong><span>Eligible dispatches follow the automatic invoicing settings.</span></div></div><p class="hint">Monthly orders are reviewed after the billing month ends. Orders on a tab follow the tab schedule.</p></div>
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
    ["dispatches", "Unbilled dispatches", "bag"], ["monthly", "Monthly billing", "cal"], ["posting", "QuickBooks posting", "db"],
    ["verification", "Billing and balances", "ok"], ["overdue", "Overdue follow-up", "clock"],
  ];
  const receiptSnapshotScope = "Receipt sync coverage and exceptions are reviewed separately.";
  let reviewPresentation;
  const reviewPath = (period, extra = {}) => root + "/reconciliation?" + new URLSearchParams({ period, ...extra });
  const reconciliationLink = tool => link("reconciliation", { tool });
  function monthCounts(review) {
    return {
      dispatches: countLabel(review.orders.unbilled, "order") + (review.orders.tabs ? " · " + review.orders.tabs + " on tabs" : ""),
      monthly: countLabel(review.orders.monthly, "account") + (review.closed ? " to review" : " accruing"),
      posting: review.totals.awaiting ? `${review.totals.awaiting} awaiting QuickBooks · ${review.totals.posted} posted` : countLabel(review.totals.posted, "invoice") + " posted",
      verification: review.totals.adjustments || review.totals.unconfirmed ? countLabel(review.totals.adjustments, "exception") + (review.totals.unconfirmed ? " · " + countLabel(review.totals.unconfirmed, "unconfirmed balance") : "") : "No invoice differences",
      overdue: countLabel(review.balances.overdue, "invoice"),
    };
  }
  function reviewPeriod(period) {
    return html`<div class="ph-close-period">
      ${field("Billing month", html`<input type="month" id="iwClosePeriod" value="${period}" min="1900-01" max="${defaultMonth()}">`)}
      <p id="iwClosePending" class="hint" role="status" hidden>Loading the selected billing month…</p>
      <p id="iwFilterPending" class="hint" role="status" hidden>Updating the export filter and receipt review…</p>
    </div>`;
  }
  function reconciliationReports(current = "", accountingAvailable = true, company = "") {
    const entries = [
      ["quickbooks", "QuickBooks activity", "Posting history and customer links", "clock"],
      ...(accountingAvailable || current === "accounting" ? [["accounting", "QuickBooks accounting", "Invoices, credits and refunds", "db"]] : []),
      ["sales", "Sales reports", "Sales, volume and forecast", "pulse"],
      ["payroll", "Payroll review and CSV", "Hours, leave and payroll CSV", "clock"],
    ];
    return html`<section class="glass group iw-panel ph-report-menu" aria-labelledby="phReportingTitle">
      <div class="ph-work-head"><h2 id="phReportingTitle">Reporting and payroll</h2>${company ? note(company) : ""}</div>
      <div class="iw-list">${entries.map(([tool, label, description, icon]) => html`<a class="item ph-row" aria-label="${label}" href="${reconciliationLink(tool)}" ${current === tool ? raw('data-selected="true" aria-current="page"') : ""}>
        <span class="ic acc" aria-hidden="true">${svg(icon)}</span><span class="tx"><b>${label}</b><span>${description}</span></span><span class="chev">${svg("chev")}</span></a>`)}</div>
      ${workFooter(workButtonLink(reconciliationLink(), "Month-end checklist"))}
    </section>`;
  }
  function closePane(name, body) {
    return html`<section class="glass group iw-panel ph-record-detail ph-close-pane" aria-labelledby="phCloseTitle">
      <header><button type="button" class="btn soft sm ph-close-back" data-act="wh-invoice-close-back">${svg("chev")} Back</button><h3 id="phCloseTitle" tabindex="-1">${name}</h3></header>
      <div class="iw-panel-body">${body}</div>
    </section>`;
  }
  const closeAction = (label, id, primary = false) => action(label, "close-select", id, primary);
  const closeMonthTitle = (data, amount, subtitle) => workIdentity(monthName(data.period), amount, subtitle, true);
  function receiptDifference(model) {
    const { receiptReview, search, receiptSplit } = model;
    const count = receiptReview?.summary?.reviewCount;
    if (receiptSplit?.decision > 0) return html`<a class="btn soft sm" href="${reviewQueueLink(receiptReview, "decision", search)}" data-iw-filter-action>
      ${receiptCountLabel(receiptSplit.decision, search ? "matching receipt" : "receipt")} ${receiptSplit.decision === 1 ? "needs" : "need"} your decision</a>`;
    if (!receiptSplit && count > 0) return html`<a class="btn soft sm" href="${reviewQueueLink(receiptReview, "review", search)}" data-iw-filter-action>${countLabel(count, search ? "matching receipt" : "receipt")} in review across sync coverage</a>`;
    return search ? note("No matching receipt decisions in the loaded records.") : "";
  }
  function ledgerPane(model) {
    const { data, receiptReview, receiptSplit, search } = model;
    return closePane("Ledger totals", html`${closeMonthTitle(data, money(data.balances.outstandingPence), `Outstanding through month end · As of ${date(data.asOf)}`)}
      ${balances([["Invoiced", money(data.totals.issuedPence)], ["Applied in QuickBooks", money(data.totals.appliedPence)], ["Overdue", money(data.balances.overduePence)]])}
      ${data.totals.unconfirmed ? note(countLabel(data.totals.unconfirmed, "unconfirmed balance") + " in this invoice period.") : ""}
      <section class="ph-close-section" aria-labelledby="phCloseReceiptTitle" data-iw-receipt-cover>
        <div class="ph-close-section-head"><h4 id="phCloseReceiptTitle">Receipt coverage</h4>${tag("All dates", "acc")}</div>
        ${receiptSplit ? keyValues([["Decisions", receiptCountLabel(receiptSplit.decision)], ["Awaiting refresh", receiptCountLabel(receiptSplit.refresh)]]) : ""}
        ${note("Receipt checks span the full sync history, independent of the invoice month.")}
        ${receiptSplit?.refresh > 0 ? refreshQueueLink(receiptReview, receiptSplit.refresh, search) : ""}
        ${receiptReview ? html`<details class="ph-close-sync"><summary>Sync details</summary>${receipts.coverage(receiptReview, false)}</details>` : note("QuickBooks receipt coverage is unavailable.")}
      </section>
      <div class="ph-record-actions ph-reconcile-detail-actions">
        ${receiptReview?.company?.realmId ? html`<a class="btn sm" href="${reviewQueueLink(receiptReview, receiptSplit ? "decision" : "review", search)}" data-iw-filter-action>Review receipts ${svg("chev")}</a>` : ""}
        ${closeAction("Overdue by account", "overdue")}
      </div>`);
  }
  function differenceReceipt(model) {
    const { record, recordData, receiptReview } = model;
    const company = receiptReview?.company;
    if (company?.environment !== "production" || company.status !== "connected" || !company.realmId ||
        String(recordData?.invoice?.id) !== record) return null;
    const linked = new Set((recordData?.evidence?.providerReceipts || [])
      .filter(receipt => receipt.realmId === company.realmId).map(receipt => receipt.paymentId));
    const awaiting = (receiptReview.receipts || []).filter(receipt => linked.has(receipt.paymentId) &&
      /^\d{1,32}$/.test(receipt.paymentId) && (receipt.status === "review" || receipt.needsReview));
    if (!awaiting.length) return null;
    return keyValues([[awaiting.length === 1 ? "Receipt awaiting check" : "Receipts awaiting check", html`<span class="ph-record-links">
      ${awaiting.map(receipt => html`<a href="${link("payments", { payment: receipt.paymentId, env: company.environment, realmId: company.realmId })}">${privateValue(receipt.reference || `Receipt #${receipt.paymentId}`)}</a>`)}</span>`]]);
  }
  function differencesPane(model) {
    const { data, record } = model;
    const invoice = data.issues.find(entry => String(entry.id) === record);
    if (invoice) {
      const { savedBalancePence, latestBalancePence } = invoice;
      const hasSaved = Number.isSafeInteger(savedBalancePence), hasLatest = Number.isSafeInteger(latestBalancePence);
      const amounts = [
        ...(hasSaved ? [["Saved website balance", privateValue(money(savedBalancePence))]] : []),
        ...(hasLatest ? [["Latest QuickBooks reading", privateValue(money(latestBalancePence))]] : []),
        ...(hasSaved && hasLatest ? [["Difference", privateValue(money(Math.abs(savedBalancePence - latestBalancePence)))]] : []),
      ];
      const receipt = differenceReceipt(model);
      return closePane("Unresolved difference", html`${workIdentity(invoice.business || "Customer", "", html`Invoice ${privateValue(invoice.number)}${invoice.invoiceDate ? ` · ${date(invoice.invoiceDate)}` : ""}`)}
        <div class="wi-workflow-note"><strong>Balance needs a check</strong><p>${privateValue(invoice.reason)}</p></div>
        ${amounts.length ? keyValues(amounts) : ""}
        <div data-ph-close-difference-receipt ${receipt ? "" : raw("hidden")}>${receipt}</div>
        ${invoice.checkedAt ? note(`Last checked ${checked(invoice.checkedAt)}`) : ""}
        ${note("Confirm receipt evidence before treating the invoice as paid.")}
        <p class="hint" data-ph-close-check-status role="status" hidden></p>
        <div class="ph-record-actions">${invoice.exportId ? action("Check QuickBooks", "close-check", invoice.id, true) : ""}
          <a href="${link("invoices", { invoice: invoice.id })}" class="btn ${invoice.exportId ? "soft" : ""} sm">Open invoice</a>${closeAction("All differences", "verification")}</div>`);
    }
    const receipt = receiptDifference(model);
    return closePane("Unresolved differences", html`${data.issues.length ? html`<div class="iw-list">${data.issues.map(entry => row({ name: entry.business || "Customer", detail: entry.number,
      status: "Review", tone: "warn", icon: "warn", action: "close-select", id: "difference:" + entry.id }))}</div>` : note("No invoice differences in this review.")}
      ${receipt ? html`<div class="ph-reconciliation-differences">${receipt}</div>` : ""}`);
  }
  function overduePane(model) {
    const { data, record, recordData } = model;
    const account = data.accounts.find(entry => String(entry.id) === record);
    const numbers = data.balances;
    return closePane("Overdue by account", html`${workIdentity(account?.business || "Overdue balance", money(account?.amountPence ?? numbers.overduePence),
      `${monthName(data.period)} · ${countLabel(account?.invoices ?? numbers.overdue, "invoice")}`, !account)}
      ${account ? html`
        ${recordData === undefined ? html`<p role="status">Loading overdue invoices…</p>` : recordData === null ? html`<p role="alert">The overdue invoices could not be loaded.</p>${closeAction("Try again", "account:" + record)}`
          : recordData.invoices.length ? html`<div class="iw-list">${recordData.invoices.map(invoice => html`<a class="item ph-row" href="${link("invoices", { invoice: invoice.id })}">
              <span class="ic warn">${svg("clock")}</span><span class="tx"><b>${privateValue(`Invoice ${invoice.number}`)}</b><span>Due ${date(invoice.due)}</span></span><strong class="num">${privateValue(money(invoice.balancePence))}</strong><span class="chev">${svg("chev")}</span></a>`)}</div>` : note("No overdue invoices are currently confirmed for this account.")}
        ${keyValues([["Overdue invoices", countLabel(account.invoices, "invoice")]])}
        <div class="ph-record-actions"><a href="${link("payments", { accountId: record, env: model.receiptReview?.company?.environment, realmId: model.receiptReview?.company?.realmId })}" class="btn sm">Review account payments</a>
          ${action("Billing account", "account-sheet", account.id)}${closeAction("All accounts", "overdue")}</div>`
      : html`${balances([["1–30 days", money(numbers.age30)], ["31–60 days", money(numbers.age60)], ["61+ days", money(numbers.ageOlder)]])}
        ${data.accounts.length ? html`<div class="iw-list">${data.accounts.map(entry => row({ name: entry.business || "Customer", detail: countLabel(entry.invoices, "invoice"), amount: money(entry.amountPence),
          icon: "clock", action: "close-select", id: "account:" + entry.id }))}</div>` : note("No overdue balances for this review.")}
        <div class="ph-record-actions">${workButtonLink(link("invoices", { queue: "overdue" }), "View overdue invoices")}</div>`}`);
  }
  function snapshotsPane(model) {
    const { data, record } = model;
    const entry = data.snapshots.find(snapshot => String(snapshot.id) === record) || data.snapshots[0];
    if (entry) return closePane("Invoice snapshot", html`${workIdentity(checked(entry.at), "", html`${monthName(data.period)} · ${privateValue(entry.by)}`, true)}
      ${balances([["Outstanding", money(entry.balances.outstandingPence)], ["Overdue", money(entry.balances.overduePence)], ["Unbilled orders", entry.orders.unbilled]])}
      ${keyValues(closeChecks.map(([key, label]) => [label, entry.checked.includes(key) ? tag("Reviewed", "ok") : tag("Open")]))}
      ${entry.note ? html`<h4>Review notes</h4><p class="wi-address">${privateValue(entry.note)}</p>` : ""}
      ${note(receiptSnapshotScope)}`);
    return closePane("Saved invoice snapshots", html`${closeMonthTitle(data, "", "")}
      ${note("Save an invoice snapshot to compare later reviews.")}
      <div class="ph-record-actions">${closeAction("Save invoice snapshot", "save", true)}</div>`);
  }
  function snapshotQueue(model) {
    const { data, record } = model, selected = record || String(data.snapshots[0]?.id || "");
    return html`<section class="glass group iw-panel ph-close-queue" aria-label="Saved invoice snapshots" data-ph-snapshot-queue>
      <div class="ph-work-head">${heading("Saved snapshots", monthName(data.period), closeAction("Month-end checklist", "checklist"))}${reviewPeriod(data.period)}</div>
      ${data.snapshots.length ? html`<div class="iw-list">${data.snapshots.map(snapshot => row({ name: checked(snapshot.at), detail: snapshot.by,
        amount: `${snapshot.checked.length} of ${closeChecks.length}`, status: "Reviewed", icon: "doc", action: "close-select", id: "snapshot:" + snapshot.id, selected: String(snapshot.id) === selected }))}</div>`
        : note("No invoice snapshots have been saved for this month.")}
      ${workFooter(closeAction("Save snapshot", "save"))}
    </section>`;
  }
  function saveSnapshotPane(model) {
    const { data } = model, counts = monthCounts(data);
    return closePane("Save invoice snapshot", html`${closeMonthTitle(data, "", `Invoice review · ${date(data.asOf)}`)}
      <form id="iwCloseReview" class="ph-close-form">
        ${closeChecks.map(([key, label]) => html`<label class="wi-check"><input name="reviewed" type="checkbox" value="${key}"><span><strong>${label}</strong><span class="iw-check-note">${counts[key]}</span></span></label>`)}
        ${field("Review notes (optional)", html`<textarea name="note" maxlength="500" rows="3"></textarea>`)}
        ${note(receiptSnapshotScope)}
        <p class="err" id="wiError" role="alert"></p>
        <div class="ph-record-actions"><button class="btn sm" type="submit">Save invoice snapshot</button></div>
      </form>`);
  }
  function exportPreview(model) {
    const { data, receiptReview, search, recordData } = model;
    const invoice = recordData?.invoice, receipt = recordData?.receipt;
    const company = receiptReview?.company;
    const exportReceipts = receipts.exportUrl(company, { q: search });
    const [year, month] = data.period.split("-").map(Number);
    const monthEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    const monthlyReceipts = receipts.exportUrl(company, { from: `${data.period}-01`, to: monthEnd, q: search });
    const download = (path, label, primary = false) => html`<a class="btn ${primary ? "" : "soft"} sm" href="${path}" data-iw-filter-action download>${svg("dl")}${label}</a>`;
    return html`${Number.isSafeInteger(invoice?.count) && Number.isSafeInteger(invoice?.totalPence) ? balances([["Invoice register", countLabel(invoice.count, "invoice")], ["Total issued", money(invoice.totalPence)]]) : note(recordData === undefined ? "Checking invoice export totals…" : "Invoice export totals are unavailable.")}
      <div class="ph-record-actions">${download(model.exportPath, "Export invoice register", true)}</div>
      <section class="ph-close-section"><div class="ph-close-section-head"><h4>Receipt register</h4>${tag("All dates", "acc")}</div>
        ${Number.isSafeInteger(receipt?.count) ? note(countLabel(receipt.count, "receipt") + " across the full sync history.") : note(recordData === undefined ? "Checking receipt export totals…" : "Receipt export totals are unavailable.")}
        ${exportReceipts ? html`<div class="ph-record-actions">${download(exportReceipts, "Export receipts CSV")}${download(monthlyReceipts, "Export receipts for month")}</div>` : ""}
      </section>`;
  }
  function exportPane(model) {
    const { data, receiptReview, search } = model;
    const company = receiptReview?.company;
    return closePane("Export registers", html`${workIdentity("Export data", "", company?.name ? html`${privateValue(company.name)} · ${company.currency || "GBP"}` : "GBP", true)}
      <form class="ph-close-export-filter" data-ph-close-export-filter>${field("Business or reference", html`<input name="search" type="search" placeholder="All businesses" maxlength="120" value="${search}">`)}
        <button class="btn soft sm" type="submit">Apply filter</button></form>
      ${keyValues([["Invoice month", monthName(data.period)]])}
      <p id="iwExportFilterPending" class="hint" role="status" hidden>Updating both exports…</p>
      <div class="ph-close-export-preview">${exportPreview(model)}</div>`);
  }
  function closeSelection(model) {
    const { data, selection } = model;
    if (selection === "verification") return differencesPane(model);
    if (selection === "overdue") return overduePane(model);
    if (selection === "snapshots") return snapshotsPane(model);
    if (selection === "save") return saveSnapshotPane(model);
    if (selection === "exports") return exportPane(model);
    if (selection === "dispatches" || selection === "monthly") return closePane(closeChecks.find(([id]) => id === selection)[1], html`${closeMonthTitle(data, "", monthCounts(data)[selection])}
      ${data.orders.tabs ? note(`${countLabel(data.orders.tabs, "order")} on customer tabs.`) : ""}
      <div class="ph-record-actions">${action("Review batch", "batch", data.period, true)}${workButtonLink(link("today"), "View work queue")}</div>`);
    if (selection === "posting") return closePane("QuickBooks posting", html`${closeMonthTitle(data, money(data.totals.postedPence), monthCounts(data).posting)}
      <div class="ph-record-actions">${workButtonLink(automaticLink("", true), "Posting history")}${workButtonLink(reconciliationLink("quickbooks"), "QuickBooks activity")}</div>`);
    return ledgerPane(model);
  }
  function closeQueue(model) {
    const { period, search, data } = model;
    const reportFilter = workFilters("Filter exports", ui.search(search, "reconciliation"), Boolean(search));
    const header = html`<div class="ph-work-head">${heading("Reconciliation", "", workButtonLink(reconciliationLink("reports"), "Reports"))}
      <div class="ph-close-tools">${reviewPeriod(period)}${reportFilter}</div></div>`;
    if (!data) return html`<section class="glass group iw-panel">${header}<div class="iw-panel-body"><p role="alert">The invoice review for ${monthName(period)} could not be loaded.</p>${action("Retry invoice review", "close-refresh")}</div></section>
      ${model.receiptReview ? panel("Receipt sync coverage", receipts.coverage(model.receiptReview, false)) : ""}`;
    if (model.snapshotQueue) return snapshotQueue(model);
    const counts = monthCounts(data), last = data.snapshots[0];
    const status = {
      dispatches: data.orders.unbilled ? ["Review", "warn"] : ["Checked", "ok"],
      monthly: data.orders.monthly ? [data.closed ? "Review" : "Accruing", data.closed ? "warn" : "acc"] : ["Checked", "ok"],
      posting: data.totals.awaiting ? ["Review", "warn"] : ["Checked", "ok"],
      verification: data.issues.length || data.totals.unconfirmed ? ["Review", "warn"] : ["Checked", "ok"],
      overdue: data.balances.overdue ? ["Review", "warn"] : ["Checked", "ok"],
    };
    return html`<section class="glass group iw-panel ph-close-queue" aria-label="Invoice close checklist">${header}
      ${todayGroup("Invoice close checklist", html`<div class="iw-list">${closeChecks.map(([key, label, icon]) => row({ name: label, detail: counts[key],
        amount: key === "overdue" ? money(data.balances.overduePence) : "", status: status[key][0], tone: status[key][1], icon,
        action: "close-select", id: key, selected: model.selection === key, publicLabel: true }))}</div>`)}
      ${workFooter(html`${closeAction("Save snapshot", "save")}${closeAction("Export CSV", "exports")}${closeAction("Saved snapshots", "snapshots")}${closeAction("Ledger totals", "ledger")}`)}
      ${last ? html`<p class="hint ph-close-snapshot-stamp">Last invoice snapshot ${checked(last.at)}</p>` : ""}
    </section>`;
  }
  function closeWorkspace(model) {
    return model.data ? register(closeQueue(model), closeSelection(model), model.open) : closeQueue(model);
  }
  async function readCloseRecord(model, read) {
    const { data, selection, record, exportPath, search } = model;
    if (selection === "overdue" && record) return read(reviewPath(data.period, { overdueAccount: record })).catch(() => null);
    if (selection === "verification" && record && model.receiptReview?.receipts?.length && data.issues.some(invoice => String(invoice.id) === record)) {
      return read("/api/admin/wholesale/invoices/" + query(record)).catch(() => null);
    }
    if (selection !== "exports") return undefined;
    const [invoice, receipt] = await Promise.all([
      read(exportPath + "&format=preview").catch(() => null), receipts.search(read, search),
    ]);
    return { invoice, receipt };
  }
  const healthPath = company => "/api/admin/wholesale/quickbooks/receipts/health" + (company?.realmId
    ? "?" + new URLSearchParams({ env: company.environment, realmId: company.realmId }) : "");
  const healthFigure = (value, masked) => html`<span class="ph-private"><span class="ph-private-value">${value}</span><span class="ph-private-mask">${masked}</span></span>`;
  function healthContents(result, expectedCompany) {
    const { company, sync, health } = result || {};
    if (!company || expectedCompany && (company.environment !== expectedCompany.environment || company.realmId !== expectedCompany.realmId)) {
      return note("Financial health is unavailable. Refresh the checks to try again.");
    }
    const mode = company.environment === "sandbox" ? "Sandbox" : "Live";
    if (company.status !== "connected") {
      return html`<div class="ph-health-empty">${note(mode + " QuickBooks is disconnected. Checks are unavailable.")}
        ${workButtonLink("#settings/quickbooks", "Connection settings")}</div>`;
    }
    if (!health || !sync) return note("Financial health is unavailable. Refresh the checks to try again.");
    const scope = { env: company.environment, realmId: company.realmId };
    const receiptLink = (id, queue) => link("payments", id ? { payment: id, ...scope } : { queue, ...scope });
    const invoiceLink = id => company.environment === "production" ? link("invoices", { invoice: id }) : reconciliationLink("quickbooks");
    const findings = (issue, sample) => issue.count
      ? healthFigure(issue.count.toLocaleString("en-GB") + " to review", "Review needed")
      : sample ? "None found in sample" : "Awaiting evidence";
    const finding = (issue, sample, label, href) => [
      label, findings(issue, sample), !!issue.count, issue.firstId != null ? href(issue.firstId) : null,
    ];
    const invoice = health.invoiceSync, oldest = health.oldestPayment;
    const receiptsNeedCheck = sync.stale || sync.pending || sync.lastError || !sync.historyComplete || Boolean(oldest);
    const invoiceNeedsCheck = invoice.stale || invoice.retrying || Boolean(invoice.oldest) || invoice.unconfirmed.count > 0;
    const checks = [
      ["QuickBooks connection", mode + " connected", false, "#settings/quickbooks"],
      ["Receipt processing", sync.lastError || sync.activity === "attention" ? "Needs attention"
        : sync.pending || oldest ? "Checks outstanding" : sync.stale || !sync.historyComplete ? "Coverage unconfirmed" : "Coverage current",
      receiptsNeedCheck, link("payments", { tool:"receipt-sync", ...scope }), sync.lastSuccessAt],
      ["Invoice synchronisation", invoice.retrying ? "Waiting to retry" : invoice.oldest || invoice.unconfirmed.count ? "Checks outstanding"
        : invoice.stale ? "Coverage unconfirmed" : "Sync current", invoiceNeedsCheck,
      invoice.unconfirmed.firstId ? invoiceLink(invoice.unconfirmed.firstId) : reconciliationLink("quickbooks"), invoice.checkedAt],
      finding(health.allocation, health.receiptVerified, "Allocation integrity", id => receiptLink(id)),
      finding(health.duplicate, health.receiptVerified, "Possible duplicate payments", id => receiptLink(id)),
      finding(health.ownership, health.receiptVerified, "Unverified customer ownership", id => receiptLink(id)),
      finding(health.difference, health.invoiceSample - invoice.unconfirmed.count + health.difference.count, "Invoice balance differences", invoiceLink),
      ["Oldest pending payment check", oldest ? checked(oldest.at) : "No queued or blocked checks", Boolean(oldest),
        oldest ? receiptLink(oldest.receiptSaved ? oldest.id : null, "refresh") : null],
    ];
    return html`<dl class="ph-health-checks">${checks.map(([label, value, warning, href, lastSync]) => html`<div>
      <dt>${href ? html`<a href="${href}">${label}</a>` : label}</dt>
      <dd data-warning="${String(warning)}">${value}${lastSync ? html`<small>Last verified ${checked(lastSync)}</small>` : ""}</dd>
    </div>`)}</dl>
    <p class="hint ph-health-caption">Checked ${checked(health.checkedAt)} · ${healthFigure(
      `Up to ${health.sampleLimit} recent receipts and linked invoices. ${health.receiptVerified} of ${health.receiptSample} sampled receipts have current cash evidence.`,
      "Recent receipts and linked invoices sampled.")}</p>`;
  }
  const dailyIssues = {
    "invoice-not-linked": ["Invoice lacks a Live link", "Strangers invoice register", "Review posting or a recorded QuickBooks link"],
    "invoice-connection": ["Invoice link needs verification after reconnection", "Saved QuickBooks link", "Review the current invoice connection"],
    "invoice-owner": ["Customer ownership needs verification", "Saved account and QuickBooks customer links", "Check the customer recorded on the invoice"],
    "invoice-held": ["Payment action needs confirmation", "Receipt reservations or QuickBooks payment operations", "Review the open action before using this balance"],
    "invoice-difference": ["Invoice evidence disagrees", "QuickBooks invoice and Strangers invoice", "Compare the invoice and payment details"],
    "invoice-check": ["Invoice balance needs a fresh check", "QuickBooks invoice observation", "Open the invoice to verify its status"],
    "receipt-check": ["Invoice records a receipt that needs checking", "QuickBooks invoice payment link", "Check the receipt register and the original invoice"],
  };
  function dailyReview(result, expanded) {
    const { daily, company } = result || {};
    if (company?.environment !== "production" || company.status !== "connected") return "";
    if (!daily) return html`<section class="ph-daily-review" aria-labelledby="phDailyTitle">
      <h4 id="phDailyTitle">Daily reconciliation</h4>${note("Daily checks are unavailable. Refresh checks to try again.")}</section>`;
    const { unbilled, exceptions, due, overdue, late } = daily;
    const invoice = row => html`<a href="${link("invoices", { invoice: row.id })}">${privateValue(row.number)}</a>`;
    const context = row => {
      if (!row.business && !row.location) return "";
      const business = row.business ? privateValue(row.business) : "";
      return html`<span>${row.accountId && business ? html`<a href="${crmBillingPath(row.accountId)}">${business}</a>` : business}${row.location ? html`${business ? " · " : ""}${privateValue(row.location)}` : ""}</span>`;
    };
    const order = (id, reference) => html`<a href="${"#wholesale/orders?order=" + query(id)}">${privateValue(reference || id)}</a>`;
    const section = (id, title, rows, capped, details, empty) => html`<details class="ph-daily-section" data-ph-daily-section="${id}" ${(expanded ? expanded.has(id) : id === "exceptions") ? raw("open") : ""}>
      <summary>${title}${rows.length ? healthFigure(` (${rows.length}${capped ? "+" : ""})`, "") : ""}</summary>
      ${rows.length ? html`<ul>${rows.map(details)}</ul>` : note(empty)}
    </details>`;
    const issueRows = [
      ...unbilled.map(row => ({ ...row, issue: "unbilled" })), ...exceptions,
    ];
    const issueDetails = row => {
      if (row.issue === "unbilled") return html`<li><strong>Dispatched order awaiting an invoice</strong>
        ${context(row)}<span>Source: Strangers dispatch and invoice coverage · ${checked(row.dispatchedAt)}</span>
        <span>Review billing for order ${order(row.id, row.reference)}</span></li>`;
      const [reason, source, action] = dailyIssues[row.issue] || dailyIssues["invoice-check"];
      return html`<li><strong>${reason}</strong>${context(row)}<span>Source: ${source}</span>
        ${row.detail ? html`<span>${privateValue(row.detail)}</span>` : ""}
        <span>${action} · ${invoice(row)}${row.orderId ? html` · Order ${order(row.orderId, row.orderReference)}` : ""}
          ${row.paymentId ? html` · <a href="${link("payments", { env: company.environment, realmId: company.realmId, tool: "receipt-sync" })}">Check receipt sync for ${privateValue(row.paymentId)}</a>` : ""}</span></li>`;
    };
    const balanceDetails = row => html`<li><strong>${invoice(row)} · ${privateValue(money(row.balancePence))}</strong>${context(row)}
      <span>Due ${privateValue(date(row.due))} · QuickBooks balance checked ${checked(row.observedAt)}</span>
      ${row.estimatedReceipt ? html`<span>Estimated receipt ${privateValue(date(row.estimatedReceipt.day))} · Median timing on
        ${healthFigure(row.estimatedReceipt.count + " earlier invoices", "earlier invoices")}${row.estimatedReceipt.day < daily.today ? ". The estimated date passed and the balance is still open." : ""}</span>` : ""}</li>`;
    return html`<section class="ph-daily-review" aria-labelledby="phDailyTitle"><h4 id="phDailyTitle">Daily reconciliation</h4>
      <p class="hint">Dispatches since ${date(daily.since)} and up to ${daily.invoiceLimit} Strangers invoices issued since ${date(daily.invoiceSince)}.${daily.invoiceCapped ? " Invoice sample limit reached." : ""}</p>
      ${section("exceptions", "Exceptions", issueRows, daily.unbilledCapped || daily.exceptionsCapped, issueDetails, "No dispatch, invoice or receipt exceptions found in this check.")}
      ${section("due", "Payments due through " + date(daily.dueThrough), due, daily.dueCapped, balanceDetails,
        daily.receiptCoverage ? "No confirmed upcoming balances found." : "Receipt coverage is incomplete. Upcoming balances are unavailable.")}
      ${section("overdue", "Confirmed overdue balances", overdue, daily.overdueCapped, balanceDetails,
        daily.receiptCoverage ? "No overdue balances confirmed in this sample." : "Receipt coverage is incomplete. Overdue balances are unavailable.")}
      ${section("late", "Accounts paying later", late, false, row => html`<li><strong>${invoice(row)} · Due ${privateValue(date(row.due))}</strong>${context(row)}
        <span>At least seven days overdue. Two prior invoices had confirmed cash receipts on or before their due dates.</span>
        <span>${row.previous.map(previous => html`<span class="ph-daily-prior">${invoice(previous)} · received ${privateValue(date(previous.paidDay))} (due ${privateValue(date(previous.due))})</span>`)}</span></li>`,
        daily.receiptCoverage ? "No account met the late-payment criteria in this sample." : "Receipt coverage is incomplete. Payment timing is unavailable.")}
    </section>`;
  }
  function matchingDaily(result, expected, expanded) {
    if (expected && (result?.company?.environment !== expected.environment || result?.company?.realmId !== expected.realmId)) return "";
    return dailyReview(result, expanded);
  }
  function healthPanel(result, expectedCompany) {
    return html`<section class="glass group iw-panel ph-financial-health" aria-labelledby="phHealthTitle">
      <div class="ph-work-head"><h3 id="phHealthTitle">Financial health</h3>
        ${action("Refresh checks", "health-refresh")}</div>
      <div class="iw-panel-body" data-ph-health-results aria-live="polite">${healthContents(result, expectedCompany)}${matchingDaily(result, expectedCompany)}</div>
    </section>`;
  }
  async function reconciliationView(read, search = "") {
    const request = ++reviewRequest, route = location.hash;
    const period = reviewMonth || defaultMonth();
    const [data, receiptReview, health] = await Promise.all([
      read(reviewPath(period)).catch(() => null), receipts.review(read, search), read(healthPath()).catch(() => null),
    ]);
    if (request !== reviewRequest) return html``;
    const sameRoute = reviewPresentation?.route === route ? reviewPresentation : null;
    const previous = sameRoute?.period === period ? sameRoute : null;
    const model = { data: data?.period === period ? data : null, period, receiptReview, search, route, receiptSplit: receipts.reviewCounts?.(receiptReview),
      selection: previous?.selection || (sameRoute?.snapshotQueue ? "snapshots" : "ledger"), record: previous?.record || "", open: previous?.open || false, trigger: previous?.trigger,
      snapshotQueue: sameRoute?.snapshotQueue || false,
      exportPath: "/api/admin/wholesale/invoices/register.csv?" + new URLSearchParams({ period, ...(search ? { q: search } : {}) }) };
    if (model.data) model.recordData = await readCloseRecord(model, read);
    if (request !== reviewRequest || route !== location.hash) return html``;
    reviewPresentation = model;
    return html`<div class="ph-reconciliation">${healthPanel(health, receiptReview?.company)}${closeWorkspace(model)}</div>`;
  }
  function drawClose(model, host, focus) {
    const register = host.querySelector(".ph-register");
    register.classList.toggle("ph-detail-open", model.open);
    const queue = register.querySelector(".ph-register-queue");
    if (Boolean(queue.querySelector("[data-ph-snapshot-queue]")) !== model.snapshotQueue) put(queue, closeQueue(model));
    for (const button of register.querySelectorAll(".ph-close-queue [data-ph-row]")) {
      const selected = button.dataset.id === (model.snapshotQueue ? `snapshot:${model.record || model.data.snapshots[0]?.id}` : model.selection);
      button.toggleAttribute("data-selected", selected);
      if (selected) { button.dataset.selected = "true"; button.setAttribute("aria-current", "true"); }
      else button.removeAttribute("aria-current");
    }
    put(register.querySelector(".ph-register-detail"), closeSelection(model));
    if (!focus) return;
    const target = host.querySelector(focus);
    target?.focus({ preventScroll: true });
    if (target && !target.matches("button")) target.scrollIntoView({ block: "nearest", behavior: "instant" });
  }
  function submitClose(form) {
    const host = form.closest(".ph-reconciliation"), model = reviewPresentation;
    if (!host || !model?.data || model.route !== location.hash || host.closest('#main[aria-busy="true"]')) return;
    if (form.matches("[data-ph-close-export-filter]")) {
      const search = host.querySelector("#wiSearch");
      if (!search || search.value === form.elements.search.value) return;
      search.value = form.elements.search.value;
      search.dispatchEvent(new InputEvent("input", { bubbles: true }));
      return;
    }
    return busy(form, async () => {
      const data = model.data, checked = [...form.querySelectorAll("[name=reviewed]:checked")].map(input => input.value);
      const snapshot = await api("POST", reviewPath(data.period), { revision: data.revision, checked, note: form.elements.note.value.trim() });
      if (reviewPresentation !== model || !host.isConnected || model.route !== location.hash || !form.isConnected) return;
      toast("Invoice snapshot saved.");
      model.selection = "snapshots";
      model.record = String(snapshot.id);
      model.snapshotQueue = true;
      await reload();
      document.querySelector("#phCloseTitle")?.focus({ preventScroll: true });
    });
  }
  async function selectClose(id, trigger) {
    const host = trigger?.closest(".ph-reconciliation"), model = reviewPresentation;
    if (!host || !model?.data || model.route !== location.hash || host.closest('#main[aria-busy="true"]')) return;
    const revision = model.selectionRequest = (model.selectionRequest || 0) + 1;
    const [view, record = ""] = id.split(":");
    if (trigger.closest(".ph-register-queue") && !model.snapshotQueue) model.trigger = id;
    if (view === "snapshots" || view === "snapshot") model.snapshotQueue = true;
    if (view === "checklist") model.snapshotQueue = false;
    model.selection = { difference: "verification", account: "overdue", snapshot: "snapshots", checklist: "ledger" }[view] || view;
    model.record = record;
    model.recordData = undefined;
    model.open = view !== "snapshots" && view !== "checklist";
    const focus = view === "snapshots" ? `[data-act="wh-invoice-close-select"][data-id="snapshot:${CSS.escape(String(model.data.snapshots[0]?.id || ""))}"]` : view === "checklist" ? '[data-act="wh-invoice-close-select"][data-id="snapshots"]' : "#phCloseTitle";
    drawClose(model, host, focus);
    const response = await readCloseRecord(model, path => api("GET", path));
    if (response === undefined || !host.isConnected || reviewPresentation !== model || model.selectionRequest !== revision) return;
    model.recordData = response;
    const receiptResult = host.querySelector("[data-ph-close-difference-receipt]");
    if (receiptResult) {
      const evidence = differenceReceipt(model);
      put(receiptResult, evidence || html``);
      receiptResult.hidden = !evidence;
      return;
    }
    const exportResult = host.querySelector(".ph-close-export-preview");
    if (exportResult) {
      const filtering = !host.querySelector("#iwExportFilterPending").hidden;
      if (!filtering && !host.closest('#main[aria-busy="true"]')) put(exportResult, exportPreview(model));
      return;
    }
    const focused = host.contains(document.activeElement);
    drawClose(model, host, focused ? "#phCloseTitle" : "");
  }
  async function checkDifference(id, trigger) {
    const model = reviewPresentation, pane = trigger?.closest(".ph-close-pane");
    const invoice = model?.data?.issues.find(entry => String(entry.id) === id);
    if (!pane || !invoice?.exportId || model.route !== location.hash || trigger.getAttribute("aria-disabled") === "true") return;
    const feedback = pane.querySelector("[data-ph-close-check-status]");
    trigger.setAttribute("aria-disabled", "true");
    feedback.hidden = false;
    feedback.textContent = "Checking QuickBooks…";
    try {
      await api("POST", "/api/admin/wholesale/quickbooks/exports/" + query(invoice.exportId) + "/refresh?environment=production", {});
      if (!pane.isConnected || model.route !== location.hash || reviewPresentation !== model) return;
      await reload();
      toast("QuickBooks check completed.");
    } catch (error) {
      if (pane.isConnected) feedback.textContent = error.message;
    } finally { trigger.removeAttribute("aria-disabled"); }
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
    const form = show(html`<form id="iwBatchPicker" class="wi-sheet wi-wide iw-batch w-sensitive ph-billing-sheet ph-batch-picker">
      ${title("Create invoice batch", monthName(state.period))}
      <div class="wi-body ph-batch-layout"><div class="ph-batch-tools">
        <div class="ph-billing-identity"><h3>Monthly batch</h3></div>
        <div class="wi-settings-grid">${field("Billing month", html`<input id="iwBatchPeriod" type="month" value="${state.period}" max="${defaultMonth()}">`)}
          ${field("After issuing", html`<select name="delivery" class="wi-picker">${Object.entries(stages).map(([id, label]) => html`<option value="${id}" ${state.delivery === id ? raw("selected") : ""}>${label}</option>`)}</select>`)}</div>
        <div class="iw-qb-match-link"><p class="hint">Check for dispatches already invoiced in QuickBooks.</p>${inSheet("Match with QuickBooks", "qb-matches")}</div>
        ${state.recent.length ? panel("Recent runs", html`<div class="iw-list">${state.recent.map(entry => item(monthName(entry.period),
          checked(entry.at) + " · " + entry.issued + " of " + entry.entries + " issued", "doc", "mut", inSheet("View run", "batch-open", entry.id)))}</div>`) : ""}
        </div><div class="ph-batch-selection"><div class="ph-billing-identity"><h3>${monthName(state.period)}</h3><p class="hint">Batch selection</p></div>
        ${panel("Dispatches to invoice", state.items.length ? html`<div class="iw-list">${state.items.map(entry => {
          const accruing = entry.monthly && !state.closed;
          return html`<label class="item wi-check iw-batch-check"><input type="checkbox" name="entry" value="${entry.id}" ${state.selected.has(entry.id) ? raw("checked") : ""} ${accruing ? raw("disabled") : ""}>
            <span class="tx"><b>${entry.business}</b><span>${entry.monthly ? "Monthly · " : ""}${entry.orders} ${entry.orders === 1 ? "order" : "orders"} · ${checked(entry.dispatchedAt)}</span></span>
            ${accruing ? tag("Month in progress") : ""}</label>`;
        })}</div>` : note("No eligible dispatches in this month."), tag("Up to " + state.maxSelection + " entries"))}
        ${state.next ? inSheet("More dispatches", "batch-more") : ""}
        <div class="ph-billing-proof warn"><div><strong>Check possible matches</strong><span>Review dispatches that may already have a QuickBooks invoice before including them.</span></div></div>
      </div></div><footer class="wi-foot"><p class="err" id="wiError" role="alert"></p><div class="row">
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
    const form = show(html`<form id="iwQbMatches" class="wi-sheet wi-wide iw-batch w-sensitive ph-billing-sheet">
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
    show(html`<form id="iwBatchReview" class="wi-sheet wi-wide iw-batch w-sensitive ph-billing-sheet ph-batch-review">
      ${title(approved ? "Batch progress" : "Review invoice batch", monthName(review.period) + " · " + caption)}
      <div class="wi-body">
        <div class="ph-billing-identity"><h3>${monthName(review.period)}</h3><p class="hint">${caption}</p></div>
        ${balances(approved ? [["Issued", complete.length + " of " + review.items.length], ["Posted", review.items.filter(value => value.posted).length],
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
    for (const control of view.querySelectorAll('[data-iw-filter-action], [data-act="wh-invoice-close-select"][data-id="exports"]')) control.inert = true;
    for (const pending of view.querySelectorAll("#iwFilterPending, #iwExportFilterPending")) pending.hidden = false;
  }
  async function change(target) {
    if (target.id === "iwClosePeriod") {
      if (!target.value || !target.validity.valid) {
        target.value = reviewMonth || defaultMonth();
        return;
      }
      reviewMonth = target.value;
      const panel = target.closest(".ph-reconciliation");
      for (const region of panel.querySelectorAll(".ph-register-detail, .ph-queue-group, .ph-work-footer, [data-act='wh-invoice-close-refresh']")) region.inert = true;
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
    if (name === "position-more") { await earlierPositionEvents(trigger); return true; }
    if (name.startsWith("recovery-")) { await recoveryAct(name.slice("recovery-".length), id, trigger); return true; }
    if (name === "view") { location.hash = id === "collections" ? link("invoices", { queue: "overdue" }) : link(id); return true; }
    if (name === "today-filter") { todayFilter = todayFilters.some(([key]) => key === id) ? id : "all"; hideDetail(); await reload(); return true; }
    if (name === "today-held") {
      if (todayData?.data.held?.items.some(entry => entry.source === id)) location.hash = link("today", { tool: "automatic", focus: id });
      return true;
    }
    if (name === "today-automatic") {
      const model = todayData, host = trigger?.closest("#iwToday");
      if (!model?.automaticView || !visibleToday(model, host) || !model.automatic?.items.some(entry => entry.source === id)) return true;
      stopRecovery();
      model.selectedAuto = id;
      model.detailOpen = true;
      drawToday(model, host, "#phDetailTitle")?.scrollIntoView({ block: "nearest", behavior: "instant" });
      return true;
    }
    if (name === "automatic-back") {
      const model = todayData, host = trigger?.closest("#iwToday");
      if (!model?.automaticView || !visibleToday(model, host)) return true;
      model.detailOpen = false;
      const focus = `[data-act="wh-invoice-today-automatic"][data-id="${CSS.escape(model.selectedAuto || "")}"]`;
      drawToday(model, host, focus)?.scrollIntoView({ block: "nearest", behavior: "instant" });
      return true;
    }
    if (name === "account") {
      accountId = id;
      if (!document.querySelector(".iw-accounts .ph-register-detail")?.getClientRects().length) {
        const previous = trigger.closest(".iw-account-list").querySelector("[data-iw-account-feedback]:not(:empty)");
        if (previous) previous.textContent = "";
        const feedback = trigger.querySelector("[data-iw-account-feedback]");
        feedback.textContent = "Loading billing details…";
        await openAccount(id, done, () => trigger.isConnected, { opener: trigger, feedback });
      }
      else await reload();
      return true;
    }
    if (name === "account-activity") {
      const request = ++accountSheetRequest, route = location.hash;
      const [account, result] = await Promise.all([api("GET", accountEndpoint(id)), api("GET", positionPath(id)).catch(() => null)]);
      if (request === accountSheetRequest && route === location.hash && accountId === id) {
        accountActivity(account, closeSheet, result?.accountId === id ? result : null);
      }
      return true;
    }
    if (name === "account-sheet") { await openAccount(id, done, undefined, { handoff: true }); return true; }
    if (name === "accounts-more" && directory?.next) {
      await appendAccounts(trigger);
      return true;
    }
    if (name === "accounts-refresh") { await reload(); return true; }
    if (name === "statement") { await openStatement(id, closeSheet, () => trigger.getClientRects().length && accountId === id); return true; }
    if (name === "schedule") { await editSchedule(id, closeSheet, done); return true; }
    if (name === "reminder") { await openReminder(id); return true; }
    if (name === "review-billing") { await openBillingReview(id); return true; }
    if (name === "batch") { await openBatch(id || undefined); return true; }
    if (name === "health-refresh") {
      const results = trigger.closest(".ph-financial-health")?.querySelector("[data-ph-health-results]");
      if (!results || trigger.getAttribute("aria-disabled") === "true") return true;
      const company = reviewPresentation?.receiptReview?.company;
      trigger.setAttribute("aria-disabled", "true");
      results.setAttribute("aria-busy", "true");
      const expanded = new Set([...results.querySelectorAll("[data-ph-daily-section][open]")].map(item => item.dataset.phDailySection));
      put(results, note("Checking financial health…"));
      try {
        const result = await api("GET", healthPath(company)).catch(() => null);
        if (results.isConnected) put(results, html`${healthContents(result, company)}${matchingDaily(result, company, expanded)}`);
      } finally {
        results.removeAttribute("aria-busy");
        trigger.removeAttribute("aria-disabled");
      }
      return true;
    }
    if (name === "close-refresh") { await reload(); return true; }
    if (name === "close-select") { await selectClose(id, trigger); return true; }
    if (name === "close-check") { await checkDifference(id, trigger); return true; }
    if (name === "close-back") {
      const host = trigger?.closest(".ph-reconciliation"), model = reviewPresentation;
      if (!host || !model || host.closest('#main[aria-busy="true"]')) return true;
      model.open = false;
      model.selection = model.snapshotQueue ? "snapshots" : "ledger";
      const origin = model.snapshotQueue ? (model.record ? `snapshot:${model.record}` : "save") : model.trigger;
      if (!model.snapshotQueue) model.record = "";
      model.selectionRequest = (model.selectionRequest || 0) + 1;
      drawClose(model, host, origin ? `[data-act="wh-invoice-close-select"][data-id="${CSS.escape(origin)}"]` : "");
      return true;
    }
    return false;
  }

  return {
    nav, heading, ui, todayView, accountsView, accountPaymentSummary, mountAccountDetails, reconciliationView, reconciliationReports, submitClose, openAccount, openStatement, filterPending, change, act, searchAccounts, select, resetToday, selectToday, hideDetail,
    registerReceipts(value) { receipts = value; },
    receiptStatus() {
      if (active === "today" && todayData?.route === location.hash) return todayData.receipts;
      if (active === "reconciliation" && reviewPresentation?.route === location.hash) return reviewPresentation.receiptReview;
    },
    resetTodaySelection() { todaySelection = undefined; },
    current: () => active,
    state: () => ({ active, accountId, accountSearch, reviewMonth, todayFilter, todaySelection }),
    restore(saved) {
      if (!saved) return;
      select(saved.active); accountId = saved.accountId || ""; accountSearch = saved.accountSearch || "";
      reviewMonth = saved.reviewMonth || ""; todayFilter = saved.todayFilter || "all"; todaySelection = saved.todaySelection; directory = null;
    },
    clear() { resetToday(); accountSheetRequest++; directoryRequest++; statementRequest++; reviewRequest++; active = "today"; todayFilter = "all"; todaySelection = reviewPresentation = undefined; accountId = accountSearch = reviewMonth = ""; directory = picker = null; clearTimeout(searchTimer); },
  };
};
