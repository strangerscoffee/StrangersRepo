// QuickBooks receipts use their own company-scoped register and versioned review actions.
window.PaymentHubReceipts = function ({ api, html, raw, svg, put, show, title, footer, field, busy, closeSheet, reload, toast, date, checked, ui, reviewReceiptMatch, openSandboxMappings }) {
  const root = "/api/admin/wholesale/quickbooks/receipts";
  const filters = [["all", "All"], ["reserved", "Reserved"], ["available", "Available"], ["applied", "Applied"], ["review", "In review"]];
  const labels = { reserved: ["Reserved", "acc"], available: ["Available", "ok"], applied: ["Applied", "ok"], review: ["In review", "warn"], void: ["Voided", "bad"], voided: ["Voided", "bad"], deleted: ["Deleted", "bad"] };
  const effects = { cash: "Cash receipt", credit: "Credit application", noncash: "Non-cash allocation", reversal: "Reversal", unknown: "Unclassified transaction" };
  const relatedTypes = { Invoice: "Invoice", CreditMemo: "Credit note", RefundReceipt: "Cash refund", JournalEntry: "Journal entry", Payment: "Payment", Reversal: "Reversal" };
  const amount = (pence, currency = "GBP") => pence == null ? "Unconfirmed" : new Intl.NumberFormat("en-GB", { style: "currency", currency: /^[A-Z]{3}$/.test(currency) ? currency : "GBP" }).format(pence / 100);
  const name = receipt => receipt.accountName || receipt.customerName || "Customer unverified";
  const reference = receipt => receipt.reference || `Payment ${receipt.paymentId}`;
  const currency = (receipt, company) => receipt.currency || company?.currency || "GBP";
  const scoped = company => ({ env: company?.environment, realmId: company?.realmId });
  const registerScope = values => ({ ...scoped(values), accountId: values?.accountId, orderId: values?.orderId, from: values?.from, to: values?.to });
  const availableFilters = new Set(filters.map(([id]) => id));
  let filter = "all", selectedId = "", pages = 1, companyScope = {}, model = null, opening = 0, loadingMore = false;

  function url(suffix = "", params = {}) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
    return root + suffix + (query.size ? `?${query}` : "");
  }
  const resource = (id, suffix = "") => `/${encodeURIComponent(id)}${suffix}`;
  const status = receipt => labels[receipt.status] || ["In review", "warn"];

  function coverage(data, allowSync = true) {
    const { company, sync } = data || {};
    const connected = company?.status === "connected";
    const environment = company?.environment === "sandbox" ? "Sandbox" : "Live";
    return html`<div class="ph-coverage">
      <div><strong>${company?.name || "QuickBooks Online"}${company?.environment ? ` · ${environment}` : ""}</strong>
        <p class="hint">${sync?.coveredFrom && sync?.coveredThrough ? html`Coverage ${date(String(sync.coveredFrom).slice(0, 10))} to ${date(String(sync.coveredThrough).slice(0, 10))} · ` : ""}${sync?.lastSuccessAt ? `Last successful sync ${checked(sync.lastSuccessAt)}` : "No successful receipt sync yet."}</p>
        ${sync?.stale && !sync?.lastError ? html`<p class="hint ph-warning" role="status">Coverage needs refreshing. Receipt evidence stays visible for review.</p>` : ""}
        ${sync?.pending ? html`<p class="hint" role="status">Receipt sync is in progress.</p>` : ""}
        ${sync?.lastError ? html`<p class="hint ph-warning" role="status">QuickBooks receipt sync needs attention. Showing the last confirmed records.</p>` : ""}
      </div>
      ${allowSync && connected ? ui.action("Check for receipts", "payment-sync") : !connected ? html`<a class="btn soft sm" href="#settings/quickbooks">QuickBooks settings</a>` : ""}
    </div>`;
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
    const rendered = ui.row({ name: businessFirst ? name(receipt) : reference(receipt),
      detail: [businessFirst ? reference(receipt) : name(receipt), receipt.transactionDate && date(receipt.transactionDate)].filter(Boolean).join(" · "),
      amount: amount(receipt.totalPence, currency(receipt, company)), status: label, tone, icon: "db",
      action: businessFirst ? "today-payment" : "payment-select", id: receipt.paymentId });
    return rendered;
  }

  function receiptDetail(data, back = "Back to payments") {
    const { receipt, company } = data, ccy = currency(receipt, company);
    const [label, tone] = status(receipt);
    const reservations = receipt.reservations || [];
    const isReserved = entry => entry.status === "reserved";
    const needsCheck = entry => entry.canReconcile && ["review", "uncertain", "reserved"].includes(entry.status);
    const invoiceHref = invoiceId => ui.link("invoices", { invoice: invoiceId });
    const orderHref = orderId => ui.link("today", { order: orderId });
    const allocations = receipt.allocations || [];
    const canReserve = receipt.accountId && receipt.availablePence > 0 && receipt.effect === "cash";
    const reservationAction = entry => entry.canApply && !data.sync?.stale
      ? ui.action("Apply payment", "payment-apply", entry.id, true)
      : needsCheck(entry) ? ui.action("Check QuickBooks", "payment-reconcile", entry.id, true) : "";
    const unknownOwner = !receipt.accountId && receipt.customerId && /^Verify which wholesale business owns/.test(receipt.reason || "");
    const bestAction = canReserve ? ["Reserve for order", "reserve"]
      : receipt.status === "review" && !reservations.some(needsCheck) ? unknownOwner ? ["Review match", "review"]
        : company?.status === "connected" ? ["Check QuickBooks", "refresh-original"] : ["Review evidence", "review"] : null;
    const privateText = ui.privateValue;
    const orderLinks = (ids) => ids.map(id => html`<a href="${orderHref(id)}">${privateText(id)}</a>`);
    const adjustment = entry => html`<details class="ph-related-record"><summary><span>${relatedTypes[entry.type] || "Related transaction"} ${privateText(entry.invoiceNumber || entry.id)}</span>${entry.amountPence !== null && entry.amountPence !== undefined ? privateText(amount(entry.amountPence, ccy)) : ""}</summary>
      <div class="ph-related-evidence">${ui.keyValues([["QuickBooks reference", privateText(entry.id)], ["Transaction type", relatedTypes[entry.type] || entry.type], ...(entry.status ? [["Status", entry.status]] : [])])}${entry.orderIds?.length ? html`<div class="ph-record-links">${orderLinks(entry.orderIds)}</div>` : ""}</div>
    </details>`;
    return ui.detail({ title: reference(receipt), subtitle: name(receipt), status: ui.tag(label, tone), back,
      body: html`${ui.balances([["Received", amount(receipt.totalPence, ccy)], ["Reserved for orders", amount(receipt.reservedPence, ccy)], ["Available credit", amount(receipt.availablePence, ccy)]])}
      ${receipt.reason ? html`<p class="wi-workflow-note ph-warning">${receipt.reason}</p>` : ""}
      ${ui.keyValues([["Company", company?.name || company?.realmId || "Unavailable"], ["Currency", ccy], ["Accounting effect", effects[receipt.effect] || "Unclassified transaction"],
        ["Received", receipt.transactionDate ? date(receipt.transactionDate) : "Unavailable"], ["Recorded customer", privateText(receipt.customerName || receipt.customerId || "Unverified")],
        ...(receipt.accountId ? [["Wholesale account", html`<a href="${ui.accountLink(receipt.accountId)}">${privateText(receipt.accountName || receipt.accountId)}</a>`]] : []),
        ["Unapplied in QuickBooks", privateText(amount(receipt.unappliedPence, ccy))],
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
      ${allocations.length ? html`<section class="ph-related"><h4>QuickBooks allocations</h4>${allocations.map(entry => entry.invoiceId ? html`<div class="ph-related-line"><div>
        <a href="${invoiceHref(entry.invoiceId)}">${privateText(entry.invoiceNumber || `Invoice ${entry.invoiceId}`)}</a>${entry.orderIds?.length ? orderLinks(entry.orderIds) : ""}${entry.reversed ? ui.tag("Reversed", "bad") : ""}
      </div>${entry.amountPence == null ? "" : html`<strong>${privateText(amount(entry.amountPence, ccy))}</strong>`}</div>` : adjustment(entry))}</section>` : ""}`,
      actions: bestAction ? ui.action(bestAction[0], `payment-${bestAction[1]}`, "", true) : "" });
  }

  async function view(read, q, detailOpen) {
    const pageFilter = filter, paymentId = selectedId, token = ++opening;
    const requestFilters = { status: pageFilter === "all" ? "" : pageFilter, q };
    let page;
    try {
      page = await read(url("", { ...companyScope, ...requestFilters }));
      if ((companyScope.env && companyScope.env !== page.company?.environment) || (companyScope.realmId && companyScope.realmId !== page.company?.realmId)) throw new Error("The QuickBooks company changed. Reopen the receipt register.");
      for (let index = 1; index < pages && page.nextCursor; index++) {
        const next = await read(url("", { ...companyScope, ...scoped(page.company), ...requestFilters, cursor: page.nextCursor }));
        page = { ...next, receipts: [...page.receipts, ...next.receipts] };
      }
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
    const summary = page.summary || {};
    const summaryAmount = pence => !page.company?.realmId ? "Unavailable" : !page.sync?.coveredThrough && !pence ? "Pending" : amount(pence, page.company.currency);
    const receivedPence = summary.receivedPence;
    const reservedPence = summary.reservedPence;
    const availablePence = summary.availablePence;
    const empty = page.company?.realmId ? (q || pageFilter !== "all" ? "No matching receipts." : (page.sync?.coveredThrough ? "No receipts in the confirmed sync period." : "No receipts have been confirmed yet. Receipt coverage is pending.")) : "Connect QuickBooks to load the receipt register.";
    return html`${ui.heading("Payments", "QuickBooks receipt register", page.company?.realmId ? ui.action("Export receipts", "payment-export") : "")}
      ${ui.panel("Receipt sync", coverage(page))}
      ${ui.stats([["Confirmed receipts", summaryAmount(receivedPence), page.sync?.coveredThrough ? "Within sync coverage" : "Coverage pending"], ["Reserved", summaryAmount(reservedPence), "Against specific orders"], ["Available credit", summaryAmount(availablePence), "On verified accounts"]])}
      ${ui.register(ui.panel("Payment register", html`${ui.filters(filters, pageFilter, "payment-filter", "Receipt queues")}
        <div class="iw-list">${page.receipts?.length ? page.receipts.map(receipt => row(receipt, page.company)) : ui.note(empty)}</div>
        ${page.nextCursor ? html`<div class="w-more">${ui.action("Load more receipts", "payment-more")}</div>` : ""}`,
        Number.isSafeInteger(page.count) ? ui.tag(ui.countLabel(page.count, "receipt")) : ""),
        detail ? receiptDetail(detail) : detailError ? ui.detail({ title: "Payment receipt", back: "Back to payments", body: ui.note(detailError) }) : ui.panel("Payment receipt", ui.note("Select a receipt to see its details.")), detailOpen)}
      ${receiptSettings(page.company, capabilities, readiness)}`;
  }

  function confirmation(action, id, data, refresh) {
    const { receipt, company } = data;
    const reservation = receipt.reservations?.find(entry => String(entry.id) === id);
    const text = {
      reserve: ["Reserve for order", "Enter the exact order reference or ID. The reservation uses the verified QuickBooks customer and the remaining eligible order amount.", "Reserve payment"],
      release: ["Release reservation", "The reserved amount returns to available credit on this verified account.", "Release reservation"],
      reconcile: ["Check QuickBooks", "Refresh this receipt and check whether QuickBooks applied, changed or voided the reservation.", "Check QuickBooks"],
      "refresh-original": ["Check QuickBooks", "Check the original receipt in the selected QuickBooks company.", "Check QuickBooks"],
      apply: ["Apply existing payment", "Apply the reserved amount from this QuickBooks receipt to the verified invoice covering its order.", "Apply payment"],
      review: ["Review payment match", receipt.reason || "Check the company, customer and exact order reference before recording a match.", ""],
    }[action];
    const back = () => closeSheet();
    const ownerMatch = action === "review" && !receipt.accountId && receipt.customerId && company?.status === "connected";
    const reopen = () => confirmation(action, id, data, refresh);
    const closeAfterMatch = async () => { toast("QuickBooks customer link confirmed."); closeSheet(); await refresh(); };
    show(html`<form class="wi-sheet wi-workflow w-sensitive" id="phReceiptReview">${title(text[0])}
      <div class="wi-body">${ui.keyValues([["Company", company?.name || company?.realmId || "Unavailable"], ["Customer", ui.privateValue(name(receipt))],
        ["Receipt", ui.privateValue(reference(receipt))], ["Amount", ui.privateValue(amount(reservation?.amountPence ?? receipt.unappliedPence, currency(receipt, company)))],
        ...(reservation ? [["Order", ui.privateValue(reservation.orderReference || reservation.orderId)]] : []),
        ...(reservation?.invoiceId ? [["Invoice", ui.privateValue(reservation.invoiceNumber || reservation.invoiceId)]] : [])])}
        <p class="hint">${text[1]}</p>
        ${ownerMatch ? html`<button type="button" class="btn soft sm" data-sheet="ph-review-owner">${company.environment === "production" ? "Confirm customer match" : "Review Sandbox mappings"}</button>`
          : action === "review" ? html`<a class="btn soft sm" href="#settings/quickbooks">QuickBooks settings</a>` : ""}
        ${action === "reconcile" && !data.applyEnabled && reservation?.invoiceId ? html`<p class="hint">Apply the original receipt in QuickBooks, then recheck the allocation here.</p>` : ""}
        ${action === "reserve" ? field("Order reference or ID", html`<input name="orderId" maxlength="80" required autocomplete="off" value="${receipt.reference || ""}">`) : ""}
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
        const result = await api("POST", url(resource(receipt.paymentId, action === "refresh-original" ? "/refresh" : `/${action}`), scoped(company)), payload);
        const outcome = result.status || result.reservation?.status;
        const message = action === "reserve" ? "Payment reserved." : action === "release" ? "Reservation released."
          : outcome === "applied" ? "QuickBooks confirmed the application." : "Receipt checked. Review the current QuickBooks status.";
        toast(message);
        closeSheet();
        await refresh();
      });
    }, back);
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
          ...(!pause ? { proofId: readiness.proofId } : {}),
        });
        toast(pause ? "Live payment application paused for this company." : "Live payment application approved for this company.");
        closeSheet();
        await reload();
      });
    }, back);
  }

  async function act(action, id, trigger, { openDetail, startToday } = {}) {
    if (action === "today-payment") { await startToday(id, trigger); return true; }
    if (!action.startsWith("payment-")) return false;
    if (action === "payment-filter") { filter = availableFilters.has(id) ? id : "all"; selectedId = ""; pages = 1; await reload(); return true; }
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
      if (String(model.detail?.receipt?.paymentId) === id) { openDetail(trigger); return true; }
      const preview = host.querySelector(".ph-register-detail");
      preview.setAttribute("aria-busy", "true");
      try {
        const detail = await api("GET", url(resource(id), scoped(company)));
        if (request !== opening || !host.isConnected) return true;
        model.detail = detail;
        put(preview, receiptDetail(detail));
      } catch (error) {
        if (request !== opening || !host.isConnected) return true;
        model.detail = null;
        put(preview, ui.detail({ title: "Payment receipt", back: "Back to payments", body: ui.note(error.message) }));
      } finally { if (request === opening) preview.removeAttribute("aria-busy"); }
      openDetail(trigger);
      return true;
    }
    if (action === "payment-more" && model?.nextCursor && !loadingMore) {
      loadingMore = true; pages++;
      try { await reload(); } finally { loadingMore = false; }
      return true;
    }
    if (action === "payment-sync" && model?.company?.status === "connected") {
      trigger.disabled = true;
      try {
        await api("POST", url("/sync", scoped(model.company)), {});
        toast("Receipt sync requested.");
        await reload();
      } finally { trigger.disabled = false; }
      return true;
    }
    const operation = action.slice("payment-".length);
    if (["reserve", "release", "reconcile", "apply", "review", "refresh-original"].includes(operation)) {
      if (model?.detail) confirmation(operation, id, model.detail, reload);
      return true;
    }
    return true;
  }

  return { view, review, search, row, coverage, act, receiptDetail,
    async accountData(accountId, orderId) {
      const params = { env: "production", accountId, orderId };
      try { return await api("GET", url("", params)); } catch { return null; }
    },
    exportUrl: (company, values) => company?.realmId ? url("/export.csv", { ...scoped(company), ...values }) : "",
    async get(read, id, company) { return read(url(resource(id), scoped(company))); },
    present(data) { model = { ...data, detail: data }; },
    select(id, nextFilter = "all", scope = {}) { selectedId = id; filter = availableFilters.has(nextFilter) ? nextFilter : "all"; pages = 1; companyScope = registerScope(scope); model = null; opening++; },
    resetSearch() { selectedId = ""; pages = 1; },
    state: () => ({ filter, selectedId, pages, companyScope }),
    restore(saved = {}) { filter = saved.filter || "all"; selectedId = saved.selectedId || ""; pages = saved.pages || 1; companyScope = saved.companyScope || {}; model = null; opening++; },
  };
};
