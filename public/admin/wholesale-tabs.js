// Payment Hub → Invoices → Customer tabs: each customer's open tab and recently cleared tabs.
// Clearing works as on the staff Wholesale orders page: tick the orders to clear (all of
// them, or some, leaving the rest on the tab); if the tab changed meanwhile nothing is cleared
// (src/wholesaleTabs.ts, /api/admin/wholesale/tabs).
window.WholesaleTabs = function ({ api, html, raw, svg, put, openSheet, closeSheet, reload, toast, revealFigures }) {
  let data = null, pick = new Set(), pickFor = null, orderRecord = null, request = 0, changingOrder = false;
  const ordered = (ms) => "Ordered " + new Date(ms).toLocaleDateString("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const sumOf = (list) => { const c = list.filter((o) => o.counts); return { orders: list.length, grams: c.reduce((t, o) => t + (o.grams || 0), 0), pence: c.reduce((t, o) => t + (o.pence || 0), 0) }; };
  const NOW = { "on-tab": "Still on the tab", cleared: "Cleared since", "off-tab": "Taken off the tab" };
  const weight = (g) => `${(g / 1000).toLocaleString("en-GB", { maximumFractionDigits: 2 })} kg`;
  const money = (p) => Number.isFinite(p) ? (p / 100).toLocaleString("en-GB", { style: "currency", currency: "GBP" }) : "";
  const date = (ms) => new Date(ms).toLocaleDateString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short", year: "numeric" });
  const privateValue = (value, mask = "Hidden") => html`<span class="ph-private"><span class="ph-private-value">${value}</span><span class="ph-private-mask">${mask}</span></span>`;
  const reveal = html`<button class="btn soft ph-reveal-figures" type="button" data-sheet="tab-reveal">Reveal figures</button>`;
  const counted = (t) => t.orders.filter((o) => o.counts).length;
  // What's on a tab, itemised by coffee, bag size and grind; a shorter version on the cards.
  const itemText = (i) => `${i.size} · ${i.grind}${i.decaf ? " · Decaf" : ""}`;
  const itemList = (items) => html`<ul class="w-tab-items">${items.map((i) => html`<li><span class="n">${i.bags} ×</span><span class="t"><b>${i.title}</b><span>${itemText(i)}</span></span><span class="kg">${weight(i.grams)}</span></li>`)}</ul>`;
  const lineText = (o) => (o.lines || []).map((l) => `${l.bags} × ${l.title} ${l.size} ${l.grind}${l.decaf ? " decaf" : ""}`).join(", ");
  const bar = (t) => { const pct = Math.min(100, Math.round(t.grams / data.threshold * 100)); return html`<span class="w-tab-bar w-tab-figures ${t.ready ? "ready" : ""}" role="progressbar" aria-valuemin="0" aria-valuemax="${data.threshold / 1000}" aria-valuenow="${t.grams / 1000}" aria-label="${weight(t.grams)} of ${weight(data.threshold)}"><span style="width:${pct}%"></span></span>`; };

  async function view(read, {customer, branch, order} = {}) {
    const leaving = ++request;
    const orderPath = /^WS-[A-F0-9]{32}$/.test(order || "") && customer
      ? "/api/admin/wholesale/orders?" + new URLSearchParams({q:order}) : null;
    const selectedOrder = result => result?.orders.find(item => item.id === order && item.customerId === customer && item.preview === false);
    if (customer && branch && branch !== "all") {
      data = orderRecord = pickFor = null;
      pick.clear();
      const selected = orderPath && selectedOrder(await read(orderPath).catch(() => null));
      if (leaving !== request) return html``;
      const location = selected?.locationSnapshot?.id || selected?.locationId || "primary";
      const context = selected && location === branch ? {order: selected.id} : {};
      const wholeBusiness = "#payment-hub/invoices?" + new URLSearchParams({tool: "tabs", customer, branch: "all", ...context});
      return html`<section class="w-tabs-workspace w-list-panel glass" aria-label="Customer tabs">
        <div class="w-tabs-head"><div><h2>Customer tabs</h2><p class="hint">The customer tab covers all branches. Open the whole business tab to review and choose which orders to clear.</p></div></div>
        <p><a class="btn soft" href="${wholeBusiness}">Open whole business tab</a></p>
      </section>`;
    }
    let snapshot, matchingOrder;
    try {
      [snapshot, matchingOrder] = await Promise.all([read("/api/admin/wholesale/tabs"), orderPath && read(orderPath)]);
    }
    catch (error) { return html`<section class="w-tabs-workspace w-list-panel glass" aria-label="Customer tabs"><p class="err" role="alert">Tabs could not be loaded: ${error.message}</p></section>`; }
    if (leaving !== request) return html``;
    data = snapshot;
    orderRecord = selectedOrder(matchingOrder) || null;
    const open = data.open.filter(row => !customer || row.customerId === customer).sort((a, b) => Number(b.ready) - Number(a.ready));
    const cleared = data.cleared.filter(row => !customer || row.customerId === customer);
    const selected = open[0];
    const location = entry => (entry.locations || []).filter(name => name !== entry.business).join(", ");
    const countText = count => `${count} ${count === 1 ? "order" : "orders"}`;
    const matchText = entry => [entry.business, location(entry)].filter(Boolean).join(" ").toLocaleLowerCase("en-GB");
    const selectedOrderControl = orderRecord ? html`<div class="item has-action"><div class="tx"><b>${privateValue(orderRecord.reference || orderRecord.id, "Selected order")}</b>
      <span>${privateValue(orderRecord.business)} · ${orderRecord.tabClearedId ? "Tab cleared" : orderRecord.tab ? "On tab" : "Not on tab"}</span></div>
      ${orderRecord.tabClearedId ? "" : html`<button class="btn soft sm" type="button" data-act="wh-tabs-order" data-id="${orderRecord.id}">${orderRecord.tab ? "Take off tab" : "Put on tab"}</button>`}</div>`
      : order ? html`<p class="hint iw-note">This order is unavailable for the selected business.</p>` : "";
    const preview = selected ? html`<section class="iw-panel group glass ph-record-detail ph-tabs-preview">
      <header class="ph-invoice-detail-bar"><strong>Open tab</strong></header><div class="iw-panel-body">
        <div class="ph-billing-identity"><h3>${privateValue(selected.business)}</h3><p class="hint">${location(selected) ? privateValue(location(selected) + " · ") : ""}${countText(selected.orders.length)} on tab</p>
          <strong class="num">${privateValue(money(selected.pence))}</strong></div>
        ${selected.orders.length ? html`<dl class="iw-pairs">${selected.orders.map(order => html`<div><dt>${privateValue([order.reference || "Order", date(order.dispatchedAt || order.createdAt)].join(" · "))}</dt>
          <dd>${privateValue(money(order.pence))}</dd></div>`)}</dl><div class="ph-billing-proof"><div><strong>${countText(selected.orders.length)} on this tab</strong>
          <span>Eligible orders follow automatic invoicing when the tab is cleared.</span></div></div>
          <div class="ph-record-actions"><button class="btn sm" type="button" data-act="wh-tabs-open" data-id="${selected.customerId}">Clear tab</button></div>` : html`<p class="hint">Nothing on the tab yet.</p>`}
      </div></section>` : "";
    return html`<section class="w-tabs-workspace wi-workspace iw-workspace ph-tabs-workspace" aria-label="Customer tabs">
      <div class="iw-register ph-register"><div class="ph-register-queue"><section class="group glass iw-panel ph-billing-queue">
        <header><h3>Customer tabs</h3>${cleared.length ? html`<button class="btn soft sm" type="button" data-act="wh-tabs-history">${svg("clock")}Cleared tabs</button>` : ""}</header>
        <div class="ph-billing-toolbar"><label class="search ph-search">${svg("search")}<input type="search" aria-label="Search customer tabs" placeholder="Business or location" maxlength="120" data-tab-search></label></div>
        ${customer ? html`<p class="hint iw-note"><a class="btn sm soft" href="#payment-hub/invoices?tool=tabs">All customer tabs</a></p>` : ""}
        ${selectedOrderControl}
        <div class="iw-list">${open.length ? open.map(t => html`<button class="item ph-row w-tab-card ${t.ready ? "ready" : ""}" type="button" data-act="wh-tabs-open" data-id="${t.customerId}" data-tab-match="${matchText(t)}" aria-current="${String(t === selected)}">
          <span class="ic acc">${svg("doc")}</span><span class="tx"><b>${privateValue(t.business, "Customer tab")}</b>
          <span>${t.orders.length ? privateValue([countText(counted(t)), location(t)].filter(Boolean).join(" · ")) : "Nothing on the tab yet"}</span></span>
          <span class="ph-row-end">${t.ready ? html`<span class="pill ok">Ready to clear</span>` : html`<span class="pill acc">Open</span>`}
          <small class="w-tab-figures">${weight(t.grams)} of ${weight(data.threshold)}</small><strong class="num">${privateValue(money(t.pence))}</strong></span>
        </button>`) : html`<div class="w-empty"><span class="ic mut">${svg("coffee")}</span><h3>No open tabs</h3></div>`}</div>
        <p class="hint iw-note" data-tab-no-results hidden>No tabs match this search.</p>
        <h3 class="ph-section-line" id="phTabsCleared" tabindex="-1">Recently cleared</h3>
        ${cleared.length ? html`<div class="group">${cleared.map(c => html`<button class="item ph-row w-tab-cleared" type="button" data-act="wh-tabs-cleared" data-id="${c.id}" data-tab-match="${matchText(c)}">
          <span class="ic ok">${svg("ok")}</span><span class="tx"><b>${privateValue(c.business, "Cleared customer tab")}</b><span>${c.kept?.length ? "Part cleared" : "Cleared"} ${date(c.clearedAt)} by ${c.clearedBy}${c.invoiceNumber ? privateValue(" · " + c.invoiceNumber) : ""}</span></span>
          <span class="ph-row-end"><small class="w-tab-figures">${weight(c.grams)}</small>${Number.isFinite(c.pence) ? html`<strong class="num">${privateValue(money(c.pence))}</strong>` : ""}<span class="pill ok">${c.early ? "Cleared early" : "Cleared"}</span></span></button>`)}</div>` : html`<p class="hint iw-note">No tabs cleared yet.</p>`}
        <nav class="ph-billing-tools" aria-label="Customer tab tools"><a class="btn soft sm" href="#wholesale">Manage orders</a><a class="btn soft sm" href="#payment-hub/invoices?tool=accounts">Billing accounts</a></nav>
      </section></div><div class="iw-stack ph-register-detail">${preview}</div></div>
    </section>`;
  }

  document.addEventListener("input", event => {
    const input = event.target.closest?.("[data-tab-search]");
    const workspace = input?.closest(".ph-tabs-workspace");
    if (!workspace) return;
    const query = input.value.trim().toLocaleLowerCase("en-GB");
    if (document.documentElement.hasAttribute("data-hide-figures")) return;
    let matches = false;
    for (const row of workspace.querySelectorAll("[data-tab-match]")) {
      row.hidden = !row.dataset.tabMatch.includes(query);
      matches ||= !row.hidden;
    }
    workspace.querySelector("[data-tab-no-results]").hidden = !query || matches;
  });

  function openTab(customerId, confirm = false, error = "") {
    const t = data?.open.find((x) => x.customerId === customerId);
    if (!t) { closeSheet(); return; }
    if (pickFor !== customerId) { pickFor = customerId; pick = new Set(t.orders.map((o) => o.id)); }
    pick = new Set([...pick].filter((id) => t.orders.some((o) => o.id === id)));
    const picked = t.orders.filter((o) => pick.has(o.id)), keep = t.orders.filter((o) => !pick.has(o.id)), chosen = sumOf(picked), rest = sumOf(keep), all = !keep.length;
    const last = t.lastCleared;
    const question = all
      ? privateValue(t.ready ? `Clear ${weight(t.grams)}?` : `Clear early at ${weight(t.grams)}?`, t.ready ? "Clear this tab?" : "Clear this tab early?")
      : html`${privateValue(`Clear ${weight(chosen.grams)} (${money(chosen.pence)})?`, "Clear these orders?")} ${rest.orders} ${rest.orders === 1 ? "order stays" : "orders stay"} on the tab.`;
    openSheet(html`<form class="w-sheet w-tab-sheet ph-tab-sheet" novalidate><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">${confirm ? "Clear tab" : privateValue(t.business, "Customer tab")}</h2><p class="hint">${t.ready
        ? privateValue(`This tab has reached ${weight(data.threshold)} and is ready to clear.`, "This tab is ready to clear.")
        : privateValue(`${weight(t.toGo)} to go before it's ready to clear. You can clear it sooner if needed.`, "You can clear this tab early.")}</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      ${reveal}
      ${confirm ? html`<div class="ph-billing-identity"><h3>${privateValue(t.business, "Customer tab")}</h3><p class="hint">${t.locations?.length ? privateValue(t.locations.join(", ") + " · ") : ""}${picked.length} selected</p></div>` : ""}
      <div class="w-tab-summary w-tab-figures ${t.ready ? "ready" : ""}"><span class="w-tab-kg big"><strong>${weight(t.grams)}</strong> of ${weight(data.threshold)}</span>${bar(t)}<span class="w-tab-meta">${t.packs} ${t.packs === 1 ? "bag" : "bags"} · ${money(t.pence)}</span>${last ? html`<span class="w-tab-meta">Last cleared ${date(last.clearedAt)} by ${last.clearedBy}: ${weight(last.grams)}${last.partial ? " (part of the tab; the rest stayed on it)" : ""}</span>` : ""}</div>
      ${t.items?.length ? html`<div class="w-tab-figures"><h3>On the tab</h3>${itemList(t.items)}</div>` : ""}
      <h3>Orders on the tab</h3>
      ${t.orders.length > 1 ? html`<p class="hint">Untick any orders that should stay on the tab. Only the ticked ones are cleared.</p>` : ""}
      ${t.orders.length ? html`<div class="group">${t.orders.map((o) => html`<label class="item w-tab-order ${o.counts ? "" : "w-tab-not-counted"} ${pick.has(o.id) ? "" : "kept"}"><input type="checkbox" class="w-tab-pick" data-sheet="tab-pick" data-id="${o.id}" aria-label="Clear the order of ${date(o.createdAt)}" ${pick.has(o.id) ? raw("checked") : ""}><span class="tx"><b>${ordered(o.createdAt)}${o.reference ? html` <span class="w-tab-figures">· ${o.reference}</span>` : ""}</b><span><span class="w-tab-figures">${o.packs} ${o.packs === 1 ? "bag" : "bags"} · ${weight(o.grams)} · </span>${o.status}${o.counts ? "" : " · cancelled, not counted"}</span>${o.lines?.length ? html`<span class="w-tab-figures">${lineText(o)}</span>` : ""}<span>${o.addedBy === "Automatically" ? "Added automatically" : o.addedBy ? `Added by ${o.addedBy}` : ""}</span></span><span class="end"><strong class="num w-tab-figures">${money(o.pence)}</strong>${pick.has(o.id) ? "" : html`<span class="pill">Stays on tab</span>`}</span></label>`)}</div>` : html`<p class="hint">Nothing on the tab yet.</p>`}
      ${confirm ? html`<dl class="iw-pairs"><div><dt>Selected order total</dt><dd>${privateValue(money(chosen.pence))}</dd></div>
        ${t.terms ? html`<div><dt>Payment terms</dt><dd>${t.terms}</dd></div>` : ""}
        ${t.recipient ? html`<div><dt>Invoice recipient</dt><dd>${privateValue(t.recipient)}</dd></div>` : ""}</dl>` : ""}
      <p class="err" id="wErr" role="alert">${error}</p>
      <div class="row w-actions">${!t.orders.length ? html`<button class="btn soft" type="button" data-sheet="close">Done</button>`
        : confirm && picked.length ? html`<span class="w-tab-confirm">${question}</span><button class="btn soft" type="button" data-sheet="tab-cancel">Cancel</button><button class="btn" type="submit">${all ? "Clear tab" : "Clear these"}</button>`
        : html`${all ? "" : html`<span class="w-tab-confirm">${picked.length ? privateValue(`${weight(chosen.grams)} to clear · ${weight(rest.grams)} stays`, "Check the selected orders") : "Tick the orders to clear"}</span>`}<button class="btn soft" type="button" data-sheet="close">Close</button><button class="btn ${t.ready || !all ? "" : "soft"}" type="button" data-sheet="tab-clear" ${picked.length ? "" : raw("disabled")}>${all ? (t.ready ? "Clear tab" : "Clear tab early") : `Clear ${picked.length} of ${t.orders.length}`}</button>`}</div>
    </form>`, async (action, element) => {
      if (action === "tab-reveal") return revealFigures();
      if (action === "tab-pick") {
        const id = element.dataset.id, sheet = element.closest("#sheet"), scroll = sheet?.scrollTop || 0;
        element.checked ? pick.add(id) : pick.delete(id);
        openTab(customerId);
        if (sheet) {
          sheet.scrollTop = scroll;
          sheet.querySelector(`[data-sheet="tab-pick"][data-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
        }
        return;
      }
      if (action === "tab-clear") return openTab(customerId, true);
      if (action === "tab-cancel") return openTab(customerId, false);
      if (action !== "submit" || !confirm) return;
      const button = (element.closest("form") || element).querySelector('button[type="submit"]');
      if (button) { button.disabled = true; button.textContent = "Clearing…"; }
      try {
        const { cleared } = await api("POST", `/api/admin/wholesale/tabs/${encodeURIComponent(customerId)}/clear`, {
          orderIds: picked.map(o => o.id), seen: t.orders.map(o => o.id), seenVersions: Object.fromEntries(t.orders.map(o => [o.id, o.version])),
        });
        pickFor = null;
        closeSheet(); toast(cleared.keptIds?.length ? `Tab partly cleared. ${cleared.keptIds.length} ${cleared.keptIds.length === 1 ? "order stays" : "orders stay"} on the tab.` : "Tab cleared."); await reload();
      } catch (error) {
        if (error.code === "conflict") {
          try { data = await api("GET", "/api/admin/wholesale/tabs"); }
          catch { return openTab(customerId, false, "This tab changed. Reload Tabs before trying again."); }
          return openTab(customerId, false, "This tab changed. Check the updated orders before clearing.");
        }
        openTab(customerId, false, error.message);
      }
    });
    if (!document.activeElement?.classList.contains("w-tab-pick")) document.querySelector("#sheetTitle")?.focus({ preventScroll: true });
  }

  // A cleared tab, read only: what was cleared, when each order was placed and, after a part clear, what stayed on the tab.
  function openCleared(id) {
    const c = data?.cleared.find((x) => x.id === id);
    if (!c) return;
    const row = (o, end) => html`<div class="item ${o.counts ? "" : "w-tab-not-counted"}"><span class="tx"><b>${ordered(o.createdAt)}${o.reference ? html` <span class="w-tab-figures">· ${o.reference}</span>` : ""}</b><span><span class="w-tab-figures">${o.packs} ${o.packs === 1 ? "bag" : "bags"} · ${weight(o.grams)} · </span>${o.status}${o.counts ? "" : " · cancelled, not counted"}</span>${o.lines?.length ? html`<span class="w-tab-figures">${lineText(o)}</span>` : ""}</span>${end ? html`<span class="end">${end}</span>` : ""}</div>`;
    openSheet(html`<div class="w-sheet w-tab-sheet ph-tab-sheet"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">${privateValue(c.business, "Cleared customer tab")}</h2><p class="hint">${c.kept?.length ? "Part cleared" : "Cleared"} ${date(c.clearedAt)} by ${c.clearedBy}${c.early ? html`<span class="w-tab-figures">, before it reached ${weight(data.threshold)}</span>` : ""}.</p></div><button class="btn soft" type="button" data-sheet="close">Close</button></div>
      ${reveal}
      <div class="w-tab-summary w-tab-figures"><span class="w-tab-kg big"><strong>${weight(c.grams)}</strong></span><span class="w-tab-meta">${c.packs} ${c.packs === 1 ? "bag" : "bags"}${Number.isFinite(c.pence) ? ` · ${money(c.pence)}` : ""}</span></div>
      ${c.items?.length ? html`<div class="w-tab-figures"><h3>What was cleared</h3>${itemList(c.items)}</div>` : ""}
      <h3>Orders cleared</h3>
      ${c.orders?.length ? html`<div class="group">${c.orders.map((o) => row(o))}</div>` : html`<p class="hint">The orders on this tab are no longer available.</p>`}
      ${c.kept?.length ? html`<h3>Kept on the tab</h3><div class="group">${c.kept.map((o) => row(o, html`<span class="pill">${NOW[o.now] || o.now}</span>`))}</div>` : ""}
      <div class="row w-actions">${c.invoiceId ? html`<a class="btn" href="#payment-hub/invoices?invoice=${c.invoiceId}">Open invoice</a>` : ""}<button class="btn soft" type="button" data-sheet="close">Done</button></div></div>`, (action) => { if (action === "tab-reveal") revealFigures(); });
    document.querySelector("#sheetTitle")?.focus({ preventScroll: true });
  }

  async function changeOrder(id, button) {
    const order = orderRecord;
    if (changingOrder || order?.id !== id || !button?.isConnected) return;
    changingOrder = button.disabled = true;
    try {
      await api("PUT", "/api/admin/wholesale/orders/" + encodeURIComponent(id) + "/tab", {ifVersion:order.version,onTab:!order.tab});
      toast(order.tab ? "Taken off the tab." : "Put on the tab.");
      if (button.isConnected) await reload();
    } catch (error) {
      toast(error.message);
      if (error.code === "conflict" && button.isConnected) await reload();
    } finally {
      changingOrder = false;
      button.disabled = false;
    }
  }
  return {
    view,
    clear() { request++; data = orderRecord = pickFor = null; pick.clear(); },
    async act(name, id, button) {
      if (name === "wh-tabs-history") {
        const heading = document.getElementById("phTabsCleared");
        heading?.scrollIntoView({ block: "nearest" });
        heading?.focus({ preventScroll: true });
      }
      if (name === "wh-tabs-open") { pickFor = null; openTab(id); }
      if (name === "wh-tabs-cleared") openCleared(id);
      if (name === "wh-tabs-order") await changeOrder(id, button);
    },
  };
};
