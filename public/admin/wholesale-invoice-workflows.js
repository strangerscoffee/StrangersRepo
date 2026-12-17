// Billing and collections reuse the Admin invoice sheet, focus handling and controls.
window.WholesaleInvoiceWorkflows = function ({ api, html, title, footer, field, show, busy, money, date, checked }) {
  const root = "/api/admin/wholesale";
  const billingPath = (id, environment) => root + "/quickbooks/exports/" + id + "/billing-review?environment=" + encodeURIComponent(environment);
  const reminderPath = (id) => root + "/invoices/" + id + "/reminders";
  const billingIssue = (message) => message === "The QuickBooks customer billing address differs. Review the billing address before exporting."
    || /^The QuickBooks billing (?:address|postcode) differs from the issued invoice\.$/.test(message || "");
  const address = (value, postcodeDiffers = false) => html`<span class="wi-address">${value.address}</span><strong class="${postcodeDiffers ? "wi-address-postcode" : ""}">${value.postcode}</strong>`;
  const stamp = (name, at) => name ? name + " · " + checked(at) : checked(at);
  const cancellationNotice = review => review ? html`<div class="ph-billing-proof warn"><div>
    <strong>Cancelled order needs review</strong>
    <span>${review.reason || "Check whether a credit note or refund is due. Payment reminders are on hold."}</span>
  </div></div>` : "";

  async function openBilling(exportId, environment, back) {
    const path = billingPath(exportId, environment);
    const review = await api("GET", path);
    const label = { strangers: "Strangers", quickbooks: "QuickBooks" };
    const cards = (side, description) => html`<label class="wi-check wi-address-choice">
      <input type="radio" name="billingSource" value="${side}" required>
      <span><b>${label[side]}</b><span class="hint">${description}</span>${address(review[side], review.difference === "postcode")}</span>
    </label>`;
    const difference = review.difference === "postcode" ? "Postcode differs" : review.difference ? "Billing address differs" : "Addresses checked";
    const form = show(html`<form id="wiBillingReview" class="wi-sheet wi-workflow w-sensitive">
      ${title("Review billing address", review.number + " · " + review.business)}
      <div class="wi-body">
        <div class="wi-section wi-review-intro">
          <div class="wi-section-heading"><h3>Choose the billing address</h3><span class="pill ${review.difference ? "warn" : "ok"}">${difference}</span></div>
        </div>
        <fieldset class="wi-billing-choices">
          <legend class="sc-sr-only">Billing address to use</legend>
          <div class="wi-settings-grid">${cards("strangers", "Issued invoice")}${cards("quickbooks", review.posted ? "QuickBooks invoice" : "Customer record")}</div>
        </fieldset>
        <p class="hint">${review.environment === "production" ? "Future drafts use the address you confirm." : "This review applies to the Sandbox export."} ${review.retry ? "The export will retry using invoice " + review.number + "." : ""}</p>
        ${review.history?.length ? billingActivity(review.history) : ""}
      </div>${footer(review.retry ? "Confirm and retry export" : "Confirm billing address", "Back")}
    </form>`, async (action, element, form) => {
      if (action !== "submit") return;
      await busy(form, async () => {
        const choice = form.querySelector("[name=billingSource]:checked")?.value;
        if (!choice) throw new Error("Choose the billing address to confirm.");
        try {
          const result = await api("POST", path, { token: review.token, choice });
          show(html`<div class="wi-sheet wi-workflow w-sensitive">
            ${title("Billing address confirmed", review.number + " · " + review.business)}
            <div class="wi-body"><section class="wi-linked-balance wi-section">
              <div class="wi-section-heading"><h3>${label[choice]} billing address</h3><span class="pill ok">Confirmed</span></div>
              <div class="wi-review-address">${address(result.confirmed)}</div><p class="hint">${stamp(result.confirmed.by, result.confirmed.at)}</p>
            </section>${result.retryQueued ? html`<p class="hint">QuickBooks export queued for invoice ${review.number}.</p>` : ""}
            ${result.followUp ? html`<p class="wi-reasons">${result.followUp}</p>` : ""}</div>
            ${footer(null, "Done")}
          </div>`, () => {}, back);
        } catch (error) {
          if (error.code !== "billing_review_changed") throw error;
          await openBilling(exportId, environment, back);
          const output = document.querySelector("#wiBillingReview #wiError");
          if (output) output.textContent = error.message;
        }
      });
    }, back);
    const confirm = form.querySelector("[type=submit]");
    confirm.disabled = true;
    form.addEventListener("change", () => { confirm.disabled = !form.querySelector("[name=billingSource]:checked"); });
  }

  function billingActivity(history) {
    return html`<section class="wi-section"><h3>Billing review history</h3>
      <ul class="wi-workflow-log">${history.map((entry) => html`<li><div><strong>${entry.choice === "quickbooks" ? "QuickBooks" : "Strangers"} billing address confirmed${entry.environment === "sandbox" ? " in Sandbox" : ""}</strong><p>${entry.address}${entry.postcode ? " · " + entry.postcode : ""}</p></div><span class="hint">${stamp(entry.by, entry.at)}</span></li>`)}</ul></section>`;
  }

  const kindLabel = { promise: "Promise to pay", dispute: "Invoice dispute", reported: "Payment reported" };

  async function openFollowUps(back, mine = false, page = 1) {
    const route = location.hash;
    const list = await api("GET", root + "/invoices/follow-ups?" + new URLSearchParams({ mine: mine ? "1" : "0", page }));
    if (route !== location.hash) return;
    const refresh = () => openFollowUps(back, mine, page);
    show(html`<div class="wi-sheet wi-choice w-sensitive ph-billing-sheet">
      ${title("Payment follow-ups")}
      <div class="wi-body">
        <div class="wi-workflow-actions">
          <button type="button" class="btn sm ${mine ? "soft" : ""}" aria-pressed="${!mine}" data-sheet="team">All admins</button>
          <button type="button" class="btn sm ${mine ? "" : "soft"}" aria-pressed="${mine}" data-sheet="mine">Assigned to me</button>
        </div>
        ${list.items.length ? html`<div class="group">${list.items.map(item => html`<button class="item" type="button" data-sheet="open-task" data-id="${item.id}">
          <span class="tx"><b>${item.business || "Invoice"} · ${item.number}</b>
            <span>${item.reviewOn < list.today ? "Overdue · " : ""}${kindLabel[item.kind]} · ${item.owner}</span>
            <span>${item.balancePence == null ? "Balance unconfirmed" : item.balancePence === 0 ? "No balance due" : money(item.balancePence) + " due"}</span>
          </span>
          <span class="end"><span class="pill ${item.reviewOn <= list.today ? "warn" : ""}">${item.reviewOn === list.today ? "Today" : date(item.reviewOn)}</span></span>
        </button>`)}</div>` : html`<p class="hint">${page > 1 ? "No more follow-ups." : mine ? "No follow-ups assigned to you." : "No open payment follow-ups."}</p>`}
        ${page > 1 || list.more ? html`<div class="wi-workflow-actions">
          ${page > 1 ? html`<button type="button" class="btn soft sm" data-sheet="previous">Previous</button>` : ""}
          ${list.more ? html`<button type="button" class="btn soft sm" data-sheet="next">Next</button>` : ""}
        </div>` : ""}
      </div>${footer(null, "Back to invoices")}
    </div>`, (action, element, form) => busy(form, async () => {
      if (action === "team" || action === "mine") return openFollowUps(back, action === "mine");
      if (action === "next" || action === "previous") return openFollowUps(back, mine, page + (action === "next" ? 1 : -1));
      const item = list.items.find(entry => String(entry.id) === element.dataset.id);
      if (item) return openReminders({ id: item.id, number: item.number, billTo: { name: item.business } }, refresh, false);
    }), back);
  }

  async function editFollowUp(invoice, state, back, resolve = false) {
    if (document.documentElement.hasAttribute("data-hide-figures")) throw new Error("Show figures to review payment follow-ups.");
    const path = reminderPath(invoice.id) + "/follow-up";
    const item = state.followUp;
    const parent = () => openReminders(invoice, back, false);
    const options = resolve ? null : await api("GET", path);
    const closed = options?.balancePence === 0;
    const amount = item?.amountPence ?? options?.balancePence;
    const form = show(html`<form class="wi-sheet wi-choice w-sensitive ph-billing-sheet">
      ${title(resolve ? "Resolve follow-up" : "Payment follow-up", invoice.number + " · " + invoice.billTo.name)}
      <div class="wi-body wi-section">
        ${resolve ? html`<p>${kindLabel[item.kind]} · ${item.owner} · ${date(item.reviewOn)}</p>
          <p>${state.cancellationReview ? "Reminders will stay on hold for the cancelled order." : item.previousHold ? "The original reminder hold will stay in place." : "You’ll be able to review payment reminders again."} This won’t email the customer or change the balance.</p>`
          : closed ? html`<p>No balance is due. Check the invoice before resolving any open follow-up.</p>`
          : html`<p class="hint">Reminders stay on hold until you resolve this follow-up. No balance changes or emails.</p>
          ${field("Follow-up", html`<select name="kind" required>
            <option value="">Choose a follow-up</option>
            ${Object.entries(kindLabel).map(([id, label]) => html`<option value="${id}" ${(options.balancePence == null && id === "promise") ? "disabled" : ""}>${label}</option>`)}
          </select>`)}
          <div data-promise-amount>${field("Promised amount (£)", html`<input name="amount" type="number" inputmode="decimal" min="0.01" step="0.01" max="${(options.balancePence / 100).toFixed(2)}" value="${amount ? (amount / 100).toFixed(2) : ""}">`)}</div>
          ${options.balancePence == null ? html`<p class="hint">Confirm the balance before recording a payment promise.</p>` : ""}
          ${field("Assigned admin", html`<select name="owner" required><option value="">Choose an admin</option>
            ${options.owners.map(owner => html`<option value="${owner.id}">${owner.name}</option>`)}</select>`)}
          ${field("Review date", html`<input type="date" name="reviewOn" required min="${options.today}" value="${item?.reviewOn || options.today}">`)}
          ${field("Internal note", html`<textarea name="note" maxlength="500" rows="3" required>${item?.note || ""}</textarea>`)}`}
      </div>${footer(resolve ? "Resolve follow-up" : closed ? null : "Save follow-up", "Back")}
    </form>`, async (action, element, active) => {
      if (action !== "submit" || closed) return;
      await busy(active, async () => {
        const controls = active.elements;
        const changes = resolve ? { resolve: true } : {
          kind: controls.kind.value, ownerId: controls.owner.value, reviewOn: controls.reviewOn.value, note: controls.note.value.trim(),
          amountPence: controls.kind.value === "promise" ? Math.round(controls.amount.valueAsNumber * 100) : null,
        };
        await api("PUT", path, { ifVersion: state.hold.version, ...changes });
        await openReminders(invoice, back, false, resolve ? "Follow-up resolved." : "Follow-up saved. Reminders are on hold.");
      });
    }, parent);
    if (resolve || closed) return;
    const { owner, kind, reviewOn, amount: input } = form.elements;
    owner.value = item?.ownerId || options.currentUserId;
    kind.value = item?.kind || (options.balancePence == null ? "dispute" : "promise");
    if (kind.value === "promise" && options.balancePence == null) kind.value = "";
    const update = () => {
      const promise = kind.value === "promise";
      form.querySelector("[data-promise-amount]").hidden = !promise;
      reviewOn.min = item?.kind === kind.value && item.reviewOn === reviewOn.value && item.reviewOn < options.today ? item.reviewOn : options.today;
      reviewOn.labels[0].querySelector(".fl").textContent = promise ? "Promised payment date" : "Review date";
      input.disabled = !promise;
      input.required = promise;
    };
    kind.addEventListener("change", update);
    reviewOn.addEventListener("input", update);
    update();
  }

  const reminderStatus = { accepted: "Accepted for delivery", failed: "Unsent", unknown: "Delivery unconfirmed", sending: "Sending" };
  function reminderActivity(records) {
    if (!records.length) return "";
    return html`<section class="wi-section"><h3>Reminder history</h3>
      <ul class="wi-workflow-log">${records.map((entry) => html`<li>
        <div><strong>${reminderStatus[entry.status]}</strong><p>${money(entry.amountPence)} · ${entry.to}</p></div>
        <span class="hint">${stamp(entry.by, entry.at)}</span>
        ${entry.status === "unknown" ? html`<button class="btn soft sm" type="button" data-sheet="review-reminder" data-id="${entry.id}">Confirm outcome</button>` : ""}
      </li>`)}</ul></section>`;
  }
  async function openReminders(invoice, back, check = true, notice = "") {
    const path = reminderPath(invoice.id);
    const state = await api("GET", path);
    let preview;
    const incoming = state.incomingReceipt, task = state.followUp, cancellation = state.cancellationReview;
    const receiptHref = incoming ? "#payment-hub/payments?" + new URLSearchParams({ payment: incoming.paymentId, realmId: incoming.realmId, env: "production" }) : "";
    if (check && !cancellation && !incoming && !state.hold.reason && !state.history.some(entry => ["sending", "unknown"].includes(entry.status))) {
      try { preview = await api("POST", path + "/preview", {}); }
      catch (error) { notice = error.message; }
    }
    const subtitle = invoice.number + " · " + invoice.billTo.name;
    const blocked = state.history.some(entry => ["sending", "unknown"].includes(entry.status));
    show(html`<form id="wiReminder" class="wi-sheet wi-workflow w-sensitive ph-billing-sheet">
      ${title(preview ? "Preview payment reminder" : "Payment reminders", subtitle)}
      <div class="wi-body">
        ${notice ? html`<p class="wi-workflow-note" role="status">${notice}</p>` : ""}
        ${cancellationNotice(cancellation)}
        ${incoming ? html`<div class="ph-billing-proof warn"><div><strong>Review the incoming payment</strong><span>Receipt #${incoming.paymentId} includes this invoice reference. Confirm its allocation before sending a reminder.</span>
          <a class="btn" href="${receiptHref}">Review receipt</a></div></div>` : ""}
        ${task ? html`<section class="wi-linked-balance wi-section">
          <div class="wi-section-heading"><h3>${kindLabel[task.kind]}</h3><span class="pill warn">Reminders held</span></div>
          <p>${task.amountPence ? money(task.amountPence) + " · " : ""}${task.owner} · ${task.kind === "promise" ? "Promised by" : "Review"} ${date(task.reviewOn)}</p>
          <p class="wi-address">${task.note}</p>
          <div class="wi-workflow-actions">
            <button class="btn soft sm" type="button" data-sheet="edit-task">Edit follow-up</button>
            <button class="btn soft sm" type="button" data-sheet="resolve-task">Resolve follow-up</button>
          </div>
        </section>` : state.hold.reason ? html`<section class="wi-linked-balance wi-section">
          <div class="wi-section-heading"><h3>Reminders on hold</h3><span class="pill warn">On hold</span></div>
          <p>${state.hold.reason}</p><p class="hint">${stamp(state.hold.by, state.hold.at)}</p>
          ${!cancellation ? html`<button class="btn soft" type="button" data-sheet="resume-reminders">Resume reminders</button>` : ""}
        </section>` : ""}
        ${preview ? html`<section class="wi-linked-balance wi-section">
          <div class="wi-section-heading"><h3>Balance in QuickBooks</h3><span class="pill ok">Verified</span></div>
          <strong class="wi-reminder-amount">${money(preview.amountPence)}</strong>
          <p>Due ${date(preview.dueDate)}${preview.paymentVoided ? " · Payment voided" : ""}</p>
          <p class="hint">Checked ${checked(preview.checkedAt)}. The balance is checked again when you send.</p>
        </section>
        <section class="wi-section wi-form-section">
          <div class="wi-section-heading"><h3>Email to customer</h3><button class="btn soft sm" type="button" data-sheet="hold-reminders">Hold reminders</button></div>
          <dl class="wi-reminder-meta">
            <div><dt>To</dt><dd>${preview.to}<span class="hint">${preview.recipientLabel}</span></dd></div>
            <div><dt>Subject</dt><dd>${preview.subject}</dd></div>
          </dl>
          <p class="wi-reminder-message wi-address">${preview.text}</p>
        </section>` : !cancellation && !state.hold.reason && !incoming ? html`<section class="wi-section"><h3>QuickBooks balance</h3>
          <p>${blocked ? "Check the outcome of the previous attempt before preparing another reminder." : "Check the current overdue balance and billing email to prepare a reminder."}</p>
          <button class="btn soft" type="button" data-sheet="check-reminder">${blocked ? "Refresh reminder status" : "Check QuickBooks"}</button>
        </section>` : ""}
        ${!preview && !cancellation && !state.hold.reason && !state.history.some(entry => entry.status === "sending") ? html`<div><button class="btn soft sm" type="button" data-sheet="hold-reminders">Hold reminders</button></div>` : ""}
        ${!task && !state.history.some(entry => entry.status === "sending") ? html`<div><button class="btn soft sm" type="button" data-sheet="edit-task">Add payment follow-up</button></div>` : ""}
        ${reminderActivity(state.history)}
      </div>
      ${footer(preview ? "Send reminder" : null, "Back")}
    </form>`, async (action, element, form) => {
      await busy(form, async () => {
        if (action === "check-reminder") await openReminders(invoice, back);
        if (action === "edit-task" || action === "resolve-task") await editFollowUp(invoice, state, back, action === "resolve-task");
        if (action === "hold-reminders") holdReason(invoice, state, back);
        if (action === "resume-reminders" && !cancellation) {
          await api("PUT", path + "/hold", { held: false, ifVersion: state.hold.version });
          await openReminders(invoice, back, true, "Reminders resumed.");
        }
        if (action === "review-reminder") {
          const record = state.history.find(item => String(item.id) === element.dataset.id);
          if (record) reviewReminder(invoice, record, back);
        }
        if (action === "submit" && preview) {
          try {
            const { reminder } = await api("POST", path + "/send", { token: preview.token });
            const message = reminder.status === "accepted" ? "The reminder was accepted for delivery."
              : reminder.status === "failed" ? "The reminder was unsent. Check Email health before trying again."
                : reminder.status === "sending" ? "The reminder is sending." : "Delivery is unconfirmed. Review this attempt before sending again.";
            await openReminders(invoice, back, false, message);
          } catch (error) {
            await openReminders(invoice, back, false, error.message);
          }
        }
      });
    }, back);
  }
  function holdReason(invoice, state, back) {
    const parent = () => openReminders(invoice, back, false);
    show(html`<form class="wi-sheet wi-choice">
      ${title("Hold payment reminders", invoice.number + " · " + invoice.billTo.name)}
      <div class="wi-body wi-section">${field("Reason", html`<textarea name="reason" maxlength="300" required placeholder="e.g. Customer is disputing the invoice"></textarea>`)}
        <p class="hint">Any admin can review this reason and resume reminders when it’s resolved.</p>
      </div>${footer("Put on hold", "Back")}
    </form>`, async (action, element, form) => {
      if (action !== "submit") return;
      await busy(form, async () => {
        await api("PUT", reminderPath(invoice.id) + "/hold", { held: true, reason: form.elements.reason.value.trim(), ifVersion: state.hold.version });
        await openReminders(invoice, back, false);
      });
    }, parent);
  }
  function reviewReminder(invoice, record, back) {
    const parent = () => openReminders(invoice, back, false);
    show(html`<form class="wi-sheet wi-choice">
      ${title("Confirm reminder outcome", invoice.number)}
      <div class="wi-body wi-section">
        <p>Check the email provider for the payment reminder to ${record.to} attempted on ${checked(record.at)}.</p>
        ${field("Email provider result", html`<select name="outcome" required><option value="">Choose result</option><option value="accepted">Accepted for delivery</option><option value="failed">Unsent</option></select>`)}
      </div>${footer("Confirm outcome", "Back")}
    </form>`, async (action, element, form) => {
      if (action !== "submit") return;
      await busy(form, async () => {
        await api("POST", reminderPath(invoice.id) + "/confirm", { id: record.id, reviewed: true, accepted: form.elements.outcome.value === "accepted" });
        await parent();
      });
    }, parent);
  }
  return { openBilling, billingActivity, billingIssue, openReminders, openFollowUps, cancellationNotice };
};
