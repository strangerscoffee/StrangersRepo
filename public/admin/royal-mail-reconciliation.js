// Manual observations are stored only in the comparison report.
export function mountTrackingReconciliation(host, { api, html, put }) {
  const path = "/api/admin/wholesale/royal-mail/reconciliation";
  const states = { awaiting:"Expecting the parcel", custody:"Royal Mail has the parcel", delivered:"Delivered", exception:"Delivery exception", returned:"Returned to sender", "return-delivery-review":"Delivered scan after a return", unclear:"Unknown or unavailable" };
  const pageStates = { awaiting:"Expecting the parcel", "in-transit":"In transit", "out-for-delivery":"Out for delivery", delivered:"Delivered", exception:"Delivery exception", returned:"Returned to sender", "return-delivery-review":"Delivered scan after a return" };
  const dispatch = { ready:"Ready", manual:"Manual override", public:"Automatic · public tracking", official:"Earlier carrier scan", other:"Recorded dispatch" };
  const stamp = time => new Date(time).toLocaleString("en-GB", {dateStyle:"short",timeStyle:"short",timeZone:"Europe/London"});
  const duration = ms => ms == null ? "No timed comparisons" : ms < 60_000 ? "Under one minute" :
    ms < 3_600_000 ? Math.round(ms / 60_000) + " min" : (ms / 3_600_000).toFixed(1) + " h";
  const utcDay = new Intl.DateTimeFormat("en-GB", {day:"numeric",month:"short",year:"numeric",timeZone:"UTC"});
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let state, pending = false;
  function row(s) {
    return html`<li><div class="rm-check-description"><h3>${s.number}${s.box ? " · Box " + s.box : ""}</h3>
      ${s.reviewedAt ? html`<p>Click &amp; Drop: ${states[s.carrier]}. Monitor: ${pageStates[s.observed] || "No matched observation"}. Order: ${dispatch[s.dispatch]}.</p>
        <p>${s.confirmedFalse ? "Verified incorrect automatic dispatch. " : s.dispatchConflict ? "Possible incorrect automatic dispatch. " : ""}${s.missedCustody ? "Custody missing at comparison. " : ""}${s.missedDelivery ? "Delivery missing at comparison. " : ""}Compared ${stamp(s.reviewedAt)} UK.</p>` :
        html`<details><summary>Compare with Click &amp; Drop</summary>
          <form class="rm-check-run" data-review="${s.id}">
            <label class="field"><span class="fl">Tracking status for this box</span><select required name="status"><option value="">Choose a verified status</option>
              ${Object.entries(states).map(([k,v]) => html`<option value="${k}">${v}</option>`)}</select></label>
            <label class="field"><span class="fl">First physical scan time, if shown (${zone})</span><input type="datetime-local" name="scan"></label>
            <label class="rm-sample-toggle" hidden><input type="checkbox" name="incorrect">I separately verified this automatic dispatch was incorrect.</label>
            <button class="btn sm soft" type="submit">Save comparison</button>
          </form></details>`}
      </div></li>`;
  }
  const stat = (label,value) => html`<li><div class="rm-check-description"><h3>${label}</h3></div><strong>${value}</strong></li>`;
  function browserTime(ms) {
    if (ms > 0 && ms < 1000) return "Under 1 s";
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return seconds + " s";
    const remainder = seconds % 60;
    return Math.floor(seconds / 60) + " min" + (remainder ? " " + remainder + " s" : "");
  }
  function usageDetails(monitor) {
    const daily = monitor.dailyUsage ?? [];
    return html`<details><summary>Monitor usage</summary>
      <p>${monitor.matched} matched readings from ${monitor.lookups} lookups. Browser time: ${(monitor.browserMs / 1000).toLocaleString("en-GB")} s${monitor.metered < monitor.lookups ? " (partial)" : ""}. Cloudflare supplied durations for ${monitor.metered} of ${monitor.lookups} lookups.</p>
      <h3>Daily Browser Run usage (UTC)</h3>
      <p>Cloudflare’s free plan allows 10 browser minutes per UTC day. The figures here cover the parcel tracker. Use the Cloudflare Browser Run dashboard for account-wide usage and your plan’s allowance.</p>
      ${daily.length ? html`<ul class="rm-check-list" aria-label="Daily parcel tracking usage">${daily.map(day => html`
        <li><div class="rm-check-description"><h3><time datetime="${day.day}">${utcDay.format(new Date(day.day + "T00:00:00Z"))}</time></h3>
          <p>${day.matched} of ${day.lookups} lookups matched. ${day.metered} of ${day.lookups} had durations.</p></div>
          <strong>${day.metered ? browserTime(day.browserMs) + (day.metered < day.lookups ? " (partial)" : "") : "No duration reported"}</strong></li>`)}
      </ul>` : html`<p>No daily usage has been recorded yet.</p>`}
    </details>`;
  }
  function draw() {
    const {summary:m,monitor} = state;
    put(host,html`<p>Select physical boxes from the collection manifest before looking at tracking. Compare each reference in <a href="https://business.parcel.royalmail.com/" target="_blank" rel="noopener noreferrer">Click &amp; Drop Tracking</a>. A saved comparison records what each source showed at that moment.</p>
      <h3>${state.days} of 5 collection days · ${m.reviewed} of ${state.samples.length} boxes compared</h3>
      ${state.connected ? html`<form class="rm-check-run" data-add>
        <label class="field"><span class="fl">Actual collection date (UK)</span><input type="date" name="day" max="${state.today}" value="${state.today}" required></label>
        <label class="field"><span class="fl">Tracking reference from the collected box</span><input name="number" required maxlength="21" autocomplete="off" autocapitalize="characters" spellcheck="false"></label>
        <button class="btn sm soft" type="submit">Add sampled box</button></form>` : html`<p>Connect the booking account in Shipping settings to record a sample.</p>`}
      <p data-message role="status"></p>
      ${state.samples.length ? html`<ul class="rm-check-list">
        ${stat("Missed custody at comparison",m.missed)}${stat("Missed delivery at comparison",m.missedDelivery)}
        ${stat("Possible incorrect automatic dispatches",m.conflicts)}${stat("Verified incorrect automatic dispatches",m.falseDispatches)}
        ${stat("Manual overrides",m.manual)}${stat("Longest delay from first carrier scan to observed custody",duration(m.longestDelay))}
        ${stat("Boxes with both custody times",m.timed)}${stat("Oldest matched observation at comparison",duration(m.oldestObservation))}
        ${stat("Reviewed boxes without a matched observation",m.neverObserved)}</ul>
        ${[...new Set(state.samples.map(s => s.collectionDay))].map(day => html`<h3>${day}</h3><ul class="rm-check-list">${state.samples.filter(s => s.collectionDay === day).map(row)}</ul>`)}` : ""}
      ${monitor ? usageDetails(monitor) : ""}`);
  }
  async function run(method, body) {
    if (pending) return;
    pending = true;
    host.setAttribute("aria-busy","true");
    try {
      const update = await api(method,path,body);
      if (host.isConnected) { state = update; draw(); if (method === "POST") host.querySelector("[data-message]").textContent = "Saved."; }
    } catch (error) {
      if (host.isConnected) {
        if (!state) put(host,html`<p data-message role="alert"></p><button type="button" class="btn sm soft" data-retry>Retry</button>`);
        host.querySelector("[data-message]").textContent = error.message || "Could not read the comparison. Try again.";
      }
    } finally { pending = false; host.removeAttribute("aria-busy"); }
  }
  host.addEventListener("click", event => { if (event.target.closest("[data-retry]")) run("GET"); });
  host.addEventListener("change", event => {
    if (event.target.name === "status") {
      const checkbox = event.target.form.elements.incorrect, scan = event.target.form.elements.scan;
      checkbox.parentElement.hidden = event.target.value !== "awaiting";
      if (checkbox.parentElement.hidden) checkbox.checked = false;
      scan.disabled = !["custody","delivered"].includes(event.target.value);
      if (scan.disabled) scan.value = "";
    }
  });
  host.addEventListener("submit", event => {
    event.preventDefault();
    const form = event.target, data = new FormData(form);
    if (form.hasAttribute("data-add")) run("POST",{action:"sample",day:data.get("day"),number:data.get("number")});
    else run("POST",{action:"review",id:form.dataset.review,status:data.get("status"),
      firstScanAt:data.get("scan") ? new Date(data.get("scan")).getTime() : null, confirmedFalse:data.has("incorrect")});
  });
  put(host,html`<p role="status">Loading collection checks…</p>`);
  run("GET");
}
