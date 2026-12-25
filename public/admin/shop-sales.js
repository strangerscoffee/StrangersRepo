// Admin → Wholesale → Insights → Shop sales (the owner's request, 22 Dec 2026): sales from the Zettle tills in each
// shop, read by the Worker (src/shopSales.ts). Each shop counts as demand (in the sales, forecast and roast plan, like a
// customer), view only (shops that already order through the trade site) or is left out. Only products checked as a
// coffee and bag weight count. Loaded by wholesale-insights.js when the view is opened.
export function createShopSales({ api, html, raw, svg, put, openSheet, closeSheet, toast, rerender, confirmAction }) {
  const root = "/api/admin/wholesale/insights/shops";
  const ROLES = [["demand", "Counts as demand"], ["view", "View only"], ["off", "Left out"]];
  // What each setting changes, in the words of the pages it changes.
  const ROLE_TEXT = {
    demand: "Its bags of coffee go into the forecast and roast plan, and into Sales reports when you choose With our shops, at wholesale prices. For a shop that doesn't order through the trade site.",
    view: "Its sales show here and under Retail in Sales reports. They don't go into the forecast or roast plan, because the coffee it orders on the trade site is already there.",
    off: "Not shown or counted anywhere.",
  };
  // Periods and comparisons (the owner's request, 23 Dec 2026), remembered on this device.
  const PERIODS = [["today", "Today"], ["yesterday", "Yesterday"], ["week", "This week"], ["month", "Month to date"], ["lastmonth", "Last month"], ["custom", "Custom"]];
  const COMPARES = [["year", "Last year"], ["previous", "Previous period"], ["none", "No comparison"]];
  const COMPARE_WORDS = { year: "last year", previous: "the previous period" };
  const KEY = "sc.admin.shopSales";
  let seen = null, pick = { period: "month", compare: "year", from: "", to: "", hidden: [], only: null }, syncing = false, settingsOpen = false;
  try { pick = { ...pick, ...JSON.parse(localStorage.getItem(KEY) || "{}") }; } catch { /* private browsing */ }
  if (!Array.isArray(pick.hidden)) pick.hidden = [];
  const remember = () => { try { localStorage.setItem(KEY, JSON.stringify(pick)); } catch { /* private browsing */ } };
  const today = () => window.SC?.londonToday?.() || new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
  const shift = (iso, days) => new Date(Date.parse(iso + "T12:00:00Z") + days * 864e5).toISOString().slice(0, 10);
  const span = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 864e5) + 1;
  const lastOf = ym => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
  // The same date in another month or year, kept within that month (31 Mar → 28/29 Feb, 29 Feb → 28 Feb).
  const moved = (iso, months) => { const [y, m, d] = iso.split("-").map(Number), t = new Date(Date.UTC(y, m - 1 + months, 1)), ym = t.toISOString().slice(0, 7); return `${ym}-${String(Math.min(d, lastOf(ym))).padStart(2, "0")}`; };
  function range() {
    const t = today(), dow = (new Date(t + "T12:00:00Z").getUTCDay() + 6) % 7;
    const r = pick.period === "today" ? [t, t]
      : pick.period === "yesterday" ? [shift(t, -1), shift(t, -1)]
      : pick.period === "week" ? [shift(t, -dow), t]
      : pick.period === "lastmonth" ? [moved(t.slice(0, 8) + "01", -1), shift(t.slice(0, 8) + "01", -1)]
      : pick.period === "custom" && pick.from && pick.to && pick.from <= pick.to ? [pick.from, pick.to]
      : pick.period === "custom" ? [moved(t, -1), t] : [t.slice(0, 8) + "01", t];
    let c = null;
    // A single day is compared with the same weekday 52 weeks before, as shops sell by the day of the week.
    if (pick.compare === "year") c = r[0] === r[1] ? [shift(r[0], -364), shift(r[1], -364)] : [moved(r[0], -12), moved(r[1], -12)];
    else if (pick.compare === "previous")
      c = pick.period === "week" ? [shift(r[0], -7), shift(r[1], -7)]
        : pick.period === "month" || pick.period === "lastmonth" ? [moved(r[0], -1), pick.period === "lastmonth" ? shift(r[0], -1) : moved(r[1], -1)]
        : [shift(r[0], -span(...r)), shift(r[0], -1)];
    return { from: r[0], to: r[1], compare: c };
  }
  const n = v => new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 }).format(v);
  const kg = g => `${n(g / 1000)} kg`;
  const money = p => new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 }).format(p / 100);
  const pounds = p => new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(p / 100);
  const short = iso => new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const spanText = (a, b) => a === b ? day(a) : `${short(a)} to ${day(b)}`;
  const day = iso => iso ? new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "";
  const month = ym => new Date(ym + "-15T12:00:00Z").toLocaleDateString("en-GB", { month: "short", year: "2-digit", timeZone: "UTC" });
  const time = ms => new Date(ms).toLocaleString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  // A past coffee's name and bag from its Zettle name: "Ethiopia Lalesa – 250g" → "Ethiopia Lalesa", 250 g.
  const SIZE = /\b(\d+(?:\.\d+)?)\s?(kg|g)\b/i;
  const pastName = product => product.replace(/\s*[–-]\s*[^–-]*\d\s?(?:kg|g)\b.*$/i, "").replace(new RegExp(SIZE.source, "ig"), "").replace(/\s{2,}/g, " ").trim() || product;
  const pastPack = product => { const m = product.match(SIZE); if (!m) return ""; const g = Number(m[1]) * (m[2].toLowerCase() === "kg" ? 1000 : 1); return g === 250 ? "quarter" : g === 500 ? "half" : g === 1000 ? "kilo" : ""; };
  const size = g => g === "250" ? "250 g" : g === "500" ? "500 g" : g === "1000" ? "1 kg" : `${g} g`;

  // Whether it's working, when it was last read, each shop's latest sale, and anything to do, most important first.
  const STALE = 2 * 3600000;
  function health(d) {
    const s = d.sync, jobs = [], shops = d.sites.filter(x => x.role !== "off");
    const at = s.refreshedAt ? time(s.refreshedAt) : "";
    let state = ["Connected", "ok"], line = at ? `Last read ${at}. Zettle is read every 15 minutes.` : "Waiting for the first read.";
    if (!d.configured) return { state: ["Not connected", "bad"], line: "No sales are being read.", jobs: [{ bad: true, text: "Zettle isn't connected.", more: "Its client ID and API key need adding to the website's settings in Cloudflare, as ZETTLE_CLIENT_ID and ZETTLE_API_KEY. Sales then load by themselves." }], shops };
    if (s.error) {
      state = ["Not syncing", "bad"]; line = at ? `Sales are only up to ${at}.` : "No sales have been read yet.";
      jobs.push({ bad: true, text: "Zettle couldn't be read.", more: `${s.error} It tries again every few minutes. Figures already here are safe.`, act: "wh-ins-shop-sync", label: "Try now" });
    } else if (!s.caughtUp) {
      state = ["Loading", "warn"]; line = s.through ? `Loading sales from ${day(d.from)}: done up to ${day(s.through)}. The rest loads by itself.` : `Sales from ${day(d.from)} start loading within a few minutes.`;
    } else if (s.refreshedAt && Date.now() - s.refreshedAt > STALE) {
      state = ["Behind", "warn"]; line = `Last read ${at}.`;
      jobs.push({ text: "No new sales read for over two hours.", more: "It should catch up by itself. If it doesn't, read it now.", act: "wh-ins-shop-sync", label: "Read now" });
    }
    if (d.toCheck) jobs.push({ text: `${d.toCheck === 1 ? "1 coffee product isn't" : `${n(d.toCheck)} coffee products aren't`} matched.`, more: `${n(d.toCheckBags)} ${d.toCheckBags === 1 ? "bag" : "bags"} sold as ${d.toCheck === 1 ? "it" : "them"} since ${day(d.from)} ${d.toCheckBags === 1 ? "isn't" : "aren't"} in the kg, forecast or roast plan. Takings are right.`, act: "wh-ins-shop-products", label: "Match products" });
    if (d.feeStatus?.error) jobs.push({ text: "Zettle's fees couldn't be read.", more: d.feeStatus.error });
    if (d.categoryStatus?.error) jobs.push({ text: "Categories couldn't be read.", more: d.categoryStatus.error });
    if (s.caughtUp && !s.error) for (const x of shops) if (!x.lastSale || x.lastSale < shift(d.today, -4)) jobs.push({ text: `No sales from ${x.name} ${x.lastSale ? `since ${day(x.lastSale)}` : "in the last 60 days"}.`, more: "If it's been open, check its till is online. If it's closed for good, choose Left out in Settings." });
    if (s.rereadingFrom) jobs.push({ text: "Earlier sales are being read again.", more: `Up to ${day(s.rereadingFrom)} so far. Figures before then may still show full prices.` });
    return { state, line, jobs, shops };
  }
  const saleDay = (d, iso) => !iso ? "none lately" : iso === d.today ? "today" : iso === shift(d.today, -1) ? "yesterday" : short(iso);
  function status(d) {
    const h = health(d);
    return html`<div class="shop-status"><p><span class="pill ${h.state[1]}">${h.state[0]}</span> <b>${h.line}</b></p>
      ${h.shops.length && d.configured ? html`<p class="hint">Latest sale: ${h.shops.map((x, i) => html`${i ? " · " : ""}<span class="shop-last">${x.name} ${saleDay(d, x.lastSale)}</span>`)}</p>` : ""}</div>
      ${h.jobs.length ? html`<ul class="shop-jobs" aria-label="Needs attention">${h.jobs.map(j => html`<li class="ins-note${j.bad ? " bad" : ""}" ${j.bad ? raw('role="alert"') : ""}><p><b>${j.text}</b> ${j.more}</p>${j.act ? html`<button class="btn sm soft" type="button" data-act="${j.act}" ${j.act === "wh-ins-shop-sync" && syncing ? raw("disabled") : ""}>${j.act === "wh-ins-shop-sync" && syncing ? "Reading…" : j.label}</button>` : ""}</li>`)}</ul>` : ""}`;
  }

  function coffeeTable(site) {
    if (!site.coffees.length) return "";
    const sizes = [...new Set(site.coffees.flatMap(c => Object.keys(c.bags)))].sort((a, b) => Number(a) - Number(b));
    const total = site.coffees.reduce((t, c) => t + c.grams, 0);
    return html`<h5 class="shop-sub">Coffee bags</h5><div class="ins-table-wrap" tabindex="0" role="region" aria-label="${site.name}: coffee sold"><table class="ins-table ins-cards">
      <thead><tr><th scope="col">Coffee</th><th scope="col" class="num">Weight</th>${sizes.map(s => html`<th scope="col" class="num">${size(s)} bags</th>`)}<th scope="col" class="num">Till sales</th></tr></thead>
      <tbody>${site.coffees.map(c => html`<tr><th scope="row">${c.title}</th><td class="num" data-label="Weight">${kg(c.grams)}</td>${sizes.map(s => html`<td class="num" data-label="${size(s)} bags">${c.bags[s] ? n(c.bags[s]) : "–"}</td>`)}<td class="num" data-label="Till sales">${money(c.pence)}</td></tr>`)}</tbody>
      <tfoot><tr><th scope="row">Total</th><td class="num" data-label="Weight">${kg(total)}</td>${sizes.map(() => html`<td class="ins-wide"></td>`)}<td class="num" data-label="Till sales">${money(site.coffees.reduce((t, c) => t + c.pence, 0))}</td></tr></tfoot></table></div>`;
  }

  function months(site) {
    if (!site.months.length) return "";
    return html`<details class="shop-months"><summary>Coffee by month</summary><div class="ins-table-wrap" tabindex="0" role="region" aria-label="${site.name}: coffee by month"><table class="ins-table">
      <thead><tr><th scope="col">Month</th><th scope="col" class="num">Weight</th></tr></thead>
      <tbody>${[...site.months].reverse().map(m => html`<tr><th scope="row">${month(m.month)}</th><td class="num">${kg(m.grams)}</td></tr>`)}</tbody></table></div></details>`;
  }

  function roleButtons(site) {
    return html`<div class="w-queue-controls" role="group" aria-label="How ${site.name} counts">${ROLES.map(([role, label]) =>
      html`<button class="btn sm soft" type="button" data-act="wh-ins-shop-role" data-id="${site.uuid}:${role}" aria-pressed="${String(site.role === role)}">${label}</button>`)}</div>`;
  }

  // Change against the comparison period: arrow and words, never colour alone.
  function change(now, then) {
    if (!pick.compare || pick.compare === "none" || !then) return "";
    const against = COMPARE_WORDS[pick.compare];
    const during = pick.compare === "year" ? "last year" : "in the previous period";
    if (!then.pence) return html`<p class="shop-change">${now.pence ? `No sales ${during}` : `None ${during} either`}</p>`;
    const pct = Math.round((now.pence - then.pence) / then.pence * 100);
    if (!pct) return html`<p class="shop-change">Same as ${against} (${money(then.pence)})</p>`;
    return html`<p class="shop-change ${pct > 0 ? "up" : "down"}">${pct > 0 ? "▲" : "▼"} ${Math.abs(pct)}% ${pct > 0 ? "up" : "down"} on ${against} (${money(then.pence)})</p>`;
  }
  // How the takings were paid and Zettle's fees (the owner's request, 23 Dec 2026): every category, whatever is shown.
  // Cash isn't paid in by Zettle; card payments (tips included) are, less Zettle's fees.
  // The same lines in the same order on every shop, so they can be read across. `espresso`: about how much coffee
  // went into the drinks (19 g a drink), whatever categories are shown.
  function figures(t, then, espresso, m, all = 0) {
    const share = all > 0 && t.pence > 0 ? Math.round(t.pence / all * 100) : 0;
    const row = (label, value, note) => html`<div><dt>${label}</dt><dd>${value}${note ? html`<small>${note}</small>` : ""}</dd></div>`;
    const paid = m && (m.card || m.cash || m.other);
    return html`<p class="shop-money">${pounds(t.pence)}</p>${change(t, then)}
      ${all ? html`<p class="shop-share"><span class="shop-share-bar" aria-hidden="true"><span style="width:${share}%"></span></span><span class="shop-pct">${share}% of all shops</span></p>` : ""}
      <dl class="shop-facts">${row("Coffee bags", t.bags ? kg(t.grams) : "None", t.bags ? `${n(t.bags)} ${t.bags === 1 ? "bag" : "bags"}` : "")}
      ${row("Coffee in drinks", espresso ? `about ${kg(espresso)}` : "None")}
      ${row("Discounts given", money(t.discount || 0), t.discount ? `${Math.round(t.discount / (t.pence + t.discount) * 1000) / 10}% off full price` : "")}
      ${paid ? html`${row("Card", pounds(m.card))}${row("Cash", pounds(m.cash))}${m.other ? row("Gift cards and other", pounds(m.other)) : ""}
        ${m.card ? m.feesRead ? html`${row("Zettle fees", pounds(m.fees), `${Math.round(m.fees / m.card * 1000) / 10}% of card`)}${row("Paid into the bank", pounds(m.bank), "card less fees")}` : row("Zettle fees", m.feeCount ? "not read for every day yet" : "not read yet") : ""}` : ""}</dl>`;
  }

  // Category switches (Zettle's own categories): every category on unless switched off, so a new one shows.
  function categorySwitches(d) {
    const note = d.categoryStatus.error ? html`<p class="ins-note" role="status">${d.categoryStatus.error}</p>`
      : !d.categoryStatus.readAt ? html`<p class="hint">Categories are read from Zettle with the next sales update.</p>` : "";
    if (!d.categories.length) return note;
    return html`${note}<div class="w-queue-controls shop-cats" role="group" aria-label="Categories">
      <button class="btn sm soft" type="button" data-act="wh-ins-shop-cats-all" aria-pressed="${String(!pick.only && !pick.hidden.length)}">All categories</button>
      ${d.categories.map(c => html`<button class="btn sm soft" type="button" data-act="wh-ins-shop-cat" data-id="${c.name}" aria-pressed="${String(pick.only === c.name)}" aria-label="${pick.only === c.name ? `${c.name} only. Tap to show all categories` : `Show only ${c.name}`}">${c.name}</button>`)}</div>`;
  }
  function categoryTable(site) {
    if (!site.categories.length) return html`<p class="hint">No sales in this period.</p>`;
    return html`<div class="ins-table-wrap" tabindex="0" role="region" aria-label="${site.name}: takings by category"><table class="ins-table">
      <thead><tr><th scope="col">Category</th><th scope="col" class="num">Items</th><th scope="col" class="num">Takings</th></tr></thead>
      <tbody>${site.categories.map(c => html`<tr><th scope="row">${c.name}</th><td class="num">${n(c.qty)}</td><td class="num">${money(c.pence)}</td></tr>`)}</tbody></table></div>`;
  }

  // Till sales by day (by week past two months, by month past a year), the comparison as a line behind.
  function chart(d) {
    const len = d.days.length, size = len > 370 ? 30 : len > 62 ? 7 : 1, buckets = [];
    for (let i = 0; i < len; i += size) {
      const part = d.days.slice(i, i + size), then = d.compareDays?.slice(i, i + size) || [];
      buckets.push({ label: size === 1 ? short(part[0].day) : `${short(part[0].day)}–${short(part[part.length - 1].day)}`,
        pence: part.reduce((t, x) => t + x.pence, 0), then: d.compareDays ? then.reduce((t, x) => t + x.pence, 0) : null });
    }
    if (buckets.length < 2) return "";
    const max = Math.max(1, ...buckets.map(b => Math.max(b.pence, b.then || 0))), w = 100 / buckets.length;
    const y = v => (40 - v / max * 40).toFixed(2);
    const line = d.compareDays ? buckets.map((b, i) => `${(i * w + w / 2).toFixed(2)},${y(b.then)}`).join(" ") : "";
    const unit = size === 1 ? "day" : size === 7 ? "week" : "month";
    return html`<figure class="shop-chart"><figcaption class="hint"><b>Takings by ${unit}, all shops</b>${d.compareDays ? html`. <span class="shop-key">Dashed line: ${COMPARE_WORDS[pick.compare]}</span>` : ""}</figcaption>
      <div class="shop-plot"><div class="shop-scale hint" aria-hidden="true"><span>${money(max)}</span><span>${money(max / 2)}</span><span>£0</span></div><svg viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label="Till sales by ${unit}, highest ${money(Math.max(...buckets.map(b => b.pence)))}">
        ${buckets.map((b, i) => html`<rect x="${(i * w + w * 0.12).toFixed(2)}" y="${y(b.pence)}" width="${(w * 0.76).toFixed(2)}" height="${(40 - y(b.pence)).toFixed(2)}" rx="0.6"><title>${b.label}: ${money(b.pence)}${b.then != null ? `, ${COMPARE_WORDS[pick.compare]} ${money(b.then)}` : ""}</title></rect>`)}
        ${line ? html`<polyline points="${line}" fill="none" vector-effect="non-scaling-stroke"/>` : ""}</svg></div>
      <div class="shop-axis hint"><span>${buckets[0].label}</span><span>${buckets[buckets.length - 1].label}</span></div></figure>`;
  }

  // Used (from the till) beside ordered (on the trade site), so orders that were never put through stand out.
  function ordering(d) {
    if (!d.ordering?.length) return "";
    return html`<section class="ins-section glass" id="shopOrdering" aria-labelledby="shopOrderingTitle"><header class="ins-head"><h3 id="shopOrderingTitle">Ordered or used?</h3></header>
      <p class="hint">What each shop used, from its till (bags sold and about how much went into drinks), beside what it ordered on the trade site. Full weeks only, whichever dates you choose.</p>
      ${d.ordering.map(s => { const gap = s.used - s.ordered, missed = gap >= 10000 && gap / s.used >= 0.1;
        return html`<div class="shop-ordering"><h4>${s.name}</h4><p>${missed ? html`<span class="pill warn">Check orders</span> Used about ${kg(gap)} more than it ordered (${Math.round(gap / s.used * 100)}%), so some orders may not have been put through.` : html`<span class="pill ok">Looks right</span> Ordered about as much as it used, or more.`}</p>
        <div class="ins-table-wrap" tabindex="0" role="region" aria-label="${s.name}: used and ordered by week"><table class="ins-table"><thead><tr><th scope="col">Week from</th><th scope="col" class="num">Used</th><th scope="col" class="num">Ordered</th></tr></thead>
        <tbody>${s.weeks.map(w => html`<tr><th scope="row">${short(w.week)}</th><td class="num">${kg(w.used)}</td><td class="num">${kg(w.ordered)}</td></tr>`)}</tbody><tfoot><tr><th scope="row">Total</th><td class="num">${kg(s.used)}</td><td class="num">${kg(s.ordered)}</td></tr></tfoot></table></div></div>`; })}</section>`;
  }

  function settings(d) {
    return html`<div class="shop-settings" id="shopSettings">
      <section class="shop-set"><h4>Reading from Zettle</h4><p class="hint">The website only reads from Zettle. It never changes anything there, and nothing from it goes to QuickBooks.</p>
        ${d.configured ? html`<div class="row"><button class="btn soft" type="button" data-act="wh-ins-shop-sync" ${syncing ? raw("disabled") : ""}>${svg("refresh")}${syncing ? "Reading…" : "Read from Zettle now"}</button></div>` : ""}</section>
      <section class="shop-set"><h4>Which products are coffee</h4><p class="hint">Matching a Zettle product to a coffee and bag size puts its bags into the kg here and in Retail, and for a shop that counts as demand, into the forecast and roast plan. Takings never depend on it.</p>
        <div class="row"><button class="btn soft" type="button" data-act="wh-ins-shop-products">Zettle products${d.toCheck ? html` <span class="badge">${d.toCheck}</span>` : ""}</button></div></section>
      <section class="shop-set"><h4>How each shop counts</h4>
        <details class="shop-key-text"><summary>What the choices mean</summary><dl>${ROLES.map(([role, label]) => html`<div><dt>${label}</dt><dd>${ROLE_TEXT[role]}</dd></div>`)}</dl></details>
        ${d.sites.map(site => html`<article class="shop-site"><h4>${site.name}${site.zettleName !== site.name ? html` <small class="hint">${site.zettleName} in Zettle</small>` : ""}</h4>${roleButtons(site)}<p class="hint">${ROLE_TEXT[site.role]}</p>${site.role !== "off" ? months(site) : ""}</article>`)}</section>
    </div>`;
  }

  async function view() {
    const r = range();
    let d;
    try { d = await api("GET", `${root}?from=${r.from}&to=${r.to}${r.compare ? `&cfrom=${r.compare[0]}&cto=${r.compare[1]}` : ""}${pick.only ? `&only=${encodeURIComponent(pick.only)}` : pick.hidden.length ? `&hide=${encodeURIComponent(JSON.stringify(pick.hidden))}` : ""}`); }
    catch (error) { return html`<section class="ins-section glass shop-sales"><h3>Shop sales couldn't load</h3><p role="alert">${error.message || "Check your connection."} Your sales are safe; this is only the page.</p><div><button class="btn soft" type="button" data-act="wh-ins-shop-again">Try again</button></div></section>`; }
    const shown = d.sites.filter(s => s.role !== "off"), off = d.sites.filter(s => s.role === "off");
    const choose = (list, chosen) => list.map(([v, l]) => html`<option value="${v}" ${v === chosen ? raw("selected") : ""}>${l}</option>`);
    seen = d;
    const early = !!r.compare && r.compare[0] < d.from;
    return html`<div class="shop-sales"><section class="ins-section glass" aria-labelledby="shopSalesTitle">
      <header class="ins-head"><h3 id="shopSalesTitle">Shop sales from Zettle</h3>
        <button class="btn sm soft" type="button" id="shopSettingsButton" data-act="wh-ins-shop-settings" aria-expanded="${String(settingsOpen)}" aria-controls="shopSettings">${svg("tune")}Settings</button></header>
      ${status(d)}${settingsOpen ? settings(d) : ""}</section>
      ${shown.length ? html`<div class="ins-viewbar shop-bar" role="group" aria-label="Dates and comparison">
        <label class="ins-pickone"><span>Dates</span><select id="shopDates">${choose(PERIODS, pick.period)}</select></label>
        ${d.categories.length ? html`<label class="ins-pickone shop-cat-pick"><span>Category</span><select id="shopCategory">${pick.hidden.length ? html`<option value="" selected disabled>Some left out</option>` : ""}${choose([["*", "All categories"], ...d.categories.map(c => [c.name, c.name])], pick.only || (pick.hidden.length ? "" : "*"))}</select></label>` : ""}
        <label class="ins-pickone shop-compare-wide"><span>Compare with</span><select id="shopCompare">${choose(COMPARES, pick.compare)}</select></label></div>
      <section class="ins-section glass shop-figures">
      ${pick.period === "custom" ? html`<div class="shop-custom" role="group" aria-label="Custom dates"><label>From <input type="date" id="shopFrom" min="${d.from}" max="${d.today}" value="${r.from}" required></label>
          <label>To <input type="date" id="shopTo" min="${d.from}" max="${d.today}" value="${r.to}" required></label><button class="btn" type="button" data-act="wh-ins-shop-custom">Show dates</button></div>` : ""}
      <label class="ins-pickone shop-compare-phone"><span>Compare with</span><select id="shopComparePhone">${choose(COMPARES, pick.compare)}</select></label>
      ${categorySwitches(d)}
      <p class="shop-period"><span class="pill warn">Retail</span> <b>${spanText(r.from, r.to)}${r.compare ? `, compared with ${spanText(...r.compare)}` : ""}</b></p>
      ${pick.only || pick.hidden.length || pick.period === "today" || early ? html`<p class="hint shop-period">${pick.only ? `${pick.only} only. ` : pick.hidden.length ? `Not counted: ${pick.hidden.join(", ")}. ` : ""}${pick.period === "today" ? "Today so far, read every 15 minutes; the comparison is that whole day. " : ""}${early ? `Sales before ${day(d.from)} aren't loaded, so the comparison may be incomplete.` : ""}</p>` : ""}
      <details class="shop-what"><summary>What's included</summary><p class="hint">Takings at the tills including VAT, after discounts. Card, cash and fees are for every category, whichever you choose. Coffee in drinks is an estimate: 19 g an espresso drink or a large or iced filter, and 12 g a small filter.</p></details>
      ${d.total.pence || d.sites.some(s => s.role !== "off" && s.categories.length) ? "" : html`<p class="ins-note">No sales in these dates${pick.only ? ` for ${pick.only}` : ""}. Choose other dates${pick.only ? " or All categories" : ""}.</p>`}
      <div class="shop-cards">${shown.map(site => html`<details class="shop-card" data-shop="${site.uuid}"><summary><h4>${site.name}</h4>${figures(site.total, site.compare, site.espressoGrams, site.money, d.total.pence)}<span class="hint shop-more">Show coffees and categories</span></summary>${categoryTable(site)}${coffeeTable(site)}</details>`)}</div>
        <div class="shop-card shop-all"><h4>All shops</h4>${figures(d.total, d.compareTotal, d.espresso?.grams, d.money)}</div>
        ${chart(d)}
      ${off.length && !settingsOpen ? html`<p class="hint">Left out: ${off.map(s => s.name).join(", ")}. Change this in Settings.</p>` : ""}</section>`
        : d.configured ? html`<section class="ins-section glass"><h3>No shops yet</h3><p class="hint">${off.length ? "Every shop is left out. Open Settings to choose which to show." : "They appear by themselves once the first sales are read, usually within a few minutes."}</p></section>` : ""}
      ${ordering(d)}
    </div>`;
  }

  /* ---------- which products are which coffee: what needs matching first, search, and several at once ---------- */
  // Nothing is saved for a product unless it's ticked, and changing a row ticks it, so a product nobody looked at is
  // never marked as checked.
  async function openProducts() {
    let p;
    try { p = await api("GET", root + "/products"); } catch (error) { toast(error.message); return; }
    const coffees = p.coffees, PAGE = 30, draft = new Map(); // product → what's chosen for it
    const kind = x => x.toMatch ? "match" : x.mapping.pack === "ignore" ? "no" : x.mapping.coffee ? "ours" : "past";
    const TABS = [["match", "To match"], ["ours", "Our coffees"], ["past", "Past coffees"], ["no", "Not coffee"], ["all", "All"]];
    const count = tab => p.products.filter(x => tab === "all" || kind(x) === tab).length;
    let tab = count("match") ? "match" : "ours", find = "", limit = PAGE;
    const plain = t => t.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
    // The website's own guess, or for a coffee it doesn't know with a bag weight in its name, a past coffee by that name.
    function suggestion(x) {
      const m = x.mapping;
      if (m.pack !== "ignore") return { coffee: m.coffee || "other", title: m.coffee ? "" : m.title, pack: m.pack, grams: m.grams };
      const pack = x.toMatch ? pastPack(x.product) : "";
      return pack ? { coffee: "other", title: pastName(x.product), pack, grams: 0 } : { coffee: "", title: "", pack: "quarter", grams: 0 };
    }
    const chosen = x => draft.get(x.product) || suggestion(x);
    const matches = () => { const words = plain(find).trim().split(/\s+/); return p.products.filter(x => (tab === "all" || kind(x) === tab) && words.every(w => plain(`${x.product} ${x.category || ""} ${chosen(x).title || coffees.find(c => c.id === chosen(x).coffee)?.title || ""}`).includes(w))).sort((a, b) => tab === "match" ? b.qty - a.qty : a.product.localeCompare(b.product)); };
    const sure = x => kind(x) === "match" && !!suggestion(x).coffee;
    function row(x) {
      const c = chosen(x), i = p.products.indexOf(x), other = c.coffee === "other";
      return html`<tr data-shop-row="${i}"><th scope="row"><label class="shop-tick"><input type="checkbox" data-map-pick aria-label="Save ${x.product}" ${draft.has(x.product) ? raw("checked") : ""}><span>${x.product}<small>${n(x.qty)} sold${x.first ? ` · ${day(x.first)} – ${day(x.last)}` : ""}${x.category ? ` · ${x.category}` : ""}</small></span></label></th>
        <td><select data-map-coffee aria-label="Coffee for ${x.product}"><option value="">Not coffee</option>${coffees.map(o => html`<option value="${o.id}" ${c.coffee === o.id ? raw("selected") : ""}>${o.title}</option>`)}<option value="other" ${other ? raw("selected") : ""}>Past coffee (not on the website)</option></select>
          <input data-map-title type="text" maxlength="120" placeholder="Coffee name" value="${c.title || pastName(x.product)}" aria-label="Coffee name for ${x.product}" ${other ? "" : raw("hidden")}></td>
        <td><select data-map-pack aria-label="Bag size for ${x.product}" ${c.coffee ? "" : raw("disabled")}>${[["quarter", "250 g bag"], ["half", "500 g bag"], ["kilo", "1 kg bag"], ["other", "Other weight"]].map(([v, l]) => html`<option value="${v}" ${c.pack === v ? raw("selected") : ""}>${l}</option>`)}</select>
          <input data-map-grams type="number" inputmode="numeric" min="1" max="100000" placeholder="g each" value="${c.pack === "other" ? c.grams : ""}" aria-label="Grams per bag for ${x.product}" ${c.coffee && c.pack === "other" ? "" : raw("hidden")}></td></tr>`;
    }
    function draw() {
      const holder = document.getElementById("shopMapHolder"); if (!holder) return;
      const rows = matches(), ready = rows.filter(sure), all = ready.length > 0 && ready.every(x => draft.has(x.product));
      put(document.getElementById("shopTabs"), html`${TABS.map(([v, l]) => html`<button class="btn sm soft" type="button" data-sheet="tab" data-id="${v}" aria-pressed="${String(tab === v)}">${l} (${count(v)})</button>`)}`);
      put(holder, html`${tab === "match" && ready.length ? html`<div class="ins-note group shop-several"><p>${ready.length === 1 ? "1 has" : `${ready.length} have`} a suggested match, filled in below. Check they're right, then tick them.</p><button class="btn sm soft" type="button" data-sheet="several">${all ? "Untick all" : `Tick all ${ready.length}`}</button></div>` : ""}
        ${rows.length ? html`<div class="ins-table-wrap"><table class="ins-table ins-map"><thead><tr><th scope="col">Zettle product</th><th scope="col">Coffee</th><th scope="col">Bag</th></tr></thead><tbody id="shopMapRows">${rows.slice(0, limit).map(row)}</tbody></table></div>
          ${rows.length > limit ? html`<button class="btn soft" type="button" data-sheet="more">Show ${Math.min(PAGE, rows.length - limit)} more of ${rows.length - limit}</button>` : ""}`
          : html`<p class="hint" role="status">${find ? "Nothing matches that search." : tab === "match" ? "Everything that looks like coffee is matched." : "None here."}</p>`}`);
      footer();
    }
    function footer() {
      const save = document.getElementById("shopMapSave"); if (!save) return;
      save.disabled = !draft.size; save.textContent = draft.size ? `Save ${draft.size} ${draft.size === 1 ? "product" : "products"}` : "Save";
    }
    const take = tr => { const x = p.products[Number(tr.dataset.shopRow)], v = q => tr.querySelector(q).value; draft.set(x.product, { coffee: v("[data-map-coffee]"), title: v("[data-map-title]"), pack: v("[data-map-pack]"), grams: Number(v("[data-map-grams]")) || 0 }); };
    openSheet(html`<div class="w-sheet ins-products shop-products"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Zettle products</h2><p class="hint">Say which coffee and bag size each product is, so its bags count. A coffee you no longer sell is a Past coffee: it counts under its own name, and nothing is added to the website. Only ticked products are saved.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      <div class="shop-tools"><div class="w-queue-controls" id="shopTabs" role="group" aria-label="Which products"></div>
        <label class="search">${svg("search")}<input id="shopFind" type="search" autocomplete="off" aria-label="Search products" placeholder="Search products"></label></div>
      <div id="shopMapHolder"></div>
      <p class="err" id="shopMapErr" role="alert" hidden></p>
      <div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn" type="button" data-sheet="save" id="shopMapSave" disabled>Save</button></div></div>`,
    async (action, element) => {
      const err = document.getElementById("shopMapErr"); err.hidden = true;
      if (action === "tab") { tab = element.dataset.id; limit = PAGE; draw(); document.querySelector(`#shopTabs [data-id="${tab}"]`)?.focus(); return; }
      if (action === "more") { limit += PAGE; draw(); return; }
      if (action === "several") {
        const ready = matches().filter(sure), all = ready.every(x => draft.has(x.product));
        for (const x of ready) if (all) draft.delete(x.product); else if (!draft.has(x.product)) draft.set(x.product, suggestion(x));
        draw(); document.querySelector('[data-sheet="several"]')?.focus(); return;
      }
      if (action !== "save" || !draft.size) return;
      const mappings = [...draft].map(([product, c]) => !c.coffee ? { product, pack: "ignore" }
        : { product, coffee: c.coffee === "other" ? null : c.coffee, title: c.coffee === "other" ? c.title : undefined, pack: c.pack, grams: c.pack === "other" ? c.grams : undefined });
      const save = document.getElementById("shopMapSave"); save.disabled = true;
      try { await api("PUT", root + "/products", { mappings }); closeSheet(); toast(`${mappings.length} ${mappings.length === 1 ? "product" : "products"} saved`); await rerender(); }
      catch (error) { err.textContent = `${error.message} Nothing was saved.`; err.hidden = false; save.disabled = false; }
    });
    draw();
    const holder = document.getElementById("shopMapHolder");
    document.getElementById("shopFind").addEventListener("input", e => { find = e.target.value; limit = PAGE; draw(); });
    const changed = e => {
      const tr = e.target.closest?.("[data-shop-row]"); if (!tr) return;
      const tick = tr.querySelector("[data-map-pick]"), x = p.products[Number(tr.dataset.shopRow)];
      if (e.target === tick) { if (tick.checked) take(tr); else draft.delete(x.product); footer(); return; }
      if (e.target.matches("[data-map-coffee]") && e.target.value === "other") {
        const title = tr.querySelector("[data-map-title]"), pack = pastPack(x.product);
        if (!title.value.trim()) title.value = pastName(x.product);
        if (pack) tr.querySelector("[data-map-pack]").value = pack;
      }
      const coffee = tr.querySelector("[data-map-coffee]").value;
      tr.querySelector("[data-map-title]").hidden = coffee !== "other";
      tr.querySelector("[data-map-pack]").disabled = !coffee;
      tr.querySelector("[data-map-grams]").hidden = !coffee || tr.querySelector("[data-map-pack]").value !== "other";
      tick.checked = true; take(tr); footer();
    };
    holder.addEventListener("change", changed);
    holder.addEventListener("input", e => { if (e.target.matches("[data-map-title], [data-map-grams]")) changed(e); });
  }

  async function act(name, id) {
    if (name === "wh-ins-shop-again") await rerender();
    if (name === "wh-ins-shop-period" && PERIODS.some(([p]) => p === id)) { pick.period = id; remember(); await rerender(); }
    if (name === "wh-ins-shop-compare" && COMPARES.some(([c]) => c === id)) { pick.compare = id; remember(); await rerender(); }
    if (name === "wh-ins-shop-custom") {
      const from = document.getElementById("shopFrom")?.value, to = document.getElementById("shopTo")?.value;
      if (!from || !to || from > to) { toast("Choose a start date before the end date."); return; }
      pick = { ...pick, period: "custom", from, to }; remember(); await rerender();
    }
    if (name === "wh-ins-shop-cats-all") { pick.hidden = []; pick.only = null; remember(); await rerender(); }
    if (name === "wh-ins-shop-cat-pick" && id) { pick.only = id === "*" ? null : id; pick.hidden = []; remember(); await rerender(); }
    // Tap a category to see just it; tap it again (or All categories) to see everything.
    if (name === "wh-ins-shop-cat" && id) { pick.only = pick.only === id ? null : id; pick.hidden = []; remember(); await rerender(); }
    if (name === "wh-ins-shop-settings") { settingsOpen = !settingsOpen; await rerender(); }
    if (name === "wh-ins-shop-products") await openProducts();
    if (name === "wh-ins-shop-role") {
      const [uuid, role] = String(id).split(":"), site = seen?.sites.find(s => s.uuid === uuid);
      if (!site || site.role === role) return;
      // A shop that orders on the trade site would count twice, so say so before it does.
      if ((role === "demand" || site.role === "demand") && !await confirmAction({
        title: role === "demand" ? `Count ${site.name} as demand?` : `Stop counting ${site.name} as demand?`,
        detail: role === "demand" ? `${site.name}'s till sales of coffee go into the forecast and roast plan. If ${site.name} also orders its coffee on the trade site, that coffee is counted twice.` : `${site.name}'s till sales of coffee come out of the forecast and roast plan, so the plan will be smaller.`,
        accept: role === "demand" ? "Count as demand" : role === "view" ? "Make view only" : "Leave out", opener: document.activeElement })) return;
      try { await api("PUT", `${root}/sites/${encodeURIComponent(uuid)}`, { role }); toast("Saved"); } catch (error) { toast(error.message); }
      await rerender();
    }
    if (name === "wh-ins-shop-sync" && !syncing) {
      syncing = true; await rerender();
      try { const r = await api("POST", root + "/sync", {}); toast(r.error ? "Zettle still couldn't be read" : "Up to date with Zettle"); }
      catch (error) { toast(error.message); }
      finally { syncing = false; await rerender(); }
    }
  }
  return { view, act };
}
