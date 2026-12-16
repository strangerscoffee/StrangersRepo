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
    document.querySelectorAll("[data-act='wh-invoice-payment-hold-evidence'], [data-act='wh-invoice-payment-restore-review'], [data-act='wh-invoice-payment-remittance-preview']").forEach(button => {
      button.disabled = hidden() || button.hasAttribute("aria-busy");
    });
  }).observe(document.documentElement, { attributeFilter: ["data-hide-figures"] });

  const suggestionReasons = {
    "remittance-over-funds": "The total exceeds the funds available on this receipt.",
    "remittance-over-balance": "One or more payments exceed the open invoice balance.",
    "remittance-conflict": "The invoice numbers differ from the receipt reference. Check the customer’s instructions.",
    "reference-unverified": "An invoice reference could not be verified for this customer.",
    "duplicate-reference": "The reference identifies more than one invoice record. Check the original invoice numbers.",
    "balance-unverified": "QuickBooks evidence is incomplete for one or more invoice balances.",
    "invoice-held": "An invoice in the match has a reservation or allocation under review.",
    "multiple-matches": "More than one set of open invoices matches these funds. Check the customer's remittance.",
    "no-exact-match": "No set of verified open invoice balances matches these funds.",
    "too-many-invoices": "There are too many invoice records to determine a unique match.",
    "split-underdetermined": "The funds do not cover every referenced invoice. Check how the customer wants to split them.",
    "already-allocated": "Some of this receipt has already been allocated. Check the remittance for the remaining funds.",
  };

  function suggestionPanel(data, remittance) {
    const suggestion = remittance || data.receipt.allocationSuggestion;
    if (!suggestion) return "";
    const byReference = suggestion.method === "reference", draft = !!remittance;
    const title = draft ? "Remittance draft" : "Allocation suggestion";
    if (suggestion.status === "review") return html`<section class="wi-workflow-note ph-warning" aria-label="${title}">
      <h4>${draft ? "Remittance needs review" : "Allocation needs review"}</h4><p>${suggestionReasons[suggestion.reason]}</p>
    </section>`;
    const checkedAt = new Intl.DateTimeFormat("en-GB", { dateStyle:"medium", timeStyle:"short", timeZone:"Europe/London" })
      .format(Math.min(...suggestion.lines.map(line => line.checkedAt)));
    return html`<section class="ph-related" aria-label="${title}">
      <h4>${title}</h4>
      <p class="hint">${draft ? "Matched to this customer’s open invoices." : byReference ? "Exact invoice references for the verified QuickBooks customer."
        : "No invoice reference. These open invoices are the only exact balance match in the checked records."}
        Balances checked ${checkedAt} UK time.</p>
      ${suggestion.lines.map(line => html`<div class="ph-related-line"><div>
        ${data.company.environment === "sandbox" ? html`<span>Invoice ${ui.privateValue(line.number)} · QuickBooks Sandbox</span>`
          : html`<a href="${ui.link("invoices", { invoice:line.invoiceId })}">Invoice ${ui.privateValue(line.number)}</a>`}
        <small class="hint">Open balance ${figure(data, line.outstandingPence)}${line.applyPence < line.outstandingPence
          ? html` · ${figure(data, line.outstandingPence - line.applyPence)} still due` : ""}</small></div>
        <strong>${figure(data, line.applyPence)}</strong>
      </div>`)}
      ${draft ? html`<div class="ph-related-line"><span>Proposed total</span><strong>${figure(data, suggestion.availablePence - suggestion.remainingPence)}</strong></div>` : ""}
      <div class="ph-related-line"><span>Available credit left</span><strong>${figure(data, suggestion.remainingPence)}</strong></div>
      <p class="hint">${byReference || draft ? "For review only. Check the invoice and customer remittance before using your usual payment workflow."
        : "For review only. This could be a prepayment or relate to another invoice. Confirm the customer’s remittance before applying funds."}</p>
    </section>`;
  }

  function remittancePanel({ receipt, sync }) {
    if (!receipt.allocationSuggestion || !receipt.accountId || !receipt.availablePence || receipt.evidenceHold ||
        receipt.splitStatus || receipt.unappliedPence !== receipt.totalPence || sync?.pending || sync?.activity === "attention") return "";
    return html`<details class="ph-related-record ph-private-value" data-remittance>
      <summary><strong>Check a remittance</strong>${svg("chev")}</summary>
      <div class="ph-related-evidence ph-split">
        <label class="field"><span class="fl">Invoice number and amount in GBP</span>
          <textarea rows="3" data-remittance-lines spellcheck="false" autocomplete="off" placeholder="10418, £50.00&#10;10421, £25.50"></textarea>
        </label>
        <p class="hint">Paste up to 8 lines or import a two-column CSV. Use one invoice per line. You can enter part payments.</p>
        <input type="file" hidden accept=".csv,.tsv,.txt" data-remittance-file>
        <div class="ph-record-actions">
          <button type="button" class="btn soft" data-remittance-import>Import CSV</button>
          <button type="button" class="btn" data-act="wh-invoice-payment-remittance-preview">Check amounts</button>
        </div>
        <p class="hint">Draft only. No payments will be applied.</p>
        <div role="status" data-remittance-result></div>
      </div>
    </details>`;
  }

  // Accept only two explicit fields. Never infer a split, skip bad rows or
  // round fractional pennies. Commas in a CSV amount must be quoted.
  function parseRemittance(text) {
    if (text.length > 4096) throw new Error("Use a remittance of up to 4 KB.");
    const rows = text.trim().split(/\r\n?|\n/);
    const header = /^"?invoice(?: number)?"?\s*[,;\t]\s*"?amount(?: \(GBP\))?"?$/i.test(rows[0]);
    if (header) rows.shift();
    if (!rows.length || !text.trim() || rows.length > 8) throw new Error("Enter between 1 and 8 invoices.");
    const seen = new Set();
    return rows.map((row, index) => {
      const at = `Line ${index + (header ? 2 : 1)}`;
      const fields = /^(?:"([^"]+)"|([^,;\s"]+))(?: *([,;\t]) *| +)(?:"([^"]+)"|(\S[^"]*))$/.exec(row.trim().replace(/^invoice +/i, ""));
      const rawNumber = (fields?.[1] || fields?.[2] || "").trim().replace(/^invoice\s+/i, "").replace(/^#/, "");
      const number = rawNumber.toUpperCase();
      const value = (fields?.[4] || fields?.[5] || "").trim();
      const amount = /^(?:£|GBP)?\s*(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/i.exec(value);
      if (!/^[A-Z0-9][A-Z0-9._-]{0,20}$/i.test(rawNumber) || number === "INVOICE" || !amount ||
          (fields[3] === "," && fields[5]?.includes(","))) {
        throw new Error(`${at} needs an invoice number and a GBP amount, for example 10418, 50.00.`);
      }
      if (seen.has(number)) throw new Error(`${at} repeats an invoice. Enter each invoice once.`);
      seen.add(number);
      const applyPence = Number(amount[1].replaceAll(",", "") + (amount[2] || "").padEnd(2, "0"));
      if (!Number.isSafeInteger(applyPence) || !applyPence) throw new Error(`${at} needs a positive amount.`);
      return { number, applyPence };
    });
  }

  document.addEventListener("click", event => {
    const button = event.target.closest?.("[data-remittance-import]");
    if (button && !hidden()) button.closest("[data-remittance]").querySelector("[data-remittance-file]").click();
  });
  document.addEventListener("input", event => {
    if (event.target.matches?.("[data-remittance-lines]")) event.target.closest("[data-remittance]").querySelector("[data-remittance-result]").replaceChildren();
  });
  document.addEventListener("change", async event => {
    const input = event.target;
    if (!input.matches?.("[data-remittance-file]") || !input.files.length || hidden()) return;
    const box = input.closest("[data-remittance]");
    const editor = box.querySelector("[data-remittance-lines]");
    const result = box.querySelector("[data-remittance-result]");
    const file = input.files[0];
    result.replaceChildren();
    editor.value = "";
    try {
      if (file.size > 4096) throw new Error("Use a remittance of up to 4 KB.");
      const text = await file.text();
      if (!box.isConnected || hidden() || editor.value || input.files[0] !== file) return;
      parseRemittance(text);
      editor.value = text;
      editor.focus();
    } catch (problem) {
      result.textContent = problem.message;
    } finally {
      if (input.files[0] === file) input.value = "";
    }
  });

  async function checkRemittance(data, trigger) {
    const box = trigger.closest("[data-remittance]");
    const editor = box.querySelector("[data-remittance-lines]");
    const result = box.querySelector("[data-remittance-result]");
    const text = editor.value;
    const { accountId, availablePence } = data.receipt;
    try {
      const lines = parseRemittance(text);
      result.textContent = "Checking invoice balances…";
      const draft = await post(data, "remittance-preview", { lines, accountId, availablePence });
      if (box.isConnected && text === editor.value) put(result, suggestionPanel(data, draft));
    } catch (problem) {
      if (text === editor.value) result.textContent = problem.message;
    }
  }

  function body(data) {
    return html`${suggestionPanel(data)}${remittancePanel(data)}${splitBody(data)}`;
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
    if (!["payment-remittance-preview", "payment-split-preview", "payment-split-recheck", "payment-hold-evidence", "payment-restore-review"].includes(action)) return false;
    if (!data?.receipt || !trigger?.isConnected || trigger.disabled || hidden() && action !== "payment-split-recheck") return true;
    const verb = action.slice("payment-".length);
    const { receipt } = data;
    trigger.disabled = true;
    trigger.setAttribute("aria-busy", "true");
    try {
      if (verb === "remittance-preview") {
        await checkRemittance(data, trigger);
      } else if (verb === "split-preview") {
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
