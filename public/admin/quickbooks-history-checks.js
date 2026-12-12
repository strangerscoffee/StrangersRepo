// Loaded from the Live customer history sheet when an administrator opens its checks.
window.WholesaleQuickBooksHistoryChecks = function ({api, html, raw, svg, show, title, footer, field, busy, money, stamp, day,
  company, state, returnToHistory, chooseBusiness, notice}) {
  const root = "/api/admin/wholesale/quickbooks/history";
  const url = (path, params = {}) => root + path + "?" + new URLSearchParams({environment:"production", ...params});
  const count = (n, one, many) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;
  const dateText = t => Number.isFinite(t) && t > 0 ? stamp(t) : "Not yet checked";
  const periodText = span => span?.from && span?.to ? day(span.from) + " to " + day(span.to) : "";
  const entityNames = {Customer:"Customers", Invoice:"Invoices", Payment:"Payments", SalesReceipt:"Sales receipts", CreditMemo:"Credit notes", RefundReceipt:"Refund receipts"};
  const methods = {reviewed:"Confirmed by an admin", legacy:"Previously confirmed", merge:"Verified QuickBooks merge", invoice:"Verified invoice history"};
  const pill = (text, tone = "") => html`<span class="pill ${tone}">${text}</span>`;
  const button = (key, label) => html`<button class="btn soft" type="button" data-sheet="${key}">${label}</button>`;
  const line = (label, value) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`;
  const loading = html`<p class="hint qb-check-loading" role="status" data-check-loading hidden></p>`;
  const sameCompany = row => row && row.realmId === state.realmId && row.connectionVersion === state.connectionVersion;
  let reading;

  function screen(heading, body, handler, back, {submit, backLabel = "Back to history checks", compact = false} = {}) {
    reading?.controller.abort();
    const form = show(html`<form class="wi-sheet qb-history-sheet qb-history-check-sheet ${compact ? "wi-choice" : "wi-wide"}">${title(heading,company)}
      <div class="wi-body">${body}${loading}</div>${footer(submit,backLabel)}</form>`, handler, () => {
      reading?.controller.abort();
      return back();
    });
    form.querySelector(".wi-close")?.setAttribute("aria-label", "Close " + heading.toLowerCase());
    return form;
  }

  async function read(form, request, render, status) {
    if (!form.isConnected || reading?.form === form) return;
    const controller = new AbortController();
    reading = {form,controller};
    const indicator = form.querySelector("[data-check-loading]"), error = form.querySelector("#wiError");
    indicator.hidden = false;
    indicator.textContent = status;
    error.textContent = "";
    try {
      const result = await request(controller.signal);
      if (form.isConnected && !controller.signal.aborted) render(result);
    } catch (problem) {
      if (!form.isConnected || controller.signal.aborted) return;
      if ([401,403,409].includes(problem.status)) { notice(problem.status !== 409); return; }
      error.textContent = problem.message || "Couldn’t load these checks. Try again shortly.";
    } finally {
      if (reading?.controller === controller) reading = null;
      indicator.hidden = true;
    }
  }

  function signedDelivery(value, withLabel = false) {
    if (value === undefined) return "Notification time unavailable";
    if (!value) return withLabel ? "No signed notification observed" : "None observed";
    return (withLabel ? "Last signed notification " : "") + dateText(value);
  }

  function waitTime(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "";
    const minutes = Math.floor(ms / 60000);
    if (!minutes) return "less than a minute";
    if (minutes < 60) return count(minutes,"minute","minutes");
    const hours = Math.floor(minutes / 60);
    return hours < 48 ? count(hours,"hour","hours") : count(Math.floor(hours / 24),"day","days");
  }

  function feedBadge(feed, enabled, rows) {
    if (!enabled) return pill("Paused");
    if (!feed) return pill("Unavailable");
    if (rows.some(row => row.overdue)) return pill("Catch-up overdue","warn");
    if (rows.some(row => row.pendingOverdue)) return pill("Updates delayed","warn");
    if (feed.waitingForCapture) return pill("Full check needed","warn");
    if (feed.retryAt || rows.some(row => row.retryAt)) return pill("Retry scheduled","warn");
    if (rows.some(row => row.catchupStatus === "retry_due")) return pill("Catch-up retry due","warn");
    if (feed.pending) return pill("Updates queued");
    if (rows.length && rows.every(row => row.catchupStatus === "current")) return pill("Catch-up current","ok");
    return pill("Awaiting catch-up");
  }

  function feedPanel(feed, enabled) {
    const queued = feed?.pending || 0, rows = feed?.checkpoints || [];
    const overdue = rows.filter(row => row.overdue);
    const states = {paused:"Paused", capture:"Waiting for a complete history check", backoff:"Waiting to retry", retry_due:"Retry due",
      overdue:"Catch-up overdue", current:"Catch-up current", waiting:"First catch-up pending"};
    return html`<section class="wi-section wi-form-section qb-history-panel" aria-labelledby="qbChangeTitle">
      <div class="wi-section-heading"><h3 id="qbChangeTitle">QuickBooks updates</h3>${feedBadge(feed,enabled,rows)}</div>
      ${!enabled ? html`<p class="hint">Automatic history is off.</p>` : ""}
      ${feed ? html`<dl class="qb-history-outcomes">
        ${line("Last signed notification",signedDelivery(feed.lastSignedReceivedAt))}
        ${queued ? line("Waiting to process",count(queued,"update","updates")) : ""}
        ${queued && waitTime(feed.oldestPendingAgeMs) ? line("Oldest update waiting",waitTime(feed.oldestPendingAgeMs)) : ""}
        ${enabled && feed.retryAt ? line("Next provider retry",dateText(feed.retryAt)) : ""}
      </dl>
      ${enabled && overdue.length ? html`<p class="hint">${count(overdue.length,"record type has","record types have")} gone 36 hours without current catch-up coverage.</p>` : ""}
      ${enabled && feed.waitingForCapture ? html`<p class="hint">A complete history check is needed to cover changes since the last checkpoint.</p>` : ""}
      ${rows.length ? html`<details class="qb-history-reasons" data-check-details="catchup"><summary>Daily catch-up checks</summary>
        <p class="hint">Daily checks read QuickBooks directly, including record types with no signed notifications.</p>
        <ul class="qb-check-list">${rows.map(check => html`<li>
          <strong>${entityNames[check.entity] || check.entity}</strong>
          <span>${states[check.catchupStatus] || (check.awaitingCapture ? states.capture : check.checkedThrough ? "Coverage recorded" : states.waiting)}</span>
          <small>${signedDelivery(check.lastSignedReceivedAt,true)}</small>
          ${check.overdue && check.catchupStatus !== "overdue" ? html`<small>Catch-up coverage is overdue</small>` : ""}
          ${check.lastCatchupAt && Math.floor(check.lastCatchupAt/60000) !== Math.floor(check.lastCatchupThrough/60000) ? html`<small>Last successful check ${dateText(check.lastCatchupAt)}</small>` : ""}
          ${check.lastCatchupThrough ? html`<small>Catch-up covers changes through ${dateText(check.lastCatchupThrough)}</small>` : ""}
          ${check.checkedThrough > (check.lastCatchupThrough || 0) ? html`<small>Verified coverage through ${dateText(check.checkedThrough)}</small>` : ""}
          ${check.pending ? html`<small>${count(check.pending,"update waiting","updates waiting")}${waitTime(check.oldestPendingAgeMs) ? " · oldest " + waitTime(check.oldestPendingAgeMs) : ""}</small>` : ""}
          ${check.pendingCapture && !check.awaitingCapture ? html`<small>Updates await the full history check</small>` : ""}
          ${check.retryAt ? html`<small>Catch-up retry due ${dateText(check.retryAt)}</small>` : ""}
          ${check.pendingRetryAt ? html`<small>Queued update retry due ${dateText(check.pendingRetryAt)}</small>` : ""}
        </li>`)}</ul></details>` : ""}` :
        html`<p class="hint">Update history is unavailable.</p>`}
    </section>`;
  }

  function shadowPanel(shadow) {
    if (!shadow) return html`<p class="hint">The first private comparison is pending.</p>`;
    const names = {waiting:"First comparison pending", checking:"Comparison in progress", observing:"Observing a full reporting month",
      difference:shadow.different ? "Differences under review" : "Awaiting the next complete comparison", verified:"Reporting month verified"};
    return html`<div class="wi-section">
      <p class="qb-history-period">${names[shadow.phase] || "Verification pending"}</p>
      <p class="hint">Published customer history comes from complete snapshots. In the background, incoming updates are compared with those snapshots.</p>
      ${Number.isSafeInteger(shadow.mergeCases) && shadow.mergeCases > 0 ? html`<p class="hint">
        <strong>${count(shadow.mergeCases,"QuickBooks customer merge is","QuickBooks customer merges are")} awaiting ownership verification.</strong>
        ${Number.isSafeInteger(shadow.mergeDocuments) && shadow.mergeDocuments > 0 ? count(shadow.mergeDocuments,"known sales document stays private.","known sales documents stay private.") : "Earlier sales with uncertain ownership stay private."}</p>` : ""}
      <dl class="qb-history-outcomes">
        ${line("First complete snapshot",dateText(shadow.baselineAt))}
        ${line("Latest snapshot compared",dateText(shadow.checkedAt))}
        ${shadow.checkedAt ? line("Records compared", Number(shadow.checked || 0).toLocaleString("en-GB")) : ""}
        ${shadow.different ? line("Records with differences",shadow.different.toLocaleString("en-GB")) : ""}
        ${shadow.deferred ? line("Awaiting a newer snapshot",shadow.deferred.toLocaleString("en-GB")) : ""}
        ${shadow.pending ? line("Unverified changes",shadow.pending.toLocaleString("en-GB")) : ""}
        ${shadow.cleanFrom ? line("Clean coverage since",dateText(shadow.cleanFrom)) : ""}
        ${shadow.eligibleAt && shadow.phase !== "verified" ? line("Earliest full-month verification",dateText(shadow.eligibleAt)) : ""}
      </dl></div>`;
  }

  function comparison(titleText, comparison, sales) {
    if (!comparison) return html`<section class="qb-comparison"><h4>${titleText}</h4><p class="hint">Comparison pending.</p></section>`;
    const balanced = comparison.status === "balanced", difference = comparison.status === "difference";
    const hasAmounts = (balanced || difference) && [comparison.providerPence,comparison.comparedPence,comparison.excludedPence,comparison.differencePence].every(Number.isSafeInteger);
    const absolute = comparison.absoluteDifferencePence;
    const control = !sales && comparison.providerControl;
    const controlAmounts = control && [control.comparedPence,control.differencePence,control.absoluteDifferencePence].every(Number.isSafeInteger);
    return html`<section class="qb-comparison">
      <div class="wi-section-heading"><h4>${titleText}</h4>${hasAmounts ? balanced ? pill("Balanced","ok") : pill("Difference","warn") : pill("Incomplete","warn")}</div>
      ${hasAmounts && difference && Number.isSafeInteger(absolute) && absolute > 0 ? html`<p class="qb-check-amount">${money(absolute)} <span>in customer differences</span></p>` : ""}
      ${comparison.explanation ? html`<p class="hint">${comparison.explanation}</p>` : ""}
      ${hasAmounts ? html`<details class="qb-history-reasons" data-check-details="${sales ? "sales" : "balances"}"><summary>View amounts</summary>
        <dl class="qb-history-outcomes">
          ${line(sales ? "QuickBooks sales" : "QuickBooks closing balance",money(comparison.providerPence))}
          ${line(sales ? "Included wholesale sales" : "Verified wholesale balances",money(comparison.comparedPence))}
          ${line(sales ? "Explained exclusions" : "Other customer balances",money(comparison.excludedPence))}
          ${line("Net difference",money(comparison.differencePence))}
        </dl></details>` : comparison.unknownDocuments > 0 ? html`<p class="hint">${count(comparison.unknownDocuments,"document needs","documents need")} verification.</p>` : ""}
      ${controlAmounts ? html`<details class="qb-history-reasons" data-check-details="ar-control"><summary>QuickBooks balance check</summary>
        <p class="hint">${control.status === "balanced" ? "Customer Balance and A/R Ageing agree for the period." :
          "QuickBooks reports show different closing balances for " + count(control.differenceCustomers,"customer","customers") + "."}</p>
        <dl class="qb-history-outcomes">${Number.isSafeInteger(comparison.providerPence) ? line("Customer Balance total",money(comparison.providerPence)) : ""}
          ${line("A/R Ageing total",money(control.comparedPence))}
          ${line("Net difference between reports",money(control.differencePence))}
          ${control.status === "difference" ? line("Customer differences",money(control.absoluteDifferencePence)) : ""}</dl>
      </details>` : ""}
    </section>`;
  }

  function reportPanel(report,enabled,requestedMonth) {
    const dates = report?.period;
    const saved = dates?.from?.slice(0,7) || "";
    const months = (report?.availablePeriods || []).filter(month => /^\d{4}-(?:0[1-9]|1[0-2])$/.test(month));
    const showMonths = months.length > 1 || (months.length === 1 && (months[0] !== saved || requestedMonth));
    const progress = {waiting:enabled ? "Awaiting comparison" : "Paused",checking:"Checking reports",retrying:"Retry scheduled",rechecking:"Rechecking"};
    const stale = report?.state === "rechecking", affected = report?.recheckingPeriods || [];
    const amounts = report && (report.sales || report.receivables) ? html`<div class="qb-comparisons">
      ${comparison("Accrual sales · excluding VAT",report.sales,true)}
      ${comparison("Receivables at month end",report.receivables,false)}</div>` : null;
    return html`<section class="wi-section wi-form-section qb-history-panel qb-monthly" aria-labelledby="qbMonthlyTitle">
      <div class="wi-section-heading"><h3 id="qbMonthlyTitle">Monthly comparison</h3>
        ${report && progress[report.state] ? pill(progress[report.state],report.state === "retrying" || stale ? "warn" : "") : ""}</div>
      ${showMonths ? field("Reporting month", html`<select class="wi-picker" id="qbHistoryReportMonth">
        ${!months.includes(saved) ? html`<option value="${saved}" selected>${saved ? "Current comparison" : "Latest check"}</option>` :
          requestedMonth ? html`<option value="">Latest check</option>` : ""}
        ${months.map(month => html`<option value="${month}" ${saved === month ? raw("selected") : ""}>${new Intl.DateTimeFormat("en-GB",{month:"long",year:"numeric",timeZone:"UTC"}).format(new Date(month + "-01T12:00:00Z"))}${affected.includes(month) ? " · Rechecking" : ""}</option>`)}</select>`) : ""}
      ${dates ? html`<p class="qb-history-period">${periodText(dates)}</p>` : ""}
      ${affected.length && !stale && showMonths ? html`<p class="hint">${count(affected.length,"month is being rechecked","months are being rechecked")}.</p>` : ""}
      ${report?.checkedAt && !stale ? html`<p class="hint">Compared ${dateText(report.checkedAt)} · GBP</p>` : ""}
      ${report?.message && (report.state !== "ready" || !report.checkedAt) ? html`<p class="hint">${report.message}</p>` : ""}
      ${stale && report.changedAt ? html`<p class="hint">Recheck pending since ${dateText(report.changedAt)}.</p>` : ""}
      ${report?.retryAt ? html`<p class="hint">Next retry ${dateText(report.retryAt)}.</p>` : ""}
      ${amounts ? (stale ? html`<details class="qb-history-reasons" data-check-details="previous-comparison">
        <summary>Previous comparison · ${dateText(report.checkedAt)}</summary>${amounts}</details>` : amounts) :
        html`<p class="hint">Monthly checks compare sales and closing balances with QuickBooks. Results appear after a closed month is checked.</p>`}
      ${report?.differences?.length ? html`<details class="qb-history-reasons" data-check-details="differences"><summary>${stale ? "Previous customer differences" : "Customer differences"}</summary>
        ${report.differenceCount > report.differences.length ? html`<p class="hint">Showing the ${report.differences.length} largest of ${count(report.differenceCount,"customer difference","customer differences")}.</p>` : ""}
        <ul class="qb-check-list">${report.differences.filter(item => Number.isSafeInteger(item.differencePence)).map(item => html`<li><strong>QuickBooks customer #${item.customerRef}</strong>
          <span>${({sales:"Sales",receivables:"Receivables",receivablesControl:"QuickBooks balance check"})[item.metric] || "Difference"} · ${money(item.differencePence)}</span></li>`)}</ul></details>` : ""}
    </section>`;
  }

  function checks(data, {focus, scroll = 0, details = [], requestedMonth = ""} = {}) {
    const links = data?.aliases?.total;
    const content = data ? html`${reportPanel(data.reports,data.automationEnabled,requestedMonth)}
      <div class="wi-settings-grid qb-history-main">${feedPanel(data.feed,data.automationEnabled)}
        <section class="wi-section wi-form-section qb-history-panel" aria-labelledby="qbAliasTitle"><h3 id="qbAliasTitle">Historical customer links</h3>
          <p class="hint">Verified invoices or customer merges can identify a business’s earlier QuickBooks IDs. Automatic links require proof of ownership, a full month of checks and reconciled sales and receivables.</p>
          ${Number.isSafeInteger(links) ? html`<p class="qb-history-period">${count(links,"verified link","verified links")}</p>` : ""}
          ${button("qh-aliases","Manage historical links")}</section></div>
      <details class="wi-form-section qb-history-panel qb-history-reasons" data-check-details="verification"><summary>Private verification</summary>${shadowPanel(data.shadow)}</details>` : "";
    const form = screen("History checks", html`${content}${button("qh-check-refresh",data ? "Refresh checks" : "Load checks")}`,
      async (action, element) => {
        if (action === "qh-check-refresh") await getChecks(form,requestedMonth,action);
        if (action === "qh-aliases") openAliases();
      }, returnToHistory, {backLabel:"Back to history"});
    details.forEach(key => { const item = form.querySelector(`[data-check-details="${key}"]`); if (item) item.open = true; });
    form.querySelector(".wi-body").scrollTop = scroll;
    const month = form.querySelector("#qbHistoryReportMonth");
    if (month) {
      month.dataset.savedMonth = data.reports.period?.from?.slice(0,7) || month.value;
      month.addEventListener("change", () => getChecks(form,month.value,"month"));
    }
    if (focus === "month") month?.focus({preventScroll:true});
    else if (focus) form.querySelector(`[data-sheet="${focus}"]`)?.focus({preventScroll:true});
    return form;
  }

  async function getChecks(form, period, focus) {
    if (reading?.form === form) return;
    const month = form.querySelector("#qbHistoryReportMonth");
    if (month) month.disabled = true;
    try {
      await read(form, signal => api("GET",url("/reliability",period ? {month:period} : {}),undefined,signal), data => {
        if (!data.connected || !sameCompany(data)) { notice(false); return; }
        checks(data,{focus,requestedMonth:period,scroll:form.querySelector(".wi-body").scrollTop,details:[...form.querySelectorAll("[data-check-details][open]")].map(el => el.dataset.checkDetails)});
      }, "Reading saved history checks…");
    } finally {
      if (month?.isConnected) { month.disabled = false; month.value = month.dataset.savedMonth; }
    }
  }

  function open(focus) { const form = checks(); getChecks(form,undefined,focus); }

  function aliases(page, offset, message, focus) {
    const rows = page?.rows || [];
    const body = html`<p class="hint">These IDs are used for historical sales. Each wholesale business has a separate destination for new invoices.</p>
      ${message ? html`<p class="qb-history-notice" role="status">${message}</p>` : ""}
      ${page ? html`<div class="wi-quick-actions">${button("qh-alias-add","Add historical link")}${button("qh-alias-refresh","Refresh links")}</div>
        ${rows.length ? html`<ul class="group qb-check-list qb-alias-list">${rows.map((row,index) => html`<li>
          <div><strong>${row.business}</strong><span>${row.displayName ? row.displayName + " · " : ""}QuickBooks #${row.quickbooksId}</span>
          <small>${methods[row.source] || "Verified history link"}${row.verifiedAt ? " · " + dateText(row.verifiedAt) : ""}</small></div>
          <button type="button" class="btn soft" data-sheet="qh-alias-review" data-index="${index}" aria-label="Review link for ${row.business}, QuickBooks ${row.quickbooksId}">Review</button>
        </li>`)}</ul>` : html`<p class="hint">No verified historical links on this page.</p>`}
        ${page.previousOffset != null || page.nextOffset != null ? html`<div class="wi-quick-actions" aria-label="Historical link pages">${page.previousOffset != null ? button("qh-alias-prev","Previous page") : ""}${page.nextOffset != null ? button("qh-alias-next","Next page") : ""}</div>` : ""}` : button("qh-alias-refresh","Load links")}`;
    const form = screen("Historical customer links", body, async (action, el) => {
      if (action === "qh-alias-add" && page) aliasEditor(page);
      if (action === "qh-alias-review" && rows[Number(el.dataset.index)]) reviewAlias(page, rows[Number(el.dataset.index)], offset);
      if (action === "qh-alias-refresh" || action === "qh-alias-next" || action === "qh-alias-prev")
        await getAliases(form,action === "qh-alias-next" ? page.nextOffset : action === "qh-alias-prev" ? page.previousOffset : offset);
    }, () => open("qh-aliases"));
    if (focus) form.querySelector('[data-sheet="qh-alias-refresh"]')?.focus({preventScroll:true});
    return form;
  }

  async function getAliases(form, offset = 0, message = "") {
    await read(form,signal => api("GET",url("/aliases",{offset}),undefined,signal), page => {
      if (!sameCompany(page)) { notice(false); return; }
      if (!Number.isSafeInteger(page.linkVersion) || !Number.isSafeInteger(page.mappingVersion) || !Array.isArray(page.rows))
        throw new Error("These links could not be verified. Refresh them before making a change.");
      aliases(page,offset,message,form.contains(document.activeElement) && Boolean(form.querySelector(".qb-alias-list")));
    }, "Reading verified links…");
  }

  function openAliases(message = "") { const form = aliases(null,0,message); getAliases(form,0,message); }

  function changePayload(page, localId, quickbooksId) {
    return {localId,quickbooksId,realmId:page.realmId,connectionVersion:page.connectionVersion,
      ifVersion:page.mappingVersion,linkVersion:page.linkVersion,confirmed:true};
  }

  async function changeLink(form, method, payload) {
    await busy(form,async () => {
      try {
        await api(method,url("/aliases"),payload);
      } catch (error) {
        if (!form.isConnected) return;
        if ([401,403].includes(error.status)) { notice(true); return; }
        if (error.status === 409 || !error.status || error.status >= 500) {
          openAliases(error.status === 409 ? error.message : "The change could not be confirmed. Check the saved links before trying again.");
          return;
        }
        throw error;
      }
      if (!form.isConnected) return;
      openAliases(method === "DELETE" ? "Historical link removed." : "Historical link saved.");
    });
  }

  function reviewAlias(page,row,offset) {
    const account = /^[A-Za-z0-9_-]{1,100}$/.test(row.localId || "")
      ? "#payment-hub/invoices?" + new URLSearchParams({ tool:"account", customer:row.localId, branch:"all" }) : "";
    const form = screen("Review historical link", html`<section class="wi-section">
      <h3>${row.business}</h3><p class="qb-history-live" data-qh-tone="complete"><strong>QuickBooks customer ID verified</strong><span>This link applies to historical accounting documents.</span></p><dl class="qb-history-outcomes">
        ${line("QuickBooks company",company)}
        ${line("Strangers ID",row.localId)}${line("QuickBooks customer",row.displayName || "Name unavailable")}
        ${line("QuickBooks ID",row.quickbooksId)}${line("Evidence",methods[row.source] || "Verified history link")}
        ${row.verifiedAt ? line("Verified",dateText(row.verifiedAt)) : ""}
      </dl>${account ? html`<a class="btn soft sm" href="${account}">Open billing account ${svg("external")}</a>` : ""}
      <p class="hint">Removing this link withholds history associated with this QuickBooks customer ID.</p>
      <label class="wi-check"><input type="checkbox" required><span>Remove this historical customer link.</span></label></section>`,
      async action => { if (action === "submit" && form.querySelector('input[type="checkbox"]').checked)
        await changeLink(form,"DELETE",changePayload(page,row.localId,row.quickbooksId)); },
      () => aliases(page,offset),{submit:"Remove link",backLabel:"Back to links",compact:true});
  }

  function aliasEditor(page, local, remote) {
    const ready = Boolean(local && remote);
    const form = screen("Add historical link",html`<section class="wi-section">
      ${!remote ? html`${field("QuickBooks customer ID",html`<input id="qbAliasId" type="text" inputmode="numeric" autocomplete="off" maxlength="32" pattern="[0-9]{1,32}" required>`)}
        <p class="hint">Use the customer ID on the original QuickBooks transaction.</p>` :
        html`<h3>${remote.displayName}</h3><p class="hint">QuickBooks #${remote.quickbooksId} · ${remote.active ? "Active" : "Inactive"}${remote.child ? " · Sub-customer" : ""}</p>
        ${button("qh-alias-id","Choose another QuickBooks ID")}
        <button type="button" class="wi-picker" data-sheet="qh-alias-business"><span>${local?.name || "Choose a wholesale business"}${local ? html`<small class="hint">Strangers ID ${local.id}</small>` : ""}</span>${svg("chev")}</button>`}
      ${ready ? html`<label class="wi-check"><input type="checkbox" required><span>I have verified this customer’s historical sales belong to ${local.name}.</span></label>` : ""}
      </section>`, async (action, element) => {
        if (action === "qh-alias-id") { aliasEditor(page,local); return; }
        if (action === "qh-alias-business") {
          await busy(form, async () => {
            try { await chooseBusiness(local,choice => aliasEditor(page,choice,remote),() => aliasEditor(page,local,remote)); }
            catch (error) {
              if (form.isConnected && [401,403].includes(error.status)) { notice(true); return; }
              throw error;
            }
          });
        }
        if (action !== "submit") return;
        if (!remote) {
          const number = form.querySelector("#qbAliasId").value.trim();
          if (!/^\d{1,32}$/.test(number)) return;
          const input = form.querySelector("#qbAliasId");
          input.readOnly = true;
          try {
            await read(form,signal => api("GET",url("/alias-customer",{quickbooksId:number}),undefined,signal), customer => {
              if (!sameCompany(customer)) { notice(false); return; }
              if (customer.quickbooksId !== number || !customer.displayName) throw new Error("QuickBooks could not verify this customer ID.");
              aliasEditor(page,local,customer);
            },"Looking up the QuickBooks customer…");
          } finally { if (input.isConnected) input.readOnly = false; }
        } else if (ready && form.querySelector('input[type="checkbox"]').checked) {
          await changeLink(form,"PUT",changePayload(page,local.id,remote.quickbooksId));
        }
      }, () => openAliases(), {submit:ready ? "Save historical link" : remote ? null : "Look up customer",backLabel:"Back to links",compact:true});
  }

  return {open, openLinks: () => openAliases()};
};
