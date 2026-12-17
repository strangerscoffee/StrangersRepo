// Native wholesale invoice settings, previews and manual payment recording.
window.WholesaleInvoices = function ({ api, html, raw, svg, put, openSheet, closeSheet, reload, toast, closePaymentHubReceipt, revealFigures }) {
  const $ = (selector) => document.querySelector(selector);
  const root = "/api/admin/wholesale";
  const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
  const calendar = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" });
  const money = (pence) => pounds.format((pence || 0) / 100);
  const date = (value) => value ? calendar.format(new Date(value + "T12:00:00Z")) : "Not set";
  const today = () => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Europe/London" }).format(new Date());
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const percent = (basisPoints) => new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 }).format(basisPoints / 100) + "%";
  const field = (label, control) => html`<label class="field"><span class="fl">${label}</span>${control}</label>`;
  const textInput = (id, value, max = 180, type = "text", extra = "") => html`<input id="${id}" type="${type}" value="${value || ""}" maxlength="${max}" ${extra}>`;
  const textarea = (id, value, max) => html`<textarea id="${id}" maxlength="${max}">${value || ""}</textarea>`;
  function status(invoice) {
    const state = invoice.payment?.status;
    const labels = { voided: "Voided", review: "Balance unconfirmed", settled: "No payment due", paid: "Paid", "part-paid": "Part paid", overdue: "Overdue" };
    const tone = state === "voided" || state === "settled" ? "" : state === "paid" ? "ok" : state === "overdue" ? "bad" : "warn";
    return html`<span class="pill ${tone}">${labels[state] || "Open"}</span>${state === "part-paid" && invoice.payment?.overdue ? html`<span class="pill bad">Overdue</span>` : ""}${state !== "voided" && invoice.payment?.hasVoidedPayment ? html`<span class="pill warn">Payment voided</span>` : ""}`;
  }
  const checked = (value) => value ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(new Date(value)) : "Not checked yet";
  const title = (heading, subtitle = "", returnToRegister = false) => html`<header class="wi-head">
    ${returnToRegister ? html`<button class="btn soft wi-register-back" type="button" data-sheet="wi-back">${svg("chev")}Back to invoices</button>` : ""}
    <div><h2 id="sheetTitle" tabindex="-1">${heading}</h2>${subtitle ? html`<p><span class="ph-private"><span class="ph-private-value">${subtitle}</span><span class="ph-private-mask">Hidden</span></span></p>` : ""}</div>
    <button class="btn soft wi-close" type="button" data-sheet="wi-back" aria-label="Close invoice window">${svg("x")}</button>
  </header>`;
  const footer = (submit, back = "Cancel") => html`<footer class="wi-foot"><p class="err" id="wiError" role="alert"></p><div class="row"><button class="btn soft" type="button" data-sheet="wi-back">${back}</button>${submit ? html`<button class="btn" type="submit">${submit}</button>` : ""}</div></footer>`;
  let invoiceRegister, listPages = 1, loadingMore, configCache = null, autoCache = null;
  let queue = "all", query = "", selectedInvoiceId = "", searchTimer, searchRequest, generation = 0, invoiceOpenRequest = 0, savingPreference = false;
  let scope = {}, routeOrder = "", routeStatement = false, detailOpen = false, detailFocus, detailScroll, detailRequest = 0;
  const invoiceFilters = [["all", "All"], ["review", "Needs review"], ["open", "Open"], ["overdue", "Overdue"], ["soon", "Due in 7 days"], ["settled", "Settled"]];
  const primaryInvoiceFilters = [["all", "All"], ["overdue", "Overdue"], ["open", "Open"], ["settled", "Settled"]];
  const additionalInvoiceFilters = [["soon", "Due in 7 days"], ["review", "Needs review"]];
  const pendingReviews = new Map();
  function setFilter(value) {
    loadingMore?.abort();
    queue = invoiceFilters.some(([id]) => id === value) ? value : "all";
    listPages = 1; selectedInvoiceId = ""; detailOpen = false;
    workspace.select("invoices");
  }
  function listUrl(filter) {
    const params = new URLSearchParams();
    if (filter !== "all") params.set("queue", filter);
    if (query.trim()) params.set("q", query.trim());
    for (const [key, value] of Object.entries(scope)) if (value) params.set(key, value);
    return root + "/invoices" + (params.size ? "?" + params : "");
  }
  function invoicePageUrl(path, after) {
    return path + (path.includes("?") ? "&" : "?") + new URLSearchParams({ cursor: after });
  }
  function cancelSearch() {
    clearTimeout(searchTimer);
    searchRequest = undefined;
  }
  async function reloadSearch(request) {
    try { return await reload() && searchRequest === request; }
    finally { if (searchRequest === request) searchRequest = undefined; }
  }
  function search(value) {
    loadingMore?.abort();
    const focus = document.activeElement?.closest("[data-ph-close-export-filter]") ? "[data-ph-close-export-filter] input" : "#wiSearch";
    if (workspace.current() === "reconciliation" && query.trim() !== value.trim()) workspace.filterPending();
    query = value; listPages = 1; selectedInvoiceId = ""; detailOpen = false; routeOrder = ""; receipts.resetSearch(); workspace.resetTodaySelection();
    cancelSearch();
    const request = searchRequest = {};
    searchTimer = setTimeout(async () => {
      if (searchRequest !== request || !$("#wiSearch")) return;
      if (await reloadSearch(request)) $(focus)?.focus({ preventScroll: true });
    }, 220);
  }
  async function openReceiptWithSearch() {
    cancelSearch();
    const request = searchRequest = {};
    await reloadSearch(request);
  }
  const workflows = window.WholesaleInvoiceWorkflows({ api, html, title, footer, field, show, busy, money, date, checked });
  const quickbooks = window.WholesaleQuickBooks({api,html,raw,svg,show,title,footer,field,busy,closeSheet,reload,toast,workflows});
  const workspace = window.WholesaleInvoiceWorkspace({api,html,raw,svg,put,show,title,footer,field,busy,closeSheet,reload,toast,revealFigures,money,date,today,checked,openInvoice,openReminder,openBillingReview,openAdjustments,orderDetail, renderInvoice: async (id, back) => registerPreview(await invoiceDetail(id), back), renderAutoItem: autoItem });
  const ui = workspace.ui;
  const receipts = window.PaymentHubReceipts({ api, html, raw, svg, put, show, title, footer, field, busy, closeSheet, reload, toast, date, checked, ui, reviewReceiptMatch: quickbooks.reviewReceiptMatch, openSandboxMappings: quickbooks.openSandboxMappings });
  workspace.registerReceipts(receipts);

  // Each nested picker has one parent draft; gestures restore it instead of discarding edits.
  function show(content, handler, back, opener) {
    let cleanup = () => {};
    openSheet(content, async (action, element) => {
      const form = element.closest(".wi-sheet");
      if (form?.dataset.wiBusy) return;
      if (action === "wi-back") { await busy(form, back); return; }
      await handler(action, element, form);
    }, opener);
    const form = $("#sheet .wi-sheet"), controller = new AbortController(), scrim = $("#scrim");
    const observer = new MutationObserver(() => { if (!form?.isConnected) cleanup(); });
    cleanup = () => { controller.abort(); observer.disconnect(); };
    observer.observe($("#sheet"), { childList: true });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !form?.isConnected) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (!form.dataset.wiBusy) busy(form, back);
    }, { capture: true, signal: controller.signal });
    scrim.addEventListener("click", (event) => {
      if (event.target !== scrim || !form?.isConnected) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (!form.dataset.wiBusy) busy(form, back);
    }, { capture: true, signal: controller.signal });
    $("#sheetTitle")?.focus({ preventScroll: true });
    $("#sheet").scrollTop = 0;
    return form;
  }
  async function busy(form, work) {
    if (!form?.isConnected || form.dataset.wiBusy) return;
    form.dataset.wiBusy = "1"; form.setAttribute("aria-busy", "true");
    const focus = form.contains(document.activeElement) ? document.activeElement : null;
    const controls = [...form.querySelectorAll("button,input,textarea,select")].map((control) => [control, control.disabled]);
    controls.forEach(([control]) => { control.disabled = true; });
    const error = form.querySelector("#wiError"); if (error) error.textContent = "";
    try { await work(); }
    catch (problem) { if (form.isConnected && error) { error.textContent = problem.message; error.scrollIntoView({ block: "nearest" }); } else toast(problem.message); }
    finally {
      delete form.dataset.wiBusy; form.removeAttribute("aria-busy");
      controls.forEach(([control, wasDisabled]) => { if (control.isConnected) control.disabled = wasDisabled; });
      if (focus?.isConnected && document.activeElement === document.body) focus.focus({ preventScroll: true });
    }
  }
  function choose(heading, choices, selected, apply, back) {
    show(html`<div class="wi-sheet wi-choice">${title(heading)}<div class="wi-body"><div class="group" id="wiChoiceList">${choices.map((choice) => html`<button class="item" type="button" data-sheet="wi-choice" data-value="${choice.id}" aria-pressed="${String(choice.id === selected)}"><span class="tx"><b>${choice.label}</b>${choice.note ? html`<span>${choice.note}</span>` : ""}</span><span class="end">${choice.id === selected ? svg("ok") : ""}</span></button>`)}</div></div>${footer(null, "Keep current choice")}</div>`, (action, element) => { if (action === "wi-choice") apply(element.dataset.value); }, back);
  }
  function openBalances() {
    if (!invoiceRegister?.summary) return;
    const { summary: data, scopeLabel, incomingReceipt } = invoiceRegister;
    const total = Number.isSafeInteger(data.issuedPence) ? money(data.issuedPence) : data.count;
    const due = [["Overdue", money(data.overduePence)], ["Due within 7 days", money(data.soonPence)], ["Due later", money(data.laterPence)]];
    if (data.withoutDuePence > 0) due.push(["No due date", money(data.withoutDuePence)]);
    const back = () => closeSheet();
    show(html`<div class="wi-sheet wi-choice ph-billing-sheet">${title("Invoice balances")}
      <div class="wi-body"><div class="ph-billing-identity"><h3>${scopeLabel || "All accounts"}</h3><p class="hint">Through ${date(today())}</p></div>
      ${ui.balances([["Issued · " + ui.countLabel(data.count, "invoice"), total], ["Applied", money(data.appliedPence)], ["Outstanding", money(data.outstandingPence)]])}
      ${ui.keyValues(due.map(([label, value]) => [label, ui.privateValue(value)]))}
      ${incomingReceipt ? html`<div class="ph-billing-proof warn"><div><strong>Incoming payment to review</strong><span>Confirm its allocation before treating it as paid.</span></div></div>` : ""}
      ${data.reviewCount ? ui.note(ui.countLabel(data.reviewCount, "invoice") + " with a balance to review.") : ""}
      <a class="btn" href="${ui.link("invoices", { ...scope, queue: "overdue" })}">View overdue invoices</a></div>${footer(null, "Back")}</div>`, () => {}, back);
  }
  function balanceText(payment) {
    if (payment.status === "review" || payment.outstandingPence == null) return "Balance unconfirmed";
    if (payment.status === "voided") return "Voided in QuickBooks · £0.00 due";
    return payment.outstandingPence ? money(payment.outstandingPence) + " outstanding" : "£0.00 due";
  }
  const scopedParams = (selection = scope) => Object.keys(selection).length ? "?" + new URLSearchParams(selection) : "";
  const invoicePath = id => `${root}/invoices/${encodeURIComponent(id)}`;
  const paymentOnHold = invoice => invoice.cancellationReview || invoice.accounting?.invoiceChanged || invoice.incomingReceipt ||
    invoice.accounting?.status === "review" || invoice.payment?.status === "review" || invoice.payment?.outstandingPence === null;
  function invoiceDownload(invoice, params, inSheet = false) {
    const current = paymentOnHold(invoice) || invoice.payment.hasVoidedPayment || !["unpaid", "overdue"].includes(invoice.payment.status);
    const path = invoicePath(invoice.id) + (current ? "/status/pdf" : "/pdf") + params;
    return html`<a class="btn ${inSheet ? "" : "soft sm"}" ${inSheet ? raw('id="wiDownloadPdf"') : ""} href="${path}" target="_blank" rel="noopener">${svg("dl")}${current ? "Status PDF" : "Original PDF"}</a>`;
  }
  // Only fetch evidence for the document sheet the admin opened. A late response must never replace a new selection.
  async function documentSheet({ heading, subtitle, load, handle, back = closeSheet, opener, fallback = "" }) {
    const panel = show(html`<div class="wi-sheet wi-workflow ph-billing-sheet w-sensitive wi-files">
      ${title(heading, subtitle)}<div class="wi-body"></div>${footer(null, opener ? "Done" : "Back")}
    </div>`, (name, button) => {
      if (name === "reveal-documents") return revealFigures();
      return name === "retry-documents" ? refresh() : handle(name, button);
    }, back, opener);
    const body = panel.querySelector(".wi-body");
    async function refresh() {
      put(body, html`<p role="status" class="hint">Loading documents…</p>`);
      try {
        const content = await load();
        if (panel.isConnected) put(body, html`<button type="button" class="btn soft ph-reveal-figures" data-sheet="reveal-documents">Reveal figures</button>${content}`);
      } catch (error) {
        if (panel.isConnected) put(body, html`<p role="alert">${error.message || "Documents could not load."}</p>
          <div class="wi-file-actions"><button class="btn soft" type="button" data-sheet="retry-documents">Try again</button>${fallback}</div>`);
      }
    }
    await refresh();
  }
  function openDocuments(id, identity, selection, back, opener) {
    const path = invoicePath(id), params = scopedParams(selection);
    const { number, customer, business } = identity;
    const whole = customer && (!selection.branch || selection.branch === "all") && (!identity.policy || identity.policy === "invoice");
    const download = (label, suffix, primary = false) => html`<a class="btn ${primary ? "" : "soft"}" href="${path + suffix + params}" target="_blank" rel="noopener">${svg("dl")}${label}</a>`;
    const original = download("Original PDF", "/pdf");
    return documentSheet({ heading: "Invoice documents", subtitle: [number, business].filter(Boolean).join(" · "), back, opener, fallback: original,
      async load() {
        const data = await api("GET", path + "/documents" + params);
        if (String(data.id) !== String(id) || data.number !== number) return html`<p role="alert">This invoice changed. Reopen it to see the current documents.</p>`;
        const amount = pence => Number.isSafeInteger(pence) ? ui.privateValue(money(pence)) : "Unconfirmed";
        const events = [
          ...data.payments.map(entry => ({ ...entry, label: "Payment received" })),
          ...data.adjustments.map(entry => ({ ...entry, label: "Credit applied" })),
        ].sort((a, b) => b.date.localeCompare(a.date));
        return html`${workflows.cancellationNotice(data.cancellationReview)}
          ${data.incomingPayment ? html`<div class="ph-billing-proof warn">Review the incoming payment before sharing the outstanding balance.</div>` : ""}
          <section class="wi-section">
            <div class="wi-section-heading"><h3>${data.source}</h3>${data.status === "part-paid" && !data.payments.length
              ? ui.tag(data.adjustments.length ? "Part credited" : "Balance reduced", "warn") : status({ payment: data })}</div>
            ${ui.keyValues([["Applied", amount(data.appliedPence)], [data.cancellationReview || data.incomingPayment ? "Recorded balance" : "Outstanding", amount(data.balancePence)]])}
            ${data.checkedAt ? html`<p class="hint">Last checked ${checked(data.checkedAt)}</p>` : ""}
          </section>
          <div class="wi-file-actions">
            ${download("Status PDF", "/status/pdf", true)}
            ${original}
            ${data.receiptAvailable === true && data.payments.length ? download("Payment receipt PDF", "/receipt/pdf") : ""}
          </div>
          <section class="wi-section"><h3>Payment history</h3>
            ${events.length ? html`<ol class="wi-workflow-log">${events.map(entry => html`<li>
              <div><strong>${entry.label}</strong><p class="hint">${date(entry.date)}</p></div>
              <strong class="num">${amount(entry.amountPence)}</strong></li>`)}</ol>`
              : html`<p class="hint">No confirmed payments or applied credits to show.</p>`}
            ${data.appliedPence > events.reduce((sum, entry) => sum + entry.amountPence, 0) ? html`<p class="hint">Only part of the applied total has confirmed payment or credit details.</p>` : ""}
            ${!data.receiptAvailable ? html`<p class="hint">Receipts are available only for confirmed payments.</p>` : ""}
          </section>
          ${whole ? html`<button class="btn soft" type="button" data-sheet="account-adjustments">Account credit notes &amp; refunds</button>`
            : customer && selection.branch && selection.branch !== "all" ? html`<p class="hint">See credit notes and refunds in <a href="${ui.accountLink(customer)}">Whole account</a>.</p>` : ""}`;
      },
      handle(name) {
        if (name === "account-adjustments" && whole) return openAdjustments(customer, business, () => openDocuments(id, identity, selection, back, opener));
      },
    });
  }
  function openAdjustments(customer, business, back, opener, cursors = []) {
    const path = root + "/invoices/adjustments";
    const account = new URLSearchParams({ customer });
    return documentSheet({ heading: "Credit notes & refunds", subtitle: business, back, opener,
      async load() {
        const params = new URLSearchParams(account);
        if (cursors.length) params.set("cursor", cursors.at(-1));
        const data = await api("GET", path + "?" + params);
        return html`<p class="hint">Whole account · Reviewed QuickBooks history. A credit note does not confirm a refund.</p>
          ${data.items.length ? html`<ol class="wi-workflow-log">${data.items.map(item => {
            if (!["credit", "refund"].includes(item.kind) || !/^[a-zA-Z0-9_-]{1,48}$/.test(item.id || "") || !Number.isSafeInteger(item.grossPence) || item.grossPence >= 0) throw new Error("Reopen the account to check these documents.");
            const kind = item.kind === "credit" ? "Credit note" : "Refund";
            const href = path + "/" + encodeURIComponent(item.id) + "/pdf?" + account;
            return html`<li><div><strong>${kind} ${ui.privateValue(item.number)}</strong>
              <p>${date(item.day)} · ${ui.privateValue(money(item.grossPence))} incl. VAT</p>
              <p class="hint">Snapshot ${checked(item.capturedAt)}</p></div>
              <a class="btn soft sm" href="${href}" target="_blank" rel="noopener">${svg("dl")}${kind} PDF<span class="sc-sr-only"> for ${ui.privateValue(item.number || date(item.day))}</span></a></li>`;
          })}</ol>` : html`<p class="hint">No credit notes or refunds in the reviewed history.</p>`}
          <div class="wi-workflow-actions">
            ${cursors.length ? html`<button class="btn soft sm" type="button" data-sheet="newer-documents">Newer documents</button>` : ""}
            ${data.nextCursor ? html`<button class="btn soft sm" type="button" data-sheet="earlier-documents" data-cursor="${data.nextCursor}">Earlier documents</button>` : ""}
          </div>`;
      },
      handle(name, button) {
        const next = name === "earlier-documents" ? [...cursors, button.dataset.cursor] : cursors.slice(0, -1);
        return openAdjustments(customer, business, back, opener, next);
      },
    });
  }
  const emailStates = { sent: "Sent", sending: "Sending", unconfirmed: "Unconfirmed", pending: "Pending", not_requested: "Not requested" };
  function registerPreview(invoice, back = "Back to invoices") {
    const { payment } = invoice;
    const due = payment.dueDate ?? invoice.dueDate;
    const total = payment.totalPence ?? invoice.totals.grossPence;
    const issue = invoice.accounting?.invoiceIssue || invoice.billingException?.reason || invoice.accounting?.reason;
    const source = payment.source === "quickbooks" ? "QuickBooks" : "Strangers invoice register";
    const posting = invoice.posting?.status || (payment.source === "quickbooks" ? "linked" : "local");
    const postingLabel = ({ linked: "Posted", review: "Needs review", pending: "Pending", posting: "Posting", uncertain: "Unconfirmed" })[posting] || "Not posted";
    const email = emailStates[invoice.posting?.emailState] || "Not recorded";
    const orders = (invoice.orderIds || [invoice.orderId]).filter(id => /^WS-[A-F0-9]{32}$/.test(id));
    const orderLink = id => {
      const reference = orders.length === 1 && invoice.orderReference || id;
      const referenceClass = /^WS-[A-F0-9]{32}$/.test(reference) ? "ph-order-reference" : "";
      const cancelled = invoice.cancellationReview?.orderIds?.includes(id);
      return ui.privateValue(html`<a class="${referenceClass}" href="${cancelled ? "#wholesale/orders?order=" + id : ui.link("today", { order: id })}">${reference}${cancelled ? " · Cancelled" : ""}</a>`);
    };
    const reminder = !invoice.cancellationReview && payment.source === "quickbooks" && payment.outstandingPence > 0 && (payment.overdue || payment.status === "overdue");
    const recoveryId = invoice.posting?.recoveryExportId;
    const firstReservation = invoice.receiptReservations?.[0];
    const receiptLink = receipt => ui.link("payments", { payment: receipt.paymentId, env: "production", realmId: receipt.realmId });
    const receiptRows = (records, verb) => records.map(receipt => html`<div class="ph-related-line"><div>
      <a href="${receiptLink(receipt)}">${ui.privateValue(receipt.reference || "Payment " + receipt.paymentId)}</a>${receipt.reversed ? ui.tag("Reversed", "bad") : ""}
    </div>${receipt.amountPence == null ? "" : html`<strong>${ui.privateValue(money(receipt.amountPence))} ${verb}</strong>`}</div>`);
    const incoming = invoice.incomingReceipt;
    const billingIssue = Boolean(invoice.billingException) || workflows.billingIssue(invoice.accounting?.invoiceIssue);
    const amount = payment.outstandingPence == null ? "Unconfirmed" : money(payment.outstandingPence);
    const dueLabel = payment.paidDate ? "Paid " + date(payment.paidDate) : due ? "Due " + date(due) : date(invoice.invoiceDate);
    const accountHref = invoice.customerId ? ui.link("invoices", { tool: "account", customer: invoice.customerId, branch: scope.branch || "all" }) : "";
    const reviewIncoming = incoming ? html`<a class="btn sm" href="${receiptLink(incoming)}">Review receipt</a>` : "";
    const primary = reviewIncoming || (recoveryId ? html`<a class="btn sm" href="${ui.link("today", { recovery: recoveryId })}">Check QuickBooks</a>`
        : billingIssue ? ui.action("Review billing address", "review-billing", invoice.id, true)
        : firstReservation ? html`<a class="btn sm" href="${receiptLink(firstReservation)}">Review reserved payment</a>`
        : reminder ? ui.action("Preview reminder", "reminder", invoice.id, true) : "");
    const actions = html`${primary}
        ${ui.action("Open invoice", "document", invoice.id, !primary)}
        ${invoiceDownload(invoice, scopedParams())}`;
    return html`<section class="glass group iw-panel ph-record-detail ph-invoice-detail" aria-labelledby="phDetailTitle">
      <header class="ph-invoice-detail-bar"><button type="button" class="btn soft sm ph-back" data-act="wh-invoice-detail-back" aria-label="${back}">${svg("chev")}Back</button><strong>Invoice details</strong></header>
      <div class="iw-panel-body">
        <div class="ph-invoice-identity"><div><h3 id="phDetailTitle" tabindex="-1">${ui.privateValue(invoice.billTo.name)}</h3>
          <p class="hint ph-detail-subtitle">${ui.privateValue("Invoice " + invoice.number)} · ${dueLabel}</p></div>
          ${accountHref ? html`<a class="btn soft sm ph-invoice-account-link" href="${accountHref}" aria-label="Billing account">Account ${svg("chev")}</a>` : ""}</div>
        <div class="ph-invoice-due"><div><strong class="num">${ui.privateValue(amount)}</strong> ${payment.outstandingPence == null ? "" : html`<span class="hint">due</span>`}</div><span class="wi-issued-status">${status(invoice)}</span></div>
        ${workflows.cancellationNotice(invoice.cancellationReview)}
        ${incoming ? html`<div class="ph-billing-proof warn">${svg("warn")}<div><strong>Review the incoming payment</strong><span>${ui.privateValue("Receipt #" + incoming.paymentId)} includes this invoice reference. Check the allocation before sending a reminder.</span></div></div>` : ""}
        ${issue ? html`<div class="ph-billing-proof warn">${svg("warn")}<div><strong>${billingIssue ? "Billing address needs review" : "Review billing evidence"}</strong><span>${issue}</span></div></div>` : ""}
        ${ui.keyValues([["Invoice total", ui.privateValue(money(total))], ...(payment.paidDate ? [["Paid on", date(payment.paidDate)]] : due ? [["Due date", date(due)]] : []),
          ["QuickBooks", ui.tag(postingLabel, posting === "linked" ? "ok" : ["review", "uncertain"].includes(posting) ? "warn" : "")],
          ["Email", ui.tag(email, email === "Sent" ? "ok" : "")], ["Balance source", source], ...(payment.checkedAt ? [["Last confirmed check", checked(payment.checkedAt)]] : []),
          ["Documents", html`<button class="btn soft sm" type="button" data-act="wh-invoice-documents" data-id="${invoice.id}" data-number="${invoice.number}" data-customer="${invoice.customerId}" data-business="${invoice.billTo.name}">PDFs &amp; history</button>`],
          ...(payment.outstandingPence !== 0 ? [["Collections", ui.action("Payment follow-up", "follow-up", invoice.id)]] : []),
          ...(orders.length ? [[orders.length === 1 ? "Order" : "Orders", html`<span class="ph-record-links ph-invoice-orders">${orders.map(orderLink)}</span>`]] : [])])}
        ${invoice.providerReceipts?.length || firstReservation ? html`<section class="ph-related"><h4>Related receipts</h4>
          ${receiptRows(invoice.receiptReservations || [], "reserved")}${receiptRows(invoice.providerReceipts || [], "recorded")}</section>` : ""}
        <div class="ph-record-actions ph-invoice-actions ${primary ? "ph-invoice-actions-with-primary" : "ph-invoice-actions-pair"}">${actions}</div>
      </div>
    </section>`;
  }
  function invoiceRow(invoice) {
    const { payment } = invoice;
    const dueDate = payment.dueDate ?? invoice.dueDate;
    const due = payment.paidDate ? "Paid " + date(payment.paidDate) : dueDate && !payment.paid ? "Due " + date(dueDate) : date(invoice.invoiceDate);
    const amount = payment.outstandingPence == null ? "Unconfirmed" : money(payment.outstandingPence) + " due";
    const location = invoice.deliveryLocation?.name;
    const selected = String(invoice.id) === selectedInvoiceId;
    const initials = invoice.billTo.name.trim().split(/\s+/).filter(word => word !== "&").slice(0, 2).map(word => word[0]).join("").toUpperCase();
    return html`<button class="item wi-invoice-row ph-row" type="button" data-act="wh-invoice-open" data-id="${invoice.id}" data-selected="${String(selected)}" aria-current="${String(selected)}" data-ph-row>
      <span class="ic ph-invoice-avatar" aria-hidden="true">${ui.privateValue(initials)}</span>
      <span class="tx"><b>${ui.privateValue(invoice.billTo.name)}</b>
        <span class="iw-register-meta">${ui.privateValue(invoice.number)}<span class="ph-invoice-date"><span aria-hidden="true">·</span> ${due}</span>
          ${location && location !== invoice.billTo.name ? html`<span>${ui.privateValue(location)}</span>` : ""}</span>
        ${invoice.cancellationReview ? ui.tag("Review cancellation", "warn") : ""}</span>
      <span class="ph-row-end"><b class="num">${ui.privateValue(amount)}</b><span class="wi-issued-status">${status(invoice)}</span></span>
    </button>`;
  }
  const invoiceListRow = invoice => html`<div class="iw-register-row">${invoiceRow(invoice)}</div>`;

  async function invoiceDetail(id, read = path => api("GET", path)) {
    const { invoice, evidence } = await read(invoicePath(id) + scopedParams());
    if (String(invoice?.id) !== String(id) || !invoice?.payment || !invoice?.billTo || !evidence) {
      throw new Error("Couldn't verify the invoice details. Select the invoice again to retry.");
    }
    return { ...invoice, ...evidence };
  }
  async function orderRecord(orderId) {
    if (!/^WS-[A-F0-9]{32}$/.test(orderId)) throw new Error("Choose a saved wholesale order.");
    const { orders } = await api("GET", root + "/orders?" + new URLSearchParams({ q: orderId }));
    const order = orders.find(row => row.id === orderId && row.preview === false);
    if (!order) throw new Error("This wholesale order is unavailable.");
    return order;
  }
  async function orderDetail(id, queuedOrder, back = "Back to work queue") {
    try {
      let order;
      const { customer, branch: selectedBranch } = scope;
      const branch = customer && selectedBranch !== "all";
      if (customer) {
        order = await orderRecord(id);
        const location = order.locationSnapshot?.id || order.locationId || "primary";
        if (order.customerId !== customer || branch && selectedBranch !== location) throw new Error("This order is unavailable for the selected account and location.");
      }
      const { invoice: existing, billingPolicy } = await api("GET", `${root}/orders/${encodeURIComponent(id)}/invoice`);
      if (existing) return registerPreview(await invoiceDetail(existing.id), back);
      order ||= await orderRecord(id);
      if (order.invoice?.id && !order.invoice.paired) return registerPreview(await invoiceDetail(order.invoice.id), back);
      const reference = order.reference || order.id;
      const location = order.locationSnapshot?.id || order.locationId || "primary";
      const monthly = billingPolicy?.cadence === "monthly";
      const needsAddress = billingPolicy?.requiresBillingAddress;
      const onTab = order.tab || order.tabClearedId;
      const paired = order.invoice?.paired;
      const reason = order.status === "Cancelled" ? "This order was cancelled."
        : paired ? "This order was already invoiced in QuickBooks."
        : billingPolicy?.noInvoice ? "This business is set to Never invoice."
        : billingPolicy?.hidePrices ? "This business has prices hidden."
        : !billingPolicy ? "The billing account is unavailable."
        : queuedOrder && onTab ? "This order is now on a customer tab."
        : queuedOrder && order.status !== "Dispatched" ? "This order is no longer dispatched."
        : "";
      const [account, credit, reservations] = order.customerId ? await Promise.all([
        branch ? null : api("GET", root + "/invoicing/accounts/" + encodeURIComponent(order.customerId)).catch(() => null),
        branch ? null : receipts.accountData(order.customerId), receipts.accountData(order.customerId, id),
      ]) : [];
      const verified = data => data?.company?.status === "connected" && data.accountEvidence?.verified;
      const receiptPence = (data, key) => {
        const pence = data?.summary?.[key], sync = data?.sync;
        const complete = sync?.coveredThrough && !sync.stale && !sync.pending && !sync.lastError && !data?.summary?.reviewCount;
        return verified(data) && Number.isSafeInteger(pence) && (pence > 0 || complete) ? pence : null;
      };
      const reserved = receiptPence(reservations, "reservedPence"), available = receiptPence(credit, "availablePence");
      const extra = verified(reservations) ? reservations.summary.heldPence : 0;
      const receiptAmount = pence => pence === null ? "Unconfirmed" : money(pence);
      const supplyDate = order.dispatchedAt ? new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Europe/London" }).format(order.dispatchedAt) : "";
      const ready = !!queuedOrder && !reason && !needsAddress && !monthly;
      const readyDetails = ready ? html`<div class="ph-work-identity"><h4>${ui.privateValue(order.business || order.createdName || reference)}</h4>
          <p class="hint">${ui.privateValue(`Order ${reference}${supplyDate ? ` · ${date(supplyDate)}` : ""}`)}</p>
          ${order.totalPence != null ? html`<strong class="ph-work-amount">${ui.privateValue(money(order.totalPence))}</strong>` : ""}</div>
        <div class="iw-recovery-status" data-tone="ok"><span class="ic ok" aria-hidden="true">${svg("ok")}</span><div><h4>Ready to invoice</h4><p class="hint">This account is billed on dispatch.</p></div></div>
        ${ui.keyValues([["Billing email", ui.privateValue(account?.recipient || "Unavailable")], ["Terms", account?.terms?.label || "Unavailable"],
          ["Supply date", supplyDate ? date(supplyDate) : "Unavailable"]])}
        ${(order.lines || []).length || order.totalPence != null ? html`<div class="ph-order-lines">${ui.keyValues([
          ...(order.lines || []).map(line => [ui.privateValue(line.title || line.name || "Order item"), Number.isFinite(line.price) ? ui.privateValue(money(line.price * (line.quantity ?? 1))) : ""]),
          ...(Number.isFinite(order.deliveryPence) && order.deliveryPence > 0 ? [["Delivery (including VAT)", ui.privateValue(money(order.deliveryPence))]] : []),
          ...(order.totalPence != null ? [["Order total", ui.privateValue(money(order.totalPence))]] : []),
        ])}</div>` : ""}` : "";
      return ui.detail({ title: ready ? "Order details" : order.business || order.createdName || reference, publicTitle: ready,
        subtitle: ready ? "" : reference, back, stickyBack: !!queuedOrder, status: ready && !reserved ? "" : ui.tag(reserved ? "Payment reserved" : order.status || "Ready to invoice", reserved ? "ok" : "acc"),
        body: html`${readyDetails}${order.customerId ? ui.balances([
          ...(!branch ? [["Account still due", account?.balance ? money(account.balance.balancePence) : "Unavailable"]] : []),
          ["Reserved for this order", receiptAmount(reserved)],
          ...(!branch ? [["Available credit", receiptAmount(available)]] : []),
        ]) : ""}
          ${extra ? html`<p class="wi-workflow-note">${ui.privateValue(money(extra))} held for review.</p>` : ""}
          ${ready ? "" : ui.keyValues([["Order", ui.privateValue(reference)], ...(order.dispatchedAt ? [["Dispatch", checked(order.dispatchedAt)]] : []),
            ["Invoice schedule", billingPolicy ? (monthly ? "Monthly" : "On dispatch") : "Unavailable"],
            ...(order.totalPence != null ? [["Order total", ui.privateValue(money(order.totalPence))]] : [])])}
          ${reason || needsAddress ? html`<p class="wi-workflow-note">${reason || "Add a billing address to review an invoice for this order."}</p>` : ""}
          ${reservations?.receipts?.length ? html`<section class="ph-related"><h4>Related receipts</h4>${reservations.receipts.map(receipt => html`<div class="ph-related-line">
            <a href="${ui.link("payments", { payment: receipt.paymentId, env: reservations.company.environment, realmId: reservations.company.realmId })}">${ui.privateValue(receipt.reference || "Payment " + receipt.paymentId)}</a>
          </div>`)}</section>` : ""}`,
        actions: html`${paired ? html`<a class="btn sm soft" href="${ui.link("invoices", { tool: "account", customer: order.customerId, branch: location, paired: order.id })}">Open QuickBooks invoice record</a>`
          : reason ? "" : monthly ? html`${ui.action("Review monthly batch", "batch", "", true)}${!queuedOrder ? ui.action("Issue individual invoice", "issue-order", order.id) : ""}`
            : ui.action(needsAddress ? "Review billing details" : ready ? "Create invoice" : "Issue invoice", "issue-order", order.id, true)}
          <a href="#wholesale/orders?order=${encodeURIComponent(order.id)}" class="btn soft sm">${ready ? "View order" : "Open order"}</a>` });
    } catch (error) { return ui.detail({ title: "Order unavailable", back, body: ui.note(error.message) }); }
  }
  async function view(read) {
    loadingMore?.abort();
    const started = ++generation;
    const active = workspace.current();
    const wrapper = (content, config) => html`<section class="wi-workspace iw-workspace" aria-label="Payment Hub">
      ${config && !config.ready && active === "invoices" ? setupPanel() : ""}${content}</section>`;
    if (active !== "invoices") {
      const content = await (active === "payments" ? receipts.view(read, query.trim(), () => detailOpen) : active === "accounts" ? workspace.accountsView(read)
        : active === "reconciliation" ? workspace.reconciliationView(read, query.trim()) : workspace.todayView(read, query.trim(), {
          order: routeOrder, recovery: pendingRecovery, setAutomatic: value => { if (started === generation) autoCache = value; },
        }));
      if (started !== generation) return html``;
      return wrapper(content);
    }
    const filter = queue, path = listUrl(filter), route = location.hash, requestedPages = listPages;
    const [config, first] = await Promise.all([read(root + "/invoice-settings"), read(path)]);
    if (started !== generation) return html``;
    configCache = config;
    let { invoices, nextCursor, count } = first, pages = 1;
    if (requestedPages > 1 && nextCursor) {
      const records = new Map(invoices.map(invoice => [invoice.id, invoice]));
      const visited = new Set();
      for (; pages < requestedPages && nextCursor; pages++) {
        if (visited.has(nextCursor)) throw new Error("The invoice register could not advance.");
        visited.add(nextCursor);
        const next = await read(invoicePageUrl(path, nextCursor));
        if (started !== generation) return html``;
        for (const invoice of next.invoices) records.set(invoice.id, invoice);
        ({ nextCursor, count } = next);
      }
      invoices = [...records.values()];
    }
    // The register omits receipt evidence. Never offer a reminder from the list row after a failed detail read.
    const requestedInvoice = routeOrder ? "" : selectedInvoiceId || String(invoices[0]?.id ?? "");
    let selected, issue = "";
    if (requestedInvoice) {
      try { selected = await invoiceDetail(requestedInvoice, read); }
      catch (error) { issue = error.message || "Couldn't load invoice details. Select the invoice again to retry."; }
    }
    if (started !== generation) return html``;
    selectedInvoiceId = requestedInvoice;
    const scoped = first.scope;
    const activeAdditionalFilter = additionalInvoiceFilters.find(([id]) => id === filter);
    const tools = html`<nav class="ph-billing-tools" aria-label="Invoice account tools">
      <a class="btn soft sm" href="${ui.link("invoices", scope.customer ? { ...scope, tool: "account" } : { tool: "accounts" })}">${scope.customer ? "Billing account" : "Billing accounts"}</a>
      ${ui.action("Monthly batch", "batch")}
      <details class="ph-billing-disclosure ph-billing-more" data-admin-dropdown name="ph-invoice-tools"><summary class="btn soft sm">More</summary><div class="ph-billing-menu">
        ${!scope.customer ? ui.action("Payment follow-ups", "follow-ups") : ""}
        <a class="btn soft sm" href="${ui.link("invoices", { ...scope, tool: "tabs", order: routeOrder })}">Customer tabs</a>
        ${scope.customer ? html`<a class="btn soft sm" href="${ui.link("invoices")}">All accounts</a>` : html`<a class="btn soft sm" href="${ui.link("invoices", { tool: "account-emails" })}">Import account emails</a>`}
        <a class="btn soft sm" href="${ui.link("invoices", { tool: "settings" })}">Invoice settings</a>
      </div></details>
    </nav>`;
    const queueContent = html`<section class="wi-records group glass iw-panel ph-billing-queue" aria-label="Invoice register"><header>
      <div class="ph-billing-title"><h3 id="wiListTitle" tabindex="-1" aria-label="Invoice register">Invoices</h3><span class="ph-billing-count" aria-hidden="true">${count}</span></div>
      ${ui.action(html`${svg("db")}Balances`, "balances")}</header>
    ${scoped ? html`<p class="hint ph-billing-caption">${ui.privateValue(scoped.business)} · ${ui.privateValue(scoped.branchLabel)}</p>` : ""}
    <div class="ph-billing-toolbar">${ui.search(query, "invoices")}<details class="ph-billing-disclosure ph-billing-filters" data-admin-dropdown name="ph-invoice-tools"><summary class="btn soft sm">${svg("tune")}Filters</summary>
      <div class="ph-billing-menu">${ui.filters(additionalInvoiceFilters.filter(item => item !== activeAdditionalFilter), filter, "queue", "Additional invoice queues")}</div></details></div>
    ${ui.filters(activeAdditionalFilter ? [...primaryInvoiceFilters, activeAdditionalFilter] : primaryInvoiceFilters, filter, "queue", "Invoice queues")}
    <span class="sc-sr-only" data-invoice-count aria-live="polite">${invoices.length} of ${count}</span>
    ${scoped?.sharedCount ? ui.note(ui.countLabel(scoped.sharedCount, "shared invoice") + " listed in Whole account.") : ""}
    <div class="iw-list" data-invoice-list>${invoices.length ? invoices.map(invoiceListRow)
      : html`<div class="w-empty"><span class="ic mut">${svg("doc")}</span><h3>${filter !== "all" || query.trim() ? "No matching invoices" : "No invoices yet"}</h3></div>`}</div>
    ${nextCursor ? html`<p class="hint iw-note" data-invoice-page-status role="status" hidden></p><div class="w-more">${ui.action("Load earlier invoices", "more")}</div>` : ""}
    ${tools}</section>`;
    const preview = routeOrder ? await orderDetail(routeOrder, undefined, "Back to invoices")
      : selected ? registerPreview(selected) : issue ? ui.detail({ title: "Invoice unavailable", body: ui.note(issue), back: "Back to invoices" }) : "";
    if (started !== generation) return html``;
    invoiceRegister = { path, route, invoices, nextCursor, generation: started, summary: first.summary,
      scopeLabel: scoped ? ui.privateValue(scoped.business + " · " + scoped.branchLabel) : "", incomingReceipt: selected?.incomingReceipt };
    if (path === listUrl(queue)) listPages = pages;
    const ledgerTotals = scoped && first.summary ? ui.panel("Ledger totals", html`<div class="iw-panel-body">
      ${ui.keyValues([["Outstanding", ui.privateValue(money(first.summary.outstandingPence))], ["Overdue", ui.privateValue(money(first.summary.overduePence))]])}
      </div>`) : "";
    return wrapper(ui.register(queueContent, html`<div id="iwRegisterPreview">${preview}</div>${ledgerTotals ? html`<div class="iw-register-summary">${ledgerTotals}</div>` : ""}`, detailOpen && !!preview), config);
  }

  async function appendInvoicePage(trigger) {
    const current = invoiceRegister, cursor = current?.nextCursor;
    const panel = trigger?.closest(".wi-records");
    if (!cursor || searchRequest || loadingMore && !loadingMore.signal.aborted || !panel?.isConnected ||
      current.generation !== generation || current.route !== location.hash || current.path !== listUrl(queue) || workspace.current() !== "invoices") return;
    const list = panel.querySelector("[data-invoice-list]"), count = panel.querySelector("[data-invoice-count]");
    const notice = panel.querySelector("[data-invoice-page-status]");
    const keyboard = trigger.matches(":focus-visible");
    const controller = loadingMore = new AbortController();
    const active = () => !controller.signal.aborted && invoiceRegister === current && current.generation === generation &&
      current.route === location.hash && current.path === listUrl(queue) && trigger.isConnected;
    notice.hidden = true;
    notice.textContent = "";
    trigger.setAttribute("aria-disabled", "true");
    list.setAttribute("aria-busy", "true");
    try {
      const next = await api("GET", invoicePageUrl(current.path, cursor), undefined, controller.signal);
      if (!active()) return;
      if (next.nextCursor === cursor) throw new Error("The invoice register could not advance.");
      const seen = new Set(current.invoices.map(invoice => String(invoice.id)));
      const added = next.invoices.filter(invoice => {
        const id = String(invoice.id);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      const template = document.createElement("template");
      put(template, html`${added.map(invoiceListRow)}`);
      const first = template.content.querySelector(".wi-invoice-row");
      if (first) list.querySelector(".w-empty")?.remove();
      list.append(template.content);
      current.invoices.push(...added);
      current.nextCursor = next.nextCursor;
      listPages++;
      count.textContent = `${current.invoices.length} of ${next.count}`;
      panel.querySelector(".ph-billing-count").textContent = next.count;
      if (document.activeElement === trigger && (keyboard || !next.nextCursor)) {
        const target = first || (next.nextCursor ? null : list.lastElementChild?.querySelector(".wi-invoice-row") || panel.querySelector("#wiListTitle"));
        target?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: "nearest" });
      }
      if (!next.nextCursor) trigger.parentElement.remove();
    } catch {
      if (active()) {
        notice.hidden = false;
        notice.textContent = "Couldn’t load earlier invoices. Try again.";
      }
    } finally {
      if (loadingMore === controller) {
        loadingMore = undefined;
        trigger.removeAttribute("aria-disabled");
        list.removeAttribute("aria-busy");
      }
    }
  }

  function showDetail(trigger) {
    const register = document.querySelector(".ph-register");
    if (!register) return;
    if (!register.classList.contains("ph-detail-open")) detailScroll = window.scrollY;
    detailFocus = trigger ? { action: trigger.dataset.act, id: trigger.dataset.id } : null;
    detailOpen = true;
    register.classList.add("ph-detail-open");
    for (const row of register.querySelectorAll("[data-ph-row]")) {
      const selected = row.dataset.act === detailFocus?.action && row.dataset.id === detailFocus?.id;
      row.dataset.selected = String(selected);
      if (row.dataset.act === "wh-invoice-open" || row.dataset.act === "wh-invoice-payment-select" || row.dataset.act.startsWith("wh-invoice-today-")) {
        if (selected) row.setAttribute("aria-current", "true");
        else row.removeAttribute("aria-current");
      }
    }
    const pane = register.querySelector(".ph-register-detail");
    if (pane) pane.scrollTop = 0;
    pane?.querySelector("#phDetailTitle")?.focus({ preventScroll: true });
    if (register.querySelector(".ph-back")?.getClientRects().length) register.scrollIntoView({ block: "start" });
  }
  function hideDetail() {
    const register = document.querySelector(".ph-register");
    detailOpen = false;
    if (workspace.current() === "payments") receipts.closeUtility?.();
    workspace.hideDetail();
    register?.classList.remove("ph-detail-open");
    window.scrollTo({ top: detailScroll || 0, behavior: "instant" });
    const bookmarked = closePaymentHubReceipt?.();
    const returnTo = detailFocus || (bookmarked && { action: "wh-invoice-payment-select", id: bookmarked });
    detailFocus = null;
    if (!register || !returnTo) return;
    const row = Array.from(register.querySelectorAll("[data-ph-row]")).find(row => row.dataset.act === returnTo.action && row.dataset.id === returnTo.id);
    if (row?.getClientRects().length) {
      if (bookmarked || returnTo.action === "wh-invoice-payment-select") {
        const { left, top, width, height } = row.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        if (bookmarked || !row.contains(hit)) row.scrollIntoView({ block: "nearest", behavior: "instant" });
      }
      row.focus({ preventScroll: true });
    } else if (returnTo.action === "wh-invoice-payment-select") {
      const heading = register.querySelector(".ph-register-queue .iw-panel > header h3");
      heading?.setAttribute("tabindex", "-1");
      heading?.scrollIntoView({ block: "nearest", behavior: "instant" });
      heading?.focus({ preventScroll: true });
    }
  }
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat || !detailOpen || workspace.current() !== "payments") return;
    if (!$("#scrim").hidden || $("dialog[open]") || event.target.closest?.("input, textarea, select, [contenteditable]")) return;
    const pane = $(".ph-register.ph-detail-open .ph-register-detail");
    if (!pane?.querySelector(".ph-backbar .ph-back")?.getClientRects().length || (event.target !== document.body && !pane.contains(event.target))) return;
    event.preventDefault();
    hideDetail();
  });
  function selectRoute({ view = "today", query: params = "" } = {}) {
    loadingMore?.abort();
    const q = params instanceof URLSearchParams ? params : new URLSearchParams(params);
    detailRequest++; invoiceOpenRequest++; cancelSearch();
    workspace.select(view);
    workspace.resetTodaySelection();
    routeOrder = q.get("order") || "";
    routeStatement = q.get("statement") === "1";
    selectedInvoiceId = q.get("invoice") || "";
    const customer = q.get("customer") || "";
    scope = view === "invoices" && customer ? { customer, branch: q.get("branch") || "all" } : {};
    const nextQueue = q.get("queue");
    queue = invoiceFilters.some(([id]) => id === nextQueue) ? nextQueue : "all";
    if (q.has("q")) query = q.get("q").slice(0, 120);
    listPages = 1;
    receipts.select(q.get("payment") || "", nextQueue, { environment: q.get("env"), realmId: q.get("realmId"),
      accountId: q.get("accountId") || q.get("customer"), orderId: q.get("orderId") || (view === "payments" ? routeOrder : ""),
      from: q.get("from"), to: q.get("to") });
    detailOpen = Boolean(routeOrder || selectedInvoiceId || q.get("payment"));
    pendingRecovery = q.get("recovery") || "";
    detailFocus = null; detailScroll = 0;
  }
  let pendingRecovery = "";
  async function afterRoute(route) {
    const params = new URLSearchParams(route.query);
    if (route.view === "payments" && params.has("exportId")) {
      const locationAtOpen = location.href, workspaceAtOpen = $(".iw-workspace");
      const isCurrent = () => location.href === locationAtOpen && workspaceAtOpen?.isConnected;
      const allocation = { paymentId: params.get("payment"), realmId: params.get("realmId"),
        exportId: params.get("exportId"), remoteId: params.get("remoteId") };
      params.delete("exportId"); params.delete("remoteId");
      const back = () => { closeSheet(); location.replace(ui.link("payments") + (params.size ? `?${params}` : "")); };
      if (params.get("env") === "sandbox" && receipts.hasSandboxAllocation(allocation)) {
        try { await quickbooks.openReceiptAllocation(allocation, back, isCurrent); return; }
        catch { /* The export may have been unlinked since the receipt was opened. */ }
      }
      if (isCurrent()) show(html`<div class="wi-sheet wi-choice">${title("Sandbox invoice unavailable")}
        <div class="wi-body">${ui.note("The saved QuickBooks invoice link is unavailable for this receipt.")}</div>${footer(null, "Back to receipt")}</div>`, () => {}, back);
      return;
    }
    if (pendingRecovery && workspace.current() === "today") {
      const id = pendingRecovery; pendingRecovery = "";
      const button = Array.from(document.querySelectorAll('[data-act="wh-invoice-recovery-open"]')).find(button => button.dataset.id === id);
      if (button) await workspace.act("recovery-open", id, button);
    }
    if (routeStatement && scope.customer && (!scope.branch || scope.branch === "all")) {
      routeStatement = false;
      await workspace.openStatement(scope.customer);
    }
  }
  function setupPanel() {
    return html`<div class="wi-setup group"><h3>Complete your invoice settings</h3><p>Add your legal business details, VAT rates and invoice numbering before issuing an invoice.</p><button class="btn soft" type="button" data-act="wh-invoice-settings">Set up invoicing</button></div>`;
  }
  const invoiceSwitch = (titleId, action, on, enabled = true, id = "") => html`<button class="wi-switch" type="button" role="switch" aria-checked="${String(on)}" aria-labelledby="${titleId}" data-act="wh-invoice-${action}" data-id="${id}" ${enabled ? "" : raw("disabled")}>
    <span class="wi-switch-track" aria-hidden="true"><span class="wi-switch-thumb"></span></span><span class="wi-switch-label">${on ? "On" : "Off"}</span>
  </button>`;
  async function savePreference(save) {
    if (savingPreference) return;
    savingPreference = true;
    const controls = [...document.querySelectorAll(".iw-workspace .wi-switch")];
    controls.forEach(control => control.setAttribute("aria-disabled", "true"));
    try { await save(); }
    finally {
      savingPreference = false;
      controls.forEach(control => control.removeAttribute("aria-disabled"));
    }
  }
  function confirmPreference(heading, detail, label, action) {
    show(html`<form id="wiConfirmPreference" class="wi-sheet wi-choice">${title(heading)}
      <div class="wi-body"><p>${detail}</p></div>${footer(label, "Cancel")}</form>`, async (name, _element, form) => {
      if (name === "submit") await busy(form, async () => { await action(); closeSheet(); });
    }, closeSheet);
  }
  // One number series with QuickBooks (src/quickbooks/sharedNumber.ts; the owner's request, 25 Nov 2026).
  function numberingSwitch(config) {
    const on = !!config.settings.sharedNumbering;
    return html`<div class="wi-customer-switch group glass"><div><h3 id="wiNumberingTitle">Use QuickBooks invoice numbers</h3><p class="hint">${on ? "New invoices use the next number in QuickBooks. Automatic invoices and batches wait when the company is unavailable." : `New invoices use the site's own series, with the prefix ${config.settings.invoicePrefix || "from Invoice settings"}.`}</p></div>${invoiceSwitch("wiNumberingTitle", "numbering", on)}</div>`;
  }
  // Admin's switch for what customers see: My orders → Invoices, invoice PDFs and balances. Issuing here is unaffected.
  function customerSwitch(config) {
    const on = config.settings.customersSeeInvoices !== false;
    return html`<div class="wi-customer-switch group glass"><div><h3 id="wiCustomersTitle">Invoices for customers</h3><p class="hint">${on ? "Customers can see their invoices, balances and PDFs in Orders & invoices." : "Invoices are visible to Admin only."}</p></div>${invoiceSwitch("wiCustomersTitle", "customers", on)}</div>`;
  }
  // Automatic invoicing (src/autoInvoice.ts): three switches, each needing the one before, and what's waiting or recent.
  const AUTO_STATES = { pending: "Waiting", issued: "Invoiced, not sent yet", exporting: "Sending to QuickBooks", held: "Needs attention", done: "Done", skipped: "Left to do by hand" };
  const canReviewNumber = item => item.state === "held" && item.quickbooks?.environment === "production" && item.quickbooks.numberConflict && /^\d{1,12}$/.test(item.invoiceNumber);
  function autoSwitch(id, heading, hint, on, enabled) {
    return html`<div class="wi-auto-row"><h4 id="wiAuto-${id}">${heading}</h4><p class="hint">${hint}</p>${invoiceSwitch("wiAuto-" + id, "auto", on, enabled, id)}</div>`;
  }
  // After Try again: the server waits for the run (up to 12 s); if it's still going, check every 2 s for up to 30 s more.
  async function settleRetry(source, overview) {
    const find = (data) => (data?.items || []).find((item) => item.source === source);
    let item = find(overview);
    for (let i = 0; item?.working && i < 15; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      try { autoCache = await api("GET", root + "/auto-invoicing"); } catch { break; }
      item = find(autoCache);
    }
    if (item?.working) return "Still trying. Check back in a minute";
    return !item || item.state === "done" ? "Done" : item.state === "held" ? "Tried again. It still needs attention" : "Tried again: " + (AUTO_STATES[item.state] || item.state).toLowerCase();
  }
  function autoItem(item) {
    const qb = item.quickbooks, where = qb ? (qb.environment === "production" ? "QuickBooks" : "QuickBooks Sandbox") : "";
    const detail = [item.invoiceNumber ? "Invoice " + item.invoiceNumber : "", qb ? `${where}: ${qb.state === "linked" ? "sent" : qb.state}` : "", qb?.email === "sent" ? "emailed" : ""].filter(Boolean).join(" · ");
    const open = ["pending", "issued", "exporting", "held"].includes(item.state);
    const correctNumber = canReviewNumber(item);
    const reasonId = "wiAutoReason-" + item.source;
    return html`<div class="wi-auto-item" data-state="${item.state}"><div class="tx">
      <b>${ui.privateValue(item.business || "Customer")}${item.kind === "tab" ? " · tab" : ""}</b>
      <span class="wi-auto-state">${AUTO_STATES[item.state] || item.state}${detail ? html` · ${ui.privateValue(detail)}` : ""}</span>
      ${item.reason ? html`<span class="hint" id="${reasonId}">${ui.privateValue(item.reason)}</span>` : ""}
      ${qb?.recoveryRequired ? html`<span class="hint">Review QuickBooks posting under Needs attention.</span>` : ""}
    </div>${open ? html`<div class="row">
      ${correctNumber ? html`<button class="btn sm" type="button" data-act="wh-invoice-correct-number" data-id="${item.source}" aria-describedby="${reasonId}">Use next available number</button>` : ""}
      ${qb?.billingReview ? html`<button class="btn sm soft" type="button" data-act="wh-invoice-billing-review" data-id="${item.source}">Review billing address</button>`
        : !qb?.recoveryRequired ? html`<button class="btn sm soft" type="button" data-act="wh-invoice-auto-retry" data-id="${item.source}">Try again</button>` : ""}
      <button class="btn sm soft" type="button" data-act="wh-invoice-auto-skip" data-id="${item.source}">Do by hand</button>
    </div>` : ""}</div>`;
  }
  async function settingsView(read, ui) {
    const started = ++generation;
    const [config, automatic] = await Promise.all([read(root + "/invoice-settings"), read(root + "/auto-invoicing")]);
    if (started !== generation) return html``;
    configCache = config;
    autoCache = automatic;
    return html`<div class="wi-workspace iw-workspace">${ui.card("Invoice details", ui.row(config.settings.seller?.legalName || "Business details",
      config.ready ? "Invoice details are complete." : "Complete the business and tax details used on invoices.", ui.action("Edit invoice details", "wh-invoice-settings")))}
      ${autoControls(automatic, config)}${customerSwitch(config)}${numberingSwitch(config)}</div>`;
  }
  async function invoiceSettingsView(read) {
    const started = ++generation;
    const [config, automatic] = await Promise.all([read(root + "/invoice-settings"), read(root + "/auto-invoicing")]);
    if (started !== generation) return html``;
    configCache = config;
    autoCache = automatic;
    const params = new URLSearchParams(location.hash.split("?")[1]);
    const sections = [
      ["supplier", "Supplier and VAT", "Business details, VAT rates and payment instructions", "doc"],
      ["numbering", "Invoice numbering", "Invoice series and next available number", "db"],
      ["automatic", "Automatic invoicing", "Dispatch, posting and email", "tune"],
      ["mapping", "Customer mapping", "QuickBooks customer records", "people"],
    ];
    const selected = sections.find(([id]) => id === params.get("section")) || sections[0];
    const [section, label] = selected;
    const { settings } = config;
    const href = section => ui.link("invoices", { tool: "settings", section });
    const rate = id => settings.vatRates.find(value => value.id === id);
    const rateValue = id => rate(id) ? percent(rate(id).basisPoints) : "Not set";
    const business = settings.seller.legalName || "Supplier details";
    const numberingConflicts = automatic.items.filter(canReviewNumber);
    const summary = {
      supplier: html`${ui.keyValues([["Legal business name", ui.privateValue(business)], ["Business address", ui.privateValue(settings.seller.address || "Not set")], ["VAT registration", ui.privateValue(settings.seller.vatNumber || "Not set")], ["Coffee VAT", rateValue(settings.defaultCoffeeRateId)], ["Delivery VAT", rateValue(settings.deliveryRateId)], ["Payment instructions", ui.privateValue(settings.paymentInstructions || "Not set")]])}`,
      numbering: html`${numberingSwitch(config)}
        ${numberingConflicts.map(item => html`<div class="ph-billing-proof warn">${svg("warn")}<div><strong>${ui.privateValue("Number " + item.invoiceNumber + " is taken")}</strong>
          <span>${ui.privateValue(item.business || "Wholesale account")}</span><span>${ui.privateValue(item.reason || "Review the competing QuickBooks invoice and the next available number.")}</span>
          ${ui.action("Review QuickBooks invoice and numbering", "correct-number", item.source, true)}</div></div>`)}
        ${ui.keyValues([["Invoice prefix", ui.privateValue(settings.invoicePrefix || "None")], ["First invoice number", ui.privateValue(settings.firstInvoiceNumber || "Not set")]])}
        ${ui.note("The next available number is checked when the invoice is issued.")}`,
      automatic: html`${autoControls(automatic, config)}${!automatic.settings.email ? html`<div class="ph-billing-proof"><div><strong>Email is paused</strong><span>Issued invoices remain available in the register.</span></div></div>` : ""}${customerSwitch(config)}`,
      mapping: ui.note("Review customer records and recognised business identities in the connected QuickBooks company."),
    }[section];
    const actions = section === "supplier" || section === "numbering" ? ui.action(section === "supplier" ? "Edit supplier details" : "Review numbering", "settings", "", true)
      : section === "mapping" ? ui.action("Open QuickBooks mappings", "quickbooks", "", true) : "";
    const queue = html`<section class="iw-panel group glass ph-billing-queue ph-settings-queue" aria-label="Invoice settings"><header><div><h3>Invoice settings</h3><p class="hint">${ui.privateValue(business)} · UK wholesale</p></div></header>
      <div class="iw-list">${sections.map(([id, name, hint, icon]) => html`<a class="item ph-row ph-settings-row" href="${href(id)}" aria-current="${String(id === section)}" data-selected="${String(id === section)}">
        <span class="ic acc">${svg(icon)}</span><span class="tx"><b>${name}</b><span>${hint}</span></span><span class="chev">${svg("chev")}</span></a>`)}</div>
      <nav class="ph-billing-tools" aria-label="Invoice settings tools"><a class="btn soft sm" href="${ui.link("today", { tool: "automatic" })}">Recent activity</a>
        <a class="btn soft sm" href="${ui.link("payments", { tool: "receipt-controls" })}">Receipt controls</a><a class="btn soft sm" href="${ui.link("invoices")}">Invoices</a></nav></section>`;
    const preview = html`<section class="iw-panel group glass ph-record-detail ph-settings-detail" aria-labelledby="phDetailTitle">
      <header class="ph-invoice-detail-bar"><a class="btn sm soft ph-back" href="${href("")}">${svg("chev")}Back</a><strong>${label}</strong></header>
      <div class="iw-panel-body"><h3 id="phDetailTitle">${section === "numbering" ? "Numbering source" : ui.privateValue(business)}</h3>${summary}
        ${actions ? html`<div class="ph-record-actions">${actions}</div>` : ""}</div></section>`;
    return html`<section class="wi-workspace iw-workspace ph-invoice-settings">${ui.register(queue, preview, params.has("section"))}</section>`;
  }
  function autoControls(auto, config) {
    const s = auto.settings;
    const since = s.since ? new Date(s.since).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" }) : "";
    return html`<section class="wi-auto group glass" aria-labelledby="wiAutoTitle"><div class="wi-auto-head"><h3 id="wiAutoTitle">Automatic invoicing</h3></div>
      ${!config.ready ? html`<p class="wi-reasons">Finish the invoice settings first: automatic invoices use them.</p>` : ""}
      ${autoSwitch("issue", "Invoice dispatched orders", `On-dispatch accounts are invoiced when orders go out. Monthly accounts are reviewed in a batch. Tabs invoice when cleared.${since ? ` On since ${since}.` : ""}`, s.issue, config.ready || s.issue)}
      ${autoSwitch("quickbooks", "Send to QuickBooks", `Adds any missing customers and coffees to QuickBooks.${s.quickbooks && s.enabledByName ? ` Sent as ${s.enabledByName}.` : ""}`, s.quickbooks, s.issue)}
      ${autoSwitch("email", "Email from QuickBooks", "To the customer's accounts email, or order email. On Sandbox, to your own invoice email.", s.email, s.quickbooks)}
    </section>`;
  }
  async function autoToggle(id) {
    if (!autoCache || savingPreference) return;
    const s = autoCache.settings, next = { issue: s.issue, quickbooks: s.quickbooks, email: s.email };
    next[id] = !s[id];
    if (!next.issue) { next.quickbooks = false; next.email = false; }
    if (!next.quickbooks) next.email = false;
    const save = () => savePreference(async () => {
      try { autoCache = await api("PUT", root + "/auto-invoicing", { ifVersion: autoCache.version, ...next }); toast(next[id] ? "Switched on" : "Switched off"); }
      finally { await reload(); }
    });
    if (id === "quickbooks" && next.quickbooks) {
      confirmPreference("Send automatic invoices to QuickBooks", "New automatic invoices will post to the active company. QuickBooks may add missing customers and coffee items.", "Enable automatic posting", save);
    } else if (id === "email" && next.email) {
      confirmPreference("Email automatic invoices", "Live invoices go to the customer’s billing email. In Sandbox, invoice emails go to your test inbox.", "Enable automatic email", save);
    } else await save();
  }
  function settingsDraft(form, state) {
    const value = (id) => form.querySelector("#" + id).value.trim();
    return { ...clone(state), seller: { legalName: value("wiLegalName"), address: value("wiSellerAddress"), vatNumber: value("wiVatNumber"), companyNumber: value("wiCompanyNumber"), email: value("wiSellerEmail"), phone: value("wiSellerPhone") }, invoicePrefix: value("wiPrefix"), firstInvoiceNumber: Number(value("wiFirstNumber")), paymentInstructions: value("wiPaymentInstructions"), confirmed: form.querySelector("#wiConfirmed").checked, scrollTop: form.querySelector(".wi-body").scrollTop };
  }
  async function openSettings(back = () => { closeSheet(); reload(); }, draft = null, received = null) {
    const route = location.hash, visit = generation;
    const [config, listed] = received || await Promise.all([api("GET", root + "/invoice-settings"), api("GET", root + "/invoices")]);
    if (visit !== generation || route !== location.hash) return;
    configCache = config;
    const state = draft || clone(config.settings), rates = state.vatRates, rateLabel = (id) => rates.find((rate) => rate.id === id)?.label || "Choose a rate";
    const form = show(html`<form id="wiSettingsForm" class="wi-sheet wi-wide ph-billing-sheet ph-invoice-settings-form">
      ${title("Invoice settings", "Supplier details, VAT and payment instructions")}
      <div class="wi-body">
        <div class="wi-settings-grid wi-editor-grid">
          <section class="wi-section wi-form-section">
            <h3>Supplier details</h3>
            ${field("Legal business name", textInput("wiLegalName", state.seller.legalName))}
            ${field("Registered business address", textarea("wiSellerAddress", state.seller.address, 1000))}
            <div class="wi-field-row">
              ${field("VAT registration number", textInput("wiVatNumber", state.seller.vatNumber, 40))}
              ${field("Company number (optional)", textInput("wiCompanyNumber", state.seller.companyNumber, 40))}
            </div>
            ${field("Invoice email (optional)", textInput("wiSellerEmail", state.seller.email, 150, "email"))}
            ${field("Phone (optional)", textInput("wiSellerPhone", state.seller.phone, 40, "tel"))}
          </section>
          <div class="wi-form-stack">
            <section class="wi-section wi-form-section">
              <h3>VAT</h3>
              <div class="field"><span class="fl">Saved order prices</span><button class="wi-picker" type="button" data-sheet="wi-settings-choice" data-key="priceBasis">${state.priceBasis === "inclusive" ? "Include VAT" : state.priceBasis === "exclusive" ? "Exclude VAT" : "Choose price basis"}${svg("chev")}</button></div>
              <div class="wi-section-heading"><h4>VAT rates</h4><button class="btn sm soft" type="button" data-sheet="wi-rate-add">${svg("plus")}Add rate</button></div>
              <div class="group wi-rate-list">${rates.length ? rates.map((rate, index) => html`<button class="item" type="button" data-sheet="wi-rate-edit" data-index="${index}"><span class="tx"><b>${rate.label}</b></span><span class="end"><span class="pill">${percent(rate.basisPoints)}</span><span class="chev">${svg("chev")}</span></span></button>`) : html`<p class="hint iw-note">Add your VAT rates.</p>`}</div>
              <div class="wi-field-row">${[["defaultCoffeeRateId", "Default coffee VAT rate"], ["deliveryRateId", "Default delivery VAT rate"]].map(([key, label]) => html`<div class="field"><span class="fl">${label}</span><button class="wi-picker" type="button" data-sheet="wi-settings-choice" data-key="${key}">${rateLabel(state[key])}${svg("chev")}</button></div>`)}</div>
            </section>
            <section class="wi-section wi-form-section">
              <div class="wi-section-heading"><h3>Invoice numbering</h3>${state.sharedNumbering ? html`<span class="pill acc">QuickBooks series active</span>` : ""}</div>
              <div class="wi-field-row">
                ${field("Invoice number prefix", textInput("wiPrefix", state.invoicePrefix, 20))}
                ${field("First invoice number", html`<input id="wiFirstNumber" type="number" min="1" max="999999999" step="1" value="${state.firstInvoiceNumber}" ${listed.count ? raw("disabled") : ""}>`)}
              </div>
              <p class="hint">${listed.count ? "The starting number is fixed after the first issue." : "Choose a starting number and a prefix unique to this invoice series."}</p>
            </section>
          </div>
          <section class="wi-section wi-form-section wi-full">
            <h3>Payment instructions</h3>
            ${field("Shown on invoices", textarea("wiPaymentInstructions", state.paymentInstructions, 2000))}
            <label class="wi-check"><input id="wiConfirmed" type="checkbox" ${state.confirmed ? raw("checked") : ""}><span>I’ve checked the supplier details, VAT configuration and invoice numbering.</span></label>
            <div class="wi-reasons" id="wiSetupStatus" ${config.ready ? raw("hidden") : ""}><p>Saved setup still needs</p><ul>${config.reasons.map((reason) => html`<li>${reason}</li>`)}</ul></div>
          </section>
        </div>
      </div>${footer("Save invoice settings")}</form>`, async (action, element, current) => {
      if (action === "submit") {
        await busy(current, async () => { const value = settingsDraft(current, state); delete value.scrollTop; const saved = await api("PUT", root + "/invoice-settings", { ...value, ifVersion: config.version }); configCache = saved; toast(saved.ready ? "Invoice settings saved." : "Settings saved. Complete the remaining details before issuing."); back(); }); return;
      }
      if (action === "wi-settings-choice") {
        const value = settingsDraft(current, state), key = element.dataset.key;
        const choices = key === "priceBasis" ? [{ id: "inclusive", label: "Prices include VAT", note: "VAT is extracted from the saved price." }, { id: "exclusive", label: "Prices exclude VAT", note: "VAT is added to the saved price." }] : [{ id: "", label: key === "deliveryRateId" ? "No default delivery rate" : "Choose later" }, ...rates.map((rate) => ({ id: rate.id, label: rate.label + " · " + percent(rate.basisPoints) }))];
        choose(key === "priceBasis" ? "Price basis" : "Default VAT rate", choices, value[key], (selected) => { value[key] = selected; openSettings(back, value, [config, listed]); }, () => openSettings(back, value, [config, listed])); return;
      }
      if (action === "wi-rate-add" || action === "wi-rate-edit") { editRate(settingsDraft(current, state), action === "wi-rate-add" ? -1 : Number(element.dataset.index), config, listed, back); }
    }, back);
    const updateSetupStatus = () => {
      const value = settingsDraft(form, state); delete value.scrollTop;
      const saved = clone(config.settings);
      const changed = JSON.stringify(value) !== JSON.stringify(saved), status = form.querySelector("#wiSetupStatus");
      status.hidden = !changed && config.ready;
      put(status, changed ? html`<p>Unsaved invoice settings</p><span>Save invoice settings to check the updated supplier, VAT and numbering details.</span>` : html`<p>Saved setup still needs</p><ul>${config.reasons.map(reason => html`<li>${reason}</li>`)}</ul>`);
    };
    form.addEventListener("input", updateSetupStatus); form.addEventListener("change", updateSetupStatus);
    updateSetupStatus();
    if (state.scrollTop) form.querySelector(".wi-body").scrollTop = state.scrollTop;
  }
  function editRate(draft, index, config, listed, back) {
    const old = draft.vatRates[index], rate = old || { id: "rate-" + crypto.randomUUID().replaceAll("-", ""), label: "", basisPoints: 0 };
    const returnToSettings = () => openSettings(back, draft, [config, listed]);
    show(html`<form id="wiRateForm" class="wi-sheet wi-choice">${title(old ? "Edit VAT rate" : "Add VAT rate")}<div class="wi-body wi-section">${field("Rate label", html`<input id="wiRateLabel" maxlength="80" value="${rate.label}" required>`)}${field("VAT percentage", html`<input id="wiRatePercent" type="number" min="0" max="100" step="0.01" value="${rate.basisPoints / 100}" required>`)}<p class="hint">Enter the percentage that applies to these goods or services, including 0 for zero-rated supplies.</p>${old ? html`<button class="btn bad" type="button" data-sheet="wi-rate-remove">Remove rate from settings</button><p class="hint">Existing invoices keep their saved VAT breakdown.</p>` : ""}</div>${footer("Apply VAT rate", "Keep settings")}</form>`, (action, element, form) => {
      if (action === "wi-rate-remove") { draft.vatRates.splice(index, 1); if (draft.defaultCoffeeRateId === rate.id) draft.defaultCoffeeRateId = ""; if (draft.deliveryRateId === rate.id) draft.deliveryRateId = ""; returnToSettings(); return; }
      if (action !== "submit") return;
      const label = form.querySelector("#wiRateLabel").value.trim(), value = form.querySelector("#wiRatePercent").value;
      if (!label || !/^\d{1,3}(?:\.\d{1,2})?$/.test(value) || Number(value) > 100) { form.querySelector("#wiError").textContent = "Enter a label and a VAT percentage from 0 to 100, with at most two decimal places."; return; }
      const updated = { id: rate.id, label, basisPoints: Math.round(Number(value) * 100) };
      if (index < 0) { if (draft.vatRates.length >= 20) { form.querySelector("#wiError").textContent = "Keep up to 20 VAT rates."; return; } draft.vatRates.push(updated); }
      else draft.vatRates[index] = updated;
      returnToSettings();
    }, returnToSettings);
  }
  function invoiceLines(invoice) {
    return html`<section class="wi-section">
      <h3>Line items</h3>
      <div class="wi-table-wrap" role="region" aria-label="Invoice line items">
        <table class="wi-table" role="table" aria-label="Invoice prices">
          <thead role="rowgroup"><tr role="row"><th scope="col">Description</th><th scope="col">Qty</th><th scope="col">Net</th><th scope="col">VAT</th><th scope="col">Total</th></tr></thead>
          <tbody role="rowgroup">${invoice.lines.map((line) => html`<tr role="row">
            <td role="cell"><b>${line.description}</b>${line.packLabel || line.grindLabel ? html`<span>${[line.packLabel, line.grindLabel].filter(Boolean).join(" · ")}</span>` : ""}</td>
            <td role="cell" data-label="Qty">${line.quantity}</td><td role="cell" data-label="Net">${money(line.netPence)}</td>
            <td role="cell" data-label="VAT">${money(line.vatPence)}<span>${percent(line.vatBasisPoints)}</span></td>
            <td role="cell" data-label="Total"><b>${money(line.grossPence)}</b></td>
          </tr>`)}</tbody>
        </table>
      </div>
    </section>`;
  }
  function totals(invoice) {
    return html`<dl class="wi-totals"><div><dt>Net subtotal</dt><dd>${money(invoice.totals.netPence)}</dd></div><div><dt>VAT</dt><dd>${money(invoice.totals.vatPence)}</dd></div><div class="wi-total"><dt>${invoice.payment?.status === "voided" || invoice.accounting?.invoiceChanged ? "Original invoice total" : "Invoice total"}</dt><dd>${money(invoice.totals.grossPence)}</dd></div></dl>`;
  }
  function documentHeading(invoice) {
    const heading = invoice.number ? "Invoice " + invoice.number : "Invoice preview";
    return html`<div class="ph-invoice-paper-head"><div class="ph-invoice-paper-brand"><span aria-hidden="true">S</span><strong>${invoice.seller?.legalName || "Strangers Coffee"}</strong></div>
      ${invoice.number ? status(invoice) : ui.tag("Draft", "acc")}</div>
      <div class="ph-billing-identity"><h3>${heading}</h3><p class="hint">Issued ${date(invoice.invoiceDate)}${invoice.dueDate ? " · Due " + date(invoice.dueDate) : ""}</p></div>`;
  }
  function details(invoice, accountAction = "") {
    const voided = invoice.payment?.status === "voided";
    const showInstructions = !invoice.number || !paymentOnHold(invoice) && !voided && invoice.payment.outstandingPence > 0;
    const facts = [["Invoice date", date(invoice.invoiceDate)], ["Supply date", date(invoice.supplyDate)]];
    if (invoice.originalInvoiceNumber) facts.unshift(["Replaces invoice", invoice.originalInvoiceNumber]);
    if (!voided) facts.push(["Payment terms", invoice.paymentTerms.label], ["Payment due", invoice.dueDate ? date(invoice.dueDate) : "No due date recorded"]);
    if (invoice.deliveryLocation?.name) facts.push(["Location", invoice.deliveryLocation.name]);
    return html`
      <div class="wi-invoice-meta">
        <section class="wi-section wi-document-meta"><div class="wi-section-heading"><h3>Bill to</h3>${accountAction}</div>
          <strong>${invoice.billTo.name}</strong><p class="wi-address">${[invoice.billTo.address, invoice.billTo.postcode].filter(Boolean).join("\n")}</p>
          ${invoice.billTo.vatNumber ? html`<p class="hint">Customer VAT no. ${invoice.billTo.vatNumber}</p>` : ""}
        </section>
        <section class="wi-section wi-document-meta"><h3>${voided ? "Dates" : "Dates and terms"}</h3>
          <dl class="iw-pairs">${facts.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}</dl>
          ${!voided && invoice.paymentTerms.note ? html`<p class="hint">${invoice.paymentTerms.note}</p>` : ""}
        </section>
      </div>
      ${invoiceLines(invoice)}
      <div class="wi-document-totals">
        <section class="wi-section"><h3>VAT breakdown</h3><dl class="iw-pairs">${invoice.vatBreakdown.map(rate => html`<div><dt>${rate.label} · ${percent(rate.basisPoints)}</dt><dd>${money(rate.netPence)} net · ${money(rate.vatPence)} VAT</dd></div>`)}</dl></section>
        ${totals(invoice)}
      </div>
      ${showInstructions && invoice.paymentInstructions ? html`<section class="wi-section wi-document-meta"><h3>How to pay</h3><p class="wi-address">${invoice.paymentInstructions}</p></section>` : ""}`;
  }
  function draftPayload(form, row, config, state) {
    const value = (id) => form.querySelector("#" + id).value.trim();
    const amount = value("wiDeliveryPounds");
    const dueDate = form.querySelector("#wiDueDate")?.value;
    if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) throw new Error("Enter the delivery charge in pounds and pence.");
    return { orderVersion: row.version, settingsVersion: config.version, billingRevision: state.billingRevision, invoiceDate: value("wiInvoiceDate"), supplyDate: value("wiSupplyDate"), billTo: { name: value("wiBillName"), address: value("wiBillAddress"), postcode: value("wiBillPostcode"), vatNumber: value("wiBillVat") }, deliveryCharge: { pence: Math.round(Number(amount) * 100), description: value("wiDeliveryDescription"), vatRateId: state.deliveryVatRateId || "" }, lineVatRateIds: state.lineVatRateIds, paymentInstructions: value("wiInvoiceInstructions"), ...(dueDate ? { dueDate } : {}) };
  }
  function captureInvoice(form, state) {
    return { ...clone(state), invoiceDate: form.querySelector("#wiInvoiceDate").value, supplyDate: form.querySelector("#wiSupplyDate").value, billTo: { name: form.querySelector("#wiBillName").value, address: form.querySelector("#wiBillAddress").value, postcode: form.querySelector("#wiBillPostcode").value, vatNumber: form.querySelector("#wiBillVat").value }, deliveryPounds: form.querySelector("#wiDeliveryPounds").value, deliveryDescription: form.querySelector("#wiDeliveryDescription").value, paymentInstructions: form.querySelector("#wiInvoiceInstructions").value, dueDate: form.querySelector("#wiDueDate")?.value || "", scrollTop: form.querySelector(".wi-body").scrollTop };
  }
  // The delivery charge the order was placed with (including VAT), as the invoice's price basis needs it: when
  // saved prices exclude VAT it's the amount before VAT at the default delivery rate.
  function orderDeliveryPounds(row, config) {
    const gross = Number.isSafeInteger(row.deliveryPence) ? row.deliveryPence : 0;
    if (!gross) return "0.00";
    const rate = config.settings.vatRates.find((item) => item.id === config.settings.deliveryRateId);
    const pence = config.settings.priceBasis === "exclusive" && rate ? Math.round(gross * 10000 / (10000 + rate.basisPoints)) : gross;
    return (pence / 100).toFixed(2);
  }
  function invoiceForm(row, config, back, restored = null) {
    const state = restored || { invoiceDate: today(), supplyDate: today(), billingRevision: row.billing?.revision, billTo: row.billing?.billTo || { name: row.business || row.customerSnapshot?.business || "", address: row.customerSnapshot?.address || "", postcode: row.customerSnapshot?.postcode || "", vatNumber: "" }, deliveryPounds: orderDeliveryPounds(row, config), deliveryDescription: row.delivery || "Roastery collection", deliveryVatRateId: config.settings.deliveryRateId, lineVatRateIds: row.lines.map(() => config.settings.defaultCoffeeRateId), paymentInstructions: config.settings.paymentInstructions, dueDate: "" };
    const rateLabel = (id) => config.settings.vatRates.find((rate) => rate.id === id)?.label || "Choose a VAT rate";
    const paymentTerms = row.paymentTerms ?? row.customerSnapshot?.paymentTerms;
    const beforeDispatch = paymentTerms?.id === "before-dispatch";
    const fixedDueDate = beforeDispatch || /^net-(7|14|30|60)$/.test(paymentTerms?.id || "");
    const dueDateField = fixedDueDate
      ? html`<p class="hint">${beforeDispatch ? "Payment is due on the invoice date, before dispatch." : "The due date is calculated from the agreed invoice terms."}</p>`
      : field("Payment due date (optional)", html`<input id="wiDueDate" type="date" value="${state.dueDate}">`);
    const form = show(html`<form id="wiInvoiceForm" class="wi-sheet wi-wide ph-billing-sheet ph-invoice-create">
      ${title("Prepare VAT invoice", row.business + " · " + (row.reference || row.id))}
      <div class="wi-body"><div class="ph-billing-identity"><h3>${row.business}</h3><p class="hint">Order ${row.reference || row.id}</p></div><div class="wi-settings-grid wi-editor-grid">
        <section class="wi-section wi-form-section">
          <h3>Billing details</h3>
          ${field("Billing business name", html`<input id="wiBillName" maxlength="180" value="${state.billTo.name}" required>`)}
          ${field("Billing address", html`<textarea id="wiBillAddress" maxlength="1000" required>${state.billTo.address}</textarea>`)}
          <div class="wi-field-row">${field("Postcode", textInput("wiBillPostcode", state.billTo.postcode, 20))}
            ${field("Customer VAT number (optional)", textInput("wiBillVat", state.billTo.vatNumber, 40))}</div>
        </section>
        <section class="wi-section wi-form-section">
          <h3>Dates and terms</h3>
          <div class="wi-field-row">${field("Invoice date", html`<input id="wiInvoiceDate" type="date" value="${state.invoiceDate}" required>`)}
            ${field("Supply date / tax point", html`<input id="wiSupplyDate" type="date" value="${state.supplyDate}" required>`)}</div>
          <p class="wi-workflow-note">${paymentTerms?.label || "To be agreed"}${paymentTerms?.note ? " · " + paymentTerms.note : ""}</p>
          ${dueDateField}
        </section>
        <section class="wi-section wi-form-section wi-full">
          <h3>Saved order lines</h3><p class="hint">Choose the VAT rate for each line.</p>
          <div class="group wi-rate-list">${row.lines.map((line, index) => html`<div class="item wi-line-rate"><span class="tx"><b>${line.quantity} × ${line.title}</b><span>${line.packLabel} · ${line.grindLabel} · ${money(line.price)} per bag</span></span><button class="btn soft" type="button" data-sheet="wi-line-rate" data-index="${index}">${rateLabel(state.lineVatRateIds[index])}</button></div>`)}</div>
        </section>
        <section class="wi-section wi-form-section">
          <h3>Delivery charge</h3>
          <div class="wi-field-row wi-delivery-fields">${field("Charge (£)", html`<input id="wiDeliveryPounds" inputmode="decimal" value="${state.deliveryPounds}" required>`)}
            ${field("Description", textInput("wiDeliveryDescription", state.deliveryDescription))}</div>
          <div class="field"><span class="fl">Delivery VAT rate</span><button class="wi-picker" type="button" data-sheet="wi-delivery-rate">${rateLabel(state.deliveryVatRateId)}${svg("chev")}</button></div>
        </section>
        <section class="wi-section wi-form-section">
          <h3>Payment instructions</h3>
          ${field("Shown on this invoice", textarea("wiInvoiceInstructions", state.paymentInstructions, 2000))}
          <p class="hint">The invoice keeps the payment terms agreed with this order.</p>
        </section>
      </div></div>${footer("Preview invoice", "Back to order")}</form>`, async (action, element, current) => {
      if (action === "submit") {
        await busy(current, async () => {
          const payload = clone(draftPayload(current, row, config, state)), draft = captureInvoice(current, state);
          const response = await api("POST", root + `/orders/${row.id}/invoice/preview`, payload);
          if (response.issued) { showIssued(response.invoice, back); return; }
          previewInvoice(response.invoice, payload, async () => {
            try {
              const [currentOrders, currentConfig] = await Promise.all([api("GET", root + "/orders?q=" + encodeURIComponent(row.id)), api("GET", root + "/invoice-settings")]);
              const currentOrder = currentOrders.orders.find(order => order.id === row.id);
              if (!currentOrder) throw new Error("The order is no longer available. Reload the order list.");
              if (!currentConfig.ready) { openSettings(() => openOrder(currentOrder, back)); return; }
              invoiceForm(currentOrder, currentConfig, back, draft);
            } catch (problem) { toast(problem.message); back(); }
          }, back);
        }); return;
      }
      if (action === "wi-line-rate" || action === "wi-delivery-rate") {
        const draft = captureInvoice(current, state), index = Number(element.dataset.index);
        const selected = action === "wi-line-rate" ? draft.lineVatRateIds[index] : draft.deliveryVatRateId;
        choose("VAT rate", config.settings.vatRates.map((rate) => ({ id: rate.id, label: rate.label + " · " + percent(rate.basisPoints) })), selected, (id) => { if (action === "wi-line-rate") draft.lineVatRateIds[index] = id; else draft.deliveryVatRateId = id; invoiceForm(row, config, back, draft); }, () => invoiceForm(row, config, back, draft));
      }
    }, back);
    if (state.scrollTop) form.querySelector(".wi-body").scrollTop = state.scrollTop;
  }
  function previewInvoice(invoice, payload, edit, back) {
    let uncertain = pendingReviews.has(invoice.orderId);
    show(html`<form id="wiPreviewForm" class="wi-sheet wi-wide ph-billing-sheet ph-invoice-preview">${title("Invoice preview", uncertain ? "Submission awaiting confirmation" : "Draft · no invoice number has been issued")}<div class="wi-body"><div class="wi-draft-banner"><strong>${uncertain ? "Invoice confirmation pending" : "Draft invoice"}</strong><span>${uncertain ? "Check or retry the same reviewed invoice to recover its result." : "Check the billing details, VAT and payment terms before issuing."}</span></div><div class="ph-invoice-paper">${documentHeading(invoice)}${details(invoice)}</div><p class="hint">Issuing allocates a permanent invoice number. The issued financial details cannot be edited or deleted.</p></div><footer class="wi-foot"><p class="err" id="wiError" role="alert"></p><div class="row"><button class="btn soft" type="button" data-sheet="wi-back">${uncertain ? "Close review" : "Edit draft"}</button><button class="btn" id="wiIssueInvoice" type="submit">${uncertain ? "Check / retry same invoice" : "Issue VAT invoice"}</button></div></footer></form>`, async (action, element, form) => {
      if (action !== "submit") return;
      await busy(form, async () => {
        if (uncertain) { const existing = await api("GET", root + `/orders/${invoice.orderId}/invoice`); if (existing.invoice) { showIssued(existing.invoice, back, invoice.orderId); pendingReviews.delete(invoice.orderId); return; } }
        uncertain = true; pendingReviews.set(invoice.orderId, { invoice, payload, edit });
        try { const issued = await api("POST", root + `/orders/${invoice.orderId}/invoice`, payload); showIssued(issued.invoice, back, invoice.orderId); pendingReviews.delete(invoice.orderId); toast("VAT invoice issued."); }
        catch (problem) {
          try { const found = await api("GET", root + `/orders/${invoice.orderId}/invoice`); if (found.invoice) { showIssued(found.invoice, back, invoice.orderId); pendingReviews.delete(invoice.orderId); toast("The issued invoice was recovered."); return; } } catch {}
          if (problem.status >= 400 && problem.status < 500 && problem.status !== 401) { uncertain = false; pendingReviews.delete(invoice.orderId); form.querySelector(".wi-foot [data-sheet=wi-back]").textContent = "Edit draft"; throw new Error(problem.message + " Return to the draft to review the details again."); }
          const error = new Error(problem.message + " Check the saved invoice or retry this same review before changing the draft.");
          const button = form.querySelector("#wiIssueInvoice"); if (button) button.textContent = "Check / retry same invoice";
          form.querySelector(".wi-head p").textContent = "Submission awaiting confirmation";
          form.querySelector(".wi-draft-banner strong").textContent = "Invoice confirmation pending";
          form.querySelector(".wi-draft-banner span").textContent = "Check or retry the same reviewed invoice to recover its result.";
          form.querySelector(".wi-foot [data-sheet=wi-back]").textContent = "Close review";
          throw error;
        }
      });
    }, () => { if (uncertain) { back(); return; } edit(); });
  }
  function linkedBalance(invoice) {
    const { payment, accounting } = invoice;
    const updatedTotal = Number.isSafeInteger(payment.totalPence) && payment.totalPence !== invoice.totals.grossPence;
    return html`<section class="wi-linked-balance wi-section" aria-label="QuickBooks balance"><div class="wi-section-heading">
      <div><h3>QuickBooks balance</h3><strong class="wi-current-amount num">${balanceText(payment)}</strong></div>
      <button class="btn soft sm" type="button" data-sheet="wi-refresh-balance">Refresh balance</button></div>
      ${updatedTotal ? html`<p class="hint">QuickBooks total ${money(payment.totalPence)}</p>` : ""}
      ${payment.outstandingPence > 0 && payment.dueDate ? html`<p class="hint">Due in QuickBooks ${date(payment.dueDate)}</p>` : ""}
      ${accounting?.invoiceIssue ? html`<p class="hint">${accounting.invoiceIssue}</p>` : ""}
      ${accounting?.reason ? html`<p class="hint">${accounting.reason}</p>` : payment.status === "review" ? html`<p class="hint">Waiting for a verified QuickBooks balance.</p>` : ""}
      <p class="hint" data-balance-feedback role="status">${payment.checkedAt ? "Last checked " + checked(payment.checkedAt) : ""}</p>
      <div class="wi-workflow-actions">
        ${workflows.billingIssue(accounting?.invoiceIssue) ? html`<button class="btn soft sm" type="button" data-sheet="wi-billing-review">Review billing address</button>` : ""}
        <button class="btn soft sm" type="button" data-sheet="wi-reminders">Payment reminders</button>
      </div>
    </section>`;
  }
  async function refreshLinkedBalance(form, invoice, reopen) {
    const control = '[data-sheet="wi-refresh-balance"]';
    const button = form.querySelector(control);
    const feedback = form.querySelector('[data-balance-feedback]');
    if (button.getAttribute("aria-disabled") === "true") return;
    button.setAttribute("aria-disabled", "true");
    feedback.textContent = "Checking QuickBooks…";
    const stillOpen = () => form.isConnected && !$("#scrim").hidden;
    try {
      await api("POST", root + "/quickbooks/exports/" + invoice.accounting.exportId + "/refresh?environment=production", {});
      if (!stillOpen()) return;
      const updated = await api("GET", root + "/invoices/" + invoice.id);
      if (!stillOpen()) return;
      if (form.dataset.wiBusy) { feedback.textContent = "Balance refreshed. Reopen the invoice to see the latest status."; return; }
      const scroll = form.querySelector(".wi-body").scrollTop;
      const focused = document.activeElement === button;
      const refreshed = reopen(updated.invoice);
      refreshed.querySelector(".wi-body").scrollTop = scroll;
      if (focused) refreshed.querySelector(control)?.focus({ preventScroll: true });
    } catch (error) {
      if (stillOpen()) feedback.textContent = error.message;
    } finally { button.removeAttribute("aria-disabled"); }
  }
  function showIssued(invoice, back = () => { closeSheet(); reload(); }, expectedOrderId = null, checkOnOpen = true, returnToRegister = false) {
    const coversOrder = !expectedOrderId || invoice?.orderId === expectedOrderId || invoice?.orderIds?.includes(expectedOrderId);
    if (!invoice || !coversOrder || !Number.isSafeInteger(invoice.id) || invoice.id < 1 || typeof invoice.number !== "string" || !invoice.number || !Array.isArray(invoice.lines) || !invoice.lines.length || !invoice.billTo || !invoice.payment || !invoice.totals || ["netPence", "vatPence", "grossPence"].some(key => !Number.isSafeInteger(invoice.totals[key]) || invoice.totals[key] < 0)) throw new Error("The invoice response was incomplete. Check the saved invoice before changing this review.");
    const managed = invoice.payment.source === "quickbooks" && Number.isSafeInteger(invoice.accounting?.exportId);
    const reopen = (fresh) => showIssued(fresh, back, expectedOrderId, false, returnToRegister);
    const refreshInvoice = async () => { const fresh = await api("GET", invoicePath(invoice.id) + (returnToRegister ? scopedParams() : "")); reopen(fresh.invoice); };
    const exception = invoice.billingException;
    const accountAction = invoice.customerId ? html`<button class="btn soft sm" type="button" data-sheet="wi-billing-account">Billing account</button>` : "";
    const panel = show(html`<div id="wiIssuedInvoice" class="wi-sheet wi-wide ph-billing-sheet ph-invoice-document w-sensitive ${returnToRegister ? "wi-register-document" : ""}">${title(ui.privateValue(invoice.number), invoice.billTo.name, returnToRegister)}<div class="wi-body"><div class="wi-issued-heading wi-document-toolbar">
      <div class="wi-issued-status">${status(invoice)}</div><div class="wi-document-actions">
        ${invoiceDownload(invoice, returnToRegister ? scopedParams() : "", true)}
        <button class="btn soft" type="button" data-sheet="wi-documents">${svg("doc")}PDFs &amp; history</button>
        <button class="btn soft" type="button" data-sheet="wi-quickbooks">${svg("db")}Open QuickBooks</button>
      </div></div>
      ${workflows.cancellationNotice(invoice.cancellationReview)}
      ${managed ? linkedBalance(invoice) : ""}
      ${exception && !managed ? html`<section class="wi-linked-balance wi-section"><div class="wi-section-heading"><h3>Billing address needs review</h3><span class="pill warn">Export held</span></div><p>${exception.reason}</p><button class="btn soft" type="button" data-sheet="wi-billing-review">Review billing address</button></section>` : ""}
      ${managed ? "" : html`<section class="wi-section wi-linked-balance" aria-label="Payment record">
        <div class="wi-section-heading"><div><h3>Payment record</h3><strong class="wi-current-amount num">${invoice.payment.paid && invoice.payment.paidDate ? "Paid on " + date(invoice.payment.paidDate) : balanceText(invoice.payment)}</strong></div>
        <button class="btn soft sm" type="button" data-sheet="wi-payment">${invoice.payment.paid ? "Correct payment record" : "Record payment received"}</button></div>
        ${invoice.payment.reference ? html`<p class="hint">Reference ${invoice.payment.reference}</p>` : ""}
      </section>`}
      <div class="ph-invoice-paper">${documentHeading(invoice)}${details(invoice, accountAction)}</div>
      ${invoice.billingHistory?.length ? workflows.billingActivity(invoice.billingHistory) : ""}
      </div>${footer(null, "Done")}</div>`, async (action, element, current) => {
      if (action === "wi-payment" && !managed) paymentForm(invoice, reopen);
      if (action === "wi-documents") await openDocuments(invoice.id, { number: invoice.number, customer: invoice.customerId, business: invoice.billTo.name }, returnToRegister ? scope : {}, () => reopen(invoice));
      if (action === "wi-quickbooks") await busy(current, () => quickbooks.openInvoice(invoice, refreshInvoice));
      if (action === "wi-billing-account") await busy(current, () => workspace.openAccount(invoice.customerId, refreshInvoice, () => current.isConnected));
      if (action === "wi-billing-review") await busy(current, () => workflows.openBilling(managed ? invoice.accounting.exportId : exception.exportId, managed ? "production" : exception.environment, refreshInvoice));
      if (action === "wi-reminders" && managed) await busy(current, () => workflows.openReminders(invoice, refreshInvoice));
      if (action === "wi-refresh-balance") await refreshLinkedBalance(current, invoice, reopen);
    }, back);
    if (managed && checkOnOpen && invoice.payment.status === "review") void refreshLinkedBalance(panel, invoice, reopen);
    return panel;
  }
  function paymentForm(invoice, reopen) {
    show(html`<form id="wiPaymentForm" class="wi-sheet wi-choice ph-billing-sheet">${title("Payment record", invoice.number)}<div class="wi-body wi-section"><div class="ph-billing-identity"><h3>${invoice.billTo.name}</h3><p class="hint">${invoice.number} · Manual register</p><strong class="num">${money(invoice.payment.outstandingPence)}</strong></div><label class="wi-check"><input id="wiPaymentPaid" type="checkbox" ${invoice.payment.paid ? raw("checked") : ""}><span>Payment has been received in full</span></label>${field("Payment date", html`<input id="wiPaymentDate" type="date" value="${invoice.payment.paidDate || today()}">`)}${field("Payment reference (optional)", textInput("wiPaymentReference", invoice.payment.reference, 180))}<p class="hint">Save the settlement in the Strangers invoice register.</p></div>${footer("Save payment record", "Keep invoice")}</form>`, async (action, element, form) => {
      if (action !== "submit") return;
      await busy(form, async () => {
        const paid = form.querySelector("#wiPaymentPaid").checked;
        const result = await api("PATCH", root + `/invoices/${invoice.id}/payment`, { ifVersion: invoice.payment.version, paid, ...(paid ? { paidDate: form.querySelector("#wiPaymentDate").value } : {}), reference: form.querySelector("#wiPaymentReference").value.trim() });
        reopen(result.invoice); toast(paid ? "Payment recorded." : "Invoice marked unpaid.");
      });
    }, () => reopen(invoice));
  }
  async function openOrder(row, back = () => { closeSheet(); reload(); }) {
    if (row.preview !== false) { toast("Staff preview orders do not issue VAT invoices."); return; }
    const [existing, config] = await Promise.all([api("GET", root + `/orders/${row.id}/invoice`), api("GET", root + "/invoice-settings")]);
    if (existing.invoice) { showIssued(existing.invoice, back, row.id); pendingReviews.delete(row.id); return; }
    const pending = pendingReviews.get(row.id);
    if (pending) { previewInvoice(pending.invoice, pending.payload, pending.edit, back); return; }
    if (!config.ready) {
      show(html`<div id="wiSetupRequired" class="wi-sheet wi-choice">${title("Set up invoicing first")}<div class="wi-body wi-section"><p>Complete your business details, VAT configuration and numbering before reviewing an invoice.</p><ul>${config.reasons.map((reason) => html`<li>${reason}</li>`)}</ul><button class="btn" type="button" data-sheet="wi-setup">Open invoice settings</button></div>${footer(null, "Back to order")}</div>`, (action) => { if (action === "wi-setup") openSettings(() => openOrder(row, back)); }, back); return;
    }
    invoiceForm({ ...row, billing: existing.billing }, config, back);
  }
  async function openInvoice(id, back, returnToRegister = false, opener) {
    const opened = ++invoiceOpenRequest;
    const route = location.hash, view = workspace.current(), selection = detailRequest;
    const result = await api("GET", invoicePath(id) + (returnToRegister ? scopedParams() : ""));
    if (opened !== invoiceOpenRequest || route !== location.hash || view !== workspace.current()) return;
    if (opener && !opener.isConnected) {
      // A live refresh can replace the register while the document is loading.
      // Only the same visible invoice action can take over as the sheet opener.
      if (!returnToRegister || selection !== detailRequest || !$("#scrim").hidden) return;
      const current = $('#iwRegisterPreview [data-act="wh-invoice-document"]');
      if (current?.dataset.id !== id || !current.getClientRects().length) return;
      current.focus({ preventScroll: true });
    }
    return showIssued({ ...result.invoice, incomingReceipt: result.evidence?.incomingReceipt }, back, null, true, returnToRegister);
  }
  async function openBillingReview(id) {
    const { invoice } = await api("GET", root + "/invoices/" + encodeURIComponent(id));
    const exception = invoice.billingException;
    const linked = workflows.billingIssue(invoice.accounting?.invoiceIssue) && invoice.accounting?.exportId;
    if (linked || exception) {
      await workflows.openBilling(linked || exception.exportId, linked ? "production" : exception.environment, () => openInvoice(id));
    } else showIssued(invoice);
  }
  async function openReminder(id) {
    const path = root + "/invoices/" + encodeURIComponent(id);
    const { invoice } = await api("GET", path);
    return workflows.openReminders(invoice, async () => { await openInvoice(id); });
  }
  return {
    view, settingsView, invoiceSettingsView, openOrder, openSettings, search, setFilter, selectRoute, afterRoute, openBillingAccount: workspace.openAccount,
    mountReceiptCoverage: receipts.mountCoverage,
    mountBillingAccountDetails: workspace.mountAccountDetails,
    navigation: workspace.nav,
    billingAccounts: workspace.accountsView, accountPaymentSummary: workspace.accountPaymentSummary, reconciliationReports: workspace.reconciliationReports, receiptStatus: workspace.receiptStatus,
    workspaceChange: workspace.change, submitClose: workspace.submitClose, accountsSearch: workspace.searchAccounts,
    state: () => ({ queue, query, listPages, selectedInvoiceId, scope, routeOrder, detailOpen, detailScroll, receipts: receipts.state(), workspace: workspace.state() }),
    restore(saved) {
      if (!saved) return;
      loadingMore?.abort();
      cancelSearch();
      ({ queue, query, listPages, selectedInvoiceId = "", scope = {}, routeOrder = "", detailOpen = false, detailScroll = 0 } = saved);
      workspace.restore(saved.workspace);
      receipts.restore(saved.receipts);
    },
    resetList() { loadingMore?.abort(); workspace.resetToday(); cancelSearch(); queue = "all"; query = selectedInvoiceId = routeOrder = ""; listPages = 1; scope = {}; detailOpen = false; receipts.restore(); },
    clear() { loadingMore?.abort(); generation++; detailRequest++; invoiceOpenRequest++; cancelSearch(); queue = "all"; query = selectedInvoiceId = routeOrder = ""; listPages = 1; scope = {}; detailOpen = false; configCache = null; invoiceRegister = undefined; pendingReviews.clear(); workspace.clear(); receipts.restore(); },
    async act(name, id, trigger) {
      if (name === "wh-invoice-documents") {
        const { customer, branch } = trigger.dataset;
        await openDocuments(id, trigger.dataset, branch ? { customer, branch } : scope, closeSheet, trigger);
        return true;
      }
      if (name === "wh-invoice-adjustments") {
        await openAdjustments(id, trigger.dataset.business, closeSheet, trigger);
        return true;
      }
      if (name === "wh-invoice-follow-ups" || name === "wh-invoice-follow-up") {
        trigger?.closest("details")?.removeAttribute("open");
        if (document.documentElement.hasAttribute("data-hide-figures")) { toast("Show figures to review payment follow-ups."); return true; }
        if (id) {
          const invoice = await invoiceDetail(id);
          await workflows.openReminders(invoice, closeSheet, false);
        } else await workflows.openFollowUps(closeSheet);
        return true;
      }
      if (name === "wh-invoice-balances") { openBalances(); return true; }
      if (name === "wh-invoice-queue") { setFilter(id); await reload(); return true; }
      if (name === "wh-invoice-detail-back") { hideDetail(); return true; }
      if (name === "wh-invoice-today-invoice" || name === "wh-invoice-today-order") {
        await workspace.selectToday(name.endsWith("order") ? "order" : "invoice", id, trigger, showDetail);
        return true;
      }
      if (name === "wh-invoice-issue-order") {
        await openOrder(await orderRecord(id), async () => { closeSheet(); await reload(); });
        return true;
      }
      if (name === "wh-invoice-payment-filter" || name === "wh-invoice-payment-review-filter") {
        cancelSearch();
        detailOpen = false;
      }
      if (name.startsWith("wh-invoice-payment-") || name === "wh-invoice-today-payment") {
        return receipts.act(name.slice("wh-invoice-".length), id, trigger, { openDetail: showDetail, closeDetail: hideDetail,
          openAfterSearch: searchRequest ? openReceiptWithSearch : undefined, startToday: (paymentId, row) => workspace.selectToday("payment", paymentId, row, showDetail) });
      }
      if (name === "wh-invoice-quickbooks") { await quickbooks.open(); return true; }
      if (name === "wh-invoice-quickbooks-activity") { await quickbooks.openActivity(); return true; }
      if (name === "wh-invoice-quickbooks-history" || name === "wh-invoice-quickbooks-links") {
        await quickbooks.openCustomerHistory(name.endsWith("-links"));
        return true;
      }
      if (name === "wh-invoice-settings") { await openSettings(); return true; }
      if (name === "wh-invoice-billing-review") {
        const item = autoCache?.items.find((entry) => entry.source === id)?.quickbooks;
        if (item?.billingReview) await workflows.openBilling(item.id, item.environment, async () => { closeSheet(); await reload(); });
        return true;
      }
      if (name === "wh-invoice-correct-number") {
        const item = autoCache?.items.find((entry) => entry.source === id)?.quickbooks;
        if (!item?.numberConflict || item.environment !== "production" || trigger?.disabled) return true;
        if (trigger) { trigger.disabled = true; trigger.setAttribute("aria-busy", "true"); }
        try { await quickbooks.openNumberCorrection(item.environment, item.id, async () => { closeSheet(); await reload(); }); }
        catch (error) { toast(error.message); if (trigger) { trigger.disabled = false; trigger.focus({ preventScroll: true }); } }
        finally { if (trigger) { trigger.disabled = false; trigger.removeAttribute("aria-busy"); } }
        return true;
      }
      if (name === "wh-invoice-customers" && configCache) {
        const on = configCache.settings.customersSeeInvoices !== false;
        await savePreference(async () => {
          try { configCache = await api("PUT", root + "/invoice-settings/customers", { ifVersion: configCache.version, enabled: !on }); toast(on ? "Invoices hidden from customers" : "Invoices shown to customers"); }
          finally { await reload(); }
        });
        return true;
      }
      if (name === "wh-invoice-numbering" && configCache) {
        const on = !!configCache.settings.sharedNumbering;
        const save = () => savePreference(async () => {
          try { configCache = await api("PUT", root + "/invoice-settings/numbering", { ifVersion: configCache.version, shared: !on }); toast(on ? "Using the site’s invoice numbers" : `QuickBooks series enabled. Next invoice ${configCache.nextNumber}.`); }
          finally { await reload(); }
        });
        if (!on) confirmPreference("Use QuickBooks invoice numbers", "New invoices will take the next number in the active QuickBooks company.", "Use QuickBooks numbers", save);
        else await save();
        return true;
      }
      if (name === "wh-invoice-auto") { await autoToggle(id); return true; }
      if (name === "wh-invoice-auto-retry" || name === "wh-invoice-auto-skip") {
        const skip = name.endsWith("skip");
        const save = async () => {
          // Try again (the owner's report, 16 Dec 2026: nothing seemed to happen, so it got clicked again): the retry runs
          // in the background, so the row says "Trying again…" with its buttons off until that run has finished.
          const row = !skip && trigger?.closest(".wi-auto-item");
          if (row) {
            if (row.getAttribute("aria-busy") === "true") return;
            row.setAttribute("aria-busy", "true");
            row.querySelectorAll("button").forEach((button) => { button.disabled = true; });
            trigger.classList.add("wi-trying"); trigger.textContent = "Trying again…";
            const state = row.querySelector(".wi-auto-state"); if (state) state.textContent = "Trying again…";
          }
          try {
            autoCache = await api("POST", root + "/auto-invoicing/" + id + (skip ? "/skip" : "/retry"), {});
            if (skip) toast("Left to do by hand");
            else toast(await settleRetry(id, autoCache));
          }
          finally { await reload(); }
        };
        if (skip) confirmPreference("Leave this invoice to do by hand", "This removes the item from automatic processing. You can handle it from the order or the issued invoice.", "Do by hand", save);
        else await save();
        return true;
      }
      if (name === "wh-invoice-document" || name === "wh-invoice-open" && !trigger?.closest("[data-invoice-list]")) {
        await openInvoice(id, () => { closeSheet(); trigger?.focus({ preventScroll: true }); }, !!trigger?.closest("#iwRegisterPreview"), trigger);
        return true;
      }
      if (name === "wh-invoice-open") {
        const request = ++detailRequest, preview = $("#iwRegisterPreview"), register = invoiceRegister;
        if (!preview || !register) return true;
        const started = generation, route = location.hash, path = listUrl(queue);
        const active = () => request === detailRequest && started === generation && preview.isConnected && register === invoiceRegister &&
          location.hash === route && listUrl(queue) === path;
        const replaceDetail = content => {
          const focused = preview.contains(document.activeElement);
          const backFocused = focused && document.activeElement.matches(".ph-back");
          put(preview, content);
          if (detailOpen && focused) {
            if (backFocused) preview.querySelector(".ph-back")?.focus({ preventScroll: true });
            else showDetail(trigger);
          }
        };
        const row = register.invoices.find(invoice => String(invoice.id) === id);
        selectedInvoiceId = id; routeOrder = "";
        register.incomingReceipt = undefined;
        put(preview, ui.detail({
          title: row?.billTo.name || "Invoice",
          subtitle: row ? `${row.number} · ${date(row.invoiceDate)}` : "",
          back: "Back to invoices",
          body: ui.note("Loading invoice details…"),
        }));
        showDetail(trigger);
        preview.setAttribute("aria-busy", "true");
        try {
          const invoice = await invoiceDetail(id);
          if (active()) {
            register.incomingReceipt = invoice.incomingReceipt;
            replaceDetail(registerPreview(invoice));
          }
        } catch (error) {
          if (active()) replaceDetail(ui.detail({ title: "Invoice unavailable", back: "Back to invoices", body: ui.note(error.message) }));
        } finally { if (request === detailRequest) preview.removeAttribute("aria-busy"); }
        return true;
      }
      if (name === "wh-invoice-more") { await appendInvoicePage(trigger); return true; }
      return workspace.act(name.slice("wh-invoice-".length), id, trigger);
    },
  };
};
