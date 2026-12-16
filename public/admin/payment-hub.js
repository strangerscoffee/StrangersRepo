// Payment Hub has its own entry. No order queue, packing, labels or printing
// code is needed to open receipts, invoices or reconciliation.
window.AdminPaymentHub = function ({ trade, isActive, navigationPath, onPendingAccounts }) {
  const { featureOptions, field, money, date, hubHref, saveForm, privacyToggle, loadFeature, useInvoices, unavailable } = trade;
  const { api, html, raw, svg, put, closeSheet, reload, toast } = featureOptions;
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
      ${trade.invoices.navigation(view)}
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
    const evidence = trade.invoices?.receiptStatus?.();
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
    const reports = trade.invoices.reconciliationReports(tool === "reports" ? "" : tool, accountingStatus?.available === true, company);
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
      content = trade.tabs ? await trade.tabs.view(read, {customer: params.get("customer"), branch: params.get("branch"), order: params.get("order")}) : unavailable(title);
    } else if (route.view === "reconciliation" && ["reports", "payroll", "sales", "accounting", "quickbooks"].includes(tool)) {
      const toolTitle = {reports:"QuickBooks activity", quickbooks:"Activity log", payroll:"Payroll", sales:"Sales reports", accounting:"QuickBooks accounting"}[tool];
      let body, company;
      if (["reports", "quickbooks"].includes(tool)) ({body, company} = await quickBooksActivity(read));
      else if (tool === "payroll") body = payroll(params);
      else {
        if (!await loadFeature("wh-insights")) return html``;
        if (!refresh && saved?.insights) trade.insights?.restore(saved.insights);
        body = trade.insights ? await trade.insights.view(read, {finance:tool}) : unavailable(toolTitle);
      }
      if (["sales", "payroll"].includes(tool)) {
        title = toolTitle;
        content = body;
      } else content = await reconciliationTools(read, tool, toolTitle, body, company);
    } else if (route.view === "invoices" && tool === "account") {
      title = "Billing account";
      content = html`${await trade.invoices.accountPaymentSummary(read, params.get("customer"), params.get("branch") || "all")}
        <div id="paymentHubAccount" class="admin-crm crm-account-page"></div>`;
    } else if (route.view === "invoices" && tool === "accounts") {
      title = "Billing accounts";
      if (!refresh && saved?.invoice) trade.invoices.restore(saved.invoice);
      content = await trade.invoices.billingAccounts(read);
    } else if (route.view === "invoices" && tool === "policy") {
      const customer = params.get("customer");
      const policy = await billingPolicyView(read, customer);
      content = await trade.invoices.billingAccounts(read, {customer, tool, selection:toolPane("Billing policy", policy, accountTools, "Back to billing accounts")});
    } else if (route.view === "invoices" && tool === "settings") {
      content = await trade.invoices.invoiceSettingsView(read);
    } else if (route.view === "invoices" && tool === "legacy-account") {
      title = "Billing account";
      const id = params.get("customer") || "";
      content = /^[A-Za-z0-9_-]{1,100}$/.test(id)
        ? html`${await trade.invoices.accountPaymentSummary(read, id)}<div class="wi-workflow-actions"><button class="btn soft" type="button" data-act="wh-billing-account" data-id="${id}">Open account statement and schedule</button>
          <a class="btn soft" href="${hubHref("invoices", {tool:"policy",customer:id})}">Edit billing policy</a></div>`
        : html`<p class="hint">Choose a customer account.</p>`;
    } else if (route.view === "invoices" && tool === "account-emails") {
      if (!await loadFeature("wh-customers")) return html``;
      const body = window.SCCustomerImport ? html`<div id="phAccountsEmailImport"></div>` : unavailable("Accounts email import");
      content = await trade.invoices.billingAccounts(read, {tool, selection:toolPane("Accounts email import", body, accountTools, "Back to billing accounts")});
    } else {
      if (!refresh) {
        if (saved?.invoice) trade.invoices.restore(saved.invoice);
        else trade.invoices.selectRoute(route);
      }
      const nav = route.view === "today" ? read(navigationPath).catch(() => null) : null;
      const payments = route.view === "invoices" && params.get("customer") ? trade.invoices.accountPaymentSummary(read, params.get("customer"), params.get("branch") || "all", false) : null;
      const [markup, meta, paymentSummary] = await Promise.all([trade.invoices.view(read), nav, payments]);
      content = markup;
      if (meta && Number.isSafeInteger(meta.pendingAccounts) && meta.pendingAccounts >= 0) {
        onPendingAccounts(meta.pendingAccounts);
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
        ${policy.billing ? html`<fieldset class="ph-billing-address" data-address="${policy.billing.address}" data-postcode="${policy.billing.postcode}"><legend>Billing address</legend>
          ${field("Address", html`<textarea name="billingAddress" id="wBillingAddress" maxlength="500" autocomplete="street-address">${policy.billing.address}</textarea>`)}
          ${field("Postcode", html`<input name="billingPostcode" maxlength="20" autocomplete="postal-code" value="${policy.billing.postcode}">`)}
          <p class="hint">${policy.billing.source === "own" ? "This business’s own billing address." : policy.billing.source === "quickbooks" ? "Confirmed from QuickBooks." : "The main location’s address."} New invoices go to it; deliveries still go to their locations. Clear it to use the main location again.</p></fieldset>` : ""}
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
      const fields = form.elements, shown = form.querySelector(".ph-billing-address");
      // The billing address is sent only when it was changed, so saving the terms never fixes the main location's address in place.
      const address = fields.billingAddress?.value.trim() ?? "", postcode = fields.billingPostcode?.value.trim() ?? "";
      const billing = shown && (address !== shown.dataset.address.trim() || postcode !== shown.dataset.postcode.trim()) ? {billingAddress:{address, postcode}} : {};
      await api("PUT", policyPath(form.dataset.customer), {ifVersion:Number(form.dataset.version),
        paymentTerms:fields.paymentTerms.value, accountsEmail:fields.accountsEmail.value,
        paymentNote:fields.paymentNote.value, noInvoice:fields.noInvoice.checked, hidePrices:fields.hidePrices.checked, ...billing});
      if (form.isConnected) await reload();
      toast("Billing policy saved.");
    });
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
      const current = host.querySelector("#phAccountsEmailImport");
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

  return {
    clear() { accountsEmailVisit = null; },
    paymentHub,
    mountPaymentHubReceiptSync(host) {
      mountAccountsEmails(host);
      const disposeNavigation = mountHubAdminNavigation(host);
      const disposeMast = mountHubSync(host);
      const disposeReceipts = trade.invoices?.mountReceiptCoverage(host);
      const disposeBilling = trade.invoices?.mountBillingAccountDetails?.(host);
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
    paymentHubState: () => ({invoice: trade.invoices?.state(), insights: trade.insights?.state()}),
    afterPaymentHubRoute(route) {
      const params = new URLSearchParams(route.query);
      const tool = params.get("tool");
      if (route.view === "invoices" && tool === "legacy-account" && params.get("from") === "dispatch") {
        const id = params.get("customer") || "";
        if (/^[A-Za-z0-9_-]{1,100}$/.test(id)) return trade.invoices?.openBillingAccount(id, () => { closeSheet(); history.back(); });
      }
      if (!tool) return trade.invoices?.afterRoute?.(route);
    },
  };
};
