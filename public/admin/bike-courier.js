// Admin → Wholesale → Bike courier. All provider requests and credentials stay on the server.
window.WholesaleBikeCourier = function ({ api, html, raw, svg, openSheet, closeSheet, reload, toast, confirmAction }) {
  const base = "/api/admin/wholesale/bike-courier";
  const dates = new Intl.DateTimeFormat("en-GB", { dateStyle:"medium", timeStyle:"short", timeZone:"Europe/London" });
  const statuses = { pending:"Queued", sending:"Sending", accepted:"Accepted by WhatsApp", failed:"Failed", unknown:"Check with courier", cancelled:"Cancelled" };
  const pill = (text, tone = "") => html`<span class="pill ${tone}">${text}</span>`;
  const disabled = condition => condition ? raw("disabled") : "";
  let settings;
  async function view(read) {
    const [s, history, answers] = await Promise.all([read(base), read(base + "/notifications").catch(() => null), read(base + "/replies").catch(() => null)]);
    remember(s);
    const url = new URL(location.href), callback = url.searchParams.get("bike_connection");
    if (callback) {
      url.searchParams.delete("bike_connection");
      window.history.replaceState(window.history.state, "", url);
    }
    const notices = { cancelled:"WhatsApp connection cancelled.", failed:"WhatsApp could not connect. Admin → Activity shows the reason Meta gave. Check the app settings and try again.", expired:"The connection link expired. Start a new connection." };
    const notice = Object.hasOwn(notices, callback) && notices[callback];
    const list = history?.notifications, replies = answers?.replies, r = s.replies || {};
    const receiving = r.verifiedAt > 0 && r.subscribedAt > 0;
    return html`<div class="w-bike-layout" id="wBikeSettings">
      ${notice ? html`<p class="callout" role="status">${svg("warn")}${notice}</p>` : ""}
      <section class="glass w-bike-panel w-bike-connection" aria-labelledby="wBikeConnection">
        <header><span class="ic acc">${svg("mail")}</span><div><h2 id="wBikeConnection">WhatsApp Business</h2><p class="hint">${s.connected ? s.sender || "Business sender connected" : "Connect the business number that sends courier updates."}</p></div>
        ${pill(s.connected ? "Connected" : "Disconnected", s.connected ? "ok" : "")}</header>
        ${!s.configured ? html`<p class="callout">${svg("warn")}<span>Finish the Meta app and sender setup in the deployment settings to enable the connection.</span></p>` : ""}
        ${!s.connected && s.redirectUri ? html`<details class="w-bike-callback"><summary>OAuth callback address</summary><p class="hint">Add this exact address to the Meta app’s valid OAuth redirect URIs.</p><code>${s.redirectUri}</code></details>` : ""}
        ${s.expiresAt > 0 ? html`<p class="hint">Connection expires ${dates.format(s.expiresAt)} UK time.</p>` : ""}
        <div class="w-bike-actions"><button class="btn" type="button" data-act="wh-bike-connect" ${disabled(!s.configured)}>${s.connected ? "Reconnect" : "Connect WhatsApp"}</button>
        <button class="btn soft" type="button" data-act="wh-bike-key" ${disabled(!s.configured)}>Use a system user key</button>
        ${s.connected ? html`<button class="btn soft" type="button" data-act="wh-bike-disconnect">Disconnect</button>` : ""}</div>
      </section>
      <section class="glass w-bike-panel" aria-labelledby="wBikeRecipient">
        <header><h2 id="wBikeRecipient">Courier notifications</h2>${pill(s.ready ? "Ready to send" : "Setup needed", s.ready ? "ok" : "warn")}</header>
        <dl class="w-bike-details"><div><dt>Courier number</dt><dd>${s.courierNumber || "Not set"}</dd></div>
        <div><dt>Message consent</dt><dd>${s.optedIn ? "Confirmed" : "Not confirmed"}</dd></div>
        <div><dt>Template</dt><dd>${s.templatesVerified ? "Verified" : "Verification needed"}</dd></div>
        <div><dt>Cancellation template</dt><dd>${s.cancelVerified ? "Verified" : "Not verified yet: switching an order to Royal Mail after the courier was told waits until it is"}</dd></div>
        <div><dt>Collection hours</dt><dd>${s.hoursSummary || "Not set"}. Orders marked Ready at other times wait until the next collection day starts.</dd></div></dl>
        <div class="w-bike-actions"><button type="button" class="btn soft" data-act="wh-bike-edit">${svg("tune")} Edit settings</button>
        <button type="button" class="btn soft" data-act="wh-bike-hours">Edit hours</button>
        <button type="button" class="btn soft" data-act="wh-bike-verify" ${disabled(!s.connected)}>Verify templates</button>
        <button type="button" class="btn soft" data-act="wh-bike-test" ${disabled(!s.ready)}>Send a test message</button></div>
      </section>
      <section class="glass w-bike-panel w-bike-replies" aria-labelledby="wBikeReplies">
        <header><h2 id="wBikeReplies">Courier replies</h2>${pill(receiving ? "Receiving replies" : "Setup needed", receiving ? "ok" : "warn")}</header>
        <p class="hint">When the courier replies to a collection message, it shows on the order and is posted in the orders Slack channel and emailed to the Order alerts addresses.</p>
        <details class="w-bike-callback" ${receiving ? "" : raw("open")}><summary>Webhook setup in Meta</summary>
          <p class="hint">In the Meta app → WhatsApp → Configuration → Webhook, set the callback URL and verify token below, then tick <strong>messages</strong> under Webhook fields. Then turn on replies here.</p>
          <dl class="w-bike-details"><div><dt>Callback URL</dt><dd><code>${r.webhookUrl || ""}</code></dd></div>
          <div><dt>Verify token</dt><dd>${r.verifyToken ? html`<code>${r.verifyToken}</code>` : "Finish the Meta app setup first"}</dd></div>
          <div><dt>Checked by Meta</dt><dd>${r.verifiedAt ? dates.format(r.verifiedAt) : "Not yet"}</dd></div>
          <div><dt>Replies turned on</dt><dd>${r.subscribedAt ? dates.format(r.subscribedAt) : "Not yet"}</dd></div></dl>
          <div class="w-bike-actions"><button type="button" class="btn soft" data-act="wh-bike-subscribe" ${disabled(!s.connected)}>${r.subscribedAt ? "Turn on replies again" : "Turn on replies"}</button></div>
        </details>
        ${!replies ? html`<p class="hint" role="status">Replies could not load. Refresh to try again.</p>`
          : !replies.length ? html`<p class="hint">No replies yet.</p>`
          : html`<ul>${replies.map(x => html`<li><div><strong>${x.orderId ? x.business || x.orderId : "Order not known"}</strong>${x.orderId ? html`<p class="num">${x.orderId}</p>` : ""}<p class="w-bike-reply">“${x.text}”</p></div>
            <div><p>${dates.format(x.sentAt)}</p></div></li>`)}</ul>`}
      </section>
      <section class="glass w-bike-panel w-bike-history" aria-labelledby="wBikeHistory">
        <header><h2 id="wBikeHistory">Recent notifications</h2><button class="btn sm soft" type="button" data-act="wh-bike-refresh">Refresh</button></header>
        ${!list ? html`<p class="hint" role="status">Notification history could not load. Refresh to try again.</p>`
          : !list.length ? html`<p class="hint">Ready for collection messages for bike orders will appear here.</p>`
          : html`<ul>${list.map(n => html`<li><div><strong>${n.kind === "ready" ? "Ready for collection" : "Dispatched"}</strong><p class="num">${n.orderId}</p>${n.detail ? html`<p>${n.detail}</p>` : ""}</div>
            <div>${pill(statuses[n.status] || "Review", n.status === "accepted" ? "ok" : ["failed","unknown"].includes(n.status) ? "warn" : "")}<p>${dates.format(n.updatedAt)}</p></div></li>`)}</ul>`}
      </section></div>`;
  }
  const normalizeNumber = number => number.replace(/[ ()-]/g, "");
  const settingGroups = [
    {
      label:"Courier number and consent", keys:["courierNumber", "optedIn"],
      matches:(a, b) => normalizeNumber(a.courierNumber) === normalizeNumber(b.courierNumber) && a.optedIn === b.optedIn,
      describe:s => (s.courierNumber || "No number") + " · " + (s.optedIn ? "Consent confirmed" : "Consent not confirmed"),
    },
    {
      label:"Ready for collection template", keys:["readyTemplate"],
      matches:(a, b) => a.readyTemplate === b.readyTemplate, describe:s => s.readyTemplate,
    },
    {
      label:"Cancellation template", keys:["cancelTemplate"],
      matches:(a, b) => a.cancelTemplate === b.cancelTemplate, describe:s => s.cancelTemplate,
    },
    {
      label:"Template language code", keys:["language"],
      matches:(a, b) => a.language === b.language, describe:s => s.language,
    },
  ];
  const editorHeading = title => html`<header class="w-editor-head"><h2 id="sheetTitle" tabindex="-1">${title}</h2><button class="btn soft" type="button" data-sheet="close" aria-label="Close settings">${svg("x")}</button></header>`;
  const cancel = () => html`<button class="btn soft" type="button" data-sheet="close">Cancel</button>`;

  function edit(opener, original = settings, draft = original, reviewed = false) {
    openSheet(html`<form class="w-sheet w-bike-form">${editorHeading("Courier settings")}
      ${reviewed ? html`<p class="hint">Review the values below, then save when you’re ready.</p>` : ""}
      <fieldset class="w-bike-fields">
        <label class="field"><span class="fl">Courier WhatsApp number</span><input type="tel" name="courierNumber" maxlength="22" autocomplete="tel" value="${draft.courierNumber || ""}" aria-describedby="wBikeNumberHint"></label>
        <p id="wBikeNumberHint" class="hint">Include the country code, for example +44.</p>
        <div class="checks"><label><input type="checkbox" name="optedIn" ${draft.optedIn ? raw("checked") : ""}>The courier has agreed to receive collection messages at this number.</label></div>
        <h3>WhatsApp template</h3><p class="hint">One approved utility template, sent when a bike order is marked Ready. It needs six fields in order: order reference, business, delivery address, parcel summary, packed weight and box count. Nothing is sent when the order is dispatched.</p>
        <label class="field"><span class="fl">Ready for collection template</span><input required name="readyTemplate" autocapitalize="none" spellcheck="false" value="${draft.readyTemplate}"></label>
        <label class="field"><span class="fl">Cancellation template</span><input required name="cancelTemplate" autocapitalize="none" spellcheck="false" value="${draft.cancelTemplate || "strangers_bike_cancelled"}" aria-describedby="wBikeCancelHint"></label>
        <p id="wBikeCancelHint" class="hint">Sent when an order he was told about is switched to Royal Mail. It needs two fields in order: order reference and business.</p>
        <label class="field"><span class="fl">Template language code</span><input required name="language" autocapitalize="none" spellcheck="false" value="${draft.language}"></label>
      </fieldset>
      <p class="err" role="alert"></p><div class="row w-actions">${cancel()}<button class="btn" type="submit">Save settings</button></div>
      </form>`, async (act, form) => {
      if (act !== "submit") return;
      const error = form.querySelector(".err"), fields = form.elements, group = form.querySelector("fieldset");
      const active = document.activeElement;
      const next = {courierNumber:fields.courierNumber.value.trim(), optedIn:fields.optedIn.checked,
        readyTemplate:fields.readyTemplate.value.trim(), cancelTemplate:fields.cancelTemplate.value.trim(), language:fields.language.value.trim()};
      error.textContent = "";
      group.disabled = true;
      try {
        const saved = await api("PUT", base + "/settings", {version:original.version, ...next});
        if (!form.isConnected) return;
        remember(saved);
        closeSheet();
        toast("Courier settings saved.");
        await reload();
      } catch (e) {
        if (!form.isConnected) return;
        group.disabled = false;
        if (e.status === 409 && e.code === "bike_courier_changed") {
          await loadReview(original, next);
        } else {
          error.textContent = e.message;
          if (group.contains(active) && document.activeElement === document.body) active.focus();
        }
      }
    }, opener);
    const form = document.querySelector("#sheet .w-bike-form");
    form.elements.courierNumber.addEventListener("input", () => { form.elements.optedIn.checked = false; });
  }

  function remember(latest) {
    if (!settings || latest.version >= settings.version) settings = latest;
  }

  async function loadReview(original, draft) {
    openSheet(html`<section class="w-sheet w-bike-form">${editorHeading("Review courier settings")}
      <p class="hint" role="status">Courier settings changed. Loading the latest settings…</p>
      <div class="row w-actions">${cancel()}</div></section>`);
    const loading = document.querySelector("#sheet .w-bike-form");
    try {
      const latest = await api("GET", base);
      if (!loading.isConnected) return;
      remember(latest);
      review(original, draft, latest);
    } catch {
      if (!loading.isConnected) return;
      openSheet(html`<section class="w-sheet w-bike-form">${editorHeading("Review courier settings")}
        <p class="err" role="alert">The latest settings couldn’t load. Your draft is still here.</p>
        <div class="row w-actions">${cancel()}<button class="btn" type="button" data-sheet="retry">Retry loading settings</button></div></section>`,
      act => { if (act === "retry") return loadReview(original, draft); });
    }
  }

  function review(original, draft, latest) {
    const groups = settingGroups.map(group => {
      const edited = !group.matches(draft, original);
      const changed = !group.matches(latest, original);
      const conflict = edited && changed && !group.matches(draft, latest);
      return {...group, edited, changed, conflict};
    });
    const rows = groups.map(({label, keys, edited, changed, conflict, describe}) => {
      if (conflict) return html`<fieldset class="w-bike-choice"><legend>${label}</legend>
        <label><input required type="radio" name="${keys[0]}" value="latest"><span><strong>Keep saved value</strong><br>${describe(latest)}</span></label>
        <label><input required type="radio" name="${keys[0]}" value="draft"><span><strong>Use my draft</strong><br>${describe(draft)}</span></label>
      </fieldset>`;
      if (edited || changed) return html`<div class="w-bike-choice"><strong>${label}</strong>
        <p>${changed ? "Saved value" : "Your draft"} · ${describe(changed ? latest : draft)}</p></div>`;
      return "";
    });
    const overlapping = groups.some(group => group.conflict);
    openSheet(html`<form class="w-sheet w-bike-form">${editorHeading("Review courier settings")}
      <p class="hint">${overlapping ? "Choose a value for each setting that changed in both your draft and the saved settings." :
        "Courier settings changed. Your draft and the latest saved settings are ready to review."}</p>
      ${rows}<div class="row w-actions">${cancel()}<button class="btn" type="submit">Continue to settings</button></div></form>`,
    (act, form) => {
      if (act !== "submit") return;
      const merged = {...latest};
      for (const {keys, edited, changed, conflict} of groups) {
        const useDraft = conflict ? form.elements[keys[0]].value === "draft" : edited && !changed;
        if (useDraft) for (const key of keys) merged[key] = draft[key];
      }
      edit(undefined, latest, merged, true);
    });
  }
  // A system user's key (the owner's choice, 8 Dec 2026): Meta's sign-in can't reach a WhatsApp account in the app's own
  // business, so an admin makes a system user in Meta Business settings and pastes its key here. Sent once, never shown again.
  function useKey(opener) {
    openSheet(html`<form class="w-sheet w-bike-form" autocomplete="off">${editorHeading("Use a system user key")}
      <p class="hint">In Meta Business settings → Users → System users, add an admin system user, assign it the Strangers Courier app and the Strangers Coffee WhatsApp account (full control), then Generate token for Strangers Courier with <code>whatsapp_business_messaging</code> and <code>whatsapp_business_management</code>, set to never expire. Paste it here. It’s checked with Meta, stored encrypted and never shown again.</p>
      <label class="field"><span class="fl">Access token</span><input type="password" name="token" required autocomplete="off" autocapitalize="none" spellcheck="false" minlength="20"></label>
      <p class="err" role="alert"></p><div class="row w-actions">${cancel()}<button class="btn" type="submit">Check and connect</button></div>
      </form>`, async (act, form) => {
      if (act !== "submit") return;
      const error = form.querySelector(".err"), input = form.elements.token, token = input.value.trim();
      error.textContent = ""; input.disabled = true;
      try {
        const saved = await api("POST", base + "/token", { token, ifVersion: settings.version });
        input.value = "";
        if (!form.isConnected) return;
        remember(saved); closeSheet(); toast("WhatsApp connected."); await reload();
      } catch (e) {
        if (!form.isConnected) return;
        input.disabled = false;
        error.textContent = e.message + (e.code === "bike_courier_provider" ? " Admin → Activity shows the reason Meta gave." : "");
      }
    }, opener);
  }
  // Collection hours (the owner's request, 10 Dec 2026): a start and finish for each day, or no collections that day.
  const DAYS = [[1,"Monday"],[2,"Tuesday"],[3,"Wednesday"],[4,"Thursday"],[5,"Friday"],[6,"Saturday"],[0,"Sunday"]];
  const timeOf = minutes => String(Math.floor(minutes / 60) % 24).padStart(2, "0") + ":" + String(minutes % 60).padStart(2, "0");
  const minutesOf = value => { const m = /^(\d{2}):(\d{2})$/.exec(value || ""); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };
  function editHours(opener) {
    const week = settings.hours || [];
    openSheet(html`<form class="w-sheet w-bike-form w-bike-hours" novalidate>${editorHeading("Collection hours")}
      <p class="hint">Collection messages go only within these hours, UK time. A bike order marked Ready at other times waits until the next collection day starts.</p>
      <fieldset class="w-bike-fields">${DAYS.map(([day, name]) => {
        const hours = week[day];
        return html`<div class="w-bike-day" data-day="${day}">
          <label class="w-bike-day-on"><input type="checkbox" name="on${day}" ${hours ? raw("checked") : ""}><span>${name}</span></label>
          <label class="field"><span class="fl">From</span><input type="time" name="open${day}" step="300" value="${timeOf(hours?.open ?? 480)}" ${hours ? "" : raw("disabled")}></label>
          <label class="field"><span class="fl">Until</span><input type="time" name="close${day}" step="300" value="${timeOf(hours?.close ?? 960)}" ${hours ? "" : raw("disabled")}></label>
        </div>`;
      })}</fieldset>
      <p class="err" role="alert"></p><div class="row w-actions">${cancel()}<button class="btn" type="submit">Save hours</button></div>
      </form>`, async (act, form) => {
      if (act !== "submit") return;
      const error = form.querySelector(".err"), fields = form.elements, group = form.querySelector("fieldset");
      const hours = [0,1,2,3,4,5,6].map(day => fields["on" + day].checked
        ? {open:minutesOf(fields["open" + day].value), close:fields["close" + day].value === "00:00" ? 1440 : minutesOf(fields["close" + day].value)} : null);
      const bad = DAYS.find(([day]) => hours[day] && !(hours[day].open < hours[day].close));
      if (bad) { error.textContent = bad[1] + ": the finish must be after the start."; fields["close" + bad[0]].focus(); return; }
      if (hours.every(day => !day)) { error.textContent = "Keep at least one collection day."; return; }
      error.textContent = "";
      group.disabled = true;
      try {
        const saved = await api("PUT", base + "/hours", {version:settings.version, hours});
        if (!form.isConnected) return;
        remember(saved); closeSheet(); toast("Collection hours saved."); await reload();
      } catch (e) {
        if (!form.isConnected) return;
        group.disabled = false;
        error.textContent = e.status === 409 ? "The courier settings changed on another device. Close this and open Edit hours again." : e.message;
      }
    }, opener);
    const form = document.querySelector("#sheet .w-bike-hours");
    form.addEventListener("input", () => { form.querySelector(".err").textContent = ""; });
    form.addEventListener("change", event => {
      const day = /^on(\d)$/.exec(event.target.name || "")?.[1];
      if (day === undefined) return;
      form.elements["open" + day].disabled = form.elements["close" + day].disabled = !event.target.checked;
    });
  }
  async function act(name, button) {
    if (!settings || !button?.isConnected || button.disabled) return;
    if (name === "wh-bike-edit") { edit(button); return; }
    if (name === "wh-bike-hours") { editHours(button); return; }
    if (name === "wh-bike-key") { useKey(button); return; }
    if (name === "wh-bike-disconnect" && !await confirmAction({title:"Disconnect WhatsApp?",detail:"Courier messages will pause until WhatsApp is connected again.",accept:"Disconnect",opener:button})) return;
    button.disabled = true;
    try {
      if (name === "wh-bike-connect") {
        const result = await api("POST", base + "/connect", {});
        if (button.isConnected) location.assign(result.url);
      } else {
        if (name === "wh-bike-verify") await api("POST", base + "/verify", {});
        if (name === "wh-bike-subscribe") await api("POST", base + "/subscribe", {});
        if (name === "wh-bike-test") await api("POST", base + "/test", {});
        if (name === "wh-bike-disconnect") await api("POST", base + "/disconnect", {});
        if (button.isConnected) { await reload(); if (name === "wh-bike-verify") toast("Templates verified."); if (name === "wh-bike-subscribe") toast("Replies turned on."); if (name === "wh-bike-test") toast("Test message sent to the courier."); }
      }
    } finally { button.disabled = false; }
  }
  return {view, act};
};
