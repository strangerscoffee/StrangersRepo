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
  // Month to date and Last month (the owner's request, 17 Dec 2026) are made from the report's day-by-day rows.
  const PERIODS = [["mtd", "Month to date"], ["lastmonth", "Last month"], ["4", "4 weeks"], ["13", "3 months"], ["52", "12 months"], ["all", "All"], ["custom", "Custom dates"]];
  const DAILY = new Set(["mtd", "lastmonth", "custom"]);
  // What each period is compared with (the owner's request, 23 Dec 2026, like Shop sales): the same dates a year
  // before (the default), the period just before, or nothing. Remembered on the device.
  const COMPARES = [["year", "Last year"], ["previous", "Previous period"], ["none", "No comparison"]];
  let compare = "year";
  try { const c = localStorage.getItem("sc.admin.salesCompare"); if (COMPARES.some(([v]) => v === c)) compare = c; } catch { /* private browsing */ }
  let custom = null; // {from, to} for Custom dates
  // How the comparison is named in "… on …", "in …" and "… before".
  function words() {
    const name = PERIODS.find(([v]) => v === period)[1], single = period === "custom" && custom?.from === custom?.to;
    const now = { mtd: "this month so far", lastmonth: "last month", custom: single ? "that day" : "in these dates" }[period] || `in the last ${name}`;
    if (compare === "year") {
      const cmp = { mtd: "the same days last year", lastmonth: "the same month last year", custom: single ? "the same day last year" : "the same dates last year" }[period] || `the same ${name} last year`;
      return { cmp, now, before: cmp };
    }
    const cmp = { mtd: "the same days last month", lastmonth: "the month before", custom: single ? "the day before" : "the period before" }[period] || `the ${name} before`;
    return { cmp, now, before: cmp };
  }
  let period = "13", measure = "pence", data = null, stock = {}, loadedAt = 0, loadedFor = null;
  // Sales reports: billed customers only (the default), or including our own shops as if billed (the owner's request,
  // 23 Dec 2026). The forecast in Insights has the same choice, starting with everything (24 Dec 2026). The roast plan
  // always uses everything.
  let includeShops = false;
  try { includeShops = localStorage.getItem("sc.admin.salesShops") === "all"; } catch { /* private browsing */ }
  let forecastShops = true;
  try { forecastShops = localStorage.getItem("sc.admin.forecastShops") !== "billed"; } catch { /* private browsing */ }
  // One customer at a time (their key from the customer list), or everyone.
  let customer = null, workspace = "roast", operationsView = "roast", generation = 0, selection = 0;
  const billedView = () => workspace === "sales" ? !includeShops : workspace === "forecast" && !forecastShops && !customer;
  let accountingYear = "", accountingAccount = "", accountingMonth = "", viewRevision = 0, sessionRevision = 0;
  // Sales reports: which view, sorted how. The view, dates and unit are kept on the device and the customer and coffee
  // for this tab, so a refresh or coming back shows the same report (the owner's request, 24 Dec 2026).
  const VIEWS = [["overview", "Overview"], ["coffee", "By coffee"], ["customer", "By customer"], ["retail", "Retail"], ["drivers", "Sales drivers"]];
  let salesSelection = "overview", salesCoffee = "", salesSort = "pence", salesSearch = "";
  const KEEP = "sc.admin.salesReport", validDay = v => /^\d{4}-\d{2}-\d{2}$/.test(v || "");
  function remember() {
    try {
      localStorage.setItem(KEEP, JSON.stringify({ view: salesSelection, period, custom, measure }));
      sessionStorage.setItem(KEEP, JSON.stringify({ customer, coffee: salesCoffee }));
    } catch { /* private browsing */ }
  }
  let kept = "";
  function recall() {
    try {
      const saved = JSON.parse(localStorage.getItem(KEEP) || "{}"), tab = JSON.parse(sessionStorage.getItem(KEEP) || "{}");
      if (VIEWS.some(([v]) => v === saved.view)) salesSelection = saved.view;
      if (PERIODS.some(([v]) => v === saved.period)) period = saved.period;
      if (["pence", "grams"].includes(saved.measure)) measure = saved.measure;
      if (validDay(saved.custom?.from) && validDay(saved.custom?.to) && saved.custom.from <= saved.custom.to) custom = { from: saved.custom.from, to: saved.custom.to };
      if (typeof tab.coffee === "string") salesCoffee = tab.coffee;
      if (typeof tab.customer === "string") kept = tab.customer; // used when Sales reports opens
    } catch { /* private browsing or an older value */ }
  }
  recall();
  const roastExpanded = new Set();
  // Cache period and unit changes only while the report remains open. Roastery can change its inputs elsewhere.
  async function load(read) {
    const scope = billedView() ? "billed" : "all", key = (customer || "") + "|" + scope, query = p => p.length ? "?" + p.join("&") : "";
    if (!$(".ins-workspace") || !data || loadedFor !== key || Date.now() - loadedAt > 60000) {
      const running = ++generation, requested = customer, billed = scope === "billed" ? ["billed=1"] : [];
      try {
        const result = await read(root + query([...(requested ? ["customer=" + encodeURIComponent(requested)] : []), ...billed]));
        if (running !== generation) return null;
        data = result;
      } catch (error) {
        if (running !== generation) return null;
        // A failed scoped read is not evidence that the customer disappeared.
        if (!requested || error.status !== 404 || error.code !== "not_found") throw error;
        const result = await read(root + query(billed));
        if (running !== generation) return null;
        customer = null; data = result; toast(error.message);
      }
      loadedAt = Date.now(); loadedFor = (customer || "") + "|" + scope;
    }
    return data;
  }
  const refresh = async () => { loadedAt = 0; await reload(); };

  async function showSelection({ focus, scroll = false } = {}) {
    if (workspace === "sales" && $(".ins-viewbar")) return updateSales({ focus, top: scroll });
    const current = ++selection, shown = $(".ins-results");
    // Working the figures out again can take a few seconds, so what's on screen dims until they're in.
    shown?.setAttribute("aria-busy", "true");
    try { if (!await reload() || current !== selection) return; }
    finally { if (current === selection) shown?.removeAttribute("aria-busy"); }
    const results = $(".ins-results");
    if (!results) return;
    if (focus) $(focus)?.focus({ preventScroll: true });
    if (scroll) $(".ins-workspace")?.scrollIntoView({ block: "start" });
    SC.reveal(results, { offset: 4 });
  }

  /* ---------- the selected period, and what it's compared with ---------- */
  const addDay = (iso, by) => new Date(Date.parse(iso + "T12:00:00Z") + by * 864e5).toISOString().slice(0, 10);
  const spanOf = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1;
  // The same date a year before (29 February becomes the 28th).
  const yearBack = (iso) => { const [y, m, d] = iso.split("-"); return m === "02" && d === "29" ? `${y - 1}-02-28` : `${y - 1}-${m}-${d}`; };
  const monthEnd = (month) => { const [y, m] = month.split("-").map(Number); return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`; };
  const shiftMonth = (month, by) => { const [y, m] = month.split("-").map(Number), i = y * 12 + m - 1 + by; return `${Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, "0")}`; };
  const within = (from, to) => (data.daily || []).filter((d) => d.week >= from && d.week <= to);
  // Days added up into one row (for weeks of days a year before, lined up with this year's weeks).
  function merged(rows) {
    const out = { week: rows[0].week, pence: 0, grams: 0, bags: 0, quarter: 0, half: 0, kilo: 0, other: 0, orders: 0, byCoffee: {} };
    for (const r of rows) {
      for (const k of ["pence", "grams", "bags", "quarter", "half", "kilo", "other", "orders"]) out[k] += r[k] || 0;
      for (const [c, v] of Object.entries(r.byCoffee)) { const e = out.byCoffee[c] || (out.byCoffee[c] = [0, 0, 0, 0, 0]); v.forEach((x, i) => (e[i] += x)); }
    }
    return out;
  }
  function dayCut(from, to, bFrom, bTo) {
    const before = bFrom ? within(bFrom, bTo) : [];
    return { now: within(from, to), before, comparable: !!bFrom && before.length === spanOf(bFrom, bTo), daily: true, from, to, bFrom, bTo };
  }
  function slice() {
    const today = data.today, ym = today.slice(0, 7);
    if (DAILY.has(period)) {
      let from, to;
      if (period === "mtd") { from = `${ym}-01`; to = today; }
      else if (period === "lastmonth") { const prev = shiftMonth(ym, -1); from = `${prev}-01`; to = monthEnd(prev); }
      else { ({ from, to } = custom || { from: addDay(today, -29), to: today }); }
      if (compare === "none") return dayCut(from, to);
      if (compare === "year") return from === to ? dayCut(from, to, addDay(from, -364), addDay(to, -364)) : dayCut(from, to, yearBack(from), yearBack(to));
      if (period === "mtd") { const prev = shiftMonth(ym, -1), last = monthEnd(prev), same = `${prev}-${today.slice(8)}`; return dayCut(from, to, `${prev}-01`, same > last ? last : same); }
      if (period === "lastmonth") { const older = shiftMonth(ym, -2); return dayCut(from, to, `${older}-01`, monthEnd(older)); }
      const days = spanOf(from, to); return dayCut(from, to, addDay(from, -days), addDay(from, -1));
    }
    const weeks = data.weekly, count = period === "all" ? weeks.length : Math.min(weeks.length, Number(period));
    const now = weeks.slice(weeks.length - count);
    if (period === "all" || compare === "none" || !now.length) return { now, before: [], comparable: false };
    if (compare === "previous") { const before = weeks.slice(Math.max(0, weeks.length - 2 * count), weeks.length - count); return { now, before, comparable: before.length === count }; }
    // Last year: the same weeks 52 weeks before (same weekdays), day by day so this week so far meets the same days.
    const bFrom = addDay(now[0].week, -364), bTo = addDay(today, -364), days = within(bFrom, bTo);
    if (days.length !== spanOf(bFrom, bTo)) return { now, before: [], comparable: false, bFrom, bTo };
    const before = now.map((w, i) => { const start = addDay(w.week, -364), end = i === now.length - 1 ? bTo : addDay(start, 6); return merged(days.filter(d => d.week >= start && d.week <= end)); });
    return { now, before, comparable: true, bFrom, bTo };
  }
  const sum = (rows, key) => rows.reduce((t, r) => t + r[key], 0);
  function change(now, before, ok) {
    if (period === "all") return html`<span class="s">all recorded history</span>`;
    if (compare === "none") return html`<span class="s">no comparison</span>`;
    if (!ok || !before) return html`<span class="s">${ok ? `nothing in ${words().cmp}` : `not enough history to compare with ${words().cmp}`}</span>`;
    const p = Math.round(((now - before) / before) * 100);
    return html`<span class="s ins-change ${p > 0 ? "up" : p < 0 ? "down" : ""}">${p > 0 ? "▲ " : p < 0 ? "▼ " : ""}${Math.abs(p)}% on ${words().cmp}</span>`;
  }
  // About how much coffee went into our shop's drinks in these dates (19 g a drink), when our shops are included. Its own
  // line beside the sales, never part of them, the forecast or the money.
  const aboutKg = (g) => g < 10000 ? kg(g) : kg(g, 0);
  function drinksIn(cut) {
    if (workspace !== "sales" || !includeShops || data.customer || salesCoffee || !data.drinks) return null;
    const { from, to } = spans(cut), grams = data.drinks.days.reduce((t, [d, g]) => d >= from && d <= to ? t + g : t, 0);
    return grams > 0 ? { grams, name: `${data.drinks.shops.join(" and ")} drinks` } : null;
  }
  // Our own shops' trade orders start when the trade site opened, so earlier dates have less in them than was really sold.
  function ownShopsNote(cut) {
    const own = data.ownFrom;
    if (!own || !includeShops || data.customer || !["overview", "coffee", "customer"].includes(salesSelection)) return "";
    const { from, bFrom } = spans(cut), one = own.names.length === 1, start = longDay(own.from);
    const lead = html`<b>${own.names.join(" and ")} ${one ? "isn't" : "aren't"} in the figures before ${start}</b>, when ${one ? "it" : "they"} started ordering on the trade site`;
    if (cut.comparable && bFrom < own.from) return html`<div class="ins-note" role="note"><p>${lead}, so growth looks bigger than it really was. Billed only is a fairer comparison.</p></div>`;
    return from < own.from ? html`<div class="ins-note" role="note"><p>${lead}, so more coffee was sold before then than shows here.</p></div>` : "";
  }
  function tiles(cut) {
    const { now, before, comparable, daily } = cut, drinks = drinksIn(cut);
    const customers = new Set(); // customers ordering in the period
    if (now.length) {
      const from = now[0].week, to = daily ? now[now.length - 1].week : data.today;
      for (const c of data.customers) if (period === "all" ? c.last : c.days.some(([d, , , orders]) => orders && d >= from && d <= to)) customers.add(c.name);
    }
    const t = (label, value, sub) => html`<div class="stat glass"><span class="k">${label}</span><span class="v">${value}</span>${sub}</div>`;
    return html`<div class="stats ins-tiles" role="group" aria-label="This period at a glance">
      ${t("Sales", money(sum(now, "pence")), change(sum(now, "pence"), sum(before, "pence"), comparable))}
      ${t("Coffee", kg(sum(now, "grams"), 0), html`${change(sum(now, "grams"), sum(before, "grams"), comparable)}${drinks ? html`<span class="s ins-drinks">+ about ${aboutKg(drinks.grams)} in ${drinks.name}<br>= about ${aboutKg(sum(now, "grams") + drinks.grams)} in all</span>` : ""}`)}
      ${t("Bags", n(sum(now, "bags")), html`<span class="s">${n(sum(now, "quarter"))} × 250 g · ${n(sum(now, "half"))} × 500 g · ${n(sum(now, "kilo"))} × 1 kg${sum(now, "other") ? ` · ${n(sum(now, "other"))} other` : ""}</span>`)}
      ${t("Orders", n(sum(now, "orders")), html`<span class="s">${data.customer || salesCoffee ? "in the period" : `${customers.size} ${customers.size === 1 ? "customer" : "customers"} ordered`}</span>`)}</div>`;
  }

  /* ---------- bar chart: weekly up to 6 months, monthly beyond ---------- */
  function buckets(weeks, daily = false) {
    if (daily && weeks.length <= 62) return weeks.map((w) => ({ label: day(w.week), tip: longDay(w.week), pence: w.pence, grams: w.grams, byCoffee: w.byCoffee }));
    if (!daily && weeks.length <= 26) return weeks.map((w) => ({ label: day(w.week), tip: `Week of ${longDay(w.week)}`, pence: w.pence, grams: w.grams, byCoffee: w.byCoffee }));
    const by = new Map();
    for (const w of weeks) {
      const k = w.week.slice(0, 7), b = by.get(k) || { label: month(k + "-01"), tip: day(k + "-01", { month: "long", year: "numeric" }), pence: 0, grams: 0, byCoffee: {} };
      b.pence += w.pence; b.grams += w.grams;
      for (const [c, v] of Object.entries(w.byCoffee)) { const e = b.byCoffee[c] || (b.byCoffee[c] = [0, 0, 0, 0, 0]); v.forEach((x, i) => (e[i] += x)); }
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
  function mix(points, fmt, label, idx, was = null) {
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
    const upper = Math.max(0, ...sides.map(point => point.positive), ...(was || [])), lower = Math.max(0, ...sides.map(point => point.negative));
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
        const then = was ? `\n${words().cmp[0].toUpperCase() + words().cmp.slice(1)}: ${fmt(was[index])}` : "";
        return html`<div class="ins-col" title="${point.tip}: ${fmt(positive - negative)}${details}${then}">${stack(above, positive, false)}${stack(below, negative, true)}${was && was[index] > 0 ? html`<span class="ins-was" style="bottom:${position(was[index])}%" aria-hidden="true"></span>` : ""}${tick(point, index, points.length)}</div>`;
      })}</div></div>
      <figcaption class="ins-legend">${series.map((k) => html`<span class="ins-legend-item">${swatch(k, titleOf(k))}<span class="ins-legend-name">${titleOf(k)}</span><b>${fmt(sumOf(k))}</b></span>`)}${was ? html`<span class="ins-legend-item"><span class="ins-was-key" aria-hidden="true"></span><span class="ins-legend-name">Dashed line: ${words().cmp}</span><b>${fmt(was.reduce((t, v) => t + v, 0))}</b></span>` : ""}</figcaption></figure>`;
  }
  function overTime({ now, before, comparable, daily }) {
    const fmt = measure === "pence" ? money : (g) => kg(g, 0);
    const idx = measure === "pence" ? 1 : 0;
    const hasAmounts = now.some(w => Object.values(w.byCoffee).some(v => v[idx] !== 0));
    const points = buckets(now, daily), then = comparable ? buckets(before, daily) : [];
    // The comparison as a dashed line on each bar: what that bar's dates sold last year (or in the period before).
    const was = then.length === points.length && then.length ? then.map(p => Object.values(p.byCoffee).reduce((t, v) => t + (v[idx] || 0), 0)) : null;
    const by = daily ? (now.length <= 62 ? "by day" : "by month") : now.length <= 26 ? "by week" : "by month";
    return html`<section class="ins-section glass" aria-labelledby="insTime"><header class="ins-head"><h3 id="insTime">${measure === "pence" ? "Sales" : "Coffee sold"} ${by}, by coffee</h3>
      <div class="seg" data-sc-slider="admin-insights-measure" role="group" aria-label="Show">${[["pence", "£ sales"], ["grams", "kg coffee"]].map(([v, l]) => html`<button type="button" data-act="wh-ins-measure" data-id="${v}" aria-pressed="${measure === v}">${l}</button>`)}</div></header>
      ${hasAmounts ? mix(points, fmt, `${measure === "pence" ? "Sales" : "Coffee sold"} over the period, by coffee`, idx, was) : html`<p class="hint">No sales in this period.</p>`}</section>`;
  }

  /* ---------- what's moving: the biggest risers and fallers this period, and customers due ---------- */
  function movers({ now, before, comparable }) {
    const cur = coffeeTotals(now), prev = coffeeTotals(before);
    const cards = [];
    const card = (k, kind, headline, a, b) => cards.push(html`<article class="ins-move ${kind}" style="--w-coffee:${fillOf(k, titleOf(k))}"><span class="ins-move-edge" aria-hidden="true"></span><div><p class="ins-move-k">${kind === "up" ? "Rising" : kind === "down" ? "Falling" : "Top seller"}</p><h4>${titleOf(k)}</h4><p class="ins-move-v ${kind}">${headline}</p><p class="ins-move-s">${a}${b ? html`<br>${b}` : ""}</p></div>${spark(k, 12)}</article>`);
    if (comparable) {
      const changes = [...new Set([...cur.keys(), ...prev.keys()])].map((k) => { const a = cur.get(k)?.[0] || 0, b = prev.get(k)?.[0] || 0; return { k, a, b, d: a - b }; }).filter((x) => (x.b >= 2000 || x.a >= 2000) && (!x.b || Math.abs(x.d / x.b) >= 0.05)); // ignore changes under 5%
      const up = changes.filter((x) => x.d > 0).sort((x, y) => y.d - x.d)[0], down = changes.filter((x) => x.d < 0).sort((x, y) => x.d - y.d)[0];
      const w = words();
      if (up) card(up.k, "up", `▲ ${up.b ? `${Math.round((up.d / up.b) * 100)}%` : "new"}`, `${kg(up.a, 0)} ${w.now}`, `${kg(up.b, 0)} ${w.before}`);
      if (down) card(down.k, "down", `▼ ${Math.round((-down.d / down.b) * 100)}%`, `${kg(down.a, 0)} ${w.now}`, `${kg(down.b, 0)} ${w.before}`);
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
      ${billedView() ? html`<p class="hint">Billed customers only: our own shops are left out here. The roast plan still includes them.</p>` : next ? html`<p class="hint">Week of ${day(next.week)} · ${kg(booked)} booked · ${kg(data.roast.rows.reduce((total, row) => total + (row.additionalForecastGrams || 0), 0))} additional demand in the roast plan.</p>` : ""}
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
  const coffeeTotals = (rows) => { const m = new Map(); for (const w of rows) for (const [k, v] of Object.entries(w.byCoffee)) { const e = m.get(k) || [0, 0, 0, 0, 0]; v.forEach((x, i) => (e[i] += x)); m.set(k, e); } return m; };

  /* ---------- dispatch planning ---------- */
  let dispatchModule, salesModule, counts = [], stockVersions = new Map(), dispatchFailure = "", dispatchDay = "", scenario = { kind: "expected" };
  let evidence, followups, salesDrivers, extraError = "", salesFilters = { channel: "external", coffee: "", branch: "" };
  const localTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" });
  const figureHidden = () => document.documentElement.hasAttribute("data-hide-figures");
  const signedMoney = pence => (pence > 0 ? "+" : "") + amount(pence);
  const orderLink = (order, label = order.reference) => /^WS-[A-F0-9]{32}$/.test(order.id)
    ? html`<a class="link" href="#wholesale/orders?order=${encodeURIComponent(order.id)}">${label}</a>`
    : html`<span>${label}</span>`;
  const planKg = grams => kg(grams, 3);
  const plan = () => dispatchModule.planDispatch(data.dispatch, data.customer ? [] : counts, data.roast, scenario);
  const stockLabel = row => row.stockStatus === "counted" ? `${planKg(row.count.grams)} counted today` :
    row.stockStatus === "stale" ? `Stale count · ${planKg(row.count.grams)} on ${day(row.count.countedDay)}` : "Stock unknown";
  const bagLabel = { quarter: "250 g", half: "500 g", kilo: "1 kg", other: "Other packs" };

  function dispatchDetails(row) {
    const fact = (label, grams) => html`<div><dt>${label}</dt><dd>${planKg(grams)}</dd></div>`;
    return html`<div class="ins-dispatch-detail">
      <dl class="ins-facts">
        ${fact("Booked in total", row.booked)}${fact("Already packed", row.packed)}
        ${row.backlog ? fact("Overdue backlog", row.backlog) : ""}${row.undated ? fact("Dispatch date missing", row.undated) : ""}
        ${fact("Additional expected", row.extra)}${fact("Total needed unpacked", row.booked - row.packed + row.extra)}
        ${fact("Opening usable stock + carry", row.opening)}${fact("Roasted by planned batches", row.roasted)}
        ${fact("Expected stock after dispatch", row.stock)}
        ${scenario.kind === "high" || scenario.kind === "light" ? html`${fact("Scenario demand", row.trialDemand)}${fact("Scenario yield per batch", row.trialYield)}${fact("Scenario stock after dispatch", Math.max(0, row.trial))}` : ""}
      </dl>
      ${Object.keys(row.bags).length ? html`<p class="hint">Booked bags still to pack · ${Object.entries(row.bags).map(([pack, bags]) => `${n(bags)} × ${bagLabel[pack]}`).join(" · ")}</p>` : ""}
      ${row.orders.length ? html`<h5>Booked orders</h5><ul class="ins-evidence-list">${row.orders.map(order => html`<li>
        <span>${orderLink(order)} · ${order.business}<small>${order.day ? "Due " + longDay(order.day) : "Dispatch date missing"}${order.originalDay !== order.day ? ` · moved from ${longDay(order.originalDay)} in this scenario` : ""}${order.standing ? " · standing delivery" : ""}</small></span>
        <strong>${planKg(order.grams - order.packed)} unpacked</strong></li>`)}</ul>` : ""}
      ${!row.active || !row.available ? html`<p class="hint">This coffee is paused or out of stock in the catalogue. Confirm booked orders with the roaster.</p>` : ""}
    </div>`;
  }

  function dispatchView() {
    if (!dispatchModule || !data.dispatch) return html`<section class="ins-section glass"><h3 id="insRoast">Dispatch roast plan</h3><p role="alert">The dispatch calculation could not load. Reload to try again.</p></section>`;
    const input = data.dispatch, result = plan();
    const chosen = result.days.find(value => value.day === dispatchDay) || result.days[0];
    const shortages = chosen.rows.reduce((sum, row) => sum + row.short, 0);
    const needs = chosen.rows.reduce((sum, row) => sum + row.need, 0);
    const expectedBatches = chosen.rows.reduce((sum, row) => sum + row.batches, 0);
    const outstanding = chosen.rows.reduce((sum, row) => sum + row.backlog + row.undated, 0);
    const verify = chosen.rows.filter(row => row.stockStatus !== "counted" && row.need > 0).length;
    const standing = input.orders.filter(order => order.standing && order.day && order.day >= input.start);
    const nextDate = result.days.find(value => value.rows.some(row => row.need > 0))?.day || "";
    return html`<section class="ins-section ins-dispatch glass" aria-labelledby="insRoast">
      <header class="ins-head"><div><h3 id="insRoast">Dispatch roast plan</h3><p class="hint">${longDay(input.start)} to ${longDay(input.end)} · UK dates</p></div>
        <div class="row"><button class="btn sm soft" type="button" data-act="wh-ins-batch">${svg("pen")}${data.roast.batchKg} kg green → ${data.roast.yieldKg} kg roasted</button></div></header>
      ${privateReportNote()}
      ${espressoRow() ? html`<p class="hint">Not in this plan: about ${kg(espressoRow().neededGrams)} a week of espresso for ${data.roast.espresso.shops.join(" and ")} drinks. It's a line of its own in the weekly roast plan.</p>` : ""}
      <div class="ins-private-value ins-dispatch-content">
      ${dispatchFailure ? html`<p class="ins-note" role="alert">${dispatchFailure}</p>` : ""}
      <div class="ins-dispatch-days" role="group" aria-label="Dispatch day">${result.days.map(value => html`<button type="button" class="ins-day-button" data-act="wh-ins-dispatch-day" data-id="${value.day}" aria-pressed="${value.day === chosen.day}">
        <span>${value.day === input.start ? "Today" : day(value.day, { weekday: "short" })}</span><b>${day(value.day)}</b>
        <small>${value.rows.some(row => row.short > 0) ? "Short" : value.rows.some(row => row.need > 0) ? "Roast needed" : value.rows.some(row => row.booked > 0) ? "Booked" : "—"}</small></button>`)}</div>
      <div class="ins-plan-focus">
        <div><span class="ins-plan-date">${day(chosen.day, { weekday: "long", day: "numeric", month: "long" })}</span>
          <strong>${planKg(shortages || needs)}</strong><span>${shortages ? "short in this scenario" : "still to roast"}</span></div>
        <div class="ins-plan-context"><b>${n(expectedBatches)} ${expectedBatches === 1 ? "batch" : "batches"} planned</b>
          ${verify ? html`<span>${verify} ${verify === 1 ? "coffee needs" : "coffees need"} a stock check</span>` : ""}
          ${outstanding ? html`<span>${planKg(outstanding)} backlog or undated</span>` : ""}
          ${nextDate && nextDate !== chosen.day ? html`<button class="link" type="button" data-act="wh-ins-dispatch-day" data-id="${nextDate}">First roast needed · ${day(nextDate)}</button>` : ""}</div>
      </div>
      <div class="ins-plan-controls">
        <label class="field"><span class="fl">Planning scenario</span><select id="insScenario">${Object.entries(dispatchModule.dispatchScenarios).map(([value, label]) => html`<option value="${value}" ${scenario.kind === value ? raw("selected") : ""}>${label}</option>`)}</select></label>
        ${scenario.kind === "standing" ? html`<label class="field"><span class="fl">Standing delivery</span><select id="insMoveOrder"><option value="">Choose a delivery</option>${standing.map(order => html`<option value="${order.id}" ${scenario.order === order.id ? raw("selected") : ""}>${order.business} · ${day(order.day)} · ${order.reference}</option>`)}</select></label>
          <label class="field"><span class="fl">Try a dispatch date</span><input id="insMoveDay" type="date" min="${input.start}" value="${scenario.day || ""}"></label>` : ""}
        <div class="row">${!data.customer ? html`<button class="btn sm soft" type="button" data-act="wh-ins-stock">${svg("pen")}Record stock</button>` : ""}
          <button class="btn sm soft" type="button" data-act="wh-ins-print-roast">${svg("doc")}Print plan</button>
          <button class="btn sm soft" type="button" data-act="wh-ins-csv-plan">${svg("dl")}Plan CSV</button></div>
      </div>
      <p class="hint">${scenario.kind === "light" || scenario.kind === "high" ? "The expected batches stay fixed so you can see where the plan runs short." :
        scenario.kind === "standing" ? "This previews a change to packing and roasting. The live standing delivery keeps its saved date." :
        "Booked coffee counts once. The plan adds only unbooked demand and carries the expected stock forward once."}
        ${data.customer ? "Stock counts apply only to the full plan." : "Today's counts contribute usable stock. Recount older stock before committing batches."}</p>
      ${chosen.rows.length ? html`<div class="ins-dispatch-rows">${chosen.rows.map(row => html`<details class="ins-dispatch-row">
        <summary><div class="ins-dispatch-coffee">${swatch(row.coffee, row.title)}<span><b>${row.title}</b><small>${stockLabel(row)}</small></span></div>
          <div><small>Booked unpacked</small><b>${planKg(row.booked - row.packed)}</b></div>
          <div><small>Extra expected</small><b>${planKg(row.extra)}</b></div>
          <div><small>${row.stockStatus === "counted" ? "Still to roast" : "To roast if stock is zero"}</small><b>${planKg(row.need)}</b></div>
          <div class="${row.short ? "ins-short" : ""}"><small>${row.short ? "Scenario short" : "Planned batches"}</small><b>${row.short ? planKg(row.short) : n(row.batches)}</b></div>
          <span class="ins-dispatch-chevron" aria-hidden="true">⌄</span></summary>
        ${row.moreBatches ? html`<p class="ins-note">${planKg(row.short)} cumulative shortage. Cover it with ${row.moreBatches} additional ${row.moreBatches === 1 ? "batch" : "batches"} by this dispatch.</p>` : ""}
        ${dispatchDetails(row)}</details>`)}</div>` : html`<p class="ins-dispatch-empty">No orders or extra demand on this dispatch day.</p>`}
      <details class="ins-source-details"><summary>Planning sources and assumptions</summary><p class="hint">Dispatch dates come from booked orders. Unpacked orders with past or missing dates are shown today. Estimates use complete weeks of observed site dispatches and the last eight complete weeks’ dispatch pattern. Where timing evidence is sparse, expected demand is spread across weekdays. Plan batches before the booked dispatch day ends. Roast resting times and courier cutoffs are not recorded here.</p>
      <p class="hint">Calculated ${localTime.format(data.generatedAt)}. Orders in the next seven calendar days are included. Use Orders &amp; dispatch to confirm deadlines and resolve missing dates.</p></details>
      <details class="ins-source-details"><summary>Weekly forecast and batch calculation</summary>${roast()}</details>
      </div></section>`;
  }

  function enterStock() {
    if (dispatchFailure) { toast("Reload to check the current stock before recording a count."); return; }
    // Pin both tokens to the same evidence shown in this sheet. A background
    // refresh must never attach a newer revision to an earlier physical count.
    const shownCounts = counts, shownVersions = stockVersions, today = data.today, session = sessionRevision;
    const choices = data.dispatch.coffees.filter(coffee => data.palette.some(product => product.id === coffee.id));
    if (!choices.length) { toast("There is no coffee in the dispatch plan yet."); return; }
    const fill = () => {
      const coffee = $("#insCountCoffee").value;
      const count = shownCounts.find(value => value.coffee === coffee);
      $("#insCountKg").value = count?.countedDay === today ? count.grams / 1000 : "";
      $("#insCountDay").value = today;
      $("#insCountExisting").textContent = shownVersions.get(coffee)?.dirty ? "Stock needs a fresh count." :
        count ? `Previous count ${planKg(count.grams)} · ${longDay(count.countedDay)}` : "No recorded count";
    };
    let saving = false;
    openSheet(html`<div class="w-sheet ins-stock-sheet"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Record usable roasted stock</h2><p class="hint">Count unallocated roasted coffee. Leave packed orders out.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      <label class="field"><span class="fl">Coffee</span><select id="insCountCoffee">${choices.map(coffee => html`<option value="${coffee.id}">${coffee.title}</option>`)}</select></label>
      <p class="hint" id="insCountExisting"></p><label class="field"><span class="fl">Usable stock (kg)</span><input id="insCountKg" type="number" inputmode="decimal" required min="0" max="5000" step="0.001"></label>
      <label class="field"><span class="fl">Count date</span><input id="insCountDay" type="date" required max="${data.today}"></label>
      <p class="err" id="insStockError" role="alert" hidden></p><div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button type="button" class="btn" data-sheet="save">Save count</button></div></div>`, async (action, button) => {
      if (action !== "save" || saving) return;
      const field = $("#insCountKg"), problem = $("#insStockError"), coffee = $("#insCountCoffee").value;
      if (!field.reportValidity() || !$("#insCountDay").reportValidity()) return;
      const prior = shownVersions.get(coffee);
      saving = true; button.disabled = true;
      try {
        await api("PUT", root + "/stock", { coffee, grams: Math.round(Number(field.value) * 1000), countedDay: $("#insCountDay").value,
          ifVersion: prior?.version ?? 0, stockRevision: prior?.stockRevision ?? 0 });
        if (session !== sessionRevision || !problem.isConnected) return;
        closeSheet(); await showSelection({ focus: '[data-act="wh-ins-stock"]' }); toast("Stock count saved");
      } catch (error) { if (problem.isConnected) { problem.textContent = error.message; problem.hidden = false; } }
      finally { saving = false; button.disabled = false; }
    });
    $("#insCountCoffee").addEventListener("change", fill);
    fill();
  }

  const planHeaders = ["Coffee", "Booked", "Already packed", "Backlog", "Undated", "Additional expected", "Total unpacked + extra", "Starting usable stock", "Stock evidence", "Still to roast", "Batches", "Green coffee", "Expected carry", "Scenario demand", "Scenario yield", "Scenario short", "Additional batches"];
  const planCells = row => [row.title, row.booked / 1000, row.packed / 1000, row.backlog / 1000, row.undated / 1000, row.extra / 1000,
    (row.booked - row.packed + row.extra) / 1000, row.opening / 1000, stockLabel(row), row.need / 1000, row.batches, row.greenKg,
    row.stock / 1000, row.trialDemand / 1000, row.trialYield / 1000, row.short / 1000, row.moreBatches];
  function printDispatch() {
    if (figureHidden() || !dispatchModule) return;
    const { el } = SC;
    const detail = (...labels) => el("td", {}, ...labels.map(label => el("div", {}, label)));
    const pages = plan().days.map(value => el("article", { class: "wp-page" },
      el("header", { class: "wp-head" }, el("div", {}, el("p", { class: "wp-kicker" }, "Strangers Coffee · Dispatch roast plan"),
        el("h2", {}, longDay(value.day)), el("p", { class: "wp-id" }, `${dispatchModule.dispatchScenarios[scenario.kind]} · ${data.roast.batchKg} kg green → ${data.roast.yieldKg} kg roasted per batch`))),
      value.rows.length ? el("table", { class: "wp-table ins-dispatch-print" },
        el("thead", {}, el("tr", {}, ...["Coffee", "Booked orders", "Additional expected", "Usable stock", "Roast plan", "Scenario"].map(heading => el("th", { scope: "col" }, heading)))),
        el("tbody", {}, ...value.rows.map(row => el("tr", {},
          el("th", { scope: "row" }, row.title),
          detail(`${planKg(row.booked)} booked · ${planKg(row.packed)} packed`, `${planKg(row.backlog)} backlog · ${planKg(row.undated)} undated`),
          detail(planKg(row.extra), `${planKg(row.booked - row.packed + row.extra)} total needed unpacked`),
          detail(stockLabel(row), `${planKg(row.opening)} opening · ${planKg(row.stock)} expected carry`),
          detail(`${planKg(row.need)} to roast · ${row.batches} batches`, `${planKg(row.greenKg * 1000)} green coffee`),
          detail(`${planKg(row.trialDemand)} demand · ${planKg(row.trialYield)} yield`, `${planKg(row.short)} short · ${row.moreBatches} extra batches`)))),
        el("tfoot", {}, el("tr", {}, el("th", { scope: "row" }, "Total"), el("td", { colspan: "5" }, `${value.rows.reduce((total, row) => total + row.batches, 0)} batches`))))
        : el("p", {}, "No orders or extra demand on this dispatch day."),
      ...value.rows.filter(row => row.orders.length).map(row => el("p", { class: "wp-id" }, `${row.title} · ${row.orders.map(order => `${order.reference} ${planKg(order.grams - order.packed)} unpacked ${order.day ? "for " + day(order.day) : "(no date)"}`).join(" · ")}`)),
      el("p", { class: "wp-id" }, `Calculated ${localTime.format(data.generatedAt)} · Recount stale or unknown stock before roasting.`)
    ));
    SCWholesalePacking.print(pages);
  }

  async function csvDispatch() {
    if (figureHidden() || !dispatchModule) return;
    const weighted = new Set([1, 2, 3, 4, 5, 6, 7, 9, 11, 12, 13, 14, 15]);
    const rows = [["Dispatch day", "Scenario", ...planHeaders.map((column, index) => weighted.has(index) ? column + " (kg)" : column), "250 g bags to pack", "500 g bags to pack", "1 kg bags to pack", "Other bags to pack", "Orders"]];
    for (const value of plan().days) {
      if (!value.rows.length) rows.push([value.day, dispatchModule.dispatchScenarios[scenario.kind], ...Array(rows[0].length - 2).fill("")]);
      for (const row of value.rows) rows.push([value.day, dispatchModule.dispatchScenarios[scenario.kind], ...planCells(row), row.bags.quarter || 0,
        row.bags.half || 0, row.bags.kilo || 0, row.bags.other || 0, row.orders.map(order => order.reference).join(" ")]);
    }
    await saveCsv(rows, `strangers-dispatch-roast-plan-${data.today}.csv`);
  }

  /* ---------- roast plan ---------- */
  function roastRow(r) {
    const have = Math.max(0, Number(stock[r.key]) || 0) * 1000, need = Math.max(0, r.neededGrams - have), y = data.roast.yieldKg * 1000;
    const batches = Math.ceil(need / y - 1e-9);
    return { ...r, have, need, batches, green: batches * data.roast.batchKg, roasted: batches * data.roast.yieldKg };
  }
  // Espresso used in the demand shops' drinks (19 g a drink, last 4 weeks' average; src/shopSales.ts shopEspresso):
  // one line of its own, not any one coffee, because the espresso coffee changes so often (the owner's choice).
  function espressoRow() {
    const e = !data.customer && data.roast.espresso;
    if (!e?.gramsPerWeek) return null;
    return { key: "shop-espresso", espresso: true, title: `Espresso for ${e.shops.join(" and ")} drinks (about)`, openGrams: 0, forecastGrams: e.gramsPerWeek, additionalForecastGrams: e.gramsPerWeek, neededGrams: e.gramsPerWeek };
  }
  const roastRows = () => [...data.roast.rows, espressoRow()].filter(Boolean).map(roastRow);
  function roast() {
    const rows = roastRows(), totalBatches = rows.reduce((t, r) => t + r.batches, 0), green = rows.reduce((t, r) => t + r.green, 0);
    return html`<section class="ins-section glass ins-roast" aria-labelledby="insRoastWeekly"><header class="ins-head"><h3 id="insRoastWeekly">${data.customer ? `${data.customer.name}'s share of the roast` : "Roast plan"} · week of ${longDay(data.roast.week)}</h3>
      <div class="row"><button class="btn sm soft" type="button" data-act="wh-ins-batch">${svg("pen")}${data.roast.batchKg} kg batches → ${data.roast.yieldKg} kg</button><button class="btn sm soft" type="button" data-act="wh-ins-print-week" ${rows.length ? "" : raw("disabled")}>${svg("doc")}Print</button></div></header>
      <p class="hint">Unpacked orders due by next week, including backlog, plus forecast demand not already booked for next week. Later scheduled deliveries are excluded. Add roasted coffee already in stock to take it off.</p>
      ${rows.length ? html`<div class="ins-table-wrap"><table class="ins-table" id="insRoastTable"><thead><tr><th scope="col">Coffee</th><th scope="col" class="num">Ordered, not packed</th><th scope="col" class="num">Additional expected</th><th scope="col" class="num">Total demand</th><th scope="col" class="num">In stock (kg)</th><th scope="col" class="num">Batches</th><th scope="col" class="num">Green coffee</th></tr></thead>
        <tbody>${rows.map((r) => html`<tr data-roast="${r.key}" class="${roastExpanded.has(r.key) ? "ins-roast-expanded" : ""}"><th scope="row">${r.espresso ? "" : swatch(r.key, r.title)}${r.title}${r.espresso ? html`<small class="hint">${data.roast.espresso.gramsPerDrink} g a drink, the last 4 weeks' average from the tills. Roast it as whichever coffee is on espresso.</small>` : html`<button class="link ins-roast-toggle" type="button" data-act="wh-ins-roast-details" data-id="${r.key}" aria-label="Calculation for ${r.title}" aria-expanded="${roastExpanded.has(r.key)}">Calculation ${svg("chev")}</button>`}</th><td class="num" data-label="Ordered, not packed">${kg(r.openGrams)}</td><td class="num" data-label="Additional expected">${kg(r.additionalForecastGrams ?? r.forecastGrams)}</td>
          <td class="num" data-label="Total demand">${kg(r.neededGrams)}</td><td class="num" data-label="Roasted stock"><input class="ins-stock" type="number" inputmode="decimal" min="0" step="0.5" value="${stock[r.key] || ""}" placeholder="0" data-ins-stock="${r.key}" aria-label="Roasted ${r.title} in stock, kg"></td>
          <td class="num" data-label="Batches"><b data-batches>${r.batches}</b></td><td class="num" data-label="Green coffee" data-green>${r.green} kg</td></tr>`)}</tbody>
        <tfoot><tr><th scope="row">Total</th><td class="num">${kg(rows.reduce((t, r) => t + r.openGrams, 0))}</td><td class="num">${kg(rows.reduce((t, r) => t + (r.additionalForecastGrams ?? r.forecastGrams), 0))}</td><td class="num">${kg(rows.reduce((t, r) => t + r.neededGrams, 0))}</td><td></td><td class="num"><b id="insBatches">${totalBatches}</b></td><td class="num" id="insGreen">${green} kg</td></tr></tfoot></table></div>`
        : html`<p class="hint">Nothing ordered or expected next week yet.</p>`}</section>`;
  }
  function updateRoast(key, value) {
    stock[key] = value;
    const rows = roastRows(), r = rows.find((x) => x.key === key), tr = document.querySelector(`[data-roast="${CSS.escape(key)}"]`);
    if (tr && r) { tr.querySelector("[data-batches]").textContent = String(r.batches); tr.querySelector("[data-green]").textContent = `${r.green} kg`; }
    const b = $("#insBatches"), g = $("#insGreen");
    if (b) b.textContent = String(rows.reduce((t, x) => t + x.batches, 0));
    if (g) g.textContent = `${rows.reduce((t, x) => t + x.green, 0)} kg`;
  }
  document.addEventListener("input", (e) => { const t = e.target; if (t?.dataset?.insStock !== undefined && data) updateRoast(t.dataset.insStock, t.value); });
  function printRoast() {
    if (figureHidden()) return;
    const { el } = SC, rows = roastRows();
    const page = el("article", { class: "wp-page" },
      el("header", { class: "wp-head" }, el("div", {}, el("p", { class: "wp-kicker" }, "Strangers Coffee · Roast plan"), el("h2", {}, `Week of ${longDay(data.roast.week)}`), el("p", { class: "wp-id" }, `${data.roast.batchKg} kg batches, about ${data.roast.yieldKg} kg roasted each`)),
        el("div", { class: "wp-when" }, el("span", {}, "Printed"), el("b", {}, new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(new Date())))),
      el("table", { class: "wp-table" },
        el("thead", {}, el("tr", {}, ...["Coffee", "Ordered, not packed", "Additional expected", "Total demand", "In stock", "Batches", "Green coffee", "Done"].map((h) => el("th", { scope: "col" }, h)))),
        el("tbody", {}, ...rows.map((r) => el("tr", {}, el("th", { scope: "row" }, r.title), el("td", {}, kg(r.openGrams)), el("td", {}, kg(r.additionalForecastGrams)), el("td", {}, kg(r.neededGrams)), el("td", {}, r.have ? kg(r.have) : "–"), el("td", {}, el("b", {}, String(r.batches))), el("td", {}, `${r.green} kg`), el("td", { class: "wp-tick" }, el("span", { class: "wp-box" }))))),
        el("tfoot", {}, el("tr", {}, el("th", { scope: "row" }, "Total"), el("td"), el("td"), el("td"), el("td"), el("td", {}, el("b", {}, String(rows.reduce((t, r) => t + r.batches, 0)))), el("td", {}, `${rows.reduce((t, r) => t + r.green, 0)} kg`), el("td")))));
    SCWholesalePacking.print([page]);
  }

  /* ---------- by coffee and by customer ---------- */
  // A change beside the period it's compared with: arrow and words, never colour alone.
  const changeCell = (now, before) => { const c = before ? Math.round(((now - before) / before) * 100) : null; return html`<td class="num ins-change ${c > 0 ? "up" : c < 0 ? "down" : ""}" data-label="Change">${c === null ? (now ? "new" : "–") : `${c > 0 ? "▲ " : c < 0 ? "▼ " : ""}${Math.abs(c)}%`}</td>`; };
  // Tables on Sales reports: headings that sort, a sort list for phones, and a search once the list is long.
  const SORTS = { coffee: [["pence", "Sales"], ["grams", "Weight"], ["name", "Name"], ["change", "Change"]],
    customer: [["pence", "Sales"], ["grams", "Weight"], ["name", "Name"], ["change", "Change"], ["last", "Last order"]] };
  const sortNow = (list) => SORTS[list].some(([v]) => v === salesSort) ? salesSort : "pence";
  const sortHead = (id, label, list, num = true) => html`<th scope="col" class="${num ? "num" : ""}" aria-sort="${sortNow(list) === id ? (id === "name" ? "ascending" : "descending") : "none"}"><button class="ins-sort" type="button" data-act="wh-ins-sort" data-id="${id}">${label}<span aria-hidden="true">${sortNow(list) === id ? (id === "name" ? " ↑" : " ↓") : ""}</span></button></th>`;
  const rate = (r) => r.before ? (r.pence - r.before) / Math.abs(r.before) : r.pence ? Infinity : -Infinity;
  const sorted = (rows, list) => { const by = sortNow(list); return rows.sort((a, b) => (by === "name" ? 0 : by === "last" ? (b.last || "").localeCompare(a.last || "") : by === "change" ? (rate(b) > rate(a) ? 1 : rate(b) < rate(a) ? -1 : 0) : b[by] - a[by]) || a.name.localeCompare(b.name)); };
  const listTools = (list, count, what) => html`<div class="ins-list-tools">${count > 8 ? html`<label class="search">${svg("search")}<input id="insListSearch" type="search" autocomplete="off" aria-label="Search ${what}" placeholder="Search ${what}" value="${salesSearch}"></label>` : ""}
    <label class="ins-pickone"><span>Sort by</span><select id="insSort">${SORTS[list].map(([v, l]) => html`<option value="${v}" ${sortNow(list) === v ? raw("selected") : ""}>${l}</option>`)}</select></label></div>`;
  const plain = (text) => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  // Search hides rows already on the page, so typing never waits for anything.
  function filterList() {
    const words = plain(salesSearch).trim().split(/\s+/), rows = [...document.querySelectorAll(".ins-results [data-find]")];
    let shown = 0;
    for (const row of rows) { row.hidden = !words.every(w => row.dataset.find.includes(w)); if (!row.hidden) shown++; }
    const none = $("#insNoMatch"); if (none) { none.hidden = !rows.length || shown > 0; }
  }
  const noMatch = html`<p class="hint" id="insNoMatch" role="status" hidden>Nothing matches that search. Clear it to see everything.</p>`;
  function byCoffee(report) {
    const { now, before, comparable } = report, drinks = drinksIn(report);
    // The drinks coffee under the total: a weight only, as it has no wholesale price or bags.
    const about = (name, grams) => html`<tr class="ins-about"><th scope="row">${name} (about)</th><td class="num ins-wide"></td><td class="num" data-label="Weight">${aboutKg(grams)}</td><td class="ins-wide"></td><td class="ins-wide"></td><td class="ins-wide"></td>${showShare ? html`<td class="ins-wide"></td>` : ""}<td class="ins-wide"></td>${comparable ? html`<td class="ins-wide"></td>` : ""}</tr>`;
    const cur = coffeeTotals(now), prev = coffeeTotals(before), total = sum(now, "grams");
    const showShare = total > 0 && [...cur.values()].every(([grams]) => grams >= 0);
    const rows = sorted([...cur.entries()].map(([k, v]) => ({ k, v, name: titleOf(k), pence: v[1], grams: v[0], before: prev.get(k)?.[1] || 0 })), "coffee");
    return html`<section class="ins-section glass" aria-labelledby="insCoffee"><header class="ins-head"><h3 id="insCoffee">${data.customer ? "What they bought" : "Sales by coffee"}</h3></header>
      ${rows.length ? html`${listTools("coffee", rows.length, "coffees")}<div class="ins-table-wrap" tabindex="0" role="region" aria-label="Sales by coffee"><table class="ins-table ins-cards"><thead><tr>${sortHead("name", "Coffee", "coffee", false)}${sortHead("pence", "Sales", "coffee")}${sortHead("grams", "Weight", "coffee")}<th scope="col" class="num">250 g bags</th><th scope="col" class="num">500 g bags</th><th scope="col" class="num">1 kg bags</th>${showShare ? html`<th scope="col" class="num">Share of kg</th>` : ""}<th scope="col" class="ins-trend-h">Last 12 weeks</th>${comparable ? sortHead("change", "Change", "coffee") : ""}</tr></thead>
        <tbody>${rows.map(({ k, v, name, pence, before }) => html`<tr data-find="${plain(name)}"><th scope="row"><button class="link ins-cust-link" type="button" data-act="wh-ins-sales-coffee" data-id="${k}">${swatch(k, name)}<span>${name}</span></button></th><td class="num" data-label="Sales">${money(pence)}</td><td class="num" data-label="Weight">${kg(v[0])}</td><td class="num ins-wide" data-label="250 g bags">${n(v[2])}</td><td class="num ins-wide" data-label="500 g bags">${n(v[4])}</td><td class="num ins-wide" data-label="1 kg bags">${n(v[3])}</td>
            ${showShare ? html`<td class="num ins-wide" data-label="Share of kg"><span class="ins-share"><span style="width:${(v[0] / total) * 100}%;--w-coffee:${fillOf(k, name)}"></span></span>${Math.round((v[0] / total) * 100)}%</td>` : ""}<td class="ins-trend ins-wide">${spark(k, 12)}</td>${comparable ? changeCell(pence, before) : ""}</tr>`)}</tbody>
        <tfoot><tr><th scope="row">All coffee</th><td class="num" data-label="Sales">${money(sum(now, "pence"))}</td><td class="num" data-label="Weight">${kg(total)}</td><td class="num ins-wide">${n(sum(now, "quarter"))}</td><td class="num ins-wide">${n(sum(now, "half"))}</td><td class="num ins-wide">${n(sum(now, "kilo"))}</td>${showShare ? html`<td class="ins-wide"></td>` : ""}<td class="ins-wide"></td>${comparable ? changeCell(sum(now, "pence"), sum(before, "pence")) : ""}</tr>${drinks ? html`${about(drinks.name, drinks.grams)}${about("All coffee and drinks", total + drinks.grams)}` : ""}</tfoot></table></div>${noMatch}`
        : html`<p class="hint">No coffee sold in these dates. Choose other dates above${data.customer ? ", or show all customers" : ""}.</p>`}</section>`;
  }
  // One coffee on its own: the same report with only that coffee's bags.
  function oneCoffee(report) {
    const only = (rows) => rows.map((w) => { const v = w.byCoffee[salesCoffee] || [0, 0, 0, 0, 0]; return { ...w, grams: v[0], pence: v[1], quarter: v[2], kilo: v[3], half: v[4], byCoffee: w.byCoffee[salesCoffee] ? { [salesCoffee]: v } : {} }; });
    const one = { ...report, now: only(report.now), before: only(report.before) }, { now, before, comparable } = one, title = titleOf(salesCoffee);
    const tile = (label, value, sub) => html`<div class="stat glass"><span class="k">${label}</span><span class="v">${value}</span>${sub}</div>`;
    return html`<div class="ins-one"><button class="btn soft sm" type="button" data-act="wh-ins-sales-back">${svg("chev")}All coffees</button><h3 id="insSalesTitle" tabindex="-1">${swatch(salesCoffee, title)}${title}</h3></div>
      <div class="stats ins-tiles" role="group" aria-label="${title} in these dates">${tile("Sales", money(sum(now, "pence")), change(sum(now, "pence"), sum(before, "pence"), comparable))}
        ${tile("Coffee", kg(sum(now, "grams")), change(sum(now, "grams"), sum(before, "grams"), comparable))}
        ${tile("250 g bags", n(sum(now, "quarter")), html`<span class="s">${n(sum(now, "half"))} × 500 g</span>`)}${tile("1 kg bags", n(sum(now, "kilo")), html`<span class="s">in these dates</span>`)}</div>
      ${overTime(one)}`;
  }
  const STATUS = { due: ["Due now", "warn"], overdue: ["Overdue", "bad"], quiet: ["Gone quiet", "bad"], ok: ["On track", "ok"], new: ["New", ""], "no-orders": ["No orders", ""] };
  function customers(report) {
    const { from, to, bFrom, bTo } = spans(report), all = period === "all";
    const within = (c, a, b) => { let p = 0, g = 0, o = 0; if (a && b) for (const [d, pence, grams, orders] of c.days) if (d >= a && d <= b) { p += pence; g += grams; o += orders; } return [p, g, o]; };
    const list = data.customers.map((c) => { const [pence, grams, orders] = all ? [c.pence, c.grams, c.orders] : within(c, from, to); return { c, name: c.name, last: c.last, pence, grams, orders, before: report.comparable ? within(c, bFrom, bTo)[0] : 0 }; });
    const rows = sorted(list.filter((r) => r.pence || r.grams || r.orders), "customer"), away = list.filter((r) => !(r.pence || r.grams || r.orders) && r.before > 0).sort((a, b) => b.before - a.before);
    const total = (k) => rows.reduce((t, r) => t + r[k], 0);
    return html`<section class="ins-section glass" aria-labelledby="insCust"><header class="ins-head"><h3 id="insCust">Sales by customer</h3><span class="hint">${n(rows.length)} ${rows.length === 1 ? "customer" : "customers"}</span></header>
      <p class="hint">Sales are for your dates. Status is as of today, from each customer's usual gap between orders. "Gone quiet" means well past their usual order.</p>
      ${rows.length ? html`${listTools("customer", rows.length, "customers")}<div class="ins-table-wrap" tabindex="0" role="region" aria-label="Sales by customer"><table class="ins-table ins-cards ins-cards-2"><thead><tr>${sortHead("name", "Customer", "customer", false)}${sortHead("pence", "Sales", "customer")}${sortHead("grams", "Weight", "customer")}<th scope="col" class="num">Orders</th>${report.comparable ? sortHead("change", "Change", "customer") : ""}${sortHead("last", "Last order", "customer", false)}<th scope="col" class="ins-roomy">Usually orders</th><th scope="col">Status</th></tr></thead>
        <tbody>${rows.map(({ c, pence, grams, orders, before }) => html`<tr data-find="${plain(c.name)}"><th scope="row"><button class="link ins-cust-link" type="button" data-act="wh-ins-customer" data-id="${c.key}">${c.name}</button><small>${c.top.join(", ")}</small></th><td class="num" data-label="Sales">${money(pence)}</td><td class="num" data-label="Weight">${kg(grams)}</td><td class="num ins-wide" data-label="Orders">${n(orders)}</td>${report.comparable ? changeCell(pence, before) : ""}<td class="ins-wide" data-label="Last order">${longDay(c.last)}</td><td class="ins-wide ins-roomy" data-label="Usually orders">${c.usualDays ? `every ${c.usualDays} days` : "–"}${c.nextDue ? html`<small>next ${day(c.nextDue)}</small>` : ""}</td><td data-label="Status"><span class="pill ${STATUS[c.status][1]}">${STATUS[c.status][0]}</span></td></tr>`)}</tbody>
        <tfoot><tr><th scope="row">All customers</th><td class="num" data-label="Sales">${money(total("pence"))}</td><td class="num" data-label="Weight">${kg(total("grams"))}</td><td class="num ins-wide">${n(total("orders"))}</td>${report.comparable ? changeCell(total("pence"), sum(report.before, "pence")) : ""}<td class="ins-wide"></td><td class="ins-wide ins-roomy"></td><td></td></tr></tfoot></table></div>${noMatch}`
        : html`<p class="hint">No customers bought coffee in these dates. Choose other dates above.</p>`}
      ${away.length ? html`<details class="ins-source-details"><summary>${n(away.length)} bought ${words().before} but not ${words().now}</summary><ul class="ins-evidence-list ins-private-value">${away.map(({ c, before }) => html`<li><span><button class="link ins-cust-link" type="button" data-act="wh-ins-customer" data-id="${c.key}">${c.name}</button><small>Last order ${longDay(c.last)}</small></span><strong>${money(before)}</strong></li>`)}</ul></details>` : ""}</section>`;
  }

  /* ---------- one customer ---------- */
  function customerCard(c) {
    return html`<section class="ins-section glass ins-customer" aria-labelledby="insCustTitle"><header class="ins-head"><div><p class="ins-move-k">Customer</p><h3 id="insCustTitle">${privateName(c.name)}</h3></div><span class="pill ${STATUS[c.status][1]}">${STATUS[c.status][0]}</span></header>
      <div class="kvs ins-cust-kvs"><div class="kv"><span>Last order</span><span>${longDay(c.last)}</span></div><div class="kv"><span>Usually orders</span><span>${c.usualDays ? `every ${c.usualDays} days` : "Not enough orders yet"}</span></div>${c.nextDue ? html`<div class="kv"><span>Next order due</span><span>${longDay(c.nextDue)}</span></div>` : ""}<div class="kv"><span>Orders</span><span>${n(c.orders)}${c.first ? ` since ${longDay(c.first)}` : ""}</span></div><div class="kv"><span>All time</span><span>${money(c.pence)} · ${kg(c.grams, 0)}</span></div></div>
      ${c.top.length ? html`<p class="hint">Usually orders ${c.top.join(", ")}.</p>` : ""}</section>`;
  }
  // Search the customer list from site orders and QuickBooks history.
  function openPicker() {
    // The full list is already loaded. Search every customer before limiting
    // the rendered page, and disambiguate names across the entire list.
    const matchText = text => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
    const names = new Map();
    const all = data.customers.map(c => {
      const name = matchText(c.name);
      names.set(name, (names.get(name) || 0) + 1);
      return { c, name };
    });
    const pageSize = 50;
    let matches = all, shown = 0;
    openSheet(html`<div class="w-sheet ins-picker ins-customer-picker"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Choose a customer</h2><p class="hint">See one customer's sales, coffees and forecast.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      ${privateReportNote()}
      <label class="search">${svg("search")}<input id="insCustSearch" aria-label="Search customers" type="search" autocomplete="off" placeholder="Business name" aria-controls="insPickList"></label>
      <div class="ins-pick-summary"><span id="insPickCount" class="hint ins-private-value" role="status"></span>
        ${customer ? html`<button class="btn soft sm" type="button" data-sheet="pick" data-id="">Show all customers</button>` : ""}</div>
      <div class="group ins-pick-list" id="insPickList"></div></div>`, async (action, element) => {
      if (action === "more-customers") { render(shown); return; }
      if (action === "clear-customers") { input.value = ""; search(); input.focus(); return; }
      if (action !== "pick") return;
      closeSheet(); await choose(element.dataset.id || null);
    });
    const input = $("#insCustSearch"), list = $("#insPickList"), count = $("#insPickCount");
    function render(offset) {
      shown = Math.min(offset + pageSize, matches.length);
      count.textContent = shown === matches.length ? `${n(shown)} ${shown === 1 ? "customer" : "customers"}` : `${n(shown)} of ${n(matches.length)} customers`;
      const page = html`${matches.slice(offset, shown).map(({ c, name }) => html`<button class="item ins-pick-row" type="button" data-sheet="pick" data-id="${c.key}" aria-current="${c.key === customer}">
        <span class="tx"><b>${privateName(c.name)}</b>
          ${names.get(name) > 1 ? html`<span class="ins-private-value">${c.key.startsWith("account:") ? "Account ending " + c.key.slice(-8) : c.key.startsWith("site-order:") ? "Order ending " + c.key.slice(-8) : "Imported history"}</span>` : ""}
          <span class="ins-private-value">${kg(c.recentGrams, 0)} in the last 3 months${c.last ? ` · last order ${longDay(c.last)}` : ""}</span></span>
        <span class="pill ins-private-value ${STATUS[c.status][1]}">${STATUS[c.status][0]}</span></button>`)}
        ${shown < matches.length ? html`<button class="btn soft" type="button" data-sheet="more-customers">Show more customers</button>` : ""}
        ${!shown ? html`<div class="ins-no-matches"><p class="hint">${all.length ? "No matching customers." : "No customers yet."}</p>
          ${all.length ? html`<button class="btn soft sm" type="button" data-sheet="clear-customers">Clear search</button>` : ""}</div>` : ""}`;
      if (!offset) { put(list, page); list.scrollTop = 0; return; }
      const next = document.createElement("div");
      put(next, page);
      list.lastElementChild.replaceWith(...next.children);
      list.children[offset].focus();
    }
    function search() {
      const words = matchText(input.value).trim().split(/\s+/);
      matches = all.filter(({ name }) => words.every(word => name.includes(word)));
      render(0);
    }
    input.addEventListener("input", search);
    input.addEventListener("keydown", event => {
      if (event.key !== "ArrowDown" || event.isComposing) return;
      event.preventDefault();
      list.querySelector("button")?.focus();
    });
    render(0);
    input.focus();
  }
  async function choose(key) {
    const next = key || null;
    if (customer === next) return;
    customer = next;
    // Choosing a customer keeps the view and dates: the whole report becomes theirs.
    if (workspace === "sales") { salesCoffee = ""; salesSearch = ""; if (next && salesSelection === "customer") return updateSales({ focus: "#insCustTitle", top: true }); }
    await showSelection({ scroll: true });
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

  // The dates a report covers and is compared with, weekly periods included.
  function spans(cut) {
    const from = cut.from || cut.now[0]?.week || data.today, to = cut.to || data.today;
    if (!cut.comparable) return { from, to };
    return { from, to, bFrom: cut.bFrom || cut.before[0]?.week, bTo: cut.bTo || addDay(from, -1) };
  }
  const range = (a, b) => a === b ? longDay(a) : `${longDay(a)} – ${longDay(b)}`;

  function retailView(extras) {
    const r = extras.retail;
    if (!r || r.error) return html`<section class="ins-section glass"><h3>Retail sales couldn't load</h3><p role="alert">${r?.error || "Check your connection."}</p><div><button class="btn soft" type="button" data-act="wh-ins-refresh">Try again</button></div></section>`;
    if (!r.shops.length) return html`<section class="ins-section glass"><h3>No shop sales yet</h3><p class="hint">Sales appear here once Zettle has been read and its coffees are matched.</p><div><a class="btn soft" href="#wholesale/insights/shops">Open Shop sales</a></div></section>`;
    const was = extras.retailBefore, known = !!was && was.total.pence > 0;
    const tile = (label, value, sub) => html`<div class="stat glass"><span class="k">${label}</span><span class="v">${value}</span>${sub}</div>`;
    const before = (shop) => was?.shops.find((s) => s.uuid === shop.uuid)?.pence || 0;
    return html`<div class="stats ins-tiles ins-tiles-3" role="group" aria-label="Retail in these dates">${tile("Till sales", money(r.total.pence), change(r.total.pence, was?.total.pence, known))}
        ${tile("Coffee", kg(r.total.grams, 0), change(r.total.grams, was?.total.grams, known))}${tile("Bags", n(r.total.bags), change(r.total.bags, was?.total.bags, known))}</div>
      <section class="ins-section glass" aria-labelledby="insRetail"><header class="ins-head"><h3 id="insRetail">Shop by shop</h3><a class="btn sm soft" href="#wholesale/insights/shops">Shop sales</a></header>
        <div class="ins-table-wrap" tabindex="0" role="region" aria-label="Retail by shop"><table class="ins-table ins-cards"><thead><tr><th scope="col">Shop</th><th scope="col" class="num">Till sales</th><th scope="col" class="num">Weight</th><th scope="col" class="num">Bags</th>${known ? html`<th scope="col" class="num">Change</th>` : ""}</tr></thead>
        <tbody>${r.shops.map((s) => html`<tr><th scope="row">${s.name}</th><td class="num" data-label="Till sales">${money(s.pence)}</td><td class="num" data-label="Weight">${kg(s.grams)}</td><td class="num" data-label="Bags">${n(s.bags)}</td>${known ? changeCell(s.pence, before(s)) : ""}</tr>`)}</tbody></table></div></section>
      ${r.shops.filter((s) => s.coffees.length).map((shop) => html`<section class="ins-section glass"><header class="ins-head"><h3>${shop.name}</h3><span class="hint">${n(shop.coffees.length)} ${shop.coffees.length === 1 ? "coffee" : "coffees"}</span></header>
        <div class="ins-table-wrap" tabindex="0" role="region" aria-label="${shop.name}: retail sales"><table class="ins-table ins-cards">
          <thead><tr><th scope="col">Coffee</th><th scope="col" class="num">Till sales</th><th scope="col" class="num">Weight</th><th scope="col" class="num">Bags</th></tr></thead>
          <tbody>${shop.coffees.map((c) => html`<tr><th scope="row">${c.title}</th><td class="num" data-label="Till sales">${money(c.pence)}</td><td class="num" data-label="Weight">${kg(c.grams)}</td><td class="num" data-label="Bags">${n(c.bags)}</td></tr>`)}</tbody></table></div></section>`)}`;
  }

  /* ---------- Sales reports: one bar for the view and dates that stays in reach, the report under it ---------- */
  // Read once per view and period while the page is open; the report itself is cached by load().
  const retailCache = new Map();
  async function retailFor(read, from, to) {
    const key = from + to, hit = retailCache.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.data;
    const result = await read(`${root}/shops/retail?from=${from}&to=${to}`);
    retailCache.set(key, { at: Date.now(), data: result });
    return result;
  }
  async function salesExtras(read, cut) {
    const out = {};
    extraError = "";
    if (salesSelection === "retail") {
      const { from, to, bFrom, bTo } = spans({ ...cut, comparable: cut.comparable || !!cut.bFrom });
      const [now, before] = await Promise.allSettled([retailFor(read, from, to), bFrom ? retailFor(read, bFrom, bTo) : null]);
      out.retail = now.status === "fulfilled" ? now.value : { error: now.reason?.message || "Couldn't load the shop sales." };
      out.retailBefore = before.status === "fulfilled" ? before.value : null;
    }
    if (salesSelection === "drivers") try {
      const [module, response] = await Promise.all([import("/shared/sales-bridge.js"), read(root + "/sales-explained")]);
      salesModule = module; salesDrivers = response;
    } catch (error) { salesDrivers = null; extraError = error.message; }
    return out;
  }
  const options = (list, chosen) => list.map(([v, l]) => html`<option value="${v}" ${v === chosen ? raw("selected") : ""}>${l}</option>`);
  // What the figures are, in words: wholesale or retail, whose sales, and the dates.
  function scopeLine(cut) {
    const { from, to, bFrom, bTo } = spans(cut), own = data.ownShops || [];
    const kind = salesSelection === "retail" ? "Retail" : "Wholesale";
    const what = salesSelection === "retail" ? "Bagged coffee sold in the shops, at till prices."
      : salesSelection === "drivers" ? "Choose whose sales with the filters below."
      : data.customer ? html`${privateName(data.customer.name)} only.` : includeShops ? "Billed customers, plus our own shops at wholesale prices as if billed." : "Billed customers only.";
    const dates = salesSelection === "drivers" ? "The last 4 full weeks against the 4 before. Your dates aren't used here."
      : `${range(from, to)}${cut.comparable ? `, compared with ${range(bFrom, bTo)}` : ""}`;
    return html`<p><span class="pill ${salesSelection === "retail" ? "warn" : "ok"}">${kind}</span> <b>${dates}</b></p>
      <p class="hint">${what}${kind === "Wholesale" && !data.customer && !includeShops && salesSelection !== "drivers" ? ` Left out: ${own.length ? own.join(", ") + " and " : ""}the Roastery shop.` : ""}${salesSelection === "retail" ? " Not included in the wholesale figures." : ""}</p>`;
  }
  function salesFiltersRow() {
    const wholesale = salesSelection !== "retail", first = data.daily?.[0]?.week || data.today, chosen = custom || { from: addDay(data.today, -29), to: data.today };
    if (salesSelection === "drivers") return "";
    return html`${period === "custom" ? html`<form class="ins-custom" data-ins-custom><label>From<input type="date" name="from" min="${first}" max="${data.today}" value="${chosen.from}" required></label>
        <label>To<input type="date" name="to" min="${first}" max="${data.today}" value="${chosen.to}" required></label><button class="btn" type="button" data-act="wh-ins-custom">Show dates</button><p class="hint">Daily sales go back to ${longDay(first)}.</p></form>` : ""}
      ${period !== "all" ? html`<label class="ins-pickone"><span>Compare with</span><select id="insCompare">${options(COMPARES, compare)}</select></label>` : ""}
      ${wholesale ? html`<label class="ins-pickone"><span>Whose sales</span><select id="insWhose">${options([["billed", "Billed only"], ["all", "With our shops"]], includeShops ? "all" : "billed")}</select></label>
      <div class="ins-pickone"><span aria-hidden="true">Customer</span><div class="row"><button class="btn soft ins-pick ${data.customer ? "on" : ""}" type="button" data-act="wh-ins-pick" aria-haspopup="dialog">${svg("search")}${data.customer ? privateName(data.customer.name) : "All customers"}</button>
        ${data.customer ? html`<button class="btn soft" type="button" data-act="wh-ins-customer" data-id="" aria-label="Show all customers">${svg("x")}</button>` : ""}</div></div>` : ""}
      ${data.weekly.length ? html`<button class="btn soft ins-csv" type="button" data-act="wh-ins-csv" title="Every week by coffee, and the forecast">${svg("dl")}Download CSV</button>` : ""}`;
  }
  function salesResults(cut, empty, extras) {
    if (salesSelection === "retail") return retailView(extras);
    if (salesSelection === "drivers") return salesDriversView();
    if (empty) return html`<section class="ins-section glass"><h3>No sales to show yet</h3><p class="hint">Sales appear here from the first trade order. To see earlier sales, import your QuickBooks history below.</p></section>`;
    return html`${ownShopsNote(cut)}${salesBody(cut)}`;
  }
  function salesBody(cut) {
    if (salesSelection === "coffee") return salesCoffee ? oneCoffee(cut) : byCoffee(cut);
    if (salesSelection === "customer") return data.customer ? html`${customerCard(data.customer)}${tiles(cut)}${overTime(cut)}${byCoffee(cut)}` : customers(cut);
    return html`${tiles(cut)}${overTime(cut)}${movers(cut)}`;
  }
  function salesPage(cut, empty, extras, sourceText, s) {
    remember();
    const fixed = salesSelection === "drivers";
    return html`<div class="ins-workspace ins-finance ins-sales">${privateReportNote()}
      <div class="ins-viewbar" role="group" aria-label="View and dates">
        <div class="ins-views" role="group" aria-label="View">${VIEWS.map(([id, label]) => html`<button type="button" data-act="wh-ins-sales-view" data-id="${id}" aria-pressed="${String(salesSelection === id)}">${label}</button>`)}</div>
        <label class="ins-pickone ins-view-pick"><span>View</span><select id="insView">${options(VIEWS, salesSelection)}</select></label>
        <label class="ins-pickone"><span>Dates</span><select id="insPeriod" ${fixed ? raw("disabled") : ""}>${options(PERIODS, period)}</select></label></div>
      <div class="ins-choices">${salesFiltersRow()}</div>
      <div class="ins-scope"><div class="ins-scope-text" role="status">${scopeLine(cut)}</div></div>
      <div class="ins-results">${salesResults(cut, empty, extras)}</div>
      <section class="ins-section glass ins-data" aria-labelledby="insData"><h3 id="insData">Where these figures come from</h3><p class="hint ins-private-value">${sourceText}</p>
        ${s.unreviewedProducts ? html`<div class="ins-note group"><p><b><span class="ins-private-value">${s.unreviewedProducts} QuickBooks ${s.unreviewedProducts === 1 ? "product needs" : "products need"} checking.</span><span class="ins-private-mask">QuickBooks products need checking.</span></b> Check the coffee and bag size mappings for the imported history.</p><button class="btn sm soft" type="button" data-act="wh-ins-products">Check products</button></div>` : ""}
        <div class="row ins-actions"><button class="btn soft" type="button" data-act="wh-ins-import">${svg("plus")}Import QuickBooks history</button>${s.historyRows ? html`<button class="btn soft" type="button" data-act="wh-ins-products">QuickBooks products${s.unreviewedProducts ? html` <span class="badge ins-private-value">${s.unreviewedProducts}</span>` : ""}</button>` : ""}
          <a class="btn soft" href="#wholesale/insights/forecast">Forecast</a><a class="btn soft" href="#wholesale/insights/roast">Roast plan</a><a class="btn soft" href="#wholesale/insights/shops">Shop sales</a></div></section></div>`;
  }
  // Changing the view, dates or a filter redraws only the report under the bar: the bar, its focus and the page's place
  // stay as they are. A new view read from further down starts at its top, just under the bar.
  async function updateSales({ focus, top = false } = {}) {
    const current = ++selection, page = $(".ins-sales"), results = page?.querySelector(".ins-results");
    if (!results) return;
    remember();
    const bar = page.querySelector(".ins-viewbar"), fixed = salesSelection === "drivers";
    const active = document.activeElement?.id;
    for (const button of bar.querySelectorAll("[data-act=wh-ins-sales-view]")) button.setAttribute("aria-pressed", String(button.dataset.id === salesSelection));
    bar.querySelector("#insView").value = salesSelection;
    bar.querySelector("#insPeriod").value = period; bar.querySelector("#insPeriod").disabled = fixed;
    results.setAttribute("aria-busy", "true");
    results.style.minHeight = results.offsetHeight + "px"; // the page keeps its length until the new report is in
    const read = (path) => api("GET", path);
    try {
      if (!await load(read)) return;
      const cut = slice(), extras = await salesExtras(read, cut);
      if (current !== selection || !results.isConnected) return;
      const empty = !data.weekly.length && !data.roast.rows.length;
      put(page.querySelector(".ins-choices"), salesFiltersRow());
      put(page.querySelector(".ins-scope-text"), scopeLine(cut));
      put(results, salesResults(cut, empty, extras));
      filterList();
    } catch (error) {
      if (current !== selection || !results.isConnected) return;
      put(results, html`<section class="ins-section glass"><h3>The report couldn't load</h3><p role="alert">${error.message || "Check your connection."}</p><div><button class="btn soft" type="button" data-act="wh-ins-refresh">Try again</button></div></section>`);
    } finally {
      if (current === selection && results.isConnected) { results.removeAttribute("aria-busy"); results.style.minHeight = ""; }
    }
    if (top) {
      const under = bar.getBoundingClientRect().bottom + 8, start = page.querySelector(".ins-scope").getBoundingClientRect().top;
      if (start < under) window.scrollBy(0, start - under);
    }
    const target = focus ? $(focus) : active && document.activeElement?.id !== active ? document.getElementById(active) : null;
    target?.focus({ preventScroll: true });
    if (top) SC.reveal(results, { offset: 4 });
  }
  async function salesAct(name, id) {
    if (name === "wh-ins-sales-view" && VIEWS.some(([v]) => v === id) && (salesSelection !== id || salesCoffee)) { salesSelection = id; salesCoffee = ""; salesSearch = ""; await updateSales({ top: true }); }
    if (name === "wh-ins-sales-coffee") { salesSelection = "coffee"; salesCoffee = id; await updateSales({ top: true, focus: "#insSalesTitle" }); }
    if (name === "wh-ins-sales-back") { const was = salesCoffee; salesCoffee = ""; await updateSales({ top: true, focus: `[data-act="wh-ins-sales-coffee"][data-id="${CSS.escape(was)}"]` }); }
    if (name === "wh-ins-sort" && [...SORTS.coffee, ...SORTS.customer].some(([v]) => v === id) && salesSort !== id) { salesSort = id; await updateSales({ focus: document.activeElement?.id === "insSort" ? "#insSort" : `[data-act="wh-ins-sort"][data-id="${id}"]` }); }
    if (name === "wh-ins-period" && PERIODS.some(([v]) => v === id) && period !== id) { period = id; await updateSales(); }
    if (name === "wh-ins-compare" && COMPARES.some(([v]) => v === id) && compare !== id) {
      compare = id;
      try { localStorage.setItem("sc.admin.salesCompare", id); } catch { /* private browsing */ }
      await updateSales();
    }
    if (name === "wh-ins-custom") {
      const form = document.querySelector("[data-ins-custom]"), from = form?.elements.from.value, to = form?.elements.to.value;
      if (!validDay(from) || !validDay(to)) { toast("Choose both dates."); return; }
      if (from > to) { toast("The start date needs to be before the end date."); return; }
      if (to > data.today) { toast("Choose dates up to today."); return; }
      const first = data.daily?.[0]?.week;
      custom = { from: first && from < first ? first : from, to };
      await updateSales();
    }
    if (name === "wh-ins-sales-shops" && ["billed", "all"].includes(id) && includeShops !== (id === "all")) {
      includeShops = id === "all";
      try { localStorage.setItem("sc.admin.salesShops", id); } catch { /* private browsing */ }
      await updateSales();
    }
  }

  function orderEvidence(rows) {
    if (!rows.length) return html`<p class="hint">No source orders for this period.</p>`;
    return html`<ul class="ins-evidence-list">${rows.map(row => html`<li><span>${row.source === "site" ? orderLink(row) : row.reference}
      <small>${longDay(row.day)} · ${row.source === "site" ? "Site order" : row.source === "csv" ? "Imported CSV" : "Reviewed QuickBooks"}${row.adjustment ? " · credit or refund" : ""}</small></span>
      <strong>${kg(row.grams)}${row.pence !== undefined ? " · " + amount(row.pence) : ""}</strong></li>`)}</ul>`;
  }

  function sourceCoverage(coverage) {
    if (!coverage) return "";
    const gap = coverage.siteFrom && coverage.historyTo && Date.parse(coverage.siteFrom) - Date.parse(coverage.historyTo) > 864e5;
    return html`<details class="ins-source-details"><summary>Source coverage</summary>
      <p class="hint">Site orders from ${longDay(coverage.siteFrom)}. ${coverage.historyFrom ? `Reviewed QuickBooks from ${longDay(coverage.historyFrom)} through ${longDay(coverage.historyTo)} for this report.` : "No reviewed QuickBooks history in this report."}
      ${coverage.adjustmentThrough ? ` Reviewed credits and refunds through ${longDay(coverage.adjustmentThrough)}.` : ""}
      ${gap ? `Records between ${longDay(coverage.historyTo)} and ${longDay(coverage.siteFrom)} may be missing at changeover.` : ""}</p>
      ${coverage.unresolved ? html`<p class="hint">${n(coverage.unresolved)} QuickBooks documents include lines outside the confirmed matches. Check product, bag and account links in QuickBooks activity.</p>` : ""}
      ${coverage.csvUnassigned ? html`<p class="hint">${n(coverage.csvUnassigned)} imported CSV documents have no verified account and are excluded here. Open the classic Sales reports to review them.</p>` : ""}
      ${coverage.legacyMissingDispatch ? html`<p class="hint">${n(coverage.legacyMissingDispatch)} older dispatched orders have no timestamp and are excluded from dispatch-date sales comparisons.</p>` : ""}
      <p class="hint">Report opened ${localTime.format(coverage.generatedAt)} · <a class="link" href="#payment-hub/reconciliation?tool=quickbooks">QuickBooks activity</a></p>
    </details>`;
  }

  const followupViews = new Map([["all", "All accounts"], ["falling", "Falling volume"], ["reorder", "Due to reorder"], ["unusual", "Unusual volume"]]);
  let followupFilter = "all";
  const matchesFollowup = (row, filter) => filter === "all" || !!row[filter];
  const followupStatus = count => count ? `${n(count)} ${count === 1 ? "account" : "accounts"} · Ranked by kilograms at stake` : "No accounts in this group.";
  function filterFollowups(filter) {
    const panel = $(".ins-followups");
    if (!panel || !followupViews.has(filter) || !followups) return;
    // Filter the loaded evidence in place. Keep expanded comparisons and
    // the source order, including accounts that match several reasons.
    followupFilter = filter;
    for (const button of panel.querySelectorAll("[data-act=wh-ins-followup-filter]")) {
      button.setAttribute("aria-pressed", String(button.dataset.id === filter));
    }
    let count = 0;
    for (const row of panel.querySelectorAll(".ins-followup-row")) {
      row.hidden = !row.dataset.reasons.split(" ").includes(filter);
      if (!row.hidden) count++;
    }
    panel.querySelector(".ins-filter-status").textContent = followupStatus(count);
  }
  function followupView() {
    if (!followups) return actionUnavailable("Customer follow-ups");
    const { rows, start, end, prior, priorEnd, year, yearEnd, coverage, unresolved } = followups;
    const names = new Map();
    for (const row of rows) names.set(row.name, (names.get(row.name) || 0) + 1);
    if (!followupViews.has(followupFilter)) followupFilter = "all";
    const categories = [...followupViews].map(([key, label]) => ({
      key, label, count: rows.filter(row => matchesFollowup(row, key)).length,
    }));
    return html`<section class="ins-section glass ins-followups" aria-labelledby="insFollowups"><header class="ins-head">
      <h3 id="insFollowups">Customer follow-ups</h3><a class="btn sm soft" href="#crm/customers?source=wholesale">Open Customers</a></header>${privateReportNote()}
      <div class="ins-private-value ins-dispatch-content">
        <p class="hint">${longDay(start)} to ${longDay(end)} vs ${longDay(prior)} to ${longDay(priorEnd)}</p>
        ${rows.length ? html`<div class="ins-followup-filters" role="group" aria-label="Filter customer follow-ups">
          ${categories.map(({key, label, count}) => html`<button type="button" data-act="wh-ins-followup-filter" data-id="${key}" aria-pressed="${followupFilter === key}" aria-controls="insFollowupRows">
            <span>${label}</span><b>${n(count)}</b></button>`)}
        </div>
        <p class="hint ins-filter-status" role="status">${followupStatus(categories.find(c => c.key === followupFilter).count)}</p>
        <div class="ins-dispatch-rows" id="insFollowupRows">${rows.map(row => html`<details class="ins-dispatch-row ins-followup-row"
          data-reasons="${categories.filter(c => matchesFollowup(row, c.key)).map(c => c.key).join(" ")}" ${matchesFollowup(row, followupFilter) ? "" : raw("hidden")}>
          <summary><div><b>${row.name}</b>${names.get(row.name) > 1 ? html`<small>Account ending ${row.id.slice(-8)}</small>` : ""}<small>${row.falling ? "Falling volume" : ""}${row.falling && row.reorder ? " · " : ""}${row.reorder ? "Reorder due" : ""}
            ${row.unusual ? (row.falling || row.reorder ? " · " : "") + "Unusual volume" : ""}${row.hold || row.paused ? " · On hold or paused" : ""}</small></div>
            <div><small>Kg at stake</small><b>${kg(row.score)}</b></div><div><small>Last four weeks</small><b>${kg(row.current)}</b></div>
            <div><small>Four weeks before</small><b>${kg(row.previous)}</b></div><span class="ins-dispatch-chevron" aria-hidden="true">⌄</span></summary>
          <div class="ins-dispatch-detail">
            <p>${row.hold || row.paused || row.skipped ? "Check the pause or skipped deliveries before contacting this account." :
              row.falling && row.standing.length ? "Ask whether the regular standing quantity still suits this account." :
              row.falling ? "Check whether the change reflects a branch closure, holiday or buying change." :
              row.reorder ? "Check if the account needs its usual coffee order." : "Check whether the most recent week was a one-off."}</p>
            <a class="btn sm soft" href="#crm/customers/${encodeURIComponent("wholesale:" + row.id)}?source=wholesale&tab=history">Open customer history</a>
            <dl class="ins-facts"><div><dt>Last purchase</dt><dd>${longDay(row.last)}</dd></div>
              <div><dt>Expected reorder</dt><dd>${row.due ? longDay(row.due) : "More evidence needed"}</dd></div>
              <div><dt>Latest week vs typical</dt><dd>${kg(row.recentWeek)} vs ${kg(row.typical)}</dd></div>
              <div><dt>Comparable weeks last year</dt><dd>${row.priorYear === null ? "No linked purchases" : kg(row.priorYear)}</dd></div>
              ${row.creditPence ? html`<div><dt>Recent credits and refunds</dt><dd>${amount(row.creditPence)}</dd></div>` : ""}
              ${row.skipped ? html`<div><dt>Skipped standing deliveries</dt><dd>${n(row.skipped)}</dd></div>` : ""}</dl>
            ${row.branches.length ? html`<h5>Sales by branch</h5><ul class="ins-evidence-list">${row.branches.map(branch => html`<li><span>${branch.name}</span><strong>${kg(branch.current)} vs ${kg(branch.previous)}</strong></li>`)}</ul>` : ""}
            ${row.next.length ? html`<h5>Upcoming booked deliveries</h5><ul class="ins-evidence-list">${row.next.map(order => html`<li><span>${orderLink(order)} · ${order.day ? longDay(order.day) : "Date missing"}</span><strong>${kg(order.grams)}</strong></li>`)}</ul>` : ""}
            ${row.standing.length ? html`<h5>Standing orders to review</h5><ul class="ins-evidence-list">${row.standing.map(order => html`<li><span>${orderLink(order)} · ${order.day ? longDay(order.day) : "Date missing"}</span><strong>${kg(order.grams)}</strong></li>`)}</ul>` : ""}
            <details class="ins-source-details"><summary>Orders behind the comparison</summary>${orderEvidence(row.orders)}</details>
            ${row.saleOrders.length ? html`<details class="ins-source-details"><summary>Same period last year · ${day(year)} to ${day(yearEnd)}</summary>${orderEvidence(row.saleOrders)}</details>` : ""}
          </div></details>`)}</div>` : html`<p class="ins-dispatch-empty">No verified accounts have fallen in volume, reached their reorder date or changed unusually in this period.</p>`}
        ${unresolved.length ? html`<details class="ins-source-details"><summary>Unconfirmed orders</summary><p class="hint">Up to 50 recent orders awaiting account identification.</p>${orderEvidence(unresolved)}</details>` : ""}
        <details class="ins-source-details"><summary>How the comparison works</summary>
          <p class="hint">Accounts can appear in more than one group. We use order dates for one-off purchases, dispatch dates for fulfilled standing deliveries and transaction dates for reviewed QuickBooks history.</p></details>
        ${sourceCoverage(coverage)}
      </div></section>`;
  }

  function actionUnavailable(title) {
    return html`<section class="ins-section glass"><h3>${title}</h3><p role="status">${extraError || "The report could not load."}</p><div><button type="button" class="btn sm soft" data-act="wh-ins-refresh">Reload</button></div></section>`;
  }

  const conditionLabels = { observed: "No known supply interruption", stockout: "Stockout", paused: "Product paused" };

  function openForecastObservation(id) {
    const [week, coffee] = id.split("|");
    const saved = evidence?.weeks.find(value => value.closed && value.week === week);
    const row = saved?.rows.find(value => value.coffee === coffee);
    if (!row) return;
    const previous = row.observation;
    openSheet(html`<div class="w-sheet ins-stock-sheet"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Record dispatch outcome</h2>
      <p class="hint">${row.title} · week of ${longDay(week)}</p></div><button type="button" class="btn soft" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      <label class="field"><span class="fl">Availability during the dispatch week</span><select id="insObservationCondition">${Object.entries(conditionLabels).map(([value, label]) =>
        html`<option value="${value}" ${(previous?.condition || "observed") === value ? raw("selected") : ""}>${label}</option>`)}</select></label>
      <label class="field"><span class="fl">Extra batches after planning (optional)</span><input id="insObservationTopUp" type="number" min="0" max="1000" step="1" inputmode="numeric" value="${previous?.topUps ?? ""}"></label>
      <label class="field"><span class="fl">Usable stock left after the week in kg (optional)</span><input id="insObservationStock" type="number" min="0" max="5000" step="0.001" inputmode="decimal" value="${previous?.leftoverGrams == null ? "" : previous.leftoverGrams / 1000}"></label>
      <p class="err" id="insObservationError" role="alert" hidden></p><div class="row w-actions"><button type="button" class="btn soft" data-sheet="close">Cancel</button><button type="button" class="btn" data-sheet="save">Save outcome</button></div></div>`, async (action, button) => {
      if (action !== "save" || button.disabled) return;
      const top = $("#insObservationTopUp"), stock = $("#insObservationStock"), error = $("#insObservationError");
      if (!top.reportValidity() || !stock.reportValidity()) return;
      button.disabled = true;
      try {
        await api("PUT", root + "/forecast-evidence/observation", { week, coffee, condition: $("#insObservationCondition").value,
          topUps: top.value === "" ? null : Number(top.value), leftoverGrams: stock.value === "" ? null : Math.round(Number(stock.value) * 1000),
          ifVersion: previous?.version || 0 });
        closeSheet(); toast("Dispatch outcome saved"); await showSelection({ focus: "#insEvidence" });
      } catch (failure) { if (error.isConnected) { error.textContent = failure.message; error.hidden = false; } }
      finally { button.disabled = false; }
    });
  }

  function forecastEvidenceView() {
    if (data.customer) return "";
    if (!evidence) return actionUnavailable("Forecast decisions");
    const proposed = data.dispatch.coffees.filter(coffee => coffee.forecast && coffee.forecast.grams > 0);
    const saved = evidence.weeks.find(week => week.week === data.dispatch.nextWeek);
    const stats = evidence.stats;
    return html`<section class="ins-section glass ins-forecast-evidence" aria-labelledby="insEvidence"><header class="ins-head"><h3 id="insEvidence" tabindex="-1">Forecast decisions</h3></header>
      ${privateReportNote()}<div class="ins-private-value ins-dispatch-content">
      <p class="hint">Capture the dispatch estimate before roasting for the week of ${longDay(data.dispatch.nextWeek)}. This uses recorded site dispatches and booked quantities.</p>
      ${saved ? html`<p class="ins-note">The planning estimate for this week was saved on ${localTime.format(saved.at)}.</p>` :
        proposed.length ? html`<details class="ins-source-details"><summary>Review the estimate to save</summary><ul class="ins-evidence-list">${proposed.map(coffee => html`<li><span>${coffee.title}</span><strong>${kg(coffee.forecast.grams)} · ${kgNum(coffee.forecast.low)}–${kg(coffee.forecast.high)}</strong></li>`)}</ul></details>
          <div><button type="button" class="btn sm" data-act="wh-ins-capture">Save this dispatch forecast</button></div>` :
        html`<p class="hint">No forecast or scheduled coffee to capture yet.</p>`}
      ${stats.n ? html`<div class="ins-followup-summary">
        <div><b>${kg(stats.mae)}</b><span>Average error</span></div><div><b>${kg(Math.abs(stats.bias))}</b><span>${stats.bias > 0 ? "Average overestimate" : stats.bias < 0 ? "Average underestimate" : "Average bias"}</span></div>
        <div><b>${stats.inside} / ${stats.n}</b><span>Within estimated range</span></div></div>` :
        html`<p class="hint">Accuracy becomes available once a saved week has closed and there are eligible dispatch observations.</p>`}
      ${stats.comparison ? html`<p class="hint">On ${stats.comparison.size} comparable coffee-weeks, average error was ${kg(stats.comparison.forecast)} for the saved estimate and ${kg(stats.comparison.baseline)} for the four-week average.</p>` : ""}
      ${evidence.coffees.length ? html`<details class="ins-source-details"><summary>Accuracy by coffee</summary><ul class="ins-evidence-list">${evidence.coffees.map(coffee => html`<li><span>${coffee.title}<small>${coffee.inside} of ${coffee.n} within range · bias ${kg(coffee.bias)} (positive means overforecast)</small></span><strong>${kg(coffee.mae)} average error</strong></li>`)}</ul></details>` : ""}
      ${evidence.weeks.map(week => html`<details class="ins-source-details"><summary>Week of ${longDay(week.week)} · ${week.closed ? "Closed" : "Pending dispatch"}</summary>
        <ul class="ins-evidence-list">${week.rows.map(row => html`<li><div><b>${row.title}</b><small>${kg(row.grams)} forecast (${kgNum(row.low)}–${kg(row.high)}) · ${row.actual === null ? "Pending" : kg(row.actual) + " dispatched"}${row.available ? "" : " · unavailable at capture"}${row.outstanding ? ` · ${row.outstanding} still unconfirmed` : ""}${row.late ? ` · ${row.late} late` : ""}</small>
          ${row.observation ? html`<small>${conditionLabels[row.observation.condition]}${row.observation.topUps === null ? "" : ` · ${row.observation.topUps} extra batches`}${row.observation.leftoverGrams === null ? "" : ` · ${kg(row.observation.leftoverGrams)} left`}</small>` : ""}
          ${week.closed ? html`<button class="btn sm soft" type="button" data-act="wh-ins-observe" data-id="${week.week}|${row.coffee}">${row.observation ? "Edit outcome" : "Record outcome"}</button>` : ""}
          ${row.orders.length ? html`<details><summary>Dispatched orders</summary>${row.orders.map(order => html`<p>${orderLink(order)} · ${day(order.day)}</p>`)}</details>` : ""}</div></li>`)}</ul></details>`)}
      <p class="hint">Actuals use recorded dispatches against the promised week, or dispatch date for orders without a promise. Accuracy omits interrupted coffee sales and unconfirmed dispatches. After the week closes, record top-up batches, leftover stock or an availability change for each coffee.</p>
      </div></section>`;
  }

  const channelLabel = { external: "External customers", shops: "Internal shops", unassigned: "Unconfirmed accounts", all: "All channels" };
  const saleLines = () => salesDrivers.lines.filter(line => (salesFilters.channel === "all" || line.channel === salesFilters.channel) &&
    (!salesFilters.coffee || line.coffee === salesFilters.coffee) && (!salesFilters.branch || line.branch === salesFilters.branch));
  function driverOrders(lines) {
    const display = new Map();
    for (const line of lines) {
      const row = display.get(line.order) || { id: line.order, reference: line.reference, day: line.day, source: line.source, adjustment: line.adjustment, grams: 0, pence: 0 };
      if (!line.adjustment) row.grams += line.grams;
      row.pence += line.pence;
      display.set(line.order, row);
    }
    return [...display.values()].sort((a, b) => b.day.localeCompare(a.day) || a.reference.localeCompare(b.reference));
  }

  function marginPreview(lines) {
    if (!salesFilters.coffee || salesFilters.channel !== "external") return html`<p class="hint">Choose one coffee and External customers to estimate its contribution using known costs.</p>`;
    const current = lines.filter(line => line.day >= salesDrivers.from);
    const weight = current.filter(line => !line.adjustment).reduce((t, line) => t + line.grams, 0);
    const bags = current.filter(line => !line.adjustment).reduce((t, line) => t + line.bags, 0);
    if (!(weight > 0 && bags > 0)) return html`<p class="hint">This selection needs sale quantities to estimate contribution.</p>`;
    return html`<details class="ins-source-details"><summary>Estimate contribution with known costs</summary>
      <p class="hint">Use costs for ${longDay(salesDrivers.from)} to ${longDay(salesDrivers.to)} in this selection. Counts include coffees sold. Credits reduce revenue without assuming stock came back.</p>
      <form id="insMargin" data-grams="${weight}" data-bags="${bags}" data-net="${sum(current, "pence")}" class="ins-margin">
        ${[["green", "Green coffee (£ per kg)", "0", "10000"], ["yield", "Roasted yield (%)", "0.01", "100"], ["packing", "Packaging (£ per bag)", "0", "10000"], ["fulfilment", "Total allocated fulfilment (£)", "0", "10000000"]].map(([id, label, min, max]) =>
          html`<label class="field"><span class="fl">${label}</span><input name="${id}" type="number" min="${min}" max="${max}" step="0.01" inputmode="decimal" required></label>`)}
        <p class="hint ins-margin-result" id="insMarginResult" role="status">Enter all four costs to calculate contribution.</p>
      </form></details>`;
  }

  function salesDriversView() {
    if (!salesDrivers || !salesModule) return actionUnavailable("What changed in coffee sales");
    const { from, to, priorFrom, priorTo, coverage } = salesDrivers;
    const lines = saleLines(), bridge = salesModule.salesBridge(lines, from);
    const coffees = new Map(salesDrivers.lines.map(line => [line.coffee, line.title]));
    const branches = new Map(salesDrivers.lines.filter(line => line.branch && (salesFilters.channel === "all" || line.channel === salesFilters.channel))
      .map(line => [line.branch, line.branchName]));
    const renderOptions = (options, value) => [...options].map(([id, label]) => html`<option value="${id}" ${id === value ? raw("selected") : ""}>${label}</option>`);
    const metrics = [["Volume effect", bridge.volume], ["Coffee mix effect", bridge.mix], ["Price effect", bridge.price], ["Credits and other adjustments", bridge.adjustments]];
    const siteCoversPrevious = coverage.siteFrom && coverage.siteFrom <= priorFrom;
    const accountingCoversPrevious = coverage.historyFrom && coverage.historyFrom <= priorFrom && coverage.historyTo && (coverage.historyTo >= to ||
      (coverage.siteFrom && Date.parse(coverage.siteFrom) - Date.parse(coverage.historyTo) <= 864e5));
    const full = siteCoversPrevious || accountingCoversPrevious;
    return html`<section class="ins-section glass ins-drivers" aria-labelledby="insDrivers"><header class="ins-head"><h3 id="insDrivers">What changed in coffee sales</h3>
      <a class="btn sm soft" href="#payment-hub/reconciliation">Open Payment Hub</a></header>${privateReportNote()}
      <div class="ins-private-value ins-dispatch-content">
        <p class="hint">${longDay(from)} to ${longDay(to)} vs ${longDay(priorFrom)} to ${longDay(priorTo)}. Complete weeks. Website orders use dispatch dates. Verified QuickBooks purchases before site orders and linked adjustments use transaction dates.</p>
        ${!full ? html`<p class="ins-note">Recorded sources do not cover the full comparison. Treat these figures as partial.</p>` : ""}
        <div class="ins-plan-controls"><label class="field"><span class="fl">Channel</span><select id="insDriverChannel" aria-label="Channel">${renderOptions(Object.entries(channelLabel), salesFilters.channel)}</select></label>
          <label class="field"><span class="fl">Coffee</span><select id="insDriverCoffee" aria-label="Coffee"><option value="">All coffees</option>${renderOptions(coffees, salesFilters.coffee)}</select></label>
          <label class="field"><span class="fl">Location</span><select id="insDriverBranch" aria-label="Location"><option value="">All locations</option>${renderOptions(branches, salesFilters.branch)}</select></label>
          <button type="button" class="btn sm soft" data-act="wh-ins-driver-csv">${svg("dl")}Download comparison</button></div>
        <div class="ins-followup-summary">
          <div><b>${lines.length ? amount(bridge.current.net) : "—"}</b><span>Current net coffee sales · ${amount(bridge.before.net)} before</span></div>
          <div><b>${kg(bridge.current.grams)}</b><span>Purchase volume · ${kg(bridge.before.grams)} before</span></div>
          <div><b>${bridge.current.perKg === null ? "—" : amount(bridge.current.perKg)}</b><span>Realised price per kg · ${bridge.before.perKg === null ? "—" : amount(bridge.before.perKg)} before</span></div>
        </div>
        ${salesFilters.channel === "shops" ? html`<p class="hint">Shop order values are internal pricing references. Use the volume for production planning.</p>` : ""}
        ${salesFilters.channel === "all" ? html`<p class="hint">All channels combines external sales and internal transfer values. Select External customers for the revenue view.</p>` : ""}
        <h4>Change in recorded value · ${signedMoney(bridge.change)}</h4>
        <dl class="ins-facts ins-driver-effects">${metrics.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value === null ? "More volume data needed" : signedMoney(value)}</dd></div>`)}</dl>
        <p class="hint">Volume uses the previous mix and realised prices. Mix applies current coffee shares at previous prices. Price accounts for the remaining price changes. New coffees use their first available price. Credits and refunds affect net value; returned stock requires separate evidence. Check delivery, VAT and money received in Payment Hub.</p>
        ${marginPreview(lines)}
        <details class="ins-source-details"><summary>Orders and documents behind these figures</summary>${orderEvidence(driverOrders(lines))}</details>
        ${sourceCoverage(coverage)}
      </div></section>`;
  }

  async function exportDrivers() {
    if (!salesDrivers || !salesModule || figureHidden()) return;
    const lines = saleLines(), bridge = salesModule.salesBridge(lines, salesDrivers.from);
    const exported = [["Period", "From", "To", "Net coffee value (£)", "Volume (kg)", "Price per kg (£)"],
      ["Current", salesDrivers.from, salesDrivers.to, bridge.current.net / 100, bridge.current.grams / 1000, bridge.current.perKg === null ? "" : bridge.current.perKg / 100],
      ["Prior", salesDrivers.priorFrom, salesDrivers.priorTo, bridge.before.net / 100, bridge.before.grams / 1000, bridge.before.perKg === null ? "" : bridge.before.perKg / 100],
      [], ["Channel", channelLabel[salesFilters.channel]], ["Coffee", salesFilters.coffee || "All"], ["Location", salesFilters.branch || "All"], [],
      ["Effect", "Change (£)"], ...[["Volume", bridge.volume], ["Coffee mix", bridge.mix], ["Realised price", bridge.price], ["Adjustments", bridge.adjustments], ["Total change", bridge.change]].map(([key, value]) => [key, value === null ? "" : value / 100]),
      [], ["Source", "Order or document", "Date", "Coffee", "250 g", "500 g", "1 kg", "Other bags", "Booked or adjusted kg", "Value (£)"]];
    for (const line of lines) exported.push([line.source, line.reference, line.day, line.title, ...["quarter", "half", "kilo", "other"].map(size => size === line.pack ? line.bags : 0), line.grams / 1000, line.pence / 100]);
    await saveCsv(exported, `strangers-coffee-sales-change-${salesDrivers.to}.csv`);
  }

  /* ---------- shop sales from Zettle (public/admin/shop-sales.js) ---------- */
  let shopSales;
  async function shopView() {
    try {
      shopSales ??= (await import("/admin/shop-sales.js")).createShopSales({ api, html, raw, svg, put, openSheet, closeSheet, toast, confirmAction, rerender: updateShops });
    } catch { return html`<p class="err" role="alert">Shop sales couldn't load. Reload Admin and try again.</p>`; }
    return shopSales.view();
  }

  // Shop sales redraws in place too: open shops, focus and the page's place stay.
  async function updateShops() {
    const current = ++selection, results = $(".ins-results");
    if (!results || workspace !== "shops") return;
    const focused = document.activeElement, back = focused?.id ? "#" + CSS.escape(focused.id) : focused?.dataset?.act ? `[data-act="${CSS.escape(focused.dataset.act)}"]${focused.dataset.id ? `[data-id="${CSS.escape(focused.dataset.id)}"]` : ""}` : "";
    results.setAttribute("aria-busy", "true");
    const page = await shopView();
    if (current !== selection || !results.isConnected) return;
    const open = [...results.querySelectorAll("details.shop-card[open]")].map(d => d.dataset.shop);
    results.style.minHeight = results.offsetHeight + "px";
    put(results, page);
    for (const id of open) { const card = results.querySelector(`details.shop-card[data-shop="${CSS.escape(id)}"]`); if (card) card.open = true; }
    results.style.minHeight = ""; results.removeAttribute("aria-busy");
    if (back && document.activeElement === document.body) results.querySelector(back)?.focus({ preventScroll: true });
  }

  /* ---------- the page ---------- */
  async function view(read = path => api("GET", path), {finance} = {}) {
    workspace = finance || operationsView;
    if (workspace === "sales" && kept) { customer = kept; }
    kept = "";
    const reading = ++viewRevision;
    const [loaded, status] = await Promise.all([
      load(read),
      finance === "sales" ? null : read(accountingRoot + "/status").catch(() => null),
    ]);
    if (!loaded || reading !== viewRevision) return html``;
    const accountingAvailable = status?.available === true;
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
    if (workspace === "sales") {
      const extras = await salesExtras(read, cut);
      if (reading !== viewRevision) return html``;
      return salesPage(cut, empty, extras, sourceText, s);
    }
    const operationalRead = workspace === "roast" ? "stock" : workspace === "forecast" && !data.customer && !billedView() ? "forecast-evidence" :
      workspace === "followups" ? "followups" : "";
    let supplemental, error;
    try {
      if (operationalRead === "stock") {
        const [module, response] = await Promise.all([import("/shared/dispatch-plan.js"), read(root + "/stock").catch(() => null)]);
        supplemental = { module, response };
      } else if (operationalRead) supplemental = await read(root + "/" + operationalRead);
    } catch (failure) { error = failure.message; }
    if (reading !== viewRevision) return html``;
    extraError = error || "";
    if (operationalRead === "stock") {
      dispatchModule = supplemental?.module;
      counts = supplemental?.response?.counts || [];
      stockVersions = new Map((supplemental?.response?.stockVersions || []).map(value => [value.coffee, value]));
      dispatchFailure = supplemental?.response ? "" : "Stock counts are unavailable. Recount usable stock before committing to a batch plan.";
    }
    if (operationalRead === "forecast-evidence") evidence = supplemental;
    if (operationalRead === "followups") followups = supplemental;
    const views = finance ? [] : [["roast", "Roast plan"], ["forecast", "Forecast"], ["followups", "Customer follow-ups"], ["shops", "Shop sales"]];
    const customerLabel = finance && data.customer ? privateName(data.customer.name) : data.customer?.name || "All customers";
    return html`<div class="ins-workspace${finance ? " ins-finance" : ""}">${finance ? privateReportNote() : ""}${workspace === "accounting" ? "" : html`<div class="toolbar"><p class="hint${finance ? " ins-private-value" : ""}">${sourceText}</p>
      <div class="row"><a class="btn soft" href="#payment-hub/reconciliation?tool=sales">Sales reports</a>${accountingAvailable ? html`<a class="btn soft" href="#payment-hub/reconciliation?tool=accounting">QuickBooks accounting</a>` : ""}</div></div>`}
      ${views.length ? html`<div class="w-queue-controls" role="group" aria-label="Insights views">${views.map(([id,label]) => html`<button class="btn sm soft" type="button" data-act="wh-ins-view" data-id="${id}" aria-pressed="${workspace === id}">${label}</button>`)}</div>` : ""}
      ${workspace === "accounting" ? html`<div class="ins-results">${accountingReport(accounting, issue)}</div>` :
      workspace === "followups" ? html`<div class="ins-results">${followupView()}</div>` :
      workspace === "shops" ? html`<div class="ins-results">${await shopView()}</div>` : html`
        ${!empty ? html`<div class="ins-filters ins-private-value"><button class="btn soft ins-pick ${data.customer ? "on" : ""}" type="button" data-act="wh-ins-pick" aria-haspopup="dialog">${svg("search")}${customerLabel}</button>${data.customer ? html`<button class="btn soft sm" type="button" data-act="wh-ins-customer" data-id="" aria-label="Show all customers">${svg("x")}All customers</button>` :
          workspace === "forecast" ? html`<label class="ins-pickone"><span>Whose sales</span><select id="insForecastWhose">${options([["all", "With our shops"], ["billed", "Billed only"]], forecastShops ? "all" : "billed")}</select></label>` : ""}</div>` : ""}
        <div class="ins-results">${workspace === "forecast" ? html`${billedView() ? "" : forecastEvidenceView()}${forecast()}` : dispatchView()}</div>`}</div>`;
  }

  /* ---------- CSV ---------- */
  async function saveCsv(lines, filename, { allowWhileHidden = false } = {}) {
    let cell;
    try { ({ csvCell: cell } = await import("/shared/csv.js")); }
    catch { toast("The CSV helper could not load. Try again."); return; }
    if (!allowWhileHidden && figureHidden()) return;
    const blob = new Blob([lines.map(line => line.map(value => cell(value)).join(",")).join("\r\n")], { type: "text/csv" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: filename });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  async function downloadCsv() {
    if (!data || workspace !== "sales") return;
    const lines = [["Week starting", "Coffee", "Coffee (kg)", "250 g bags", "500 g bags", "1 kg bags", "Sales (£)"]];
    for (const w of data.weekly) for (const [k, v] of Object.entries(w.byCoffee)) lines.push([w.week, titleOf(k), Number((v[0] / 1000).toFixed(2)), v[2], v[4], v[3], Number((v[1] / 100).toFixed(2))]);
    lines.push([], ["Forecast week starting", "Coffee", "Expected (kg)", "Low (kg)", "High (kg)"]);
    for (const c of data.forecast.byCoffee) for (const p of c.weeks) lines.push([p.week, c.title, Number((p.grams / 1000).toFixed(2)), Number((p.low / 1000).toFixed(2)), Number((p.high / 1000).toFixed(2))]);
    // The Sales reports toolbar provides an explicit download while its on-screen figures are hidden.
    await saveCsv(lines, `strangers-wholesale-insights-${data.today}.csv`, { allowWhileHidden: true });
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
    const session = sessionRevision;
    openSheet(html`<div class="w-sheet"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Roasting and history</h2><p class="hint">Used for the roast plan and to stop QuickBooks history overlapping site orders.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      <form class="w-form" id="insBatchForm">
        <p class="hint">Enter both weights in 10 g steps. Roasted weight cannot exceed green weight.</p>
        <label class="field"><span class="fl">Green coffee per batch (kg)</span><input id="insBatchKg" type="number" inputmode="decimal" min="0.01" max="500" step="0.01" required value="${s.batchKg}"></label>
        <label class="field"><span class="fl">Roasted weight per batch (kg)</span><input id="insYieldKg" type="number" inputmode="decimal" min="0.01" max="500" step="0.01" required value="${s.yieldKg}"></label>
        <label class="field"><span class="fl">Use QuickBooks history up to (not including)</span><input id="insUntil" type="date" value="${s.historyUntil || ""}"></label>
        <p class="hint">Leave the date empty to use history until the first site order${data?.sources.firstSiteOrder ? ` (${longDay(data.sources.firstSiteOrder)})` : ""}, so orders exported to QuickBooks from the site aren't counted twice.</p>
        <p class="err" id="insBatchErr" role="alert" hidden></p>
        <div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn" type="submit">Save</button></div></form></div>`,
    async (action, form) => {
      if (action !== "submit") return;
      const problem = form.querySelector("#insBatchErr");
      problem.hidden = true;
      try {
        await api("PUT", root + "/settings", { ifVersion: s.version, batchKg: green.valueAsNumber, yieldKg: roasted.valueAsNumber, historyUntil: $("#insUntil").value || null });
        if (session !== sessionRevision) return;
        loadedAt = 0;
        if (!form.isConnected) return;
        closeSheet(); toast("Saved"); await reload();
      } catch (error) {
        if (session !== sessionRevision || !form.isConnected) return;
        problem.textContent = error.message;
        problem.hidden = false;
      }
    });
    const green = $("#insBatchKg"), roasted = $("#insYieldKg");
    const limit = () => { roasted.max = Math.min(500, green.valueAsNumber || 500); };
    green.addEventListener("input", limit);
    limit();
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

  let capturePending = false;
  document.addEventListener("change", event => {
    const control = event.target;
    const sales = { insView: "wh-ins-sales-view", insPeriod: "wh-ins-period", insCompare: "wh-ins-compare", insWhose: "wh-ins-sales-shops", insSort: "wh-ins-sort" }[control.id];
    const shops = { shopDates: "wh-ins-shop-period", shopCompare: "wh-ins-shop-compare", shopComparePhone: "wh-ins-shop-compare", shopCategory: "wh-ins-shop-cat-pick" }[control.id];
    if (shops) { void shopSales?.act(shops, control.value); return; }
    if (control.id === "insForecastWhose") {
      forecastShops = control.value === "all";
      try { localStorage.setItem("sc.admin.forecastShops", control.value); } catch { /* private browsing */ }
      void showSelection({ focus: "#insForecastWhose" }).catch(error => toast(error.message || "Couldn't update the forecast."));
      return;
    }
    if (sales) { void salesAct(sales, control.value).catch(error => toast(error.message || "Couldn't update the report.")); return; }
    if (control.id === "insScenario") scenario = { kind: control.value };
    else if (control.id === "insMoveOrder") scenario = { ...scenario, order: control.value };
    else if (control.id === "insMoveDay" && control.reportValidity()) scenario = { ...scenario, day: control.value };
    else if (control.id === "insDriverChannel") salesFilters = { ...salesFilters, channel: control.value, branch: "" };
    else if (control.id === "insDriverCoffee") salesFilters = { ...salesFilters, coffee: control.value };
    else if (control.id === "insDriverBranch") salesFilters = { ...salesFilters, branch: control.value };
    else return;
    if (control.id.startsWith("insDriver")) {
      const section = $(".ins-drivers");
      if (section) put(section.parentElement, salesDriversView());
    } else {
      const section = $(".ins-dispatch");
      if (section) put(section.parentElement, dispatchView());
    }
    $("#" + control.id)?.focus({ preventScroll: true });
  });
  document.addEventListener("input", event => {
    if (event.target.id === "insListSearch") { salesSearch = event.target.value; filterList(); return; }
    const form = event.target.closest?.("#insMargin");
    if (!form) return;
    const output = $("#insMarginResult");
    const values = Object.fromEntries(new FormData(form));
    if (!form.checkValidity()) { output.textContent = "Enter all four valid cost figures to calculate contribution."; return; }
    const yieldRate = Number(values.yield) / 100;
    const cost = (Number(form.dataset.grams) / 1000 / yieldRate * Number(values.green) + Number(form.dataset.bags) * Number(values.packing) + Number(values.fulfilment)) * 100;
    const contribution = Number(form.dataset.net) - Math.round(cost);
    output.textContent = `Modelled contribution ${amount(contribution)} after ${amount(Math.round(cost))} in entered costs.`;
  });

  return {
    view, settingsView,
    state: () => ({ operationsView, followupFilter, period, custom, measure, customer, accountingYear, accountingAccount, accountingMonth, salesSelection, salesCoffee, salesSort, salesSearch }),
    restore(saved) { if (saved) ({ operationsView = "roast", followupFilter = "all", period, custom = null, measure, customer, accountingYear = "", accountingAccount = "", accountingMonth = "",
      salesSelection = "overview", salesCoffee = "", salesSort = "pence", salesSearch = "" } = saved); },
    openRoastPlan() { operationsView = "roast"; customer = null; dispatchDay = ""; },
    currentView: () => operationsView,
    openView(id) { if (["roast", "forecast", "followups", "shops"].includes(id)) { operationsView = id; customer = null; } },
    clear() { shopSales = undefined; generation++; selection++; viewRevision++; sessionRevision++; batchSettings = null; data = null; stock = {}; loadedAt = 0; loadedFor = customer = null; workspace = operationsView = "roast"; followupFilter = "all"; period = "13"; measure = "pence"; accountingYear = accountingAccount = accountingMonth = salesCoffee = ""; salesSelection = "overview"; salesSort = "pence"; salesSearch = ""; custom = null; kept = ""; retailCache.clear(); try { sessionStorage.removeItem(KEEP); } catch { /* private browsing */ } roastExpanded.clear(); counts = []; stockVersions = new Map(); dispatchDay = ""; scenario = { kind: "expected" }; evidence = followups = salesDrivers = null; salesFilters = { channel: "external", coffee: "", branch: "" }; },
    async act(name, id) {
      if (name.startsWith("wh-ins-shop-")) { await shopSales?.act(name, id); return; }
      if (name === "wh-ins-view" && ["roast","forecast","followups","shops"].includes(id) && operationsView !== id) {
        operationsView = id;
        // The view is in the address, so a refresh or a shared link opens the same one.
        const hash = "#wholesale/insights" + (id === "roast" ? "" : "/" + id);
        if (location.hash.startsWith("#wholesale/insights")) history.replaceState({ ...history.state, adminRoute: hash }, "", hash);
        await showSelection({ focus: `[data-act="wh-ins-view"][data-id="${id}"]` });
      }
      if (name === "wh-ins-accounting-year" && /^\d{4}$/.test(id)) { accountingYear = id; accountingMonth = ""; await showSelection(); }
      if (name === "wh-ins-accounting-month" && (!id || /^\d{4}-(0[1-9]|1[0-2])$/.test(id))) {
        accountingMonth = id;
        await showSelection({ focus: `[data-act="wh-ins-accounting-month"][data-id="${CSS.escape(id)}"]` });
      }
      if (name === "wh-ins-followup-filter") filterFollowups(id);
      if (name === "wh-ins-accounting-pick") openAccountingPicker();
      if (name === "wh-ins-accounting-reset") { accountingYear = accountingAccount = accountingMonth = ""; await showSelection(); }
      if (["wh-ins-sales-view", "wh-ins-sales-coffee", "wh-ins-sales-back", "wh-ins-period", "wh-ins-compare", "wh-ins-custom", "wh-ins-sales-shops", "wh-ins-sort"].includes(name)) await salesAct(name, id);
      if (name === "wh-ins-roast-details") {
        const row = document.querySelector(`[data-roast="${CSS.escape(id)}"]`);
        if (row) {
          const open = row.classList.toggle("ins-roast-expanded");
          if (open) roastExpanded.add(id); else roastExpanded.delete(id);
          row.querySelector(".ins-roast-toggle").setAttribute("aria-expanded", String(open));
        }
      }
      if (name === "wh-ins-pick" && data) openPicker();
      if (name === "wh-ins-customer") await choose(id);
      if (name === "wh-ins-measure" && ["pence", "grams"].includes(id) && measure !== id) { measure = id; await showSelection(); }
      if (name === "wh-ins-import") openImport();
      if (name === "wh-ins-products") await openProducts();
      if (name === "wh-ins-csv" && data) downloadCsv();
      if (name === "wh-ins-batch" && (batchSettings || data?.settings)) openBatch(batchSettings || data.settings);
      if (name === "wh-ins-print-week" && data) printRoast();
      if (name === "wh-ins-print-roast" && data) printDispatch();
      if (name === "wh-ins-csv-plan" && data) await csvDispatch();
      if (name === "wh-ins-driver-csv") await exportDrivers();
      if (name === "wh-ins-stock" && dispatchModule && !data.customer && !figureHidden()) enterStock();
      if (name === "wh-ins-refresh") await refresh();
      if (name === "wh-ins-observe" && !figureHidden()) openForecastObservation(id);
      if (name === "wh-ins-dispatch-day" && /^\d{4}-\d{2}-\d{2}$/.test(id)) {
        dispatchDay = id;
        const section = $(".ins-dispatch");
        if (section) put(section.parentElement, dispatchView());
        $(`[data-act="wh-ins-dispatch-day"][data-id="${id}"]`)?.focus({ preventScroll: true });
      }
      if (name === "wh-ins-capture" && data.dispatch && !data.customer && !figureHidden() && !capturePending) {
        const proposal = { week: data.dispatch.nextWeek, generatedAt: data.generatedAt, key: data.dispatchForecastKey };
        capturePending = true;
        const button = $('[data-act="wh-ins-capture"]');
        button.disabled = true;
        try { await api("POST", root + "/forecast-evidence", proposal); toast("Dispatch forecast saved"); await refresh(); }
        catch (error) { toast(error.message); await refresh(); }
        finally { capturePending = false; }
      }
    },
  };
};
