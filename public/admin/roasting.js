"use strict";
// All quantities in the API are integer grams. Kilograms are only a display and input unit.
// The queue, packing schedule and printable plan use the same authorised demand snapshot.
window.AdminRoasting = function ({ html, svg, api, put, openSheet, closeSheet, reload, toast, active }) {
  const root = "/api/admin/roasting";
  const sections = { today: "Today", plan: "Roast plan", batches: "Batches", stock: "Stock", trace: "Traceability" };
  const titles = { ...sections, today: "Today’s production", batches: "Batch log" };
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
  const illustration = html`<svg viewBox="0 0 410 270" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" class="rh-roaster" fill="none" stroke-linejoin="round" stroke-linecap="round">
<defs>
<pattern id="rh-slant" width="4" height="4" patternUnits="userSpaceOnUse"><path d="M0 4 4 0" stroke="#332656" stroke-width=".8"/></pattern>
<pattern id="rh-grate" width="4.5" height="4.5" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r=".95" fill="#32284e"/></pattern>
<pattern id="rh-beans" width="17" height="14" patternUnits="userSpaceOnUse"><g fill="#bb7f54" stroke="#302140" stroke-width="1"><ellipse transform="translate(4 4) rotate(-35)" rx="4" ry="2.6"/><ellipse transform="translate(12 10) rotate(22)" rx="3" ry="2.3"/></g><path d="m3 5 2-2m6 6 2 2" stroke="#45304c" stroke-width=".9"/></pattern>
<g id="rh-nut"><circle r="2.4" fill="#ded4ff"/><path d="m-1 .5 2-1" stroke-width="1"/></g>
<g id="rh-coffee"><ellipse rx="6.8" ry="4.6" fill="#ad7141"/><path d="M-5 0C-3 3 2-3 5 0" stroke-width="1.3"/></g>
</defs>
<g stroke="#8870c9" stroke-width="1.15" opacity=".5">
<circle cx="201" cy="140" r="116" stroke="none" fill="#d6cbfb"/>
<circle cx="201" cy="140" r="131" stroke-dasharray="1 6"/>
<path d="M81 73h-38q0-7 11-6c1-10 16-15 20-4 8-1 11 4 7 10m5 0h15m216 17h58q-2-8-16-9c-6-17-25-9-26 1q-12-2-16 8m-8 0h-13M36 165c53-12 71-76 132-39l142 12c31-18 62-7 101 6M38 177q40-16 63-14m221-14q32-14 89 12M48 182q59-19 98-8m154-20q50-14 110 20M70 187q45-13 79-7m189-17q40 8 73 27M95 192q46-10 55-6m190-14 64 26"/>
<path d="M85 99v12m-6-6h12m227-48v11m-5-5h10M45 137v7m-4-3h8m318-32v9m-5-5h10M105 49v7m-4-3h8"/>
</g>
<path fill="#beaee9" opacity=".65" d="M52 218q79-20 228-15 97 4 101 20-15 15-154 24-91 9-171-8-38-7-4-21Z"/>
<g stroke="#302747" stroke-width="2.2">
<!-- Cyclone separator and duct -->
<path fill="#7e70a7" d="M259 135V86q0-17 17-17h40v14h-33q-10 0-10 11v44Z"/>
<path stroke="#ece5ff" stroke-width="3" d="M265 102V87q0-11 13-11h27"/>
<path fill="#514478" d="M314 98V43q0-16 17-16h18v15h-11q-9 0-9 11v45Z"/>
<path d="M318 83V46q0-15 14-15h14" stroke="#b6a9da" stroke-width="3"/>
<path fill="#e2d9f9" d="M346 24h5v21h-5zM311 58h21v6h-21z"/>
<path fill="#74649c" d="M300 83q22-7 43 0v48l-16 43v30h-12v-31l-15-42Z"/>
<path stroke="none" fill="#474062" d="M328 82h13v49l-16 42v30h-5v-30l8-42Z"/>
<path d="M306 89v39l12 38" stroke="#ddd5fb" stroke-width="3"/>
<path d="M298 83q22-8 47 0v5q-16-4-47 0ZM298 128h46v6h-46Z" fill="#c6b8f4"/>
<path fill="#4d426d" d="M306 187h29v27q-10 5-29 0Z"/><path d="M310 192v18m3-20v20m12-118v33" stroke="#9689ba" stroke-width="1.4"/>
<!-- rear chassis -->
<path d="M190 164 281 148l26 17v43l-99 18-58-16Z" fill="#362f4d"/>
<path fill="#1b1a31" d="M212 218h11v14h-11zm66-8h10v11h-10zM149 206h11v12h-11z"/>
<path fill="#504774" d="m184 162 95-13v61l-97 16Z"/>
<path fill="#8174aa" d="m225 168 49-8v43l-49 9z"/>
<path d="m231 173 37-6m-37 11 37-6m-37 12 37-6m-37 12 37-6m-37 12 37-6m-37 12 37-6" stroke-width="2.4"/>
<path fill="#38304f" d="m276 116 19 1q10 15 3 34l-20 5Z"/><path d="M288 121q7 15 2 30" stroke="#b5a7d6"/>
<!-- hopper -->
<path fill="#f7f2ff" d="M121 29q46-19 94-2l-37 51v16h-21V76Z"/>
<path fill="#8979b1" stroke="none" d="m194 32 19-3-36 49v14h-12V75Z"/>
<path fill="url(#rh-slant)" stroke="none" d="m204 34-27 42v15h-5V74Z"/>
<path fill="#c0b1e2" d="M118 26q49-17 99-3v6q-52 11-99 2Z"/>
<ellipse cx="167.5" cy="25.4" rx="49.5" ry="7.4" fill="#f8f3ff"/>
<ellipse cx="167.5" cy="26" rx="43" ry="4.8" fill="#514565"/>
<path d="m134 38 19 26m-12-25 8 11" stroke-width="1.3"/>
<path d="M152 73h31v6h-31zm22 9h23v4h-23z" fill="#e6a957"/>
<rect x="191" y="79" width="21" height="9" rx="4" fill="#ae7350"/>
<!-- drum -->
<path d="M161 91q54-14 83-11c45 4 58 76 11 91l-87 16Z" fill="#393153"/>
<path d="M169 96q55-11 77-11c25 2 35 31 33 46" stroke="#736498" stroke-width="5"/>
<path d="M207 97q28 29 9 77m44-85q33 37 4 76" stroke="#8372ac" stroke-width="2"/>
<path d="M245 105l16 10-7 21-16 2-7-20Z" fill="#f1ebff" stroke="none"/>
<text x="246.5" y="129" fill="#393153" font-size="21" font-style="italic" font-weight="bold" stroke="none" text-anchor="middle" font-family="Georgia,serif">S</text>
<path d="M123 135q0-48 44-49c29-2 50 25 49 54v69l-9 12-84-17Z" fill="#ede8fc"/>
<path d="M194 104q17 15 16 38v65l-6 9-8-2V117Z" fill="#a497c5" stroke="none"/>
<path d="m143 96 51 6 10 25v65h-75v-68Z" fill="url(#rh-grate)" stroke="none"/>
<ellipse cx="165" cy="137" rx="48" ry="50" fill="#fdfaff"/>
<ellipse cx="165" cy="137" rx="42.5" ry="44" fill="#b4a8d2"/>
<ellipse cx="165" cy="137" rx="36" ry="37" fill="#514571"/>
<path d="M137 141q-4-28 27-33" stroke="#998ac4" stroke-width="3"/>
<g stroke-width="1.4"><use href="#rh-nut" x="165" y="96"/><use href="#rh-nut" x="165" y="178"/><use href="#rh-nut" x="126" y="137"/><use href="#rh-nut" x="204" y="137"/><use href="#rh-nut" x="137" y="108"/><use href="#rh-nut" x="193" y="108"/><use href="#rh-nut" x="137" y="165"/><use href="#rh-nut" x="193" y="165"/></g>
<path d="M139 147q26-9 51 0v20q-25 18-51 0Z" fill="#e5ddf7"/>
<path d="m132 163 55 3-19 18-52-3z" fill="#a894cb"/>
<path d="m140 165 39 2-13 13-39-3Z" fill="#453653"/>
<circle cx="164" cy="136" r="12" fill="#e2ac62"/><circle cx="164" cy="136" r="6" fill="#fff6da"/>
<path d="m162 132-43-16-3 5 45 18Z" fill="#c7bded"/><rect x="94" y="108" width="34" height="13" rx="6" transform="rotate(20 111 114)" fill="#b47046"/>
<circle cx="183" cy="120" r="8" fill="#fff"/><path d="m183 120 2-4" stroke-width="1.5"/>
<path d="M201 163h7v26h-7z" fill="#f2b767"/><path d="M207 166l15-19"/><circle cx="223" cy="145" r="4.5" fill="#cc8356"/>
<!-- cooling tray -->
<path d="M70 201h10v34H70zm100 6h11v30h-11z" fill="#433c61"/>
<path d="M59 191h138v21c0 23-138 22-138 0Z" fill="#655883"/>
<path d="M62 199h46v25q-32-1-46-11Z" fill="#998abb" stroke="none"/>
<path d="M60 207c13 20 123 18 136-1M60 211c13 20 123 18 136-1" stroke-width="1.2"/>
<ellipse cx="128" cy="191" rx="70" ry="17.8" fill="#fdfbff"/>
<ellipse cx="128" cy="191" rx="62.3" ry="13.9" fill="#624459"/>
<ellipse cx="128" cy="191" rx="61" ry="13" fill="url(#rh-beans)" stroke="none"/>
<path d="m96 201 31-13 43-5m-75-1 32 6 41 13" stroke-width="5"/><path d="m96 201 31-13 43-5m-75-1 32 6 41 13" stroke="#c6badb" stroke-width="2"/>
<rect x="121" y="177" width="12" height="16" rx="3" fill="#d0c4ed"/><ellipse cx="127" cy="177" rx="7" ry="3" fill="#fff"/>
<path d="m107 210 35 1v16h-36z" fill="#9386ba"/><path d="m106 224 35 1-10 15-38-2Z" fill="#e1d9f0"/><path d="m112 227 23 1-6 8-24-1Z" fill="#443656"/>
<!-- sacks -->
<path d="M298 159q6-7 16 0l15-5 15 5 10-4-5 17q21 24 12 43l6 8q-30 11-72 2c-9-21-3-39 9-51Z" fill="#e8d1a7"/>
<path d="M299 222q34 5 45-5 13-8 3-40l6 6q12 21 6 32l5 7q-37 10-65 1Z" stroke="none" fill="#c4a076"/>
<path d="M306 168q20 8 42-1m-44 6q22 7 45-1m-29 2-8 8m26-9 5 7m7 36 10-3m-57-9 4 8m43-50-3 4m-36-5 2 6" stroke-width="1.5"/>
<path d="M309 190q19 3 36-2m-37 20q19 6 38-1" stroke-width="1.3"/>
<use href="#rh-coffee" transform="translate(327 200) rotate(-35)"/>
<g stroke-width="1.6"><use href="#rh-coffee" transform="translate(255 238) rotate(-26)"/><use href="#rh-coffee" transform="translate(280 233) rotate(20)"/><use href="#rh-coffee" transform="translate(274 246) rotate(-10)"/><use href="#rh-coffee" transform="translate(302 242) rotate(35)"/></g>
</g></svg>`;
  const printIcon = html`<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 8V3h12v5M6 17H4q-2 0-2-2v-5q0-2 2-2h16q2 0 2 2v5q0 2-2 2h-2M6 14h12v7H6zM17 11h.1"/></svg>`;

  let tab = "today", ahead = 0, undated = false, search = "", held = false, data;
  const coffee = id => data.rows.find(r => r.coffee === id);
  const lot = id => data.lots.find(l => l.id === id);
  const title = id => coffee(id)?.title || id;
  const queue = () => data.rows.filter(r => r.demandGrams > 0);
  const available = () => data.lots.filter(l => l.availableGrams > 0);
  const needGreen = r => !r.demandGrams ? 0 : r.batchesNeeded == null || !data.settings.chargeGrams ? null :
    r.batchesNeeded * data.settings.chargeGrams;
  const included = o => o.dispatchDate ? o.dispatchDate <= data.through : undated;
  const scope = () => (ahead ? "Through " + day(data.through) : "Due today or earlier") + (undated ? " + undated" : "");
  const shortDate = r => r.dueDay && r.dueDay <= data.through ?
    (r.dueDay < data.today ? "Overdue · " + day(r.dueDay) : r.dueDay === data.today ? "Due today" : "Due " + day(r.dueDay)) : "No date";
  const splitLots = r => r.greenBatches != null && r.batchesNeeded > r.greenBatches && needGreen(r) <= r.greenGrams;
  function state(r) {
    if (r.stockGrams == null) return badge("Count needed", "warn");
    if (!r.remainingGrams) return badge("Covered", "ok");
    if (!data.settings.yieldGrams) return badge("Set yield", "warn");
    if (r.greenGrams < needGreen(r)) return badge("Green short", "warn");
    if (splitLots(r)) return badge("Split lots", "warn");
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
  function hero({ left, missing, batches, released }) {
    const demand = data.demandGrams;
    const percent = demand && left != null ? Math.floor((demand - left) * 100 / demand) : null;
    return html`<section class="rh-hero">
      ${illustration}
      <div class="rh-hero-main"><h2>${missing.length ? "Stock to check" : "Left to roast"}</h2>
      <strong class="rh-amount">${missing.length ? html`${missing.length} <small>${missing.length === 1 ? "coffee" : "coffees"}</small>` :
        html`${amount(left)}<small> kg</small>`}</strong>
      ${percent == null ? html`<p>${missing.length ? "Count roasted stock to calculate the shortfall." : "No orders due in this plan."}</p>` :
        html`<div class="rh-cover"><span>Demand covered</span><b>${percent}%</b></div>
        <progress max="100" value="${percent}" aria-label="Demand covered"></progress>`}
      </div>
      ${numbers([["Demand", kg(demand)], ["Released today", kg(released)], ["Batches left", batches ?? "—"]])}
    </section>`;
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
    const short = t.rows.filter(r => needGreen(r) > r.greenGrams);
    if (short.length) add("Green coffee short", short.length === 1 ? short[0].title + " · " + kg(needGreen(short[0]) - short[0].greenGrams) + " short" :
      count(short.length, "coffee") + " need more stock", "tab", "stock");
    const split = t.rows.find(splitLots);
    if (split) add("Split lots", split.title + " needs smaller charges across lots", "coffee", split.coffee, "bag");
    if (t.held) add("Quality review", count(data.heldCount, "batch") + " on hold · " + kg(t.held), "held", "", "clock");
    return card("Needs attention", alerts.length ? html`<div class="rh-alert-list">${alerts}</div>` :
      html`<div class="rh-alert rh-empty"><span class="rh-sign rh-clear">${svg("ok")}</span>${stack("Nothing flagged", data.cutoff ? "Royal Mail collection by " + data.cutoff : "All checks for this plan are clear.")}</div>`,
      badge(alerts.length, alerts.length ? "warn" : "ok"));
  }
  function queueCard(rows, plan) {
    const list = plan ? rows : rows.slice(0, 6);
    const content = rows.length ? html`<div class="rh-table ${plan ? "rh-plan" : ""}">
      <div class="rh-head rh-line"><span>Coffee</span><span>Next dispatch</span>
        ${plan && html`<span class="rh-wide">Demand</span><span class="rh-wide">Available</span>`}
        <span>To roast</span><span>Status</span></div>
      ${list.map(r => press(html`${product(r)}
        <span class="rh-due">${shortDate(r)}</span>
        ${plan && html`<span class="rh-wide">${kg(r.demandGrams)}</span><span class="rh-wide">${kg(r.stockGrams)}</span>`}
        ${stack(kg(r.remainingGrams), r.batchesNeeded == null ? "" : count(r.batchesNeeded, "batch") )}
        ${state(r)}${svg("chev")}`, "coffee", r.coffee, null, "rh-row rh-line"))}
    </div>` : empty(data.undatedGrams && !undated ? "No dated orders due. Include undated orders in the plan to see their demand." :
      "No unpacked coffee due in this plan.");
    return card("Roast queue", content, plan ? badge(count(rows.length, "coffee")) :
      press(html`Full plan ${svg("chev")}`, "tab", "plan", null, "rh-text"));
  }
  function breakdown() {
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
    return card("All open demand", body);
  }
  function batchRow(batch) {
    return press(html`${product(batch, batch.code + " · " + batch.lotCode)}
      ${stack(kg(batch.roastedGrams), batch.status === "held" ? badge("On hold", "warn") : badge("Released", "ok"))}${svg("chev")}`,
      "batch", batch.id, null, "rh-row rh-entry");
  }
  function today(t) {
    return html`<div class="rh-home">
      ${hero(t)}${attention(t)}${queueCard(t.rows, false)}
      <div class="rh-side">${breakdown()}
      ${card("Latest batch", data.batches.length ? batchRow(data.batches[0]) : empty("No batches logged yet."),
        press(html`All batches ${svg("chev")}`, "tab", "batches", null, "rh-text"))}</div>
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
      ${queueCard(t.rows, true)}
      ${card("Packing schedule", html`${data.cutoff && html`<p class="rh-inset">Royal Mail collection by ${data.cutoff} UK time</p>`}
        ${schedule.length ? schedule.map(({r,o}) => press(html`
          ${stack(o.business || o.reference, r.title + " · " + count(o.bags, "bag") + " · " + kg(o.grams))}
          ${badge(day(o.dispatchDate), o.dispatchDate && o.dispatchDate < data.today ? "warn" : "")}${svg("chev")}`,
          "coffee", r.coffee, null, "rh-row rh-entry")) : empty("No bags due in this plan.")}`, badge(count(data.orderCount, "order")))}
      ${data.futureCount > 0 && html`<p class="rh-note">${count(data.futureCount, "order")} due later · ${kg(data.futureGrams)} beyond this plan</p>`}`;
  }
  function stock(t) {
    const inPlan = t.rows.length ? t.rows : data.rows;
    const other = t.rows.length ? data.rows.filter(r => !r.demandGrams) : [];
    const known = inPlan.filter(r => r.stockGrams != null);
    const stockRow = r => press(html`${product(r, r.stockChanged ? "Packing changed · count again" : r.countedDay ? "Last count " + day(r.countedDay) : "No count yet")}
      ${r.stockGrams == null ? badge("Count stock", "acc") : stack(kg(r.stockGrams), "Available")}${svg("chev")}`,
      "count", r.coffee, null, "rh-row rh-entry");
    return html`${numbers([["Green stock", kg(sum(data.lots, "availableGrams"))], ["Green needed", kg(t.green)], ["Lots", data.lots.length]])}
      <div class="rh-stock">
      ${card("Green lots", data.lots.length ? data.lots.map(l => press(html`
        ${product({coffee: l.coffee, title: title(l.coffee)}, l.code + " · " + l.supplier)}
        ${stack(kg(l.availableGrams), l.availableGrams === 0 ? badge("Empty") : "On hand")}${svg("chev")}`, "lot", l.id, null, "rh-row rh-entry")) :
        empty("Add a lot with its supplier and green weight to start logging batches."), badge(count(data.lots.length, "lot")))}
      ${card("Roasted stock", html`<p class="rh-inset">${t.missing.length
        ? "Count unpacked stock for " + count(t.missing.length, "coffee") + " to complete this plan."
        : "Count unpacked coffee available now. Released batches update today’s confirmed counts."}</p>
        ${inPlan.map(stockRow)}
        ${other.length > 0 && html`<details data-preserve-open="rh-other-coffees">
          <summary>Outside this plan (${other.length})</summary>${other.map(stockRow)}</details>`}`,
        badge(known.length + " of " + inPlan.length + " counted"))}</div>`;
  }
  function history(t) {
    const tracing = tab === "trace";
    const resultCount = data.moreBatches ? "Latest " + data.batches.length : count(data.batches.length, "batch");
    return html`${tracing ? "" :
      numbers([["Logged today", sum(data.rows, "batchCount")], ["Released today", kg(t.released)], ["All on hold", kg(t.held)]])}
      ${card(tracing ? "Lot to batch" : "Recent batches", html`
        <form class="rh-find" role="search" aria-label="Search batches">
          <label class="search">${svg("search")}<input type="search" id="rhQuery" maxlength="100" value="${search}"
            placeholder="Batch, lot or coffee" aria-label="Batch, lot, supplier, coffee, operator or note" enterkeyhint="search"></label>
          <button type="submit" class="btn soft" data-act="rh-search">Search</button>
          ${tracing && html`<small>Also search by supplier, operator or roast notes.</small>`}
        </form>
        ${(held || data.heldCount > 0 || search) && html`<div class="rh-filter">
          ${(held || data.heldCount > 0) && html`<button type="button" class="rh-text" data-act="rh-held" aria-pressed="${String(held)}">
            ${svg(held ? "ok" : "tune")}On hold${search ? "" : " (" + data.heldCount + ")"}</button>`}
          ${search && press(html`<span>Clear “${search}”</span>`, "clear", "", "x", "rh-text")}
        </div>`}
        ${data.batches.length ? data.batches.map(b => press(html`
          ${product(b, b.code + " · " + b.lotCode)}
          ${stack(kg(b.roastedGrams), b.status === "held" ? badge("On hold", "warn") : badge("Released", "ok"))}
          ${stack(tracing ? b.supplier : b.operator, stamp(b.at))}${svg("chev")}`, "batch", b.id, null, "rh-row rh-entry rh-history")) :
          empty(search && held ? "No held batches match. Turn off On hold to include released batches." :
            search ? "No matching batches. Try a lot code or the coffee name." : held ? "No batches on hold." : "No batches logged yet.")}
        ${data.moreBatches && empty("Showing the latest matches. Narrow your search to find an older roast.")}`,
      html`<span role="status">${badge(resultCount)}</span>`)}`;
  }
  function render() {
    const t = totals(), onPlan = tab === "today" || tab === "plan";
    return html`<div class="rh-hub">
      <nav aria-label="Roasting Hub" class="rh-tabs">
        ${Object.entries(sections).map(([id,name]) => html`<button type="button" data-act="rh-tab" data-id="${id}"
          ${tab === id && html`aria-current="page"`}>${name}</button>`)}
      </nav>
      <header class="rh-title">
        <div><h1>${titles[tab]}</h1><p>${svg("cal")}${day(data.today, true)}</p></div>
        <div class="rh-actions">
          ${onPlan && press(html`${printIcon}Print plan`, "print", "", null, "btn rh-outline")}
          ${tab === "stock" ? press("Add lot", "add", "", "plus", "btn") : press("Log batch", "log", "", "plus", "btn")}
        </div>
      </header>
      <p id="rhRefreshError" role="alert" hidden></p>
      ${(onPlan || tab === "stock") && html`<div class="rh-scope">
        ${press(html`<span>${scope()}${tab === "plan" && data.undatedCount > 0 && !undated &&
          html`<small>${count(data.undatedCount, "undated order")} excluded</small>`}</span>`, "scope", "", "tune", "rh-text")}
        ${tab === "stock" ? press("Count stock", "count", "", "bag", "rh-text") :
          press("Refresh", "refresh", "", "refresh", "rh-text")}
      </div>`}
      ${tab === "today" ? today(t) : tab === "plan" ? plan(t) : tab === "stock" ? stock(t) : history(t)}
    </div>`;
  }

  // Use a compact, static plan for printing, independent of where the operator opened it.
  function printPlan() {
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
      const error = owner.querySelector(".rh-error");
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
      const result = await api("POST", root, { ...payload, requestId });
      if (!active()) return;
      if (!result.ok) throw new Error("Couldn’t confirm this save. Retry the same details.");
      if (form.isConnected) closeSheet();
      toast(saved);
      await reload();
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
  function settings() {
    const s = data.settings;
    record("Set batch size", html`<p>These weights also set the batch size and expected yield in Wholesale Insights.</p>
      <div class="rh-pair">${weight("chargeGrams", "Green weight", s.chargeGrams, .01, .01, 500)}
        ${weight("yieldGrams", "Expected yield", s.yieldGrams, .01, .01, 500)}</div>`, "Save settings", f =>
      ({ action: "settings", chargeGrams: grams(f.chargeGrams), yieldGrams: grams(f.yieldGrams), ifVersion: s.version }), "Batch size saved");
  }
  function addLot(id) {
    record("Add a green lot", html`${chooser(id)}${textField("code", "Lot code", 64)}${textField("supplier", "Supplier", 100)}
      ${weight("grams", "Green weight", null, .001, .001)}`, "Save lot", f =>
      ({ action: "lot", coffee: f.coffee, code: f.code.trim(), supplier: f.supplier.trim(), grams: grams(f.grams) }), "Green lot added");
  }
  function countStock(id) {
    const { rows, today: countedDay } = data;
    record("Count roasted stock", html`${chooser(id)}
      <p>Enter the unpacked coffee available now, including today’s released batches. Exclude coffee on hold. This replaces the count in Wholesale Insights.</p>
      ${weight("grams", "Available roasted weight")}`, "Save count", f =>
      ({ action: "stock", countedDay, coffee: f.coffee, grams: grams(f.grams), ifVersion: rows.find(r => r.coffee === f.coffee).stockVersion }),
      "Roasted stock updated");
  }
  function logBatch(id) {
    const lots = available().filter(l => !id || l.coffee === id);
    if (!lots.length) {
      sheet("Green coffee needed", html`<p>Add a green lot${id && " for " + title(id)} or update a depleted lot before logging a batch.</p>`,
        html`${secondary("close", "Cancel")}${secondary("add", "Add lot", id)}`);
      return;
    }
    const choices = lots.map(l => [l.id, title(l.coffee) + " · " + l.code]);
    // Multiple lots are a traceability decision. Do not silently default to the first one.
    if (lots.length > 1) choices.unshift(["", "Choose a green lot"]);
    const form = record("Log a batch", html`
      ${select("lotId", "Green lot", choices, choices[0][0])}
      <div class="rh-lot-preview"></div>
      <div class="rh-pair">${weight("greenGrams", "Green weight", data.settings.chargeGrams, .001, .001, 500)}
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
      const valid = g > 0 && r > 0 && r <= g;
      greenGrams.max = l ? Math.min(500, l.availableGrams / 1000) : 500;
      roastedGrams.max = g ? Math.min(500, g / 1000) : 500;
      put(form.querySelector(".rh-lot-preview"), l ? product(l, l.code + " · " + kg(l.availableGrams) + " available") : html``);
      put(form.querySelector(".rh-calculation"), numbers([["Roast yield", valid ? (100 * r / g).toFixed(1) + "%" : "—"],
        ["Weight loss", valid ? kg(g - r) : "—"], ["Green left", l && g && g <= l.availableGrams ? kg(l.availableGrams - g) : "—"]]));
    }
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
    sheet(r.title, html`${product(r)}${numbers([["Demand", kg(r.demandGrams)], ["Available", kg(r.stockGrams)], ["To roast", kg(r.remainingGrams)]])}
      ${info([["Batches needed", r.batchesNeeded ?? "—"], ["Green needed", kg(needGreen(r))], ["Green on hand", kg(r.greenGrams)],
        ["Released today", kg(r.releasedGrams)], ["All on hold", kg(r.heldGrams)]])}
      ${splitLots(r) && html`<p>The green stock spans several lots. Only ${count(r.greenBatches, "batch")} can use the full charge. Log smaller batches separately by lot.</p>`}
      <h3>Open orders</h3>
      ${r.orders.map(o => html`<div class="rh-order">${stack(o.business || o.reference, [o.reference, o.delivery, day(o.dispatchDate)].filter(Boolean).join(" · "))}
        ${stack(kg(o.grams), included(o) ? count(o.bags, "bag") : "Outside plan")}</div>`)}`,
      html`${secondary("close", "Done")}${r.stockGrams == null ? secondary("count", "Count stock", r.coffee) :
        secondary("log", "Log batch", r.coffee)}`);
  }
  function inspectLot(l) {
    const r = coffee(l.coffee);
    sheet("Green lot " + l.code, html`${product(r, l.supplier)}
      ${info([["Available in lot", kg(l.availableGrams)], ["All green for coffee", kg(r.greenGrams)], ["Needed for plan", kg(needGreen(r))]])}
      ${secondary("find", "Find batches by lot", l.code)}`,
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
  async function change(values, focusSearch = false) {
    closeSheet();
    const next = pending = { tab, ahead, undated, search, held, ...values };
    try {
      if (!await reload() || !active() || next !== pending) return;
      if (focusSearch) document.querySelector("#rhQuery")?.focus({ preventScroll: true });
      else if (values.tab) {
        document.querySelector('.rh-tabs [aria-current]')?.focus({ preventScroll: true });
        document.querySelector(".rh-hub")?.scrollIntoView({ block: "start" });
      }
    } finally { if (next === pending) pending = undefined; }
  }
  async function view(read) {
    const next = pending || { tab, ahead, undated, search, held };
    const params = new URLSearchParams();
    if (next.ahead) params.set("ahead", next.ahead);
    if (next.undated) params.set("undated", 1);
    if (next.search) params.set("q", next.search);
    if (next.held) params.set("held", 1);
    const snapshot = await read(root + (params.size ? "?" + params : ""));
    if (!active()) return html``;
    ({ tab, ahead, undated, search, held } = next);
    data = snapshot;
    return render();
  }
  async function action(name, id) {
    if (!active() || !data) return;
    // A background refresh can finish while a detail sheet is opening.
    if ((["rh-release", "rh-batch"].includes(name) && !data.batches.some(b => b.id === id)) ||
        (["rh-recount", "rh-lot"].includes(name) && !lot(id)) ||
        (name === "rh-coffee" && !coffee(id))) {
      closeSheet();
      toast("This record has changed. Choose it again.");
      return reload();
    }
    switch (name) {
      case "rh-tab":
        if (Object.hasOwn(sections, id)) {
          // Batch and trace views share the same ledger. Keep its applied filters when switching columns.
          return change(id === "batches" || id === "trace" ? {tab: id} : {tab: id, search: "", held: false});
        }
        break;
      case "rh-held": return tab === "today" ? change({tab: "batches", held: true}) :
        change({held: !held, search: document.querySelector("#rhQuery").value.trim()});
      case "rh-refresh": return reload();
      case "rh-scope": return filters();
      case "rh-print": return printPlan();
      case "rh-settings": return settings();
      case "rh-add": return addLot(id);
      case "rh-count": return countStock(id);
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
      case "rh-find": return change({ tab: "trace", search: id, held: false });
      case "rh-clear": return change({ search: "" }, true);
      case "rh-issues":
        return sheet("Check order lines", data.issues.map(i => html`<div>${stack(i.reference || i.id,
          (i.line == null ? "" : "Line " + (i.line + 1) + " · ") + i.reason)}</div>`));
    }
  }
  return { view, action };
};
