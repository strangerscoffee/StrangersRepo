// Admin → Wholesale → Insights: sales and volumes over time, by coffee and by customer, the forecast for the coming
// weeks and next week's roast plan, from the site's customer orders plus QuickBooks history imported from a report
// (src/insights.ts, src/insightsMath.ts). Each coffee is drawn in its own packaging colour (`coffeeColour` in
// public/shared/wholesale-preparation.js, with colours saved in Admin), always beside its name: the period's biggest
// movers, the coffee mix by week, and a 12-week line per coffee. Charts are plain HTML/SVG with a table beside them;
// every value is escaped by the admin `html` template.
window.WholesaleInsights = function ({ api, html, raw, svg, put, openSheet, closeSheet, reload, toast, confirmAction }) {
  const root = "/api/admin/wholesale/insights";
  const $ = (s) => document.querySelector(s);
  const privateName = (name) => html`<span class="ins-private-value">${name}</span><span class="ins-private-mask">Hidden account</span>`;
  const privateReportNote = () => html`<p class="hint ins-private-notice">Report figures and account names are hidden on this screen.</p>`;
  const money = (pence) => new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: Math.abs(pence) >= 100000 ? 0 : 2 }).format(pence / 100);
  const kgNum = (grams, digits = 1) => new Intl.NumberFormat("en-GB", { maximumFractionDigits: digits }).format(grams / 1000);
  const kg = (grams, digits = 1) => `${kgNum(grams, digits)} kg`;
  const n = (v) => new Intl.NumberFormat("en-GB").format(Math.round(v));
  const day = (iso, opts = { day: "numeric", month: "short" }) => iso ? new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: "UTC" }).format(new Date(iso + "T12:00:00Z")) : "–";
  const longDay = (iso) => day(iso, { day: "numeric", month: "short", year: "numeric" });
  const month = (iso) => day(iso, { month: "short", year: "2-digit" });
  const chartNumber = new Intl.NumberFormat("en-GB", { notation: "compact", maximumFractionDigits: 1 });
  const chartMoney = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", notation: "compact", maximumFractionDigits: 1 });
  const chartWeight = (grams) => `${chartNumber.format(grams / 1000)} kg`;
  const tick = (point, index, count) => {
    const step = Math.ceil(count / 8);
    if (index % step) return "";
    const wide = count > 4 && index % (2 * step);
    return html`<span class="ins-x ${wide ? "ins-x-wide" : ""}">${point.label}</span>`;
  };
  const PERIODS = [["4", "4 weeks"], ["13", "3 months"], ["52", "12 months"], ["all", "All"]];
  let period = "13", measure = "pence", data = null, stock = {}, loadedAt = 0, loadedFor = null;
  // One customer at a time (their key from the customer list), or everyone.
  let customer = null, workspace = "roast", operationsView = "roast", generation = 0, selection = 0;
  let accountingYear = "", accountingAccount = "", accountingMonth = "", viewRevision = 0, sessionRevision = 0;
  let salesSelection = "overview", salesCoffee = "", salesDetailOpen = false;
  const roastExpanded = new Set();
  // Switching period or £/kg redraws from what's loaded; anything older than a minute, or changed here, loads afresh.
  async function load(force, read = path => api("GET", path)) {
    if (force || !data || loadedFor !== customer || Date.now() - loadedAt > 60000) {
      const running = ++generation, requested = customer;
      try {
        const result = await read(root + (requested ? "?customer=" + encodeURIComponent(requested) : ""));
        if (running !== generation) return null;
        data = result;
      } catch (error) {
        if (!requested) throw error;
        if (running !== generation) return null;
        const result = await read(root);
        if (running !== generation) return null;
        customer = null; data = result; toast(error.message);
      }
      loadedAt = Date.now(); loadedFor = customer;
    }
    return data;
  }
  const refresh = async () => { loadedAt = 0; await reload(); };

  async function showSelection({ focus, scroll = false } = {}) {
    const current = ++selection;
    if (!await reload() || current !== selection) return;
    const results = $(".ins-results");
    if (!results) return;
    if (focus) $(focus)?.focus({ preventScroll: true });
    if (scroll) $(".ins-workspace")?.scrollIntoView({ block: "start" });
    SC.reveal(results, { offset: 4 });
  }

  /* ---------- the selected period ---------- */
  function slice() {
    const weeks = data.weekly, count = period === "all" ? weeks.length : Math.min(weeks.length, Number(period));
    const now = weeks.slice(weeks.length - count), before = period === "all" ? [] : weeks.slice(Math.max(0, weeks.length - 2 * count), weeks.length - count);
    return { now, before, comparable: before.length === count };
  }
  const sum = (rows, key) => rows.reduce((t, r) => t + r[key], 0);
  function change(now, before, ok) {
    if (!ok || !before) return html`<span class="s">${ok ? "nothing in the period before" : period === "all" ? "all recorded history" : "not enough history to compare"}</span>`;
    const p = Math.round(((now - before) / before) * 100);
    return html`<span class="s ins-change ${p > 0 ? "up" : p < 0 ? "down" : ""}">${p > 0 ? "▲ " : p < 0 ? "▼ " : ""}${Math.abs(p)}% on the ${PERIODS.find(([v]) => v === period)[1]} before</span>`;
  }
  function tiles({ now, before, comparable }) {
    const customers = new Set(); // customers ordering in the period: counted from the customer list's last orders
    const from = now[0]?.week;
    for (const c of data.customers) if (from && c.last && c.last >= from) customers.add(c.name);
    const t = (label, value, sub) => html`<div class="stat glass"><span class="k">${label}</span><span class="v">${value}</span>${sub}</div>`;
    return html`<div class="stats ins-tiles" role="group" aria-label="This period at a glance">
      ${t("Sales", money(sum(now, "pence")), change(sum(now, "pence"), sum(before, "pence"), comparable))}
      ${t("Coffee", kg(sum(now, "grams"), 0), change(sum(now, "grams"), sum(before, "grams"), comparable))}
      ${t("Bags", n(sum(now, "bags")), html`<span class="s">${n(sum(now, "quarter"))} × 250 g · ${n(sum(now, "kilo"))} × 1 kg${sum(now, "other") ? ` · ${n(sum(now, "other"))} other` : ""}</span>`)}
      ${t("Orders", n(sum(now, "orders")), html`<span class="s">${data.customer ? "in the period" : `${customers.size} ${customers.size === 1 ? "customer" : "customers"} ordered`}</span>`)}</div>`;
  }

  /* ---------- bar chart: weekly up to 6 months, monthly beyond ---------- */
  function buckets(weeks) {
    if (weeks.length <= 26) return weeks.map((w) => ({ label: day(w.week), tip: `Week of ${longDay(w.week)}`, pence: w.pence, grams: w.grams, byCoffee: w.byCoffee }));
    const by = new Map();
    for (const w of weeks) {
      const k = w.week.slice(0, 7), b = by.get(k) || { label: month(k + "-01"), tip: day(k + "-01", { month: "long", year: "numeric" }), pence: 0, grams: 0, byCoffee: {} };
      b.pence += w.pence; b.grams += w.grams;
      for (const [c, v] of Object.entries(w.byCoffee)) { const e = b.byCoffee[c] || (b.byCoffee[c] = [0, 0, 0, 0]); v.forEach((x, i) => (e[i] += x)); }
      by.set(k, b);
    }
    return [...by.values()];
  }
  const nice = (max) => { if (max <= 0) return 1; const p = Math.pow(10, Math.floor(Math.log10(max))), f = max / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p; };
  function bars(points, fmt, label, forecast = []) {
    const all = [...points.map((p) => p.value), ...forecast.map((p) => p.high)], top = nice(Math.max(...all, 0));
    const count = points.length + forecast.length;
    const col = (p, i, kind) => html`<div class="ins-col ${kind}" title="${p.tip}: ${fmt(p.value)}${kind === "fc" ? ` (estimated ${fmt(p.low)}–${fmt(p.high)})` : ""}">
      ${kind === "fc" ? html`<span class="ins-range" style="bottom:${(p.low / top) * 100}%;height:${((p.high - p.low) / top) * 100}%"></span>` : ""}
      <span class="ins-bar" style="height:${Math.max(p.value > 0 ? 1.5 : 0, (p.value / top) * 100)}%"></span>
      ${tick(p, i, count)}</div>`;
    return html`<figure class="ins-chart" aria-label="${label}"><div class="ins-plot">
      ${[1, 0.5].map((f) => html`<div class="ins-grid" style="bottom:${f * 100}%"><span>${chartWeight(top * f)}</span></div>`)}<div class="ins-grid base" style="bottom:0"><span>0</span></div>
      <div class="ins-cols">${points.map((p, i) => col(p, i, p.partial ? "partial" : ""))}${forecast.map((p, i) => col(p, points.length + i, "fc"))}</div></div>
      ${forecast.length ? html`<figcaption class="ins-key"><span class="ins-key-item"><span class="ins-swatch"></span>Sold</span>${points.some(p => p.partial) ? html`<span class="ins-key-item"><span class="ins-swatch partial"></span>This week so far</span>` : ""}<span class="ins-key-item"><span class="ins-swatch fc"></span>Forecast and estimated range</span></figcaption>` : ""}</figure>`;
  }
  // Stack each period's net amounts by coffee, with credits below the zero line.
  const TOP = 7;
  function mix(points, fmt, label, idx) {
    const totals = coffeeTotals(points);
    const ranked = [...totals.keys()].sort((a, b) => Math.abs(totals.get(b)[idx]) - Math.abs(totals.get(a)[idx]));
    const keys = ranked.slice(0, TOP), rest = ranked.slice(TOP);
    const series = rest.length ? [...keys, OTHER] : keys;
    const sides = points.map(point => {
      const value = (key, sign) => Math.max(0, sign * (point.byCoffee[key]?.[idx] || 0));
      const stack = sign => series.map(key => [key, key === OTHER
        ? rest.reduce((total, coffee) => total + value(coffee, sign), 0)
        : value(key, sign)]).filter(([, amount]) => amount > 0);
      const above = stack(1), below = stack(-1);
      return { above, below, positive: above.reduce((total, [, amount]) => total + amount, 0),
        negative: below.reduce((total, [, amount]) => total + amount, 0) };
    });
    const upper = Math.max(0, ...sides.map(point => point.positive)), lower = Math.max(0, ...sides.map(point => point.negative));
    const top = upper || !lower ? nice(upper) : 0, bottom = lower ? nice(lower) : 0;
    const position = value => (value + bottom) / (top + bottom) * 100;
    const zero = position(0);
    const axis = idx === 1 ? (pence) => chartMoney.format(pence / 100) : chartWeight;
    const sumOf = (k) => k === OTHER ? rest.reduce((t, r) => t + totals.get(r)[idx], 0) : totals.get(k)[idx];
    const marks = [...(top ? [top, top / 2] : []), ...(bottom ? [-bottom / 2, -bottom] : [])];
    const stack = (entries, total, negative) => entries.length ? html`<span class="ins-stack ${negative ? "negative" : ""}"
      style="${negative ? "top" : "bottom"}:${negative ? 100 - zero : zero}%;height:${total / (top + bottom) * 100}%">
      ${entries.map(([key, amount]) => html`<span class="ins-seg" style="flex-grow:${amount};--w-coffee:${fillOf(key, titleOf(key))}"></span>`)}</span>` : "";
    return html`<figure class="ins-chart" aria-label="${label}"><div class="ins-plot">
      ${marks.map(value => html`<div class="ins-grid" style="bottom:${position(value)}%"><span>${axis(value)}</span></div>`)}<div class="ins-grid base" style="bottom:${zero}%"><span>0</span></div>
      <div class="ins-cols">${points.map((point, index) => {
        const { above, below, positive, negative } = sides[index];
        const details = [...above, ...below.map(([key, amount]) => [key, -amount])].map(([key, amount]) => `\n${titleOf(key)}: ${fmt(amount)}`).join("");
        return html`<div class="ins-col" title="${point.tip}: ${fmt(positive - negative)}${details}">${stack(above, positive, false)}${stack(below, negative, true)}${tick(point, index, points.length)}</div>`;
      })}</div></div>
      <figcaption class="ins-legend">${series.map((k) => html`<span class="ins-legend-item">${swatch(k, titleOf(k))}<span class="ins-legend-name">${titleOf(k)}</span><b>${fmt(sumOf(k))}</b></span>`)}</figcaption></figure>`;
  }
  function overTime({ now }) {
    const fmt = measure === "pence" ? money : (g) => kg(g, 0);
    const idx = measure === "pence" ? 1 : 0;
    const hasAmounts = now.some(w => Object.values(w.byCoffee).some(v => v[idx] !== 0));
    return html`<section class="ins-section glass" aria-labelledby="insTime"><header class="ins-head"><h3 id="insTime">${measure === "pence" ? "Sales" : "Coffee sold"} ${now.length <= 26 ? "by week" : "by month"}, by coffee</h3>
      <div class="seg" data-sc-slider="admin-insights-measure" role="group" aria-label="Show">${[["pence", "£ sales"], ["grams", "kg coffee"]].map(([v, l]) => html`<button type="button" data-act="wh-ins-measure" data-id="${v}" aria-pressed="${measure === v}">${l}</button>`)}</div></header>
      ${hasAmounts ? mix(buckets(now), fmt, `${measure === "pence" ? "Sales" : "Coffee sold"} over the period, by coffee`, idx) : html`<p class="hint">No sales in this period.</p>`}</section>`;
  }

  /* ---------- what's moving: the biggest risers and fallers this period, and customers due ---------- */
  function movers({ now, before, comparable }) {
    const cur = coffeeTotals(now), prev = coffeeTotals(before), name = PERIODS.find(([v]) => v === period)[1];
    const cards = [];
    const card = (k, kind, headline, a, b) => cards.push(html`<article class="ins-move ${kind}" style="--w-coffee:${fillOf(k, titleOf(k))}"><span class="ins-move-edge" aria-hidden="true"></span><div><p class="ins-move-k">${kind === "up" ? "Rising" : kind === "down" ? "Falling" : "Top seller"}</p><h4>${titleOf(k)}</h4><p class="ins-move-v ${kind}">${headline}</p><p class="ins-move-s">${a}${b ? html`<br>${b}` : ""}</p></div>${spark(k, 12)}</article>`);
    if (comparable) {
      const changes = [...new Set([...cur.keys(), ...prev.keys()])].map((k) => { const a = cur.get(k)?.[0] || 0, b = prev.get(k)?.[0] || 0; return { k, a, b, d: a - b }; }).filter((x) => (x.b >= 2000 || x.a >= 2000) && (!x.b || Math.abs(x.d / x.b) >= 0.05)); // ignore changes under 5%
      const up = changes.filter((x) => x.d > 0).sort((x, y) => y.d - x.d)[0], down = changes.filter((x) => x.d < 0).sort((x, y) => x.d - y.d)[0];
      if (up) card(up.k, "up", `▲ ${up.b ? `${Math.round((up.d / up.b) * 100)}%` : "new"}`, `${kg(up.a, 0)} in the last ${name}`, `${kg(up.b, 0)} the ${name} before`);
      if (down) card(down.k, "down", `▼ ${Math.round((-down.d / down.b) * 100)}%`, `${kg(down.a, 0)} in the last ${name}`, `${kg(down.b, 0)} the ${name} before`);
    }
    const best = [...cur.entries()].sort((a, b) => b[1][0] - a[1][0])[0];
    if (best && best[1][0] > 0 && cards.length < 2) {
      const share = [...cur.values()].every(([grams]) => grams >= 0) ? `${Math.round((best[1][0] / sum(now, "grams")) * 100)}% of all coffee` : "";
      const sales = money(best[1][1]);
      card(best[0], "", kg(best[1][0], 0), share || sales, share ? sales : "");
    }
    const due = data.customer ? [] : data.customers.filter((c) => ["due", "overdue", "quiet"].includes(c.status));
    if (due.length) cards.push(html`<article class="ins-move cust"><div><p class="ins-move-k">Customers</p><h4>${due.length} due or overdue</h4><p class="ins-move-s">${due.slice(0, 3).map((c) => c.name).join(", ")}${due.length > 3 ? ` and ${due.length - 3} more` : ""}</p></div></article>`);
    return cards.length ? html`<section class="ins-moves" aria-label="What's moving">${cards}</section>` : "";
  }
  // A coffee's last N weeks as a small line in its own colour (the numbers are in the tables).
  function spark(k, count) {
    const weeks = data.weekly.slice(-count), vals = weeks.map((w) => w.byCoffee[k]?.[0] || 0), max = Math.max(...vals, 1);
    if (vals.length < 2) return "";
    const pts = vals.map((v, i) => `${((i / (vals.length - 1)) * 100).toFixed(1)},${(28 - (v / max) * 24).toFixed(1)}`).join(" ");
    return html`<svg class="ins-spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="${lineOf(k, titleOf(k))}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  }

  /* ---------- forecast ---------- */
  function forecast() {
    const f = data.forecast, recent = data.weekly.filter((w) => w.week < data.thisWeek).slice(-12);
    if (!recent.length || f.total.basis === "none") return html`<section class="ins-section glass"><h3>Forecast</h3><p class="hint">The forecast starts once there's at least a week of sales.</p></section>`;
    const pts = recent.map((w) => ({ label: day(w.week), tip: `Week of ${longDay(w.week)}`, value: w.grams }));
    const partial = data.weekly.find(w => w.week === data.thisWeek);
    if (partial) pts.push({ label: day(partial.week), tip: `Week of ${longDay(partial.week)} (so far; excluded from training)`, value: partial.grams, partial: true });
    const fc = f.total.weeks.map((p) => ({ label: day(p.week), tip: `Week of ${longDay(p.week)} (forecast)`, value: p.grams, low: p.low, high: p.high }));
    const head4 = f.total.weeks.slice(0, 4);
    const next = f.total.weeks.find(week => week.week === data.roast.week);
    const booked = data.roast.rows.reduce((total, row) => total + (row.committedGrams || 0), 0);
    return html`<section class="ins-section glass" aria-labelledby="insFc"><header class="ins-head"><h3 id="insFc">Forecast: ${data.customer ? `${data.customer.name}'s coffee` : "coffee"} for the next ${f.total.weeks.length} weeks</h3></header>
      ${data.generatedAt ? html`<p class="hint">Calculated <time datetime="${new Date(data.generatedAt).toISOString()}">${new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(data.generatedAt)}</time></p>` : ""}
      <div class="ins-week-summary">${head4.map(p => html`<div><b>${day(p.week)}</b><strong>${kg(p.grams)}</strong><span>Likely range ${kgNum(p.low)}–${kg(p.high)}</span></div>`)}</div>
      ${next ? html`<p class="hint">Week of ${day(next.week)} · ${kg(booked)} booked · ${kg(data.roast.rows.reduce((total, row) => total + (row.additionalForecastGrams || 0), 0))} additional demand in the roast plan.</p>` : ""}
      <p class="hint">Models are compared against earlier completed weeks when enough history is available.${f.total.basis === "seasonal" ? " Last year's pattern also contributes where history supports it." : ""} This week's unfinished sales are shown separately and excluded from training. Shading shows an estimated range.</p>
      <p class="hint ins-forecast-validation">${f.total.validation?.origins >= 6 ? `Average error in historical checks: ${kg(f.total.validation.maeGrams)} per week.` : "Limited completed history: these are rough planning estimates."}${f.total.rangeBasis === "limited" ? " There is limited evidence for the longer-range estimates." : " Ranges use past prediction errors."}</p>
      ${bars(pts, (g) => kg(g, 0), "Coffee sold in recent weeks and forecast for the coming weeks", fc)}
      <div class="ins-table-wrap" tabindex="0" role="region" aria-label="Forecast by coffee"><table class="ins-table"><caption class="sr-only">Forecast by coffee, kg</caption><thead><tr><th scope="col">Coffee</th>${head4.map((p) => html`<th scope="col" class="num">w/c ${day(p.week)}</th>`)}<th scope="col" class="num">Recent weekly</th></tr></thead>
      <tbody>${f.byCoffee.map((c) => html`<tr><th scope="row" title="${c.modelLabel || "Recent sales"}">${swatch(c.key, c.title)}${c.title}</th>${c.weeks.slice(0, 4).map((p) => html`<td class="num" title="Estimated ${kg(p.low)}–${kg(p.high)}">${kgNum(p.grams)}</td>`)}<td class="num muted">${kgNum(c.recentWeekly)}</td></tr>`)}</tbody>
      <tfoot><tr><th scope="row">All coffee</th>${head4.map((p) => html`<td class="num"><b>${kgNum(p.grams)}</b></td>`)}<td class="num muted">${kgNum(f.total.recentWeekly)}</td></tr></tfoot></table></div></section>`;
  }
  // Coffee colours: the packaging colour (or stripes) of each coffee, from what Admin saved, the packaging table or a
  // steady automatic colour. "Other coffees" (beyond the top ones in a chart) are a neutral grey.
  const prep = () => window.SCWholesalePreparation;
  const colourOf = (key, title) => prep()?.coffeeColour?.({ productId: key, title }, data?.palette || []) || { colours: ["#8A8F98"], striped: false };
  const fillOf = (key, title) => key === OTHER ? "var(--muted)" : prep()?.coffeeFill?.(colourOf(key, title)) || "var(--accent)";
  const lineOf = (key, title) => colourOf(key, title).colours[0];
  const swatch = (key, title) => html`<span class="w-coffee-swatch ins-sw" style="--w-coffee:${fillOf(key, title)}" aria-hidden="true"></span>`;
  const OTHER = "__other__";
  const titleOf = (k) => k === OTHER ? "Other coffees" : data.coffees.find((c) => c.key === k)?.title || data.forecast.byCoffee.find((c) => c.key === k)?.title || k;
  /** Coffees in a run of weeks, biggest first: key → [grams, pence, 250 g bags, 1 kg bags]. */
  const coffeeTotals = (rows) => { const m = new Map(); for (const w of rows) for (const [k, v] of Object.entries(w.byCoffee)) { const e = m.get(k) || [0, 0, 0, 0]; v.forEach((x, i) => (e[i] += x)); m.set(k, e); } return m; };

  /* ---------- roast plan ---------- */
  function roastRow(r) {
    const have = Math.max(0, Number(stock[r.key]) || 0) * 1000, need = Math.max(0, r.neededGrams - have), y = data.roast.yieldKg * 1000;
    const batches = Math.ceil(need / y - 1e-9);
    return { ...r, have, need, batches, green: batches * data.roast.batchKg, roasted: batches * data.roast.yieldKg };
  }
  function roast() {
    const rows = data.roast.rows.map(roastRow), totalBatches = rows.reduce((t, r) => t + r.batches, 0), green = rows.reduce((t, r) => t + r.green, 0);
    return html`<section class="ins-section glass ins-roast" aria-labelledby="insRoast"><header class="ins-head"><h3 id="insRoast">${data.customer ? `${data.customer.name}'s share of the roast` : "Roast plan"} · week of ${longDay(data.roast.week)}</h3>
      <div class="row"><button class="btn sm soft" type="button" data-act="wh-ins-batch">${svg("pen")}${data.roast.batchKg} kg batches → ${data.roast.yieldKg} kg</button><button class="btn sm soft" type="button" data-act="wh-ins-print-roast" ${rows.length ? "" : raw("disabled")}>${svg("doc")}Print</button></div></header>
      <p class="hint">Unpacked orders due by next week, including backlog, plus forecast demand not already booked for next week. Later scheduled deliveries are excluded. Add roasted coffee already in stock to take it off.</p>
      ${rows.length ? html`<div class="ins-table-wrap"><table class="ins-table" id="insRoastTable"><thead><tr><th scope="col">Coffee</th><th scope="col" class="num">Ordered, not packed</th><th scope="col" class="num">Additional expected</th><th scope="col" class="num">In stock (kg)</th><th scope="col" class="num">Batches</th><th scope="col" class="num">Green coffee</th></tr></thead>
        <tbody>${rows.map((r) => html`<tr data-roast="${r.key}" class="${roastExpanded.has(r.key) ? "ins-roast-expanded" : ""}"><th scope="row">${swatch(r.key, r.title)}${r.title}<button class="link ins-roast-toggle" type="button" data-act="wh-ins-roast-details" data-id="${r.key}" aria-label="Calculation for ${r.title}" aria-expanded="${roastExpanded.has(r.key)}">Calculation ${svg("chev")}</button></th><td class="num" data-label="Ordered, not packed">${kg(r.openGrams)}</td><td class="num" data-label="Additional expected">${kg(r.additionalForecastGrams ?? r.forecastGrams)}</td>
          <td class="num" data-label="Roasted stock"><input class="ins-stock" type="number" inputmode="decimal" min="0" step="0.5" value="${stock[r.key] || ""}" placeholder="0" data-ins-stock="${r.key}" aria-label="Roasted ${r.title} in stock, kg"></td>
          <td class="num" data-label="Batches"><b data-batches>${r.batches}</b></td><td class="num" data-label="Green coffee" data-green>${r.green} kg</td></tr>`)}</tbody>
        <tfoot><tr><th scope="row">Total</th><td class="num">${kg(rows.reduce((t, r) => t + r.openGrams, 0))}</td><td class="num">${kg(rows.reduce((t, r) => t + (r.additionalForecastGrams ?? r.forecastGrams), 0))}</td><td></td><td class="num"><b id="insBatches">${totalBatches}</b></td><td class="num" id="insGreen">${green} kg</td></tr></tfoot></table></div>`
        : html`<p class="hint">Nothing ordered or expected next week yet.</p>`}</section>`;
  }
  function updateRoast(key, value) {
    stock[key] = value;
    const rows = data.roast.rows.map(roastRow), r = rows.find((x) => x.key === key), tr = document.querySelector(`[data-roast="${CSS.escape(key)}"]`);
    if (tr && r) { tr.querySelector("[data-batches]").textContent = String(r.batches); tr.querySelector("[data-green]").textContent = `${r.green} kg`; }
    const b = $("#insBatches"), g = $("#insGreen");
    if (b) b.textContent = String(rows.reduce((t, x) => t + x.batches, 0));
    if (g) g.textContent = `${rows.reduce((t, x) => t + x.green, 0)} kg`;
  }
  document.addEventListener("input", (e) => { const t = e.target; if (t?.dataset?.insStock !== undefined && data) updateRoast(t.dataset.insStock, t.value); });
  function printRoast() {
    const { el } = SC, rows = data.roast.rows.map(roastRow).filter((r) => r.batches > 0);
    const page = el("article", { class: "wp-page" },
      el("header", { class: "wp-head" }, el("div", {}, el("p", { class: "wp-kicker" }, "Strangers Coffee · Roast plan"), el("h2", {}, `Week of ${longDay(data.roast.week)}`), el("p", { class: "wp-id" }, `${data.roast.batchKg} kg batches, about ${data.roast.yieldKg} kg roasted each`)),
        el("div", { class: "wp-when" }, el("span", {}, "Printed"), el("b", {}, new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(new Date())))),
      el("table", { class: "wp-table" },
        el("thead", {}, el("tr", {}, ...["Coffee", "Ordered, not packed", "Expected", "In stock", "Batches", "Green coffee", "Done"].map((h) => el("th", { scope: "col" }, h)))),
        el("tbody", {}, ...rows.map((r) => el("tr", {}, el("th", { scope: "row" }, r.title), el("td", {}, kg(r.openGrams)), el("td", {}, kg(r.forecastGrams)), el("td", {}, r.have ? kg(r.have) : "–"), el("td", {}, el("b", {}, String(r.batches))), el("td", {}, `${r.green} kg`), el("td", { class: "wp-tick" }, el("span", { class: "wp-box" }))))),
        el("tfoot", {}, el("tr", {}, el("th", { scope: "row" }, "Total"), el("td"), el("td"), el("td"), el("td", {}, el("b", {}, String(rows.reduce((t, r) => t + r.batches, 0)))), el("td", {}, `${rows.reduce((t, r) => t + r.green, 0)} kg`), el("td")))));
    SCWholesalePacking.print([page]);
  }

  /* ---------- by coffee and by customer ---------- */
  function byCoffee({ now, before, comparable }) {
    const cur = coffeeTotals(now), prev = coffeeTotals(before), total = sum(now, "grams");
    const showShare = total > 0 && [...cur.values()].every(([grams]) => grams >= 0);
    const title = titleOf;
    const rows = [...cur.entries()].sort((a, b) => b[1][0] - a[1][0]);
    return html`<section class="ins-section glass" aria-labelledby="insCoffee"><header class="ins-head"><h3 id="insCoffee">By coffee</h3></header>
      ${rows.length ? html`<div class="ins-table-wrap" tabindex="0" role="region" aria-label="Sales by coffee"><table class="ins-table"><thead><tr><th scope="col">Coffee</th><th scope="col" class="num">Weight</th><th scope="col" class="num">250 g bags</th><th scope="col" class="num">1 kg bags</th><th scope="col" class="num">Sales</th>${showShare ? html`<th scope="col" class="num">Share</th>` : ""}<th scope="col" class="ins-trend-h">Last 12 weeks</th>${comparable ? html`<th scope="col" class="num">Change</th>` : ""}</tr></thead>
        <tbody>${rows.map(([k, v]) => { const p = prev.get(k)?.[0] || 0, c = p ? Math.round(((v[0] - p) / p) * 100) : null;
          return html`<tr><th scope="row">${swatch(k, title(k))}${title(k)}</th><td class="num">${kg(v[0])}</td><td class="num">${n(v[2])}</td><td class="num">${n(v[3])}</td><td class="num">${money(v[1])}</td>
            ${showShare ? html`<td class="num"><span class="ins-share"><span style="width:${(v[0] / total) * 100}%;--w-coffee:${fillOf(k, title(k))}"></span></span>${Math.round((v[0] / total) * 100)}%</td>` : ""}<td class="ins-trend">${spark(k, 12)}</td>${comparable ? html`<td class="num ins-change ${c > 0 ? "up" : c < 0 ? "down" : ""}">${c === null ? "new" : `${c > 0 ? "▲" : c < 0 ? "▼" : ""} ${Math.abs(c)}%`}</td>` : ""}</tr>`; })}</tbody></table></div>`
        : html`<p class="hint">No coffee sold in this period.</p>`}</section>`;
  }
  const STATUS = { due: ["Due now", "warn"], overdue: ["Overdue", "bad"], quiet: ["Gone quiet", "bad"], ok: ["On track", "ok"], new: ["New", ""], "no-orders": ["No orders", ""] };
  function customers() {
    const rows = data.customers;
    return html`<section class="ins-section glass" aria-labelledby="insCust"><header class="ins-head"><h3 id="insCust">Customers</h3></header>
      <p class="hint">Each customer's usual gap between orders, and whether they're due. "Gone quiet" means well past their usual order.</p>
      ${rows.length ? html`<div class="ins-table-wrap" tabindex="0" role="region" aria-label="Sales by customer"><table class="ins-table"><thead><tr><th scope="col">Customer</th><th scope="col" class="num">Last 3 months</th><th scope="col" class="num">Coffee, 3 months</th><th scope="col" class="num">Orders</th><th scope="col">Last order</th><th scope="col">Usually orders</th><th scope="col">Status</th></tr></thead>
        <tbody>${rows.map((c) => html`<tr><th scope="row"><button class="link ins-cust-link" type="button" data-act="wh-ins-customer" data-id="${c.key}">${c.name}</button><small>${c.top.join(", ")}</small></th><td class="num">${money(c.recentPence)}</td><td class="num">${kg(c.recentGrams)}</td><td class="num">${n(c.orders)}</td><td>${longDay(c.last)}</td><td>${c.usualDays ? `every ${c.usualDays} days` : "–"}${c.nextDue ? html`<small>next ${day(c.nextDue)}</small>` : ""}</td><td><span class="pill ${STATUS[c.status][1]}">${STATUS[c.status][0]}</span></td></tr>`)}</tbody></table></div>`
        : html`<p class="hint">No customers yet.</p>`}</section>`;
  }

  /* ---------- one customer ---------- */
  function customerCard(c) {
    return html`<section class="ins-section glass ins-customer" aria-labelledby="insCustTitle"><header class="ins-head"><div><p class="ins-move-k">Customer</p><h3 id="insCustTitle">${privateName(c.name)}</h3></div><span class="pill ${STATUS[c.status][1]}">${STATUS[c.status][0]}</span></header>
      <div class="kvs ins-cust-kvs"><div class="kv"><span>Last order</span><span>${longDay(c.last)}</span></div><div class="kv"><span>Usually orders</span><span>${c.usualDays ? `every ${c.usualDays} days` : "Not enough orders yet"}</span></div>${c.nextDue ? html`<div class="kv"><span>Next order due</span><span>${longDay(c.nextDue)}</span></div>` : ""}<div class="kv"><span>Orders</span><span>${n(c.orders)}${c.first ? ` since ${longDay(c.first)}` : ""}</span></div><div class="kv"><span>All time</span><span>${money(c.pence)} · ${kg(c.grams, 0)}</span></div></div>
      ${c.top.length ? html`<p class="hint">Usually orders ${c.top.join(", ")}.</p>` : ""}</section>`;
  }
  // Search the customer list from site orders and QuickBooks history.
  function openPicker() {
    const all = data.customers;
    const maskedReport = workspace === "sales";
    const list = (q) => { const t = q.trim().toLowerCase(), rows = all.filter((c) => !t || c.name.toLowerCase().includes(t)).slice(0, 100);
      return rows.length ? html`${rows.map((c) => html`<button class="item ins-pick-row" type="button" data-sheet="pick" data-id="${c.key}"><span class="tx"><b>${maskedReport ? privateName(c.name) : c.name}</b><span class="${maskedReport ? "ins-private-value" : ""}">${kg(c.recentGrams, 0)} in the last 3 months${c.last ? ` · last order ${longDay(c.last)}` : ""}</span></span><span class="pill ${STATUS[c.status][1]}">${STATUS[c.status][0]}</span></button>`)}` : html`<p class="hint">No matching customers.</p>`; };
    openSheet(html`<div class="w-sheet ins-picker"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Choose a customer</h2><p class="hint">See one customer's sales, coffees and forecast.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      ${maskedReport ? privateReportNote() : ""}
      <label class="field"><span class="fl">Search customers</span><input id="insCustSearch" type="search" autocomplete="off" placeholder="Business name"></label>
      ${customer ? html`<button class="btn soft" type="button" data-sheet="pick" data-id="">Show all customers</button>` : ""}
      <div class="group ins-pick-list" id="insPickList">${list("")}</div></div>`, async (action, element) => {
      if (action !== "pick") return;
      closeSheet(); await choose(element.dataset.id || null);
    });
    const input = $("#insCustSearch");
    input.addEventListener("input", () => put($("#insPickList"), list(input.value)));
    input.focus();
  }
  async function choose(key) {
    const next = key || null;
    if (customer === next) return;
    customer = next;
    if (workspace === "sales") {
      salesSelection = "customer";
      salesCoffee = "";
      salesDetailOpen = true;
    }
    await showSelection({ scroll: true, focus: workspace === "sales" ? "#insSalesTitle" : "" });
  }

  /* ---------- reviewed QuickBooks accounting ---------- */
  const accountingRoot = root + "/accounting";
  const accountingPath = () => accountingRoot + "?" + new URLSearchParams({
    ...(accountingYear ? { year: accountingYear } : {}),
    ...(accountingAccount ? { account: accountingAccount } : {}),
  });
  const accountingMoney = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
  const amount = pence => accountingMoney.format(pence / 100);
  const periodLabel = value => `${longDay(value.coveredFrom)} to ${longDay(value.coveredTo)}`;
  function openAccountingPicker() {
    // The fixed action remains available and focused while only the matches refresh.
    const all = html`<button class="item ins-pick-row" type="button" data-sheet="accounting-account" data-id=""><span class="tx"><b>All matched accounts</b></span></button>`;
    openSheet(html`<div class="w-sheet ins-picker w-sensitive"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Find a wholesale account</h2><p class="hint">Search accounts with reviewed QuickBooks transactions.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      ${privateReportNote()}
      <label class="search">${svg("search")}<input id="insAccountingSearch" type="search" aria-label="Search reviewed accounts" placeholder="Business name" maxlength="120"></label>
      <div class="ins-pick-list">${all}<div id="insAccountingAccounts" aria-live="polite"></div></div></div>`, async (action, element) => {
      if (action !== "accounting-account") return;
      accountingAccount = element.dataset.id || "";
      closeSheet();
      await showSelection({ focus: "#insAccountingAccount" });
    });
    const search = $("#insAccountingSearch"), list = $("#insAccountingAccounts");
    let check = 0, timer;
    async function find() {
      if (!list.isConnected) return;
      const current = ++check;
      list.setAttribute("aria-busy", "true");
      put(list, html`<p class="hint">Finding accounts…</p>`);
      try {
        const result = await api("GET", accountingRoot + "/accounts?" + new URLSearchParams({ q: search.value.trim() }));
        if (!list.isConnected || current !== check) return;
        const accounts = result.accounts || [];
        const counts = new Map();
        for (const account of accounts) counts.set(account.name, (counts.get(account.name) || 0) + 1);
        put(list, html`${accounts.map(account => html`<button class="item ins-pick-row" type="button" data-sheet="accounting-account" data-id="${account.id}">
          <span class="tx"><b>${privateName(account.name)}</b>${counts.get(account.name) > 1 ? html`<span class="ins-private-value">Account reference ${account.id}</span>` : ""}</span></button>`)}
          ${result.more ? html`<p class="hint">Narrow the search to see more matching accounts.</p>` :
            !result.accounts?.length ? html`<p class="hint">No reviewed accounts match.</p>` : ""}`);
      } catch (error) {
        if (list.isConnected && current === check) put(list, html`<p role="alert">${error.message || "Could not find accounts."}</p>`);
      } finally {
        if (list.isConnected && current === check) list.removeAttribute("aria-busy");
      }
    }
    search.addEventListener("input", () => {
      check++;
      clearTimeout(timer);
      timer = setTimeout(find, 200);
    });
    search.focus();
    void find();
  }

  const unavailableAccounting = () => html`<section class="ins-section glass">
    <p class="hint" role="status">Reviewed QuickBooks accounting is unavailable.</p>
    <div><a class="btn soft" href="#payment-hub/reconciliation?tool=quickbooks">Open QuickBooks activity</a></div>
  </section>`;

  function accountingReport(report, issue) {
    if (issue) return html`<section class="ins-section glass"><h3>QuickBooks accounting</h3><p role="alert">${issue}</p>
      <div><button class="btn soft" type="button" data-act="wh-ins-accounting-reset">Reset report filters</button></div></section>`;
    if (!report) return unavailableAccounting();
    const { period: current, prior, changePence, products } = report;
    const selected = current.months.find(value => value.from.slice(0, 7) === accountingMonth && value.coverage !== "missing");
    const selectionTitle = selected ? day(selected.from, { month: "long", year: "numeric" }) : String(current.year);
    const docTotals = (report.documentTotals || []).filter(row => !selected || row.month === accountingMonth);
    const kinds = [["Invoice", "Invoices"], ["SalesReceipt", "Sales receipts"], ["CreditMemo", "Credit notes"], ["RefundReceipt", "Refunds"]];
    const accountingSummary = html`<div class="ph-work-identity ins-accounting-summary"><h4>Reviewed sales</h4><p class="hint">${selectionTitle} · GBP · Excluding VAT</p>
      <strong class="ph-work-amount ins-private-value">${amount((selected || current).netPence)}</strong></div>
      ${docTotals.length ? html`<dl class="iw-pairs ins-private-value">${kinds.map(([kind, label]) => {
        const documents = docTotals.filter(row => row.kind === kind);
        return html`<div><dt>${label}</dt><dd>${amount(sum(documents, "netPence"))}</dd></div>`;
      })}</dl>` : ""}`;
    const monthTicks = current.months.map(value => day(value.from, { month: "short" }));
    const peak = Math.max(1, ...[...current.months, ...prior.months].map(value => Math.abs(value.netPence ?? 0)));
    const cell = value => value.coverage === "missing" ? html`<td class="num muted">Outside review</td>` : html`<td class="num">
      <div class="ins-accounting-value">${amount(value.netPence)}${value.coverage === "partial" ? html`<small>Partial · ${day(value.coveredFrom)} to ${day(value.coveredTo)}</small>` : ""}
      <span class="ins-accounting-bar" aria-hidden="true"><span class="${value.netPence < 0 ? "negative" : ""}" style="width:${Math.abs(value.netPence) * 50 / peak}%"></span></span></div></td>`;
    const card = (label, value, detail) => html`<div class="stat glass"><span class="k">${label}</span><span class="v">${value}</span><span class="s">${detail}</span></div>`;
    const comparable = changePence !== null;
    const reviewDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Europe/London" });
    const volume = packs => packs.toLocaleString("en-GB", { maximumFractionDigits: 3 });
    const packName = { quarter: "250 g", half: "500 g", kilo: "1 kg" };
    return html`<section class="ins-section glass"><header class="ins-head"><h3>Reviewed QuickBooks accounting</h3>
      <button class="btn soft ins-pick" id="insAccountingAccount" type="button" data-act="wh-ins-accounting-pick" aria-haspopup="dialog">${svg("search")}${report.account ? privateName(report.account.name) : "All matched accounts"}</button></header>
      <p class="hint">Reviewed dates ${longDay(report.reviewedFrom)} to ${longDay(report.reviewedTo)} · Captured ${reviewDate.format(report.capturedAt)} · Published ${reviewDate.format(report.publishedAt)} (UK time)</p>
      <p class="hint">Uses QuickBooks transaction dates and matched wholesale accounts. Net sales include credits and refunds and exclude VAT. Site exports are excluded. This report is separate from site orders and CSV imports.</p>
      <div class="ins-accounting-year"><button class="btn soft" type="button" data-act="wh-ins-accounting-year" data-id="${current.year - 1}" aria-label="Previous reviewed year" ${current.year <= report.firstYear ? raw("disabled") : ""}>‹</button>
      <strong>${current.year}</strong><button class="btn soft" type="button" data-act="wh-ins-accounting-year" data-id="${current.year + 1}" aria-label="Next reviewed year" ${current.year >= report.lastYear ? raw("disabled") : ""}>›</button></div>
      <div class="ph-accounting-months" role="group" aria-label="Reviewed month">
        <button type="button" class="btn soft sm" data-act="wh-ins-accounting-month" data-id="" aria-pressed="${String(!selected)}">Full year</button>
        ${current.months.filter(value => value.coverage !== "missing").map(value => html`<button class="btn soft sm" type="button" data-act="wh-ins-accounting-month" data-id="${value.from.slice(0, 7)}" aria-pressed="${String(value === selected)}">${day(value.from, { month: "short" })}</button>`)}</div>
      ${accountingSummary}<p class="hint">Based on published QuickBooks history.</p>
      <div><button class="btn soft sm" type="button" data-act="wh-invoice-quickbooks-history">Review documents</button></div>
      <div class="stats ins-tiles ins-accounting-totals" role="group" aria-label="Accounting totals">
        ${card("Net sales", amount(current.netPence), current.coverage === "full" ? `${current.year} · Excluding VAT` : `Partial · ${periodLabel(current)}`)}
        ${card("Gross sales", amount(current.grossPence), "Including VAT")}
        ${card("Transactions", n(current.documents), "Matched accounting documents")}
        ${card("Year on year", comparable ? (changePence > 0 ? "+" : "") + amount(changePence) : "Unavailable",
          comparable ? `${prior.year} net sales ${amount(prior.netPence)}` : "Both calendar years need full review coverage")}</div>
    </section>
    <section class="ins-section glass"><header class="ins-head"><h3 id="insAccountingMonths">Net sales by transaction month</h3></header>
      <p class="hint">Partial months show the reviewed dates only. Months outside the reviewed dates have no total.</p>
      <div class="ins-table-wrap" role="region" aria-labelledby="insAccountingMonths" tabindex="0"><table class="ins-table ins-accounting-months">
        <thead><tr><th scope="col">Month</th><th class="num" scope="col">${current.year}</th><th class="num" scope="col">${prior.year}</th></tr></thead>
        <tbody>${monthTicks.map((label, index) => html`<tr><th scope="row">${label}</th>${cell(current.months[index])}${cell(prior.months[index])}</tr>`)}</tbody></table></div>
    </section>
    <section class="ins-section glass"><h3 id="insAccountingProducts">Confirmed coffee products</h3>
      <p class="hint">Only exact QuickBooks item and bag-size matches count. The rest of the accounting totals still include eligible transactions with unmapped items.</p>
      ${products.length ? html`<div class="ins-table-wrap" role="region" aria-labelledby="insAccountingProducts" tabindex="0"><table class="ins-table ins-accounting-products">
        <thead><tr><th scope="col">Coffee</th><th class="num" scope="col">Net bags</th><th class="num" scope="col">Net volume</th><th class="num" scope="col">Net sales</th></tr></thead>
        <tbody>${products.map(product => html`<tr><th scope="row">${product.name}<small>${packName[product.pack]}</small></th>
          <td class="num">${volume(product.bags)}</td><td class="num">${kg(product.grams, 3)}</td><td class="num">${amount(product.netPence)}</td></tr>`)}</tbody></table></div>` :
        html`<p class="hint">No exact coffee and bag-size matches for this period.</p>`}
    </section>`;
  }

  function salesRegister(cut, empty, customerLabel) {
    const { now } = cut;
    const rows = [...coffeeTotals(now)].sort((a, b) => b[1][1] - a[1][1]);
    const targeted = rows.find(([key]) => key === salesCoffee);
    const dateRange = now.length ? `${longDay(now[0].week)} – ${longDay(data.today)}` : "";
    const title = salesSelection === "forecast" ? "Coffee forecast" : salesSelection === "customer" ? "By customer" : "Wholesale sales";
    const salesTab = (id, label) => html`<button class="btn soft sm" type="button" data-act="wh-ins-sales-view" data-id="${id}" aria-pressed="${String(salesSelection === id)}">${label}</button>`;
    const customerPicker = html`<button class="btn soft ins-pick ${data.customer ? "on" : ""}" type="button" data-act="wh-ins-pick" aria-haspopup="dialog">${svg("search")}${data.customer ? privateName(data.customer.name) : "Choose customer"}</button>
      ${data.customer ? html`<button class="btn soft sm" type="button" data-act="wh-ins-customer" data-id="" aria-label="Show all customers">${svg("x")}All customers</button>` : ""}`;
    const totals = targeted?.[1];
    const coffeeFacts = targeted ? html`<dl class="iw-pairs ins-private-value"><div><dt>Coffee sold</dt><dd>${kg(totals[0])}</dd></div>
      <div><dt>250 g bags</dt><dd>${n(totals[2])}</dd></div><div><dt>1 kg bags</dt><dd>${n(totals[3])}</dd></div></dl>` : "";
    const summary = html`<div class="ph-work-identity"><h4>${targeted ? titleOf(targeted[0]) : customerLabel}</h4><p class="hint">${dateRange}</p>
      <strong class="ph-work-amount ins-private-value">${money(totals?.[1] ?? sum(now, "pence"))}</strong></div>
      ${coffeeFacts}${!targeted ? html`${overTime(cut)}${tiles(cut)}${movers(cut)}` : ""}${byCoffee(cut)}
      <div class="ph-record-actions">${customerPicker}</div>`;
    return html`<div class="ins-sales-register${salesDetailOpen ? " ins-sales-open" : ""}">
      <section class="group glass iw-panel ins-sales-queue" aria-label="Sales report controls"><div class="ph-work-head">
        <div class="segwrap ins-periods"><div class="seg" data-sc-slider="admin-insights-period" role="group" aria-label="Period">${PERIODS.map(([id, label]) => html`<button type="button" data-act="wh-ins-period" data-id="${id}" aria-pressed="${period === id}">${label}</button>`)}</div></div></div>
        <section class="ph-queue-group"><h4>Wholesale sales by coffee</h4>
          ${rows.length ? html`<div class="iw-list">${rows.map(([key, values]) => html`<button class="item ph-row" type="button" data-act="wh-ins-sales-coffee" data-id="${key}" ${salesCoffee === key ? raw('data-selected="true" aria-current="true"') : ""}>
            <span class="ic acc" aria-hidden="true">${svg("coffee")}</span><span class="tx"><b>${titleOf(key)}</b><span class="ins-private-value">${kg(values[0])}</span></span><strong class="ins-private-value num">${money(values[1])}</strong></button>`)}</div>`
            : html`<p class="hint ins-sales-empty">${empty ? "No sales to show yet" : "No coffee sold in this period."}</p>`}</section>
        <footer class="ph-work-footer">${salesTab("customer", "By customer")}${salesTab("overview", "By coffee")}${salesTab("forecast", "Forecast")}</footer>
      </section>
      <section class="group glass iw-panel ins-sales-detail ins-results" aria-labelledby="insSalesTitle"><header>
        <button class="btn soft sm ins-sales-back" type="button" data-act="wh-ins-sales-back">${svg("chev")} Back</button><h3 id="insSalesTitle" tabindex="-1">${title}</h3></header>
        <div class="iw-panel-body">${salesSelection === "forecast" ? html`${forecast()}<div class="ph-record-actions">${salesTab("overview", "Review historical sales")}</div>`
          : salesSelection === "customer" ? html`<div class="ph-record-actions">${customerPicker}</div>${data.customer ? customerCard(data.customer) : customers()}` : summary}</div></section>
    </div>`;
  }

  /* ---------- the page ---------- */
  async function view(read = path => api("GET", path), {finance} = {}) {
    workspace = finance || operationsView;
    const reading = ++viewRevision;
    const [loaded, options] = await Promise.all([
      load(false, read),
      read(accountingRoot + "/status").catch(() => null),
    ]);
    if (!loaded || reading !== viewRevision) return html``;
    const accountingAvailable = options?.available === true;
    if (finance === "accounting" && !accountingAvailable) return unavailableAccounting();
    const s = data.sources, cut = slice();
    const sourceText = [s.siteOrders ? `${n(s.siteOrders)} site ${s.siteOrders === 1 ? "order" : "orders"} since ${longDay(s.firstSiteOrder)}` : "no site orders yet", s.historyRows ? `QuickBooks history ${longDay(s.historyFirst)} to ${longDay(s.historyUntil && s.historyUntil <= s.historyLast ? s.historyUntil : s.historyLast)}` : "no QuickBooks history imported"].join(" · ");
    const empty = !data.weekly.length && !data.roast.rows.length;
    let accounting, issue;
    if (workspace === "accounting") {
      const path = accountingPath();
      try { ({ accounting } = await read(path)); }
      catch (error) { issue = error.message || "Could not load reviewed QuickBooks history."; }
      if (reading !== viewRevision || workspace !== "accounting" || path !== accountingPath()) return html``;
    }
    const views = finance || empty ? [] : [["roast","Roast plan"],["forecast","Forecast"]];
    const customerLabel = finance && data.customer ? privateName(data.customer.name) : data.customer?.name || "All customers";
    return html`<div class="ins-workspace${finance ? " ins-finance" : ""}">${finance ? privateReportNote() : ""}${workspace === "accounting" ? "" : html`<div class="toolbar"><p class="hint${finance ? " ins-private-value" : ""}">${sourceText}</p>
      ${finance ? html`<div class="row ins-actions"><button class="btn soft" type="button" data-act="wh-ins-import">${svg("plus")}Import QuickBooks history</button>${s.historyRows ? html`<button class="btn soft" type="button" data-act="wh-ins-products">QuickBooks products${s.unreviewedProducts ? html` <span class="badge ins-private-value">${s.unreviewedProducts}</span>` : ""}</button>` : ""}${empty ? "" : html`<button class="btn soft" type="button" data-act="wh-ins-csv">${svg("dl")}Download CSV</button>`}</div>`
        : html`<div class="row"><a class="btn soft" href="#payment-hub/reconciliation?tool=sales">Sales reports</a>${accountingAvailable ? html`<a class="btn soft" href="#payment-hub/reconciliation?tool=accounting">QuickBooks accounting</a>` : ""}</div>`}</div>
      ${finance && s.unreviewedProducts ? html`<div class="ins-note group"><p><b><span class="ins-private-value">${s.unreviewedProducts} QuickBooks ${s.unreviewedProducts === 1 ? "product needs" : "products need"} checking.</span><span class="ins-private-mask">QuickBooks products need checking.</span></b> Check the coffee and bag size mappings for the imported history.</p><button class="btn sm soft" type="button" data-act="wh-ins-products">Check products</button></div>` : ""}`}
      ${views.length ? html`<div class="w-queue-controls" role="group" aria-label="Insights views">${views.map(([id,label]) => html`<button class="btn sm soft" type="button" data-act="wh-ins-view" data-id="${id}" aria-pressed="${workspace === id}">${label}</button>`)}</div>` : ""}
      ${workspace === "accounting" ? html`<div class="ins-results">${accountingReport(accounting, issue)}</div>` :
      workspace === "sales" ? salesRegister(cut, empty, customerLabel) : empty ? html`<div class="w-empty"><span class="ic mut">${svg("pulse")}</span><h3>No sales to show yet</h3><p>Sales history appears as customer orders arrive or reports are imported.</p></div>` : html`
        <div class="ins-filters"><button class="btn soft ins-pick ${data.customer ? "on" : ""}" type="button" data-act="wh-ins-pick" aria-haspopup="dialog">${svg("search")}${customerLabel}</button>${data.customer ? html`<button class="btn soft sm" type="button" data-act="wh-ins-customer" data-id="" aria-label="Show all customers">${svg("x")}All customers</button>` : ""}</div>
        <div class="ins-results">${workspace === "forecast" ? forecast() : roast()}</div>`}</div>`;
  }

  /* ---------- CSV ---------- */
  async function downloadCsv() {
    let cell;
    try { ({ csvCell: cell } = await import("/shared/csv.js")); }
    catch { toast("The CSV helper could not load. Try again."); return; }
    if (!data) return;
    const q = value => cell(value);
    const title = (k) => data.coffees.find((c) => c.key === k)?.title || k;
    const lines = [["Week starting", "Coffee", "Coffee (kg)", "250 g bags", "1 kg bags", "Sales (£)"]];
    for (const w of data.weekly) for (const [k, v] of Object.entries(w.byCoffee)) lines.push([w.week, title(k), Number((v[0] / 1000).toFixed(2)), v[2], v[3], Number((v[1] / 100).toFixed(2))]);
    lines.push([], ["Forecast week starting", "Coffee", "Expected (kg)", "Low (kg)", "High (kg)"]);
    for (const c of data.forecast.byCoffee) for (const p of c.weeks) lines.push([p.week, c.title, Number((p.grams / 1000).toFixed(2)), Number((p.low / 1000).toFixed(2)), Number((p.high / 1000).toFixed(2))]);
    const blob = new Blob([lines.map((l) => l.map(q).join(",")).join("\r\n")], { type: "text/csv" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `strangers-wholesale-insights-${data.customer ? data.customer.key.replace(/\s+/g, "-") + "-" : ""}${data.today}.csv` });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /* ---------- batch settings ---------- */
  let batchSettings;
  async function settingsView(read, ui) {
    batchSettings = await read(root + "/settings");
    return html`${ui.card("Roaster", html`${ui.row("Green coffee per batch", batchSettings.batchKg + " kg", ui.action("Edit batch settings", "wh-ins-batch"))}
      ${ui.row("Roasted yield per batch", batchSettings.yieldKg + " kg")}`)}
      ${ui.card("QuickBooks sales history", html`${ui.row("History cut-off", batchSettings.historyUntil ? longDay(batchSettings.historyUntil) : "Date of the first site order")}
      ${ui.row("Historical product mappings", "Match imported products to coffees and bag sizes.", html`<a class="btn sm soft" href="#payment-hub/reconciliation?tool=sales">Open Sales reports</a>`)}`)}`;
  }
  function openBatch(s) {
    openSheet(html`<div class="w-sheet"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Roasting and history</h2><p class="hint">Used for the roast plan and to stop QuickBooks history overlapping site orders.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      <form class="w-form" id="insBatchForm" novalidate>
        <label class="field"><span class="fl">Green coffee per batch (kg)</span><input id="insBatchKg" type="number" inputmode="decimal" min="1" max="500" step="0.5" value="${s.batchKg}"></label>
        <label class="field"><span class="fl">Roasted weight per batch (kg)</span><input id="insYieldKg" type="number" inputmode="decimal" min="0.5" max="500" step="0.1" value="${s.yieldKg}"></label>
        <label class="field"><span class="fl">Use QuickBooks history up to (not including)</span><input id="insUntil" type="date" value="${s.historyUntil || ""}"></label>
        <p class="hint">Leave the date empty to use history until the first site order${data?.sources.firstSiteOrder ? ` (${longDay(data.sources.firstSiteOrder)})` : ""}, so orders exported to QuickBooks from the site aren't counted twice.</p>
        <p class="err" id="insBatchErr" role="alert" hidden></p></form>
      <div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn" type="button" data-sheet="save">Save</button></div></div>`,
    async (action) => {
      if (action !== "save") return;
      try {
        await api("PUT", root + "/settings", { ifVersion: s.version, batchKg: Number($("#insBatchKg").value), yieldKg: Number($("#insYieldKg").value), historyUntil: $("#insUntil").value || null });
        closeSheet(); toast("Saved"); await refresh();
      } catch (error) { const e = $("#insBatchErr"); e.textContent = error.message; e.hidden = false; }
    });
  }

  /* ---------- import ---------- */
  function openImport() {
    if (!window.SCSalesImport) {
      openSheet(html`<div class="w-sheet ins-import"><h2 id="sheetTitle" tabindex="-1">Import QuickBooks history</h2><p role="alert">QuickBooks history import couldn’t start.</p><div class="row"><button class="btn soft" type="button" data-sheet="close">Close</button><button class="btn" type="button" data-sheet="reload-admin">Reload Admin</button></div></div>`);
      return;
    }
    let parsed = null, reading = 0;
    const intro = html`<ol class="ins-steps"><li>In QuickBooks, open <b>Reports</b> → <b>Sales by Product/Service Detail</b>.</li><li>Set the dates (for example, the last three years) and run the report.</li><li>Choose <b>Export</b> → <b>Export to Excel</b> (or CSV) and pick the file here.</li></ol>
      <p class="hint">Only sales are kept: invoices, sales receipts, credit notes and refunds. Importing the same report again adds nothing twice.</p>`;
    openSheet(html`<div class="w-sheet ins-import"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Import QuickBooks history</h2></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      ${intro}<label class="btn soft ins-file">${svg("plus")}Choose report file<input id="insFile" type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label>
      <div id="insImportBody" aria-live="polite"></div>
      <div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn" type="button" data-sheet="import" id="insImportGo" disabled>Import</button></div></div>`,
    async (action) => {
      if (action !== "import" || !parsed) return;
      const { rows, fileName } = parsed, session = sessionRevision;
      fileInput.disabled = true;
      const importId = crypto.randomUUID(); let added = 0, skipped = 0;
      try {
        for (let i = 0; i < rows.length; i += 500) {
          if (body.isConnected) draw(html`<p class="hint">Importing… ${n(Math.min(i + 500, rows.length))} of ${n(rows.length)} lines</p>`);
          const r = await api("POST", root + "/history/rows", { importId, fileName, offset: i, rows: rows.slice(i, i + 500) });
          if (session !== sessionRevision) return;
          added += r.added; skipped += r.skipped;
        }
      } catch (error) {
        if (session !== sessionRevision) return;
        loadedAt = 0;
        if (body.isConnected) {
          draw(html`<p class="err">${error.message} Lines already sent are kept; import the file again to finish.</p>`);
          fileInput.disabled = false;
        } else {
          toast(`Import stopped for ${fileName}. Import the file again to finish.`);
        }
        return;
      }
      loadedAt = 0;
      toast(added ? `Imported ${n(added)} lines from ${fileName}${skipped ? ` (${n(skipped)} already there)` : ""}` : `Nothing new from ${fileName}. Those lines were already imported.`);
      if (!body.isConnected) return;
      if (!added) closeSheet();
      await reload();
      if (added && body.isConnected) {
        try { await openProducts(true, () => body.isConnected); }
        catch (error) {
          if (body.isConnected) toast(error.message || "Could not open QuickBooks products.");
        }
        if (body.isConnected) closeSheet();
      }
    });
    const fileInput = $("#insFile"), go = $("#insImportGo"), body = $("#insImportBody");
    const draw = content => put(body, content);
    fileInput.addEventListener("change", async () => {
      if (fileInput.disabled) return;
      const current = ++reading, file = fileInput.files?.[0];
      const active = () => body.isConnected && current === reading;
      parsed = null;
      go.disabled = true;
      if (!file) { draw(html``); return; }
      draw(html`<p class="hint">Reading ${file.name}…</p>`);
      try {
        const report = await SCSalesImport.parseFile(file);
        if (!active()) return;
        if (!report.rows.length) throw new Error("No sales lines found in that report. Check it's a sales report with Date, Product/Service, Qty and Amount.");
        parsed = report;
        const dates = parsed.rows.map((r) => r.date).sort(), products = new Set(parsed.rows.map((r) => r.product)), customers = new Set(parsed.rows.map((r) => r.customer));
        const total = parsed.rows.reduce((t, r) => t + r.pence, 0);
        draw(html`<div class="ins-preview group"><p class="ins-file-name"><b>${parsed.fileName}</b></p>
          <p><b>${n(parsed.rows.length)} sales lines</b> from ${longDay(dates[0])} to ${longDay(dates[dates.length - 1])}</p>
          <p class="ins-private-value">${n(products.size)} products · ${n(customers.size)} customers · ${money(total)} in total</p>
          ${parsed.skipped ? html`<p class="hint">${n(parsed.skipped)} other rows left out (payments, totals and the like).</p>` : ""}
          ${parsed.columns.customer || parsed.columns.product ? "" : html`<p class="hint">No customer column: customers will show as Unknown.</p>`}</div>`);
        go.disabled = false;
      } catch (error) { if (active()) draw(html`<p class="err">${error.message}</p>`); }
    });
  }

  /* ---------- QuickBooks product → coffee and bag size ---------- */
  async function openProducts(afterImport = false, stillOpen = () => true) {
    const route = location.hash, visit = generation;
    const h = await api("GET", root + "/history"), coffees = h.coffees;
    if (!stillOpen() || visit !== generation || route !== location.hash) return;
    const choice = (p, i) => { const m = p.mapping || { pack: "ignore" }, other = m.pack !== "ignore" && !m.coffee;
      return html`<tr data-product-row="${i}"><th scope="row">${p.product}<small class="ins-private-value">${n(p.qty)} sold · ${money(p.pence)} · ${month(p.first)}–${month(p.last)}</small>${p.mapping && !p.mapping.reviewed ? html`<span class="pill warn">Check</span>` : ""}</th>
        <td><select data-map-coffee aria-label="Coffee for ${p.product}"><option value="">Not coffee</option>${coffees.map((c) => html`<option value="${c.id}" ${m.coffee === c.id ? raw("selected") : ""}>${c.title}</option>`)}<option value="other" ${other ? raw("selected") : ""}>Another coffee…</option></select>
          <input data-map-title type="text" maxlength="120" placeholder="Coffee name" value="${other ? m.title : ""}" aria-label="Coffee name for ${p.product}" ${other ? "" : raw("hidden")}></td>
        <td><select data-map-pack aria-label="Bag size for ${p.product}">${[["quarter", "250 g bag"], ["kilo", "1 kg bag"], ["half", "500 g bag"], ["other", "Other weight"]].map(([v, l]) => html`<option value="${v}" ${m.pack === v ? raw("selected") : ""}>${l}</option>`)}</select>
          <input data-map-grams type="number" min="1" max="100000" placeholder="g each" value="${m.pack === "other" ? m.grams : ""}" aria-label="Grams per unit for ${p.product}" ${m.pack === "other" ? "" : raw("hidden")}></td></tr>`; };
    openSheet(html`<div class="w-sheet ins-products"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">QuickBooks products</h2><p class="hint">${afterImport ? "Imported. " : ""}Which coffee and bag size each QuickBooks product is. Anything set to Not coffee (delivery, cups, equipment) is left out of the coffee figures.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      <div class="ins-table-wrap"><table class="ins-table ins-map"><thead><tr><th scope="col">QuickBooks product</th><th scope="col">Coffee</th><th scope="col">Bag</th></tr></thead><tbody>${h.products.map(choice)}</tbody></table></div>
      ${h.imports.length ? html`<details class="ins-imports"><summary>Imported files (${h.imports.length})</summary>${h.imports.map((x) => html`<div class="row"><span>${x.fileName} · ${n(x.rows)} lines · ${longDay(x.firstDate)}–${longDay(x.lastDate)}</span><button class="btn sm soft danger" type="button" data-sheet="remove" data-id="${x.id}">Remove</button></div>`)}</details>` : ""}
      <p class="err" id="insMapErr" role="alert" hidden></p>
      <div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn" type="button" data-sheet="save">Save</button></div></div>`,
    async (action, element) => {
      const err = $("#insMapErr"); err.hidden = true;
      if (action === "remove") {
        const approved = await confirmAction({
          title: "Remove this file’s history from Insights?",
          detail: "You can import the file again later.",
          accept: "Remove history",
          opener: element,
        });
        if (!approved || !err.isConnected) return;
        try { await api("DELETE", root + "/history/imports/" + element.dataset.id); closeSheet(); toast("Removed"); await refresh(); } catch (error) { err.textContent = error.message; err.hidden = false; }
        return;
      }
      if (action !== "save") return;
      const mappings = [...document.querySelectorAll("[data-product-row]")].map((tr) => {
        const p = h.products[Number(tr.dataset.productRow)], coffee = tr.querySelector("[data-map-coffee]").value, pack = tr.querySelector("[data-map-pack]").value;
        if (!coffee) return { product: p.product, pack: "ignore" };
        return { product: p.product, coffee: coffee === "other" ? null : coffee, title: coffee === "other" ? tr.querySelector("[data-map-title]").value : coffees.find((c) => c.id === coffee)?.title, pack, grams: pack === "other" ? Number(tr.querySelector("[data-map-grams]").value) : undefined };
      });
      try { await api("PUT", root + "/history/products", { mappings }); closeSheet(); toast("Products saved"); await refresh(); } catch (error) { err.textContent = error.message; err.hidden = false; }
    });
    $("#sheet").addEventListener("change", (e) => {
      const tr = e.target.closest?.("[data-product-row]"); if (!tr) return;
      tr.querySelector("[data-map-title]").hidden = tr.querySelector("[data-map-coffee]").value !== "other";
      tr.querySelector("[data-map-grams]").hidden = tr.querySelector("[data-map-pack]").value !== "other";
      tr.querySelector("[data-map-pack]").disabled = !tr.querySelector("[data-map-coffee]").value;
    });
    document.querySelectorAll("[data-product-row]").forEach((tr) => { tr.querySelector("[data-map-pack]").disabled = !tr.querySelector("[data-map-coffee]").value; });
  }

  return {
    view, settingsView,
    state: () => ({ operationsView, period, measure, customer, accountingYear, accountingAccount, accountingMonth, salesSelection, salesCoffee, salesDetailOpen }),
    restore(saved) { if (saved) ({ operationsView = "roast", period, measure, customer, accountingYear = "", accountingAccount = "", accountingMonth = "",
      salesSelection = "overview", salesCoffee = "", salesDetailOpen = false } = saved); },
    openRoastPlan() { operationsView = "roast"; customer = null; },
    clear() { generation++; selection++; viewRevision++; sessionRevision++; batchSettings = null; data = null; stock = {}; loadedAt = 0; loadedFor = customer = null; workspace = operationsView = "roast"; period = "13"; measure = "pence"; accountingYear = accountingAccount = accountingMonth = salesCoffee = ""; salesSelection = "overview"; salesDetailOpen = false; roastExpanded.clear(); },
    async act(name, id) {
      if (name === "wh-ins-view" && ["roast","forecast"].includes(id) && operationsView !== id) {
        operationsView = id;
        await showSelection({ focus: `[data-act="wh-ins-view"][data-id="${id}"]` });
      }
      if (name === "wh-ins-accounting-year" && /^\d{4}$/.test(id)) { accountingYear = id; accountingMonth = ""; await showSelection(); }
      if (name === "wh-ins-accounting-month" && (!id || /^\d{4}-(0[1-9]|1[0-2])$/.test(id))) {
        accountingMonth = id;
        await showSelection({ focus: `[data-act="wh-ins-accounting-month"][data-id="${CSS.escape(id)}"]` });
      }
      if (name === "wh-ins-accounting-pick") openAccountingPicker();
      if (name === "wh-ins-accounting-reset") { accountingYear = accountingAccount = accountingMonth = ""; await showSelection(); }
      if (name === "wh-ins-sales-view" && ["overview", "customer", "forecast"].includes(id)) {
        salesSelection = id; salesCoffee = ""; salesDetailOpen = true;
        await showSelection({ focus: "#insSalesTitle" });
      }
      if (name === "wh-ins-sales-coffee") {
        salesSelection = "overview"; salesCoffee = id; salesDetailOpen = true;
        await showSelection({ focus: "#insSalesTitle" });
      }
      if (name === "wh-ins-sales-back") {
        salesDetailOpen = false;
        const origin = salesCoffee ? `[data-act="wh-ins-sales-coffee"][data-id="${CSS.escape(salesCoffee)}"]` : `[data-act="wh-ins-sales-view"][data-id="${salesSelection}"]`;
        await showSelection({ focus: origin });
      }
      if (name === "wh-ins-roast-details") {
        const row = document.querySelector(`[data-roast="${CSS.escape(id)}"]`);
        if (row) {
          const open = row.classList.toggle("ins-roast-expanded");
          if (open) roastExpanded.add(id); else roastExpanded.delete(id);
          row.querySelector(".ins-roast-toggle").setAttribute("aria-expanded", String(open));
        }
      }
      if (name === "wh-ins-period" && PERIODS.some(([v]) => v === id) && period !== id) { period = id; await showSelection(); }
      if (name === "wh-ins-pick" && data) openPicker();
      if (name === "wh-ins-customer") await choose(id);
      if (name === "wh-ins-measure" && ["pence", "grams"].includes(id) && measure !== id) { measure = id; await showSelection(); }
      if (name === "wh-ins-import") openImport();
      if (name === "wh-ins-products") await openProducts();
      if (name === "wh-ins-csv" && data) downloadCsv();
      if (name === "wh-ins-batch" && (batchSettings || data?.settings)) openBatch(batchSettings || data.settings);
      if (name === "wh-ins-print-roast" && data) printRoast();
    },
  };
};
