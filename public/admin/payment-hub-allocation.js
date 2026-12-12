// Reviewed receipt splits and local evidence holds.
window.PaymentHubAllocation = function ({ api, html, raw, svg, put, busy, toast, ui, url, resource, scoped, amount, currency, reference }) {
  const hidden = () => document.documentElement.hasAttribute("data-hide-figures");
  const post = (data, action, body = {}) => api("POST", url(resource(data.receipt.paymentId, `/${action}`), scoped(data.company)), {
    version: data.receipt.version, ...body,
  });
  const format = (data, pence) => amount(pence, currency(data.receipt, data.company));
  const figure = (data, pence) => ui.privateValue(format(data, pence));
  const selected = box => [...box.querySelectorAll("input[data-split-invoice]:checked")];
  const figures = box => {
    const rows = selected(box);
    const applied = rows.reduce((sum, input) => sum + Number(input.dataset.pence), 0);
    return { applied, remaining: Number(box.dataset.available) - applied, chosen: rows.map(input => Number(input.value)) };
  };

  function update(box) {
    const { applied, remaining, chosen } = figures(box);
    const money = pence => amount(pence, box.dataset.currency);
    box.querySelector("[data-selected] .ph-private-value").textContent = money(applied);
    box.querySelector("[data-remaining] .ph-private-value").textContent = remaining < 0 ? "Over available funds" : money(remaining);
    box.querySelectorAll("input[data-split-invoice]").forEach(input => { input.disabled = hidden(); });
    const preview = box.querySelector("[data-act='wh-invoice-payment-split-preview']");
    preview.disabled = hidden() || !chosen.length || remaining < 0 || preview.hasAttribute("aria-busy");
    const meter = box.querySelector(".ph-split-meter span");
    if (meter) meter.style.width = `${Math.min(100, applied / Number(box.dataset.available) * 100)}%`;
  }
  document.addEventListener("change", event => {
    if (event.target.matches?.("input[data-split-invoice]")) update(event.target.closest("[data-receipt-split]"));
  });
  new MutationObserver(() => {
    document.querySelectorAll("[data-receipt-split]").forEach(update);
    document.querySelectorAll("#phSplitConfirm button[type=submit]").forEach(button => {
      button.disabled = hidden() || button.form.hasAttribute("data-wi-busy");
    });
    document.querySelectorAll("[data-act='wh-invoice-payment-hold-evidence'], [data-act='wh-invoice-payment-restore-review']").forEach(button => {
      button.disabled = hidden() || button.hasAttribute("aria-busy");
    });
  }).observe(document.documentElement, { attributeFilter: ["data-hide-figures"] });

  const suggestionReasons = {
    "reference-unverified": "The receipt reference does not identify a verified invoice for this customer.",
    "duplicate-reference": "The reference identifies more than one invoice record. Check the original invoice numbers.",
    "balance-unverified": "QuickBooks evidence is incomplete for one or more invoice balances.",
    "invoice-held": "An invoice in the match has a reservation or allocation under review.",
    "multiple-matches": "More than one set of open invoices matches these funds. Check the customer's remittance.",
    "no-exact-match": "No set of verified open invoice balances matches these funds.",
    "too-many-invoices": "There are too many invoice records to determine a unique match.",
    "split-underdetermined": "The funds do not cover every referenced invoice. Check how the customer wants to split them.",
    "already-allocated": "Some of this receipt has already been allocated. Check the remittance for the remaining funds.",
  };

  function suggestionPanel(data) {
    const suggestion = data.receipt.allocationSuggestion;
    if (!suggestion) return "";
    if (suggestion.status === "review") return html`<section class="wi-workflow-note ph-split-proof" aria-label="Allocation suggestion">
      <h4>Allocation needs review</h4><p>${suggestionReasons[suggestion.reason]}</p>
    </section>`;
    const byReference = suggestion.method === "reference";
    const checkedAt = new Intl.DateTimeFormat("en-GB", { dateStyle:"medium", timeStyle:"short", timeZone:"Europe/London" })
      .format(Math.min(...suggestion.lines.map(line => line.checkedAt)));
    return html`<section class="ph-related" aria-label="Allocation suggestion">
      <h4>Allocation suggestion</h4>
      <p class="hint">${byReference ? "Exact invoice references for the verified QuickBooks customer."
        : "No invoice reference. These open invoices are the only exact balance match in the checked records."}
        Balances checked ${checkedAt} UK time.</p>
      ${suggestion.lines.map(line => html`<div class="ph-related-line"><div>
        ${data.company.environment === "sandbox" ? html`<span>Invoice ${ui.privateValue(line.number)} · QuickBooks Sandbox</span>`
          : html`<a href="${ui.link("invoices", { invoice:line.invoiceId })}">Invoice ${ui.privateValue(line.number)}</a>`}
        <small class="hint">Open balance ${figure(data, line.outstandingPence)}</small></div>
        <strong>${figure(data, line.applyPence)}</strong>
      </div>`)}
      <div class="ph-related-line"><span>Available credit left</span><strong>${figure(data, suggestion.remainingPence)}</strong></div>
      <p class="hint">${byReference ? "For review only. Check the invoice and customer remittance before using your usual payment workflow."
        : "For review only. This could be a prepayment or relate to another invoice. Confirm the customer’s remittance before applying funds."}</p>
    </section>`;
  }

  function body(data) {
    return html`${suggestionPanel(data)}${splitBody(data)}`;
  }

  function splitBody(data) {
    const { receipt, company } = data;
    if (receipt.splitStatus === "uncertain") return html`<section class="wi-workflow-note ph-split-proof">
      <h4>Checking allocation</h4><p>${receipt.splitReason}</p>${ui.action("Check QuickBooks", "payment-split-recheck", receipt.paymentId)}
    </section>`;
    if (receipt.evidenceHold) return html`<section class="wi-workflow-note ph-split-proof">
      <h4>Waiting for customer evidence</h4><p>Unapplied funds stay on the receipt while ownership is checked.</p>
      <button class="btn soft sm" type="button" data-act="wh-invoice-payment-restore-review" ${hidden() ? raw("disabled") : ""}>Return to review</button>
    </section>`;
    if (receipt.canHoldEvidence) return html`<section class="ph-evidence-hold">
      <button class="btn soft sm" type="button" data-act="wh-invoice-payment-hold-evidence" ${hidden() ? raw("disabled") : ""}>Hold for evidence</button>
    </section>`;
    const options = receipt.splitCandidates || [];
    if (!options.length || !receipt.availablePence || receipt.allocationSuggestion?.reason === "duplicate-reference") return "";
    const ccy = currency(receipt, company);
    const total = options.reduce((sum, option) => sum + option.outstandingPence, 0);
    const remaining = receipt.availablePence - total;
    const date = value => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${value}T12:00:00Z`));
    return html`<section class="ph-split" data-receipt-split data-available="${receipt.availablePence}" data-currency="${ccy}">
      <div class="wi-workflow-note ph-split-proof">
        <h4>${svg("ok")} Customer ID verified</h4>
        <p>${ui.privateValue(`QuickBooks #${receipt.customerId} · ${reference(receipt)}`)}</p>
      </div>
      <fieldset class="ph-split-choices">
        <legend>Suggested split</legend>
        ${options.map(option => html`<label class="ph-split-choice">
          <input type="checkbox" data-split-invoice data-pence="${option.outstandingPence}" value="${option.invoiceId}" checked ${hidden() ? raw("disabled") : ""}>
          <span>Invoice ${ui.privateValue(option.number)}${option.dueDate ? html`<small class="hint">Due ${ui.privateValue(date(option.dueDate))}</small>` : ""}</span>
          <strong>${figure(data, option.outstandingPence)}</strong>
        </label>`)}
      </fieldset>
      <div class="ph-split-balances">
        <div><span>Selected</span><strong data-selected>${figure(data, total)}</strong></div>
        <div class="ph-split-meter" aria-hidden="true"><span style="width:${Math.min(100, total / receipt.availablePence * 100)}%"></span></div>
        <div><span>Left unapplied</span><strong data-remaining>${remaining < 0 ? ui.privateValue("Over available funds") : figure(data, remaining)}</strong></div>
      </div>
      <button class="btn" type="button" data-act="wh-invoice-payment-split-preview" ${remaining < 0 || hidden() ? raw("disabled") : ""}>Preview split ${svg("chev")}</button>
    </section>`;
  }

  function preview(data, result, ids, reload, opener) {
    const record = opener.closest(".ph-record-detail");
    if (!record || record.hidden) return;
    const pane = document.createElement("div");
    record.after(pane);
    put(pane, html`<form id="phSplitConfirm" class="glass group iw-panel ph-record-detail ph-receipt-utility w-sensitive" aria-labelledby="phSplitTitle">
      <div class="ph-backbar ph-receipt-subhead">
        <button type="button" class="btn soft sm ph-back" data-split-edit>${svg("chev")}Back to receipt</button>
        <strong>Allocation preview</strong>
      </div>
      <div class="iw-panel-body">
        <h3 id="phSplitTitle" class="ph-receipt-utility-title" tabindex="-1">Confirm split</h3>
        <p class="hint">${ui.privateValue(`Receipt #${data.receipt.paymentId}`)}</p>
        <section class="ph-related" aria-label="Invoices in this split">
          ${result.invoices.map(entry => html`<div class="ph-related-line"><span>Invoice ${ui.privateValue(entry.number)}</span>
            <strong>${ui.privateValue(`${format(data, entry.outstandingPence)} → ${format(data, 0)} due`)}</strong></div>`)}
        </section>
        ${ui.balances([["Apply now", format(data, result.selectedPence)], ["Left unapplied", format(data, result.unappliedPence)]])}
        ${data.splitEnabled ? "" : html`<p class="wi-workflow-note">Direct splits are off for this QuickBooks company.</p>`}
        <p class="err ph-split-error" id="wiError" role="alert"></p>
        <div class="ph-record-actions">
          ${data.splitEnabled ? html`<button class="btn" type="submit" ${hidden() ? raw("disabled") : ""}>Apply payment</button>` : ""}
          <button class="btn soft" type="button" data-split-edit>Edit split</button>
        </div>
      </div>
    </form>`);
    const form = pane.querySelector("form");
    const edit = () => {
      if (form.dataset.wiBusy) return;
      pane.remove();
      record.hidden = false;
      delete record.dataset.splitSource;
      opener.focus();
    };
    form.querySelectorAll("[data-split-edit]").forEach(button => button.addEventListener("click", edit));
    form.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      edit();
    });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      event.stopPropagation();
      if (hidden() || !data.splitEnabled) return;
      await busy(form, async () => {
        const outcome = await post(data, "split-confirm", { invoiceIds: ids, fingerprint: result.fingerprint, confirmed: true });
        toast(outcome.status === "confirmed" ? "QuickBooks confirmed the payment allocation." : outcome.reason || "Check the receipt in QuickBooks.");
        if (form.isConnected) await reload();
        if (form.isConnected) {
          form.querySelector(".ph-record-actions").hidden = true;
          form.querySelector("#wiError").textContent = "Open the receipt again to see the latest QuickBooks status.";
        }
      });
      if (form.isConnected && hidden()) form.querySelector("button[type=submit]").disabled = true;
    });
    record.dataset.splitSource = "";
    record.hidden = true;
    form.querySelector("#phSplitTitle").focus();
  }

  async function act(action, data, reload, trigger) {
    if (!["payment-split-preview", "payment-split-recheck", "payment-hold-evidence", "payment-restore-review"].includes(action)) return false;
    if (!data?.receipt || !trigger?.isConnected || trigger.disabled || hidden() && action !== "payment-split-recheck") return true;
    const verb = action.slice("payment-".length);
    const { receipt } = data;
    trigger.disabled = true;
    trigger.setAttribute("aria-busy", "true");
    try {
      if (verb === "split-preview") {
        const { chosen } = figures(trigger.closest("[data-receipt-split]"));
        const result = await post(data, verb, { invoiceIds: chosen });
        if (result.status === "uncertain") {
          toast(result.reason);
          await reload();
        } else if (trigger.isConnected && !hidden()) preview(data, result, chosen, reload, trigger);
      } else {
        const values = verb === "split-recheck" ? {} : { evidenceHoldVersion: receipt.evidenceHoldVersion };
        const result = await post(data, verb, values);
        toast(({ held: "Held for customer evidence.", restored: "Returned to review.", confirmed: "QuickBooks confirmed the payment allocation." })[result.status]
          || result.reason || "Receipt checked.");
        await reload();
      }
    } catch (problem) {
      toast(problem.message);
      if (verb === "split-recheck" && trigger.isConnected) await reload();
    }
    finally {
      if (trigger.isConnected) {
        trigger.removeAttribute("aria-busy");
        trigger.disabled = hidden() && verb !== "split-recheck";
        if (verb === "split-preview") update(trigger.closest("[data-receipt-split]"));
      }
    }
    return true;
  }

  return { body, act };
};
