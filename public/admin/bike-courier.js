// Admin → Wholesale → Bike courier. All provider requests and credentials stay on the server.
window.WholesaleBikeCourier = function ({ api, html, raw, svg, openSheet, closeSheet, reload, toast, confirmAction }) {
  const base = "/api/admin/wholesale/bike-courier";
  const dates = new Intl.DateTimeFormat("en-GB", { dateStyle:"medium", timeStyle:"short", timeZone:"Europe/London" });
  const statuses = { pending:"Queued", sending:"Sending", accepted:"Accepted by WhatsApp", failed:"Failed", unknown:"Check with courier", cancelled:"Cancelled" };
  const pill = (text, tone = "") => html`<span class="pill ${tone}">${text}</span>`;
  const disabled = condition => condition ? raw("disabled") : "";
  let settings;
  async function view(read) {
    const [s, history] = await Promise.all([read(base), read(base + "/notifications").catch(() => null)]);
    settings = s;
    const url = new URL(location.href), callback = url.searchParams.get("bike_connection");
    if (callback) {
      url.searchParams.delete("bike_connection");
      window.history.replaceState(window.history.state, "", url);
    }
    const notices = { cancelled:"WhatsApp connection cancelled.", failed:"WhatsApp could not connect. Check the app settings and try again.", expired:"The connection link expired. Start a new connection." };
    const notice = Object.hasOwn(notices, callback) && notices[callback];
    const list = history?.notifications;
    return html`<div class="w-bike-layout" id="wBikeSettings">
      ${notice ? html`<p class="callout" role="status">${svg("warn")}${notice}</p>` : ""}
      <section class="glass w-bike-panel w-bike-connection" aria-labelledby="wBikeConnection">
        <header><span class="ic acc">${svg("mail")}</span><div><h2 id="wBikeConnection">WhatsApp Business</h2><p class="hint">${s.connected ? s.sender || "Business sender connected" : "Connect the business number that sends courier updates."}</p></div>
        ${pill(s.connected ? "Connected" : "Disconnected", s.connected ? "ok" : "")}</header>
        ${!s.configured ? html`<p class="callout">${svg("warn")}<span>Finish the Meta app and sender setup in the deployment settings to enable the connection.</span></p>` : ""}
        ${!s.connected && s.redirectUri ? html`<details class="w-bike-callback"><summary>OAuth callback address</summary><p class="hint">Add this exact address to the Meta app’s valid OAuth redirect URIs.</p><code>${s.redirectUri}</code></details>` : ""}
        ${s.expiresAt > 0 ? html`<p class="hint">Connection expires ${dates.format(s.expiresAt)} UK time.</p>` : ""}
        <div class="w-bike-actions"><button class="btn" type="button" data-act="wh-bike-connect" ${disabled(!s.configured)}>${s.connected ? "Reconnect" : "Connect WhatsApp"}</button>
        ${s.connected ? html`<button class="btn soft" type="button" data-act="wh-bike-disconnect">Disconnect</button>` : ""}</div>
      </section>
      <section class="glass w-bike-panel" aria-labelledby="wBikeRecipient">
        <header><h2 id="wBikeRecipient">Courier notifications</h2>${pill(s.ready ? "Ready to send" : "Setup needed", s.ready ? "ok" : "warn")}</header>
        <dl class="w-bike-details"><div><dt>Courier number</dt><dd>${s.courierNumber || "Not set"}</dd></div>
        <div><dt>Message consent</dt><dd>${s.optedIn ? "Confirmed" : "Not confirmed"}</dd></div>
        <div><dt>Templates</dt><dd>${s.templatesVerified ? "Verified" : "Verification needed"}</dd></div></dl>
        <div class="w-bike-actions"><button type="button" class="btn soft" data-act="wh-bike-edit">${svg("tune")} Edit settings</button>
        <button type="button" class="btn soft" data-act="wh-bike-verify" ${disabled(!s.connected)}>Verify templates</button></div>
      </section>
      <section class="glass w-bike-panel w-bike-history" aria-labelledby="wBikeHistory">
        <header><h2 id="wBikeHistory">Recent notifications</h2><button class="btn sm soft" type="button" data-act="wh-bike-refresh">Refresh</button></header>
        ${!list ? html`<p class="hint" role="status">Notification history could not load. Refresh to try again.</p>`
          : !list.length ? html`<p class="hint">Ready and dispatch updates for bike orders will appear here.</p>`
          : html`<ul>${list.map(n => html`<li><div><strong>${n.kind === "ready" ? "Ready for collection" : "Dispatched"}</strong><p class="num">${n.orderId}</p>${n.detail ? html`<p>${n.detail}</p>` : ""}</div>
            <div>${pill(statuses[n.status] || "Review", n.status === "accepted" ? "ok" : ["failed","unknown"].includes(n.status) ? "warn" : "")}<p>${dates.format(n.updatedAt)}</p></div></li>`)}</ul>`}
      </section></div>`;
  }
  function edit(opener) {
    const s = settings;
    openSheet(html`<form class="w-sheet w-bike-form"><header class="w-editor-head"><h2 id="sheetTitle" tabindex="-1">Courier settings</h2><button class="btn soft" type="button" data-sheet="close" aria-label="Close settings">${svg("x")}</button></header>
      <label class="field"><span class="fl">Courier WhatsApp number</span><input type="tel" name="courierNumber" maxlength="22" autocomplete="tel" value="${s.courierNumber || ""}" aria-describedby="wBikeNumberHint"></label>
      <p id="wBikeNumberHint" class="hint">Include the country code, for example +44.</p>
      <div class="checks"><label><input type="checkbox" name="optedIn" ${s.optedIn ? raw("checked") : ""}>The courier has agreed to receive collection and dispatch messages at this number.</label></div>
      <h3>WhatsApp templates</h3><p class="hint">Each approved utility template needs six fields in order. Include the order reference, business, delivery address, parcel summary, packed weight and box count.</p>
      <label class="field"><span class="fl">Ready for collection template</span><input required name="readyTemplate" autocapitalize="none" spellcheck="false" value="${s.readyTemplate}"></label>
      <label class="field"><span class="fl">Dispatched template</span><input required name="dispatchTemplate" autocapitalize="none" spellcheck="false" value="${s.dispatchTemplate}"></label>
      <label class="field"><span class="fl">Template language code</span><input required name="language" autocapitalize="none" spellcheck="false" value="${s.language}"></label>
      <p class="err" role="alert"></p><div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn" type="submit">Save settings</button></div>
      </form>`, async (act, form) => {
      if (act !== "submit") return;
      const error = form.querySelector(".err"), fields = form.elements;
      error.textContent = "";
      try {
        await api("PUT", base + "/settings", { version:s.version, courierNumber:fields.courierNumber.value.trim(), optedIn:fields.optedIn.checked,
          readyTemplate:fields.readyTemplate.value.trim(), dispatchTemplate:fields.dispatchTemplate.value.trim(), language:fields.language.value.trim() });
        if (!form.isConnected) return;
        closeSheet(); await reload(); toast("Courier settings saved.");
      } catch (e) { error.textContent = e.message; }
    }, opener);
    const form = document.querySelector("#sheet .w-bike-form");
    form.elements.courierNumber.addEventListener("input", () => { form.elements.optedIn.checked = false; });
  }
  async function act(name, button) {
    if (!settings || !button?.isConnected || button.disabled) return;
    if (name === "wh-bike-edit") { edit(button); return; }
    if (name === "wh-bike-disconnect" && !await confirmAction({title:"Disconnect WhatsApp?",detail:"Courier messages will pause until WhatsApp is connected again.",accept:"Disconnect",opener:button})) return;
    button.disabled = true;
    try {
      if (name === "wh-bike-connect") {
        const result = await api("POST", base + "/connect", {});
        if (button.isConnected) location.assign(result.url);
      } else {
        if (name === "wh-bike-verify") await api("POST", base + "/verify", {});
        if (name === "wh-bike-disconnect") await api("POST", base + "/disconnect", {});
        if (button.isConnected) { await reload(); if (name === "wh-bike-verify") toast("Templates verified."); }
      }
    } finally { button.disabled = false; }
  }
  return {view, act};
};
