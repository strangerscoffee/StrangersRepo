"use strict";
// All quantities in the API are integer grams. Kilograms are only a display and input unit.
// The queue, packing schedule and printable plan use the same authorised demand snapshot.
window.AdminRoasting = function ({ html, svg, api, put, openSheet, closeSheet, reload, toast, active }) {
  const root = "/api/admin/roasting";
  const sections = { today: "Roast plan", batches: "Batches", stock: "Stock", purchasing: "Purchasing" };
  const tools = { plan: "Packing schedule", trace: "Traceability" };
  const kgFormat = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 3 });
  const amount = grams => kgFormat.format(grams / 1000);
  const kg = grams => grams == null ? "—" : amount(grams) + " kg";
  const grams = value => Math.round(Number(value) * 1000);
  const day = (date, long = false) => !date ? "No date" : new Date(date + "T12:00:00Z").toLocaleDateString("en-GB",
    { timeZone: "UTC", day: "numeric", month: long ? "long" : "short", ...(long ? { weekday: "long", year: "numeric" } : {}) });
  const stamp = ms => new Date(ms).toLocaleString("en-GB", { timeZone: "Europe/London", day: "numeric",
    month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const count = (n, label) => n.toLocaleString("en-GB") + " " + label + (n === 1 ? "" : label === "batch" ? "es" : "s");
  const sum = (rows, key) => rows.reduce((n, row) => n + row[key], 0);
  const press = (label, act, id = "", icon, css = "btn soft") =>
    html`<button type="button" class="${css}" data-act="rh-${act}" data-id="${id}">${icon && svg(icon)}${label}</button>`;
  const badge = (title, tone = "") => html`<span class="rh-badge ${tone}">${title}</span>`;
  const card = (title, content, action) => html`<section class="rh-card"><header><h2>${title}</h2>${action}</header>${content}</section>`;
  const empty = message => html`<p class="rh-empty">${message}</p>`;
  const numbers = items => html`<dl class="rh-numbers">${items.map(([key, value]) => html`<div><dt>${key}</dt><dd>${value}</dd></div>`)}</dl>`;
  const stack = (main, sub) => html`<span class="rh-stack"><strong>${main}</strong>${sub && html`<small>${sub}</small>`}</span>`;
  const product = (r, sub) => {
    const mark = (r.origin || r.title).replace(/[^a-z]/gi, "").slice(0, 2).toUpperCase();
    const tint = [...r.coffee].reduce((n, ch) => (n + ch.charCodeAt(0)) % 6, 0);
    return html`<span class="rh-product"><span class="rh-bag rh-label-${tint}" aria-hidden="true"><i>${mark}</i></span>
      ${stack(r.title, sub || [...new Set([r.origin, r.process].filter(Boolean))].join(" · "))}</span>`;
  };
  const illustration = html`<img class="rh-roaster" src="/admin/roaster.svg" alt="" width="364" height="270">`;
  const bean = html`<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3C10-1 0 11 3 17s11 6 16-1c4-6 2-11-2-13zM18 4c-8 4-2 12-12 16"/></svg>`;
  const printIcon = html`<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 8V3h12v5M6 17H4q-2 0-2-2v-5q0-2 2-2h16q2 0 2 2v5q0 2-2 2h-2M6 14h12v7H6zM17 11h.1"/></svg>`;

  let tab = "today", ahead = 0, undated = false, search = "", held = false, traceLot = "", data;
  const coffee = id => data.rows.find(r => r.coffee === id);
  const lot = id => data.lots.find(l => l.id === id);
  const title = id => coffee(id)?.title || id;
  const queue = () => data.rows.filter(r => r.demandGrams > 0);
  const available = () => data.lots.filter(l => l.availableGrams > 0);
  const needGreen = r => !r.demandGrams || r.remainingGrams === 0 ? 0 : r.batchesNeeded == null || !data.settings.chargeGrams ? null :
    r.batchesNeeded * data.settings.chargeGrams;
  const included = o => o.dispatchDate ? o.dispatchDate <= data.through : undated;
  const scope = () => (ahead ? "Through " + day(data.through) : "Due today or earlier") + (undated ? " + undated" : "");
  const shortDate = r => r.dueDay && r.dueDay <= data.through ?
    (r.dueDay < data.today ? "Overdue · " + day(r.dueDay) : r.dueDay === data.today ? "Due today" : "Due " + day(r.dueDay)) : "No date";
  const splitLots = r => r.greenBatches != null && r.batchesNeeded > r.greenBatches && needGreen(r) <= r.greenGrams;
  function blocker(r) {
    if (r.heldGrams) return "Review hold";
    if (!data.settings.yieldGrams) return "Set yield";
    if (r.greenGrams < needGreen(r)) return "Green short";
    return splitLots(r) ? "Split lots" : "";
  }
  function state(r) {
    if (r.stockGrams == null) return badge("Count needed", "warn");
    if (!r.remainingGrams) return badge("Covered", "ok");
    const risk = blocker(r);
    if (risk) return badge(risk, "warn");
    return r.batchCount ? badge("In progress", "acc") : badge("Queued");
  }
  function totals() {
    const rows = queue();
    const left = rows.some(r => r.remainingGrams == null) ? null : sum(rows, "remainingGrams");
    const batches = rows.some(r => r.batchesNeeded == null) ? null : sum(rows, "batchesNeeded");
    return { rows, left, batches, missing: rows.filter(r => r.stockGrams == null),
      released: sum(data.rows, "releasedGrams"), held: sum(data.rows, "heldGrams"),
      green: batches == null ? null : batches * data.settings.chargeGrams };
  }
  function hero({ left, missing, held, batches }) {
    const label = ahead || undated ? scope() : "Today’s production";
    const ready = left == null || data.issues.length ? null : data.demandGrams - left;
    const covered = data.demandGrams && ready != null ? Math.floor(100 * ready / data.demandGrams) : null;
    return html`<section class="rh-hero">
      <div class="rh-hero-main">
        <div class="rh-scope"><button type="button" class="rh-coverage" data-act="rh-scope" aria-haspopup="dialog" aria-label="Change plan coverage. ${label}">${label}${svg("tune")}</button></div>
        ${data.issues.length ? html`<h2>Check order lines</h2>
          <span>${kg(data.demandGrams)} to pack from verified lines</span>` :
          missing.length ? html`<h2>Stock to check</h2>
          <span>${kg(data.demandGrams)} to pack · ${count(missing.length, "coffee")} to count</span>` :
          html`<h2>${left ? kg(left) + " left to roast" : data.demandGrams ? "Roasting covered" : "No coffee due"}</h2>
          <span>${[kg(data.demandGrams) + " to pack", held ? kg(held) + " on hold" : batches ? count(batches, "batch") + " needed" : ""].filter(Boolean).join(" · ")}</span>`}
        ${covered != null && html`<div class="rh-progress">
          <progress value="${ready}" max="${data.demandGrams}" aria-label="Roasted stock covering planned demand"></progress>
          <b>${covered}% covered</b>
        </div>`}
      </div>
      ${illustration}
    </section>`;
  }
  function planEmpty() {
    if (data.issues.length) return empty("Check the flagged order lines before relying on this plan.");
    if (!data.futureCount && (!data.undatedCount || undated)) return empty("No unpacked coffee due in this plan.");
    return html`<div class="rh-empty rh-empty-action">No coffee due in this plan. Other orders fall outside the current dates.
      ${press("Change coverage", "scope", "", "tune", "rh-text")}</div>`;
  }
  function demandCard(rows) {
    const content = rows.length ? html`<div class="rh-demand">
      ${rows.map(r => {
        const detail = [kg(r.demandGrams) + " ordered", r.stockGrams == null ? null : kg(r.stockGrams) + " ready",
          r.heldGrams > 0 ? kg(r.heldGrams) + " held" : null].filter(Boolean).join(" · ");
        const risk = blocker(r);
        return press(html`<span class="rh-sign">${bean}</span>${stack(r.title, detail)}
          ${!r.remainingGrams ? state(r) : risk ? stack(kg(r.remainingGrams) + " needed", badge(risk, "warn")) :
            badge(kg(r.remainingGrams) + " needed", "acc")}`, "coffee", r.coffee, null, "rh-row rh-demand-row");
      })}
    </div>` : planEmpty();
    return card("Demand by coffee", content, press("Stock", "tab", "stock", null, "rh-text"));
  }
  function attention(t) {
    const alerts = [];
    function add(label, caption, action, id, icon = "warn") {
      alerts.push(press(html`<span class="rh-sign">${svg(icon)}</span>${stack(label, caption)}${svg("chev")}`, action, id, null, "rh-row rh-alert"));
    }
    if (data.issues.length) add("Check order lines", count(data.issues.length, "issue") + " in the order data", "issues");
    if (data.overdueCount) add("Dispatch overdue", count(data.overdueCount, "order") + " still to pack", "tab", "plan", "clock");
    if (data.undatedCount && !undated) add(count(data.undatedCount, "order") + " without a date", kg(data.undatedGrams) + " outside this plan", "scope", "", "cal");
    if (t.missing.length) add("Count roasted stock", t.missing.length === 1 ? t.missing[0].title : count(t.missing.length, "coffee") + " need a count", "count", t.missing[0].coffee, "bag");
    if (!data.settings.yieldGrams) add("Set batch size", "Confirm green weight and expected yield", "settings", "", "roasting");
    const short = t.rows.filter(r => !r.heldGrams && needGreen(r) > r.greenGrams);
    if (short.length) add("Green coffee short", short.length === 1 ? short[0].title + " · " + kg(needGreen(short[0]) - short[0].greenGrams) + " short" :
      count(short.length, "coffee") + " need more stock", "tab", "purchasing");
    const split = t.rows.find(r => !r.heldGrams && splitLots(r));
    if (split) add("Split lots", split.title + " needs smaller charges across lots", "coffee", split.coffee, "bag");
    if (t.held) add("Quality review", count(data.heldCount, "batch") + " on hold · " + kg(t.held), "held", "", "clock");
    return card("Needs attention", alerts.length ? html`<div class="rh-alert-list">${alerts}</div>` :
      html`<div class="rh-alert rh-empty"><span class="rh-sign rh-clear">${svg("ok")}</span>${stack("Nothing flagged", data.cutoff ? "Royal Mail collection by " + data.cutoff : "All checks for this plan are clear.")}</div>`,
      badge(alerts.length, alerts.length ? "warn" : "ok"));
  }
  function queueCard(rows) {
    const content = rows.length ? html`<div class="rh-table rh-plan">
      <div class="rh-head rh-line"><span>Coffee</span><span>Next dispatch</span>
        <span class="rh-wide">Demand</span><span class="rh-wide">Available</span>
        <span>To roast</span><span>Status</span></div>
      ${rows.map(r => press(html`${product(r)}
        <span class="rh-due">${shortDate(r)}</span>
        <span class="rh-wide">${kg(r.demandGrams)}</span><span class="rh-wide">${kg(r.stockGrams)}</span>
        ${stack(kg(r.remainingGrams), r.batchesNeeded == null ? "" : count(r.batchesNeeded, "batch") )}
        ${state(r)}${svg("chev")}`, "coffee", r.coffee, null, "rh-row rh-line"))}
    </div>` : planEmpty();
    return card("Roast queue", content, badge(count(rows.length, "coffee")));
  }
  function breakdown(t) {
    const segments = [
      ["Overdue", data.overdueGrams, "warn"],
      ["Due today", 0, "today"],
      ["Upcoming", 0, "next"],
      ["No date", data.undatedGrams, "open"],
    ];
    for (const r of data.rows) for (const o of r.orders) {
      if (o.dispatchDate && o.dispatchDate >= data.today) segments[o.dispatchDate === data.today ? 1 : 2][1] += o.grams;
    }
    const total = segments.reduce((n, [, grams]) => n + grams, 0);
    const parts = segments.filter(([, grams]) => grams > 0);
    const body = total ? html`<div class="rh-breakdown">
      <strong>${kg(total)}</strong>
      <div class="rh-strip" aria-hidden="true">${parts.map(([,g,tone]) => html`<i class="rh-swatch ${tone}" style="flex-grow:${g}"></i>`)}</div>
      ${parts.map(([key,g,tone]) => html`<div class="rh-split"><i class="rh-swatch ${tone}"></i>${key}<strong>${kg(g)}</strong></div>`)}
    </div>` : empty("No unpacked wholesale coffee.");
    return card("All open demand", html`${body}${total > 0 && html`<div class="rh-inset">${kg(t.released)} released today</div>`}`);
  }
  function batchRow(batch) {
    return press(html`${product(batch, batch.code + " · " + batch.lotCode)}
      ${stack(kg(batch.roastedGrams), batch.status === "held" ? badge("On hold", "warn") : badge("Released", "ok"))}${svg("chev")}`,
      "batch", batch.id, null, "rh-row rh-entry");
  }
  function today(t) {
    return html`
      ${data.issues.length > 0 && html`<div class="rh-issue">${press(count(data.issues.length, "order issue") + " excluded from demand", "issues", "", "warn", "rh-text")}</div>`}
      <div class="rh-home">
        <div class="rh-side">${demandCard(t.rows)}
          ${card("Latest batch", data.batches.length ? batchRow(data.batches[0]) : empty("Log your first roast to see its batch and quality status here."),
            press(html`All batches ${svg("chev")}`, "tab", "batches", null, "rh-text"))}</div>
        <div class="rh-side">${attention(t)}${breakdown(t)}</div>
      </div>`;
  }

  function plan(t) {
    const schedule = t.rows.flatMap(r => r.orders.filter(included).map(o => ({ r, o })))
      .sort((a, b) => (a.o.dispatchDate || "~").localeCompare(b.o.dispatchDate || "~") || a.o.id.localeCompare(b.o.id));
    return html`${numbers([["Left to roast", kg(t.left)], ["Batches left", t.batches ?? "—"], ["Green needed", kg(t.green)]])}
      ${card("Production settings", html`<div class="rh-inset">
        ${data.settings.chargeGrams ? kg(data.settings.chargeGrams) + " green per batch · " + kg(data.settings.yieldGrams) + " expected yield" : "Set the charge and yield to calculate batches."}
        ${t.missing.length ? html`<p>Count roasted stock for ${count(t.missing.length, "coffee")} to complete this plan.</p>` : ""}
        ${data.issues.length ? press(count(data.issues.length, "order issue"), "issues", "", "warn", "rh-text") : ""}
      </div>`, press("Set batch size", "settings", "", "tune", "rh-text"))}
      ${queueCard(t.rows)}
      ${card("Packing schedule", html`${data.cutoff && html`<p class="rh-inset">Royal Mail collection by ${data.cutoff} UK time</p>`}
        ${schedule.length ? schedule.map(({r,o}) => press(html`
          ${stack(o.business || o.reference, r.title + " · " + count(o.bags, "bag") + " · " + kg(o.grams))}
          ${badge(day(o.dispatchDate), o.dispatchDate && o.dispatchDate < data.today ? "warn" : "")}${svg("chev")}`,
          "coffee", r.coffee, null, "rh-row rh-entry")) : empty("No bags due in this plan.")}`, badge(count(data.orderCount, "order")))}
      ${data.futureCount > 0 && html`<p class="rh-note">${count(data.futureCount, "order")} due later · ${kg(data.futureGrams)} beyond this plan</p>`}`;
  }
  // Stock and purchasing share the same full list. Filter only those already
  // authorised rows, keeping the plan totals and availability unchanged.
  let lotQuery = "";
  const words = text => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  function matchingLots() {
    const terms = words(lotQuery.trim()).split(/\s+/);
    const names = new Map(data.rows.map(r => [r.coffee, r.title]));
    return new Set(data.lots.filter(l => {
      const text = words([names.get(l.coffee), l.title, l.code, l.supplier].join(" "));
      return terms.every(t => text.includes(t));
    }).map(l => l.id));
  }
  const lotCount = n => n === data.lots.length ? count(n, "lot") : n + " of " + data.lots.length + " lots";
  function filterLots(value) {
    if (!active() || !data || !["stock","purchasing"].includes(tab)) return;
    const list = document.querySelector(".rh-lots");
    if (!list) return;
    lotQuery = value;
    const matches = matchingLots();
    for (const button of list.querySelectorAll('[data-act="rh-lot"]')) button.hidden = !matches.has(button.dataset.id);
    list.querySelector(".rh-lot-empty").hidden = matches.size > 0;
    list.querySelector('[data-act="rh-lot-clear"]').hidden = !value;
    document.querySelector("#rhLotCount").textContent = lotCount(matches.size);
  }
  function lotList(bySupplier = false) {
    const titleText = bySupplier ? "Suppliers & lots" : "Green lots";
    if (!data.lots.length) return card(titleText, empty("Add a green lot with its supplier and weight to start logging batches."));
    const matches = matchingLots();
    return card(titleText, html`<div class="rh-lots">
      <div class="rh-find"><label class="search">${svg("search")}<input type="search" id="rhLotQuery" maxlength="100"
        autocomplete="off" placeholder="Lot, coffee or supplier" aria-label="Filter lots by code, coffee or supplier" value="${lotQuery}"></label>
        <button type="button" class="rh-text" data-act="rh-lot-clear" ${!lotQuery && html`hidden`}>Clear</button>
      </div>
      <p class="rh-empty rh-lot-empty" ${matches.size > 0 && html`hidden`}>No matching lots. Try a shorter name or a lot code.</p>
      ${data.lots.map(l => html`<button type="button" class="rh-row rh-entry" data-act="rh-lot"
        data-id="${l.id}" ${!matches.has(l.id) && html`hidden`}>
        ${bySupplier ? stack(l.supplier, title(l.coffee) + " · " + l.code) :
          product({coffee: l.coffee, title: title(l.coffee)}, l.code + " · " + l.supplier)}
        ${stack(kg(l.availableGrams), l.availableGrams === 0 ? badge("Empty") : "On hand")}${svg("chev")}</button>`)}
    </div>`, html`<span class="rh-badge" role="status" id="rhLotCount">${lotCount(matches.size)}</span>`);
  }
  function stock(t) {
    const inPlan = t.rows.length ? t.rows : data.rows;
    const other = t.rows.length ? data.rows.filter(r => !r.demandGrams) : [];
    const known = inPlan.filter(r => r.stockGrams != null);
    const stockRow = r => press(html`${product(r, r.stockChanged ? "Packing changed · count again" : r.countedDay ? "Last count " + day(r.countedDay) : "No count yet")}
      ${r.stockGrams == null ? badge("Count stock", "acc") : stack(kg(r.stockGrams), "Available")}${svg("chev")}`,
      "count", r.coffee, null, "rh-row rh-entry");
    return html`${numbers([["Green stock", kg(sum(data.lots, "availableGrams"))], ["Green needed", t.green == null ? "To check" : kg(t.green)], ["Lots", data.lots.length]])}
      <div class="rh-stock">
      ${lotList()}
      ${card("Roasted stock", html`<p class="rh-inset">${t.missing.length
        ? "Count unpacked stock for " + count(t.missing.length, "coffee") + " to complete this plan."
        : "Count unpacked coffee available now. Released batches update today’s confirmed counts."}</p>
        ${inPlan.length ? inPlan.map(stockRow) : empty("No coffees in the catalogue yet.")}
        ${other.length > 0 && html`<details data-preserve-open="rh-other-coffees">
          <summary>Outside this plan (${other.length})</summary>${other.map(stockRow)}</details>`}`,
        badge(known.length + " of " + inPlan.length + " counted"))}</div>`;
  }
  function history(t) {
    const tracing = tab === "trace";
    const selected = traceLot && lot(traceLot);
    const resultCount = data.moreBatches ? "Latest " + data.batches.length : count(data.batches.length, "batch");
    return html`${tracing ? "" :
      numbers([["Logged today", sum(data.rows, "batchCount")], ["Released today", kg(t.released)], ["All on hold", kg(t.held)]])}
      ${card(tracing ? "Lot to batch" : "Recent batches", html`
        ${traceLot && html`<div class="rh-filter">
          <strong>${selected ? "Lot " + selected.code + " · " + title(selected.coffee) : "Lot unavailable"}</strong>
          ${press("Clear lot", "trace-clear", "", "x", "rh-text")}</div>`}
        <form class="rh-find" role="search" aria-label="Search batches">
          <label class="search">${svg("search")}<input type="search" id="rhQuery" maxlength="100" value="${search}"
            placeholder="Batch, lot or coffee" aria-label="Batch, lot, supplier, coffee, operator or note" enterkeyhint="search"></label>
          <button type="submit" class="btn soft" data-act="rh-search">Search</button>
          <small>Also search by supplier, operator or roast notes.</small>
        </form>
        ${(held || data.heldCount > 0 || search) && html`<div class="rh-filter">
          ${(held || data.heldCount > 0) && html`<button type="button" class="rh-text" data-act="rh-held" aria-pressed="${String(held)}">
            ${svg(held ? "ok" : "tune")}On hold${search || traceLot ? "" : " (" + data.heldCount + ")"}</button>`}
          ${search && press(html`<span>Clear “${search}”</span>`, "clear", "", "x", "rh-text")}
        </div>`}
        ${data.batches.length ? data.batches.map(b => press(html`
          ${product(b, b.code + " · " + b.lotCode)}
          ${stack(kg(b.roastedGrams), b.status === "held" ? badge("On hold", "warn") : badge("Released", "ok"))}
          ${stack(tracing ? b.supplier : b.operator, stamp(b.at))}${svg("chev")}`, "batch", b.id, null, "rh-row rh-entry rh-history")) :
          empty((search || traceLot) && held ? "No held batches match. Turn off On hold to include released batches." :
            traceLot ? search ? "No matching batches in this lot." : "No batches recorded for this lot." :
            search ? "No matching batches. Try a lot code or the coffee name." : held ? "No batches on hold. Turn off On hold to see released coffee." :
            "Log your first roast to track its lot, weight and quality status here.")}
        ${data.moreBatches && empty("Showing the latest matches. Narrow your search to find an older roast.")}`,
      html`<span role="status">${badge(resultCount)}</span>`)}`;
  }
  // The green purchase review is read-only. All weights come from the same authorised snapshot
  // as the production plan. Held or uncounted stock must be checked before relying on a shortfall.
  function purchasing(t) {
    const rows = t.rows.map(r => {
      const needed = needGreen(r);
      const gap = needed == null ? null : Math.max(0, needed - r.greenGrams);
      if (r.stockGrams == null) return {r, status: "Count stock", act: "count"};
      if (r.heldGrams && r.remainingGrams) return {r, status: "Review hold", act: "held"};
      if (needed == null) return {r, status: "Set yield", act: "settings"};
      if (splitLots(r)) return {r, status: "Split lots", act: "coffee"};
      return {r, status: gap ? kg(gap) + " short" : "Covered", gap, act: "coffee"};
    });
    const short = rows.filter(v => v.gap > 0);
    const check = rows.filter(v => v.gap == null);
    const covered = rows.filter(v => v.gap === 0);
    const list = [...short, ...check, ...covered];
    return html`${numbers([["Green shortfall", data.issues.length || check.length ? "To check" : kg(sum(short, "gap"))],
        ["Coffees to check", check.length], ["Covered", covered.length]])}
      <div class="rh-stock">
      ${card("Green coffee needs", html`<p class="rh-inset">Shortfalls allow for the stock on hand and the green weight of full batches. Check each batch fits a single lot.
        ${data.issues.length > 0 && press(count(data.issues.length, "order issue"), "issues", "", "warn", "rh-text")}</p>
        ${list.length ? list.map(({r, status, act, gap}) => press(html`
          ${product(r, (act === "held" ? kg(r.heldGrams) + " on hold" : needGreen(r) == null ? "Requirement unknown" :
            kg(needGreen(r)) + " needed") + " · " + kg(r.greenGrams) + " in stock")}
          ${badge(status, gap === 0 ? "ok" : "warn")}${svg("chev")}`, act, r.coffee, null, "rh-row rh-entry")) :
          planEmpty()}`, press("View stock", "tab", "stock", null, "rh-text"))}
      ${lotList(true)}</div>
    `;
  }

  const tabButtons = entries => Object.entries(entries).map(([id,name]) => html`<button type="button" data-act="rh-tab" data-id="${id}"
      ${tab === id && html`aria-current="page"`}>${name}</button>`);
  function controls(showDates) {
    return html`<div class="rh-scope">
      ${showDates && press(html`<span>${scope()}${data.undatedCount > 0 && !undated &&
        html`<small>${count(data.undatedCount, "undated order")} excluded</small>`}</span>`, "scope", "", "tune", "rh-text")}
      <button class="rh-icon" data-act="rh-refresh" type="button" title="Refresh" aria-label="Refresh">${svg("refresh")}</button>
      ${tab === "today" && html`<button class="rh-icon" data-act="rh-print" type="button" title="Print plan" aria-label="Print plan">${printIcon}</button>`}
    </div>`;
  }
  function render() {
    const t = totals(), stockView = tab === "stock" || tab === "purchasing";
    const shortcuts = html`<div class="rh-tools">
      <nav class="rh-tabs" aria-label="Production tools">${tabButtons(tools)}</nav>
      ${controls(tab === "plan" || stockView)}
    </div>`;
    const log = press(html`${bean}Log a roast`, "log", "", null, "btn");
    const actions = stockView ? html`${press("Count stock", "count", "", "bag", "btn rh-outline")}
          ${press("Add lot", "add", "", "plus", "btn")}` :
      html`${tab === "plan" ? press(html`${printIcon}Print plan`, "print", "", null, "btn rh-outline") :
        press("Plan batch", "prepare", "", "plus", "btn rh-outline")}${log}`;
    return html`<div class="rh-hub">
      <header class="rh-title">
        <div><h1>Roastery</h1><p>Production, quality checks and green coffee.</p></div>
        <div class="rh-actions">${actions}</div>
      </header>
      <nav aria-label="Roastery" class="rh-tabs rh-primary">${tabButtons(sections)}</nav>
      <p id="rhRefreshError" role="alert" hidden></p>
      ${tab === "today" && hero(t)}
      ${shortcuts}
      ${tab === "today" ? today(t) : tab === "plan" ? plan(t) : tab === "stock" ? stock(t) :
        tab === "purchasing" ? purchasing(t) : history(t)}
    </div>`;
  }

  // Use a compact, static plan for printing, independent of where the operator opened it.
  async function printPlan() {
    // The colours for paper. Without them it still prints black on white.
    await window.SCAdminAssets.load("paper").catch(() => {});
    if (!data) return;
    const t = totals(), paper = document.createElement("section");
    paper.className = "rh-paper";
    put(paper, html`<h1>Strangers · Roast plan</h1><p>${day(data.today, true)} · ${scope()}</p>
      <p>Demand ${kg(data.demandGrams)} · Left to roast ${kg(t.left)} · Green needed ${kg(t.green)}</p>
      <p>${data.settings.chargeGrams ? "Batch size " + kg(data.settings.chargeGrams) + " · Expected yield " + kg(data.settings.yieldGrams) : "Batch size needed"}
        ${data.cutoff ? " · Royal Mail collection by " + data.cutoff : ""}</p>
      ${!undated && data.undatedCount > 0 && html`<p>${count(data.undatedCount, "undated order")} excluded</p>`}
      ${data.issues.map(i => html`<p>${i.reference} · ${i.reason}</p>`)}
      <table><thead><tr><th>Coffee</th><th>Demand</th><th>Available</th><th>To roast</th><th>Batches</th><th>Green on hand</th></tr></thead>
      <tbody>${t.rows.map(r => html`<tr><th>${r.title}</th><td>${kg(r.demandGrams)}</td><td>${r.stockGrams == null ? "Count needed" : kg(r.stockGrams)}</td>
        <td>${kg(r.remainingGrams)}</td><td>${r.batchesNeeded ?? "—"}</td><td>${kg(r.greenGrams)}</td></tr>`)}</tbody></table>
      <h2>Packing schedule</h2>${t.rows.map(r => r.orders.filter(included).map(o => html`<p>${day(o.dispatchDate)} · ${o.business} · ${o.reference} · ${r.title} · ${count(o.bags, "bag")} · ${kg(o.grams)}</p>`))}`);
    document.body.append(paper);
    try { window.print(); } finally { paper.remove(); }
  }

  const secondary = (name, text, id = "") => html`<button type="button" class="btn soft" data-sheet="${name}" data-id="${id}">${text}</button>`;
  const info = rows => html`<dl class="rh-details">${rows.map(([key,value]) => html`<div><dt>${key}</dt><dd>${value}</dd></div>`)}</dl>`;
  const defaultButtons = secondary("close", "Done");
  function sheet(title, body, footer = defaultButtons, submit) {
    openSheet(html`<form class="sheetform rh-form"><h2 id="sheetTitle">${title}</h2>
      <div class="sheetform-body">${body}</div>
      <div class="sheetform-actions"><p class="rh-error" role="alert" hidden></p><div class="row">${footer}</div></div></form>`,
    async (act, owner) => {
      if (!active() || !owner.isConnected) return;
      if (act !== "submit") return action("rh-" + act, owner.dataset.id, owner);
      if (!submit) return;
      const error = owner.querySelector(".sheetform-actions .rh-error");
      error.hidden = true;
      try { await submit(Object.fromEntries(new FormData(owner)), owner); }
      catch (e) {
        if (active() && owner.isConnected) {
          error.textContent = e.message;
          error.hidden = false;
        }
      }
    });
    return document.querySelector("#sheet .rh-form");
  }
  function edit(heading, body, label, submit) {
    return sheet(heading, body, html`${secondary("close","Cancel")}<button type="submit" class="btn">${label}</button>`, submit);
  }
  function record(heading, body, label, fields, saved) {
    // Only a changed command gets a new key. A lost acknowledgement must not deduct the same lot twice.
    let identity, requestId;
    return edit(heading, body, label, async (values, form) => {
      const payload = fields(values);
      const key = JSON.stringify(payload);
      if (identity !== key) { requestId = crypto.randomUUID(); identity = key; }
      // The shell locks Submit. Also keep the visible values aligned with the pending command.
      const controls = [...form.querySelectorAll("input:enabled,select:enabled,textarea:enabled")];
      controls.forEach(control => { control.disabled = true; });
      form.setAttribute("aria-busy", "true");
      try {
        const result = await api("POST", root, { ...payload, requestId });
        if (!active()) return;
        if (result?.ok !== true) throw new Error("Couldn’t confirm this save. Retry the same details.");
        if (form.isConnected) {
          closeSheet();
          toast(saved);
        }
        await reload();
      } finally {
        if (form.isConnected) {
          controls.forEach(control => { control.disabled = false; });
          form.removeAttribute("aria-busy");
        }
      }
    });
  }
  const textField = (name, label, max) => html`<label class="field"><span>${label}</span>
    <input name="${name}" maxlength="${max}" required></label>`;
  const weight = (name, label, value = null, step = .001, min = 0, max = 5000) =>
    html`<label class="field"><span>${label} (kg)</span>
      <input name="${name}" type="number" inputmode="decimal" required value="${value == null ? "" : value / 1000}" min="${min}" step="${step}" max="${max}"></label>`;
  const select = (name, label, choices, selected) => html`<label class="field"><span>${label}</span>
    <select name="${name}" required>${choices.map(([value, label]) =>
      html`<option value="${value}" ${value === selected && html`selected`}>${label}</option>`)}</select></label>`;
  const chooser = id => select("coffee", "Coffee", [["", "Choose coffee"], ...data.rows.map(r => [r.coffee, r.title])], id);
  // An observed weight or quality decision belongs to one coffee or lot. Switching back
  // within this form restores the operator's draft without applying it to a different record.
  function separateDrafts(selector, controls) {
    let selected = selector.value;
    const drafts = new Map();
    const snapshot = () => controls.map(control => control.value);
    const defaults = snapshot();
    selector.addEventListener("change", () => {
      if (selected === selector.value) return;
      if (selected) drafts.set(selected, snapshot());
      if (drafts.size) {
        const values = drafts.get(selector.value) || defaults;
        controls.forEach((control, index) => { control.value = values[index]; });
      }
      selected = selector.value;
    });
  }
  function settings() {
    const s = data.settings;
    const form = record("Set batch size", html`<p>Enter both weights in 10 g steps. These settings also apply to Wholesale Insights.</p>
      <div class="rh-pair">${weight("chargeGrams", "Green weight", s.chargeGrams, .01, .01, 500)}
        ${weight("yieldGrams", "Expected yield", s.yieldGrams, .01, .01, 500)}</div>`, "Save settings", f =>
      ({ action: "settings", chargeGrams: grams(f.chargeGrams), yieldGrams: grams(f.yieldGrams), ifVersion: s.version }), "Batch size saved");
    const {chargeGrams, yieldGrams} = form.elements;
    const limit = () => { yieldGrams.max = Math.min(500, chargeGrams.valueAsNumber || 500); };
    form.addEventListener("input", limit);
    limit();
  }
  function addLot(id) {
    record("Add a green lot", html`${chooser(id)}${textField("code", "Lot code", 64)}${textField("supplier", "Supplier", 100)}
      ${weight("grams", "Green weight", null, .001, .001)}`, "Save lot", f =>
      ({ action: "lot", coffee: f.coffee, code: f.code.trim(), supplier: f.supplier.trim(), grams: grams(f.grams) }), "Green lot added");
  }
  function countStock(id) {
    const { rows, today: countedDay } = data;
    const form = record("Count roasted stock", html`${chooser(id)}
      <div class="rh-count-hint" aria-live="polite"></div>
      <p>Enter the unpacked coffee available now, including today’s released batches. Exclude coffee on hold. This replaces the count in Wholesale Insights.</p>
      ${weight("grams", "Available roasted weight")}`, "Save count", f =>
      ({ action: "stock", countedDay, coffee: f.coffee, grams: grams(f.grams), ifVersion: rows.find(r => r.coffee === f.coffee).stockVersion }),
      "Roasted stock updated");
    const hint = form.querySelector(".rh-count-hint");
    function previous() {
      const row = rows.find(r => r.coffee === form.elements.coffee.value);
      hint.textContent = !row ? "" : row.stockChanged ? "Packing has changed since the last count. Count again." :
        row.stockGrams != null ? kg(row.stockGrams) + " recorded today." : "No confirmed count today.";
    }
    separateDrafts(form.elements.coffee, [form.elements.grams]);
    form.elements.coffee.addEventListener("change", previous);
    previous();
  }
  function lotPicker(lots, selected) {
    const choices = lots.map(l => [l.id, l.code + " · " + title(l.coffee) + " · " + kg(l.availableGrams)]);
    // A lot identifies the source of a roast. Never silently default to one of several.
    if (lots.length > 1) choices.unshift(["", "Choose a green lot"]);
    return select("lotId", "Green lot", choices, selected || choices[0][0]);
  }
  function planBatch(id) {
    const lots = available().filter(l => !id || l.coffee === id), {settings} = data;
    const schedule = secondary("tab", "Packing schedule", "plan");
    if (!settings.chargeGrams || !lots.length) {
      const missing = !settings.chargeGrams;
      return sheet("Plan batch", html`<p>${missing ? "Set a green charge and expected yield to estimate the output of a batch." :
        "Add a green lot before planning a batch."}</p>${schedule}`,
        html`${secondary("close", "Cancel")}${missing ? secondary("settings", "Set batch size") : secondary("add", "Add lot", id)}`);
    }
    const form = edit("Plan batch", html`
      ${lotPicker(lots)}${weight("greenGrams", "Proposed green weight", settings.chargeGrams, .001, .001, 500)}
      <div class="rh-calculation" aria-live="polite"></div>
      <p>Estimate based on ${kg(settings.yieldGrams)} from a ${kg(settings.chargeGrams)} charge. Planning leaves stock unchanged. Enter the actual yield after roasting.</p>
      ${schedule}`, "Continue to log", f => {
        const selected = lots.find(l => l.id === f.lotId);
        const charge = grams(f.greenGrams);
        if (!selected || charge < 1 || charge > selected.availableGrams) throw new Error("Check the lot and available weight.");
        if (lot(f.lotId)?.version !== selected.version || settings.version !== data.settings.version) {
          throw new Error("The stock or batch settings changed. Reopen the plan to check them.");
        }
        // Carry forward the operator’s choice, never a predicted yield or a quality decision.
        logBatch(selected.coffee, f.lotId, charge);
      });
    const {lotId, greenGrams} = form.elements;
    function recalculate() {
      const selected = lots.find(l => l.id === lotId.value);
      const charge = grams(greenGrams.value);
      const row = selected && coffee(selected.coffee);
      greenGrams.max = selected ? Math.min(500, selected.availableGrams / 1000) : 500;
      const usable = row && greenGrams.validity.valid && charge > 0 && charge <= selected.availableGrams && charge <= 500000;
      const projected = usable ? Math.round(charge * settings.yieldGrams / settings.chargeGrams) : null;
      const left = usable && row.remainingGrams != null ? Math.max(0, row.remainingGrams - projected) : null;
      put(form.querySelector(".rh-calculation"), row ? html`
        ${numbers([["In lot", kg(selected.availableGrams)], ["Est. yield", kg(projected)], ["Still needed", kg(left)]])}
        ${!usable ? html`<p class="rh-error">Enter up to ${kg(Math.min(selected.availableGrams, 500000))} in 1 g steps.</p>` : row.stockGrams == null && row.demandGrams > 0 ?
          html`<p>Count roasted stock to check the remaining demand.</p>` : row.heldGrams > 0 ?
            html`<p>${kg(row.heldGrams)} awaiting release. Check held batches before roasting more.</p>` :
            projected > row.remainingGrams && row.remainingGrams != null ? html`<p>${kg(projected - row.remainingGrams)} above this plan’s remaining demand.</p>` : ""}
        ` : html``);
    }
    form.addEventListener("input", recalculate);
    recalculate();
  }
  function logBatch(id, selected, charge = data.settings.chargeGrams) {
    const lots = available().filter(l => !id || l.coffee === id);
    if (!lots.length) {
      sheet("Green coffee needed", html`<p>Add a green lot${id && " for " + title(id)} or update a depleted lot before logging a batch.</p>`,
        html`${secondary("close", "Cancel")}${secondary("add", "Add lot", id)}`);
      return;
    }
    const form = record("Log a batch", html`
      ${lotPicker(lots, selected)}
      <div class="rh-lot-preview"></div>
      <div class="rh-pair">${weight("greenGrams", "Green weight", charge, .001, .001, 500)}
        ${weight("roastedGrams", "Roasted weight", null, .001, .001, 500)}</div>
      <div class="rh-calculation" aria-live="polite"></div>
      ${select("status", "Quality status", [["held", "Hold for review"], ["released", "Release to stock"]], "held")}
      <label class="field"><span>Roast notes (optional)</span><textarea rows="2" name="note" maxlength="400"></textarea></label>
      <p>Saving deducts the green weight from this lot. Only released coffee updates a confirmed count for today.</p>`,
      "Save batch", f => ({ action: "batch", lotId: f.lotId, ifVersion: lots.find(l => l.id === f.lotId).version,
        greenGrams: grams(f.greenGrams), roastedGrams: grams(f.roastedGrams), status: f.status, note: f.note.trim() }), "Batch logged");
    const { lotId, greenGrams, roastedGrams } = form.elements;
    function calculate() {
      const l = lots.find(l => l.id === lotId.value), g = grams(greenGrams.value), r = grams(roastedGrams.value);
      greenGrams.max = l ? Math.min(500, l.availableGrams / 1000) : 500;
      roastedGrams.max = g > 0 ? Math.min(500, g / 1000) : 500;
      const chargeOK = l && greenGrams.validity.valid;
      const valid = chargeOK && roastedGrams.validity.valid;
      const error = l && greenGrams.value && !chargeOK ? "Enter up to " + kg(Math.min(l.availableGrams, 500000)) + " of green coffee in 1 g steps." :
        chargeOK && roastedGrams.value && !valid ? "Roasted weight must be between 1 g and " + kg(g) + " in 1 g steps." : "";
      put(form.querySelector(".rh-lot-preview"), l ? product(l, l.code + " · " + kg(l.availableGrams) + " available") : html``);
      put(form.querySelector(".rh-calculation"), html`${numbers([["Roast yield", valid ? (100 * r / g).toFixed(1) + "%" : "—"],
        ["Weight loss", valid ? kg(g - r) : "—"], ["Green left", chargeOK ? kg(l.availableGrams - g) : "—"]])}
        ${error && html`<p class="rh-error">${error}</p>`}`);
    }
    separateDrafts(lotId, [greenGrams, roastedGrams, form.elements.status, form.elements.note]);
    lotId.addEventListener("change", calculate);
    form.addEventListener("input", calculate);
    calculate();
  }
  function inspectBatch(b) {
    const held = b.status === "held";
    sheet("Batch " + b.code, html`${product(b, stamp(b.at))}
      ${numbers([["Green", kg(b.greenGrams)], ["Roasted", kg(b.roastedGrams)], ["Yield", (100 * b.roastedGrams / b.greenGrams).toFixed(1) + "%"]])}
      ${info([["Green lot", b.lotCode], ["Supplier", b.supplier], ["Operator", b.operator],
        ["Quality", held ? badge("On hold", "warn") : badge("Released", "ok")],
        ...(b.releasedAt ? [["Released by", b.releasedBy], ["Released", stamp(b.releasedAt)]] : [])])}
      ${b.note && html`<p class="rh-note-body">${b.note}</p>`}`,
      html`${secondary("close", "Done")}${held ? secondary("release", "Release batch", b.id) : secondary("lot", "View lot", b.lotId)}`);
  }
  function inspectCoffee(r) {
    const short = blocker(r) === "Green short";
    sheet(r.title, html`${product(r)}${numbers([["Demand", kg(r.demandGrams)], ["Available", kg(r.stockGrams)], ["To roast", kg(r.remainingGrams)]])}
      ${info([["Batches needed", r.batchesNeeded ?? "—"], ["Green needed", kg(needGreen(r))], ["Green on hand", kg(r.greenGrams)],
        ["Released today", kg(r.releasedGrams)], ["All on hold", kg(r.heldGrams)]])}
      ${splitLots(r) && html`<p>The green stock spans several lots. Only ${count(r.greenBatches, "batch")} can use the full charge. Log smaller batches separately by lot.</p>`}
      ${short && html`<p class="rh-short">${kg(needGreen(r) - r.greenGrams)} short for full batches.</p>`}
      ${r.heldGrams > 0 && secondary("held", "Review held batches")}
      ${r.remainingGrams > 0 && r.greenGrams > 0 && secondary("prepare", "Plan batch", r.coffee)}
      <h3>Open orders</h3>
      ${r.orders.map(o => html`<div class="rh-order">${stack(o.business || o.reference, [o.reference, o.delivery, day(o.dispatchDate)].filter(Boolean).join(" · "))}
        ${stack(kg(o.grams), included(o) ? count(o.bags, "bag") : "Outside plan")}</div>`)}`,
      html`${secondary("close", "Done")}${r.stockGrams == null ? secondary("count", "Count stock", r.coffee) :
        !r.greenGrams || (short && tab === "purchasing") ? secondary("add", "Add lot", r.coffee) : secondary("log", "Log batch", r.coffee)}`);
  }
  function inspectLot(l) {
    const r = coffee(l.coffee);
    sheet("Green lot " + l.code, html`${product(r, l.supplier)}
      ${info([["Available in lot", kg(l.availableGrams)], ["All green for coffee", kg(r.greenGrams)], ["Needed for plan", kg(needGreen(r))]])}
      ${secondary("find", "Find batches by lot", l.id)}`,
      html`${secondary("close", "Done")}${secondary("recount", "Recount lot", l.id)}`);
  }
  function filters() {
    edit("Plan coverage", html`${select("ahead", "Include dispatches", [
      [0, "Due today or earlier"], [1, "Through tomorrow"], [7, "Through the next 7 days"]], ahead)}
      <label class="rh-checkbox"><input type="checkbox" name="undated" ${undated && html`checked`}>
        Include undated orders (${kg(data.undatedGrams)})</label>
      <p>Undated orders have no promised dispatch date. Including them adds their unpacked coffee to this plan.</p>`, "Apply plan",
      f => change({ ahead: Number(f.ahead), undated: !!f.undated }));
  }
  // Keep the previous rendering and its exact filters until the new read has succeeded.
  let pending;
  function refreshSearchId() {
    // Only refreshes preserve drafts. Search, Clear and tab changes apply their own values.
    if (pending) return "";
    if (tab === "trace" || tab === "batches") return "rhQuery";
    if (tab === "stock" || tab === "purchasing") return "rhLotQuery";
    return "";
  }
  async function change(values, focusSearch = false) {
    closeSheet();
    const next = pending = { tab, ahead, undated, search, held, traceLot, ...values };
    try {
      if (!await reload() || !active() || next !== pending) return;
      if (focusSearch) document.querySelector("#rhQuery")?.focus({ preventScroll: true });
      else if (values.tab) {
        document.querySelector('.rh-tabs [aria-current]')?.focus({ preventScroll: true });
        document.querySelector(".rh-hub")?.scrollIntoView({ block: "start" });
      }
    } finally { if (next === pending) pending = undefined; }
  }
  // Apply a search result once per navigation. Refreshing a plan should keep any
  // subsequent changes to its filters and must never reopen a dismissed sheet.
  let displayedTarget;
  function searchTarget() {
    const hash = window.location?.hash || "";
    const match = /^#roasting\?(?:batch=(RH-\d{6}-[A-F0-9]{8})|lot=([\w-]{16,64})|coffee=([a-z][a-z0-9-]{0,79}))$/.exec(hash);
    if (match) return { hash, entry: window.history?.state?.adminEntry, batch: match[1], lot: match[2], coffee: match[3] };
  }
  function openSearchResult() {
    const target = displayedTarget;
    if (!target || !active() || !data || target.hash !== window.location.hash) return;
    const row = target.batch ? data.batches.find(b => b.code === target.batch) :
      target.lot ? lot(target.lot) : coffee(target.coffee);
    if (!row) return toast("This Roastery record is no longer available.");
    if (target.batch) inspectBatch(row);
    else if (target.lot) inspectLot(row);
    else inspectCoffee(row);
  }
  async function view(read) {
    const next = pending || { tab, ahead, undated, search, held, traceLot };
    const target = searchTarget();
    const navigated = target?.hash !== displayedTarget?.hash || target?.entry !== displayedTarget?.entry;
    if (navigated) {
      Object.assign(next, { tab: !target ? "today" : target.coffee ? "stock" : "trace",
        search: target?.batch || "", traceLot: target?.lot || "", held: false });
    }
    const params = new URLSearchParams();
    if (next.ahead) params.set("ahead", next.ahead);
    if (next.undated) params.set("undated", 1);
    if (next.search) params.set(next.search === target?.batch ? "batchCode" : "q", next.search);
    if (next.traceLot) params.set("lotId", next.traceLot);
    if (next.held) params.set("held", 1);
    const snapshot = await read(root + (params.size ? "?" + params : ""));
    if (!active()) return html``;
    displayedTarget = target;
    if (navigated || next.tab !== tab) lotQuery = "";
    ({ tab, ahead, undated, search, held, traceLot } = next);
    data = snapshot;
    return render();
  }
  async function action(name, id) {
    if (!active() || !data) return;
    // A background refresh can finish while a detail sheet is opening.
    if ((["rh-release", "rh-batch"].includes(name) && !data.batches.some(b => b.id === id)) ||
        (["rh-recount", "rh-lot", "rh-find"].includes(name) && !lot(id)) ||
        (name === "rh-coffee" && !coffee(id))) {
      closeSheet();
      toast("This record has changed. Choose it again.");
      return reload();
    }
    switch (name) {
      case "rh-tab":
        if (Object.hasOwn(sections, id) || Object.hasOwn(tools, id)) {
          // Batch and trace views share the same ledger. Keep its applied filters when switching columns.
          return change(id === "batches" || id === "trace" ? {tab: id} : {tab: id, search: "", held: false, traceLot: ""});
        }
        break;
      case "rh-held": return tab !== "trace" && tab !== "batches" ? change({tab: "batches", held: true}) :
        change({held: !held, search: document.querySelector("#rhQuery").value.trim()});
      case "rh-refresh": return reload();
      case "rh-lot-clear": {
        const field = document.querySelector("#rhLotQuery");
        if (!field) return;
        field.value = "";
        filterLots("");
        field.focus({ preventScroll: true });
        return;
      }
      case "rh-scope": return filters();
      case "rh-print": return printPlan();
      case "rh-settings": return settings();
      case "rh-add": return addLot(id);
      case "rh-count": return countStock(id);
      case "rh-prepare": return planBatch(id);
      case "rh-log": return logBatch(id);
      case "rh-coffee": return inspectCoffee(coffee(id));
      case "rh-lot": return inspectLot(lot(id));
      case "rh-batch": return inspectBatch(data.batches.find(b => b.id === id));
      case "rh-release": {
        const b = data.batches.find(b => b.id === id);
        return record("Release batch", html`${product(b, b.code)}
          <p>Confirm that ${kg(b.roastedGrams)} passed quality checks. This releases the batch for use and updates any current roasted count.</p>`,
          "Confirm release", () => ({ action: "release", batchId: b.id }), "Batch released");
      }
      case "rh-recount": {
        const l = lot(id);
        return record("Recount green lot", html`${product(l, l.code + " · " + kg(l.availableGrams) + " recorded")}
          ${weight("grams", "Green stock on hand")}`, "Save count",
          f => ({ action: "recount", lotId: id, grams: grams(f.grams), ifVersion: l.version }), "Lot updated");
      }
      case "rh-search": return change({search: document.querySelector("#rhQuery").value.trim()});
      case "rh-find": return change({ tab: "trace", traceLot: id, search: "", held: false });
      case "rh-trace-clear": return change({ traceLot: "" }, true);
      case "rh-clear": return change({ search: "" }, true);
      case "rh-issues":
        return sheet("Check order lines", data.issues.map(i => html`<div>${stack(i.reference || i.id,
          (i.line == null ? "" : "Line " + (i.line + 1) + " · ") + i.reason)}</div>`));
    }
  }
  return { view, action, filterLots, refreshSearchId, openSearchResult };
};
