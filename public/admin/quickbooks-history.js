// The historical import is limited to the Live company, independently of the export destination.
window.WholesaleQuickBooksHistory = function ({ api, html, raw, svg, show, title, footer, field, busy, money, stamp, day, connect }) {
  const root = "/api/admin/wholesale/quickbooks";
  const live = "?environment=production";
  const history = (method, path = "", body) => api(method, root + "/history" + path + live, body);
  const numberFormat = new Intl.NumberFormat("en-GB");
  const formatCount = value => numberFormat.format(value);
  const formatDay = value => value ? day(value) : "—";
  const period = run => `${formatDay(run.from)} to ${formatDay(run.to)}`;
  const counts = { matched: "Matched to a business", unmatched: "No verified customer match", conflict: "Conflicting records", duplicate: "Already recorded", unsupported: "Unsupported document details" };
  const kinds = { Invoice: "Invoice", SalesReceipt: "Sales receipt", CreditMemo: "Credit note", RefundReceipt: "Refund receipt" };
  const context = state => state.company ? `Live · ${state.company}` : "Live QuickBooks company";
  const remoteId = value => /^\d{1,32}$/.test(String(value ?? "")) ? String(value) : "";
  const today = () => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Europe/London" }).format(new Date());
  const dateRange = () => {
    const to = today();
    return { from: `${Number(to.slice(0, 4)) - 1}-01-01`, to };
  };
  const action = (label, key) => html`<button type="button" class="btn soft" data-sheet="${key}">${label}</button>`;
  const countLabel = (number, singular, plural) => `${formatCount(number)} ${number === 1 ? singular : plural}`;
  const matchesButton = source => html`<button type="button" class="btn soft" data-sheet="qh-matches" data-source="${source}">Check matched transactions</button>
    <p class="hint" data-qh-loading="${source}" role="status" hidden>Loading matched transactions…</p>`;
  const matchReads = new WeakMap();
  function cancelHistoryRead(form) {
    const controller=matchReads.get(form);
    matchReads.delete(form);
    controller?.abort();
  }
  const withheldLoading = () => html`<p class="hint" data-qh-loading="withheld" role="status" hidden>Loading withheld documents…</p>`;

  function progressCopy({ automation: sync, draft, connected }) {
    const detail = [];
    let heading = "First check queued";
    if (!connected) return { heading: "Live QuickBooks connection needed", detail: "Open the Live connection to check its authorisation.", tone:"waiting" };
    if (sync.error) heading = sync.error;
    else if (draft?.phase === "directory") {
      const read = formatCount(draft.savedInStage);
      heading = draft.stageTotal == null ? `Reading the customer directory · ${read} read`
        : `Reading the customer directory · ${read} of ${formatCount(draft.stageTotal)} customers`;
    } else if (draft?.phase === "repair") heading = "Rechecking changed sales";
    else if (draft?.phase === "verify") heading = "Checking customer matches";
    else if (draft?.state === "ready") heading = "Verifying totals before publication";
    else if (draft) heading = `Reading ${draft.stage.toLowerCase()}` +
      (draft.stageTotal == null ? "" : ` · ${formatCount(draft.savedInStage)} of ${formatCount(draft.stageTotal)}`);
    else if (sync.lastSuccess) heading = `Last completed ${stamp(sync.lastSuccess)}`;
    if (draft) detail.push(countLabel(draft.checked, "document saved", "documents saved") + ".");
    if (sync.lastProgress && (draft || sync.error)) detail.push(`Last progress ${stamp(sync.lastProgress)}.`);
    if (sync.error && sync.nextAt) detail.push(`Automatic retry due ${stamp(sync.nextAt)}.`);
    else if (!draft && sync.lastSuccess && sync.nextAt) detail.push(`Next daily check due ${stamp(sync.nextAt)}.`);
    if (sync.overdue) detail.push("The scheduled check is overdue.");
    const measurable = !sync.error && ["directory","documents"].includes(draft?.phase) && draft.stageTotal > 0;
    return { heading, detail: detail.join(" "), tone:sync.error || sync.overdue ? "waiting" : !draft && sync.lastSuccess ? "complete" : "checking",
      total:measurable ? draft.stageTotal : 0, read:measurable ? draft.savedInStage : 0 };
  }

  function publishedResults(summary, release) {
    if (!summary) return "";
    const checked = summary.checked ?? (summary.matched + summary.duplicate + summary.withheld);
    const reasons = [["No verified customer match", summary.unmatched], ["Conflicting records", summary.conflict],
      ["Unsupported document details", summary.unsupported]];
    const reasonsKnown = reasons.every(([, value]) => Number.isSafeInteger(value) && value >= 0) &&
      reasons.reduce((sum, [, value]) => sum + value, 0) === summary.withheld;
    return html`<section class="qb-history-results" aria-labelledby="qbHistoryResults">
      <h4 id="qbHistoryResults">Published history</h4>
      <p class="hint">${countLabel(checked, "document checked", "documents checked")}</p>
      <dl class="qb-history-outcomes">${[["Matched to a business", summary.matched], ["Already recorded", summary.duplicate]]
        .map(([label, value]) => html`<div><dt>${label}</dt><dd>${formatCount(value)}</dd></div>`)}
        <div class="qb-withheld-link"><dt><button type="button" data-sheet="qh-withheld" data-source="withheld">Withheld</button></dt>
          <dd>${formatCount(summary.withheld)} ${svg("chev")}</dd></div></dl>
      ${withheldLoading()}
      ${Number.isSafeInteger(release?.count) ? html`<p class="hint">${countLabel(release?.count, "previously withheld document matched", "previously withheld documents matched")} in the latest automatic check.</p>` : ""}
      ${summary.uploaded > 0 ? html`<p class="hint">${summary.matched === 1 ? "The matched document also appears in an uploaded report." :
        `${formatCount(summary.uploaded)} of the ${formatCount(summary.matched)} matched documents also ${summary.uploaded === 1 ? "appears" : "appear"} in uploaded reports.`}</p>` : ""}
      ${summary.withheld && reasonsKnown ? html`<details class="qb-history-reasons"><summary>Why records were withheld</summary>
        <dl class="qb-history-outcomes">${reasons.filter(([, value]) => value > 0).map(([label, value]) => html`<div><dt>${label}</dt><dd>${formatCount(value)}</dd></div>`)}</dl>
        <p class="hint">Withheld documents stay out of customer accounts and Insights.</p></details>` : ""}
    </section>`;
  }

  function automaticHistory(state) {
    const sync = state.automation;
    if (!sync) return "";
    const summary = sync.summary;
    const progress = sync.enabled ? progressCopy(state) : null;
    return html`<section class="wi-section wi-form-section qb-history-panel" aria-labelledby="qbAutoTitle">
      <div class="wi-auto-row qb-history-switch">
        <h3 id="qbAutoTitle">Automatic history</h3>
        <p class="hint" id="qbAutoHint">Match wholesale accounts, check for duplicate sales and publish verified history daily.</p>
        <button class="wi-switch" role="switch" type="button" data-sheet="qh-automatic" aria-labelledby="qbAutoTitle" aria-describedby="qbAutoHint"
          aria-checked="${String(sync.enabled)}" ${!state.connected && !sync.enabled ? raw("disabled") : ""}>
          <span class="wi-switch-track" aria-hidden="true"><span class="wi-switch-thumb"></span></span><span class="wi-switch-label" aria-hidden="true">${sync.enabled ? "On" : "Off"}</span>
        </button>
      </div>
      ${sync.enabled ? html`<div class="qb-history-live" data-qh-tone="${progress.tone}">
          <p class="qb-history-period" id="qbHistoryPhase" role="status" data-qh-phase>${progress.heading}</p>
          <progress data-qh-meter aria-labelledby="qbHistoryPhase" max="${progress.total || 1}" value="${progress.read || 0}" ${progress.total ? "" : raw("hidden")}></progress>
          <p class="hint" data-qh-detail ${progress.detail ? "" : raw("hidden")}>${progress.detail}</p>
          <p class="hint" data-qh-retry role="status" hidden></p>
        </div>
        <p class="hint">From ${formatDay(sync.from)} through today. Checks continue when you close Settings.</p>
        ${publishedResults(summary, sync.release)}
        ${action("Refresh status","qh-refresh")}` : ""}
    </section>`;
  }

  function visibility(state) {
    const list = [
      ["insights", "Include in wholesale Insights", "Use eligible history in Admin sales and customer reporting."],
      ["customers", "Show in wholesale customer accounts", "Include matched transactions on each business’s customer record in Admin."],
    ];
    return html`<section class="wi-section wi-form-section qb-history-panel" aria-labelledby="qbHistoryVisibility">
      <div class="wi-section-heading"><h3 id="qbHistoryVisibility">Visibility</h3><span class="pill ${state.active ? "ok" : ""}">${state.active ? "Snapshot published" : "Nothing published"}</span></div>
      ${state.active ? html`<p class="qb-history-period">${period(state.active)}</p><p class="hint">Published ${stamp(state.active.publishedAt)}. ${state.automation?.enabled ? 'Your visibility choices carry forward on this connection.' : 'These controls apply to this snapshot.'}</p>${matchesButton("active")}
        ${state.automation?.enabled ? "" : html`<button type="button" class="btn soft" data-sheet="qh-withheld" data-source="withheld">Review withheld documents</button>${withheldLoading()}`}` : html`<p class="hint">When the first check finishes, choose where matched sales appear.</p>`}
      ${list.map(([key, label, description]) => html`<div class="wi-auto-row qb-history-switch">
        <h4 id="qbHistoryLabel-${key}">${label}</h4><p id="qbHistoryHint-${key}" class="hint">${description}</p>
        <button class="wi-switch" type="button" data-sheet="qh-visibility" data-setting="${key}" role="switch" aria-checked="${String(Boolean(state[key]))}"
          aria-labelledby="qbHistoryLabel-${key}" aria-describedby="qbHistoryHint-${key}" ${!state.active || (!state.connected && !state[key]) ? raw("disabled") : ""}>
          <span class="wi-switch-track" aria-hidden="true"><span class="wi-switch-thumb"></span></span><span class="wi-switch-label" aria-hidden="true">${state[key] ? "On" : "Off"}</span>
        </button></div>`)}
    </section>`;
  }

  function previewControls(state, range) {
    const draft = state.draft;
    return html`<section class="wi-section wi-form-section qb-history-panel" aria-labelledby="qbHistoryPreview">
      <div class="wi-section-heading"><h3 id="qbHistoryPreview">History preview</h3>
      <span class="pill ${draft?.state === "ready" ? "ok" : draft ? "warn" : ""}">${draft?.state === "ready" ? "Ready to review" : draft ? "In progress" : "New preview"}</span></div>
      ${draft ? html`<p class="qb-history-period">${period(draft)}</p>
        ${draft.state === "reading" ? html`<p class="qb-history-progress" data-qh-progress role="status">${draft.stage} · ${countLabel(draft.checked, "record checked", "records checked")}</p>
        <p class="hint">The preview is saved in batches. You can close this window and continue from the same point.</p>` : html`<p class="hint">Check which records will be included and why any were withheld before publishing.</p>`}
        <div class="wi-quick-actions">${draft.state === "reading" && state.connected ? html`<button class="btn" type="button" data-sheet="qh-continue">Continue reading</button>
          <button class="btn soft" type="button" data-sheet="qh-pause" hidden>Pause reading</button>` : ""}
          ${draft.state === "ready" && draft.counts.matched > 0 && state.connected ? html`<button class="btn" type="button" data-sheet="qh-publish">Review and publish</button>` : ""}
          ${action("Refresh preview status", "qh-refresh")}${action("Discard preview", "qh-discard")}
        </div>` : state.connected ? html`<p class="hint">Choose the dates you want to read from the Live company. Both dates are included.</p>
        <div class="wi-field-row qb-history-dates">
          ${field("Start date", html`<input id="qbHistoryFrom" type="date" required value="${range.from}" max="${today()}">`)}
          ${field("End date", html`<input id="qbHistoryTo" type="date" required value="${range.to}" max="${today()}">`)}
        </div><button class="btn" type="submit">Start preview</button>` : html`<p class="hint">Connect and confirm the Live company to read historical records.</p>`}
    </section>`;
  }

  function reviewRows(review, locked) {
    return html`<ul class="qb-history-review-rows group">${review.map(row => {
      const id = remoteId(row.remoteCustomerId) || remoteId(row.remoteCustomer);
      const remote = row.remoteCustomer && row.remoteCustomer !== id ? row.remoteCustomer : "";
      return html`<li class="qb-history-review-row">
        <div><strong>${kinds[row.kind] || row.kind} ${row.number || ""}</strong><span class="hint">${formatDay(row.day)}${remote ? " · " + remote : ""}${id ? " · Customer #" + id : ""}</span></div>
        <p>${row.reason}</p><span class="pill ${row.disposition === "conflict" ? "warn" : ""}">${counts[row.disposition] || row.disposition}</span>
        ${id && !locked && ["unmatched", "conflict"].includes(row.disposition) ? html`<button class="btn soft" type="button" data-sheet="qh-mapping" data-remote="${id}" data-name="${remote}">Review customer link</button>` : ""}
      </li>`;
    })}</ul>`;
  }

  function reconciliation(draft, connected, reviewOpen) {
    if (draft?.state !== "ready") return "";
    const total = draft.reviewTotal ?? draft.review?.length ?? 0;
    const review = draft.review || [];
    const docGroups = Object.keys(kinds).flatMap(kind => (draft.documentTotals || []).filter(entry => entry.kind === kind));
    return html`<section class="wi-section wi-form-section qb-history-panel" aria-labelledby="qbHistoryReconciliation">
      <div class="wi-section-heading"><h3 id="qbHistoryReconciliation">Preview reconciliation</h3><span class="pill">${countLabel(draft.checked, "document checked", "documents checked")}</span></div>
      ${docGroups.length ? html`<dl class="iw-pairs qb-history-documents">${docGroups.map(entry => html`<div><dt><strong>${kinds[entry.kind]}s</strong>
        <small>${countLabel(entry.documents, "document", "documents")} · ${formatCount(entry.matched)} eligible</small></dt><dd>${money(entry.netPence)}</dd></div>`)}</dl>` : ""}
      <dl class="qb-history-counts">${Object.entries(counts).map(([key, label]) => html`<div><dt>${label}</dt><dd>${formatCount(draft.counts[key])}</dd></div>`)}</dl>
      <div class="wi-settings-grid qb-history-review-grid">
        <section class="wi-section"><h3>Eligible to publish</h3><dl class="iw-pairs">
          <div><dt>Matched wholesale businesses</dt><dd>${formatCount(draft.matchedAccounts)}</dd></div>
          <div><dt>Eligible matched net sales</dt><dd>${money(draft.netPence)}</dd></div>
        </dl>${!draft.counts.matched ? html`<p class="hint">Confirm any missing customer links and run a new preview to find eligible records.</p>` : ""}</section>
        <section class="wi-section"><h3>Document checks</h3><dl class="iw-pairs">
          <div><dt>First and last document dates</dt><dd>${draft.firstDay && draft.lastDay ? period({ from: draft.firstDay, to: draft.lastDay }) : "—"}</dd></div>
          <div><dt>Customer IDs unmatched or in conflict</dt><dd>${formatCount(draft.unmatchedAccounts)}</dd></div>
          <div><dt>Reconciled document headers (net)</dt><dd>${money(draft.headerPence)}</dd></div>
          <div><dt>Reconciled document lines (net)</dt><dd>${money(draft.linePence)}</dd></div>
        </dl><p class="hint">Header and line totals cover reconciled supported documents across every outcome in this preview.</p></section>
      </div>
      ${draft.counts.matched > 0 ? matchesButton("draft") : ""}
      ${total ? html`<details class="qb-review qb-history-review" ${reviewOpen ? raw("open") : ""}><summary>${countLabel(total, "record excluded from publication", "records excluded from publication")}</summary>
        <p class="hint" role="status">${review.length < total ? `Showing ${formatCount(review.length)} of ${formatCount(total)}. ` : ""}This includes already recorded sales and withheld documents.</p>
        ${review.length ? reviewRows(review, !connected) : ""}
        ${review.length < total ? action("Show more excluded records", "qh-more") : ""}</details>` : html`<p class="hint">No excluded records in this preview.</p>`}
    </section>`;
  }

  function confirm(state, back, publish) {
    const draft = state.draft;
    if (!draft || (publish && (!state.connected || draft.state !== "ready" || !draft.counts.matched))) return;
    return show(html`<form class="wi-sheet wi-choice qb-history-sheet qb-history-publication">${title(publish ? "Publish reviewed history" : "Discard history preview", context(state))}
      <div class="wi-body wi-section"><p class="qb-history-period">${period(draft)}</p>
        ${publish ? html`<p>Publish ${countLabel(draft.counts.matched, "eligible record", "eligible records")} for ${countLabel(draft.matchedAccounts, "confirmed wholesale business", "confirmed wholesale businesses")}.</p>
        <dl class="qb-history-counts"><div><dt>Eligible documents</dt><dd>${formatCount(draft.counts.matched)}</dd></div>
          <div><dt>Withheld documents</dt><dd>${formatCount(draft.counts.unmatched + draft.counts.conflict + draft.counts.unsupported)}</dd></div>
          <div><dt>Reviewed sales (net)</dt><dd>${money(draft.netPence)}</dd></div></dl>
        ${draft.unmatchedAccounts ? html`<div class="wi-draft-banner"><strong>Customer links need review</strong><span>Documents without verified links stay out of publication.</span></div>` : ""}
        <p class="hint">${state.active ? "This replaces the current snapshot and switches both visibility settings off. " : "Both visibility settings start off. "}Turn them on separately when you’re ready.</p>
        <label class="wi-check"><input id="qbHistoryPublishReview" type="checkbox" required><span>I’ve reviewed the dates, customer links and records withheld.</span></label>` : html`<p>Remove this saved preview and its review results? Any published snapshot stays available.</p>`}
      </div>${footer(publish ? "Publish snapshot" : "Discard preview", "Back to preview")}</form>`, async (pressed, element, form) => {
      if (pressed !== "submit") return;
      await busy(form, async () => {
        if (publish && !form.querySelector("#qbHistoryPublishReview").checked) return;
        const result = await history("POST", publish ? "/publish" : "/discard", { id: draft.id });
        render(result, back, { range: { from: draft.from, to: draft.to }, message: publish ? "History published. Choose its visibility below." : "Preview discarded." });
      });
    }, () => open(back));
  }

  function render(state, back, { range = { ...dateRange(), ...(state.active ? { from:state.active.from } : {}) }, message = "", reviewOpen = false, reasonsOpen = false, scroll = 0 } = {}) {
    let running = false;
    let paused = false;
    let refreshAutomatic;
    const form = show(html`<form id="qbCustomerHistory" class="wi-sheet wi-wide qb-history-sheet">${title("QuickBooks customer history", context(state))}
      <div class="wi-body"><p class="hint">Read historical sales from the connected Live company.${state.realmId ? html` <span class="qb-history-company-id">Live company #${state.realmId}</span>` : ""}</p>
      ${!state.connected ? html`<div class="wi-draft-banner"><strong>Live connection needed</strong><span>Connect the Live QuickBooks company to read or publish a preview.</span></div>` : ""}
      ${message ? html`<p class="qb-history-notice" role="status">${message}</p>` : ""}
      ${state.automation?.enabled ? "" : automaticHistory(state)}
      <div class="wi-settings-grid qb-history-main">${state.automation?.enabled ? automaticHistory(state) : previewControls(state, range)}${visibility(state)}</div>
      ${state.automation?.enabled ? "" : reconciliation(state.draft, state.connected, reviewOpen)}
      ${state.connected && !state.automation?.enabled ? html`<section class="wi-section wi-form-section qb-history-panel" aria-labelledby="qbHistoryLinks">
        <h3 id="qbHistoryLinks">Customer ownership</h3><p class="hint">Use an explicit link for a known trading name or unusual account. Automatic history checks other businesses for you.</p>
        ${action("Confirm customer link", "qh-mapping")}</section>` : state.connected ? "" : action("Open Live connection", "qh-connect")}
      ${state.connected ? html`<div class="group"><button class="item qb-reference-row qb-history-checks-link" type="button" data-sheet="qh-checks">
        <span class="tx"><b>Review history checks</b><span>QuickBooks updates, historical customer links and monthly comparisons</span></span>${svg("chev")}</button></div>` : ""}
      </div>${footer(null, "Back to QuickBooks")}</form>`, async (pressed, element, current) => {
      if (pressed === "qh-pause") { paused = true; return; }
      if (running) return;
      if (pressed === "qh-matches" || pressed === "qh-withheld") {
        const source = element.dataset.source;
        const run = source === "active" || source === "withheld" ? state.active : state.draft?.state === "ready" ? state.draft : null;
        if (!run) return;
        const restore = { range, reviewOpen: current.querySelector(".qb-history-review")?.open,
          reasonsOpen: current.querySelector(".qb-history-reasons")?.open, scroll: current.querySelector(".wi-body").scrollTop };
        if (pressed === "qh-withheld") {
          try {
            await window.SCAdminAssets.load("qb-history-withheld");
            if (!current.isConnected) return;
            const overview = async () => (await open(back,restore))?.querySelector('[data-sheet="qh-withheld"]')?.focus({preventScroll:true});
            const read = (origin, params) => readHistoryPage(origin, {source,back}, "withheld", params);
            await window.WholesaleQuickBooksWithheld({html,svg,show,title,footer,money,stamp,formatDay,formatCount,countLabel,kinds,
              period,action,read,cancel:cancelHistoryRead})(current,run,context(state),overview);
          } catch (error) {
            if (current.isConnected) current.querySelector("#wiError").textContent=error.message;
          }
          return;
        }
        const overview = () => {
          render(state, back, restore).querySelector(`[data-sheet="qh-matches"][data-source="${source}"]`)?.focus({ preventScroll: true });
        };
        await openMatches(current, run, { company: context(state), source, overview, back });
        return;
      }
      matchReads.get(current)?.abort();
      if (pressed === "qh-checks") {
        const restore = {range, reviewOpen:current.querySelector(".qb-history-review")?.open,
          reasonsOpen:current.querySelector(".qb-history-reasons")?.open, scroll:current.querySelector(".wi-body").scrollTop};
        await busy(current, async () => {
          await window.SCAdminAssets.load("qb-history-checks");
          if (!current.isConnected) return;
          if (typeof window.WholesaleQuickBooksHistoryChecks !== "function") throw new Error("History checks could not load. Reload Admin and try again.");
          const returnToHistory = async () => {
            const view = await open(back,restore);
            view?.querySelector('[data-sheet="qh-checks"]')?.focus({preventScroll:true});
          };
          const chooseBusiness = (selection, choose, cancel) => pickCustomer(state, "local", selection, choose, cancel);
          window.WholesaleQuickBooksHistoryChecks({api, html, raw, svg, show, title, footer, field, busy, money, stamp, day,
            company:context(state), state, returnToHistory, chooseBusiness, notice:denied => historyNotice(back, denied)}).open();
        });
        return;
      }
      if (pressed === "qh-refresh" && refreshAutomatic) { await refreshAutomatic(true); return; }
      if (pressed === "qh-continue") { await continueReading(); return; }
      if (pressed === "qh-publish" || pressed === "qh-discard") { confirm(state, back, pressed === "qh-publish"); return; }
      await busy(current, async () => {
        if (pressed === "qh-automatic") {
          const enabled = !state.automation.enabled;
          const from = state.draft?.from || current.querySelector("#qbHistoryFrom")?.value || state.active?.from || range.from;
          const result = await history("POST","/automation",{enabled,from,realmId:state.realmId,
            connectionVersion:state.connectionVersion,ifVersion:state.automation.version});
          const updated = render(result,back,{range,message:enabled?"Automatic history enabled.":"Automatic history stopped."});
          updated.querySelector('[data-sheet="qh-automatic"]')?.focus({preventScroll:true});
        }
        if (pressed === "qh-connect") await connect(() => open(back));
        if (pressed === "qh-mapping") editLink(state, back, { remote: element.dataset.remote ? { id: element.dataset.remote, name: element.dataset.name } : null });
        if (pressed === "qh-refresh") await open(back);
        if (pressed === "qh-more" && state.draft?.state === "ready") {
          const draft = state.draft;
          const offset = draft.review?.length || 0;
          const params = new URLSearchParams({ id: draft.id, offset, environment: "production" });
          const page = await api("GET", root + "/history/review?" + params);
          if (!page.review.length && page.reviewTotal > offset) throw new Error("Couldn’t load more excluded records. Refresh the preview and try again.");
          const updated = render({ ...state, draft: { ...draft, review: [...draft.review, ...page.review], reviewTotal: page.reviewTotal } }, back,
            { range, reviewOpen: true, scroll: current.querySelector(".wi-body").scrollTop });
          const firstNew = updated.querySelectorAll(".qb-history-review-row")[offset];
          if (firstNew) { firstNew.tabIndex = -1; firstNew.focus(); }
        }
        if (pressed === "submit") {
          const from = current.querySelector("#qbHistoryFrom")?.value, to = current.querySelector("#qbHistoryTo")?.value;
          if (!from || !to) return;
          if (from > to) throw new Error("Choose an end date on or after the start date.");
          const result = await history("POST", "/start", { from, to });
          const nextForm = render(result, back, { range: { from, to } });
          if (nextForm.isConnected && !document.hidden) nextForm.querySelector('[data-sheet="qh-continue"]')?.click();
        }
        if (pressed === "qh-visibility") {
          const key = element.dataset.setting;
          if (!state.active || !["insights", "customers"].includes(key)) return;
          const settings = { insights: Boolean(state.insights), customers: Boolean(state.customers), [key]: !state[key] };
          try {
            const result = await history("POST", "/visibility", { id: state.active.id, version: state.version, ...settings });
            const updated = render(result, back, { range, message: "History visibility updated.", reviewOpen: current.querySelector(".qb-history-review")?.open,
              scroll: current.querySelector(".wi-body").scrollTop });
            updated.querySelector(`[data-setting="${key}"]`)?.focus({ preventScroll: true });
          } catch (error) {
            if (error.status !== 409) throw error;
            render(await history("GET"), back, { message: "History changed in another window. Review the current settings before changing them again." });
          }
        }
      });
    }, () => { matchReads.get(form)?.abort(); return back(); });
    const reasons = form.querySelector(".qb-history-reasons");
    if (reasons) reasons.open = reasonsOpen;
    form.querySelector(".wi-body").scrollTop = scroll;
    form.querySelector(".wi-close")?.setAttribute("aria-label", "Close history review");
    if (state.automation?.enabled) {
      const available = () => form.isConnected && !form.dataset.wiBusy && !matchReads.has(form) && !document.hidden;
      const phase = form.querySelector("[data-qh-phase]"), detail = form.querySelector("[data-qh-detail]");
      const retry = form.querySelector("[data-qh-retry]"), refresh = form.querySelector('[data-sheet="qh-refresh"]');
      const setText = (node, value) => { if (node.textContent !== value) node.textContent = value; };
      let timer, checking = false, refreshPublished = false, delay = 30_000;
      refreshAutomatic = async (manual = false) => {
        if (manual && state.active) refreshPublished = true;
        if (checking) return;
        clearTimeout(timer);
        checking = true;
        try {
          if (!available()) return;
          if (manual) {
            refresh.setAttribute("aria-disabled", "true");
            refresh.textContent = "Refreshing…";
          }
          // Published evidence can change between daily runs when a ledger entry or uploaded report changes.
          const full = refreshPublished;
          const next = await history("GET", full ? "" : "/progress");
          if (!available()) return;
          if (!full && ((state.active && !next.active) || next.realmId !== state.realmId || (state.connected && !next.connected))) {
            const notice = historyNotice(back, false);
            await busy(notice, () => open(back));
            return;
          }
          if (refreshPublished || next.active?.id !== state.active?.id || next.version !== state.version ||
              next.automation.version !== state.automation.version || next.automation.enabled !== state.automation.enabled ||
              next.connected !== state.connected || next.connectionVersion !== state.connectionVersion) {
            const complete = full ? next : await history("GET");
            if (!available()) return;
            const focused = document.activeElement, position = form.querySelector(".wi-body").scrollTop;
            const nextForm = render(complete, back, { range, scroll:position, reasonsOpen: reasons?.open });
            if (focused?.matches(".qb-history-reasons > summary")) nextForm.querySelector(".qb-history-reasons > summary")?.focus({preventScroll: true});
            if (form.contains(focused) && focused.dataset.sheet) {
              Array.from(nextForm.querySelectorAll("[data-sheet]")).find(button => !button.disabled &&
                button.dataset.sheet === focused.dataset.sheet && button.dataset.setting === focused.dataset.setting &&
                button.dataset.source === focused.dataset.source && button.classList.contains("wi-close") === focused.classList.contains("wi-close"))
                ?.focus({ preventScroll:true });
            }
            return;
          }
          const copy = progressCopy(next);
          setText(phase, copy.heading);
          setText(detail, copy.detail);
          detail.hidden = !copy.detail;
          phase.parentElement.dataset.qhTone = copy.tone;
          const meter = form.querySelector("[data-qh-meter]");
          meter.hidden = !copy.total;
          meter.max = copy.total || 1;
          meter.value = copy.read || 0;
          retry.hidden = true;
          delay = 30_000;
        } catch (error) {
          if (available()) {
            if (error.status === 403) { historyNotice(back, true); return; }
            delay = Math.min(delay * 2, 300_000);
            setText(retry, "Showing the last available status. Another check will run automatically.");
            retry.hidden = false;
          }
        } finally {
          checking = false;
          refreshPublished = false;
          if (form.isConnected) {
            refresh.removeAttribute("aria-disabled");
            refresh.textContent = "Refresh status";
            timer = setTimeout(refreshAutomatic, delay);
          }
        }
      };
      timer = setTimeout(refreshAutomatic, delay);
    }

    async function continueReading() {
      if (!state.connected || state.draft?.state !== "reading") return;
      const progress = form.querySelector("[data-qh-progress]");
      const pause = form.querySelector('[data-sheet="qh-pause"]');
      const more = form.querySelector('[data-sheet="qh-continue"]');
      const error = form.querySelector("#wiError");
      const controls = Array.from(form.querySelectorAll('[data-sheet]:not([data-sheet="wi-back"], [data-sheet="qh-pause"], [data-sheet="qh-continue"])')).map(button => [button, button.disabled]);
      let previous = state.draft;
      running = true;
      paused = false;
      error.textContent = "";
      more.hidden = true;
      pause.hidden = false;
      controls.forEach(([button]) => { button.disabled = true; });
      const returnFocus = document.activeElement === more || document.activeElement === document.body;
      if (returnFocus) pause.focus({ preventScroll: true });
      try {
        while (!paused && form.isConnected && !document.hidden) {
          const result = await history("POST", "/next", { id: previous.id });
          if (!form.isConnected) return;
          const draft = result.draft;
          if (draft?.id !== previous.id || draft.state !== "reading" || !result.connected) { render(result, back); return; }
          state = result;
          progress.textContent = `${draft.stage} · ${countLabel(draft.checked, "record checked", "records checked")}`;
          if (previous.checked === draft.checked && previous.stage === draft.stage) {
            error.textContent = "No new progress yet. Wait a moment and continue reading or refresh the preview status.";
            return;
          }
          previous = draft;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        if (form.isConnected) progress.textContent = `Paused · ${previous.stage} · ${countLabel(previous.checked, "record checked", "records checked")}`;
      } catch (problem) {
        if (form.isConnected) {
          if (problem.code === "quickbooks_history_incomplete") {
            error.textContent = problem.message;
          } else {
            error.textContent = problem.status === 409 ? problem.message : `${problem.message} Continue reading or refresh the preview status.`;
          }
        }
      } finally {
        running = false;
        pause.hidden = true;
        more.hidden = false;
        controls.forEach(([button, disabled]) => { button.disabled = disabled; });
        if (form.isConnected && returnFocus && (document.activeElement === pause || document.activeElement === document.body)) more.focus({ preventScroll: true });
      }
    }
    return form;
  }

  function historyNotice(back, denied) {
    return show(html`<form class="wi-sheet wi-choice">${title(denied ? "Admin access required" : "History has changed")}
      <div class="wi-body wi-section"><p>${denied ? "Your account no longer has access to QuickBooks history." : "The previous snapshot is no longer available. Refresh to see the current history."}</p>
      ${denied ? "" : action("Refresh history", "qh-reopen")}</div>${footer(null, denied ? "Return to Admin" : "Back to QuickBooks")}</form>`,
      async (pressed, element, form) => { if (pressed === "qh-reopen") await busy(form, () => open(back)); },
      denied ? () => location.reload() : back);
  }

  async function readHistoryPage(origin, navigation, path, params) {
    if (matchReads.has(origin)) return;
    const controller = new AbortController();
    matchReads.set(origin, controller);
    const loading = origin.querySelector(`[data-qh-loading="${navigation.source}"]`);
    const search = origin.querySelector("#qbHistoryMatchSearch");
    const feedback = origin.querySelector("#wiError");
    feedback.textContent = "";
    loading.hidden = false;
    if (search) search.readOnly = true;
    let page;
    try { page = await api("GET", root + "/history/" + path + "?" + params, undefined, controller.signal); }
    catch (error) {
      if (!origin.isConnected || controller.signal.aborted) return;
      if (error.status === 401 || error.status === 403 || error.status === 409) {
        historyNotice(navigation.back, error.status !== 409);
        return;
      }
      if (path === "withheld" && error.status === 503) {
        feedback.textContent = "Withheld documents are temporarily unavailable. Try again shortly.";
        return;
      }
      feedback.textContent = error.status === 503 ? (search
        ? "Matched transactions are temporarily unavailable. The previous results are still shown. Try the search or page again shortly."
        : "Matched transactions are temporarily unavailable. Try opening them again shortly.") : error.message;
      return;
    } finally {
      if (matchReads.get(origin) === controller) {
        matchReads.delete(origin);
        loading.hidden = true;
        if (search) search.readOnly = false;
      }
    }
    if (origin.isConnected && !controller.signal.aborted) return page;
  }

  async function openMatches(origin, run, navigation, offset = 0, query = "") {
    const params = new URLSearchParams({ environment: "production", id: run.id, offset });
    if (query) params.set("q", query);
    const page = await readHistoryPage(origin, navigation, "matches", params);
    if (!page) return;
    const shown = page.matches.length ? `${formatCount(offset + 1)}–${formatCount(offset + page.matches.length)} of ${countLabel(page.total, "matched transaction", "matched transactions")}` : "No matched transactions found";
    const form = show(html`<form id="qbHistoryMatches" class="wi-sheet wi-wide qb-history-sheet">${title("Matched transactions", navigation.company)}
      <div class="wi-body"><section class="wi-section" aria-label="Search matched transactions">
        <p class="qb-history-period">${period(run)}</p><p class="hint">Check the business and both customer IDs against the original QuickBooks transaction.</p>
        <div class="qb-history-match-search">${field("Search matches", html`<input id="qbHistoryMatchSearch" type="search" value="${query}" maxlength="120" placeholder="Business, reference or customer ID">`)}<button class="btn" type="submit">Search</button></div>
        <p class="hint" role="status">${shown}</p>
        <p class="hint" data-qh-loading="${navigation.source}" role="status" hidden>Loading matched transactions…</p>
      </section>
      ${page.matches.length ? html`<ul class="qb-history-review-rows group">${page.matches.map(row => html`<li class="qb-history-match-row">
        <div><strong>${row.business}</strong>${row.method ? html`<span class="hint">${({"name":"Business name","email":"Verified email","name-email":"Business name and verified email","confirmed":"Confirmed customer ID","remembered":"Previously matched customer ID","alias-reviewed":"Verified historical customer ID","alias-merge":"Verified QuickBooks customer merge","alias-invoice":"Verified invoice history"})[row.method] || ""}${row.uploadedReport ? " · Also in an uploaded report" : ""}</span>` : ""}<span class="hint">${kinds[row.kind] || row.kind}${row.number ? " · " + row.number : ""} · ${formatDay(row.day)}</span>
          <dl><div><dt>Strangers ID</dt><dd>${row.localId}</dd></div><div><dt>QuickBooks customer ID</dt><dd>${row.remoteCustomer}</dd></div></dl>
        </div><div class="qb-history-match-amount"><strong>${money(row.netPence)}</strong><span class="hint">Net</span></div>
      </li>`)}</ul>` : ""}
      ${offset > 0 || page.nextOffset != null ? html`<div class="wi-quick-actions" role="group" aria-label="Matched transaction pages">${offset > 0 ? action("Previous page", "qh-match-previous") : ""}${page.nextOffset != null ? action("Next page", "qh-match-next") : ""}</div>` : ""}
      </div>${footer(null, "Back to history")}</form>`, async (pressed, element, current) => {
      if (pressed === "submit") await openMatches(current, run, navigation, 0, current.querySelector("#qbHistoryMatchSearch").value.trim());
      if (pressed === "qh-match-previous") await openMatches(current, run, navigation, Math.max(0, offset - 30), query);
      if (pressed === "qh-match-next" && page.nextOffset != null) await openMatches(current, run, navigation, page.nextOffset, query);
    }, () => { matchReads.get(form)?.abort(); navigation.overview(); });
    form.querySelector(".wi-close")?.setAttribute("aria-label", "Close matched transactions");
    return form;
  }

  function editLink(state, back, selection = {}) {
    const { local, remote, receipt, finish, suggestedLocalId, onSuggestionChanged, forCredit, ownershipGroup, privateValue = value => value } = selection;
    const suggestedByEmail = Boolean(receipt && local?.evidence === "email");
    const suggestedByName = Boolean(receipt && local && !suggestedByEmail && local.id === suggestedLocalId);
    return show(html`<form id="qbHistoryCustomerLink" class="wi-sheet wi-choice w-sensitive">${title(forCredit ? "Verify ownership for credit" : "Confirm customer ownership", context(state))}
      <div class="wi-body wi-section"><p>${forCredit ? "Verify that the QuickBooks customer belongs to this wholesale business before using its unapplied credit."
        : ownershipGroup ? `Check that this QuickBooks customer belongs to the selected wholesale business. The link applies to all ${formatCount(ownershipGroup.count)} affected receipts.`
        : receipt ? "Check that the QuickBooks customer from this receipt belongs to the selected wholesale business." : "Check these IDs belong to the same business. A matching preview is recalculated when you save."}</p>
      ${suggestedByName ? html`<p class="hint">The wholesale business was suggested by name. Check the customer IDs before confirming.</p>` : ""}
      ${suggestedByEmail ? html`<p class="hint">A verified email match suggests this business. Check the customer IDs before confirming.</p>` : ""}
      ${state.active ? html`<p class="hint">Saving a new link pauses the current published history until a new snapshot is reviewed and enabled.</p>` : ""}
      <div class="group qb-link-group">
        <button class="item qb-reference-row" type="button" data-sheet="qh-choose-local"><span class="tx"><b>${local ? privateValue(local.name || "Unnamed business") : "Choose a wholesale business"}</b>${local ? html`<span>Strangers ID ${privateValue(local.id)}</span>${receipt ? wholesaleIdentity(local, privateValue) : ""}` : ""}</span>${svg("chev")}</button>
        ${receipt ? html`<div class="item qb-reference-row"><span class="tx"><b>${privateValue(remote.name)}</b><span>QuickBooks customer ${privateValue("#" + remote.id)}</span></span></div>`
          : html`<button class="item qb-reference-row" type="button" data-sheet="qh-choose-remote"><span class="tx"><b>${remote?.name || "Choose a Live QuickBooks customer"}</b>${remote ? html`<span>QuickBooks customer #${remote.id}</span>` : ""}</span>${svg("chev")}</button>`}
      </div>
      ${local && remote ? html`<label class="wi-check"><input id="qbHistoryLinkReview" type="checkbox" required><span>I confirm these records belong to the same business.</span></label>` : ""}
      </div>${footer(local && remote ? forCredit ? "Verify ownership" : "Save confirmed link" : null, ownershipGroup ? "Back to affected receipts" : receipt ? "Back to receipt" : "Back to preview")}</form>`, async (pressed, element, form) => {
      await busy(form, async () => {
        if (pressed === "qh-choose-local") await pickLink(state, back, selection, "local");
        if (pressed === "qh-choose-remote") await pickLink(state, back, selection, "remote");
        if (pressed === "submit" && local && remote && form.querySelector("#qbHistoryLinkReview").checked) {
          let result;
          try {
            result = await history("PUT", "/customer-link", { localId: local.id, quickbooksId: remote.id,
              ifVersion: state.mappingVersion, connectionVersion: state.connectionVersion, linkVersion: state.linkVersion,
              confirmed: true, ...(receipt || {}), ...(suggestedByName ? { suggestedByName: true } : {}),
              ...(suggestedByEmail ? { suggestedByEmail: true } : {}),
              ...(ownershipGroup ? { receiptOwnershipGroup: true } : {}) });
          } catch (problem) {
            if (!(suggestedByName || suggestedByEmail) || problem.status !== 409 || problem.code !== "quickbooks_receipt_suggestion_changed") throw problem;
            onSuggestionChanged();
            const review = editLink(state, back, { ...selection, local: undefined, suggestedLocalId: undefined, ownerCandidates: [] });
            review.querySelector("#wiError").textContent = problem.message;
            return;
          }
          if (finish) await finish();
          else render(result, back, { range: state.draft || dateRange(), message: result.draft ? "Customer link confirmed. Review the updated preview." : "Customer link confirmed. Start a preview to check eligible records." });
        }
      });
    }, receipt ? back : () => open(back));
  }

  function pickLink(state, back, selection, side) {
    const receiptReview = side === "local" && selection.receipt ? {
      remote: selection.remote, searchName: selection.searchName, ownerCandidates: selection.ownerCandidates,
      back, backLabel: selection.ownershipGroup ? "Back to affected receipts" : "Back to receipt",
    } : null;
    return pickCustomer(state, side, selection[side], (option, candidate) => editLink(state, back, {
      ...selection, [side]: option,
      ...(side === "local" && !candidate ? { suggestedLocalId: undefined } : {}),
    }), () => editLink(state, back, selection), { privateValue: selection.privateValue, receiptReview });
  }

  const ownerEvidence = { trading: "Trading or company name", alias: "Verified historical customer ID", email: "Verified email match" };
  const wholesaleIdentity = (option, privateValue) => html`
    ${option.quickbooksName ? html`<span>QuickBooks name ${privateValue(option.quickbooksName)}</span>` : ""}
    ${option.postcode ? html`<span>Postcode ${privateValue(option.postcode)}</span>` : ""}`;

  async function pickCustomer(state, side, selected, choose, cancel, {
    query = "", cursor = "", enteredQuery = query, privateValue = value => value, receiptReview = null,
  } = {}) {
    const origin = document.querySelector("#sheet .wi-sheet"), route = location.href;
    const isLocal = side === "local";
    const params = new URLSearchParams(isLocal ? { q: query } : { kind: "customer", environment: "production" });
    if (receiptReview) params.set("paymentLink", "1");
    if (cursor) params.set("cursor", cursor);
    const results = await api("GET", (isLocal ? "/api/admin/wholesale/customers" : root + "/references") + "?" + params);
    if (route !== location.href || origin && !origin.isConnected) return;
    const options = isLocal ? results.customers.map(({ id, business: name, quickbooksName, postcode }) => ({ id, name, quickbooksName, postcode })) : results.items;
    const candidates = !query && !cursor && receiptReview ? receiptReview.ownerCandidates.map(candidate => {
      const option = options.find(row => row.id === candidate.id);
      return { ...option, id: candidate.id, name: candidate.business, postcode: candidate.postcode || option?.postcode, evidence: candidate.evidence };
    }) : [];
    const candidateIds = new Set(candidates.map(({ id }) => id));
    const otherOptions = options.filter(option => !candidateIds.has(option.id));
    const heading = isLocal ? "Choose a wholesale business" : "Choose a QuickBooks customer";
    const nameQuery = receiptReview ? receiptReview.searchName.slice(0, 120).trim() : "";
    const tradingQuery = /\b(?:trading\s+as|t\/a)\s+(.+)/i.exec(nameQuery)?.[1];
    const shorterQuery = (tradingQuery || nameQuery.split(/\s+[–—-]\s+|\s*\(/, 1)[0]).trim();
    const reloadPicker = changes => pickCustomer(state, side, selected, choose, cancel, { query, enteredQuery, privateValue, receiptReview, ...changes });
    const searchControl = field("Search by business or contact", html`<input id="qbHistoryCustomerSearch" type="search" value="${enteredQuery}" maxlength="120" ${receiptReview ? raw('aria-describedby="qbReceiptPickerHint"') : ""}>`);
    const optionRow = option => html`<button class="item qb-reference-row" type="button" data-sheet="qh-pick" data-id="${option.id}" aria-pressed="${String(selected?.id === option.id)}">
      <span class="tx"><b>${privateValue(option.name || "Unnamed business")}</b><span>${isLocal ? "Strangers ID " : "QuickBooks customer #"}${privateValue(option.id)}</span>
      ${receiptReview ? wholesaleIdentity(option, privateValue) : ""}
      ${receiptReview && ownerEvidence[option.evidence] ? html`<span>${ownerEvidence[option.evidence]}</span>` : ""}</span>${svg("chev")}</button>`;
    return show(html`<form class="wi-sheet wi-choice qb-history-picker${receiptReview ? " qb-receipt-picker" : ""}">${title(heading, context(state))}
      <div class="wi-body">${receiptReview ? html`<div class="wi-section qb-picker-context">
        <p><strong>${privateValue(receiptReview.remote.name)}</strong></p><p class="hint">QuickBooks customer ${privateValue("#" + receiptReview.remote.id)}</p>
        ${nameQuery ? html`<div class="wi-quick-actions">${action("Search QuickBooks name", "qh-search-name")}
          ${shorterQuery && shorterQuery !== nameQuery ? action("Search shorter name", "qh-search-shorter") : ""}</div>` : ""}
      </div>` : ""}
      ${receiptReview ? html`<div class="wi-section qb-picker-search">
        ${enteredQuery ? privateValue(searchControl) : searchControl}<p class="hint" id="qbReceiptPickerHint">Try a trading name, accounts email, postcode or a branch name.</p>
        <div class="wi-quick-actions"><button class="btn soft" type="submit">Search</button>${query ? action("Clear search", "qh-search-clear") : ""}</div>
        ${query && !enteredQuery ? html`<p class="hint">Results for ${privateValue(query)}</p>` : ""}
      </div>` : isLocal ? html`<div class="wi-section">${searchControl}<button class="btn soft" type="submit">Search</button></div>`
        : html`<p class="hint">Compare the account name and QuickBooks customer ID. Only Live customers are shown.</p>`}
      ${candidates.length ? html`<section class="qb-picker-candidates" aria-labelledby="qbPickerCandidateTitle">
        <h3 id="qbPickerCandidateTitle">Possible accounts</h3><p class="hint">Check the details before confirming a link.</p>
        <div class="group qb-link-group">${candidates.map(optionRow)}</div>
      </section>` : ""}
      ${otherOptions.length ? html`<div class="group qb-link-group">${otherOptions.map(optionRow)}</div>`
        : !candidates.length && receiptReview ? html`<section class="wi-section qb-picker-empty">
          <h3>No wholesale businesses found</h3>
          <p class="hint">If this customer only exists in QuickBooks, you can leave the receipt unlinked. It stays in QuickBooks and no wholesale credit is released.</p>
          ${action(receiptReview.backLabel, "qh-return-receipt")}
        </section>` : !candidates.length ? html`<div class="group qb-link-group"><p class="hint">No customers on this page.</p></div>` : ""}
      <div class="wi-quick-actions">${cursor ? action("First page", "qh-first") : ""}${results.nextCursor ? action("Next page", "qh-next") : ""}</div>
      </div>${footer(null, "Back to customer link")}</form>`, async (pressed, element, form) => {
      if (pressed === "qh-pick") {
        const id = element.dataset.id;
        const candidate = candidates.find(item => item.id === id);
        const option = candidate || options.find(item => item.id === id);
        if (option) choose(option, Boolean(candidate));
      }
      if (pressed === "submit" && isLocal) {
        const text = form.querySelector("#qbHistoryCustomerSearch").value.trim();
        await busy(form, () => reloadPicker({ query: text, enteredQuery: text }));
      }
      if (pressed === "qh-search-name" || pressed === "qh-search-shorter" || pressed === "qh-search-clear") {
        const text = { "qh-search-name": nameQuery, "qh-search-shorter": shorterQuery, "qh-search-clear": "" }[pressed];
        await busy(form, () => reloadPicker({ query: text, enteredQuery: "" }));
      }
      if (pressed === "qh-first" || pressed === "qh-next") await busy(form, () => reloadPicker({ cursor: pressed === "qh-next" ? results.nextCursor : "" }));
      if (pressed === "qh-return-receipt" && receiptReview) await busy(form, receiptReview.back);
    }, cancel);
  }

  async function open(back, restore) {
    const origin = document.querySelector("#sheet .wi-sheet"), route = location.href;
    try {
      const state = await history("GET");
      if ((!origin || origin.isConnected) && route === location.href) return render(state, back, restore);
    } catch (error) {
      if (route !== location.href || origin && !origin.isConnected) return;
      if (error.status === 403) return historyNotice(back, true);
      if (error.status === 503) throw new Error("Customer history is temporarily unavailable. Try opening it again shortly.");
      throw error;
    }
  }
  async function openLinks(back) {
    const route = location.href;
    const [state] = await Promise.all([history("GET"), window.SCAdminAssets.load("qb-history-checks")]);
    if (route !== location.href) return;
    if (!state.connected) return render(state, back);
    const chooseBusiness = (selection, choose, cancel) => pickCustomer(state, "local", selection, choose, cancel);
    return window.WholesaleQuickBooksHistoryChecks({ api, html, raw, svg, show, title, footer, field, busy, money, stamp, day,
      company: context(state), state, returnToHistory: back, chooseBusiness, notice: denied => historyNotice(back, denied) }).openLinks();
  }
  async function openReceiptLink({ receipt, company, ownershipGroup }, back, finish, { privateValue, forCredit, ignoreSuggestion, onSuggestionChanged }) {
    // Open the panel straight away: reading the Live company can take a few seconds (the owner's report, 12 Dec 2026).
    const backLabel = ownershipGroup ? "Back to affected receipts" : receipt ? "Back to receipt" : "Back to preview";
    const loading = show(html`<form id="qbHistoryLinkLoading" class="wi-sheet wi-choice" aria-busy="true">${title(forCredit ? "Verify ownership for credit" : "Confirm customer ownership", "Live QuickBooks company")}
      <div class="wi-body wi-section"><p class="hint" role="status" data-qh-link-loading>Loading wholesale businesses…</p></div>${footer(null, backLabel)}</form>`, async () => {}, back);
    let state;
    try { state = await history("GET"); }
    catch (problem) {
      if (!loading?.isConnected) return;
      loading.removeAttribute("aria-busy");
      loading.querySelector("[data-qh-link-loading]").textContent = problem.message || "Couldn't load the wholesale businesses. Go back and try again.";
      return;
    }
    if (!loading?.isConnected) return;
    if (!state.connected || state.realmId !== company.realmId || company.environment !== "production" || !remoteId(receipt.customerId)) {
      loading.removeAttribute("aria-busy");
      loading.querySelector("[data-qh-link-loading]").textContent = "Reopen this receipt in the confirmed Live QuickBooks company.";
      return;
    }
    return editLink(state, back, {
      ...(!ownershipGroup && !ignoreSuggestion && receipt.matchedAccountId && receipt.matchedAccountName ? {
        local: { id: receipt.matchedAccountId, name: receipt.matchedAccountName }, suggestedLocalId: receipt.matchedAccountId,
      } : {}),
      remote: { id: receipt.customerId, name: receipt.customerName || "QuickBooks customer" },
      searchName: receipt.customerName || "",
      ownerCandidates: ignoreSuggestion ? [] : receipt.ownerCandidates || [],
      receipt: { realmId: company.realmId, receiptId: receipt.paymentId, receiptVersion: receipt.version },
      finish, privateValue, forCredit, ownershipGroup, onSuggestionChanged,
    });
  }
  return { open, openLinks, openReceiptLink };
};
